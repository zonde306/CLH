import fs from 'node:fs';
import path from 'node:path';
import { createRemoteFetcher, defaultFetchResource, mapLimit, writeJsonFile, type FetchFn } from './source.ts';
import { parseDataSs, type SheetRow } from './sheet.ts';
import { SCOPES, storyFileName } from './constants.ts';

export type AnyRecord = Record<string, unknown>;

export interface StoryDialog {
  dialogId?: string | number;
  dialogType?: number;
  npcId?: string;
  npcAlias?: string;
  standPos?: number;
  figureAnim?: Array<string | number>;
  figurePos?: Array<number | string>;
  contents?: string[];
  bgm?: string;
  voice?: string | string[];
  voiceVol?: number;
  se?: string;
  seLoop?: number | string;
  seVol?: number;
  scene?: string;
  sceneParams?: Array<number | string>;
  spine?: string | Array<string | number>;
  spineParams?: Array<number | string>;
  trigger?: string;
  triggerParams?: unknown[];
  video?: string;
  videoTap?: number[];
  [key: string]: unknown;
}

export interface StoryRaw {
  chapterId?: string | number;
  sectionId?: string | number;
  sectionName?: string;
  dialogList?: StoryDialog[];
  [key: string]: unknown;
}

export interface StoryEntry {
  id: string;
  kind: 'main' | 'role' | 'adult-main' | 'adult-role';
  title: string;
  characters: string[];
  raw: StoryRaw;
}

export interface RawMeta {
  tables: Record<string, SheetRow[]>;
  godstory: SheetRow[];
  npcs: Record<string, AnyRecord>;
  adultConfig: AnyRecord;
  adultVoices: AnyRecord[];
  bgmMap: Record<string, string>;
  adultStoryIndex: AnyRecord;
}

export function collectionScope(scope: string): string {
  if (!scope || scope === 'ui') return 'all';
  if ((SCOPES as readonly string[]).includes(scope)) return scope;
  throw new Error(`不支持的下载范围：${scope}`);
}

export function str(row: AnyRecord | undefined, key: string): string {
  const v = row?.[key];
  if (v === undefined || v === null) return '';
  return String(v);
}

export function num(row: AnyRecord | undefined, key: string): number {
  const n = Number(row?.[key]);
  return Number.isFinite(n) ? n : 0;
}

function srow(row: SheetRow | undefined, key: string): string { return str(row as AnyRecord | undefined, key); }
function nrow(row: SheetRow | undefined, key: string): number { return num(row as AnyRecord | undefined, key); }

export function makeTranslator(translateRows: SheetRow[]): (text: unknown) => string {
  const tr = new Map<string, string>();
  for (const r of translateRows) tr.set(String(r.q_id), srow(r, 'q_value'));
  return (input: unknown): string => {
    const s = String(input ?? '').trim();
    if (!s) return '';
    const locMatch = s.match(/\[\$loc=(\d+)\]/);
    if (locMatch) {
      const translated = tr.get(locMatch[1]);
      if (translated) return translated.normalize('NFC');
      const stripped = s.replace(/\[\$loc=\d+\]/g, '').trim();
      return (stripped || s).normalize('NFC');
    }
    if (/^\d+$/.test(s) && tr.has(s)) return String(tr.get(s)).normalize('NFC');
    return s.replace(/\[\$loc=\d+\]/g, '').trim().normalize('NFC');
  };
}

const NEEDED_TABLES = new Set([
  'q_god_info', 'q_god', 'q_skin', 'q_translate', 'q_ai_desc', 'q_god_album',
  'q_god_click_anim', 'q_god_gift_anim', 'q_soundevent', 'q_story_episode',
  'q_story_chapter', 'q_role_story', 'q_role_story_god', 'q_god_avatar',
]);

export async function fetchRawMeta(remote: ReturnType<typeof createRemoteFetcher>, onProgress?: (msg: string) => void): Promise<RawMeta> {
  onProgress?.('正在下载主数据表 data.ss…');
  const dataSs = await remote.fetchText('data.ss', { originTimeoutMs: 180_000 });
  const tables = parseDataSs(dataSs, NEEDED_TABLES);

  onProgress?.('正在下载角色档案 godstory.ss…');
  let godstory: SheetRow[] = [];
  try {
    const gsText = await remote.fetchText('godstory.ss');
    const gsTables = parseDataSs(gsText);
    godstory = gsTables.q_godstory_desc || [];
  } catch { godstory = []; }

  onProgress?.('正在读取 NPC 与 R18 服务端配置…');
  const npcsText = await remote.fetchText('res/jsd/story/dialog_npc.json');
  const npcs = JSON.parse(npcsText) as Record<string, AnyRecord>;

  let adultConfig: AnyRecord = {};
  try { adultConfig = await remote.postApi('api/aichat/adult-config', {}); } catch { adultConfig = {}; }

  let adultVoices: AnyRecord[] = [];
  try {
    const av = await remote.postApi('api/voice/adult-events', {});
    if (Array.isArray(av)) adultVoices = av as AnyRecord[];
    else if (av && Array.isArray((av as AnyRecord).data)) adultVoices = (av as AnyRecord).data as AnyRecord[];
  } catch { adultVoices = []; }

  let bgmMap: Record<string, string> = {};
  try {
    const bm = await remote.postApi('api/bgm/config', {});
    const m = (bm as AnyRecord)?.map;
    if (m && typeof m === 'object') bgmMap = m as Record<string, string>;
  } catch { bgmMap = {}; }

  let adultStoryIndex: AnyRecord = {};
  try { adultStoryIndex = JSON.parse(await remote.fetchText('res/jsd/story/adult/index.json')) as AnyRecord; } catch { adultStoryIndex = {}; }

  return { tables, godstory, npcs, adultConfig, adultVoices, bgmMap, adultStoryIndex };
}

