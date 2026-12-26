import fs from 'node:fs';
import path from 'node:path';
import { BGM_TABLE, GAME_ID, VALID_SCOPES } from './constants.ts';
import { CocosIndex } from './cocos.ts';
import { getSource, readJsonFile, writeJsonFile, type FetchFn } from './source.ts';
import { compileLikeStory, compileStory, storyFileId, type HeroBrief, type StoryDoc, type StoryMeta } from './story.ts';

export function mapLimit<T, R>(items: Iterable<T>, limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const list = Array.from(items);
  const out = new Array<R>(list.length);
  let cursor = 0;
  async function run() {
    for (;;) {
      const i = cursor++;
      if (i >= list.length) return;
      out[i] = await worker(list[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, list.length || 1));
  return Promise.all(Array.from({ length: n }, async () => { await run(); })).then(() => out);
}

function dictText(dict: Record<string, unknown[]>, id: unknown): string {
  const entry = dict?.[String(id)];
  return entry && entry[1] ? String(entry[1]).trim() : '';
}

function moduleSection(mainJs: string, name: string): string {
  const marker = `System.register("chunks:///_virtual/${name}"`;
  const start = mainJs.indexOf(marker);
  if (start < 0) return '';
  const next = mainJs.indexOf('System.register("chunks:///_virtual/', start + marker.length);
  return mainJs.slice(start, next > start ? next : start + 5 * 1024 * 1024);
}

export interface HeroRecord {
  id: string;
  heroId: number;
  name: string;
  cv: string;
  artists: string[];
  rarityId: number | null;
  rarityLabel: string;
  bio: string;
  portraitFile: string;     // vdrawing PNG basename
  listIcon: string;         // list icon basename
  fxFile: string;           // banner PNG basename
  spine: string;            // cocos path without .atlas or ''
  spineD: string;           // cocos path without .atlas or ''
  voices: Array<{ tag: string; label: string; group: string; voiceKey: string }>;
}

export interface LikeRecord {
  heroId: string;
  unlockLv: number;
  title: string;
  text: string;
}

export function parseHeroes(mainJs: string, dict: Record<string, unknown[]>, index: CocosIndex): HeroRecord[] {
  const sec = moduleSection(mainJs, 'hero_data.ts');
  const matches = Array.from(sec.matchAll(/\b[a-zA-Z_$]\w*\[(\d+)\]=\{hero_name:/g));
  const out: HeroRecord[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const heroId = Number(m[1]);
    const start = m.index! + m[0].indexOf('{');
    const end = i + 1 < matches.length ? matches[i + 1].index! + matches[i + 1][0].indexOf('{') : sec.length;
    const block = sec.slice(start, end);
    const fields: Record<string, string | number> = {};
    const re = /(\w+):(?:"((?:\\.|[^"\\])*)"|(-?\d+))/g;
    for (;;) {
      const f = re.exec(block);
      if (!f) break;
      if (f[2] == null) fields[f[1]] = Number(f[3]);
      else fields[f[1]] = f[2];
    }
    const id = String(heroId);
    if (!heroId || seen.has(id)) continue;
    seen.add(id);

    const portraitFile = String(fields.hero_vcw_icon || '').split('/').pop() || '';
    const listIcon = String(fields.hero_list_icon || '').split('/').pop() || '';
    const fxFile = String(fields.role_share_img || '').split('/').pop() || '';
    let spine = String(fields.hero_cutin || fields.hero_des_spi || '').replace(/\.atlas$/, '');
    if (!/^hd\/armatures\/lihuispine\/Lihui_/.test(spine)) {
      spine = `hd/armatures/lihuispine/Lihui_${String(heroId).padStart(3, '0')}`;
    }
    if (!index.find(spine, 'sp.SkeletonData') && !index.find(spine)) spine = '';
    let spineD = spine.replace('/lihuispine/', '/lihuispine_D/');
    if (spineD && !index.find(spineD, 'sp.SkeletonData') && !index.find(spineD)) spineD = '';

    const voices: HeroRecord['voices'] = [];
    const addVoice = (voiceKey: string, label: string, group: string, idx: number) => {
      voices.push({ tag: `${id}-${idx + 1}`, label, group, voiceKey });
    };
    // Collect voice AudioClips from c.paths.
    const allPaths: Array<[string, number]> = [];
    for (const e of index.byPath.values()) for (const entry of e) if (entry.type === 'cc.AudioClip') allPaths.push([entry.path, entry.uidx]);
    let normalN = 0, battleN = 0, pgN = 0;
    const herobsRe = new RegExp(`^music/herobs/hero0*${heroId}bs`);
    const pugongRe = new RegExp(`^music/heropugong/hero0*${heroId}pg`);
    for (const [cpath] of allPaths) {
      const lower = cpath.toLowerCase();
      if (lower.startsWith(`music/voice/${heroId}/`)) {
        const base = cpath.split('/').pop() || cpath;
        const tail = base.replace(/^char_voice_/i, '');
        let label = tail;
        if (/^summon/i.test(tail)) label = '召唤';
        else if (/^skill/i.test(tail)) label = '技能';
        else {
          const nm = tail.match(/^normal.*_(\d+)$/i);
          normalN += 1;
          label = nm ? `日常 ${normalN}` : `角色语音 ${normalN}`;
          void nm;
        }
        addVoice(cpath, label, '角色语音', voices.length);
      } else if (herobsRe.test(cpath)) {
        battleN += 1;
        addVoice(cpath, `战斗 ${battleN}`, '战斗语音', voices.length);
      } else if (pugongRe.test(cpath)) {
        pgN += 1;
        addVoice(cpath, `普攻 ${pgN}`, '普攻语音', voices.length);
      }
    }

    out.push({
      id, heroId,
      name: dictText(dict, fields.hero_name) || `角色 ${heroId}`,
      cv: dictText(dict, fields.hero_cv),
      artists: [dictText(dict, fields.hero_author)].filter(Boolean),
      rarityId: Number(fields.hero_rank) || null,
      rarityLabel: fields.hero_rank ? `★${fields.hero_rank}` : '',
      bio: dictText(dict, fields.hero_des),
      portraitFile, listIcon, fxFile, spine, spineD,
      voices: voices.slice(0, 60),
    });
  }
  out.sort((a, b) => a.heroId - b.heroId);
  return out;
}

export function parseLikedialog(mainJs: string, dict: Record<string, unknown[]>): LikeRecord[] {
  const sec = moduleSection(mainJs, 'likedialog.ts');
  const out: LikeRecord[] = [];
  const re = /[a-zA-Z_$]\w*\[(\d+)\]=\[/g;
  for (;;) {
    const m = re.exec(sec);
    if (!m) break;
    const heroId = m[1];
    const bracketStart = sec.indexOf('=[', m.index) + 1;
    let depth = 0, end = -1, inStr = false, quote = '';
    for (let p = bracketStart; p < sec.length; p++) {
      const ch = sec[p];
      if (inStr) { if (ch === '\\') p++; else if (ch === quote) inStr = false; continue; }
      if (ch === '"' || ch === "'") { inStr = true; quote = ch; }
      else if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth === 0) { end = p; break; } }
    }
    if (end < 0) continue;
    const body = sec.slice(bracketStart, end + 1);
    for (const objMatch of body.matchAll(/\{[^{}]*\}/g)) {
      const obj = objMatch[0];
      const title = obj.match(/title:"(\d+)"/)?.[1];
      const content = obj.match(/content:"(\d+)"\b/)?.[1] || obj.match(/content:"(\d+)"/)?.[1];
      const lv = obj.match(/unlock_lv:(\d+)/)?.[1];
      if (!title || !content || !lv) continue;
      const text = dictText(dict, content);
      if (text.length < 8) continue;
      out.push({
        heroId, unlockLv: Number(lv),
        title: dictText(dict, title) || `好感故事（好感度 ${lv}）`,
        text,
      });
    }
    re.lastIndex = end + 1;
  }
  return out;
}

