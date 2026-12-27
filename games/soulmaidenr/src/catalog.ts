import fs from 'node:fs';
import path from 'node:path';
import { BUNDLE_PATH_PREFIX, VERSIONS_URL, csvCacheDir, catalogMetaPath, libraryDir } from './config.ts';
import { AssetIndex, getAssetIndex } from './asset-index.ts';
import { fetchCdn, ensureBundleFile, mapLimit, readJson, writeJsonAtomic, writeFileAtomic, slugToken } from './source.ts';
import { parseCsv } from './csv.ts';
import { runWorker } from './unity.ts';
import { imageRelativePath } from './media.ts';

export type CsvRow = Record<string, string>;

export interface StaticImageTask { file: string; token: string; preferH: boolean }

export interface StoryStep {
  speaker: string;
  text: string;
  bg: string;
  bgm: string;
  voice: string;
  sfx: string;
  sfxLoop: boolean;
  l: { t: string; a: string } | null;
  m: { t: string; a: string } | null;
  r: { t: string; a: string } | null;
  o: { t: string; a: string } | null;
  speakerSlot: string;
  mask: boolean;
}

export interface StoryFile {
  id: string;
  title: string;
  category: string;
  character: string;
  characters: string[];
  dialogue: number;
  voiceTotal: number;
  steps: StoryStep[];
}

export interface StoryMeta {
  id: string;
  file: string;
  title: string;
  category: string;
  character: string;
  characters: string[];
  dialogue: number;
  voiceTotal: number;
  downloaded: boolean;
  complete: boolean;
  builtIn: boolean;
  tags?: string[];
}

interface ModelLayerRef {
  u: string;
  role: 'bg' | 'main' | 'fg';
}

export interface SkeletonItem {
  id: string;
  kind: 'portrait';
  u: string;
  layers?: ModelLayerRef[];
  animations: string[];
  defaultAnimation: string;
}

export interface CharacterEntry {
  id: string;
  name: string;
  title?: string;
  desc?: string;
  icon?: string;
  stories: string[];
  storyAvailable: boolean;
  voiceAvailable: boolean;
  cgAvailable: boolean;
  collected: boolean;
  portraits: Array<{ phase: string; label: string; model?: string; file?: string; u?: string; preferH?: boolean }>;
  cg: Array<{ file: string; title?: string; u?: string; preferH?: boolean }>;
  motions: Array<{ file: string; label: string; title: string; u: string; kind: string; layers?: ModelLayerRef[]; animations: string[]; defaultAnimation: string }>;
  voices: Array<{ file: string; group: string; label: string; text?: string; u: string }>;
  [key: string]: unknown;
}

export interface LibraryIndex {
  characters: CharacterEntry[];
  stories: StoryMeta[];
  skeletons: SkeletonItem[];
  images: unknown[];
  audio: unknown[];
  stats?: Record<string, number>;
}

export interface CatalogBuildResult {
  library: LibraryIndex;
  storyFiles: Record<string, StoryFile>;
  staticImages: StaticImageTask[];
  iconTasks: Array<{ key: string; token: string }>;
  iconBundle: string;
}

