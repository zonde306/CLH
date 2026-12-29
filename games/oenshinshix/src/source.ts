import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { DEFAULT_API_BASE, type GameSession } from './session.ts';

export const CDN_ROOT = 'https://prod-edgeone.senkoi-online.com/1/web-mobile';
export const BUNDLE_ROOT = `${CDN_ROOT}/assets/assetbundle/`;
export const API_BASE = DEFAULT_API_BASE;
export const GAME_URL = 'https://play.games.dmm.co.jp/game/oenshinshix';

export interface MutableSession extends GameSession { baseUrl?: string }

export function readJson<T = any>(file: string, fallback: T | null = null): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJson(file: string, data: unknown) {
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function writeJsonPretty(file: string, data: unknown) {
  writeAtomicFileSync(file, JSON.stringify(data, null, 2));
}

export function fileExists(file: string): boolean {
  try { return fs.statSync(file).size > 0; } catch { return false; }
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

const sleepSync = (ms: number) => {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, ms);
};

export function writeFileAtomic(file: string, data: Buffer | string) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data);
  let renamed = false;
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fs.renameSync(tmp, file);
        renamed = true;
        break;
      } catch (err: any) {
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EEXIST') throw err;
        sleepSync(30 * (attempt + 1));
      }
    }
    if (!renamed && fileExists(file) && fs.statSync(file).size > 0) {
      renamed = true;
    } else if (!renamed) {
      fs.renameSync(tmp, file);
      renamed = true;
    }
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch { /* ignore leftover tmp cleanup failure */ }
    }
  }
}

export function coalesceByKey<T>(map: Map<string, Promise<T>>, key: string, fn: () => Promise<T>): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const task = Promise.resolve().then(fn).finally(() => { map.delete(key); });
  map.set(key, task);
  return task;
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const count = Math.max(1, Math.min(limit, items.length || 1));
  const workers = Array.from({ length: count }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class ApiError extends Error {
  status: number;
  code: unknown;
  isBusiness: boolean;
  constructor(message: string, status: number, code?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.isBusiness = status !== 200 || (code !== undefined && code !== 1000);
  }
}

export interface ApiResult {
  status: number;
  data: any;
  ok: boolean;
}

export async function apiCall(
  fetchResource: any,
  session: MutableSession,
  endpoint: string,
  body: Record<string, unknown> = {},
  options: { timeoutMs?: number; retries?: number } = {}
): Promise<ApiResult> {
  const base = (session.baseUrl || API_BASE).replace(/\/+$/, '');
  const pathPart = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const timeoutMs = options.timeoutMs ?? 45000;
  const maxAttempts = Math.max(1, (options.retries ?? 2) + 1);
  let lastErr: any = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res: Response = await fetchResource(`${base}${pathPart}`, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          'X-Access-Token': session.accessToken,
          'X-Game-Token': session.gameToken
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const gt = res.headers.get('x-game-token');
      if (gt) session.gameToken = gt;
      const at = res.headers.get('x-access-token');
      if (at) session.accessToken = at;
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      const code = json?.code;
      const ok = res.status === 200 && code === 1000;
      if (ok) return { status: res.status, data: json, ok: true };
      // HTTP 500 with business failure / non-1000 code: return immediately without blind retries (probing relies on this)
      if (res.status === 400 || res.status === 401 || res.status === 403 || (res.status === 500 && attempt >= maxAttempts - 1)) {
        throw new ApiError(`${endpoint} 返回 HTTP ${res.status}${json?.error_msg || json?.message ? `：${json.error_msg || json.message}` : ''}`, res.status, code);
      }
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      throw new ApiError(`${endpoint} 返回 code=${code ?? 'unknown'}`, res.status, code);
    } catch (err: any) {
      lastErr = err;
      // Auth / parameter errors (HTTP 4xx or non-1000 application error) should not be retried blindly
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) throw err;
      if (err instanceof ApiError && err.status === 200) {
        // code !== 1000 at HTTP 200 (e.g. session expired) -> throw immediately
        throw err;
      }
      if (attempt < maxAttempts - 1) await sleep(600 * (attempt + 1));
    }
  }
  throw lastErr || new Error(`${endpoint} 请求失败`);
}

/** 探测性 API 调用：任何非成功状态都返回 ok:false，不抛错（用于解锁前章节枚举）。 */
export async function apiProbe(fetchResource: any, session: MutableSession, endpoint: string, body: Record<string, unknown> = {}): Promise<{ status: number; data: any; ok: boolean }> {
  const base = (session.baseUrl || API_BASE).replace(/\/+$/, '');
  const pathPart = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res: Response = await fetchResource(`${base}${pathPart}`, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          'X-Access-Token': session.accessToken,
          'X-Game-Token': session.gameToken
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(35000)
      });
      const gt = res.headers.get('x-game-token');
      if (gt) session.gameToken = gt;
      const at = res.headers.get('x-access-token');
      if (at) session.accessToken = at;
      const json: any = await res.json().catch(() => null);
      return { status: res.status, data: json, ok: res.status === 200 && json?.code === 1000 };
    } catch {
      if (attempt === 1) return { status: 0, data: null, ok: false };
      await sleep(400);
    }
  }
  return { status: 0, data: null, ok: false };
}

export async function fetchBuffer(fetchResource: any, url: string, options: { timeoutMs?: number; retries?: number } = {}): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? 120000;
  const retries = options.retries ?? 3;
  let lastErr: any = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res: Response = await fetchResource(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
      });
      if (!res.ok) {
        const err: any = new Error(`下载失败 HTTP ${res.status}：${url}`);
        err.status = res.status;
        err.notFound = res.status === 404;
        throw err;
      }
      const ab = await res.arrayBuffer();
      if (!ab.byteLength) throw new Error(`下载内容为空：${url}`);
      return Buffer.from(ab);
    } catch (err: any) {
      lastErr = err;
      if (err?.notFound || err?.status === 403) throw err;
      if (attempt < retries) await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr || new Error(`下载失败：${url}`);
}

export async function downloadToFile(fetchResource: any, url: string, destFile: string, options: { timeoutMs?: number; retries?: number; validate?: (buf: Buffer) => boolean } = {}): Promise<boolean> {
  if (fileExists(destFile)) return true;
  try {
    const buf = await fetchBuffer(fetchResource, url, options);
    if (options.validate && !options.validate(buf)) return false;
    writeFileAtomic(destFile, buf);
    return true;
  } catch (err: any) {
    if (err?.notFound) return false;
    throw err;
  }
}
