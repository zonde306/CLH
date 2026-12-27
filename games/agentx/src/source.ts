import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { bundleUrl, defaultProxy, masterDataUrl, versionUrl } from './config.ts';
import { runWorker } from './unity.ts';

const require = createRequire(__filename);
const proxyEnv = require('../../../app/proxy-env.ts') as typeof import('../../../app/proxy-env.ts');

const UA = 'UnityPlayer/2022.3.62f1 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)';

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface HttpOpts {
  method?: string;
  headers?: Record<string, string | number>;
  body?: string | Buffer;
  proxyUrl?: string | null;
  timeoutMs?: number;
  maxBytes?: number;
}

export function requestBuffer(urlStr: string, opts: HttpOpts = {}): Promise<HttpResult> {
  const timeoutMs = opts.timeoutMs ?? 60000;
  const maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const signal = AbortSignal.timeout(timeoutMs);
    const mod = u.protocol === 'https:' ? https : http;
    const headers: Record<string, string | number> = { 'user-agent': UA, ...(opts.headers || {}) };
    let bodyBuf: Buffer | null = null;
    if (opts.body != null) {
      bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) headers['Content-Length'] = bodyBuf.length;
    }
    const reqOpts: http.RequestOptions = { method: opts.method || (bodyBuf ? 'POST' : 'GET'), headers, signal, agent: false };
    let agent: http.Agent | https.Agent | null = null;
    if (opts.proxyUrl) {
      const proxy = proxyEnv.parseProxy(opts.proxyUrl);
      const target = { protocol: u.protocol, host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)), servername: u.hostname };
      (reqOpts as http.RequestOptions & { lookup?: unknown }).lookup = (_h: string, o: { all?: boolean }, cb: unknown) => {
        const cbFn = cb as (err: Error | null, addr?: unknown, fam?: number) => void;
        if (o?.all) cbFn(null, [{ address: '127.0.0.1', family: 4 }]);
        else cbFn(null, '127.0.0.1', 4);
      };
      const Ag = u.protocol === 'https:' ? https.Agent : http.Agent;
      agent = new Ag({ keepAlive: false });
      // SAFETY: proxy-env's custom socket factory is compatible with http(s).Agent createConnection.
      (agent as unknown as { createConnection: unknown }).createConnection = proxyEnv.createProxyConnection({ proxy, target, signal });
      reqOpts.agent = agent;
    }
    const req = mod.request(u, reqOpts, res => {
      const chunks: Buffer[] = [];
      let len = 0;
      let done = false;
      res.on('data', (c: Buffer) => {
        len += c.length;
        if (len > maxBytes && !done) {
          done = true;
          req.destroy(new Error('响应超过大小上限'));
          return;
        }
        chunks.push(c);
      });
      res.on('error', err => { if (!done) { done = true; reject(err); } });
      res.on('end', () => {
        if (done) return;
        done = true;
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch { /* keep raw */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, body: buf });
        agent?.destroy();
      });
    });
    req.on('error', err => { agent?.destroy(); reject(err); });
    req.on('close', () => { if (agent) agent.destroy(); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export async function cdnFetch(url: string, opts: { timeoutMs?: number; proxyUrl?: string | null; maxBytes?: number } = {}): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const proxy = opts.proxyUrl === undefined ? defaultProxy() : opts.proxyUrl;
  const maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await requestBuffer(url, { timeoutMs, maxBytes });
      if (r.status >= 200 && r.status < 300 && r.body.length > 0) return r.body;
      lastErr = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status === 404) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (/HTTP 404/.test(String((e as Error)?.message || ''))) throw e;
    }
  }
  if (proxy) {
    const r = await requestBuffer(url, { proxyUrl: proxy, timeoutMs: Math.max(timeoutMs, 180000), maxBytes });
    if (r.status >= 200 && r.status < 300 && r.body.length > 0) return r.body;
    throw new Error(`代理请求 CDN 返回 HTTP ${r.status}：${url}`);
  }
  throw lastErr || new Error(`CDN 请求失败：${url}`);
}

export function writeFileAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJson(file: string, data: unknown): void {
  writeFileAtomic(file, JSON.stringify(data));
}

export interface BundleMeta {
  logical: string;
  hash: string;
  sizeMb: number;
}

export interface BundleManifest {
  version: number;
  bundles: Record<string, BundleMeta>;
}

export function manifestPath(root: string): string {
  return path.join(root, 'metadata', 'ax-bundles.json');
}

