import fs from 'node:fs';
import path from 'node:path';
import { collectStoryAssets, scriptStats } from './script-utils.ts';
import { localLibraryFile, readCatalog, scriptLocalFile } from './collect.ts';
import { readJson, writeJson } from './source.ts';

async function loadSharp(): Promise<any> {
  try {
    const mod: any = await import('sharp');
    return mod.default || mod;
  } catch {
    return null;
  }
}

/** 用官方 CSS 坐标合成默认表情立绘（body 900x720 + 睁眼帧 + 嘴帧）并生成头像。 */
async function buildComposedPortrait(sharp: any, root: string, chara: any) {
  const sprites: string[] = chara.sprites || [chara.id];
  let spriteId = '';
  let sheet = '';
  for (const id of sprites) {
    const candidate = localLibraryFile(root, `res/chara/${id}.png`);
    if (fs.existsSync(candidate)) { spriteId = id; sheet = candidate; break; }
  }
  if (!sheet) return null;
  const rel = `portraits/${chara.id}.jpg`;
  const dest = localLibraryFile(root, rel);
  try {
    if (!fs.existsSync(dest)) {
      const [bodyBuf, eyeBuf, lipBuf] = await Promise.all([
        sharp(sheet).extract({ left: 0, top: 0, width: 900, height: 720 }).png().toBuffer(),
        sharp(sheet).extract({ left: 0, top: 720, width: 240, height: 240 }).png().toBuffer(),
        sharp(sheet).extract({ left: 0, top: 1200, width: 240, height: 240 }).png().toBuffer()
      ]);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await sharp({ create: { width: 900, height: 720, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([
          { input: bodyBuf, left: 0, top: 0 },
          { input: eyeBuf, left: 330, top: 107 },
          { input: lipBuf, left: 330, top: 160 }
        ])
        .flatten({ background: '#f4f1ea' })
        .jpeg({ quality: 90 })
        .toFile(dest);
    }
  } catch (err: any) {
    console.warn(`[jyogakuen] 立绘合成失败 ${chara.id}: ${err?.message || err}`);
    return null;
  }
  // 头像：优先官方小头像，其次从合成立绘裁脸
  let iconRel = `icons/${chara.id}.jpg`;
  const iconDest = localLibraryFile(root, iconRel);
  if (!fs.existsSync(iconDest)) {
    const avatar = localLibraryFile(root, `res/avatar/${chara.id}.jpg`);
    try {
      fs.mkdirSync(path.dirname(iconDest), { recursive: true });
      if (fs.existsSync(avatar)) {
        await sharp(avatar).resize(240, 240, { fit: 'cover' }).jpeg({ quality: 86 }).toFile(iconDest);
      } else {
        await sharp(dest).extract({ left: 310, top: 90, width: 280, height: 280 }).resize(240, 240).jpeg({ quality: 86 }).toFile(iconDest);
      }
    } catch (err: any) {
      console.warn(`[jyogakuen] 头像生成失败 ${chara.id}: ${err?.message || err}`);
      iconRel = rel;
    }
  }
  return { portraitRel: rel, iconRel: fs.existsSync(iconDest) ? iconRel : rel, spriteId };
}

function loadMovieMeta(root: string): Record<string, { frame: number; fps: number; loop: boolean }> {
  const raw = readJson(localLibraryFile(root, 'res/movie/movie.json'), null);
  const out: Record<string, { frame: number; fps: number; loop: boolean }> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const file = String(item?.file || '').trim();
      if (!file) continue;
      const frame = Math.max(1, Number(item?.frame) || 1);
      const fps = Math.max(1, Number(item?.fps) || 12);
      out[file] = { frame, fps, loop: Boolean(item?.loop) };
    }
  }
  return out;
}

export async function extractLibrary(root: string, onProgress: (patch: any) => void = () => {}): Promise<any> {
  const catalog = readCatalog(root);
  const sharp = await loadSharp();
  const movies = loadMovieMeta(root);

  const resExistsMemo = new Map<string, boolean>();
  const isResFile = (sub: string) => {
    let hit = resExistsMemo.get(sub);
    if (hit === undefined) {
      try { hit = fs.existsSync(localLibraryFile(root, `res/${sub}`)); } catch { hit = false; }
      resExistsMemo.set(sub, hit);
    }
    return hit;
  };
  const scriptExistsMemo = new Map<string, any>();
  const readScript = (scriptId: string) => {
    if (scriptExistsMemo.has(scriptId)) return scriptExistsMemo.get(scriptId);
    const parsed = readJson(scriptLocalFile(root, scriptId), null);
    scriptExistsMemo.set(scriptId, parsed);
    return parsed;
  };

  const libStories: any[] = [];
  const voicesByOwner = new Map<string, Map<string, { group: string; label: string }>>();
  const scenesByOwner = new Map<string, Map<string, string>>();
  const moviesByOwner = new Map<string, Map<string, string>>();

  const totalStories = (catalog.stories || []).length;
  let processed = 0;

  for (const story of catalog.stories || []) {
    const scriptIds: string[] = story.scripts || [story.scriptId];
    const mainScript = readScript(story.scriptId);
    const downloaded = Boolean(mainScript);
    let dialogue = 0, voiceTotal = 0, voiceSaved = 0, missingAssets = 0, complete = false, movieCount = 0;
    const scripts: Record<string, unknown> = {};
    for (const id of scriptIds) {
      const script = readScript(id);
      if (script) scripts[id] = script;
    }
    const mainStats = mainScript ? scriptStats(mainScript) : { dialogue: 0, voiceTotal: 0, movieCount: 0 };
    if (mainScript) {
      dialogue = mainStats.dialogue;
      for (const id of scriptIds.slice(1)) {
        const extra = scripts[id];
        if (extra) dialogue += scriptStats(extra).dialogue;
      }
      const assets = collectStoryAssets(story, scripts);
      const voiceSet = new Set<string>(assets.voices);
      voiceTotal = voiceSet.size;
      for (const v of voiceSet) if (isResFile(v)) voiceSaved++;
      movieCount = assets.movies.length;
      missingAssets = 0;
      for (const sub of assets.images) if (!isResFile(sub)) missingAssets++;
      for (const sub of assets.sounds) if (!isResFile(sub)) missingAssets++;
      for (const sub of voiceSet) if (!isResFile(sub)) missingAssets++;
      if (assets.movies.length && !moviesFileExists(root)) missingAssets++;
      for (const movie of assets.movies) {
        const sub = `movie/${movie}`;
        if (!isResFile(sub)) continue;
        for (const owner of new Set<string>([story.character, ...(story.characters || [])].filter(Boolean))) {
          if (!moviesByOwner.has(owner)) moviesByOwner.set(owner, new Map());
          const map = moviesByOwner.get(owner)!;
          if (!map.has(sub)) map.set(sub, story.title);
        }
      }
      complete = missingAssets === 0 && scriptIds.every(id => Boolean(scripts[id]));
      const owners = new Set<string>([story.character, ...(story.characters || [])].filter(Boolean));
      if (story.lewdImage && isResFile(story.lewdImage)) {
        for (const owner of owners) {
          if (!scenesByOwner.has(owner)) scenesByOwner.set(owner, new Map());
          const map = scenesByOwner.get(owner)!;
          if (!map.has(story.lewdImage)) map.set(story.lewdImage, story.title);
        }
      }
      for (const owner of owners) {
        if (!voicesByOwner.has(owner)) voicesByOwner.set(owner, new Map());
        const vmap = voicesByOwner.get(owner)!;
        for (const v of voiceSet) {
          const rel = `res/${v}`;
          if (vmap.has(rel) || !isResFile(v)) continue;
          const short = v.split('/').pop()?.replace(/\.mp3$/i, '') || v;
          vmap.set(rel, { group: story.groupLabel || story.categoryLabel || '剧情语音', label: short });
        }
      }
    }
    libStories.push({
      ...story,
      format: 'jyogakuen-script',
      downloaded,
      complete,
      dialogue,
      voiceTotal,
      voiceSaved,
      movieCount,
      missingAssets
    });
    processed++;
    if (processed % 500 === 0 || processed === totalStories) onProgress({ phase: 'indexing', checked: processed, targets: totalStories });
  }

  const outCharacters: any[] = [];
  for (const chara of catalog.characters || []) {
    const portraits: any[] = [];
    const cg: any[] = [];
    const motions: any[] = [];
    const voices: any[] = [];
    const cgSeen = new Set<string>();
    const voiceSeen = new Set<string>();
    const pushCg = (file: string, label: string, extra: any = {}) => {
      if (cgSeen.has(file)) return;
      cgSeen.add(file);
      cg.push({ file, label, downloaded: true, ...extra });
    };
    if (chara.kind === 'chara') {
      const spritePresent = (chara.sprites || [chara.id]).some((id: string) => isResFile(`chara/${id}.png`));
      if (spritePresent && sharp) {
        const composed = await buildComposedPortrait(sharp, root, chara);
        if (composed) {
          portraits.push({ file: composed.portraitRel, phase: 'full', label: '立绘（默认表情）', sprite: composed.spriteId, downloaded: true });
        }
      } else if (spritePresent) {
        const id = (chara.sprites || [chara.id]).find((sid: string) => isResFile(`chara/${sid}.png`));
        if (id) portraits.push({ file: `res/chara/${id}.png`, phase: 'full', label: '立绘（原始图）', downloaded: true });
      }
      for (const card of chara.cards || []) {
        const sub = `card/${card.cardId}.jpg`;
        if (isResFile(sub)) pushCg(`res/${sub}`, `${card.name}${card.rarity ? `（${card.rarity}）` : ''}`, { cardId: card.cardId });
      }
      for (const [sub, label] of scenesByOwner.get(chara.id) || []) pushCg(`res/${sub}`, `${label}（场景预览）`);
      for (const card of chara.cards || []) {
        const rel = `res/voice/card/1_${card.cardId}.mp3`;
        if (voiceSeen.has(rel) || !fs.existsSync(localLibraryFile(root, rel))) continue;
        voiceSeen.add(rel);
        voices.push({ file: rel, label: `${card.name}（卡牌语音）`, group: '卡牌语音', downloaded: true });
      }
    } else {
      // 合集卡：卡牌组展示全部卡牌 CG 与语音；剧情组合集无卡牌
      for (const card of chara.cards || []) {
        const sub = `card/${card.cardId}.jpg`;
        if (isResFile(sub)) pushCg(`res/${sub}`, `${card.name}${card.rarity ? `（${card.rarity}）` : ''}`, { cardId: card.cardId });
      }
      for (const [sub, label] of scenesByOwner.get(chara.id) || []) pushCg(`res/${sub}`, `${label}（场景预览）`);
    }
    for (const [sub, label] of moviesByOwner.get(chara.id) || []) {
      const name = sub.slice('movie/'.length);
      const meta = movies[name] || { frame: 1, fps: 12, loop: true };
      motions.push({
        file: `res/${sub}`, label, downloaded: true,
        frame: meta.frame, fps: meta.fps, loop: meta.loop,
        animations: ['播放'], character: chara.id
      });
    }
    for (const [rel, info] of voicesByOwner.get(chara.id) || []) {
      if (voiceSeen.has(rel)) continue;
      voiceSeen.add(rel);
      voices.push({ file: rel, label: info.label, group: info.group, downloaded: true });
    }
    const ownedStories = libStories.filter((s: any) => s.character === chara.id || (s.characters || []).includes(chara.id));
    let icon: string | null = portraits[0]?.file || cg[0]?.file || null;
    if (chara.kind === 'chara' && sharp) {
      const iconRel = `icons/${chara.id}.jpg`;
      if (fs.existsSync(localLibraryFile(root, iconRel))) icon = iconRel;
    }
    const item: any = {
      id: chara.id,
      name: chara.name,
      nameJp: chara.name,
      kind: chara.kind || 'chara',
      main: Boolean(chara.main),
      sprites: chara.sprites || [chara.id],
      cards: chara.cards || [],
      icon,
      portraits,
      cg,
      motions,
      hasDynamicCg: motions.length > 0,
      voices,
      stories: ownedStories.map((s: any) => s.id),
      collected: portraits.length > 0 || cg.length > 0 || motions.length > 0 || voices.length > 0 || ownedStories.some((s: any) => s.complete),
      storyAvailable: true,
      cgAvailable: true,
      sortKey: chara.kind === 'chara' ? `${chara.main ? '0' : '1'}_${chara.id}` : `2_${['group-main', 'group-event', 'group-cards'].indexOf(chara.id)}`
    };
    outCharacters.push(item);
  }
  outCharacters.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  const stats = {
    characters: outCharacters.length,
    portraits: outCharacters.reduce((n: number, c: any) => n + c.portraits.length, 0),
    stories: libStories.length,
    downloadedStories: libStories.filter((s: any) => s.downloaded).length,
    cgImages: outCharacters.reduce((n: number, c: any) => n + c.cg.length, 0),
    motions: outCharacters.reduce((n: number, c: any) => n + (c.motions?.length || 0), 0),
    portraitImages: outCharacters.reduce((n: number, c: any) => n + c.portraits.length, 0),
    cards: outCharacters.reduce((n: number, c: any) => n + (c.cards?.length || 0), 0),
    voices: outCharacters.reduce((n: number, c: any) => n + c.voices.length, 0)
  };
  const index = {
    version: 1,
    game: 'jyogakuen',
    generatedAt: new Date().toISOString(),
    characters: outCharacters,
    stories: libStories,
    movies,
    images: [],
    audio: [],
    skeletons: [],
    stats
  };
  writeJson(path.join(root, 'library/index.json'), index);
  return { ...index, issues: [] };
}

function moviesFileExists(root: string): boolean {
  try { return fs.existsSync(localLibraryFile(root, 'res/movie/movie.json')); } catch { return false; }
}
