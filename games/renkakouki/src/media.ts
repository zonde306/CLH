import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync, renameFileSync } from '../../../app/atomic-file.ts';
import { BGM_TRACKS, TABLE_ASSETS } from './constants.ts';
import { compileCatalog, type CompileInput } from './catalog.ts';
import { createRemoteSource, mapLimit, type AnyMap, type FetchFn, type RemoteSource } from './source.ts';
import { decodeLang, decodeTables } from './tables.ts';
import { runPython } from './python.ts';

export function readJsonFile<T = AnyMap>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}
export function writeJsonFile(file: string, data: unknown): void {
  writeAtomicFileSync(file, JSON.stringify(data));
}

export const paths = (root: string) => ({
  library: path.join(root, 'library'),
  index: path.join(root, 'library', 'index.json'),
  storiesDir: path.join(root, 'library', 'stories'),
  catalog: path.join(root, 'metadata', 'catalog.json'),
  assetMap: path.join(root, 'metadata', 'asset-map.json'),
  rawDir: path.join(root, 'metadata', 'raw'),
  bundlesDir: path.join(root, 'state', 'bundles'),
  status: path.join(root, 'state', 'collect-status.json'),
});

export function statusPath(root: string): string { return paths(root).status; }

function assetMapPath(root: string) { return paths(root).assetMap; }
export function loadAssetMap(root: string): AnyMap {
  return readJsonFile<AnyMap>(assetMapPath(root), { images: {}, audios: {}, videos: {} });
}
export function saveAssetMap(root: string, assetMap: AnyMap): void {
  writeJsonFile(assetMapPath(root), assetMap);
}

function localAbs(root: string, relFile: string): string {
  return path.join(root, 'library', relFile);
}

async function ensureBundleFile(root: string, hash: string, url: string, size: number, source: RemoteSource): Promise<string> {
  const dest = path.join(paths(root).bundlesDir, `${hash}.bundle`);
  if (fs.existsSync(dest)) {
    if (!size || fs.statSync(dest).size === size) return dest;
    fs.unlinkSync(dest);
  }
  await source.downloadToFile(url, dest, { size: size || undefined });
  return dest;
}

interface ImageTask { key: string; entry: AnyMap; }
interface AudioTask { key: string; entry: AnyMap; }

