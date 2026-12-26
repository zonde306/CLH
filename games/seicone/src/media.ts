import fs from 'node:fs';
import path from 'node:path';
import { GAME_ID, RESOURCE_BASE } from './constants.ts';
import { bundleBaseFromUrl, compileCatalog, type AssetMap } from './catalog.ts';
import { createRemoteSource, safeLocalName, type AnyMap, type FetchFn, type RemoteSource } from './source.ts';

export function readJsonFile<T = AnyMap>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

function writeBufferAtomic(file: string, buf: Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

function safeLibraryFile(rel: string): string {
  const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.startsWith('/') || !norm.startsWith('media/')) {
    throw Object.assign(new Error(`非法的本地资源路径：${rel}`), { status: 400 });
  }
  return norm;
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'collect-status.json');
}

let mapCache: {
  map: AssetMap;
  imageByFile: Map<string, string>;
  audioByFile: Map<string, string>;
  videoByFile: Map<string, string>;
} | null = null;
let lastMapFile = '';
let lastMapMtime = -1;

export function loadAssetMap(root: string) {
  const file = path.join(root, 'metadata', 'asset-map.json');
  if (!fs.existsSync(file)) throw Object.assign(new Error('缺少资源映射表，请先同步目录。'), { status: 404 });
  const stat = fs.statSync(file);
  if (mapCache && lastMapFile === file && lastMapMtime === stat.mtimeMs) return mapCache;
  const map = readJsonFile<AssetMap>(file, { version: '', images: {}, audios: {}, videos: {}, models: {} });
  map.videos = map.videos || {};
  const imageByFile = new Map<string, string>();
  for (const [k, v] of Object.entries(map.images || {})) imageByFile.set(v.f, k);
  const audioByFile = new Map<string, string>();
  for (const [k, v] of Object.entries(map.audios || {})) audioByFile.set(v.f, k);
  const videoByFile = new Map<string, string>();
  for (const [k, v] of Object.entries(map.videos || {})) videoByFile.set(v.f, k);
  mapCache = { map, imageByFile, audioByFile, videoByFile };
  lastMapFile = file;
  lastMapMtime = stat.mtimeMs;
  return mapCache;
}

const inflight = new Map<string, Promise<unknown>>();