function voiceSetFromIndex(index: CocosIndex): Set<string> {
  const set = new Set<string>();
  for (const list of index.byPath.values()) {
    for (const entry of list) {
      if (entry.type === 'cc.AudioClip' && entry.path.startsWith('voice/jp1/')) set.add(entry.path);
    }
  }
  return set;
}

interface VoiceSpec { tag: string; label: string; group: string; voiceKey: string; file?: string }

export function buildCharacterVoices(c: { voices?: VoiceSpec[] }): VoiceSpec[] {
  return (c.voices || []).map(v => ({ tag: v.tag, label: v.label, group: v.group, voiceKey: v.voiceKey, file: v.file || '' }));
}

export interface BuildResult {
  catalogJson: unknown;
  indexJson: unknown;
  storyFiles: Record<string, unknown>;
  characterExtras: Record<string, { bgFiles: string[]; portraitFiles: string[]; faceFiles: string[]; voicePaths: string[] }>;
  rawFailures: string[];
}

export function assembleLibrary(opts: {
  heroes: HeroRecord[];
  likes: LikeRecord[];
  rawStories: Record<string, unknown>; // story name -> Assets
  index: CocosIndex;
  prevCharacterState?: Record<string, unknown>;
}): BuildResult {
  const { heroes, likes, rawStories, index } = opts;
  const voiceSet = voiceSetFromIndex(index);
  const heroBriefs: HeroBrief[] = heroes.map(h => ({ id: h.id, heroId: h.heroId, name: h.name, portraitFile: h.portraitFile }));
  const ctx = { heroes: heroBriefs, voiceSet };
  const heroById = new Map(heroes.map(h => [h.id, h]));

  const storyDocs: Record<string, StoryDoc> = {};
  const storyMetas: StoryMeta[] = [];
  const characterExtras: BuildResult['characterExtras'] = {};
  for (const h of heroes) characterExtras[h.id] = { bgFiles: [], portraitFiles: [], faceFiles: [], voicePaths: [] };
  const rawFailures: string[] = [];
  const usedIds = new Set<string>();
  const usedTitles = new Set<string>();
  const uniqueId = (base: string): string => {
    let id = storyFileId(base) || 'story';
    let n = 2;
    while (usedIds.has(id)) id = `${storyFileId(base)}-${n++}`;
    usedIds.add(id);
    return id;
  };
  const uniqueTitle = (title: string): string => {
    let t = title, n = 2;
    while (usedTitles.has(t)) t = `${title} (${n++})`;
    usedTitles.add(t);
    return t;
  };

  const mergeExtras = (heroId: string, r: { bgFiles: string[]; portraitFiles: string[]; faceFiles: string[]; voicePaths: string[] }) => {
    const ex = characterExtras[heroId];
    if (!ex) return;
    const mergeInto = (dst: string[], src: string[], cap: number) => {
      for (const s of src) if (s && !dst.includes(s) && dst.length < cap) dst.push(s);
    };
    mergeInto(ex.bgFiles, r.bgFiles, 160);
    mergeInto(ex.portraitFiles, r.portraitFiles, 12);
    mergeInto(ex.faceFiles, r.faceFiles, 40);
    mergeInto(ex.voicePaths, r.voicePaths, 1200);
  };

  const pushResult = (r: ReturnType<typeof compileStory>) => {
    if (!r || !r.doc.nodes.length) return;
    const cleanBase = r.doc.id;
    const id = uniqueId(cleanBase);
    r.doc.id = id;
    r.doc.title = uniqueTitle(r.doc.title);
    r.meta.id = id;
    r.meta.title = r.doc.title;
    r.meta.file = `stories/${id}.json`;
    storyDocs[id] = r.doc;
    storyMetas.push(r.meta);
    for (const hid of r.doc.characters) mergeExtras(hid, r);
    mergeExtras('main', { bgFiles: [], portraitFiles: [], faceFiles: [], voicePaths: [] });
  };

  // 1. Game scripts in sorted order (stable ordering).
  const storyNames = Object.keys(rawStories).filter(n => rawStories[n]).sort();
  for (const name of storyNames) {
    try {
      const r = compileStory(name, rawStories[name], ctx);
      pushResult(r);
    } catch (error) {
      rawFailures.push(`${name}: ${(error as Error).message}`);
    }
  }

  // 2. Likedialog stories.
  let likeCount = 0;
  for (const item of likes) {
    const hero = heroById.get(item.heroId);
    if (!hero) continue;
    const r = compileLikeStory(hero, item.title, item.text, item.unlockLv);
    pushResult(r);
    likeCount++;
  }

  // Build character entries for viewer.
  const allStoryIds = storyMetas.map(s => s.id);
  const characters: any[] = [];

  // Overview character entry first so all stories are browsable in one place.
  const overviewHero = heroes.find(h => h.id === '13') || heroes[0];
  characters.push({
    id: 'main',
    name: '剧情总览（主线 / 支线 / 好感 / 全剧本）',
    cv: '', artists: [], rarityId: null, rarityLabel: '',
    bio: '收录游戏公开 CDN 上的全部剧本 JSON 与好感文本（已内置剧本文件，点开即播；未本地缓存的图片、语音会在首次播放时自动下载并缓存到本地）。',
    icon: '', iconKey: overviewHero?.listIcon || '',
    portraits: overviewHero?.portraitFile ? [{ phase: 'static', label: '封面立绘', file: '', portraitKey: overviewHero.portraitFile }] : [],
    cg: [], voices: [], motions: [],
    stories: allStoryIds, storyCount: allStoryIds.length, storyAvailable: true,
    cgAvailable: false, voiceAvailable: false, collected: false,
    overview: true,
  });

  interface PrevCharState {
    collected?: boolean;
    collectedScopes?: string[];
    portraitFilesMap?: Record<string, string>;
    cgFilesMap?: Record<string, string>;
  }
  for (const h of heroes) {
    const linked = storyMetas.filter(s => s.character === h.id || s.characters.includes(h.id)).map(s => s.id);
    const prev = (opts.prevCharacterState?.[h.id] || {}) as PrevCharState;
    const portraits: any[] = [];
    if (h.portraitFile) portraits.push({ phase: 'static', label: '立绘', file: prev?.portraitFilesMap?.[h.portraitFile] || '', portraitKey: h.portraitFile });
    if (h.spine) portraits.push({ phase: 'spine', label: '动态立绘', file: `spine:${h.spine}`, model: `spine-${h.id}` });
    if (h.spineD) portraits.push({ phase: 'spine-d', label: '动态立绘·解放', file: `spine:${h.spineD}`, model: `spine-d-${h.id}` });

    const cg: any[] = [];
    if (h.fxFile) cg.push({ id: `fx-${h.id}`, label: '角色横幅', file: prev?.cgFilesMap?.[`banner:${h.fxFile}`] || '', bannerKey: h.fxFile });

    characters.push({
      id: h.id, name: h.name, cv: h.cv, artists: h.artists, rarityId: h.rarityId, rarityLabel: h.rarityLabel,
      bio: h.bio, icon: '', iconKey: h.listIcon,
      portraits, cg, voices: buildCharacterVoices(h), motions: [],
      stories: linked, storyCount: linked.length, storyAvailable: linked.length > 0,
      cgAvailable: cg.length > 0, voiceAvailable: h.voices.length > 0,
      collected: prev?.collected === true,
      ...(prev?.collectedScopes ? { collectedScopes: prev.collectedScopes } : {}),
    });
  }

  const skeletons: any[] = [];
  for (const h of heroes) {
    if (h.spine) skeletons.push({
      id: `spine-${h.id}`, kind: 'portrait', label: `${h.name} 动态立绘`,
      file: `spine:${h.spine}`, cocosPath: h.spine,
      animations: ['effect1', 'effect2'], defaultAnimation: 'effect1',
    });
    if (h.spineD) skeletons.push({
      id: `spine-d-${h.id}`, kind: 'portrait', label: `${h.name} 动态立绘·解放`,
      file: `spine:${h.spineD}`, cocosPath: h.spineD,
      animations: ['effect1', 'effect2'], defaultAnimation: 'effect1',
    });
  }

  const stats = {
    characters: heroes.length + 1,
    stories: storyMetas.length,
    gameStories: storyNames.length,
    likeStories: likeCount,
    dialogues: storyMetas.reduce((sum, s) => sum + s.dialogue, 0),
    voices: storyMetas.reduce((sum, s) => sum + s.voiceTotal, 0),
    skeletons: skeletons.length,
  };

  const catalogJson = {
    version: 1, game: GAME_ID, builtAt: new Date().toISOString(), stats,
    heroes, likes: likes.length, stories: storyMetas,
  };
  const indexJson = {
    game: GAME_ID, characters, stories: storyMetas, skeletons,
    images: [], audio: [], stats,
    characterExtras,
    bgm: BGM_TABLE.map((b, i) => ({ index: i, name: b.name, file: b.file })),
  };
  const storyFiles: Record<string, unknown> = {};
  for (const [id, doc] of Object.entries(storyDocs)) storyFiles[`stories/${id}.json`] = doc;

  return { catalogJson, indexJson, storyFiles, characterExtras, rawFailures };
}