export function readBundleManifest(root: string): BundleManifest {
  const m = readJson<BundleManifest | null>(manifestPath(root), null);
  if (m && m.bundles) return m;
  return { version: 0, bundles: {} };
}

let manifestLocks = new Map<string, Promise<BundleManifest>>();

export function ensureBundleManifest(root: string, force = false): Promise<BundleManifest> {
  const key = root + (force ? ':force' : '');
  const hit = manifestLocks.get(key);
  if (hit && !force) return hit;
  const p = (async () => {
    if (!force) {
      const existing = readBundleManifest(root);
      if (existing.version > 0 && Object.keys(existing.bundles).length > 100) return existing;
    }
    const raw = await cdnFetch(versionUrl(), { timeoutMs: 60000, maxBytes: 32 * 1024 * 1024 });
    const versionFile = path.join(root, 'cache', 'version.json');
    writeFileAtomic(versionFile, raw);
    const info = await runWorker<{
      version: number;
      sizes: Record<string, number>;
      hashes: Record<string, string>;
    }>({ cmd: 'versionInfo', path: versionFile });
    const bundles: Record<string, BundleMeta> = {};
    for (const [logical, hash] of Object.entries(info.hashes || {})) {
      bundles[logical.toLowerCase()] = { logical, hash, sizeMb: info.sizes[logical] || 0 };
    }
    const m: BundleManifest = { version: info.version || 0, bundles };
    writeJson(manifestPath(root), m);
    return m;
  })();
  manifestLocks.set(key, p);
  manifestLocks = new Map([...manifestLocks].slice(-4));
  if (!force) return p;
  p.then(() => manifestLocks.delete(key)).catch(() => manifestLocks.delete(key));
  return p;
}

const bundleLocks = new Map<string, Promise<string>>();

function isValidBundleFile(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(7);
    const n = fs.readSync(fd, head, 0, 7, 0);
    fs.closeSync(fd);
    return n === 7 && head.toString('ascii') === 'UnityFS';
  } catch { return false; }
}

export function ensureBundle(root: string, logicalName: string, opts: { force?: boolean } = {}): Promise<string> {
  const lower = logicalName.toLowerCase();
  const lockKey = `${root}|${lower}|${opts.force ? 'force' : 'normal'}`;
  const existing = bundleLocks.get(lockKey);
  if (existing && !opts.force) return existing;
  const p = (async () => {
    const manifest = await ensureBundleManifest(root, false);
    const meta = manifest.bundles[lower];
    const fname = `${logicalName.replace(/[^a-zA-Z0-9_-]/g, '_')}.bundle`;
    const dir = path.join(root, 'cache', 'ab');
    const out = path.join(dir, fname);
    const metaFile = `${out}.meta.json`;
    if (!opts.force && fs.existsSync(out) && isValidBundleFile(out)) {
      const cached = readJson<{ hash?: string } | null>(metaFile, null);
      if (!meta || (cached && cached.hash === meta.hash)) return out;
    }
    const urls = [bundleUrl(meta?.logical || logicalName, meta?.hash)];
    if (meta?.hash) urls.push(bundleUrl(meta.logical));
    let buf: Buffer | null = null;
    let lastErr: unknown = null;
    for (const u of urls) {
      try {
        buf = await cdnFetch(u, { timeoutMs: 180000, maxBytes: 512 * 1024 * 1024 });
        if (buf.subarray(0, 7).toString('ascii') === 'UnityFS') break;
        lastErr = new Error(`下载内容不是 UnityFS bundle：${u}`);
        buf = null;
      } catch (e) { lastErr = e; buf = null; }
    }
    if (!buf) throw lastErr instanceof Error ? lastErr : new Error(`bundle 下载失败: ${logicalName}`);
    writeFileAtomic(out, buf);
    writeJson(metaFile, { logical: logicalName, hash: meta?.hash || '', downloadedAt: new Date().toISOString() });
    return out;
  })();
  bundleLocks.set(lockKey, p);
  p.finally(() => { bundleLocks.delete(lockKey); }).catch(() => {});
  return p;
}

export async function downloadMasterData(root: string, force = false): Promise<string> {
  const out = path.join(root, 'cache', 'master-data.bytes');
  if (!force && fs.existsSync(out) && fs.statSync(out).size > 10000) return out;
  const buf = await cdnFetch(masterDataUrl(), { timeoutMs: 120000, maxBytes: 128 * 1024 * 1024 });
  const check = zlib.unzipSync(buf);
  if (check.length < 10000) throw new Error('master-data.bytes 解压后异常偏小');
  writeFileAtomic(out, buf);
  return out;
}

export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) break;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}