function storyRelPath(kind: string, key: string): string {
  const [c, s] = key.split('-');
  if (kind === 'main') return `res/jsd/story/chapter${c}-${s}.json`;
  if (kind === 'role') return `res/jsd/story/role/chapter${c}-${s}.json`;
  if (kind === 'adult-main') return `res/jsd/story/adult/chapter${c}-${s}.json`;
  return `res/jsd/story/adult/role/chapter${c}-${s}.json`;
}

export async function fetchStoryCatalog(remote: ReturnType<typeof createRemoteFetcher>, meta: RawMeta, onProgress?: (s: { checked: number; targets: number }) => void, opts?: { maxProbes?: number }): Promise<StoryEntry[]> {
  const mainCandidates = new Set<string>();
  for (const r of meta.tables.q_story_episode || []) {
    const id = srow(r, 'q_id');
    if (/^\d+-\d+$/.test(id)) mainCandidates.add(id);
  }
  // Frontier probes for episodes uploaded after the table or unlisted.
  const chapterMaxSec = new Map<number, number>();
  for (const k of mainCandidates) { const [c, s] = k.split('-').map(Number); chapterMaxSec.set(c, Math.max(chapterMaxSec.get(c) || 0, s)); }
  for (let ch = 0; ch <= 30; ch++) {
    const maxS = chapterMaxSec.get(ch) || 0;
    if (ch <= 16) for (let s = 1; s <= Math.max(maxS + 2, 6); s++) mainCandidates.add(`${ch}-${s}`);
    else if (ch <= 22) for (let s = 1; s <= 4; s++) mainCandidates.add(`${ch}-${s}`);
  }
  for (let s = 1; s <= 6; s++) mainCandidates.add(`1000-${s}`);
  void opts;

  const roleChapterIds = new Set<number>();
  for (const r of meta.tables.q_role_story || []) roleChapterIds.add(nrow(r, 'q_chapter'));
  for (const r of meta.tables.q_role_story_god || []) roleChapterIds.add(nrow(r, 'q_god_id'));
  const roleCandidates = new Set<string>();
  for (const ch of roleChapterIds) for (let s = 1; s <= 20; s++) roleCandidates.add(`${ch}-${s}`);
  // Also keep role keys seen in any existing seed/index (passed via q_role_story).
  roleCandidates.add('15007-2'); roleCandidates.add('15007-3');

  const adultMainKeys = Array.isArray(meta.adultStoryIndex.main) ? meta.adultStoryIndex.main.map(String) : [];
  const adultRoleKeys = Array.isArray(meta.adultStoryIndex.role) ? meta.adultStoryIndex.role.map(String) : [];

  const tasks: Array<{ kind: 'main' | 'role' | 'adult-main' | 'adult-role'; key: string; path: string }> = [];
  for (const k of mainCandidates) tasks.push({ kind: 'main', key: k, path: storyRelPath('main', k) });
  for (const k of roleCandidates) tasks.push({ kind: 'role', key: k, path: storyRelPath('role', k) });
  for (const k of adultMainKeys) tasks.push({ kind: 'adult-main', key: k, path: storyRelPath('adult-main', k) });
  for (const k of adultRoleKeys) tasks.push({ kind: 'adult-role', key: k, path: storyRelPath('adult-role', k) });

  const found: Array<{ task: (typeof tasks)[number]; raw: StoryRaw } | null> = new Array(tasks.length).fill(null);
  let checked = 0;
  await mapLimit(tasks, 24, async (task, idx) => {
    try {
      const text = await remote.fetchText(task.path, { originTimeoutMs: 60000 });
      if (text && text.trim().startsWith('{')) {
        const raw = JSON.parse(text) as StoryRaw;
        if (Array.isArray(raw.dialogList) && raw.dialogList.length) found[idx] = { task, raw };
      }
    } catch { /* missing chapters are expected */ }
    checked++;
    if (checked % 40 === 0 || checked === tasks.length) onProgress?.({ checked, targets: tasks.length });
  });

  const tr = makeTranslator(meta.tables.q_translate || []);
  const roleMeta = new Map<string, SheetRow>();
  for (const r of meta.tables.q_role_story || []) roleMeta.set(`${nrow(r, 'q_chapter')}-${nrow(r, 'q_section')}`, r);
  const chapterTitleMap = new Map<string, string>();
  for (const r of meta.tables.q_story_chapter || []) chapterTitleMap.set(String(nrow(r, 'q_id')), srow(r, 'q_title'));
  const episodeTitleMap = new Map<string, { title: string; desc: string }>();
  for (const r of meta.tables.q_story_episode || []) {
    episodeTitleMap.set(srow(r, 'q_id'), { title: srow(r, 'q_title'), desc: srow(r, 'q_skip_desc') });
  }

  const results: StoryEntry[] = [];
  for (const item of found) {
    if (!item) continue;
    const { task, raw } = item;
    const [c, s] = task.key.split('-');
    const id = `${task.kind}-${task.key}`;
    const epInfo = episodeTitleMap.get(`${c}-${s}`);
    const chapTitle = chapterTitleMap.get(c) || '';
    let title = String(epInfo?.title || raw.sectionName || `第 ${s} 节`);
    if (task.kind === 'main') {
      const prefix = c === '1000' ? '番外' : `第${c}章`;
      title = `${prefix}${chapTitle ? ` ${chapTitle}` : ''} · ${title}`;
    }
    if (task.kind === 'role') {
      const rm = roleMeta.get(`${c}-${s}`);
      const tag = rm ? srow(rm, 'q_tag') : '';
      const qt = rm ? srow(rm, 'q_title') : `第${s}话`;
      const tagPart = tag ? `${tag} · ` : '';
      title = `${tagPart}${qt}（${task.key}）`;
    }
    if (task.kind === 'adult-main') title = `R18 · ${title}`;
    if (task.kind === 'adult-role') title = `R18 · ${title}`;

    // Link characters by NPC alias/name and speaker voice tags.
    const charSet = new Set<string>();
    if (task.kind === 'role' || task.kind === 'adult-role') charSet.add(c);
    const dialogs = raw.dialogList || [];
    for (const d of dialogs) {
      const alias = String(d.npcAlias || '').normalize('NFC').trim();
      if (alias && charSet.size < 6 && task.kind === 'main') {
        const nameMatches = strMatchGods(meta, alias, tr);
        for (const g of nameMatches) charSet.add(g);
      }
      const vs = Array.isArray(d.voice) ? d.voice : ([d.voice].filter(Boolean) as unknown[]);
      for (const v of vs) {
        const m = String(v).match(/voice_(?:story|talk|normal|head|other)_c?\d{0,4}_(\d{5})|voice_story_c(\d{3})_/);
        void m;
        const gm = String(v).match(/_(\d{5})_\d+$/);
        if (gm && task.kind === 'main') {
          const gid = String(Number(gm[1]));
          if (meta.tables.q_god_info.some(g => String(g.q_id) === gid) && charSet.size < 6) charSet.add(gid);
        }
      }
    }
    void c;
    results.push({ id, kind: task.kind, title, characters: [...charSet], raw });
  }

  // Deterministic order: main by chapter/section, role by god/section, then adult.
  const orderRank = (k: StoryEntry['kind']) => {
    if (k === 'main') return 0;
    if (k === 'role') return 1;
    if (k === 'adult-main') return 2;
    return 3;
  };
  results.sort((a, b) => {
    if (orderRank(a.kind) !== orderRank(b.kind)) return orderRank(a.kind) - orderRank(b.kind);
    const [ac, as] = a.id.split('-').slice(1, 3).map(Number);
    const [bc, bs] = b.id.split('-').slice(1, 3).map(Number);
    return ac - bc || as - bs;
  });
  return results;
}