async function dedupe<T>(key: string, work: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const p = work().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export interface ResolvedMedia {
  kind: string;
  file: string;
  ske?: string;
  atlas?: string;
  pages?: string[];
  armature?: string;
  animations?: string[];
}

export async function resolveMedia(root: string, kind: string, u: string, fetchResource?: FetchFn): Promise<ResolvedMedia> {
  if (!u || u.length > 2048 || /^(?:file:|data:)/i.test(u)) {
    throw Object.assign(new Error('资源标识无效。'), { status: 400 });
  }
  const { map, imageByFile, audioByFile, videoByFile } = loadAssetMap(root);
  const libRoot = path.join(root, 'library');

  if (kind === 'image') {
    let key = map.images[u] ? u : '';
    if (!key && u.startsWith('media/')) key = imageByFile.get(safeLibraryFile(u)) || '';
    if (!key || !map.images[key]) throw Object.assign(new Error(`未收录的图片：${u}`), { status: 404 });
    const entry = map.images[key];
    const rel = safeLibraryFile(entry.f);
    const dest = path.join(libRoot, rel);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 64) return { kind, file: rel };
    return dedupe(`image:${dest}`, async () => {
      const remote = createRemoteSource(fetchResource);
      const buf = await remote.fetchBuffer(entry.u, { timeoutMs: 120_000 });
      const head = buf.subarray(0, 16).toString('utf8').trimStart();
      if (buf.length < 32 || head.startsWith('<') || head.startsWith('{')) {
        throw Object.assign(new Error('图片数据异常。'), { status: 502 });
      }
      writeBufferAtomic(dest, buf);
      return { kind, file: rel };
    });
  }

  if (kind === 'audio') {
    let key = map.audios[u] ? u : '';
    if (!key && u.startsWith('media/')) key = audioByFile.get(safeLibraryFile(u)) || '';
    if (!key || !map.audios[key]) throw Object.assign(new Error(`未收录的音频：${u}`), { status: 404 });
    const entry = map.audios[key];
    const rel = safeLibraryFile(entry.f);
    const dest = path.join(libRoot, rel);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 256) return { kind, file: rel };
    return dedupe(`audio:${dest}`, async () => {
      const remote = createRemoteSource(fetchResource);
      const buf = await remote.fetchBuffer(entry.u, { timeoutMs: 120_000 });
      const head = buf.subarray(0, 16).toString('utf8').trimStart();
      if (buf.length < 256 || head.startsWith('<') || head.startsWith('{')) {
        throw Object.assign(new Error('音频下载返回了非音频内容。'), { status: 502 });
      }
      writeBufferAtomic(dest, buf);
      return { kind, file: rel };
    });
  }

  if (kind === 'video') {
    let key = map.videos[u] ? u : '';
    if (!key && u.startsWith('media/')) key = videoByFile.get(safeLibraryFile(u)) || '';
    if (!key || !map.videos[key]) throw Object.assign(new Error(`未收录的视频：${u}`), { status: 404 });
    const entry = map.videos[key];
    const rel = safeLibraryFile(entry.f);
    const dest = path.join(libRoot, rel);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 4096) return { kind, file: rel };
    return dedupe(`video:${dest}`, async () => {
      const remote = createRemoteSource(fetchResource);
      const buf = await remote.fetchBuffer(entry.u, { timeoutMs: 360_000 });
      const head = buf.subarray(0, 32).toString('utf8').trimStart();
      const hasFtyp = buf.subarray(4, 8).toString('ascii') === 'ftyp';
      if (buf.length < 4096 || head.startsWith('<') || (!hasFtyp && buf.length < 1024 * 1024)) {
        throw Object.assign(new Error('视频数据异常（非 MP4 内容）。'), { status: 502 });
      }
      writeBufferAtomic(dest, buf);
      return { kind, file: rel };
    });
  }

  if (kind === 'model') {
    const modelRef = u;
    const m = map.models[modelRef];
    if (!m) throw Object.assign(new Error(`未收录的模型：${modelRef}`), { status: 404 });
    const dir = safeLibraryFile(`${m.dir}/ske.bin`).slice(0, -'ske.bin'.length);
    const skeFile = `${dir}ske.bin`;
    const atlasFile = `${dir}tex.json`;
    const pngFile = `${dir}tex.png`;
    const skeDest = path.join(libRoot, skeFile);
    const atlasDest = path.join(libRoot, atlasFile);
    const pngDest = path.join(libRoot, pngFile);
    const complete = () => [skeDest, atlasDest, pngDest].every(f => fs.existsSync(f) && fs.statSync(f).size > 64);
    if (complete()) {
      return { kind, file: skeFile, ske: skeFile, atlas: atlasFile, pages: [pngFile], armature: m.armature, animations: m.animations };
    }
    return dedupe(`model:${modelRef}`, async () => {
      const remote = createRemoteSource(fetchResource);
      const jobs: Promise<void>[] = [];
      if (!fs.existsSync(skeDest) || fs.statSync(skeDest).size <= 64) {
        jobs.push((async () => {
          let buf: Buffer;
          try {
            buf = await remote.fetchBuffer(m.ske, { timeoutMs: 180_000 });
          } catch (err) {
            if (!m.skeJson) throw err;
            buf = await remote.fetchBuffer(m.skeJson, { timeoutMs: 180_000 });
          }
          const isBin = buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'DBDT';
          const trimmed = buf.subarray(0, 64).toString('utf8').trimStart();
          const isJson = trimmed.startsWith('{');
          if (!isBin && !isJson) throw Object.assign(new Error(`模型骨骼格式无效：${modelRef}`), { status: 502 });
          writeBufferAtomic(skeDest, buf);
        })());
      }
      if (!fs.existsSync(atlasDest) || fs.statSync(atlasDest).size <= 64) {
        jobs.push((async () => {
          const buf = await remote.fetchBuffer(m.atlas, { timeoutMs: 120_000 });
          const parsed = JSON.parse(buf.toString('utf8')) as AnyMap;
          if (!parsed || !Array.isArray(parsed.SubTexture)) throw new Error('贴图集 JSON 缺少 SubTexture。');
          writeBufferAtomic(atlasDest, Buffer.from(JSON.stringify(parsed)));
        })());
      }
      if (!fs.existsSync(pngDest) || fs.statSync(pngDest).size <= 64) {
        jobs.push((async () => {
          const buf = await remote.fetchBuffer(m.png, { timeoutMs: 180_000 });
          const isPng = buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50;
          const isJpg = buf.length > 24 && buf[0] === 0xff && buf[1] === 0xd8;
          if (!isPng && !isJpg) throw Object.assign(new Error(`模型贴图格式无效：${modelRef}`), { status: 502 });
          writeBufferAtomic(pngDest, buf);
        })());
      }
      await Promise.all(jobs);
      if (!complete()) throw Object.assign(new Error('模型文件下载不完整。'), { status: 502 });
      return { kind, file: skeFile, ske: skeFile, atlas: atlasFile, pages: [pngFile], armature: m.armature, animations: m.animations };
    });
  }

  throw Object.assign(new Error(`不支持的资源类型：${kind}`), { status: 400 });
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface SyncProgress {
  phase: string;
  message?: string;
  checked?: number;
  targets?: number;
}