async function extractImagesBatch(root: string, tasks: ImageTask[]): Promise<AnyMap> {
  const source = createRemoteSource();
  const chunkSize = 8;
  const chunks: ImageTask[][] = [];
  for (let i = 0; i < tasks.length; i += chunkSize) chunks.push(tasks.slice(i, i + chunkSize));
  let ok = 0, failed = 0;
  const errors: string[] = [];
  await mapLimit(chunks, 4, async chunk => {
    // Ensure all bundles in this chunk are downloaded first
    const withBundles: Array<{ t: ImageTask; bundleFile: string }> = [];
    for (const t of chunk) {
      try {
        const bundleFile = await ensureBundleFile(root, t.entry.hash, t.entry.u, t.entry.size, source);
        withBundles.push({ t, bundleFile });
      } catch (err) {
        failed++;
        errors.push(`${t.key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!withBundles.length) return;
    const req = {
      op: 'jobs',
      jobs: withBundles.map(({ t, bundleFile }) => ({
        op: 'images',
        bundle: path.resolve(bundleFile),
        items: [{ name: t.entry.n, out: path.resolve(localAbs(root, t.entry.f)) }],
      })),
    };
    try {
      const res = await runPython<{ jobs: AnyMap[] }>(req, 300_000);
      res.jobs.forEach((j, idx) => {
        const t = withBundles[idx].t;
        const inner = j?.result?.results?.[0];
        if (j.ok && inner?.ok && fs.existsSync(localAbs(root, t.entry.f))) ok++;
        else { failed++; errors.push(`${t.key}: ${inner?.error || j.error || 'extract failed'}`); }
      });
    } catch (err) {
      failed += withBundles.length;
      for (const { t } of withBundles) errors.push(`${t.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return { ok, failed, errors };
}

async function extractAudiosBatch(root: string, tasks: AudioTask[]): Promise<{ ok: number; failed: number; errors: string[]; fByKey: Record<string, string> }> {
  const source = createRemoteSource();
  // Group tasks by bundle hash so multi-clip bundles are opened once
  const byHash = new Map<string, AudioTask[]>();
  for (const t of tasks) {
    const arr = byHash.get(t.entry.hash) || [];
    arr.push(t);
    byHash.set(t.entry.hash, arr);
  }
  const groups = [...byHash.values()].map(arr => arr[0].entry);
  // Chunk groups of bundles together (one 'jobs' entry per bundle containing all its clips)
  const groupTasks = [...byHash.values()];
  const batchSize = 4;
  const batches: AudioTask[][][] = [];
  for (let i = 0; i < groupTasks.length; i += batchSize) batches.push(groupTasks.slice(i, i + batchSize));
  let ok = 0, failed = 0;
  const errors: string[] = [];
  const fByKey: Record<string, string> = {};
  void groups;

  await mapLimit(batches, 4, async batch => {
    const bundleJobs: AnyMap[] = [];
    const meta: Array<{ group: AudioTask[]; bundleFile: string }> = [];
    for (const group of batch) {
      try {
        const e0 = group[0].entry;
        const bundleFile = await ensureBundleFile(root, e0.hash, e0.u, e0.size, source);
        bundleJobs.push({
          op: 'audio',
          bundle: path.resolve(bundleFile),
          items: group.map(t => ({ name: t.entry.clip || t.entry.n, out: path.resolve(localAbs(root, t.entry.f)) })),
        });
        meta.push({ group, bundleFile });
      } catch (err) {
        failed += group.length;
        for (const t of group) errors.push(`${t.key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!bundleJobs.length) return;
    try {
      const res = await runPython<{ jobs: AnyMap[] }>({ op: 'jobs', jobs: bundleJobs }, 300_000);
      res.jobs.forEach((j, idx) => {
        const g = meta[idx].group;
        if (!j.ok) {
          failed += g.length;
          for (const t of g) errors.push(`${t.key}: ${j.error || 'audio extract failed'}`);
          return;
        }
        const results: AnyMap[] = j.result?.results || [];
        results.forEach((r, i) => {
          const t = g[i];
          if (r?.ok && r.out && fs.existsSync(r.out)) {
            const rel = path.relative(path.join(root, 'library'), r.out).split(path.sep).join('/');
            fByKey[t.key] = rel;
            t.entry.f = rel;
            ok++;
          } else {
            failed++;
            errors.push(`${t.key}: ${r?.error || 'no clip output'}`);
          }
        });
      });
    } catch (err) {
      for (const g of batch) {
        failed += g.length;
        for (const t of g) errors.push(`${t.key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
  return { ok, failed, errors, fByKey };
}

function localExistsForImage(root: string, entry: AnyMap): boolean {
  return Boolean(entry?.f) && fs.existsSync(localAbs(root, entry.f));
}

export async function resolveMedia(root: string, kind: string, u: string, _fetchResource?: FetchFn) {
  const assetMap = loadAssetMap(root);
  const source = createRemoteSource(_fetchResource);

  if (kind === 'image') {
    const entry = assetMap.images?.[u];
    if (!entry) {
      if (u && !u.includes('..') && fs.existsSync(localAbs(root, u))) return { file: u };
      throw Object.assign(new Error(`未知图片资源：${u}`), { status: 404 });
    }
    if (localExistsForImage(root, entry)) return { file: entry.f };
    await extractImagesBatch(root, [{ key: u, entry }]);
    if (!localExistsForImage(root, entry)) throw new Error(`图片解包失败：${u}`);
    assetMap.images[u] = entry;
    saveAssetMap(root, assetMap);
    return { file: entry.f };
  }

  if (kind === 'audio') {
    const entry = assetMap.audios?.[u];
    if (!entry) {
      if (u && !u.includes('..') && fs.existsSync(localAbs(root, u))) return { file: u };
      throw Object.assign(new Error(`未知音频资源：${u}`), { status: 404 });
    }
    if (entry.f && fs.existsSync(localAbs(root, entry.f))) return { file: entry.f };
    const res = await extractAudiosBatch(root, [{ key: u, entry }]);
    if (!res.fByKey[u]) throw new Error(`音频解包失败：${u}`);
    saveAssetMap(root, assetMap);
    return { file: res.fByKey[u] };
  }

  if (kind === 'video') {
    const entry = assetMap.videos?.[u];
    if (!entry) {
      if (u && !u.includes('..') && fs.existsSync(localAbs(root, u))) return { file: u };
      throw Object.assign(new Error(`未知视频资源：${u}`), { status: 404 });
    }
    if (!fs.existsSync(localAbs(root, entry.f))) {
      await source.downloadToFile(entry.u, localAbs(root, entry.f), { size: entry.size });
    }
    return { file: entry.f };
  }

  throw Object.assign(new Error(`不支持的资源类型：${kind}`), { status: 400 });
}

export interface SyncProgress { phase?: string; message?: string; checked?: number; targets?: number; }

export async function syncCatalogData(root: string, fetchResource?: FetchFn, onProgress?: (p: SyncProgress) => void, opts: { forceRefresh?: boolean } = {}) {
  const source = createRemoteSource(fetchResource);
  onProgress?.({ phase: 'version', message: '读取远端资源版本与清单…' });
  const dm = await source.fetchDefaultManifest(Boolean(opts.forceRefresh));
  const rv = await source.fetchRawVideos(Boolean(opts.forceRefresh));

  // Extract static_data2 + jp_lang TextAssets from bundles
  const p = paths(root);
  fs.mkdirSync(p.rawDir, { recursive: true });
  const tableBufs: Record<string, Buffer> = {};
  const textSpecs = [
    { key: 'tables', assetPath: TABLE_ASSETS.staticData2, file: path.join(p.rawDir, 'static_data2.bytes') },
    { key: 'lang', assetPath: TABLE_ASSETS.jpLang, file: path.join(p.rawDir, 'jp_lang.bytes') },
  ];
  onProgress?.({ phase: 'tables', message: '下载并解包数据表与日文文本…' });
  await mapLimit(textSpecs, 2, async spec => {
    const a = dm.assetByPath.get(spec.assetPath) || dm.assetByLowerPath.get(spec.assetPath.toLowerCase());
    if (!a) throw new Error(`清单缺少表资源 ${spec.assetPath}`);
    const b = dm.bundleById.get(Number(a.BundleID));
    if (!b) throw new Error(`清单缺少表 Bundle ${spec.assetPath}`);
    const bundleFile = await ensureBundleFile(root, b.FileHash, `https://shiyuu-cdn.ingame.jp/qxClient/H5/WebGL/DefaultPackage/1.1.0/${b.FileHash}.bundle`, Number(b.FileSize), source);
    const res = await runPython<{ ok: boolean; out: string }>({ op: 'text', bundle: path.resolve(bundleFile), out: path.resolve(spec.file) }, 120_000);
    if (!res?.ok || !fs.existsSync(spec.file)) throw new Error(`解包文本失败 ${spec.assetPath}`);
    tableBufs[spec.key] = fs.readFileSync(spec.file);
  });

  const tables = decodeTables(tableBufs.tables, new Set(['SysHeroData', 'SysAvatarData', 'SysDialogData', 'SysDialogGroupData', 'SysTaskSerialData', 'SysFactionData', 'SysWordData', 'SysWordGroupData']));
  const lang = decodeLang(tableBufs.lang);
  onProgress?.({ phase: 'catalog', message: '编译角色与剧本目录…' });

  const compiled = compileCatalog({
    tables, lang, manifest: dm.manifest, rawVideos: rv.videos,
    packageVersion: dm.version, rawVersion: rv.version,
  } as CompileInput);

  // Persist catalog + asset map + story files into library
  writeJsonFile(p.catalog, compiled.catalog);
  writeJsonFile(p.index, compiled.catalog);
  writeJsonFile(p.assetMap, compiled.assetMap);
  fs.mkdirSync(p.storiesDir, { recursive: true });
  const validNames = new Set<string>();
  for (const s of compiled.stories) {
    const name = `${s.id}.json`;
    validNames.add(name);
    writeJsonFile(path.join(p.storiesDir, name), s.data);
  }
  if (fs.existsSync(p.storiesDir)) {
    for (const name of fs.readdirSync(p.storiesDir)) {
      if (name.endsWith('.json') && !validNames.has(name)) fs.unlinkSync(path.join(p.storiesDir, name));
    }
  }
  return { ...compiled, tables, lang, version: dm.version, rawVersion: rv.version };
}

/** Refresh cached story media maps and character file paths from assetMap after downloads. */
export function refreshLibraryFileRefs(root: string, assetMap: AnyMap): void {
  const p = paths(root);
  const catalog = readJsonFile<AnyMap>(p.catalog, null);
  if (!catalog) return;

  const imageFileByOldRel = new Map<string, string>();
  for (const e of Object.values(assetMap.images || {}) as AnyMap[]) imageFileByOldRel.set(e.f, e.f);
  const audioRel = (key: string) => assetMap.audios?.[key]?.f || '';
  const bgmKeyForFile = (file: string) => BGM_TRACKS.find(t => audioRel(t.key) === file)?.key;

  const fixCharVoices = (c: AnyMap) => {
    if (!Array.isArray(c.voices)) return;
    for (const v of c.voices) {
      if (v.audioKey && assetMap.audios?.[v.audioKey]) v.file = assetMap.audios[v.audioKey].f;
    }
  };
  for (const c of catalog.characters || []) fixCharVoices(c);
  writeJsonFile(p.catalog, catalog);
  writeJsonFile(p.index, catalog);

  if (fs.existsSync(p.storiesDir)) {
    for (const name of fs.readdirSync(p.storiesDir)) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(p.storiesDir, name);
      const data = readJsonFile<AnyMap>(full, null);
      if (!data?.media?.audio) continue;
      for (const r of data.dialogList || []) {
        if (r.voice && assetMap.audios?.[r.voice]) {
          data.media.audio[r.voice] = assetMap.audios[r.voice].f;
        }
        if (r.bgm && assetMap.audios?.[r.bgm]) data.media.audio[r.bgm] = assetMap.audios[r.bgm].f;
      }
      void imageFileByOldRel; void bgmKeyForFile;
      writeAtomicFileSync(full, JSON.stringify(data));
    }
  }
}

function scopeFilter(scope: string, assetMap: AnyMap): { imageEntries: ImageTask[]; audioEntries: AudioTask[]; videoEntries: AnyMap[] } {
  const allImages = (): ImageTask[] => Object.entries(assetMap.images || {}).map(([key, entry]) => ({ key, entry: entry as AnyMap }));
  const allAudios = (): AudioTask[] => Object.entries(assetMap.audios || {}).map(([key, entry]) => ({ key, entry: entry as AnyMap }));
  const allVideos = () => Object.values(assetMap.videos || {}) as AnyMap[];
  const catImages = (pred: (k: string) => boolean) => allImages().filter(x => pred(x.key));

  switch (scope) {
    case 'portraits':
      return { imageEntries: catImages(k => k.includes('/Hero/Detail/') || k.includes('/Hero/Avatar/')), audioEntries: [], videoEntries: [] };
    case 'cg':
      return { imageEntries: catImages(k => k.includes('/BackGround/') || k.includes('/Interlude/') || k.includes('/LotteryBg/')), audioEntries: [], videoEntries: [] };
    case 'voices':
      return { imageEntries: [], audioEntries: allAudios(), videoEntries: [] };
    case 'motions':
      return { imageEntries: [], audioEntries: [], videoEntries: allVideos() };
    case 'stories':
      return { imageEntries: allImages().filter(x => x.key.includes('/BackGround/')), audioEntries: allAudios(), videoEntries: [] };
    default:
      return { imageEntries: allImages(), audioEntries: allAudios(), videoEntries: allVideos() };
  }
}

export async function collect(root: string, opts: { roles?: string[]; scope?: string; fetchResource?: FetchFn; onProgress?: (state: AnyMap) => void } = {}) {
  const scope = opts.scope || 'all';
  let assetMap = loadAssetMap(root);
  if (!assetMap.images || !Object.keys(assetMap.images).length) {
    await syncCatalogData(root, opts.fetchResource);
    assetMap = loadAssetMap(root);
  }
  const source = createRemoteSource(opts.fetchResource);
  const filter = scopeFilter(scope, assetMap);

  // Skip already saved items
  const imageTodo = filter.imageEntries.filter(t => !fs.existsSync(localAbs(root, t.entry.f)));
  const audioTodo = filter.audioEntries.filter(t => !(t.entry.f && fs.existsSync(localAbs(root, t.entry.f))));
  const videoTodo = filter.videoEntries.filter(v => !fs.existsSync(localAbs(root, v.f)));
  const targets = imageTodo.length + audioTodo.length + videoTodo.length;
  const state: AnyMap = { state: 'running', phase: 'downloading', scope, targets, checked: 0, saved: 0, failed: 0, errors: [], started: new Date().toISOString() };
  const save = () => {
    writeJsonFile(paths(root).status, state);
    opts.onProgress?.(state);
  };
  save();

  // Download video files directly (streaming)
  await mapLimit(videoTodo, 10, async v => {
    try {
      await source.downloadToFile(v.u, localAbs(root, v.f), { size: v.size });
      state.saved++;
    } catch (err) {
      state.failed++;
      state.errors.push(`${v.f}: ${err instanceof Error ? err.message : String(err)}`);
    }
    state.checked++;
    if (state.checked % 10 === 0) save();
  });
  save();

  // Download image/audio bundles in parallel (16 concurrent SOCKS5 downloads)
  const bundleMap = new Map<string, { hash: string; url: string; size: number }>();
  for (const t of imageTodo) if (!bundleMap.has(t.entry.hash)) bundleMap.set(t.entry.hash, { hash: t.entry.hash, url: t.entry.u, size: t.entry.size });
  for (const t of audioTodo) if (!bundleMap.has(t.entry.hash)) bundleMap.set(t.entry.hash, { hash: t.entry.hash, url: t.entry.u, size: t.entry.size });
  const bundles = [...bundleMap.values()];
  state.phase = 'bundles';
  state.bundleTotal = bundles.length;
  state.bundleDone = 0;
  save();
  await mapLimit(bundles, 16, async b => {
    try { await ensureBundleFile(root, b.hash, b.url, b.size, source); }
    catch (err) { state.errors.push(`bundle ${b.hash}: ${err instanceof Error ? err.message : String(err)}`); }
    state.bundleDone++;
    if (state.bundleDone % 25 === 0 || state.bundleDone === bundles.length) save();
  });

  // Extract images then audios
  state.phase = 'extracting';
  save();
  const imgRes = await extractImagesBatch(root, imageTodo);
  const audRes = await extractAudiosBatch(root, audioTodo);
  state.failed = state.failed + imgRes.failed + audRes.failed;
  state.errors.push(...imgRes.errors.slice(0, 30), ...audRes.errors.slice(0, 30));
  saveAssetMap(root, assetMap);
  refreshLibraryFileRefs(root, assetMap);

  state.state = 'done';
  state.phase = 'done';
  state.saved = targets - state.failed;
  state.finished = new Date().toISOString();
  save();
  return { ok: state.failed === 0, targets, failed: state.failed, errors: state.errors.slice(0, 20), images: imgRes, audios: { ok: audRes.ok, failed: audRes.failed } };
}

export { renameFileSync };
