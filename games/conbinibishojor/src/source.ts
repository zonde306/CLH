import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { cdnBase } from './config.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export function requestBuffer(urlStr: string, opts: { method?: string; headers?: Record<string, string | number>; timeoutMs?: number; maxBytes?: number } = {}): Promise<HttpResult> {
  const timeoutMs = opts.timeoutMs ?? 120000;
  const maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: opts.method || 'GET',
      headers: { 'user-agent': UA, ...(opts.headers || {}) },
      agent: false,
      timeout: timeoutMs,
    }, res => {
      const chunks: Buffer[] = [];
      let len = 0;
      let done = false;
      res.on('data', (c: Buffer) => {
        if (done) return;
        len += c.length;
        if (len > maxBytes) { done = true; req.destroy(new Error('响应超过大小上限')); return; }
        chunks.push(c);
      });
      res.on('error', err => { if (!done) { done = true; reject(err); } });
      res.on('end', () => { if (!done) { done = true; resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }); } });
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时 (${timeoutMs}ms)`)));
    req.on('error', err => reject(err));
    req.end();
  });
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

export function isUnityBundle(buf: Buffer): boolean {
  const pos = buf.indexOf('UnityFS');
  return buf.length > 2048 && pos >= 0 && pos < 128;
}

export function bundleCacheFileName(bundleRel: string): string {
  const rel = bundleRel.replace(/^https?:\/\/[^/]+\/WebGL\//i, '').replace(/^\/+/, '');
  return rel.replace(/\//g, '__').replace(/[^a-zA-Z0-9_.()-]/g, '_');
}

export function bundleUrlFor(bundleRel: string): string {
  if (/^https?:\/\//i.test(bundleRel)) return bundleRel;
  return `${cdnBase()}/${bundleRel}`;
}

export function bundleCachePath(root: string, bundleRel: string): string {
  return path.join(root, 'cache', 'bundles', bundleCacheFileName(bundleRel));
}

function hasCachedBundle(file: string): boolean {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < 2048) return false;
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(64);
    fs.readSync(fd, head, 0, 64, 0);
    fs.closeSync(fd);
    return head.indexOf('UnityFS') >= 0;
  } catch { return false; }
}

// Stream to .part with HTTP Range resume so throttled 30-60MB CDN bundles can recover from drops.
function downloadToPart(url: string, partFile: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const partSize = fs.existsSync(partFile) ? fs.statSync(partFile).size : 0;
    const headers: Record<string, string | number> = { 'user-agent': UA };
    if (partSize > 0) headers.Range = `bytes=${partSize}-`;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method: 'GET', headers, agent: false, timeout: timeoutMs }, res => {
      const status = res.statusCode || 0;
      const append = partSize > 0 && status === 206;
      if ((partSize > 0 && status !== 206) || (status !== 200 && status !== 206)) {
        res.resume();
        if (status === 416) {
          // Local .part already complete or corrupt — remove and retry from 0 next round.
          try { fs.unlinkSync(partFile); } catch { /* ignore */ }
          reject(new Error(`HTTP ${status} (range reset)`));
          return;
        }
        reject(new Error(`CDN 返回 HTTP ${status} for ${u.pathname}`));
        return;
      }
      fs.mkdirSync(path.dirname(partFile), { recursive: true });
      const out = fs.createWriteStream(partFile, { flags: append ? 'a' : 'w' });
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        out.end(() => {
          if (err) reject(err); else resolve();
        });
      };
      res.on('data', chunk => {
        if (!out.write(chunk)) {
          res.pause();
          out.once('drain', () => res.resume());
        }
      });
      res.on('error', err => { try { out.destroy(); } catch { /* ignore */ } finish(err); });
      res.on('end', () => finish());
      out.on('error', err => { try { res.destroy(); } catch { /* ignore */ } finish(err); });
    });
    req.on('timeout', () => req.destroy(new Error(`下载超时 (${timeoutMs}ms)`)));
    req.on('error', err => reject(err));
    req.end();
  });
}

const sourceLocks = new Map<string, Promise<string>>();

export function ensureBundle(root: string, bundleRel: string): Promise<string> {
  const file = bundleCachePath(root, bundleRel);
  if (hasCachedBundle(file)) return Promise.resolve(file);
  const inflight = sourceLocks.get(file);
  if (inflight) return inflight;
  const p = (async () => {
    const part = `${file}.part`;
    try {
      for (let attempt = 1; attempt <= 8; attempt++) {
        try {
          await downloadToPart(bundleUrlFor(bundleRel), part, 600000);
          if (hasCachedBundle(part)) {
            fs.renameSync(part, file);
            return file;
          }
          // Corrupt or HTML error saved into .part — restart clean.
          try { fs.unlinkSync(part); } catch { /* ignore */ }
        } catch (error) {
          if (attempt === 8) throw error;
        }
        await new Promise(r => setTimeout(r, 800 * attempt));
      }
      throw new Error(`无法下载 bundle: ${bundleRel}`);
    } finally {
      sourceLocks.delete(file);
    }
  })();
  sourceLocks.set(file, p);
  return p;
}
