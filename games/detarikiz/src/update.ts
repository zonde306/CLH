import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { mergeInlineCsets, getSource, readJson, writeJsonAtomic, type FetchFn, type Source } from './source.ts';
import { runPython } from './unity.ts';
import { DtkClient, loadStoredSession, parseSessionInput, saveStoredSession, sessionStatusView } from './session.ts';

const MODULE_DIR = path.resolve(__dirname, '..');
const SEED_FILELIST: Record<string, number> = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'seed_data', 'filelist.json'), 'utf8')); } catch { return {}; }
})();
const SEED_SCRIPT_INDEX: Record<string, string[]> = (() => {
  try {
    return JSON.parse(gunzipSync(fs.readFileSync(path.join(MODULE_DIR, 'seed_data', 'script_index.json.gz'))).toString('utf8'));
  } catch { return {}; }
})();
const SEED_MASTERS: Record<string, unknown> = (() => {
  try { return JSON.parse(gunzipSync(fs.readFileSync(path.join(MODULE_DIR, 'seed_data', 'masters.json.gz'))).toString('utf8')); } catch { return {}; }
})();

interface SeedCharacterMeta {
  id: string; charId: number; name: string; shortName: string; cv: string; bio: string;
  portraitKey: string; defaultCostumeKey: string; defaultFaceSuffix: string;
  motions: string[]; galleryMotions: Array<{ motionId: number; name: string }>;
  costumeList: Array<{ key: string; label: string; costumeId: number }>; releaseAt: string;
}

const SEED_CHARACTERS: SeedCharacterMeta[] = readJson<SeedCharacterMeta[]>(path.join(MODULE_DIR, 'seed_data', 'characters.json'), []);

interface CsetLite { face?: string; body?: string; [k: string]: unknown }
interface CharRow {
  id: number; name?: string; short_name?: string; cv?: string; introduction?: string;
  special_note_title?: string; special_note_text?: string; default_costume_id?: number;
  home_costume_id?: number; release_at?: string; [k: string]: unknown;
}
interface StoryMetaLite {
  id: string; character?: string; characters?: string[]; scenarioPath?: string; [k: string]: unknown;
}
interface LibraryIndex {
  game: string;
  characters: Array<Record<string, unknown> & { id: string }>;
  stories: StoryMetaLite[];
  skeletons: Array<Record<string, unknown> & { id: string }>;
  images: unknown[]; audio: unknown[];
  stats?: Record<string, number>;
  [k: string]: unknown;
}

const MASTER_TARGETS: Array<{ target: number; key: string }> = [
  { target: 3, key: 'characters' },
  { target: 4, key: 'character_episodes' },
  { target: 10, key: 'character_motions' },
  { target: 13, key: 'costumes' },
  { target: 31, key: 'quest_groups' },
  { target: 32, key: 'quests' },
  { target: 71, key: 'events' },
  { target: 73, key: 'event_quests' },
  { target: 126, key: 'scenario_details' },
];

function asRows(v: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(v)) return v.filter(x => x && typeof x === 'object') as Array<Record<string, unknown>>;
  if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).filter(x => x && typeof x === 'object') as Array<Record<string, unknown>>;
  return [];
}

function statePaths(root: string) {
  return {
    stateDir: path.join(root, 'state'),
    statusFile: path.join(root, 'state', 'status.json'),
    filelistFile: path.join(root, 'state', 'filelist.json'),
    mastersFile: path.join(root, 'state', 'masters.json'),
    charactersExtraFile: path.join(root, 'state', 'characters_extra.json'),
    scriptIndexExtraFile: path.join(root, 'cache', 'script_index_extra.json'),
    summaryFile: path.join(root, 'state', 'catalog_summary.json'),
    jobFile: path.join(root, 'state', 'compile_job.json'),
  };
}