export function writeLibraryToDisk(root: string, built: BuildResult, { overwriteStories = true }: { overwriteStories?: boolean } = {}): void {
  fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
  for (const [rel, data] of Object.entries(built.storyFiles)) {
    const target = path.join(root, 'library', rel);
    if (!overwriteStories && fs.existsSync(target)) continue;
    writeJsonFile(target, data);
  }
  writeJsonFile(path.join(root, 'metadata/catalog.json'), built.catalogJson);
  writeJsonFile(path.join(root, 'library/index.json'), built.indexJson);
}

/** Download missing raw story JSONs into cache and rebuild catalog/library. */
export async function syncCatalogData(root: string, fetcher: FetchFn, onProgress?: (state: { phase: string; checked: number; targets: number }) => void, { forceMetadata = false }: { forceMetadata?: boolean } = {}): Promise<BuildResult> {
  const source = getSource(root, fetcher);
  const index = await source.getIndex(forceMetadata);
  onProgress?.({ phase: 'metadata', checked: 0, targets: 0 });
  const mainJs = await source.getMainJs(forceMetadata);
  const dict = await source.getDictionary(forceMetadata);

  const heroes = parseHeroes(mainJs, dict, index);
  const likes = parseLikedialog(mainJs, dict);
  if (!heroes.length) throw new Error('未能从客户端脚本解析角色数据。');

  const storyPaths: string[] = [];
  for (const p of index.byPath.keys()) if (p.startsWith('data/lang/1/story/')) storyPaths.push(p);
  const names = storyPaths.map(p => p.slice('data/lang/1/story/'.length)).filter(n => /^[a-z0-9_]{1,64}$/.test(n)).sort();

  const rawStories: Record<string, unknown> = {};
  let done = 0, failed = 0;
  await mapLimit(names, 14, async name => {
    try {
      rawStories[name] = await source.getRawStoryAssets(name);
    } catch { failed++; }
    done++;
    if (done % 50 === 0 || done === names.length) onProgress?.({ phase: 'stories', checked: done, targets: names.length });
  });

  onProgress?.({ phase: 'build', checked: names.length, targets: names.length });
  const prevIndex = readJsonFile<{ characters?: Array<{ id: string }> } | null>(path.join(root, 'library/index.json'), null);
  const prevCharacterState: Record<string, unknown> = {};
  for (const c of prevIndex?.characters || []) prevCharacterState[c.id] = c;

  const built = assembleLibrary({ heroes, likes, rawStories, index, prevCharacterState });
  built.rawFailures.push(...(failed ? [`${failed} 个剧本拉取失败`] : []));
  writeLibraryToDisk(root, built, { overwriteStories: true });
  return built;
}

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  if (!VALID_SCOPES.includes(s as any)) throw Object.assign(new Error(`不支持的下载范围：${s}`), { status: 400 });
  return s;
}