export function cleanText(s: string): string {
  return String(s || '')
    .replace(/\[NAME\]/gi, '監督者')
    .replace(/\[(?:[0-9a-fA-F]{6}|[-/bBuUiI])\]/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

export function iconFileStem(iconToken: string): string {
  return String(iconToken || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'icon';
}

function csvLookup(texts: Record<string, string>): (name: string) => CsvRow[] {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(texts)) map.set(path.basename(k).toLowerCase(), v);
  return (name: string) => {
    const t = map.get(name.toLowerCase());
    return t ? parseCsv(t) : [];
  };
}

function splitTokens(v: string): string[] {
  return String(v || '').split(/[|]+/).map(s => s.trim()).filter(Boolean);
}

function layerRoleOf(token: string): 'bg' | 'main' | 'fg' {
  const base = token.replace(/#.*$/, '').replace(/_dmm$/i, '').toLowerCase();
  if (base.endsWith('_bb') || base.endsWith('_b')) return 'bg';
  if (base.endsWith('_f')) return 'fg';
  return 'main';
}

// Build a single multi-layer scene ordered bottom-to-top (bg -> main -> fg).
function buildSceneLayers(tokens: string[]): ModelLayerRef[] {
  const seen = new Set<string>();
  const out: ModelLayerRef[] = [];
  for (const raw of tokens) {
    const u = raw.trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push({ u, role: layerRoleOf(u) });
  }
  const rank = { bg: 0, main: 1, fg: 2 } as const;
  return out.sort((a, b) => rank[a.role] - rank[b.role]);
}

function slotOf(token: string | undefined, anim: string | undefined): { t: string; a: string } | null {
  const t = String(token || '').trim();
  if (!t || t.toLowerCase() === 'heiping') return null;
  return { t, a: String(anim || '').trim() };
}

export function rowsToSteps(rows: CsvRow[], lang: Record<string, string>): StoryStep[] {
  const out: StoryStep[] = [];
  for (const r of rows) {
    const text = cleanText(lang[String(r['对话内容'] || '').trim()] || '');
    const spk = cleanText(lang[String(r.Name || '').trim()] || '');
    const bgRaw = String(r.Background_dmm || r.Background || '').trim();
    const bg = bgRaw ? bgRaw.split('|')[0].trim() : '';
    const bgm = String(r.BGM || '').trim();
    const voice = String(r.Voice || '').trim();
    const sfxRaw = String(r.Sfx || '').trim();
    const l = slotOf(r.CharacterLeft, r.AnimLeft);
    const m = slotOf(r.CharacterMiddle, r.AnimMiddle);
    const rt = slotOf(r.CharacterRight, r.AnimRight);
    const o = slotOf(r.CharacterOthers, r.AnimOthers);
    if (!text && !l && !m && !rt && !o && !bg && !bgm && !voice && !sfxRaw) continue;
    out.push({
      speaker: spk,
      text,
      bg,
      bgm,
      voice,
      sfx: sfxRaw,
      sfxLoop: String(r.SfxLoop || '') === '1',
      l, m, r: rt, o,
      speakerSlot: String(r.Speaker || '').trim(),
      mask: String(r.ShowMask || '') === '1',
    });
  }
  return out;
}

const STORY_TYPE_LABEL: Record<string, string> = {
  '1': '羁绊剧情',
  '2': '支线剧情',
  '3': '角色 R18',
  '4': '角色剧情',
};

export function buildCatalog(
  texts: Record<string, string>,
  lang: Record<string, string>,
  idx: AssetIndex,
  prevLibrary?: LibraryIndex | null,
): CatalogBuildResult {
  const get = csvLookup(texts);
  const cardRows = get('card_data.csv');
  const deRows = get('DialogEditor.csv').filter(r => String(r.is_dmm || '').trim() !== '2');
  const siRows = get('DialogSimpleInfo.csv');
  const csRows = get('card_story_config.csv');
  const hsRows = get('HeroSoundMap.csv');

  const prevById = new Map<string, CharacterEntry>((prevLibrary?.characters || []).map(c => [String(c.id), c]));

  // Group cards by card_name (non-empty), id = minimum numeric guid.
  const groupsMap = new Map<string, CsvRow[]>();
  for (const r of cardRows) {
    const k = String(r.card_name || '').trim();
    if (!k) continue;
    const arr = groupsMap.get(k) || [];
    arr.push(r);
    groupsMap.set(k, arr);
  }
  const groups: Array<{ key: string; id: string; rows: CsvRow[] }> = [];
  for (const [key, rows] of groupsMap) {
    rows.sort((a, b) => (Number(a.guid) || 0) - (Number(b.guid) || 0));
    const nums = rows.map(r => Number(r.guid)).filter(n => Number.isFinite(n) && n > 0);
    const id = nums.length ? String(Math.min(...nums)) : `c${slugToken(key).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 10)}`;
    groups.push({ key, id, rows });
  }
  groups.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  const usedIds = new Set<string>();
  for (const g of groups) {
    if (usedIds.has(g.id)) g.id = `${g.id}-${slugToken(g.key).slice(-4).toLowerCase()}`;
    usedIds.add(g.id);
  }
  const guidToChar = new Map<string, string>();
  for (const g of groups) for (const r of g.rows) guidToChar.set(String(r.guid), g.id);

  // Group voices by ResName (= card guid)
  const voicesByRes = new Map<string, Array<{ key: string; sound: string; text: string }>>();
  for (const r of hsRows) {
    const res = String(r.ResName || '').trim();
    const sound = String(r.Sound || '').trim();
    if (!res || !sound) continue;
    const arr = voicesByRes.get(res) || [];
    arr.push({ key: String(r.Key || '').trim(), sound, text: cleanText(lang[String(r.Text || '').trim()] || '') });
    voicesByRes.set(res, arr);
  }

  const dialogRows = new Map<string, CsvRow[]>();
  for (const r of deRows) {
    const did = String(r.DialogID || '').trim();
    if (!did) continue;
    const arr = dialogRows.get(did) || [];
    arr.push(r);
    dialogRows.set(did, arr);
  }

  const siByDid = new Map<string, CsvRow>();
  for (const r of siRows) {
    const did = String(r.DialogID || '').trim();
    if (did && !siByDid.has(did)) siByDid.set(did, r);
  }
  const siTitle = (did: string, fallback: string): string => {
    const si = siByDid.get(did);
    if (si) {
      const t = cleanText(lang[String(si.Title || '').trim()] || '');
      const n = cleanText(lang[String(si.Name || '').trim()] || '');
      if (t && n && t !== n) return `${t} · ${n}`;
      if (t || n) return t || n;
    }
    const num = did.replace(/^Dialog/i, '');
    const lt = cleanText(lang[`DialogSimpleInfo_Title_${num}`] || '');
    return lt || fallback;
  };

  const covered = new Set<string>();
  const storyFiles: Record<string, StoryFile> = {};
  const allMetas: StoryMeta[] = [];
  const charStoryIds = new Map<string, string[]>();

  const addStory = (characterId: string, idBase: string, title: string, category: string, rows: CsvRow[], tags?: string[]) => {
    const steps = rowsToSteps(rows, lang);
    if (steps.length < 2) return;
    let id = idBase.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (!id) id = `story-${slugToken(title + characterId).toLowerCase()}`;
    if (storyFiles[id]) id = `${id}-${slugToken(title).toLowerCase().slice(0, 6)}`;
    const dialogue = steps.filter(s => s.text).length;
    const voiceTotal = steps.filter(s => s.voice).length;
    const characters = characterId === 'main' || characterId === 'extra' ? [characterId] : [characterId];
    const sf: StoryFile = { id, title, category, character: characterId, characters, dialogue, voiceTotal, steps };
    storyFiles[`stories/${id}.json`] = sf;
    allMetas.push({
      id, file: `stories/${id}.json`, title, category, character: characterId, characters,
      dialogue, voiceTotal, downloaded: true, complete: true, builtIn: true, ...(tags?.length ? { tags } : {}),
    });
    const list = charStoryIds.get(characterId) || [];
    list.push(id);
    charStoryIds.set(characterId, list);
  };

  // 1. card_story_config linked stories
  const csSorted = csRows.slice().sort((a, b) => {
    const ta = Number(a.story_type) || 0, tb = Number(b.story_type) || 0;
    if (ta !== tb) return ta - tb;
    const sa = Number(a.card_sid) || 0, sb = Number(b.card_sid) || 0;
    if (sa !== sb) return sa - sb;
    return (Number(a.index) || 0) - (Number(b.index) || 0);
  });
  const perCharSeq = new Map<string, number>();
  for (const cs of csSorted) {
    const cardSid = String(cs.card_sid || '').trim();
    const cid = guidToChar.get(cardSid);
    if (!cid) continue;
    const chain = String(cs.dialog_id || '').split('#').map(s => s.trim()).filter(Boolean);
    const rows: CsvRow[] = [];
    for (const did of chain) {
      const r = dialogRows.get(did);
      if (r) { rows.push(...r); covered.add(did); }
    }
    if (!rows.length) continue;
    const st = String(cs.story_type || '').trim();
    const category = STORY_TYPE_LABEL[st] || '角色剧情';
    const seq = (perCharSeq.get(`${cid}|${category}`) || 0) + 1;
    perCharSeq.set(`${cid}|${category}`, seq);
    const charName = cleanText(lang[groups.find(g => g.id === cid)?.key || ''] || '');
    let title = cleanText(lang[String(cs.title || '').trim()] || '');
    if (!title || /^Story\d*$/i.test(title)) {
      const firstDid = chain[0] || '';
      const stTitle = siTitle(firstDid, '');
      title = stTitle && stTitle.length < 40 ? `${charName || '角色'} · ${stTitle}` : `${charName || '角色'} · ${category} ${seq}`;
    }
    addStory(cid, `story-${cid}-${st || '0'}-${seq}`, title, category, rows, category === '角色 R18' ? ['R18'] : undefined);
  }

  // 2. DialogSimpleInfo main stories not already covered
  let mainSeq = 0;
  for (const si of siRows) {
    const did = String(si.DialogID || '').trim();
    if (!did || covered.has(did)) continue;
    const rows = dialogRows.get(did) || [];
    if (!rows.length) continue;
    const title = siTitle(did, `主线 ${++mainSeq}`);
    mainSeq++;
    covered.add(did);
    addStory('main', `main-${did.toLowerCase()}`, title, '主线剧情', rows);
  }

  // 3. Remaining unlinked dialogs with substantial content
  const extraMap = new Map<string, CsvRow[]>();
  const didPrefixOrder: string[] = [];
  for (const [did, rows] of dialogRows) {
    if (covered.has(did)) continue;
    const steps = rowsToSteps(rows, lang);
    const dialogue = steps.filter(s => s.text).length;
    if (steps.length < 6 || dialogue < 3) continue;
    if (did.startsWith('Dialog11')) {
      const title = siTitle(did, `主线补遗 · ${did.replace(/^Dialog/i, '')}`);
      addStory('main', `main-${did.toLowerCase()}`, title, '主线剧情', rows);
      covered.add(did);
    } else {
      // Group Dialog19xxx activity series by numeric block or keep individually under extra
      if (!extraMap.has(did)) { extraMap.set(did, rows); didPrefixOrder.push(did); }
    }
  }
  for (const did of didPrefixOrder) {
    const rows = extraMap.get(did)!;
    const firstSpk = cleanText(lang[String(rows.find(r => r.Name)?.Name || '').trim()] || '');
    const title = siTitle(did, `${firstSpk ? `${firstSpk} · ` : ''}${did.replace(/^Dialog/i, '剧情 ')}`);
    addStory('extra', `extra-${did.toLowerCase().replace(/_/g, '-')}`, title, '活动与番外', rows);
  }

  // Merge main stories into `main` pseudo-character (roleContent will read charStoryIds or filter by s.character/characters)
  // Ensure main & extra meta character ids match actual characters in library below.

  const staticImages = new Map<string, StaticImageTask>();
  const skeletons: SkeletonItem[] = [];
  const skelIds = new Set<string>();
  const characters: CharacterEntry[] = [];

  for (const g of groups) {
    const r0 = g.rows[0];
    const name = cleanText(lang[g.key] || g.key);
    const desc = cleanText(lang[String(r0.desc || '').trim()] || '');
    const iconToken = g.rows.map(r => String(r.card_icon_DMM || r.card_icon || '').trim()).find(Boolean) || '';
    const iconKey = iconToken ? iconFileStem(iconToken) : '';

    const portraits: CharacterEntry['portraits'] = [];
    const cg: CharacterEntry['cg'] = [];
    const motions: CharacterEntry['motions'] = [];
    const seenNormModel = new Set<string>();
    const seenMModel = new Set<string>();
    const seenCgFile = new Set<string>();

    const addStatic = (tokenRaw: string, label: string, target: 'portrait' | 'cg', preferH = false) => {
      const t = String(tokenRaw || '').trim();
      if (!t || t.toLowerCase() === 'heiping' || /empty$/i.test(t)) return;
      const img = idx.resolveImage(t, preferH);
      if (!img) return;
      const file = imageRelativePath(img, t);
      staticImages.set(file, { file, token: t, preferH });
      if (target === 'portrait') {
        if (portraits.some(p => p.file === file)) return;
        portraits.push({ phase: `p${portraits.length + 1}`, label, file, u: t, preferH });
      } else {
        if (seenCgFile.has(file)) return;
        seenCgFile.add(file);
        cg.push({ file, title: label, u: t, preferH });
      }
    };

    // Normal Live2D/Spine立绘 from `live2d` — each CSV string is ONE multi-layer scene, not separate models
    const seenNormScenes = new Set<string>();
    let skelNum = 0;
    for (const r of g.rows) {
      const tokens = splitTokens(r.live2d).filter(t => t && !t.includes('#H') && t.toLowerCase() !== 'heiping');
      const layers = buildSceneLayers(tokens);
      if (!layers.some(l => l.role === 'main')) continue;
      const sig = layers.map(l => l.u).join('|');
      if (seenNormScenes.has(sig)) continue;
      seenNormScenes.add(sig);
      const mainL = layers.find(l => l.role === 'main') || layers[0];
      const m = idx.resolveModel(mainL.u);
      if (!m) continue;
      const stemKey = `${m.kind}|${m.bundleStem}`;
      if (seenNormModel.has(stemKey)) continue;
      seenNormModel.add(stemKey);
      skelNum++;
      const skId = `skel-${slugToken(sig).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
      if (!skelIds.has(skId)) {
        skelIds.add(skId);
        skeletons.push({ id: skId, kind: 'portrait', u: mainL.u, layers, animations: ['idle'], defaultAnimation: 'idle' });
      }
      portraits.push({ phase: `p${portraits.length + 1}`, label: skelNum === 1 ? '动态立绘' : `动态立绘 ${skelNum}`, model: skId });
    }

    // Static half-body portraits
    const halfTokens: string[] = [];
    for (const r of g.rows) {
      for (const t of splitTokens(r.half_body)) if (!halfTokens.includes(t)) halfTokens.push(t);
    }
    for (const t of halfTokens) addStatic(t, portraits.length ? `静态立绘 ${portraits.length}` : '角色立绘', 'portrait', false);

    // R18 dynamic scenes from live2d_DMM (and #H tokens in live2d), grouped as multi-layer composites
    const seenR18Scenes = new Set<string>();
    const r18SceneTokens: string[][] = [];
    for (const r of g.rows) {
      const dmmTokens = splitTokens(r.live2d_DMM).filter(t => t && t.toLowerCase() !== 'heiping');
      if (dmmTokens.length) r18SceneTokens.push(dmmTokens);
      const liveHTokens = splitTokens(r.live2d).filter(t => t && t.includes('#H'));
      if (liveHTokens.length && !dmmTokens.length) r18SceneTokens.push(liveHTokens);
    }
    let mNum = 0;
    for (const rawTokens of r18SceneTokens) {
      const layers = buildSceneLayers(rawTokens);
      if (!layers.some(l => l.role === 'main')) continue;
      const sig = layers.map(l => l.u).join('|');
      if (seenR18Scenes.has(sig)) continue;
      seenR18Scenes.add(sig);
      const mainL = layers.find(l => l.role === 'main') || layers[0];
      const m = idx.resolveModel(mainL.u);
      if (!m) continue;
      if (seenMModel.has(m.bundleStem)) continue;
      seenMModel.add(m.bundleStem);
      mNum++;
      const u = mainL.u;
      motions.push({
        file: `motion-${slugToken(m.bundleStem)}`,
        label: mNum === 1 ? 'R18 动态立绘' : `R18 动态 ${mNum}`,
        title: mNum === 1 ? 'R18 动态立绘' : `R18 动态 ${mNum}`,
        u,
        kind: m.kind,
        layers,
        animations: ['idle'],
        defaultAnimation: 'idle',
      });
    }

    // Static card backgrounds + R18 half-body stills + dmm_image into CG gallery
    for (const r of g.rows) {
      for (const b of splitTokens(r.background)) addStatic(b, `背景卡面 ${cg.length + 1}`, 'cg', false);
      for (const b of splitTokens(r.background_DMM)) addStatic(b, `背景卡面 ${cg.length + 1}`, 'cg', true);
      for (const h of splitTokens(r.half_body_DMM)) if (h.includes('#H') || h.toLowerCase().startsWith('halfbody')) addStatic(h, `R18 立绘 ${cg.length + 1}`, 'cg', true);
    }
    // Attach character story cover images (dmm_image) into CG gallery
    const cIdx = csRows.filter(cs => guidToChar.get(String(cs.card_sid || '')) === g.id);
    for (const cs of cIdx) {
      const dim = String(cs.dmm_image || cs.image || '').trim();
      if (dim) addStatic(dim, `剧情 CG ${cg.length + 1}`, 'cg', dim.includes('#H'));
    }

    // Character voices
    const voiceSeen = new Set<string>();
    const voices: CharacterEntry['voices'] = [];
    for (const r of g.rows) {
      for (const v of voicesByRes.get(String(r.guid)) || []) {
        if (voiceSeen.has(v.sound.toLowerCase())) continue;
        const stem = idx.resolveAudio(v.sound);
        if (!stem) continue;
        voiceSeen.add(v.sound.toLowerCase());
        const grp = v.key || 'voice';
        voices.push({
          file: '', // filled after audio export or via voice resolve in entry? Use deterministic path
          group: grp,
          label: v.text || `${grp} ${voices.length + 1}`,
          ...(v.text ? { text: v.text } : {}),
          u: v.sound,
        });
      }
    }
    // Deterministic voice file path must match resolveAudioMedia output!
    for (const v of voices) v.file = `media/audio/${slugToken(v.u.toLowerCase())}.m4a`;
    // Note: resolveAudioMedia may output .ogg/.wav if source not m4a — keep collect updating file on export, and use u via profile? Shell uses item.file directly.
    // To guarantee static file match, audio export in Python converts to .m4a (AAC) — verified audio samples are m4a.

    const storyIds = charStoryIds.get(g.id) || [];
    const prev = prevById.get(g.id);
    characters.push({
      id: g.id,
      name: name || `角色 ${g.id}`,
      title: desc ? desc.slice(0, 60) : undefined,
      desc,
      icon: iconKey ? `media/icons/${iconKey}.png` : undefined,
      stories: storyIds,
      storyAvailable: true,
      voiceAvailable: voices.length > 0,
      cgAvailable: true,
      hasDynamicCg: motions.length > 0,
      collected: prev?.collected ?? false,
      portraits,
      cg,
      motions,
      voices,
      ...(prev && (prev as Record<string, unknown>).collectedCount ? { collectedCount: (prev as Record<string, unknown>).collectedCount } : {}),
    });
  }

  // Story pseudo-characters for unassigned main/extra stories
  const mainIds = charStoryIds.get('main') || [];
  if (mainIds.length) {
    characters.push({
      id: 'main', name: '主线剧情', title: '全主线章节（含未解锁）', desc: '主线剧情合集',
      stories: mainIds, storyAvailable: true, voiceAvailable: false, cgAvailable: false, collected: false,
      portraits: [], cg: [], motions: [], voices: [],
    });
  }
  const extraIds = charStoryIds.get('extra') || [];
  if (extraIds.length) {
    characters.push({
      id: 'extra', name: '活动与番外', title: '活动剧情与特殊对话', desc: '未归入角色卡的活动剧情、序章与特殊对话',
      stories: extraIds, storyAvailable: true, voiceAvailable: false, cgAvailable: false, collected: false,
      portraits: [], cg: [], motions: [], voices: [],
    });
  }

  const library: LibraryIndex = {
    characters,
    stories: allMetas,
    skeletons,
    images: [],
    audio: [],
    stats: {
      characters: characters.length,
      stories: allMetas.length,
      skeletons: skeletons.length,
      portraits: characters.reduce((n, c) => n + (c.portraits || []).length, 0),
      cg: characters.reduce((n, c) => n + (c.cg || []).length, 0),
    },
  };

  const iconBundle = idx.getBundle('allatlas_heroicon_atlas')?.urlFile || '';
  const iconMap = new Map<string, string>();
  for (const c of characters) {
    if (!c.icon) continue;
    const iconRow = g0IconFor(characters, gIconLookup(groups), c.id);
    if (iconRow) iconMap.set(c.icon.replace(/^media\/icons\//, '').replace(/\.png$/, ''), iconRow);
  }
  const iconTasks = [...iconMap.entries()].map(([key, token]) => ({ key, token }));

  return { library, storyFiles, staticImages: [...staticImages.values()], iconTasks, iconBundle };
}

function gIconLookup(groups: Array<{ id: string; rows: CsvRow[] }>): Map<string, string> {
  const m = new Map<string, string>();
  for (const g of groups) {
    const tok = g.rows.map(r => String(r.card_icon_DMM || r.card_icon || '').trim()).find(Boolean) || '';
    if (tok) m.set(g.id, tok);
  }
  return m;
}
function g0IconFor(_characters: CharacterEntry[], lookup: Map<string, string>, id: string): string {
  return lookup.get(id) || '';
}

// ---------------------------------------------------------------- Live CSV & manifest sync

interface ManifestBundle { id: number; name: string; size: number; hash: string; deps: number[]; isRaw?: boolean }
interface ManifestAsset { id: number; dir: number; name: string; bundle: number }
interface BuildManifest { bundles: ManifestBundle[]; assets: ManifestAsset[]; dirs: string[] }

export type BundleRow = [string, string, number, string, string[], string];
export interface RawBundleIndex { version: number; bundles: BundleRow[]; assets: Record<string, string[]> }

export function buildRuntimeIndexFromManifests(gb: BuildManifest, hgb?: BuildManifest | null, extra?: BuildManifest[]): RawBundleIndex {
  // Bundle ids are manifest-local and collide across GameBuild/HGameBuild — namespace by manifest index.
  const manifests: BuildManifest[] = [gb, ...(hgb ? [hgb] : []), ...(extra || [])];
  const stemByKey = new Map<string, string>();
  const prefabByStem = new Map<string, string>();
  const namesByStem = new Map<string, Set<string>>();
  const assetMap = new Map<string, string[]>();

  const pushAsset = (basename: string, stem: string) => {
    const k = basename.toLowerCase();
    const arr = assetMap.get(k) || [];
    if (!arr.includes(stem)) arr.push(stem);
    assetMap.set(k, arr);
  };

  manifests.forEach((m, mIdx) => {
    for (const b of m.bundles || []) {
      const key = `${mIdx}:${b.id}`;
      const n = String(b.name || '').toLowerCase();
      const stem = n.endsWith('.ab') ? n.slice(0, -3) : n;
      stemByKey.set(key, stem);
    }
  });

  manifests.forEach((m, mIdx) => {
    for (const a of m.assets || []) {
      const stem = stemByKey.get(`${mIdx}:${a.bundle}`);
      if (!stem) continue;
      const nm = String(a.name || '').toLowerCase();
      const base = path.posix.basename(nm);
      const ext = path.posix.extname(base);
      const set = namesByStem.get(stem) || new Set<string>();
      set.add(nm);
      set.add(base);
      namesByStem.set(stem, set);
      if (nm.endsWith('.prefab') && !prefabByStem.has(stem)) prefabByStem.set(stem, base);
      if (['.png', '.jpg', '.jpeg', '.ogg'].includes(ext)) pushAsset(base, stem);
    }
  });

  const outBundles: BundleRow[] = [];
  const seenStem = new Set<string>();
  manifests.forEach((m, mIdx) => {
    for (const b of m.bundles || []) {
      const stem = stemByKey.get(`${mIdx}:${b.id}`) || '';
      if (!stem || seenStem.has(stem)) continue;
      seenStem.add(stem);
      const base = String(b.name || '').replace(/\.ab$/i, '');
      const urlFile = `${base}_${b.hash}.ab`;
      const set = namesByStem.get(stem) || new Set<string>();
      let kind = 'other';
      const hasSkelOrAtlas = [...set].some(n => n.endsWith('.skel.bytes') || n.endsWith('.atlas.txt') || n.endsWith('.skel') || n.endsWith('.atlas'));
      if (hasSkelOrAtlas) kind = 'spine';
      else if (stem.startsWith('l2dmodel_') || stem.startsWith('h_l2dmodel_')) kind = 'l2d';
      else if (stem.startsWith('audio_')) kind = 'audio';
      else if (stem.startsWith('alltexture_') || stem.startsWith('h_halltexture_') || stem.startsWith('allatlas_')) kind = 'img';
      const deps: string[] = [];
      for (const d of b.deps || []) {
        const ds = stemByKey.get(`${mIdx}:${d}`);
        if (ds && ds !== 'shaders' && !deps.includes(ds)) deps.push(ds);
      }
      outBundles.push([stem, urlFile, b.size || 0, kind, deps, prefabByStem.get(stem) || '']);
    }
  });
  const assetsObj: Record<string, string[]> = {};
  for (const [k, v] of assetMap) assetsObj[k] = v;
  return { version: 1, bundles: outBundles, assets: assetsObj };
}

export async function fetchCsvTextsAndIndex(root: string, onProgress?: (msg: string, done?: number, total?: number) => void): Promise<{ texts: Record<string, string>; lang: Record<string, string> }> {
  const getJson = async (urlFile: string) => {
    const r = await fetchCdn(BUNDLE_PATH_PREFIX + encodeURIComponent(urlFile), 8, 120000);
    if (r.status !== 200) throw new Error(`清单下载失败 ${urlFile}: HTTP ${r.status}`);
    return JSON.parse(r.body.toString('utf8'));
  };
  onProgress?.('下载版本与构建清单');
  const ver = await getJson(path.posix.basename(VERSIONS_URL));
  const entryFile = (name: string) => (ver.data || []).find((d: { name: string; file: string }) => d.name === name)?.file as string | undefined;
  const gbFile = entryFile('GameBuild');
  const hgbFile = entryFile('HGameBuild');
  const ccbFile = entryFile('ClientCsvBuild');
  const scbFile = entryFile('ShareCsvBuild');
  if (!gbFile || !ccbFile || !scbFile) throw new Error('版本清单缺少 GameBuild / ClientCsvBuild / ShareCsvBuild');
  const [gb, hgb, ccb, scb] = await Promise.all([
    getJson(gbFile),
    hgbFile ? getJson(hgbFile) : Promise.resolve(null),
    getJson(ccbFile),
    getJson(scbFile),
  ]);

  const runtimeIdx = buildRuntimeIndexFromManifests(gb, hgb);
  writeJsonAtomic(path.join(root, 'metadata', 'soulmaidenr-index.json'), runtimeIdx);

  // Collect all CSV bundles from client + share manifests
  const csvUrlFiles: string[] = [];
  for (const m of [ccb, scb]) {
    for (const b of m.bundles || []) {
      const name = String(b.name || '');
      if (!name.toLowerCase().endsWith('.ab')) continue;
      const base = name.slice(0, -3);
      const uf = `${base}_${b.hash}.ab`;
      if (!csvUrlFiles.includes(uf)) csvUrlFiles.push(uf);
    }
  }
  onProgress?.(`下载 CSV 资源包（${csvUrlFiles.length} 个）`, 0, csvUrlFiles.length);
  let done = 0;
  const files = await mapLimit(csvUrlFiles, 6, async uf => {
    const f = await ensureBundleFile(uf, root);
    done++;
    if (done % 10 === 0 || done === csvUrlFiles.length) onProgress?.(`下载 CSV 资源包`, done, csvUrlFiles.length);
    return f;
  });

  const outDir = csvCacheDir(root);
  onProgress?.('解包 CSV 与本地化文本');
  // Batch in groups of 6 bundles per worker call to bound memory
  const batches: string[][] = [];
  for (let i = 0; i < files.length; i += 6) batches.push(files.slice(i, i + 6));
  await mapLimit(batches, 3, batch => runWorker({ op: 'csv', files: batch, outDir }, 600000));

  const texts: Record<string, string> = {};
  for (const f of fs.readdirSync(outDir)) {
    if (f.toLowerCase().endsWith('.csv')) texts[f] = fs.readFileSync(path.join(outDir, f), 'utf8');
  }
  const lang: Record<string, string> = {};
  for (const [fn, t] of Object.entries(texts)) {
    if (!fn.toLowerCase().startsWith('lang_content')) continue;
    for (const row of parseCsv(t)) {
      const k = row.key;
      if (k && row.lang_jp) lang[k] = row.lang_jp;
    }
  }
  writeJsonAtomic(path.join(root, 'cache', 'lang.json'), lang);
  writeFileAtomic(path.join(root, 'cache', 'csv-ready'), String(Date.now()));
  return { texts, lang };
}

export async function syncCatalogToDisk(root: string, onProgress?: (msg: string, done?: number, total?: number) => void): Promise<LibraryIndex> {
  const { texts, lang } = await fetchCsvTextsAndIndex(root, onProgress);
  return writeCatalogFromTexts(root, texts, lang);
}

export function writeCatalogFromTexts(root: string, texts: Record<string, string>, lang: Record<string, string>): LibraryIndex {
  const idx = getAssetIndex(root);
  const prevLibFile = path.join(libraryDir(root), 'index.json');
  const prevLib = readJson<LibraryIndex | null>(prevLibFile, null);
  const built = buildCatalog(texts, lang, idx, prevLib);
  const libDir = libraryDir(root);
  fs.mkdirSync(path.join(libDir, 'stories'), { recursive: true });
  for (const [rel, sf] of Object.entries(built.storyFiles)) {
    writeJsonAtomic(path.join(root, 'library', rel), sf);
  }
  // Also cache catalog build meta for collect runs (static image list & icon tasks)
  writeJsonAtomic(path.join(root, 'cache', 'catalog-build-meta.json'), {
    staticImages: built.staticImages,
    iconTasks: built.iconTasks,
    iconBundle: built.iconBundle,
  });
  // Fill animation lists from already-exported model bundles on disk so selects are populated without re-export
  const fillAnims = (u: string): string[] | null => {
    const d = readJson<{ animations?: string[] } | null>(path.join(libraryDir(root), 'models', slugToken(u), '_done.json'), null);
    return Array.isArray(d?.animations) && d.animations.length ? d.animations : null;
  };
  for (const s of built.library.skeletons || []) {
    const a = fillAnims(s.u);
    if (a) s.animations = a;
  }
  for (const c of built.library.characters) {
    for (const m of c.motions || []) {
      const a = fillAnims(m.u);
      if (a) m.animations = a;
    }
  }
  writeJsonAtomic(prevLibFile, built.library);
  writeJsonAtomic(catalogMetaPath(root), { version: 1, game: 'soulmaidenr', generatedAt: new Date().toISOString(), characters: built.library.characters.length, stories: built.library.stories.length });
  return built.library;
}