function strMatchGods(meta: RawMeta, alias: string, tr: (t: unknown) => string): string[] {
  const out: string[] = [];
  for (const g of meta.tables.q_god_info || []) {
    const name = tr(g.q_name);
    if (name && (name === alias || name.startsWith(`${alias}(`))) {
      out.push(String(g.q_id));
      if (name === alias) return [String(g.q_id)]; // exact name wins immediately
    }
  }
  return out;
}

function buildVoicePools(godId: number, soundRows: SheetRow[], adultVoices: AnyRecord[]): Record<string, string[]> {
  const pools: Record<string, string[]> = { head: [], chest: [], lower: [], other: [], touch: [] };
  for (const r of soundRows) {
    const qid = nrow(r, 'q_id');
    if (Math.floor(qid / 10000) !== godId) continue;
    const sound = srow(r, 'q_sound');
    if (!sound.startsWith('voice_')) continue;
    const code = qid % 10000;
    let bucket = '';
    if (code >= 3600 && code < 3700) bucket = 'head';
    else if (code >= 3700 && code < 3800) bucket = 'chest';
    else if (code >= 3800 && code < 3900) bucket = 'lower';
    else if (code >= 3900 && code < 4000) bucket = 'other';
    if (bucket && !pools[bucket].includes(sound)) pools[bucket].push(sound);
  }
  for (const r of adultVoices) {
    const qid = num(r, 'q_id');
    if (Math.floor(qid / 10000) !== godId) continue;
    const sound = str(r, 'q_sound');
    if (!sound) continue;
    const code = qid % 10000;
    let bucket = 'touch';
    if (code >= 3700 && code < 3800) bucket = 'chest';
    else if (code >= 3800 && code < 3900) bucket = 'lower';
    if (!pools[bucket].includes(sound)) pools[bucket].push(sound);
  }
  for (const k of Object.keys(pools)) if (!pools[k].length) pools[k] = pools.other.length ? pools.other : pools.head;
  pools.touch = [...new Set([...pools.head, ...pools.other])];
  return pools;
}

