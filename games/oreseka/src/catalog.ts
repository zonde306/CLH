import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { GAME_ID, GAME_NAME, SCOPES, type CanonicalScope } from './config.ts';
import { mapsPath } from './config.ts';
import { ensureBundle, ensureCatalogBundleNames, getSourceInfo, readJson, writeFileAtomic, writeJsonAtomic } from './source.ts';
import { runWorker } from './unity.ts';
import { type MapCharacter, type OreskaMaps } from './media.ts';

export interface CatalogDataCharacter {
  charId: number;
  cnum: number;
  romaji: string;
  name: string;
  lore: string;
}

export interface CatalogDataStep {
  name: string;
  text: string;
  bgm: string;
  voice: string;
  moan: string;
  moanLoop: boolean;
  r18: Array<{ cnum: number; pose: number; variant: number; anim: string; loop: boolean }>;
  hintCnum: number;
}

export interface CatalogDataStory {
  storyId: number;
  category: 'main' | 'r18';
  title: string;
  startIndex: number;
  steps: CatalogDataStep[];
}

export interface CatalogDataFile {
  characters: CatalogDataCharacter[];
  stories: CatalogDataStory[];
  speakerCounts: Record<string, number>;
}

export function canonicalId(id: unknown): string | null {
  const s = String(id ?? '').trim().toLowerCase();
  if (s === 'main') return 'main';
  const m = /^c?(\d{1,2})$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 1 || n > 30) return null;
  return `c${String(n).padStart(2, '0')}`;
}

export function collectionScope(scope: unknown): CanonicalScope {
  const raw = String(scope || 'all').trim().toLowerCase();
  if (raw === 'ui') return 'all';
  if (raw === 'story-ui') return 'stories';
  if (raw in SCOPES) return raw as CanonicalScope;
  throw new Error(`无效的下载分类: ${String(scope)}`);
}

export function charIdFromStoryId(storyId: number): number {
  return Number(String(storyId).padStart(10, '0').slice(0, 6));
}