function extractThirdUrlsByBase(config: AnyMap): Map<string, string> {
  const out = new Map<string, string>();
  for (const tblName of ['HeroDatingWelfareSpecialConfig', 'HeroDatingWelfareSpecialTestConfig', 'HeroDatingWelfareConfig']) {
    const scan = (node: unknown) => {
      if (Array.isArray(node)) { for (const x of node) scan(x); return; }
      if (!node || typeof node !== 'object') return;
      const obj = node as AnyMap;
      if (typeof obj.thirdUrl === 'string' && obj.thirdUrl.startsWith('http')) {
        const bBase = bundleBaseFromUrl(obj.thirdUrl);
        if (!out.has(bBase)) out.set(bBase, obj.thirdUrl);
      }
      for (const v of Object.values(obj)) {
        if (v && typeof v === 'object') scan(v);
      }
    };
    scan(config[tblName]);
  }
  return out;
}

export function refreshDownloadFlags(root: string): AnyMap {
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJsonFile<AnyMap>(indexFile, {});
  if (!Array.isArray(index.characters)) return index;
  const libRoot = path.join(root, 'library');
  const mapInfo = (() => { try { return loadAssetMap(root); } catch { return null; } })();
  const modelCached = (modelRef: string) => {
    if (!mapInfo) return false;
    const m = mapInfo.map.models[modelRef];
    if (!m) return false;
    return ['ske.bin', 'tex.json', 'tex.png'].every(f => {
      const p = path.join(libRoot, m.dir, f);
      return fs.existsSync(p) && fs.statSync(p).size > 64;
    });
  };
  const fileCached = (rel: string) => {
    if (!rel || !rel.startsWith('media/')) return false;
    const p = path.join(libRoot, rel);
    return fs.existsSync(p) && fs.statSync(p).size > 64;
  };
  const imageKeyCached = (key: string) => {
    const entry = mapInfo?.map.images[key];
    return entry ? fileCached(entry.f) : false;
  };
  const videoKeyCached = (key: string) => {
    const entry = mapInfo?.map.videos[key];
    return entry ? fileCached(entry.f) : false;
  };

  for (const ch of index.characters) {
    let total = 0, present = 0;
    for (const slot of (ch.portraits || [])) {
      if (slot.file) {
        const ok = fileCached(slot.file);
        slot.downloaded = ok; total++; if (ok) present++;
      } else if (slot.model) {
        const sk = (index.skeletons || []).find((s: AnyMap) => s.id === slot.model);
        if (sk?.modelRef) {
          const ok = modelCached(sk.modelRef);
          slot.downloaded = ok; total++; if (ok) present++;
        }
      }
    }
    for (const item of (ch.motions || [])) {
      let ok = true;
      if (item.modelRef) ok = modelCached(String(item.modelRef));
      if (item.video) ok = ok && videoKeyCached(String(item.video));
      if (item.bg) ok = ok && imageKeyCached(String(item.bg));
      item.downloaded = ok;
      total++; if (ok) present++;
    }
    for (const item of (ch.cg || [])) {
      const ok = fileCached(item.file);
      item.downloaded = ok; total++; if (ok) present++;
    }
    for (const item of (ch.voices || [])) {
      const ok = fileCached(item.file);
      item.downloaded = ok; total++; if (ok) present++;
    }
    ch.collected = total > 0 && present >= total * 0.95;
  }
  writeJsonFile(indexFile, index);
  return index;
}

