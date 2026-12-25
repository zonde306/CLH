import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { CDN_WEBGL_ROOT, BUNDLE_SALT } from './constants.ts';

export const scriptPath = () => path.resolve(__dirname, '../python/export_assets.py');
export const gameRootDir = () => path.resolve(__dirname, '..');

let cachedPython: string | null = null;
export function pythonPath(): string {
  if (cachedPython) return cachedPython;
  const list: string[] = [];
  if (process.env.SIPRJ_PYTHON) list.push(process.env.SIPRJ_PYTHON);
  if (process.env.VAULT_PYTHON) list.push(process.env.VAULT_PYTHON);
  const rel = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  for (const envName of ['siprj', 'dotabyss', 'techcronoss', 'imys_r', 'kamipror']) {
    list.push(path.resolve(__dirname, `../../../.tools/python/${envName}`, rel));
  }
  for (const candidate of list) {
    if (fs.existsSync(candidate)) { cachedPython = candidate; return candidate; }
  }
  const probe = spawnSync('python', ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
  if (!probe.error && probe.status === 0) { cachedPython = 'python'; return cachedPython; }
  throw new Error('未找到带 UnityPy 的 Python 环境，请运行 npm run setup:python -- siprj 安装解包依赖。');
}

export function runPythonOnce(request: any, { timeoutMs = 900000 }: { timeoutMs?: number } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath()], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    let output = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; child.kill(); reject(new Error('资源解包超时。')); }
    }, timeoutMs);
    child.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-6000); });
    child.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    child.on('exit', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `Python 解包退出码 ${code}`));
      try { resolve(JSON.parse(output)); }
      catch (e: any) { reject(new Error(`Python 输出不是有效 JSON：${e.message}`)); }
    });
    child.stdin.end(JSON.stringify(request), 'utf8');
  });
}

interface PendingItem { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

class PythonWorker {
  child: ChildProcessWithoutNullStreams | null = null;
  pending = new Map<number, PendingItem>();
  nextId = 1;
  readyPromise: Promise<void> | null = null;

  start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(pythonPath(), ['-X', 'utf8', scriptPath(), 'serve'], {
          windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        });
      } catch (e) { this.readyPromise = null; reject(e as Error); return; }
      this.child = child;
      let stderr = '', settledReady = false;
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', line => {
        if (!line.trim()) return;
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        const item = this.pending.get(msg.id);
        if (!item) return;
        this.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.ok) item.resolve(msg.result);
        else item.reject(new Error(msg.error || 'Python 解包失败。'));
      });
      const failAll = (err: Error) => {
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(err); }
        this.pending.clear();
        if (this.child === child) { this.child = null; this.readyPromise = null; }
      };
      child.once('spawn', () => { settledReady = true; resolve(); });
      child.on('error', err => { if (!settledReady) { this.readyPromise = null; reject(err); } failAll(err); });
      child.on('exit', code => failAll(new Error(`Python 后台进程退出（code=${code}）${stderr ? `：${stderr.slice(-300)}` : ''}`)));
    });
    return this.readyPromise;
  }

  async request(payload: any, timeoutMs = 600000): Promise<any> {
    await this.start();
    const child = this.child;
    if (!child) throw new Error('Python 后台进程未启动。');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Python 资源解包超时。'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, 'utf8', error => {
        if (error && this.pending.has(id)) {
          const item = this.pending.get(id)!;
          this.pending.delete(id); clearTimeout(item.timer); item.reject(error);
        }
      });
    });
  }

  close() {
    try { this.child?.kill(); } catch { /* ignore */ }
    this.child = null; this.readyPromise = null;
  }
}

export const sha256Hex = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const shortHash = (s: string) => sha256Hex(s).slice(0, 20);

export function writeAtomic(file: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, data); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

export function readJsonFile<T = any>(file: string, fallback: T | null = null): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export const writeJsonFile = (file: string, data: any) => writeAtomic(file, JSON.stringify(data));