interface InteractiveZones { idle: string[]; head: string[]; chest: string[]; lower: string[]; other: string[] }

function buildInteractiveConfig(clickRows: AnyRecord[], godId: number, sceneId: number): { zones: InteractiveZones } {
  const zones: InteractiveZones = { idle: [], head: [], chest: [], lower: [], other: [] };
  const addRows = (rows: AnyRecord[]) => {
    for (const r of rows) {
      const anim = str(r, 'q_anim_name');
      if (!anim) continue;
      const z = str(r, 'q_click_zone');
      if (z === 'idle' && zones.idle.length < 6 && !zones.idle.includes(anim)) zones.idle.push(anim);
      else if (z === 'head' && zones.head.length < 6 && !zones.head.includes(anim)) zones.head.push(anim);
      else if (z === 'chest' && zones.chest.length < 6 && !zones.chest.includes(anim)) zones.chest.push(anim);
      else if (z === 'lower' && zones.lower.length < 6 && !zones.lower.includes(anim)) zones.lower.push(anim);
      else if (z === 'other' && zones.other.length < 4 && !zones.other.includes(anim)) zones.other.push(anim);
    }
  };
  addRows(clickRows.filter(r => num(r, 'q_god_id') === godId && num(r, 'q_scene_id') === sceneId));
  if (!zones.idle.length || !zones.head.length || !zones.chest.length) {
    addRows(clickRows.filter(r => num(r, 'q_god_id') === godId));
  }
  if (!zones.idle.length) zones.idle = ['idle'];
  return { zones };
}

function presetsForZones(zones: InteractiveZones): string[] {
  return ['idle', 'head', 'chest', 'lower', 'other'].filter(k => {
    const key = k as keyof InteractiveZones;
    return zones[key] && zones[key].length > 0;
  });
}

function cgKeyToSpineResource(storyCg: string): string {
  return storyCg; // e.g. 'adult/r18_025_v2' -> res/avatar/adult/r18_025_v2.skel
}