/** Conservative candidate script bundle rels for a master scenario_path (all present rels filtered against fileList). */
export function scriptRelCandidates(sp: string): string[] {
  const parts = String(sp || '').split('/').filter(Boolean);
  if (parts.length < 2) return [];
  const p0 = parts[0].toLowerCase();
  const cleanSub = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '_');
  const mkAsset = (sub: string) => {
    const sl = sub.toLowerCase();
    const i = sl.lastIndexOf('/');
    return sl.slice(0, i + 1) + sl.replace(/\//g, '_');
  };
  const out = new Set<string>();
  if (parts.length >= 3) {
    if (p0 === 'charastory' || p0 === 'surprise' || p0 === 'mainstory') {
      out.add(`csl/script/${p0}/csl_script_${p0}_${parts[1].toLowerCase()}`);
    } else if (p0 === 'event') {
      const sub = cleanSub(parts[1]);
      out.add(mkAsset(`Csl/Script/Event/${sub}`));
      out.add(`csl/script/event/csl_script_event_${parts[1].toLowerCase()}`);
    } else if (p0 === 'osawari') {
      out.add(`csl/script/osawari/csl_script_osawari_${cleanSub(parts[1])}`);
    }
  }
  out.add(`csl/script/${p0}/csl_script_${p0}_${parts[parts.length - 2].toLowerCase()}`);
  return [...out];
}

function parseIdFilter(ids: unknown): Set<string> | null {
  if (!Array.isArray(ids) || !ids.length) return null;
  const s = new Set(ids.map(x => String(x).trim()).filter(Boolean));
  return s.size ? s : null;
}

/** Sequential-free async pool with fixed concurrency. */
async function poolMap<T, R>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function buildCharMeta(row: CharRow, mergedFileList: Record<string, number>, masters: Record<string, unknown>, costumesDb: Record<string, CsetLite>, csetCacheDir: string): SeedCharacterMeta {
  const cid = Number(row.id);
  const cidS = String(cid);
  const costumesRows = asRows(masters.costumes);
  const costumeNames: Record<string, string> = { ...(masters.costume_names as Record<string, string> || {}) };
  for (const cr of costumesRows) if (cr.id != null) costumeNames[String(cr.id)] = String(cr.name || cr.id);
  const csets: Record<string, CsetLite> = { ...(masters.csets as Record<string, CsetLite> || {}), ...costumesDb };
  void csetCacheDir;

  const keysForChar: string[] = [];
  for (const k of Object.keys(mergedFileList)) {
    const prefix = 'costume/costumedata/costume_costumedata_costume_';
    if (!k.startsWith(prefix)) continue;
    const key = k.slice(prefix.length);
    const parts = key.split('_');
    if (parts.length === 2 && parts[0].length > 0 && parts[1] === cidS && /^\d+$/.test(parts[0])) keysForChar.push(key);
  }
  keysForChar.sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  const oc = Number(row.default_costume_id || row.home_costume_id || 10000);
  const cosList: Array<{ key: string; label: string; costumeId: number }> = [];
  const seenLabels = new Set<string>();
  for (const k of keysForChar) {
    const cidNum = Number(k.split('_')[0]);
    const label0 = costumeNames[String(cidNum)] || `服装 ${cidNum}`;
    let label = label0;
    if (seenLabels.has(label)) label = `${label0} (${k.split('_')[1]})`;
    seenLabels.add(label);
    cosList.push({ key: k, label, costumeId: cidNum });
  }
  const defaultSuffix = cosList.some(c => c.key === `${oc}_${cidS}`)
    ? `${oc}_${cidS}`
    : (cosList.find(c => c.key.startsWith(`${oc}_`))?.key || cosList[0]?.key || `${oc}_${cidS}`);
  const defaultCostumeKey = defaultSuffix;
  if (!cosList.some(c => c.key === defaultCostumeKey)) {
    cosList.unshift({ key: defaultCostumeKey, label: costumeNames[String(oc)] || `服装 ${oc}`, costumeId: oc });
  } else {
    cosList.sort((a, b) => (a.key === defaultCostumeKey ? -1 : b.key === defaultCostumeKey ? 1 : 0));
  }

  const bioParts: string[] = [];
  if (row.introduction) bioParts.push(String(row.introduction).trim());
  if (row.special_note_title && row.special_note_text) bioParts.push(`${row.special_note_title}：${row.special_note_text}`);
  const motionsRows = asRows(masters.character_motions).filter(m => Number(m.character_id) === cid && m.name && m.motion_id != null);
  const motions = ['m_standup_idle_1', 'sg_standup_think1', 'sg_standup_think2', 'sg_standup_sigh4', 'standup_idle1'];
  const defFace = costumesDb[defaultCostumeKey]?.face || csets[defaultCostumeKey]?.face || cidS;
  return {
    id: cidS, charId: cid,
    name: String(row.name || `角色${cid}`),
    shortName: String(row.short_name || ''),
    cv: String(row.cv || ''),
    bio: bioParts.join('\n'),
    portraitKey: `Portrait/Portrait_${String(cid).padStart(3, '0')}10`,
    defaultCostumeKey, defaultFaceSuffix: defFace,
    motions, galleryMotions: motionsRows.map(m => ({ motionId: Number(m.motion_id), name: String(m.name) })),
    costumeList: cosList, releaseAt: String(row.release_at || ''),
  };
}

