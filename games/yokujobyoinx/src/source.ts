import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Direct connection keep-alive agents: deliberately bypass HTTPS_PROXY/HTTP_PROXY.
// CLH's proxy tunnel is refused (HTTP 502) for mongo.games, while direct CN access is ~13 MB/s.
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 32 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 32 });

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export function requestBuffer(urlStr: string, opts: { timeoutMs?: number; maxBytes?: number; redirects?: number } = {}): Promise<HttpResult> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
  const redirects = opts.redirects ?? 4;
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'GET',
      headers: { 'user-agent': UA, accept: '*/*', 'accept-encoding': 'identity' },
      agent: u.protocol === 'https:' ? httpsAgent : httpAgent,
    }, res => {
      const code = res.statusCode || 0;
      if (code >= 301 && code < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) { reject(new Error(`重定向次数过多: ${urlStr}`)); return; }
        const next = new URL(res.headers.location, u).href;
        requestBuffer(next, { ...opts, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      const chunks: Buffer[] = [];
      let len = 0, done = false;
      res.on('data', (c: Buffer) => {
        if (done) return;
        len += c.length;
        if (len > maxBytes) { done = true; req.destroy(new Error('响应超过大小上限')); return; }
        chunks.push(c);
      });
      res.on('error', err => { if (!done) { done = true; reject(err); } });
      res.on('end', () => { if (!done) { done = true; resolve({ status: code, headers: res.headers, body: Buffer.concat(chunks) }); } });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${urlStr}`)));
    req.on('error', err => reject(err));
    req.end();
  });
}

export async function requestJson<T = any>(urlStr: string, opts: { retries?: number; timeoutMs?: number } = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  let lastErr: unknown = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await requestBuffer(urlStr, { timeoutMs: opts.timeoutMs ?? 60000 });
      if (r.status === 200) return JSON.parse(r.body.toString('utf8')) as T;
      lastErr = new Error(`HTTP ${r.status}: ${urlStr}`);
      if (r.status === 404 || r.status === 403) throw lastErr;
    } catch (err) {
      lastErr = err;
      const msg = String((err as Error)?.message || err);
      if (msg.includes('HTTP 404') || msg.includes('HTTP 403')) throw err;
    }
    if (i < retries) await new Promise(r => setTimeout(r, 500 * 2 ** i));
  }
  throw lastErr;
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function writeFileAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

export function isFileComplete(file: string, expectedBytes?: number): boolean {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return false;
    if (expectedBytes && Number(expectedBytes) > 0) return st.size === Number(expectedBytes);
    return true;
  } catch { return false; }
}

export interface DownloadTarget {
  url: string;
  dest: string;
  bytes?: number;
  sha256?: string;
}

export async function downloadFile(target: DownloadTarget, retries = 3): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const { url, dest, bytes } = target;
  if (isFileComplete(dest, bytes)) return { ok: true, skipped: true };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  for (let attempt = 0; attempt <= retries; attempt++) {
    const part = `${dest}.part.${process.pid}.${attempt}`;
    try {
      const r = await requestBuffer(url, { timeoutMs: 180000 });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      if (bytes && Number(bytes) > 0 && r.body.length !== Number(bytes)) {
        throw new Error(`大小不符：期望 ${bytes}，实际 ${r.body.length}`);
      }
      if (target.sha256 && r.body.length < 2 * 1024 * 1024 && sha256Hex(r.body) !== target.sha256) {
        throw new Error('SHA-256 校验失败');
      }
      fs.writeFileSync(part, r.body);
      fs.renameSync(part, dest);
      return { ok: true };
    } catch (err) {
      try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch { /* ignore */ }
      if (attempt === retries) return { ok: false, error: String((err as Error)?.message || err) };
      await new Promise(r => setTimeout(r, 600 * 2 ** attempt));
    }
  }
  return { ok: false, error: '下载失败' };
}