export function bundleUrl(bundleName: string): string {
  const hash = sha256Hex(`${bundleName}+${BUNDLE_SALT}`);
  return `${CDN_WEBGL_ROOT}${hash}`;
}

/** Check that a file contains an embedded uncompressed UnityFS with matching m_Size. */
export function isValidBundleFile(file: string): boolean {
  try {
    if (!fs.existsSync(file)) return false;
    const st = fs.statSync(file);
    if (st.size < 128) return false;
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(Math.min(st.size, 512 * 1024));
    fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    const magic = Buffer.from('UnityFS\x00', 'latin1');
    let pos = 0;
    while (true) {
      const i = head.indexOf(magic, pos);
      if (i < 0) break;
      if (i + 32 <= head.length) {
        const msz = Number(head.readBigUInt64BE(i + 24));
        if (msz >= 32 && BigInt(msz) === BigInt(st.size) - BigInt(i)) return true;
      }
      pos = i + 7;
    }
    // Header + u64 may lie past first 512KB for large prefixes.
    if (head.length < st.size) {
      const last4 = fs.readFileSync(file);
      const all = last4;
      let p = 0;
      while (true) {
        const i = all.indexOf(magic, p);
        if (i < 0) break;
        if (i + 32 <= all.length && Number(all.readBigUInt64BE(i + 24)) === all.length - i) return true;
        p = i + 7;
      }
    }
    return false;
  } catch { return false; }
}

const bundleMapCache = new Map<string, { mtime: number; map: Record<string, string[]> }>();
export function getBundleMap(root?: string): Record<string, string[]> {
  const local = root ? path.join(root, 'metadata/bundles.json') : '';
  if (local && fs.existsSync(local)) {
    const mt = fs.statSync(local).mtimeMs;
    const hit = bundleMapCache.get(local);
    if (hit && hit.mtime === mt) return hit.map;
    const map = JSON.parse(fs.readFileSync(local, 'utf8')) as Record<string, string[]>;
    bundleMapCache.set(local, { mtime: mt, map });
    return map;
  }
  const gz = path.join(gameRootDir(), 'data/bundles.json.gz');
  if (!fs.existsSync(gz)) return {};
  const mt = fs.statSync(gz).mtimeMs;
  const hit = bundleMapCache.get(gz);
  if (hit && hit.mtime === mt) return hit.map;
  const map = JSON.parse(gunzipSync(fs.readFileSync(gz)).toString('utf8')) as Record<string, string[]>;
  bundleMapCache.set(gz, { mtime: mt, map });
  return map;
}

export interface SiprjRuntimeConfig {
  appRv?: string;
  appV?: string;
  cdnWebglRoot?: string;
  catalogUrl?: string;
  updatedAt?: string;
}

export function readRuntimeConfig(root: string): SiprjRuntimeConfig {
  if (!root) return {};
  return readJsonFile<SiprjRuntimeConfig>(path.join(root, 'metadata/runtime-config.json'), {});
}