export function buildSpeakerMap(
  characters: Array<{ cnum: number; name: string }>,
  speakerCounts: Record<string, number> = {},
): Record<string, number> {
  const map: Record<string, number> = {};
  const register = (name: string, cnum: number) => {
    const k = name.trim();
    if (k && !(k in map)) map[k] = cnum;
  };
  for (const ch of characters) {
    register(ch.name, ch.cnum);
    if (ch.name.includes('・')) register(ch.name.split('・')[0], ch.cnum);
  }
  register('リオナ', 1);
  register('白虎リン', 8);
  register('ルチアナ', 23);
  for (const raw of Object.keys(speakerCounts)) {
    if (map[raw]) continue;
    const cleaned = raw.replace(/[：:（(【\[].*$/, '').trim();
    if (map[cleaned]) map[raw] = map[cleaned];
  }
  return map;
}

export function storySlug(story: { category: string; storyId: number }): string {
  return `${story.category === 'r18' ? 'r18' : 'main'}-${story.storyId}`;
}

function cleanSpeakerName(raw: string): string {
  return raw.replace(/[：:（(【\[].*$/, '').trim();
}

export function buildStoryJson(
  story: CatalogDataStory,
  maps: Pick<OreskaMaps, 'characters' | 'bgNames' | 'speakerCnum'>,
  defaultBgs: string[],
  firstThumbByCnum: Record<number, string> = {},
) {
  const slug = storySlug(story);
  let heroCnum = 0;
  let heroCharId = '';
  if (story.category === 'r18') {
    const prefix = charIdFromStoryId(story.storyId);
    const ch = maps.characters.find(c => c.charId === prefix) || maps.characters.find(c => c.cnum === prefix % 1000);
    heroCnum = ch?.cnum || 1;
    heroCharId = ch ? `c${String(ch.cnum).padStart(2, '0')}` : 'main';
  } else {
    heroCharId = 'main';
    const firstHint = story.steps.find(s => s.hintCnum > 0 && s.hintCnum <= 30)?.hintCnum;
    heroCnum = firstHint || 1;
  }
  const bg = defaultBgs.length ? defaultBgs[story.storyId % defaultBgs.length] : (maps.bgNames[0] || '');
  const steps = story.steps.map(st => {
    const clean = cleanSpeakerName(st.name);
    const isPlayerName = st.name === 'オレ' || clean === 'オレ';
    const cnum = maps.speakerCnum[st.name] || maps.speakerCnum[clean] || (st.hintCnum >= 1 && st.hintCnum <= 30 ? st.hintCnum : 0);
    return {
      name: st.name.replace(/[：:]\s*$/, ''),
      text: st.text,
      bgm: st.bgm,
      voice: st.voice,
      moan: st.moan,
      moanLoop: st.moanLoop,
      r18: st.r18.map(r => ({
        u: `${r.cnum}:${r.pose}`,
        key: `${r.cnum}:${r.pose}:${r.variant}`,
        anim: r.anim,
        loop: r.loop,
        cnum: r.cnum,
      })),
      char: isPlayerName ? 0 : cnum,
    };
  });
  return {
    id: slug,
    storyId: story.storyId,
    title: story.title,
    category: story.category,
    categoryLabel: story.category === 'r18' ? 'H ストーリー' : 'メインストーリー',
    adult: story.category === 'r18',
    character: heroCharId,
    charCnum: heroCnum,
    bg,
    defaultCg: firstThumbByCnum[heroCnum] || '',
    steps,
  };
}

export interface BuildIndexResult {
  index: Record<string, unknown>;
  storyFiles: Record<string, unknown>;
  stats: Record<string, number>;
}

export function buildOutputsFromData(maps: OreskaMaps, data: CatalogDataFile) {
  const defaultBgs = maps.bgNames.filter(n => /^SceneBack_\d+$/.test(n));
  const firstThumbByCnum: Record<number, string> = {};
  for (const c of maps.characters) firstThumbByCnum[c.cnum] = c.staticCgThumbs[0] ? `media/cg/${c.staticCgThumbs[0]}.png` : '';
  const storyFiles: Record<string, unknown> = {};
  const storyMetas: Array<Record<string, unknown>> = [];
  for (const st of data.stories) {
    const sj = buildStoryJson(st, maps, defaultBgs, firstThumbByCnum);
    const dialogue = st.steps.filter(s => s.text && s.text.trim().length > 0).length;
    storyFiles[`library/stories/${sj.id}.json`] = sj;
    storyMetas.push({
      id: sj.id,
      storyId: st.storyId,
      title: sj.title,
      character: sj.character,
      characters: sj.character === 'main' ? ['main'] : [sj.character],
      file: `stories/${sj.id}.json`,
      category: sj.category,
      categoryLabel: sj.categoryLabel,
      adult: sj.adult,
      tags: sj.adult ? ['R18', '内置', '日语配音'] : ['内置', '日语配音'],
      downloaded: true,
      builtIn: true,
      complete: true,
      dialogue,
    });
  }

  const characters: Array<Record<string, unknown>> = [];
  const skeletons: Array<Record<string, unknown>> = [];
  characters.push({
    id: 'main',
    name: 'メインストーリー',
    nameJa: 'メインストーリー',
    icon: 'media/icons/C01_01.png',
    bio: `全 ${maps.bgNames.length ? data.stories.filter(s => s.category === 'main').length : ''} 篇主线剧情（日文配音原文），全部剧本无需解锁直接阅读。`,
    portraits: [],
    cg: [],
    motions: [],
    voices: [],
    storyAvailable: true,
  });

  for (const c of maps.characters) {
    const cid = `c${String(c.cnum).padStart(2, '0')}`;
    const skelId = `portrait-${cid}`;
    skeletons.push({
      id: skelId,
      kind: 'portrait',
      label: '动态立绘',
      character: cid,
      spineKind: 'portrait',
      mk: 'portrait',
      u: String(c.cnum),
      charId: c.cnum,
      defaultAnimation: 'idle',
      animations: ['idle'],
      file: skelId,
    });
    const motions: Array<Record<string, unknown>> = [];
    for (const pose of Object.keys(c.r18Bundles).sort()) {
      motions.push({
        id: `r18-${cid}-${pose}`,
        kind: 'portrait',
        label: pose === '1' ? 'R18 情景 I' : 'R18 情景 II',
        spineKind: 'cg',
        mk: 'r18',
        u: `${c.cnum}:${pose}`,
        charId: c.cnum,
        defaultAnimation: 'normal',
        animations: ['normal', 'harder', 'dash', 'done'],
        file: `r18-motion-${c.cnum}-${pose}`,
      });
    }
    if (!motions.length) {
      motions.push({
        id: `motion-${cid}`,
        kind: 'portrait',
        label: '动态立绘动作',
        spineKind: 'portrait',
        mk: 'portrait',
        u: String(c.cnum),
        charId: c.cnum,
        defaultAnimation: 'idle',
        animations: ['idle'],
        file: `portrait-motion-${c.cnum}`,
      });
    }
    const cg = [
      { id: `card-${cid}`, label: '卡面立绘', file: `media/cg/${c.cardSprite}.png` },
      ...c.staticCgThumbs.map(t => ({ id: `cg-${t}`, label: t, file: `media/cg/${t}.png` })),
    ];
    const voices = [
      { id: `${cid}-VOICE-00`, label: 'キャラクターボイス 1', group: '角色语音', tag: '角色语音', file: `media/voice/${cid.toUpperCase()}/VOICE-00.m4a` },
      { id: `${cid}-VOICE-01`, label: 'キャラクターボイス 2', group: '角色语音', tag: '角色语音', file: `media/voice/${cid.toUpperCase()}/VOICE-01.m4a` },
      { id: `${cid}-VOICE-02`, label: 'キャラクターボイス 3', group: '角色语音', tag: '角色语音', file: `media/voice/${cid.toUpperCase()}/VOICE-02.m4a` },
      { id: `${cid}-VOICE-03`, label: 'キャラクターボイス 4', group: '角色语音', tag: '角色语音', file: `media/voice/${cid.toUpperCase()}/VOICE-03.m4a` },
      { id: `${cid}-VOICE-04`, label: 'キャラクターボイス 5', group: '角色语音', tag: '角色语音', file: `media/voice/${cid.toUpperCase()}/VOICE-04.m4a` },
      { id: `${cid}-VOICE-CUTIN`, label: '切り込みボイス', group: '角色语音', tag: '技能语音', file: `media/voice/${cid.toUpperCase()}/VOICE-CUTIN.m4a` },
      { id: `${cid}-VOICE-GIFT`, label: 'プレゼントボイス', group: '角色语音', tag: '好感语音', file: `media/voice/${cid.toUpperCase()}/VOICE-GIFT.m4a` },
    ];
    const charR18 = storyMetas.filter(s => s.character === cid);
    characters.push({
      id: cid,
      name: c.name,
      nameJa: c.name,
      nameEn: c.romaji || c.name,
      icon: `media/icons/${c.iconSprite}.png`,
      bio: c.lore || `${c.name}（Character${String(c.cnum).padStart(2, '0')}）`,
      portraits: [
        { phase: 'spine', label: '动态立绘', model: skelId },
        { phase: 'card', label: '卡面立绘', file: `media/cg/${c.cardSprite}.png` },
      ],
      cg,
      hasDynamicCg: Object.keys(c.r18Bundles).length > 0,
      motions,
      storyCount: charR18.length,
      storyAvailable: true,
      voices,
      voiceKeys: [],
      collected: false,
    });
  }

  const stats = {
    characters: maps.characters.length,
    stories: storyMetas.length,
    mainStories: storyMetas.filter(s => s.category === 'main').length,
    r18Stories: storyMetas.filter(s => s.category === 'r18').length,
    r18Bundles: Object.values(maps.characters.reduce<Record<string, number>>((acc, c) => {
      acc[c.cnum] = Object.keys(c.r18Bundles).length;
      return acc;
    }, {})).reduce((a, b) => a + b, 0),
    backgrounds: maps.bgNames.length,
  };
  const index = {
    version: 1,
    game: GAME_ID,
    updatedAt: new Date().toISOString(),
    masterVersion: maps.resourceVersion,
    stats,
    characters,
    stories: storyMetas,
    skeletons,
    images: [],
    audio: [],
  };
  return { index, storyFiles, stats };
}

export function writeSeedArchiveFromFiles(root: string, index: Record<string, unknown>, storyFiles: Record<string, unknown>, stats: Record<string, unknown>): number {
  const files: Record<string, unknown> = {
    'library/index.json': index,
    'metadata/catalog.json': { stats, version: 1, updatedAt: new Date().toISOString() },
    'metadata/oreseka-maps.json': readJson(mapsPath(root), {}),
    ...storyFiles,
  };
  const payload = { version: 1, game: GAME_ID, files };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  writeFileAtomic(path.join(root, 'seed', 'catalog.json.gz'), gz);
  return gz.length;
}

export function writeOutputsToDisk(root: string, built: BuildIndexResult & { stats: Record<string, number> }): number {
  fs.mkdirSync(path.join(root, 'library', 'stories'), { recursive: true });
  writeJsonAtomic(path.join(root, 'library', 'index.json'), built.index);
  for (const [rel, content] of Object.entries(built.storyFiles)) {
    writeJsonAtomic(path.join(root, rel), content);
  }
  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), { stats: built.stats, version: 1, updatedAt: new Date().toISOString() });
  return writeSeedArchiveFromFiles(root, built.index, built.storyFiles, built.stats);
}

function findUnique(names: string[], pred: (n: string) => boolean, label: string): string {
  const hits = names.filter(pred);
  if (!hits.length) throw new Error(`Addressables catalog 中未找到 ${label}`);
  hits.sort((a, b) => a.length - b.length);
  return hits[0];
}

export function buildVoiceSpeakerMapsForTests() { return buildSpeakerMap; }

export async function syncCatalog(
  root: string,
  options: { force?: boolean; progress?: (msg: string) => void } = {},
): Promise<{ stats: Record<string, number>; index: Record<string, unknown> }> {
  const progress = options.progress || (() => {});
  const force = !!options.force;
  progress('正在解析 Addressables catalog…');
  const bnames = await ensureCatalogBundleNames(root, force);

  const configName = findUnique(bnames, n => /^config_assets_config_[a-f0-9]{32}\.bundle$/.test(n), 'config 表');
  const storyName = findUnique(bnames, n => n.includes('storytimelinedata_18_jp') && n.endsWith('.bundle'), '日文主线剧本 18_jp');
  const sharedLocName = findUnique(bnames, n => n.startsWith('localization-assets-shared_assets_all_'), '本地化共享表');
  const jaLocName = findUnique(bnames, n => n.startsWith('localization-string-tables-japanese('), '日文本地化表');
  const bgName = findUnique(bnames, n => /^ui_assets_ui-sceneback_sceneback_[a-f0-9]{32}\.bundle$/.test(n), '背景图包');

  progress('正在下载配置、剧本与本地化 bundle…');
  const [configAb, storyAb, sharedAb, jaAb, bgAb] = await Promise.all([
    ensureBundle(root, configName),
    ensureBundle(root, storyName),
    ensureBundle(root, sharedLocName),
    ensureBundle(root, jaLocName),
    ensureBundle(root, bgName),
  ]);

  progress('正在用 Python 解析角色表、72 篇日文剧本与本地化字符串…');
  const cacheOut = path.join(root, 'cache', 'oreseka-catalog-data.json');
  await runWorker({ cmd: 'catalogData', configAb, storyAb, sharedAb, jaAb, out: cacheOut }, 300000);
  const cdata = readJson<CatalogDataFile | null>(cacheOut, null);
  if (!cdata || !Array.isArray(cdata.characters)) throw new Error('catalogData worker 输出无效');

  progress('正在索引立绘 / R18 Spine / 语音 / BGM bundle 映射…');
  const charImageName = findUnique(bnames, n => /^ui_assets_ui-characterimage_characterimage_[a-f0-9]{32}\.bundle$/.test(n), '角色缩略图包');
  const [charImageAb] = await Promise.all([ensureBundle(root, charImageName)]);

  const svAllByCh: Record<string, string> = {};
  for (const ch of ['01', '04', '05']) {
    const hit = bnames.find(n => new RegExp(`^storyvoice-jp-main-chapter${ch}_assets_all_[a-f0-9]{32}\\.bundle$`).test(n));
    if (hit) svAllByCh[ch] = hit;
  }

  const [bgListRes, thumbListRes, ...svListRes] = await Promise.all([
    runWorker<{ names: string[] }>({ cmd: 'list', ab: bgAb, type: 'Texture2D' }),
    runWorker<{ names: string[] }>({ cmd: 'list', ab: charImageAb, type: 'Texture2D' }),
    ...Object.values(svAllByCh).map(async bn => {
      const ab = await ensureBundle(root, bn);
      const r = await runWorker<{ paths: string[] }>({ cmd: 'list', ab, container: true });
      return { bn, paths: r.paths };
    }),
  ]);
  const mainVoiceAllIds: Record<string, string> = {};
  for (const item of svListRes) {
    const r = item as { bn: string; paths: string[] };
    for (const p of r.paths) {
      const m = /\/JP\/Main\/(\d+)\/[^/]+\.mp3$/i.exec(p);
      if (m) mainVoiceAllIds[m[1]] = r.bn;
    }
  }

  const bgmBundleByKey: Record<string, string> = {};
  const bgmKeys = new Set<string>();
  for (const st of cdata.stories) for (const s of st.steps) if (s.bgm) bgmKeys.add(s.bgm);
  for (const k of bgmKeys) {
    const b = findBgmBundleName(k, bnames);
    if (b) bgmBundleByKey[k] = b;
  }

  const characters: MapCharacter[] = cdata.characters.map((c: CatalogDataCharacter) => {
    const pad2 = String(c.cnum).padStart(2, '0');
    const portraitBundle = bnames.find(n => new RegExp(`^animation_assets_animation-characterillustration_character0*${c.cnum}_[a-f0-9]{32}\\.bundle$`).test(n)) || '';
    const r18Bundles: Record<string, string> = {};
    for (const pose of [1, 2]) {
      const rb = bnames.find(n => new RegExp(`^animation_assets_animation-characterstory_character0*${c.cnum}_pose${pose}_[a-f0-9]{32}\\.bundle$`).test(n));
      if (rb) r18Bundles[String(pose)] = rb;
    }
    const storyVoiceBundle = bnames.find(n => new RegExp(`^storyvoice-jp-character-c${pad2}_assets_all_[a-f0-9]{32}\\.bundle$`).test(n)) || '';
    const charVoiceBundle = bnames.find(n => new RegExp(`^audio_assets_audio-charactervoice_charactervoice_c${pad2}_[a-f0-9]{32}\\.bundle$`).test(n)) || '';
    return {
      cnum: c.cnum,
      charId: c.charId,
      romaji: c.romaji || '',
      name: c.name,
      lore: c.lore,
      portraitBundle,
      r18Bundles,
      storyVoiceBundle,
      charVoiceBundle,
      iconSprite: `C${pad2}_01`,
      cardSprite: `C${pad2}_01_L`,
      headSprite: `CardQHead_C${pad2}_01`,
      staticCgThumbs: (thumbListRes.names || []).filter(n => new RegExp(`^thumbnail_c${pad2}_`, 'i').test(n)).sort(),
    };
  });

  const maps: OreskaMaps = {
    version: 1,
    game: GAME_ID,
    resourceVersion: (await getSourceInfo(root)).resourceVersion,
    cdnBase: (await getSourceInfo(root)).cdnBase,
    updatedAt: new Date().toISOString(),
    characters,
    bgBundle: bgName,
    bgNames: (bgListRes.names || []).filter(n => n.startsWith('SceneBack_')).sort((a, b) => {
      const na = Number(a.replace(/\D/g, '')) || 999, nb = Number(b.replace(/\D/g, '')) || 999;
      return na - nb || a.localeCompare(b);
    }),
    iconHeadBundle: findUnique(bnames, n => /^ui_assets_ui-cardqhead_cardqhead_[a-f0-9]{32}\.bundle$/.test(n), '小头像包'),
    cardHeadBundle: findUnique(bnames, n => /^ui_assets_ui-cardhead_cardhead_[a-f0-9]{32}\.bundle$/.test(n), '方头像包'),
    cardImageBundle: findUnique(bnames, n => /^ui_assets_ui-cardimage_cardimage_[a-f0-9]{32}\.bundle$/.test(n), '卡面图包'),
    charImageBundle: charImageName,
    bgmBundleByKey,
    mainVoiceAllIds,
    bundleNames: bnames,
    speakerCnum: buildSpeakerMap(characters, cdata.speakerCounts || {}),
  };

  writeJsonAtomic(mapsPath(root), maps);
  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), { version: 1, game: GAME_NAME });
  const built = buildOutputsFromData(maps, cdata);
  const seedBytes = writeOutputsToDisk(root, built);
  progress(`完成：${built.stats.characters} 位角色、${built.stats.stories} 篇内置日文剧本（主线 ${built.stats.mainStories}、R18 ${built.stats.r18Stories}），种子 ${(seedBytes / 1024).toFixed(0)}KB。`);
  return { stats: built.stats, index: built.index };
}

