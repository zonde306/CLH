import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CDN_BASE } from './config.ts';

const HEADER = Buffer.from('4e04f1e269ec3aa82564f6441d', 'utf8');
const KEY_PREFIX = Buffer.from('*web-desktop_dmm*', 'utf8');
const SALT = '428a2929a5e5f34dfe5d3aefea81caa6';
const NO_HASH_EXTS = new Set(['js', 'jsc', 'mp3', 'ogg', 'wav', 'm4a', 'mp4', 'avi', 'mov', 'mpg', 'mpeg', 'rm', 'rmvb', 'font', 'eot', 'ttf', 'woff', 'ttc', 'svg']);
const UUID_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** XOR decrypt Cocos asset payload when the 26-byte ASCII magic header is present. */
export function decrypt(data: Buffer): Buffer {
  if (data.length < 32 || !data.subarray(0, 26).equals(HEADER)) return data;
  const key = Buffer.concat([KEY_PREFIX, data.subarray(26, 30)]);
  const out = Buffer.from(data.subarray(32));
  for (let i = 0; i < out.length; i += 3) {
    out[i] ^= key[Math.floor(i / 3) % key.length];
  }
  return out;
}

export function decodeUuid(compressedUuid: string): string {
  const u = String(compressedUuid || '').split('@')[0];
  if (u.includes('-')) return u;
  if (u.length !== 22) return u;
  let hex = u[0] + u[1];
  for (let i = 2; i < 22; i += 2) {
    const r = UUID_ALPHA.indexOf(u[i]);
    const s = UUID_ALPHA.indexOf(u[i + 1]);
    if (r < 0 || s < 0) return u;
    hex += (r >> 2).toString(16) + (((r & 3) << 2) | (s >> 4)).toString(16) + (s & 15).toString(16);
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function nativeUrl(bundleHash: string, compressedOrDashedUuid: string, ext: string, nativeVer?: string | null): string {
  const uuid = decodeUuid(compressedOrDashedUuid);
  const e = ext.startsWith('.') ? ext : `.${ext}`;
  const fileName = `${uuid}${nativeVer ? `.${nativeVer}` : ''}${e}`;
  let dir = uuid.slice(0, 2);
  let name = fileName;
  const extName = e.toLowerCase();
  if (!NO_HASH_EXTS.has(extName.slice(1))) {
    let h = crypto.createHash('md5').update(fileName + SALT).digest('hex');
    for (const p of [23, 18, 13, 8]) h = `${h.slice(0, p)}-${h.slice(p)}`;
    name = `${h}${extName}`;
    dir = name.slice(0, 2);
  }
  return `${CDN_BASE}remote/${bundleHash}/native/${dir}/${name}`;
}

export function packUrl(bundleHash: string, packKey: string, ver: string): string {
  return `${CDN_BASE}remote/${bundleHash}/import/${packKey.slice(0, 2)}/${packKey}.${ver || 'd41d8'}.json`;
}

export function bundleConfigUrl(bundleHash: string, ver: string): string {
  return `${CDN_BASE}remote/${bundleHash}/config.${ver}.json`;
}

export async function fetchBuffer(url: string, retries = 3): Promise<Buffer> {
  let lastErr: Error = new Error(`请求失败：${url}`);
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (res.status === 404) throw Object.assign(new Error('HTTP 404'), { status: 404 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if ((lastErr as Error & { status?: number }).status === 404) throw lastErr;
      await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

export async function fetchDecrypted(url: string): Promise<Buffer> {
  return decrypt(await fetchBuffer(url));
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function writeFileAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function safeName(s: string): string {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>, onProgress?: (done: number, total: number) => void): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0, done = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
      done++;
      onProgress?.(done, items.length);
    }
  };
  const n = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}