export function stemOfKey(key: string): string {
  const base = key.replace(/\\/g, '/').split('/').pop() || key;
  if (base.endsWith('.prefab')) return base.slice(0, -7);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

const libDir = (root: string, rel: string) => path.join(root, 'library', rel);

export function findLocalFile(root: string, kind: 'image' | 'audio', key: string): string | null {
  const stem = shortHash(key);
  const exts = kind === 'image' ? ['.png'] : ['.m4a', '.ogg', '.wav'];
  for (const ext of exts) {
    const rel = `media/${stem}${ext}`;
    const full = libDir(root, rel);
    try { if (fs.existsSync(full) && fs.statSync(full).size > 0) return rel; } catch { /* ignore */ }
  }
  return null;
}

export function findLocalModel(root: string, prefabKey: string): any | null {
  const hash = shortHash(prefabKey);
  const dirRel = `live2d/${hash}`;
  const completeFile = path.join(libDir(root, dirRel), '.complete.json');
  const info = readJsonFile(completeFile, null);
  if (!info || !info.ok || !info.modelFile) return null;
  const modelRel = `${dirRel}/${info.modelFile}`;
  if (!fs.existsSync(libDir(root, modelRel))) return null;
  return {
    file: modelRel,
    motions: info.motions || [],
    expressions: info.expressions || [],
  };
}

export interface ResolveRequest { kind: 'image' | 'audio' | 'l2d'; key: string }
export interface MotionInfo { label: string; group: string; index: number; file?: string }
export interface ExpressionInfo { name: string; label: string; index: number }
export interface ResolvedAsset {
  kind: string; key: string; file?: string; ok?: boolean; error?: string; bytes?: number;
  motions?: MotionInfo[]; expressions?: ExpressionInfo[];
}

export class SiprjSource {
  root: string;
  fetchResource: any;
  workers: PythonWorker[] = [];
  workerCursor = 0;
  inflight = new Map<string, Promise<any>>();
  bundleInflight = new Map<string, Promise<string>>();

  constructor(root: string, fetchResource: any, workerCount = 3) {
    this.root = root;
    this.fetchResource = fetchResource || globalThis.fetch;
    for (let i = 0; i < workerCount; i++) this.workers.push(new PythonWorker());
    fs.mkdirSync(path.join(root, 'cache/bundles'), { recursive: true });
    fs.mkdirSync(path.join(root, 'library/media'), { recursive: true });
    fs.mkdirSync(path.join(root, 'library/live2d'), { recursive: true });
  }

  async ensureBundle(bundleName: string): Promise<string> {
    const safe = path.basename(bundleName);
    if (!safe || safe !== bundleName) throw new Error('bundle 名称无效。');
    const file = path.join(this.root, 'cache/bundles', safe);
    if (isValidBundleFile(file)) return file;
    if (this.bundleInflight.has(safe)) return this.bundleInflight.get(safe)!;
    const task = (async () => {
      const cdnRoot = readRuntimeConfig(this.root).cdnWebglRoot || '';
      const url = cdnRoot ? `${cdnRoot}${sha256Hex(`${safe}+${BUNDLE_SALT}`)}` : bundleUrl(safe);
      let lastError: any = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const res = await this.fetchResource(url, { signal: AbortSignal.timeout(300000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          writeAtomic(file, buf);
          if (!isValidBundleFile(file)) throw new Error(`下载内容不是有效 UnityFS（${buf.length}B）`);
          return file;
        } catch (err: any) {
          lastError = err;
          await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
        }
      }
      throw new Error(`bundle 下载失败（${safe}）：${lastError?.message || lastError}`);
    })().finally(() => this.bundleInflight.delete(safe));
    this.bundleInflight.set(safe, task);
    return task;
  }

  async ensureBundles(names: string[], onOne?: () => void, concurrency = 6): Promise<void> {
    let cursor = 0;
    const list = [...new Set(names)];
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
      while (cursor < list.length) {
        const n = list[cursor++];
        await this.ensureBundle(n);
        onOne?.();
      }
    }));
  }

  localResult(kind: 'image' | 'audio' | 'l2d', key: string): any | null {
    if (kind === 'l2d') {
      const m = findLocalModel(this.root, key);
      return m ? { kind, key, ...m } : null;
    }
    const rel = findLocalFile(this.root, kind, key);
    return rel ? { kind, key, file: rel } : null;
  }

  /** Resolve a batch of assets concurrently; reuses cached files and dedupes in-flight keys. */
  async resolveMany(requests: ResolveRequest[], { onProgress }: { onProgress?: (done: number, total: number) => void } = {}): Promise<Record<string, ResolvedAsset>> {
    const out: Record<string, ResolvedAsset> = {};
    const pending: ResolveRequest[] = [];
    for (const req of requests) {
      const cached = this.localResult(req.kind, req.key);
      if (cached) { out[req.key] = cached; continue; }
      pending.push(req);
    }
    if (!pending.length) {
      onProgress?.(requests.length, requests.length);
      return out;
    }

    const allBundles = new Set<string>();
    const jobs: Array<ResolveRequest & { bundleNames: string[] }> = [];
    for (const req of pending) {
      const bn = getBundleMap(this.root)[req.key] || [];
      if (!bn.length) {
        out[req.key] = { kind: req.kind, key: req.key, error: `未找到资源映射：${req.key}` };
        continue;
      }
      jobs.push({ ...req, bundleNames: bn });
      for (const b of bn) allBundles.add(b);
    }
    if (!jobs.length) {
      onProgress?.(requests.length, requests.length);
      return out;
    }

    const total = jobs.length;
    let done = requests.length - pending.length;
    onProgress?.(done, total);
    await this.ensureBundles([...allBundles], () => {});

    // Chunk jobs by shared bundle set to maximize Python bundle cache hits.
    const chunks: Array<Array<ResolveRequest & { bundleNames: string[] }>> = [];
    for (let i = 0; i < jobs.length; i += 24) chunks.push(jobs.slice(i, i + 24));

    const runChunk = async (chunk: typeof jobs) => {
      const pyItems = chunk.map(j => {
        const bFiles = j.bundleNames.map(b => path.join(this.root, 'cache/bundles', path.basename(b)));
        if (j.kind === 'l2d') {
          const stem = stemOfKey(j.key);
          const dirRel = `live2d/${shortHash(j.key)}/`;
          return {
            key: j.key, kind: j.kind, stem,
            bundleFiles: bFiles,
            outDir: path.join(this.root, 'library', dirRel),
            relBase: dirRel,
          };
        }
        const stem = shortHash(j.key);
        if (j.kind === 'image') {
          return {
            key: j.key, kind: j.kind, stem: stemOfKey(j.key),
            bundleFiles: bFiles,
            outPath: libDir(this.root, `media/${stem}.png`),
            outBase: libDir(this.root, `media/${stem}`),
            relBase: 'media/',
          };
        }
        return {
          key: j.key, kind: j.kind, stem: stemOfKey(j.key),
          bundleFiles: bFiles,
          outBase: libDir(this.root, `media/${stem}`),
          relBase: 'media/',
        };
      });
      let results: any[];
      const worker = this.workers[this.workerCursor++ % this.workers.length];
      try {
        const res = await worker.request({ op: 'export_batch', items: pyItems }, 900000);
        results = res.results || [];
      } catch {
        // Fallback to one-shot python if persistent worker died.
        const res = await runPythonOnce({ op: 'export_batch', items: pyItems }, { timeoutMs: 900000 });
        results = res.results || [];
      }
      for (const r of results) {
        if (r && r.ok) {
          out[r.key] = { kind: chunk.find(c => c.key === r.key)?.kind || 'image', ...r };
        } else if (r) {
          out[r.key] = { kind: chunk.find(c => c.key === r.key)?.kind || 'image', key: r.key, error: r.error || '导出失败' };
        }
        done++;
      }
      onProgress?.(Math.min(done, total), total);
    };

    // Run at most workers.length chunks in parallel (inflight dedupe per key not needed within one batch;
    // dedupe `pending` by key first).
    let cCursor = 0;
    await Promise.all(Array.from({ length: Math.min(this.workers.length, chunks.length) }, async () => {
      while (cCursor < chunks.length) {
        const c = chunks[cCursor++];
        await runChunk(c);
      }
    }));
    return out;
  }

  async resolve(kind: 'image' | 'audio' | 'l2d', key: string): Promise<ResolvedAsset> {
    const ck = `${kind}|${key}`;
    if (this.inflight.has(ck)) return this.inflight.get(ck)!;
    const p = this.resolveMany([{ kind, key }]).then(res => {
      const r = res[key];
      if (!r || r.error) throw new Error(r?.error || `资源解析失败：${key}`);
      return r;
    }).finally(() => this.inflight.delete(ck));
    this.inflight.set(ck, p);
    return p;
  }

  close() {
    for (const w of this.workers) w.close();
  }
}

const sources = new Map<string, SiprjSource>();
export function getSource(root: string, fetchResource: any): SiprjSource {
  let s = sources.get(root);
  if (!s) { s = new SiprjSource(root, fetchResource, 3); sources.set(root, s); }
  return s;
}
