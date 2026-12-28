#!/usr/bin/env node
// Parse the public fkwr H5 client tables (h5_config_ingame.bin / h5_armature_ingame.bin)
// and write the CLH seed + local library.
// Source files live in parsed-data/fkwr/state/source (see ANALYSIS.md).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const gameRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(gameRoot, '../..');
const dataRoot = process.env.FWKR_DATA_ROOT || path.join(repoRoot, 'parsed-data', 'fkwr');
const sourceDir = path.join(dataRoot, 'state', 'source');
const libraryDir = path.join(dataRoot, 'library');
const mediaDir = path.join(libraryDir, 'media');
const storiesDir = path.join(libraryDir, 'stories');
const metadataDir = path.join(dataRoot, 'metadata');
const CDN_BASE = 'https://fkwjp-cdn.ingame.jp/';

class Reader {
  constructor(buf) { this.b = buf; this.p = 0; }
  u8() { return this.b[this.p++]; }
  i8() { const v = this.b[this.p++]; return v > 127 ? v - 256 : v; }
  u16() { const v = this.b.readUInt16LE(this.p); this.p += 2; return v; }
  i16() { const v = this.b.readInt16LE(this.p); this.p += 2; return v; }
  i32() { const v = this.b.readInt32LE(this.p); this.p += 4; return v; }
  u32() { const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
  str(n) { const s = this.b.toString('utf8', this.p, this.p + n); this.p += n; return s; }
  readObj() {
    const e = this.i8();
    if (e > -100) return e;
    switch (e) {
      case -100: return null;
      case -101: return true;
      case -102: return false;
      case -103: case -105: case -107: { const n = this.u8(); const a = []; for (let i = 0; i < n; i++) a.push(this.readObj()); return a; }
      case -104: case -106: case -108: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.readObj()); return a; }
      case -111: { const n = this.u8(); return this.str(n); }
      case -112: { const n = this.u16(); return this.str(n); }
      case -120: { const n = this.u32(); return this.str(n); }
      case -109: { const n = this.u8(); const o = {}; for (let i = 0; i < n; i++) { const k = this.readObj(); const v = this.readObj(); o[k] = v; } return o; }
      case -110: { const n = this.u16(); const o = {}; for (let i = 0; i < n; i++) { const k = this.readObj(); const v = this.readObj(); o[k] = v; } return o; }
      case -113: { this.u16(); this.u16(); this.u16(); this.u16(); this.u16(); this.u16(); return null; }
      case -114: return this.i8();
      case -115: return this.i16();
      case -116: return this.i32();
      case -117: { const lo = this.u32(); const hi = this.i32(); return (BigInt(hi) << 32n) | BigInt(lo); }
      default: throw new Error('unknown flag ' + e + ' at ' + this.p);
    }
  }
}

function loadPack(file) {
  const raw = zlib.inflateRawSync(fs.readFileSync(file));
  const r = new Reader(raw);
  r.p = raw.readUInt32LE(raw.length - 4);
  const pos = r.readObj();
  return { raw, pos, reader: r };
}

function get(pk, key) {
  if (!(key in pk.pos)) throw new Error(`表缺少键：${key}`);
  pk.reader.p = pk.pos[key];
  return pk.reader.readObj();
}