export function findBgmBundleName(bgmPath: string, bnames: string[]): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const stem = norm(bgmPath.split('/').pop() || '').replace(/mp3$/, '');
  const candidates = bnames.filter(n => n.startsWith('audio_assets_audio-bgm_bgm_'));
  for (const n of candidates) {
    if (n.includes(`bgm_${stem}`) || (stem.length >= 11 && norm(n).includes(stem.slice(-11)))) return n;
  }
  return null;
}

let staticMediaRunning: Promise<void> | null = null;

/** Extract icons, card art, R18 preview thumbnails and character voice m4a into library/. */
export function ensureStaticMedia(root: string, onProgress?: (msg: string) => void, options: { includeVoices?: boolean } = {}): Promise<void> {
  if (staticMediaRunning) return staticMediaRunning;
  const p = ensureStaticMediaInner(root, onProgress, options).finally(() => { staticMediaRunning = null; });
  staticMediaRunning = p;
  return p;
}

async function ensureStaticMediaInner(root: string, onProgress?: (msg: string) => void, options: { includeVoices?: boolean } = {}): Promise<void> {
  const mapsPathFile = mapsPath(root);
  if (!fs.existsSync(mapsPathFile)) return;
  const maps = readJson<OreskaMaps | null>(mapsPathFile, null);
  if (!maps) return;
  const includeVoices = options.includeVoices !== false;

  onProgress?.('正在导出角色头像、卡面与 R18 预览图…');
  const [chAb, cardAb, ciAb] = await Promise.all([
    ensureBundle(root, maps.cardHeadBundle),
    ensureBundle(root, maps.cardImageBundle),
    ensureBundle(root, maps.charImageBundle),
  ]);
  await Promise.all([
    runWorker({
      cmd: 'image', ab: chAb, outDir: path.join(root, 'library', 'media', 'icons'),
      sprites: [...maps.characters.map(c => c.iconSprite), 'CardQHead_MainCharacter', ...maps.characters.map(c => c.headSprite)],
    }, 180000),
    runWorker({
      cmd: 'image', ab: cardAb, outDir: path.join(root, 'library', 'media', 'cg'),
      sprites: maps.characters.map(c => c.cardSprite),
    }, 180000),
    runWorker({
      cmd: 'image', ab: ciAb, outDir: path.join(root, 'library', 'media', 'cg'),
      prefixes: ['thumbnail_c'],
    }, 180000),
  ]);

  if (!includeVoices) {
    onProgress?.('静态图像导出完成');
    return;
  }
  onProgress?.('正在导出 30 位角色的语音 m4a…');
  let cursor = 0;
  const charVoice = maps.characters.filter(c => c.charVoiceBundle);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= charVoice.length) break;
      const c = charVoice[i];
      const ab = await ensureBundle(root, c.charVoiceBundle);
      const outDir = path.join(root, 'library', 'media', 'voice', `C${String(c.cnum).padStart(2, '0')}`);
      await runWorker({ cmd: 'audio', ab, outDir, extractAll: true }, 180000);
    }
  }));
  onProgress?.('静态图像与角色语音导出完成');
}
