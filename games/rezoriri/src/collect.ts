import fs from 'node:fs';
import path from 'node:path';
import { SkeletonBinary, AtlasAttachmentLoader, TextureAtlas } from '@esotericsoftware/spine-core';
import {
  getSource, mapLimit, readJsonFile, writeJsonFile, safeName,
  MANIFEST_URL, DATA_URL, USER_AGENT,
  type FetchFn, type Source,
} from './source.ts';
import { runPython } from './unity.ts';
import { buildCatalog, refreshLibraryFlags, voiceLocalFile, type SpineModelMeta } from './catalog.ts';

const TABLE_NAMES = ['hero_group', 'hero_1', 'story_hero', 'story_new', 'stage_site_1', 'hero_interact', 'main_page_hcg'];

export function statusPath(root: string): string {
  return path.join(root, 'state/status.json');
}

function localExists(root: string, relFile: string): boolean {
  if (!relFile) return false;
  const abs = path.join(root, 'library', relFile);
  return fs.existsSync(abs) && fs.statSync(abs).size > 50;
}

async function fetchBuffer(url: string, fetcher: FetchFn): Promise<Buffer> {
  const res = await fetcher(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function ensureManifest(root: string, fetcher: FetchFn, opts: { refresh?: boolean; progress?: (m: string) => void } = {}): Promise<Source> {
  const source = getSource(root, fetcher);
  const file = path.join(root, 'metadata/bundles.json');
  const cached = readJsonFile<any>(file, null);
  if (!opts.refresh && cached?.names?.length) return source;
  opts.progress?.('正在拉取 AssetBundle 清单 webgl.bin…');
  const buf = await fetchBuffer(MANIFEST_URL, fetcher);
  const cacheFile = path.join(root, 'cache/webgl.bin');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, buf);
  const manifest = await runPython({ op: 'manifest', bundle: cacheFile }, { pool: false });
  writeJsonFile(file, { ...manifest, updatedAt: new Date().toISOString() });
  source.reloadManifest();
  return source;
}

export async function ensureTables(root: string, fetcher: FetchFn, opts: { refresh?: boolean } = {}): Promise<Record<string, string>> {
  const tableFile = path.join(root, 'metadata/tables.json');
  const cached = readJsonFile<Record<string, string>>(tableFile, {});
  if (!opts.refresh && TABLE_NAMES.every(t => typeof cached[t] === 'string' && cached[t].length > 0)) return cached;

  const dataFile = path.join(root, 'cache/WebGL_X.data');
  if (opts.refresh || !fs.existsSync(dataFile) || fs.statSync(dataFile).size < 90 * 1024 * 1024) {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    const buf = await fetchBuffer(DATA_URL, fetcher);
    const tmp = `${dataFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dataFile);
  }
  const res = await runPython({ op: 'extract_xml', bundle: dataFile, names: TABLE_NAMES }, { pool: false, timeoutMs: 180000 });
  const xmls = res?.xmls || {};
  writeJsonFile(tableFile, xmls);
  return xmls;
}

export async function loadScriptXml(root: string, _fetcher: FetchFn, source: Source, sid: string): Promise<{ show: string; text: string }> {
  const cacheFile = path.join(root, 'cache/dialogxml', `${sid}.json`);
  const cached = readJsonFile<any>(cacheFile, null);
  if (cached?.show && typeof cached.text === 'string') return { show: cached.show, text: cached.text };

  const bundleName = `assets-dialogxml-jp-${sid}`;
  const bundlePath = await source.ensureBundle(bundleName);
  const data = await runPython({ op: 'dialog_xml', bundle: bundlePath });
  writeJsonFile(cacheFile, { show: data.show, text: data.text || '<root/>' });
  return { show: data.show, text: data.text || '<root/>' };
}

export async function loadAllScripts(
  root: string, fetcher: FetchFn, source: Source, sids: string[],
  progress?: (done: number, total: number) => void,
): Promise<Record<string, { show: string; text: string }>> {
  const out: Record<string, { show: string; text: string }> = {};
  let done = 0;
  await mapLimit(sids, 6, async (sid) => {
    out[sid] = await loadScriptXml(root, fetcher, source, sid);
    done++;
    progress?.(done, sids.length);
  });
  return out;
}

function readSpineAnimations(absSkel: string, absAtlas: string): SpineModelMeta | null {
  try {
    const atlasText = fs.readFileSync(absAtlas, 'utf8');
    const atlas = new TextureAtlas(atlasText);
    const bin = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
    const data = bin.readSkeletonData(new Uint8Array(fs.readFileSync(absSkel)));
    return {
      skel: '', atlas: '',
      animations: data.animations.map(a => a.name),
      width: data.width, height: data.height,
    };
  } catch {
    return null;
  }
}

export async function ensureSpineModels(
  root: string, _fetcher: FetchFn, source: Source, manifestNames: string[],
  opts: { refresh?: boolean; ids?: string[]; progress?: (m: string) => void } = {},
): Promise<Record<string, SpineModelMeta>> {
  const file = path.join(root, 'metadata/spine-models.json');
  const map = readJsonFile<Record<string, SpineModelMeta>>(file, {});
  const targets = opts.ids || manifestNames.filter(n => n.startsWith('assets-bundles-hcg-')).map(n => n.slice('assets-bundles-hcg-'.length));
  const todo = targets.filter(id => opts.refresh || !map[id]?.animations?.length || !map[id]?.skel);
  let done = 0;
  await mapLimit(todo, 2, async (cgId) => {
    try {
      const res = await source.resolve('spine', cgId);
      const meta = readSpineAnimations(path.join(root, 'library', res.skel), path.join(root, 'library', res.atlas));
      map[cgId] = {
        skel: res.skel, atlas: res.atlas,
        animations: meta?.animations?.length ? meta.animations : [cgId.length === 4 ? 'fp1' : 'act1'],
        width: meta?.width, height: meta?.height,
      };
      writeJsonFile(file, map);
    } catch (error) {
      map[cgId] = map[cgId] || { skel: '', atlas: '', animations: [cgId.length === 4 ? 'fp1' : 'act1'] };
      console.warn(`[rezoriri] spine ${cgId} 读取失败:`, error instanceof Error ? error.message : error);
    } finally {
      done++;
      opts.progress?.(`动态 CG Spine ${done}/${todo.length}`);
    }
  });
  return map;
}

export interface RebuildResult {
  index: any;
  stats: { characters: number; stories: number; addedStories?: number };
  added: number;
  newStories: number;
}

/** Rebuild metadata/groups.json, metadata/catalog.json, library/index.json and all story JSONs. */
export async function rebuildCatalogFiles(
  root: string, fetcher: FetchFn,
  opts: { refreshManifest?: boolean; refreshTables?: boolean; spineRefresh?: boolean; progress?: (m: string) => void } = {},
): Promise<RebuildResult> {
  const source = await ensureManifest(root, fetcher, { refresh: opts.refreshManifest, progress: opts.progress });
  const xml = await ensureTables(root, fetcher, { refresh: opts.refreshTables });
  source.reloadManifest();
  const manifestNames = source.manifest.names || [];
  const jpIds = manifestNames.filter(n => n.startsWith('assets-dialogxml-jp-')).map(n => n.slice('assets-dialogxml-jp-'.length)).sort();

  opts.progress?.(`正在解析 ${jpIds.length} 篇剧本…`);
  const scripts = await loadAllScripts(root, fetcher, source, jpIds, (done, total) => {
    if (done % 24 === 0 || done === total) opts.progress?.(`剧本解析 ${done}/${total}`);
  });

  opts.progress?.('正在读取动态 CG Spine 动作列表…');
  const spineModels = await ensureSpineModels(root, fetcher, source, manifestNames, { refresh: opts.spineRefresh });

  const built = buildCatalog({
    xml,
    manifestNames,
    manifestHashes: source.manifest.hashes || {},
    manifestDeps: source.manifest.dependencies || {},
    scripts,
    spineModels,
  });

  const prevIndex = readJsonFile<any>(path.join(root, 'library/index.json'), null);
  const prevVoiceSaved = new Map<string, number>();
  for (const s of prevIndex?.stories || []) prevVoiceSaved.set(s.id, Number(s.voiceSaved || 0));

  refreshLibraryFlags(built.index, rel => localExists(root, rel));
  for (const s of built.index.stories || []) {
    s.voiceSaved = prevVoiceSaved.get(s.id) || 0;
  }

  writeJsonFile(path.join(root, 'metadata/groups.json'), built.groupsFile);
  writeJsonFile(path.join(root, 'metadata/catalog.json'), built.index);
  writeJsonFile(path.join(root, 'library/index.json'), built.index);
  for (const [fileId, story] of Object.entries(built.stories)) {
    writeJsonFile(path.join(root, 'library/stories', `${fileId}.json`), story);
  }

  const prevIds = new Set((prevIndex?.stories || []).map((s: any) => s.id));
  const newStories = prevIndex ? built.index.stories.filter((s: any) => !prevIds.has(s.id)).length : built.index.stories.length;
  return {
    index: built.index,
    stats: { characters: built.index.stats?.characters || built.index.characters.length, stories: built.index.stories.length },
    added: newStories,
    newStories,
  };
}

interface Task { kind: string; u: string; v?: string; label: string }

export async function collect(
  root: string,
  options: { roles: string[]; scope: string; retryMissing?: boolean; fetchResource?: FetchFn } ,
): Promise<void> {
  const fetcher = options.fetchResource || (globalThis.fetch.bind(globalThis) as FetchFn);
  const source = await ensureManifest(root, fetcher);
  const indexPath = path.join(root, 'library/index.json');
  const index = readJsonFile<any>(indexPath, null);
  if (!index) throw new Error('内容库尚未初始化。');

  const scope = options.scope || 'all';
  const roleIds = new Set(options.roles || []);
  const targetRoles = (index.characters || []).filter((c: any) => roleIds.has(c.id) && c.id !== 'main');
  const isMainOnly = roleIds.has('main') && targetRoles.length === 0;

  const statusFile = statusPath(root);
  const state: any = {
    state: 'running', type: 'collect', phase: scope, scope,
    roles: [...roleIds], targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [] as any[],
    started: new Date().toISOString(), pid: process.pid,
  };
  const saveStatus = () => writeJsonFile(statusFile, state);
  saveStatus();

  const tasks: Task[] = [];
  const seen = new Set<string>();
  const pushTask = (kind: string, u: string, label: string, v?: string) => {
    if (!u) return;
    const key = `${kind}|${u}|${v || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push({ kind, u, label, v });
  };

  const want = (name: string) => scope === 'all' || scope === name;
  for (const role of targetRoles) {
    if (want('portraits')) pushTask('portrait', role.id, `${role.name} 立绘`);
    if (want('cg')) for (const cg of role.cg || []) pushTask(cg.kind === 'cgicon' ? 'cgicon' : 'bg', cg.tag, `${role.name} CG`);
    if (want('motions')) for (const m of role.motions || []) pushTask('spine', m.cgId, `${role.name} 动态 CG ${m.cgId}`);
    if (want('voices')) for (const v of role.voices || []) pushTask('voice', v.tag, `${role.name} 语音`);
  }

  if (want('stories') || scope === 'all') {
    const relatedStories = (index.stories || []).filter((s: any) => {
      if (isMainOnly) return true;
      return targetRoles.some((r: any) => s.character === r.id || (s.characters || []).includes(r.id));
    });
    for (const s of relatedStories) {
      const fileAbs = path.join(root, 'library', s.file);
      if (!fs.existsSync(fileAbs)) continue;
      const story = readJsonFile<any>(fileAbs, null);
      const refs = story?.refs;
      if (!refs) continue;
      for (const t of refs.bg || []) pushTask('bg', t, `${s.title} 背景`);
      for (const t of refs.bgm || []) pushTask('bgm', t, `${s.title} BGM`);
      for (const t of refs.bgv || []) pushTask('bgv', t, `${s.title} 背景语音`);
      for (const t of refs.se || []) pushTask('se', t, `${s.title} 音效`);
      for (const t of refs.voice || []) pushTask('voice', t, `${s.title} 语音`);
      for (const t of refs.dcg || []) pushTask('spine', t, `${s.title} 动态 CG`);
    }
  }

  state.targets = tasks.length;
  saveStatus();

  let checked = 0;
  await mapLimit(tasks, 4, async task => {
    try {
      await source.resolve(task.kind, task.u, { variant: task.v || '' });
      state.saved++;
    } catch (error) {
      // Individual missing assets (e.g. clips referenced by script but absent in official bundle)
      // are non-fatal warnings so a handful of bad refs never fail an otherwise healthy download.
      state.skipped++;
      state.warnings = state.warnings || [];
      const msg = error instanceof Error ? error.message : String(error);
      if (state.warnings.length < 30) state.warnings.push({ item: task.label, error: msg });
    } finally {
      checked++;
      state.checked = checked;
      if (checked % 5 === 0 || checked === tasks.length) saveStatus();
    }
  });

  // Update story voiceSaved counters and model skel/atlas refs from disk/cache.
  for (const s of index.stories || []) {
    const storyAbs = path.join(root, 'library', s.file);
    if (!fs.existsSync(storyAbs)) continue;
    const story = readJsonFile<any>(storyAbs, null);
    const vtags: string[] = story?.refs?.voice || [];
    s.voiceSaved = vtags.filter(t => localExists(root, voiceLocalFile(t))).length;
  }
  const spineCacheDir = path.join(root, 'metadata/spine-cache');
  for (const c of index.characters || []) {
    for (const m of c.motions || []) {
      const cm = readJsonFile<any>(path.join(spineCacheDir, `${safeName(m.cgId)}.json`), null);
      if (cm?.skel) m.skel = cm.skel;
      if (cm?.atlas) m.atlas = cm.atlas;
    }
  }
  refreshLibraryFlags(index, rel => localExists(root, rel));
  // Portraits are downloaded via model slots; mark collected when portrait cache exists.
  for (const c of index.characters || []) {
    if (c.id === 'main') continue;
    const pc = path.join(root, 'metadata/portrait-cache', `${safeName(c.id)}.json`);
    if (fs.existsSync(pc)) {
      const meta = readJsonFile<any>(pc, null);
      const faceList: string[] = meta?.faceList || [];
      if (faceList.length) {
        c.portraits = faceList.map(f => ({
          phase: f, label: f === 'face01' ? '默认立绘' : f,
          model: `p-${safeName(c.id)}-${f}`,
          file: meta.faces?.[f]?.file || `media/portrait/g${c.id}/${f}.png`,
          downloaded: true,
        }));
        const models = c.portraits.map((p: any) => ({
          id: p.model, kind: 'portrait', group: c.id, face: p.phase,
          defaultAnimation: p.phase, animations: faceList,
        }));
        index.skeletons = [...(index.skeletons || []).filter((m: any) => m.group !== c.id || !m.id.startsWith('p-')), ...models];
      }
    }
  }
  index.meta = { ...(index.meta || {}), lastCollectAt: new Date().toISOString() };
  writeJsonFile(indexPath, index);
  writeJsonFile(path.join(root, 'metadata/catalog.json'), index);

  const nothingSaved = tasks.length > 0 && state.saved === 0;
  if (nothingSaved) {
    state.failed = state.skipped;
    state.errors = (state.warnings || []).slice(0, 30);
    state.error = state.errors[0]?.error || '资源下载失败';
  }
  Object.assign(state, {
    state: nothingSaved ? 'failed' : 'ready',
    phase: 'done',
    finished: new Date().toISOString(),
  });
  saveStatus();
}

export async function syncCatalog(
  root: string, fetcher: FetchFn,
  opts: { force?: boolean; progress?: (msg: string) => void } = {},
): Promise<{ stats: any; added: number; newStories: number }> {
  const result = await rebuildCatalogFiles(root, fetcher, {
    refreshManifest: true,
    refreshTables: true,
    spineRefresh: false,
    progress: opts.progress,
  });
  return { stats: { ...result.stats, added: result.added }, added: result.added, newStories: result.newStories };
}