function rowsOf(pk, name) {
  const [cols, rows] = get(pk, name);
  return rows.map(row => Object.fromEntries(cols.map((col, i) => [col, row[i]])));
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const baseName = p => String(p || '').split('/').pop();
const lowerBase = p => baseName(p).replace(/\.[^.]+$/, '').toLowerCase() + '.mp3';

const config = loadPack(path.join(sourceDir, 'h5_config_ingame.bin'));
const armature = loadPack(path.join(sourceDir, 'h5_armature_ingame.bin'));
const npcRows = rowsOf(config, 'R18NPC').sort((a, b) => Number(a.npc_id) - Number(b.npc_id));
const movieRows = rowsOf(config, 'R18Movie');
// NPC21-28 have legacy R18Expression rows (face_*_H5 fields empty) but the CDN has no
// expression mp3 for them (A21_01.mp3 … all 404), so only 1..20 are planned.
const expressionRows = rowsOf(config, 'R18Expression').filter(row => Number(row.id) <= 60);

fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(storiesDir, { recursive: true });
fs.mkdirSync(metadataDir, { recursive: true });

const assetPlan = new Map();
function addAsset(logical, url, role) {
  if (!logical) return;
  if (logical.includes('..')) throw new Error(`非法资源路径：${logical}`);
  const prev = assetPlan.get(logical);
  if (!prev) assetPlan.set(logical, { logical, url, roles: [role] });
  else if (!prev.roles.includes(role)) prev.roles.push(role);
}
function addLocalAsset(logical, sourceKey, role) {
  const prev = assetPlan.get(logical);
  if (!prev) assetPlan.set(logical, { logical, url: '', source: 'armature', key: sourceKey, roles: [role] });
  else if (!prev.roles.includes(role)) prev.roles.push(role);
}

const characters = [];
const skeletons = [];
const storyList = [];
const stats = { characters: 0, portraits: 0, motions: 0, cg: 0, stories: 0, voices: 0, lines: 0 };

for (const npc of npcRows) {
  const n = Number(npc.npc_id);
  const id = String(n);
  const name = String(npc.name || `NPC${n}`);

  const iconBase = baseName(npc.icon);
  addAsset(`icons/${iconBase}`, `${CDN_BASE}Image/CutImage_tiny/${npc.icon}`, `icon:${id}`);
  addAsset(`avatar/NPC${n}.png`, `${CDN_BASE}Image/CutImage_tiny/R18/NPC${n}.png`, `portrait:${id}`);

  // Expression voice clips (3 per NPC).
  const expressionSounds = expressionRows
    .filter(row => Number(row.id) >= (n - 1) * 3 + 1 && Number(row.id) <= n * 3)
    .filter(row => row.sound)
    .map(row => {
      const file = lowerBase(row.sound);
      addAsset(`sound/expr/${file}`, `${CDN_BASE}${row.sound}`, `voice:${id}`);
      return { file: `media/sound/expr/${file}`, label: `表情音效 ${baseName(row.sound).replace(/\.[^.]+$/, '').slice(-2)}`, group: '表情音效' };
    });

  const hasStory = n <= 20;
  const rows = movieRows
    .filter(row => Number(row.movie_id) === n)
    .sort((a, b) => Number(a.step) - Number(b.step));

  const lines = [];
  const cgItems = [];
  const seenCg = new Set();
  const soundItems = [];
  const seenSound = new Set();
  const animations = [];
  let armatureName = 'Armature';
  let defaultAnimation = '';

  if (hasStory) {
    if (!rows.length) throw new Error(`R18Movie 缺少回想：${n}`);
    for (const row of rows) {
      const bgRes = String(row.bg_res || '');
      if (!bgRes) throw new Error(`回想 ${n} 步骤 ${row.step} 缺少背景`);
      const bgBase = baseName(bgRes);
      addAsset(`bg/${bgBase}`, `${CDN_BASE}Image/CutImage_tiny/${bgRes}`, `story:bg:${id}`);

      // R18Movie.front_res empty means "no figure on this line" (hide it), not "keep previous".
      const frontRes = String(row.front_res || '');
      const figureBase = frontRes ? baseName(frontRes) : '';
      if (figureBase) {
        const logical = `cg/${figureBase}`;
        addAsset(logical, `${CDN_BASE}Image/CutImage_tiny/${frontRes}`, `cg:${id}`);
        if (!seenCg.has(figureBase)) {
          seenCg.add(figureBase);
          cgItems.push({ label: `CG ${cgItems.length + 1}`, file: `media/${logical}` });
        }
      }

      let sound = '';
      if (row.sound) {
        const soundBase = lowerBase(row.sound);
        addAsset(`sound/scene/${soundBase}`, `${CDN_BASE}${row.sound}`, `story:sound:${id}`);
        if (!seenSound.has(soundBase)) {
          seenSound.add(soundBase);
          soundItems.push({
            file: `media/sound/scene/${soundBase}`,
            label: `回想音轨 ${soundItems.length + 1}`,
            group: `${name} · 回想`,
          });
        }
        sound = `media/sound/scene/${soundBase}`;
      }

      const words = String(row.words ?? '');
      const speaker = String(row.title || '').trim() || (words.startsWith('「') ? name : '');
      lines.push({
        order: Number(row.step),
        speaker,
        speakerZh: speaker,
        text: words,
        textZh: '',
        bg: `media/bg/${bgBase}`,
        figure: figureBase ? `media/cg/${figureBase}` : '',
        sound,
        transition: Boolean(row.tween_in),
      });
    }

    const skeKey = `R18.NPC${n}_ske`;
    const texKey = `R18.NPC${n}_tex`;
    const skeRaw = get(armature, skeKey);
    const texRaw = get(armature, texKey);
    const ske = typeof skeRaw === 'string' ? JSON.parse(skeRaw) : skeRaw;
    const tex = typeof texRaw === 'string' ? JSON.parse(texRaw) : texRaw;
    const mainArmature = Array.isArray(ske.armature) ? ske.armature[0] : null;
    armatureName = String(mainArmature?.name || 'Armature');
    animations.push(...(mainArmature?.animation || []).map(a => String(a.name)));
    defaultAnimation = animations.includes('daijibiaoqing') ? 'daijibiaoqing' : (animations[0] || '');

    const skeLogical = `dragonbones/NPC${n}_ske.json`;
    const texLogical = `dragonbones/NPC${n}_tex.json`;
    const pngLogical = `dragonbones/NPC${n}_tex.png`;
    addLocalAsset(skeLogical, skeKey, `dragonbones:${id}`);
    addLocalAsset(texLogical, texKey, `dragonbones:${id}`);
    addAsset(pngLogical, `${CDN_BASE}Image/CutImage_tiny/Armature/R18/NPC${n}_tex.png`, `dragonbones:${id}`);

    // Materialize the two small JSON files immediately (data extracted from the client table, not CDN).
    const dbDir = path.join(mediaDir, 'dragonbones');
    fs.mkdirSync(dbDir, { recursive: true });
    fs.writeFileSync(path.join(dbDir, `NPC${n}_ske.json`), JSON.stringify(ske));
    fs.writeFileSync(path.join(dbDir, `NPC${n}_tex.json`), JSON.stringify(tex));

    const story = {
      id: `story-${n}`,
      character: id,
      title: `${name} · 回想`,
      lines,
    };
    fs.writeFileSync(path.join(storiesDir, `${story.id}.json`), JSON.stringify(story));

    const storyMeta = {
      id: story.id,
      group: n,
      title: story.title,
      titleZh: story.title,
      character: id,
      characters: [id],
      category: 'bond',
      categoryLabel: '角色回想',
      adult: true,
      tags: ['R18', 'DragonBones', '内置', '完整'],
      file: `stories/${story.id}.json`,
      downloaded: true,
      complete: true,
      builtIn: true,
      lineCount: lines.length,
      dialogue: lines.length,
      voiceTotal: soundItems.length,
      voiceSaved: soundItems.length,
    };
    storyList.push(storyMeta);
    stats.stories++;
    stats.lines += lines.length;

    skeletons.push({
      id: `db-NPC${n}`,
      kind: 'portrait',
      label: 'DragonBones 动态立绘',
      file: `media/${skeLogical}`,
      atlas: `media/${texLogical}`,
      textures: [`media/${pngLogical}`],
      armature: armatureName,
      animations,
      defaultAnimation,
    });
  }

  const voices = [
    ...expressionSounds,
    ...soundItems,
  ];

  const motions = hasStory ? [{
    label: 'DragonBones 动态立绘',
    kind: 'portrait',
    file: `media/dragonbones/NPC${n}_ske.json`,
    atlas: `media/dragonbones/NPC${n}_tex.json`,
    textures: [`media/dragonbones/NPC${n}_tex.png`],
    armature: armatureName,
    animations,
    defaultAnimation,
  }] : [];

  const portraits = hasStory ? [
    { phase: 'dragonbones', label: 'DragonBones 动态立绘', model: `db-NPC${n}` },
    { phase: 'avatar', label: '头像立绘', file: `media/avatar/NPC${n}.png` },
  ] : [
    { phase: 'avatar', label: '头像立绘', file: `media/avatar/NPC${n}.png` },
  ];

  const description = hasStory
    ? `《騎士と翼のフロンティアR》${name}的 R18 回想剧情（共 ${lines.length} 句，${cgItems.length} 张 CG，${soundItems.length} 段音轨），含 DragonBones 动态立绘（${animations.length} 个表情动作）与 ${expressionSounds.length} 段表情音效。`
    : `${name} 在本作中未实装独立回想剧本，收录头像立绘（${n} 号角色 CG）、图标与 ${expressionSounds.length} 段表情音效。`;

  characters.push({
    id,
    name,
    nameZh: name,
    subtitle: hasStory ? `回想 ${lines.length} 句 · ${animations.length} 个动作` : '仅头像立绘与表情音效',
    description,
    descriptionZh: description,
    icon: `media/icons/${iconBase}`,
    collected: true,
    storyAvailable: hasStory,
    hasDynamicCg: false,
    storyIds: hasStory ? [`story-${n}`] : [],
    portraits,
    cg: cgItems,
    voices,
    motions,
  });

  stats.portraits += portraits.filter(item => item.file).length;
  stats.motions += motions.length;
  stats.cg += cgItems.length;
  stats.voices += voices.length;
}
stats.characters = characters.length;

for (const ch of characters) {
  for (const item of ch.cg || []) {
    if (!assetPlan.has(item.file.replace(/^media\//, ''))) throw new Error(`资产清单缺少 CG：${item.file}`);
  }
  for (const item of ch.voices || []) {
    if (!assetPlan.has(item.file.replace(/^media\//, ''))) throw new Error(`资产清单缺少语音：${item.file}`);
  }
}

const index = {
  version: 1,
  game: 'fkwr',
  title: '騎士と翼のフロンティアR',
  generatedAt: new Date().toISOString(),
  characters,
  skeletons,
  stories: storyList,
  stats,
};
fs.writeFileSync(path.join(libraryDir, 'index.json'), JSON.stringify(index, null, 2));

const catalog = {
  version: 1,
  game: 'fkwr',
  source: 'https://play.games.dmm.co.jp/game/fkwr',
  cdn: CDN_BASE,
  contentVersion: '2026-12-28',
  assetCount: assetPlan.size,
  stats,
  characterIds: characters.map(c => c.id),
  storyIds: storyList.map(s => s.id),
};
fs.writeFileSync(path.join(metadataDir, 'catalog.json'), JSON.stringify(catalog, null, 2));
const assetsManifest = {
  version: 1,
  manifestVersion: '2026-12-28',
  files: Object.fromEntries([...assetPlan].map(([logical, item]) => [logical, item.logical])),
};
fs.writeFileSync(path.join(metadataDir, 'assets.json'), JSON.stringify(assetsManifest, null, 2));

const seed = { version: 1, game: 'fkwr', files: {} };
seed.files['metadata/catalog.json'] = catalog;
seed.files['metadata/assets.json'] = assetsManifest;
seed.files['library/index.json'] = index;
for (const story of storyList) {
  const id = story.id.replace(/[^a-z0-9-]/g, '');
  seed.files[`library/stories/${id}.json`] = readJson(path.join(storiesDir, `${id}.json`));
}
const seedTarget = process.env.FWKR_SEED_FILE || path.join(gameRoot, 'seed', 'catalog.json.gz');
let seedBytes = 0;
if (seedTarget !== 'skip') {
  fs.mkdirSync(path.dirname(seedTarget), { recursive: true });
  fs.writeFileSync(seedTarget, zlib.gzipSync(Buffer.from(JSON.stringify(seed)), { level: 9 }));
  seedBytes = fs.statSync(seedTarget).size;
}

const plan = [...assetPlan.values()];
fs.writeFileSync(path.join(dataRoot, 'state', 'asset-plan.json'), JSON.stringify(plan, null, 2));

console.log(JSON.stringify({ stats, assets: plan.length, seedBytes }, null, 2));