export function buildCatalogFromEntries(meta: RawMeta, entries: StoryEntry[], opts?: { availableSkins?: Set<string>; availableAvatars?: Set<string> }) {
  const tr = makeTranslator(meta.tables.q_translate || []);
  const gods = meta.tables.q_god_info || [];
  const godExtras = new Map<number, SheetRow>();
  for (const r of meta.tables.q_god || []) godExtras.set(nrow(r, 'q_id'), r);
  const storyDesc = new Map<number, SheetRow>();
  for (const r of meta.godstory || []) storyDesc.set(nrow(r, 'q_godId'), r);

  const godNameById = new Map<string, string>();
  for (const g of gods) godNameById.set(String(g.q_id), tr(g.q_name));
  // NPC id -> godId using NPC Japanese name matched to character name, fallback avatar match
  const npcToGod: Record<string, string> = {};
  for (const [npcId, npc] of Object.entries(meta.npcs)) {
    const nname = String(npc.npcName || '').normalize('NFC').trim();
    let matched = '';
    for (const [gid, gname] of godNameById) if (gname === nname) { matched = gid; break; }
    if (!matched) {
      const baseKey = nname.replace(/[(（].*?[)）]/g, '').trim();
      const cands = new Set<string>();
      if (baseKey) for (const [gid, gname] of godNameById) {
        if (gname.replace(/[(（].*?[)）]/g, '').trim() === baseKey) cands.add(gid);
      }
      if (cands.size === 1) matched = [...cands][0];
    }
    if (!matched) {
      const fig = String(npc.figure || '');
      const skinHit = (meta.tables.q_skin || []).find(a => srow(a, 'q_avatar') === fig && nrow(a, 'q_id') % 100 !== 99);
      if (skinHit && nrow(skinHit, 'q_godId')) matched = String(nrow(skinHit, 'q_godId'));
      else {
        const avatar = (meta.tables.q_god_avatar || []).find(a => srow(a, 'q_id') === fig);
        if (avatar && nrow(avatar, 'q_godId')) matched = String(nrow(avatar, 'q_godId'));
      }
    }
    if (matched) npcToGod[npcId] = matched;
  }

  // Associate stories with NPCs too now that npcToGod is known.
  for (const e of entries) {
    const set = new Set<string>(e.characters);
    if (e.kind === 'main') {
      for (const d of e.raw.dialogList || []) {
        const gid = d.npcId ? npcToGod[d.npcId] : '';
        if (gid && set.size < 6) set.add(gid);
      }
    }
    e.characters = [...set];
  }

  // SAFETY: click animation rows are plain JSON records compatible with AnyRecord.
  const clickOfficial: AnyRecord[] = meta.tables.q_god_click_anim || [];
  // SAFETY: adult-config click_anim array elements are plain JSON records.
  const clickAdult: AnyRecord[] = Array.isArray(meta.adultConfig.click_anim) ? meta.adultConfig.click_anim as AnyRecord[] : [];
  const albumOfficial = (meta.tables.q_god_album || []);
  const albumAdult = (Array.isArray(meta.adultConfig.god_album) ? meta.adultConfig.god_album : []) as AnyRecord[];
  const aiOfficial = (meta.tables.q_ai_desc || []);
  const aiAdult = (Array.isArray(meta.adultConfig.ai_desc) ? meta.adultConfig.ai_desc : []) as AnyRecord[];
  const soundRows = meta.tables.q_soundevent || [];

  const allMotions: AnyRecord[] = [];
  const skeletons: AnyRecord[] = [];
  const characters: AnyRecord[] = [];

  const sceneTitles = new Set<string>();
  for (const e of entries) for (const d of e.raw.dialogList || []) if (d.scene && !String(d.scene).startsWith('[')) sceneTitles.add(String(d.scene));

  // Story CG Spine models -> map to characters by story id
  const storyCgModels = new Map<string, { label: string; animations: string[]; skins: string[]; chars: Set<string> }>();
  for (const e of entries) {
    for (const d of e.raw.dialogList || []) {
      if (!d.spine) continue;
      const arr = Array.isArray(d.spine) ? d.spine : [d.spine];
      const name = String(arr[0] || '');
      if (!name || name.startsWith('[') || !name.includes('r18')) continue;
      const baseLabel = name.split('/').pop() || name;
      const rec = storyCgModels.get(name) || { label: baseLabel, animations: [], skins: [], chars: new Set<string>() };
      const anim = arr[1] ? String(arr[1]) : '';
      if (anim && !rec.animations.includes(anim)) rec.animations.push(anim);
      const sk = arr[3] ? String(arr[3]) : '';
      if (sk && !rec.skins.includes(sk)) rec.skins.push(sk);
      for (const gid of e.characters) rec.chars.add(gid);
      storyCgModels.set(name, rec);
    }
  }

  for (const [spineKey, rec] of storyCgModels) {
    const slug = spineKey.replace(/\//g, '-');
    const m: AnyRecord = {
      id: `story-cg-${slug}`,
      file: `story-cg-${slug}`,
      label: `剧情动态CG·${rec.label}`,
      kind: 'spine',
      modelKind: 'cg',
      spineKey: cgKeyToSpineResource(spineKey),
      animations: rec.animations.length ? rec.animations : [],
      skins: rec.skins.slice(0, 8),
      defaultAnimation: rec.animations[0] || '',
      defaultSkin: rec.skins[0] || '',
      adult: true,
    };
    for (const gid of rec.chars) { /* attached to character below */ void gid; }
    m.characterIds = [...rec.chars];
    allMotions.push(m);
  }

  // Base overview pseudo-character 'main'
  const mainCgItems: AnyRecord[] = [];
  const sortedScenes = [...sceneTitles].sort();
  for (const s of sortedScenes) {
    mainCgItems.push({ id: `bg-${s.replace(/[^a-zA-Z0-9_-]/g, '_')}`, label: `剧情背景 · ${s}`, kind: 'bg', key: s, group: '剧情背景' });
  }
  const mainHeroineAvatar = gods.find(g => String(g.q_id) === '15007' && str(g, 'q_avatar'))?.q_avatar || 'nvpuzhang';
  const mainPortraitId = `portrait:${mainHeroineAvatar}`;
  skeletons.push({ id: mainPortraitId, kind: 'portrait', character: 'main', modelKind: 'avatar', spineKey: String(mainHeroineAvatar), defaultAnimation: 'idle' });
  characters.push({
    id: 'main',
    name: '全剧情与背景总览',
    rarity: '',
    rarityLabel: '总览',
    iconKey: `s_${String(mainHeroineAvatar)}`,
    bio: `内置 ${entries.length} 篇全量剧本（主线、角色剧情、R18 覆盖剧情）与 ${sortedScenes.length} 张剧情背景图。`,
    portraits: [{ phase: 'heroine', label: 'シグルーン', model: mainPortraitId }],
    cg: mainCgItems,
    motions: [...storyCgModels.keys()].map(k => (allMotions.find(m => m.spineKey === k) || {}) as AnyRecord).map(m => ({ ...m, characterIds: undefined })),
    voices: [],
    voiceAvailable: false,
    cgAvailable: true,
    storyAvailable: true,
    collected: false,
    storyCount: entries.length,
  });

  // Individual characters
  for (const g of gods) {
    const godId = nrow(g, 'q_id');
    const id = String(godId);
    const name = tr(g.q_name) || id;
    const baseAvatar = str(g, 'q_avatar');
    // q_skin rows ending in 99 are original/transformation slots that point to ANOTHER god's
    // base avatar (e.g. 1100299 -> shengguang belongs to god 31005). Never mix them in.
    const baseAvatarOwners = new Map<string, string>();
    for (const row of gods) { const a = str(row, 'q_avatar'); if (a) baseAvatarOwners.set(a, String(row.q_id)); }
    const skins = (meta.tables.q_skin || []).filter(s => {
      if (nrow(s, 'q_godId') !== godId) return false;
      if (nrow(s, 'q_id') % 100 === 99) return false;
      const av = srow(s, 'q_avatar');
      if (av && baseAvatarOwners.has(av) && baseAvatarOwners.get(av) !== id) return false;
      return true;
    });
    const qextra = godExtras.get(godId);
    const quality = nrow(g, 'q_quality') || nrow(qextra, 'q_rare');
    const rarityLabel = quality ? `★${quality}` : '';
    const gs = storyDesc.get(godId);
    const bioBits: string[] = [];
    if (gs) {
      for (const [k, label] of [['q_birthday', '生日'], ['q_height', '身高'], ['q_blood_group', '血型'], ['q_dimensions', '三围'], ['q_hobby', '爱好']] as const) {
        const v = srow(gs, k);
        if (v) bioBits.push(`${label}：${v}`);
      }
    }

    const portraits: AnyRecord[] = [];
    if (baseAvatar) {
      const pid = `portrait:${baseAvatar}`;
      portraits.push({ phase: 'base', label: '默认立绘', model: pid });
      skeletons.push({ id: pid, kind: 'portrait', character: id, modelKind: 'avatar', spineKey: baseAvatar, defaultAnimation: 'idle' });
    }
    for (const sk of skins) {
      const skAvatar = srow(sk, 'q_avatar');
      if (!skAvatar || skAvatar === baseAvatar) continue;
      if (opts?.availableSkins && !opts.availableSkins.has(skAvatar)) continue;
      const label = tr(sk.q_name) || '皮肤';
      const pid = `portrait:${skAvatar}`;
      portraits.push({ phase: `skin-${srow(sk, 'q_id')}`, label: label || '皮肤', model: pid });
      skeletons.push({ id: pid, kind: 'portrait', character: id, modelKind: 'skin', spineKey: skAvatar, defaultAnimation: 'idle' });
    }

    // Static CG gallery: official + adult albums
    const cg: AnyRecord[] = [];
    for (const r of albumOfficial) {
      if (nrow(r, 'q_god_id') !== godId) continue;
      const f = srow(r, 'q_pic_file');
      if (!f) continue;
      cg.push({ id: `cgo-${String(r.q_id ?? f)}`, label: srow(r, 'q_display_name') || '官方相册', group: '官方相册', kind: 'cg', key: `official/${f}`, thumbKey: `official/${f}`, adult: false });
    }
    for (const r of albumAdult) {
      if (num(r, 'q_god_id') !== godId) continue;
      const f = str(r, 'q_pic_file');
      if (!f) continue;
      cg.push({ id: `cga-${String(r.q_id ?? f)}`, label: str(r, 'q_display_name') || 'R18 相册', group: 'R18 相册', kind: 'cg', key: `adult/${f}`, thumbKey: `adult/${f}`, adult: true });
    }
    // Always offer full-res HD story figures (base + this god's real skins) in the CG gallery
    // so heroines without album entries still have browsable full-size artwork.
    const hdSeen = new Set<string>();
    const addHdFigure = (avatar: string, tag: string) => {
      if (!avatar || hdSeen.has(avatar)) return;
      hdSeen.add(avatar);
      cg.push({ id: `hdf-${avatar}`, label: `高清立绘 · ${tag}`, group: '高清立绘', kind: 'cg', hdAvatar: avatar, adult: false });
    };
    addHdFigure(baseAvatar, '默认');
    for (const sk of skins) addHdFigure(srow(sk, 'q_avatar'), tr(sk.q_name) || '皮肤');

    const pools = buildVoicePools(godId, soundRows, meta.adultVoices);
    const motions: AnyRecord[] = [];

    // AIChat interactive scenes (official + adult)
    const pushAiChat = (rows: Array<SheetRow | AnyRecord>, channel: 'official' | 'adult') => {
      const clickSource = channel === 'adult' ? clickAdult : clickOfficial;
      for (const r of rows) {
        const row = r as AnyRecord;
        const gid = num(row, 'q_id');
        if (gid !== godId) continue;
        const sceneId = num(row, 'q_scene_id');
        const spineFile = str(row, 'q_spine_file');
        if (!spineFile) continue;
        const ic = buildInteractiveConfig(clickSource, godId, sceneId);
        const animList = presetsForZones(ic.zones);
        motions.push({
          id: `aichat-${channel}-${godId}-${sceneId}`,
          file: `aichat-${channel}-${godId}-${sceneId}`,
          label: `${channel === 'adult' ? 'R18互动' : '互动'}·${str(row, 'q_scene_name') || spineFile}`,
          kind: 'spine',
          modelKind: 'aichat',
          spineKey: `AIChat/${channel}/${spineFile}`,
          animations: animList,
          defaultAnimation: 'idle',
          interactive: { zones: ic.zones, kind: 'aichat', channel },
          voicePools: pools,
          qOffset: str(row, 'q_offset'),
          qScale: Number(row.q_scale) || 1,
          desc: str(row, 'q_desc'),
          dialogue: str(row, 'q_dialogue'),
          adult: channel === 'adult',
        });
      }
    };
    pushAiChat(aiAdult, 'adult');
    pushAiChat(aiOfficial, 'official');

    // Story CG Spine belonging to this character
    for (const m of allMotions) {
      const cids = (m.characterIds || []) as string[];
      if (cids.includes(id)) motions.push({ ...m, characterIds: undefined });
    }

    // R18 album MP4 videos
    for (const r of albumAdult) {
      if (num(r, 'q_god_id') !== godId) continue;
      const f = str(r, 'q_pic_file');
      if (!f) continue;
      const stem = f.replace(/\.[^.]+$/, '');
      motions.push({
        id: `av-${String(r.q_id ?? stem)}`,
        file: `av-${String(r.q_id ?? stem)}`,
        label: `动态CG·${str(r, 'q_display_name') || stem}`,
        kind: 'video',
        modelKind: 'album-video',
        videoKey: `aichat/album/adult/${godId}/s${num(r, 'q_scene_id')}/${stem}`,
        animations: [],
        adult: true,
      });
    }

    // Character voices (grouped, deduplicated by sound file)
    const voices: AnyRecord[] = [];
    const seenVoice = new Set<string>();
    const addVoice = (sound: string, group: string, label: string, adultFlag = false) => {
      if (!sound || seenVoice.has(`${group}|${sound}`)) return;
      seenVoice.add(`${group}|${sound}`);
      voices.push({ tag: sound, label, group, voiceKey: sound, adult: adultFlag });
    };
    for (const r of soundRows) {
      const qid = nrow(r, 'q_id');
      if (Math.floor(qid / 10000) !== godId) continue;
      const sound = srow(r, 'q_sound');
      if (!sound.startsWith('voice_')) continue;
      const code = qid % 10000;
      if (code >= 3600 && code < 3700) addVoice(sound, '触摸·头部', `头部语音 ${code % 10}`);
      else if (code >= 3700 && code < 3800) addVoice(sound, '触摸·胸部', `胸部语音 ${code % 10}`);
      else if (code >= 3800 && code < 3900) addVoice(sound, '触摸·下身', `下身语音 ${code % 10}`);
      else if (code >= 3900 && code < 4000) addVoice(sound, '触摸·其它', `互动语音 ${code % 10}`);
      else if (code >= 1000 && code < 2000) addVoice(sound, '日常语音', `日常语音 ${code % 100}`);
      else if (code >= 3000 && code < 3600) addVoice(sound, '召唤与养成', `语音 ${code % 100}`);
    }
    let chestN = 0, lowerN = 0;
    for (const r of meta.adultVoices) {
      const qid = num(r, 'q_id');
      if (Math.floor(qid / 10000) !== godId) continue;
      const sound = str(r, 'q_sound');
      if (!sound) continue;
      const code = qid % 10000;
      if (code >= 3700 && code < 3800) addVoice(sound, 'R18 触摸语音', `R18 胸部 ${++chestN}`, true);
      else if (code >= 3800 && code < 3900) { lowerN += 1; addVoice(sound, 'R18 触摸语音', `R18 下身 ${lowerN}`, true); }
    }

    if (!motions.length) {
      // Characters without AIChat scenes still get live Spine previews in the motion tab.
      for (const [mi, p] of portraits.entries()) {
        const sk = skeletons.find(s => s.id === p.model && s.kind === 'portrait');
        if (!sk?.spineKey) continue;
        motions.push({
          id: `spine-prev-${id}-${mi}`,
          file: `spine-preview-${id}-${mi}`,
          label: `立绘动态 · ${p.label}`,
          kind: 'spine',
          modelKind: 'avatar',
          spineKey: sk.spineKey,
          animations: ['idle'],
          defaultAnimation: 'idle',
          voicePools: pools,
          adult: false,
        });
      }
    }
    const charStories = entries.filter(e => e.characters.includes(id));
    const descText = gs ? String(srow(gs, 'q_describe') || '').replace(/#\|?/g, '').trim() : '';
    characters.push({
      id,
      name,
      rarity: String(rarityLabel),
      rarityLabel,
      iconKey: str(g, 'q_icon'),
      bio: [...bioBits, descText.slice(0, 120)].filter(Boolean).join(' · '),
      description: descText,
      portraits,
      cg,
      motions,
      voices,
      voiceAvailable: voices.length > 0,
      cgAvailable: cg.length > 0 || motions.length > 0,
      storyAvailable: charStories.length > 0,
      storyCount: charStories.length,
      collected: false,
    });
  }

  const storyList = entries.map(e => {
    let categoryLabel = 'R18 角色剧情';
    if (e.kind === 'main') categoryLabel = '主线剧情';
    else if (e.kind === 'role') categoryLabel = '角色剧情';
    else if (e.kind === 'adult-main') categoryLabel = 'R18 主线';
    const lineCount = (e.raw.dialogList || []).filter(d => Array.isArray(d.contents) && d.contents.length).length;
    const voiceTotal = (e.raw.dialogList || []).filter(d => Boolean(d.voice)).length;
    const adult = e.kind.startsWith('adult');
    return {
      id: e.id,
      title: e.title,
      name: e.title,
      category: e.kind,
      categoryLabel,
      adult,
      file: `stories/${storyFileName(e.id)}`,
      downloaded: true,
      complete: true,
      builtIn: true,
      character: e.kind === 'role' || e.kind === 'adult-role' ? e.id.split('-')[1] : 'main',
      characters: e.characters,
      dialogue: lineCount,
      voiceTotal,
      tags: ['内置', ...(adult ? ['含成人内容'] : []), '完整'],
    };
  });

  const indexJson = {
    version: 1,
    game: 'osayurrequest',
    characters,
    stories: storyList,
    skeletons,
    storyUi: false,
    stats: {
      characters: characters.length - 1,
      stories: storyList.length,
      adultStories: storyList.filter(s => s.adult).length,
      motions: characters.reduce((acc, c) => acc + ((c.motions as AnyRecord[])?.length || 0), 0),
      cg: characters.reduce((acc, c) => acc + ((c.cg as AnyRecord[])?.length || 0), 0),
    },
  };

  const storyMeta = {
    version: 1,
    npcs: meta.npcs,
    npcToGod,
    bgmMap: meta.bgmMap,
    godNames: Object.fromEntries(godNameById),
    sceneCount: sortedScenes.length,
    sceneNames: sortedScenes,
  };

  const catalogMeta = {
    version: 1,
    updatedAt: new Date().toISOString(),
    mainStoryKeys: entries.filter(e => e.kind === 'main').map(e => e.id.slice('main-'.length)),
    roleStoryKeys: entries.filter(e => e.kind === 'role').map(e => e.id.slice('role-'.length)),
    adultStoryIndex: meta.adultStoryIndex,
    mainStoriesPreview: entries.filter(e => e.kind === 'main').slice(0, 5).map(e => e.title),
  };

  return { indexJson, catalogMeta, storyMeta, entries };
}

export async function syncCatalogData(
  root: string,
  fetchResource: FetchFn = defaultFetchResource(),
  onProgress?: (s: { phase: string; checked: number; targets: number; message?: string }) => void,
): Promise<{ indexJson: Record<string, unknown> }> {
  const remote = createRemoteFetcher(fetchResource);
  const meta = await fetchRawMeta(remote, msg => onProgress?.({ phase: 'metadata', checked: 0, targets: 1, message: msg }));

  // Probe which skin Spine atlases exist on the server (tiny .atlas files confirm the model is uploaded).
  const skinAvatars = [...new Set((meta.tables.q_skin || []).map(s => srow(s, 'q_avatar')).filter(Boolean))];
  const availableSkins = new Set<string>();
  await mapLimit(skinAvatars, 12, async avatar => {
    try {
      const txt = await remote.fetchText(`res/avatar/${avatar}.atlas`, { originTimeoutMs: 20000 });
      if (txt.includes('size:')) availableSkins.add(avatar);
    } catch { /* skin model not uploaded */ }
  });
  onProgress?.({ phase: 'skins', checked: skinAvatars.length, targets: skinAvatars.length });

  const entries = await fetchStoryCatalog(remote, meta, s => onProgress?.({ phase: 'stories', ...s }));
  const built = buildCatalogFromEntries(meta, entries, { availableSkins });

  writeJsonFile(path.join(root, 'metadata/catalog.json'), built.catalogMeta);
  writeJsonFile(path.join(root, 'metadata/story-meta.json'), built.storyMeta);
  const storiesDir = path.join(root, 'library/stories');
  writeJsonFile(path.join(storiesDir, 'meta.json'), built.storyMeta);
  const keep = new Set<string>(['meta.json']);
  for (const e of built.entries) {
    const fname = storyFileName(e.id);
    keep.add(fname);
    writeJsonFile(path.join(storiesDir, fname), e.raw);
  }
  // Prune stale seed stories that no longer exist on the server.
  if (fs.existsSync(storiesDir)) {
    for (const f of fs.readdirSync(storiesDir)) {
      if (f.endsWith('.json') && !keep.has(f)) {
        try { fs.unlinkSync(path.join(storiesDir, f)); } catch { /* ignore */ }
      }
    }
  }
  writeJsonFile(path.join(root, 'library/index.json'), built.indexJson);
  return { indexJson: built.indexJson };
}
