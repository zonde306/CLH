import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { bundleUrl, cdnBase, defaultProxy, masterDataUrl } from './config.ts';
import { runWorker } from './unity.ts';

const require = createRequire(__filename);
const proxyEnv = require('../../../app/proxy-env.ts') as typeof import('../../../app/proxy-env.ts');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
      // SAFETY: proxy-env's custom socket callback is compatible with https.Agent.createConnection at runtime.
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

let cdnDirectFailures = 0;

/** Download public CloudFront URL: fast direct probe, fallback to proxy on slow/blocked direct route. */
export async function cdnFetch(urlOrRel: string, opts: { timeoutMs?: number; proxyUrl?: string | null } = {}): Promise<Buffer> {
  const url = /^https?:\/\//i.test(urlOrRel) ? urlOrRel : cdnBase() + urlOrRel.replace(/^\/+/, '');
  const timeoutMs = opts.timeoutMs ?? 90000;
  const proxy = opts.proxyUrl === undefined ? defaultProxy() : opts.proxyUrl;
  let firstErr: unknown = null;
  if (!proxy || cdnDirectFailures < 2) {
    try {
      const r = await requestBuffer(url, { timeoutMs: Math.min(timeoutMs, 12000), maxBytes: 256 * 1024 * 1024 });
      if (r.status >= 200 && r.status < 300) { cdnDirectFailures = 0; return r.body; }
      firstErr = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status === 404 || r.status === 403) { cdnDirectFailures++; throw firstErr; }
    } catch (e) {
      firstErr = e;
      if (/HTTP (403|404)/.test(String((e as Error)?.message || ''))) {
        if (proxy && cdnDirectFailures >= 2) { /* fall through to proxy for confirmation */ }
        else throw e;
      }
      cdnDirectFailures++;
    }
  }
  if (proxy) {
    const r = await requestBuffer(url, { proxyUrl: proxy, timeoutMs: Math.max(timeoutMs, 90000), maxBytes: 256 * 1024 * 1024 });
    if (r.status >= 200 && r.status < 300) return r.body;
    throw new Error(`代理请求 CDN 返回 HTTP ${r.status}：${url}`);
  }
  throw firstErr || new Error(`CDN 请求失败：${url}`);
}

export function writeFileAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJson(file: string, data: unknown): void {
  writeFileAtomic(file, JSON.stringify(data, null, 2));
}

export interface BundleCache {
  root: string;
}

const bundleLocks = new Map<string, Promise<string>>();

/** Ensure bundle is cached on disk under <root>/cache/ab/<hash>.ab and return local path. */
export function ensureBundle(root: string, logicalName: string, opts: { force?: boolean } = {}): Promise<string> {
  const lockKey = `${root}|${logicalName}`;
  const existing = bundleLocks.get(lockKey);
  if (existing && !opts.force) return existing;
  const p = (async () => {
    const dir = path.join(root, 'cache', 'ab');
    const fname = `${logicalName.replace(/[^a-zA-Z0-9_-]/g, '_')}.ab`;
    const out = path.join(dir, fname);
    const expectedMb = getKnownBundleSize(root, logicalName);
    if (!opts.force && fs.existsSync(out)) {
      const st = fs.statSync(out);
      if (st.size > 1024 && (!expectedMb || st.size >= expectedMb * 1024 * 1024 * 0.75)) {
        const head = fs.readFileSync(out).subarray(0, 4096);
        if (head.includes(Buffer.from('UnityFS')) || logicalName === 'version.json') return out;
      }
    }
    const url = bundleUrl(logicalName);
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const buf = await cdnFetch(url, { timeoutMs: 120000 });
        if (buf.subarray(0, 4096).includes(Buffer.from('UnityFS')) || logicalName === 'version.json') {
          writeFileAtomic(out, buf);
          return out;
        }
        // small non-bundle error payload? validate
        if (buf.length < 2048) throw new Error(`返回内容非有效 AssetBundle (${buf.length}B)`);
        writeFileAtomic(out, buf);
        return out;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error(`下载 bundle 失败：${logicalName}`);
  })().finally(() => { bundleLocks.delete(lockKey); });
  bundleLocks.set(lockKey, p);
  return p;
}

function getKnownBundleSize(root: string, logicalName: string): number {
  const meta = readJson<{ sizes?: Record<string, number> }>(path.join(root, 'metadata', 'zn-version-sizes.json'), {});
  return meta.sizes?.[logicalName] || 0;
}

export function saveBundleSizes(root: string, sizes: Record<string, number>): void {
  writeJson(path.join(root, 'metadata', 'zn-version-sizes.json'), { sizes });
}

export async function downloadMasterData(root: string, force = false): Promise<string> {
  const out = path.join(root, 'cache', 'master-data.bytes');
  if (!force && fs.existsSync(out) && fs.statSync(out).size > 100000) return out;
  const buf = await cdnFetch(masterDataUrl(), { timeoutMs: 60000 });
  if (buf.length < 100000) throw new Error('master-data.bytes 下载异常');
  writeFileAtomic(out, buf);
  return out;
}

export { runWorker };
