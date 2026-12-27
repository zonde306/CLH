import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_MAINTENANCE_URL, DEFAULT_RESOURCE_VERSION, cdnBase } from './config.ts';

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
  const timeoutMs = opts.timeoutMs ?? 120000;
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
        resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    req.on('error', err => reject(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function writeFileAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function sha1Hex(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex');
}

export function isUnityBundle(buf: Buffer): boolean {
  return buf.length > 2048 && buf.indexOf('UnityFS') >= 0 && buf.indexOf('UnityFS') < 128;
}

export interface SourceInfo {
  cdnBase: string;
  resourceVersion: number;
  maintenanceChecked: string;
}

const sourceLocks = new Map<string, Promise<string>>();

export async function getSourceInfo(root: string): Promise<SourceInfo> {
  const metaFile = path.join(root, 'metadata', 'oreseka-source.json');
  const cached = readJson<SourceInfo | null>(metaFile, null);
  const fresh = cached && Date.now() - Date.parse(cached.maintenanceChecked) < 6 * 3600 * 1000;
  if (fresh) return cached as SourceInfo;
  let info: SourceInfo = cached || {
    cdnBase: cdnBase(),
    resourceVersion: DEFAULT_RESOURCE_VERSION,
    maintenanceChecked: new Date(0).toISOString(),
  };
  try {
    const r = await requestBuffer(process.env.ORESEKA_MAINTENANCE_URL || DEFAULT_MAINTENANCE_URL, { timeoutMs: 20000 });
    if (r.status === 200) {
      const json = JSON.parse(r.body.toString('utf8')) as Record<string, unknown>;
      // Find a numeric 5+ digit field that looks like the resource version.
      const nums: number[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === 'number' && Number.isInteger(v) && v >= 10000 && v < 100000000) nums.push(v);
        else if (v && typeof v === 'object') for (const val of Object.values(v as Record<string, unknown>)) walk(val);
      };
      walk(json);
      const rv = nums.find(n => n >= 10000 && n <= 20000);
      if (rv) info = { ...info, resourceVersion: rv };
    }
    info.cdnBase = cdnBase();
    info.maintenanceChecked = new Date().toISOString();
    writeJsonAtomic(metaFile, info);
  } catch { /* keep default CDN */ }
  return info;
}

export async function fetchBundleBuffer(name: string, root: string): Promise<Buffer> {
  const info = await getSourceInfo(root);
  const url = `${info.cdnBase}/${encodeURIComponent(name)}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await requestBuffer(url, { timeoutMs: 180000 });
      if (r.status === 200 && isUnityBundle(r.body)) return r.body;
      if (attempt === 4) throw new Error(`CDN 下载失败 ${name}: HTTP ${r.status} (${r.body.length} bytes)`);
    } catch (error) {
      if (attempt === 4) throw error;
    }
    await new Promise(res => setTimeout(res, 800 * attempt));
  }
  throw new Error(`CDN 下载失败: ${name}`);
}

export function ensureBundle(root: string, bundleName: string): Promise<string> {
  const safe = bundleName.replace(/[^a-zA-Z0-9_.()-]/g, '_');
  const file = path.join(root, 'cache', 'bundles', safe);
  const inflight = sourceLocks.get(file);
  if (inflight) return inflight;
  const p = (async () => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 2048) {
        const fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(64);
        fs.readSync(fd, head, 0, 64, 0);
        fs.closeSync(fd);
        if (head.indexOf('UnityFS') >= 0) return file;
      }
      const buf = await fetchBundleBuffer(bundleName, root);
      writeFileAtomic(file, buf);
      return file;
    } finally {
      sourceLocks.delete(file);
    }
  })();
  sourceLocks.set(file, p);
  return p;
}

export function bundleNamesFromCatalog(buf: Buffer): string[] {
  const text = buf.toString('latin1');
  const re = /[a-zA-Z0-9_.()'\-]{6,220}\.bundle/g;
  const set = new Set<string>();
  let m: RegExpExecArray | null;
  for (;;) {
    m = re.exec(text);
    if (!m) break;
    set.add(m[0]);
  }
  return [...set].sort();
}

export async function ensureCatalogBundleNames(root: string, force = false): Promise<string[]> {
  const namesFile = path.join(root, 'metadata', 'oreseka-bundle-names.json');
  if (!force && fs.existsSync(namesFile)) {
    const list = readJson<string[]>(namesFile, []);
    if (list.length > 1000) return list;
  }
  const info = await getSourceInfo(root);
  const names = [
    `catalog_${info.resourceVersion}.bin`,
    `catalog_${DEFAULT_RESOURCE_VERSION}.bin`,
  ];
  for (const n of names) {
    try {
      const r = await requestBuffer(`${info.cdnBase}/${n}`, { timeoutMs: 90000 });
      if (r.status === 200 && r.body.length > 100000) {
        const list = bundleNamesFromCatalog(r.body);
        if (list.length > 1000) {
          writeJsonAtomic(namesFile, list);
          return list;
        }
      }
    } catch { /* try next */ }
  }
  const fallback = readJson<string[]>(namesFile, []);
  if (fallback.length) return fallback;
  throw new Error('无法获取 Addressables catalog 中的 bundle 列表');
}