export async function syncCatalogData(
  root: string,
  fetchResource?: FetchFn,
  onProgress?: (p: SyncProgress) => void,
  options: { forceRefresh?: boolean } = {},
): Promise<{ indexJson: AnyMap; stats: AnyMap; version: string }> {
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library', 'stories'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state', 'third-bundles'), { recursive: true });
  const remote: RemoteSource = createRemoteSource(fetchResource);

  onProgress?.({ phase: 'metadata', message: '正在从官方 CDN 拉取 verc.ios、config.zz、default.res.json…' });
  const { ver, config, defaultRes, version } = await remote.loadGameData(Boolean(options.forceRefresh));

  const thirdUrlEntries = [...extractThirdUrlsByBase(config).entries()];
  const thirdCacheDir = path.join(root, 'state', 'third-bundles');
  let thirdDone = 0;
  const thirdBundles: AnyMap = {};
  await mapLimit(thirdUrlEntries, 6, async ([bBase, url]) => {
    const cacheFile = path.join(thirdCacheDir, `${safeLocalName(bBase)}.json`);
    if (!options.forceRefresh && fs.existsSync(cacheFile)) {
      const cached = readJsonFile<AnyMap | null>(cacheFile, null);
      if (cached) { thirdBundles[bBase] = cached; thirdDone++; return; }
    }
    try {
      const data = await remote.fetchJson<AnyMap>(url, { timeoutMs: 90_000 });
      thirdBundles[bBase] = data;
      writeJsonFile(cacheFile, data);
    } catch (error) {
      onProgress?.({ phase: 'third-bundles', message: `场景清单 ${bBase} 拉取失败：${error instanceof Error ? error.message : error}` });
    }
    thirdDone++;
    onProgress?.({ phase: 'third-bundles', checked: thirdDone, targets: thirdUrlEntries.length, message: `已拉取 R18 场景包清单 ${thirdDone}/${thirdUrlEntries.length}` });
  });

  // Pass 1: discover referenced models, then peek animation headers via HTTP Range.
  const pass1 = compileCatalog({ ver, config, defaultRes, version, thirdBundles, animations: {} });
  const modelEntries = Object.entries(pass1.assetMap.models);
  const peekCacheFile = path.join(root, 'state', 'model-peeks.json');
  const peekCache = readJsonFile<Record<string, { armature: string; animations: string[] }>>(peekCacheFile, {});
  const animations: Record<string, { armature: string; animations: string[] }> = {};
  let missing = 0;
  for (const [modelRef, m] of modelEntries) {
    const cached = peekCache[m.ske];
    if (cached && Array.isArray(cached.animations) && cached.animations.length) animations[modelRef] = cached;
    else missing++;
  }
  onProgress?.({ phase: 'animations', message: `正在解析模型动画列表（需新增 ${missing} 项）…`, checked: 0, targets: missing });
  let peekDone = 0;
  await mapLimit(modelEntries, 10, async ([modelRef, m]) => {
    if (!animations[modelRef]) {
      try {
        const peeked = await remote.peekModelAnimations(m.ske, m.skeJson);
        animations[modelRef] = peeked;
        peekCache[m.ske] = peeked;
      } catch { animations[modelRef] = { armature: 'armatureName', animations: [] }; }
      peekDone++;
      if (peekDone % 10 === 0 || peekDone === missing) {
        onProgress?.({ phase: 'animations', checked: peekDone, targets: missing, message: `模型动作列表解析 ${peekDone}/${missing}` });
      }
    }
  });
  writeJsonFile(peekCacheFile, peekCache);

  onProgress?.({ phase: 'compile', message: '正在编译角色目录、剧本与资源映射表…' });
  const compiled = compileCatalog({ ver, config, defaultRes, version, thirdBundles, animations });

  writeJsonFile(path.join(root, 'metadata', 'asset-map.json'), compiled.assetMap);
  writeJsonFile(path.join(root, 'metadata', 'catalog.json'), {
    game: GAME_ID, version, generatedAt: new Date().toISOString(),
    characters: compiled.indexJson.characters.map((c: AnyMap) => ({ id: c.id, name: c.name, rarityId: c.rarityId, rarityLabel: c.rarityLabel })),
    stats: compiled.indexJson.stats,
  });
  const storiesDir = path.join(root, 'library', 'stories');
  const validFiles = new Set(Object.keys(compiled.stories).map(slug => `${slug}.json`));
  if (fs.existsSync(storiesDir)) {
    for (const name of fs.readdirSync(storiesDir)) {
      if (name.endsWith('.json') && !validFiles.has(name)) fs.unlinkSync(path.join(storiesDir, name));
    }
  }
  for (const [slug, story] of Object.entries(compiled.stories)) {
    writeJsonFile(path.join(storiesDir, `${slug}.json`), story);
  }
  writeJsonFile(path.join(root, 'library', 'index.json'), compiled.indexJson);
  refreshDownloadFlags(root);
  onProgress?.({ phase: 'done', message: '目录与剧本已更新。', checked: 1, targets: 1 });
  return { indexJson: readJsonFile<AnyMap>(path.join(root, 'library', 'index.json'), compiled.indexJson), stats: compiled.indexJson.stats, version };
}