async function loadMastersTable(file: string): Promise<Record<string, unknown>> {
  const masters: Record<string, unknown> = { ...SEED_MASTERS };
  const prev = readJson<Record<string, unknown> | null>(file, null);
  if (prev) for (const [k, v] of Object.entries(prev)) if (v != null) masters[k] = v;
  return masters;
}

export interface DiscoveryOptions {
  root: string;
  sessionJson?: unknown;
  ids?: unknown;
  fetcher: FetchFn;
  signal?: AbortSignal;
  onProgress?: (patch: Record<string, unknown>) => void;
}

/** Synchronous-style runner invoked in background with pack.lock held by caller. */
export async function runCatalogUpdate(opts: DiscoveryOptions): Promise<Record<string, unknown>> {
  const { root, fetcher } = opts;
  const P = statePaths(root);
  fs.mkdirSync(P.stateDir, { recursive: true });
  const started = new Date().toISOString();
  const status: Record<string, unknown> = {
    type: 'catalog', scope: 'catalog', phase: 'catalog', state: 'running',
    targets: 0, checked: 0, added: 0, newStories: 0, failed: 0, errors: [],
    started, pid: process.pid,
  };
  const save = (patch: Record<string, unknown> = {}) => {
    Object.assign(status, patch);
    writeJsonAtomic(P.statusFile, status);
    opts.onProgress?.({ ...status });
  };
  save({ message: '正在解析并验证会话参数…' });

  const cached = loadStoredSession(root);
  const rawInput = opts.sessionJson && String(opts.sessionJson).trim() ? opts.sessionJson : null;
  const parsed = rawInput ? parseSessionInput(rawInput) : null;
  if (rawInput && !parsed) throw Object.assign(new Error('无法从输入中识别 dmm_id（请输入 JSON、纯数字 dmm_id 或游戏页面弹窗里的参数文本）。'), { status: 400 });
  if (!parsed && !cached) {
    throw Object.assign(new Error('尚未缓存会话：请先点击「复制控制台提取代码」在官方游戏页执行并粘贴提取结果。'), { status: 400 });
  }

  // Prefer native fetch for api.detarikiz.com (no public-fetch DNS pinning surprises on POST body)
  const apiFetch: FetchFn = (url, init) => fetch(url, init);
  const dmmId = parsed?.dmmId || cached!.dmmId;
  const client = new DtkClient({
    dmmId,
    guid: parsed?.guid || cached?.guid,
    sessionId: parsed?.sessionId || cached?.sessionId,
    userId: parsed?.userId || cached?.userId,
    accountId: parsed?.accountId || cached?.accountId,
  }, apiFetch, cached);

  const auth = await client.ensureAuth();
  saveStoredSession(root, client.toStored());
  save({ message: auth.reusedSession ? '已复用缓存会话，正在拉取官方版本清单与主数据…' : '会话已验证并缓存到本地，正在拉取官方版本清单与主数据…' });

  const mergedFileList: Record<string, number> = { ...SEED_FILELIST };
  let freshFileList: Record<string, number> = {};
  try {
    freshFileList = await client.getFileList();
    for (const [k, v] of Object.entries(freshFileList)) mergedFileList[k.toLowerCase()] = v;
    writeJsonAtomic(P.filelistFile, mergedFileList);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    save({ errors: [msg] });
  }

  const fetched = await loadMastersTable(P.mastersFile);
  const mastersDir = path.dirname(P.mastersFile);
  fs.mkdirSync(mastersDir, { recursive: true });
  const masterErrors: string[] = [];
  await poolMap(MASTER_TARGETS, 1, async mt => {
    try {
      const raw = await client.getMaster(mt.target);
      let rows = asRows(raw);
      // Slim heavy tables just like seed masters
      if (mt.key === 'costumes') rows = rows.map(r => ({ id: r.id, name: r.name, base_costume_id: r.base_costume_id }));
      if (mt.key === 'character_motions') rows = rows.map(r => ({ character_id: r.character_id, motion_id: r.motion_id, name: r.name }));
      if (mt.key === 'quests') rows = rows.map(r => ({ id: r.id, quest_group_id: r.quest_group_id, name: r.name, before_scenario_path: r.before_scenario_path, after_scenario_path: r.after_scenario_path }));
      if (mt.key === 'event_quests') rows = rows.map(r => ({ id: r.id, quest_group_id: r.quest_group_id, name: r.name, before_scenario_path: r.before_scenario_path, after_scenario_path: r.after_scenario_path }));
      if (mt.key === 'quest_groups') rows = rows.map(r => ({ id: r.id, name: r.name }));
      fetched[mt.key] = rows;
      if (mt.key === 'costumes') {
        const names: Record<string, string> = { ...(fetched.costume_names as Record<string, string> || {}) };
        for (const r of rows) names[String(r.id)] = String(r.name || r.id);
        fetched.costume_names = names;
      }
    } catch (err) {
      masterErrors.push(`${mt.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  writeJsonAtomic(P.mastersFile, fetched);
  save({ message: `主数据拉取完成（${Object.keys(fetched).length} 组），正在分析目录差异…` });

  const source: Source = getSource(root, fetcher);
  source.invalidateFileList();

  const extraCsets: Record<string, CsetLite> = {};

  // Compute new/unseen scenario_paths from masters (and character bundle rels for new/requested characters)
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJson<LibraryIndex>(indexFile, { game: 'detarikiz', characters: [], stories: [], skeletons: [], images: [], audio: [] });
  const existingCharIds = new Set(index.characters.map(c => String(c.id)));
  const charsRaw: CharRow[] = [];
  for (const c of asRows(fetched.characters)) {
    if (c.id != null) charsRaw.push({ ...c, id: Number(c.id) } as CharRow);
  }
  const newCharRows = charsRaw.filter(c => !existingCharIds.has(String(c.id)));
  const filterIds = parseIdFilter(opts.ids);
  const existingSpToSid: Record<string, string> = {};
  for (const s of index.stories || []) if (s.scenarioPath) existingSpToSid[String(s.scenarioPath)] = s.id;

  // Collect target scenario paths: new/unseen scenario_paths, plus explicit filterIds characters' episodes if requested
  const allCandidateSps = new Set<string>();
  const addSp = (sp: unknown) => {
    if (typeof sp === 'string' && sp && !sp.startsWith('/') && !sp.startsWith('Common')) allCandidateSps.add(sp);
  };
  for (const e of asRows(fetched.character_episodes)) {
    const cidS = String(e.character_id || '');
    if (newCharRows.some(c => Number(c.id) === Number(cidS)) || (filterIds && filterIds.has(cidS))) {
      addSp(e.scenario_path); addSp(e.beginning_scenario_path);
    }
  }
  for (const q of asRows(fetched.quests)) { addSp(q.before_scenario_path); addSp(q.after_scenario_path); }
  for (const q of asRows(fetched.event_quests)) { addSp(q.before_scenario_path); addSp(q.after_scenario_path); }
  for (const s of asRows(fetched.scenario_details)) addSp(s.scenario_path);

  // Determine script bundles to download (only missing, version-changed, or needed for target scenarios / characters)
  const seedScriptVer = SEED_FILELIST;
  const scriptRelsAll = Object.keys(mergedFileList).filter(k => k.startsWith('csl/script/'));
  const toDownload = new Set<string>();
  for (const rel of scriptRelsAll) {
    const newVer = mergedFileList[rel];
    const oldVer = seedScriptVer[rel];
    if (!oldVer || Number(oldVer) !== Number(newVer)) toDownload.add(rel);
  }
  for (const sp of allCandidateSps) {
    if (!existingSpToSid[sp]) for (const r of scriptRelCandidates(sp)) toDownload.add(r);
  }
  const homeCharIds = new Set<number>();
  const charIdsToHomeVoice = new Set<number>(newCharRows.map(c => Number(c.id)));
  if (filterIds) {
    for (const idS of filterIds) {
      const cidN = Number(idS);
      if (Number.isInteger(cidN) && cidN > 0) {
        charIdsToHomeVoice.add(cidN);
        for (const pre of ['charastory', 'surprise', 'home', 'osawari']) {
          toDownload.add(`csl/script/${pre}/csl_script_${pre}_character${cidN}`);
        }
      }
    }
  }
  for (const cid of charIdsToHomeVoice) {
    homeCharIds.add(cid);
    toDownload.add(`csl/script/home/csl_script_home_character${cid}`);
    toDownload.add(`csl/script/charastory/csl_script_charastory_character${cid}`);
    toDownload.add(`csl/script/surprise/csl_script_surprise_character${cid}`);
  }

  const relsToDownload = [...toDownload].filter(rel => {
    // Only download rels that exist in filelist (or scriptIndexExtra) to avoid 404 storms for speculative names
    return Boolean(mergedFileList[rel] || SEED_SCRIPT_INDEX[rel]);
  });
  const errors: string[] = [];
  let bundleDone = 0;
  const bundleTargets = relsToDownload.length;
  save({ phase: 'scripts', targets: bundleTargets, checked: 0, message: `正在从公开 CDN 同步 ${bundleTargets} 个剧本资源包…` });
  await poolMap(relsToDownload, 10, async rel => {
    try {
      await source.getBundleByRel(rel);
    } catch (err) {
      if (errors.length < 30) errors.push(`bundle ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      bundleDone++;
      if (bundleDone % 10 === 0 || bundleDone === bundleTargets) {
        save({ checked: bundleDone });
      }
    }
  });

  // Build character entries for new characters (prefetch their default costume cset so face/default outfit resolve)
  const mergedExtraChars: SeedCharacterMeta[] = readJson<SeedCharacterMeta[]>(P.charactersExtraFile, []);
  const extraById = new Map<string, SeedCharacterMeta>(mergedExtraChars.map(c => [c.id, c]));
  const prefetchedCsets: Record<string, CsetLite> = {};
  await poolMap(newCharRows, 5, async row => {
    const oc = Number(row.default_costume_id || row.home_costume_id || 10000);
    for (const cand of [`${oc}_${row.id}`, `${oc}_1`]) {
      const spec = await source.fetchCset(cand);
      if (spec) { prefetchedCsets[cand] = spec as CsetLite; break; }
    }
    const meta = buildCharMeta(row, mergedFileList, fetched, prefetchedCsets, path.join(root, 'cache', 'csets'));
    extraById.set(meta.id, meta);
  });
  writeJsonAtomic(P.charactersExtraFile, [...extraById.values()]);

  // Scenario paths to compile: all not-yet-compiled scenario_paths, plus existing ones when we fetched char bundles
  const targetSps = new Set<string>();
  for (const sp of allCandidateSps) {
    if (!existingSpToSid[sp]) targetSps.add(sp);
  }
  for (const e of asRows(fetched.character_episodes)) {
    if (newCharRows.some(c => Number(c.id) === Number(e.character_id))) {
      if (e.scenario_path) targetSps.add(String(e.scenario_path));
      if (e.beginning_scenario_path) targetSps.add(String(e.beginning_scenario_path));
    }
  }
  if (filterIds) {
    for (const e of asRows(fetched.character_episodes)) {
      if (filterIds.has(String(e.character_id))) {
        if (e.scenario_path) targetSps.add(String(e.scenario_path));
        if (e.beginning_scenario_path) targetSps.add(String(e.beginning_scenario_path));
      }
    }
  }
  // Always include brand-new script bundle TA surprises: run_job's build_items_from_masters + script_bundles handles new items if targets=null.
  // Run full compile over uncached/new items by passing targets = null (incremental caching makes unchanged texts fast, and compile of all 4907 items took ~40s in tests).
  // For snappy interactive UX we still compile all when there are new/updated bundles, else only targetSps.
  const fullCompile = relsToDownload.length > 30 || targetSps.size === 0;
  const seedScriptIndexExtra: Record<string, string[]> = readJson<Record<string, string[]>>(P.scriptIndexExtraFile, {});
  const scriptBundleRels = [...new Set([...Object.keys(SEED_SCRIPT_INDEX), ...scriptRelsAll])];
  const job = {
    root,
    mastersPath: P.mastersFile,
    scriptBundleRels,
    taIndex: { ...SEED_SCRIPT_INDEX, ...seedScriptIndexExtra },
    extraCsets: prefetchedCsets,
    existingSpToSid,
    targetScenarioPaths: fullCompile ? null : [...targetSps],
    homeVoiceCharIds: [...homeCharIds],
    includeCachedExtras: true,
    summaryPath: P.summaryFile,
  };
  writeJsonAtomic(P.jobFile, job);
  save({ phase: 'extracting', targets: Math.max(1, fullCompile ? (index.stories?.length || 4907) : Math.max(1, targetSps.size)), checked: 0, message: '正在本地编译新增与更新的 3D 剧本 JSON…' });

  const progressFile = `${P.summaryFile}.progress`;
  try { fs.rmSync(progressFile, { force: true }); } catch { /* ignore */ }
  const progressTimer = setInterval(() => {
    try {
      const pj = readJson<{ done?: number; total?: number } | null>(progressFile, null);
      if (pj && typeof pj.done === 'number' && typeof pj.total === 'number' && pj.total > 0) {
        save({ targets: pj.total, checked: pj.done });
      }
    } catch { /* ignore */ }
  }, 1500);
  let result: { ok?: boolean; summaryPath?: string; compiled?: number };
  try {
    result = await runPython({ op: 'compile_stories', jobFile: P.jobFile }, { timeoutMs: 1500 * 1000 }) as { ok?: boolean; summaryPath?: string; compiled?: number };
  } finally {
    clearInterval(progressTimer);
    try { fs.rmSync(progressFile, { force: true }); } catch { /* ignore */ }
  }
  const summaryPath = result?.summaryPath || P.summaryFile;
  const summary = readJson<{
    compiled: number;
    metas: Array<Record<string, unknown> & { id: string; scenarioPath?: string }>;
    errors?: string[];
    scriptIndexDelta?: Record<string, string[]>;
    homeVoices?: Record<string, Array<{ tag: string; label: string; group: string; voiceKey: string }>>;
    inlineCsets?: Record<string, CsetLite>;
  } | null>(summaryPath, null);
  if (!summary) throw new Error('剧本编译器未返回结果。');

  if (summary.inlineCsets && Object.keys(summary.inlineCsets).length) mergeInlineCsets(root, summary.inlineCsets as Record<string, Parameters<typeof mergeInlineCsets>[1][string]>);

  // Merge compiled metas into library index
  const metaById = new Map<string, StoryMetaLite>((index.stories || []).map(m => [m.id, m]));
  let newStories = 0, updatedStories = 0;
  for (const m of summary.metas || []) {
    const prev = metaById.get(m.id);
    if (prev) { metaById.set(m.id, { ...prev, ...m }); updatedStories++; }
    else { metaById.set(m.id, m as StoryMetaLite); newStories++; }
  }
  const allStories = [...metaById.values()];
  index.stories = allStories;

  // Update existing + new character story links, voices & storyCount
  const seedCharById = new Map<string, SeedCharacterMeta>(SEED_CHARACTERS.map(c => [c.id, c]));
  for (const ch of index.characters) {
    if (ch.id === 'main') {
      ch.stories = allStories.map(s => s.id);
      ch.storyCount = allStories.length;
      ch.storyAvailable = allStories.length > 0;
      continue;
    }
    const linked = allStories.filter(s => s.character === ch.id || (s.characters || []).includes(ch.id)).map(s => s.id);
    ch.stories = linked;
    ch.storyCount = linked.length;
    ch.storyAvailable = linked.length > 0;
    const meta = extraById.get(ch.id) || seedCharById.get(ch.id);
    if (meta) ch.defaultCostumeKey = ch.defaultCostumeKey || meta.defaultCostumeKey;
    const hv = summary.homeVoices?.[ch.id];
    if (Array.isArray(hv) && hv.length) {
      ch.voices = hv.map(v => ({ tag: v.tag, voiceKey: v.tag, label: v.label, group: '角色语音' }));
      ch.voiceAvailable = true;
    }
  }

  let added = 0;
  const existingIdsAfter = new Set(index.characters.map(c => c.id));
  const addedIds: string[] = [];
  const sortedNewChars = charsRaw
    .filter(c => !existingIdsAfter.has(String(c.id)))
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const row of sortedNewChars) {
    const meta = extraById.get(String(row.id)) || buildCharMeta(row, mergedFileList, fetched, prefetchedCsets, path.join(root, 'cache', 'csets'));
    const linked = allStories.filter(s => s.character === meta.id || (s.characters || []).includes(meta.id)).map(s => s.id);
    const hv = summary.homeVoices?.[meta.id] || [];
    const voices = hv.map(v => ({ tag: v.tag, voiceKey: v.tag, label: v.label, group: '角色语音' }));
    index.characters.push({
      id: meta.id, name: meta.name, cv: meta.cv, artists: [], rarityId: null, rarityLabel: '', bio: meta.bio,
      icon: '', iconKey: meta.portraitKey,
      portraits: [{ phase: 'model3d', label: '3D立绘', file: '', model: `dtk3d-${meta.id}` }],
      cg: [], voices, motions: [], stories: linked, storyCount: linked.length,
      storyAvailable: linked.length > 0, cgAvailable: false, voiceAvailable: voices.length > 0,
      collected: false, defaultCostumeKey: meta.defaultCostumeKey, cardPortraitKey: '',
    });
    index.skeletons.push({
      id: `dtk3d-${meta.id}`, kind: 'detarikiz3d', label: `${meta.name} 3D立绘`, file: `dtk3d:${meta.id}`,
      charId: meta.charId, costumeKey: meta.defaultCostumeKey, animations: meta.motions, defaultAnimation: meta.motions[0],
    });
    existingIdsAfter.add(meta.id);
    added++;
    addedIds.push(meta.id);
  }

  index.stats = {
    ...(index.stats || {}),
    characters: index.characters.length,
    stories: allStories.length,
  };
  writeJsonAtomic(indexFile, index);

  // Persist script index delta for future incremental runs
  const mergedScriptIndexExtra = { ...seedScriptIndexExtra, ...(summary.scriptIndexDelta || {}) };
  writeJsonAtomic(P.scriptIndexExtraFile, mergedScriptIndexExtra);
  void extraCsets;

  saveStoredSession(root, client.toStored());
  const final = {
    state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done',
    added, addedIds, newStories, updatedStories,
    targets: job.targetScenarioPaths ? job.targetScenarioPaths.length : (index.stories?.length || 0),
    checked: summary.compiled || 0,
    failed: (summary.errors || []).length, errors: [...(summary.errors || []).slice(0, 20), ...errors.slice(0, 10), ...masterErrors.slice(0, 5)],
    characters: index.characters.length, totalStories: allStories.length,
    reusedSession: auth.reusedSession,
    finished: new Date().toISOString(),
    message: `目录更新完成：新增 ${added} 个角色、${newStories} 篇新剧本。`,
  };
  writeJsonAtomic(P.statusFile, final);
  return final;
}