// ---------------- Batch download (collect) ----------------

export interface CollectOptions {
  roles: string[];
  scope: string;
  fetchResource?: FetchFn;
}

export async function collect(root: string, opts: CollectOptions): Promise<AnyMap> {
  const scope = opts.scope || 'all';
  const index = readJsonFile<AnyMap>(path.join(root, 'library', 'index.json'), {});
  const allCharacters: AnyMap[] = index.characters || [];
  const knownIds = new Set(allCharacters.map(c => String(c.id)));
  const requestedIds = opts.roles?.length ? opts.roles : ['all'];
  let targetChars: AnyMap[];
  if (requestedIds.includes('all')) targetChars = allCharacters;
  else {
    targetChars = allCharacters.filter(c => requestedIds.includes(String(c.id)));
    const unknown = requestedIds.filter(id => !knownIds.has(id));
    if (!targetChars.length && unknown.length) throw new Error(`未找到角色：${unknown.join(', ')}`);
  }

  type Task = { kind: 'image' | 'audio' | 'model' | 'video'; key: string };
  const tasks = new Map<string, Task>();
  const addTask = (kind: Task['kind'], key: unknown) => {
    const k = String(key || '').trim();
    if (!k) return;
    tasks.set(`${kind}:${k}`, { kind, key: k });
  };
  const addStoryMedia = (storyRel: string) => {
    const story = readJsonFile<AnyMap | null>(path.join(root, 'library', storyRel), null);
    if (!story) return;
    const scanRow = (row: AnyMap) => {
      if (!row || typeof row !== 'object') return;
      for (const f of ['bg', 'figure', 'cg', 'icon']) {
        const v = row[f];
        if (typeof v === 'string' && v) addTask('image', v);
      }
      if (typeof row.model === 'string' && row.model) addTask('model', row.model);
      if (typeof row.voice === 'string' && row.voice) addTask('audio', row.voice);
      if (typeof row.video === 'string' && row.video) addTask('video', row.video);
    };
    if (story.bgm) addTask('audio', String(story.bgm));
    if (story.bg) addTask('image', String(story.bg));
    if (story.model) addTask('model', String(story.model));
    for (const r of (story.dialogList || [])) scanRow(r);
  };
  const allStoriesMeta: AnyMap[] = index.stories || [];
  const metaById = new Map<string, AnyMap>(allStoriesMeta.map(s => [String(s.id), s]));

  for (const ch of targetChars) {
    if (scope === 'all' || scope === 'portraits') {
      for (const slot of (ch.portraits || [])) {
        if (slot.file) addTask('image', slot.file);
        if (slot.model) {
          const sk = (index.skeletons || []).find((s: AnyMap) => s.id === slot.model);
          if (sk?.modelRef) addTask('model', sk.modelRef);
          if (sk?.bg) addTask('image', sk.bg);
        }
      }
    }
    if (scope === 'all' || scope === 'motions') {
      for (const m of (ch.motions || [])) {
        if (m.modelRef) addTask('model', m.modelRef);
        if (m.video) addTask('video', m.video);
        if (m.bg) addTask('image', m.bg);
        for (const l of (m.lines || [])) if (l.voice) addTask('audio', l.voice);
      }
    }
    if (scope === 'all' || scope === 'cg') {
      for (const item of (ch.cg || [])) if (item.file) addTask('image', item.file);
    }
    if (scope === 'all' || scope === 'voices') {
      for (const v of (ch.voices || [])) addTask('audio', v.audioKey || v.file);
    }
    if (scope === 'all' || scope === 'stories') {
      const ids: string[] = Array.isArray(ch.storyIds) ? ch.storyIds : [];
      for (const sid of ids) {
        const meta = metaById.get(String(sid));
        if (meta?.file) addStoryMedia(meta.file);
      }
    }
  }

  const list = [...tasks.values()];
  const statusFile = statusPath(root);
  const state: AnyMap = {
    state: 'running', phase: scope, scope, roles: targetChars.map(c => String(c.id)),
    targets: list.length, checked: 0, saved: 0, skipped: 0, failed: 0,
    errors: [] as string[], started: new Date().toISOString(), pid: process.pid,
  };
  writeJsonFile(statusFile, state);
  let lastWrite = Date.now();
  const persist = (force = false) => {
    if (!force && Date.now() - lastWrite < 250) return;
    lastWrite = Date.now();
    writeJsonFile(statusFile, state);
  };

  await mapLimit(list, 4, async task => {
    try {
      await resolveMedia(root, task.kind, task.key, opts.fetchResource);
      state.saved += 1;
    } catch (error) {
      state.failed += 1;
      const msg = `${task.kind}:${task.key} -> ${error instanceof Error ? error.message : String(error)}`;
      if (state.errors.length < 60) state.errors.push(msg);
    } finally {
      state.checked += 1;
      persist();
    }
  });

  Object.assign(state, {
    state: state.failed === state.targets && state.targets > 0 ? 'failed' : (state.failed > 0 ? 'partial' : 'ready'),
    phase: 'done', error: state.errors[0] || '', finished: new Date().toISOString(),
  });
  writeJsonFile(statusFile, state);
  try { refreshDownloadFlags(root); } catch { /* ignore */ }
  return state;
}

export { RESOURCE_BASE };