let discoveryRunning = false;

export function isDiscoveryRunning(): boolean { return discoveryRunning; }

export function startCatalogUpdateBackground(opts: Omit<DiscoveryOptions, 'onProgress'>): Record<string, unknown> {
  const root = opts.root;
  if (discoveryRunning) throw Object.assign(new Error('目录拉取任务正在运行中，请稍候。'), { status: 409 });
  const hasInput = Boolean(opts.sessionJson && String(opts.sessionJson).trim());
  if (hasInput && !parseSessionInput(opts.sessionJson)) {
    throw Object.assign(new Error('无法识别会话参数：请粘贴游戏页弹窗里的 JSON，或直接输入纯数字 dmm_id。'), { status: 400 });
  }
  if (!hasInput && !loadStoredSession(root)) {
    throw Object.assign(new Error('尚未缓存会话，请先粘贴从游戏页提取的参数（也可直接只填 dmm_id）。'), { status: 400 });
  }
  let release: (() => void) | null = null;
  try { release = acquirePackLock(root); } catch { throw Object.assign(new Error('该游戏资源正在处理中，请等当前任务完成。'), { status: 409 }); }
  discoveryRunning = true;
  const initial: Record<string, unknown> = {
    type: 'catalog', scope: 'catalog', phase: 'catalog', state: 'running',
    targets: 0, checked: 0, added: 0, newStories: 0, failed: 0, errors: [],
    started: new Date().toISOString(), pid: process.pid, message: '正在启动目录拉取任务…',
  };
  writeJsonAtomic(path.join(root, 'state', 'status.json'), initial);
  void Promise.resolve().then(async () => {
    try {
      await runCatalogUpdate(opts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeJsonAtomic(path.join(root, 'state', 'status.json'), {
        ...initial, state: 'failed', phase: 'done', error: message, errors: [message], finished: new Date().toISOString(),
      });
    } finally {
      discoveryRunning = false;
      try { release?.(); } catch { /* ignore */ }
    }
  });
  return initial;
}

export { sessionStatusView };
