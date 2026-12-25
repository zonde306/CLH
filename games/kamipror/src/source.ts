/** HTTP + disk helpers for kamipror server-side modules. */

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { STATIC_SCEN } from './ks.ts';

export const API_HOST = 'r.kamihimeproject.net';
export const STATIC_HOST = 'static-r.kamihimeproject.net';
export const API_BASE = `https://${API_HOST}/v1`;

export function localLibraryFile(root: string, rel: string): string {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(root, 'library', clean);
  const libRoot = path.resolve(root, 'library');
  if (full !== libRoot && !full.startsWith(libRoot + path.sep)) throw new Error(`非法资源路径：${rel}`);
  return full;
}

export function readJson(file: string, fallback: any = null): any {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* fall through */ }
  return fallback;
}

export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

const apiAgent = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30000 });
const cdnAgent = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30000 });

interface RawResponse { status: number; buf: Buffer }

function rawHttps(host: string, reqPath: string, headers: Record<string, string>, agent: https.Agent, timeoutMs = 25000): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = https.get({ host, path: reqPath, headers, agent, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c as Buffer));
      res.on('end', () => resolve({ status: res.statusCode || 0, buf: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timeout')));
  });
}

export interface Session { sessionId: string }

export function isSessionError(status: number, body: any): boolean {
  if (status === 401 || status === 419) return true;
  const code = Number(body?.errors?.[0]?.code || body?.code || 0);
  return code === 40100 || code === 40101 || code === 20001;
}

async function fetchViaFetchResource(fetchResource: any, url: string, headers: Record<string, string>, timeoutMs: number): Promise<RawResponse> {
  const res = await fetchResource(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const arr = await res.arrayBuffer();
  return { status: res.status, buf: Buffer.from(arr) };
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Authenticated API GET returning { status, data }. Uses keep-alive https with fetchResource fallback. */
export async function apiGet(
  fetchResource: any,
  session: Session,
  apiPath: string,
  opts: { retries?: number; timeoutMs?: number } = {}
): Promise<{ status: number; data: any }> {
  const retries = opts.retries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 25000;
  const headers = { 'X-KH-Session': session.sessionId, 'KH-client-type': 'pc' };
  const fullUrl = `${API_BASE}${apiPath}`;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      let res = await rawHttps(API_HOST, `/v1${apiPath}`, headers, apiAgent, timeoutMs);
      // If direct connection gets a geo/proxy block page, fall back once to fetchResource (respects env proxy).
      if (res.status === 403 && res.buf.toString('utf8').toLowerCase().includes('cloudfront')) {
        res = await fetchViaFetchResource(fetchResource, fullUrl, headers, timeoutMs);
      }
      let parsed: any = null;
      try { parsed = JSON.parse(res.buf.toString('utf8')); } catch { /* non-json */ }
      if (isSessionError(res.status, parsed)) {
        throw Object.assign(new Error('会话参数已失效（401/Session 过期），请重新从已登录游戏页提取会话参数。'), { sessionInvalid: true });
      }
      if (res.status === 200) return { status: 200, data: parsed };
      if (res.status === 404) return { status: 404, data: parsed };
      if (attempt < retries - 1 && (res.status === 429 || res.status >= 500)) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      return { status: res.status, data: parsed };
    } catch (error: any) {
      if (error?.sessionInvalid) throw error;
      if (attempt < retries - 1) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      // Last attempt: try via fetchResource before giving up.
      try {
        const res = await fetchViaFetchResource(fetchResource, fullUrl, headers, timeoutMs);
        let parsed: any = null;
        try { parsed = JSON.parse(res.buf.toString('utf8')); } catch { /* ignore */ }
        return { status: res.status, data: parsed };
      } catch (fallbackErr: any) {
        return { status: 0, data: { error: String(fallbackErr?.message || error?.message || error) } };
      }
    }
  }
  return { status: 0, data: null };
}

/** Unauthenticated static CDN GET (gameData.ksd, scenario.json, first.ks, and media files). */
export async function cdnGet(
  fetchResource: any,
  url: string,
  opts: { retries?: number; timeoutMs?: number } = {}
): Promise<{ status: number; buf: Buffer }> {
  const u = new URL(url);
  const allowed = new Set([STATIC_HOST, API_HOST]);
  if (u.protocol !== 'https:' || !allowed.has(u.hostname)) throw new Error(`不允许的资源域名：${u.hostname}`);
  const retries = opts.retries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 60000;
  const reqPath = `${u.pathname}${u.search}`;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await rawHttps(u.hostname, reqPath, {}, cdnAgent, timeoutMs);
      if (res.status === 200 || res.status === 404) return res;
      if (attempt < retries - 1) {
        await sleep(350 * (attempt + 1));
        continue;
      }
      return res;
    } catch {
      if (attempt < retries - 1) {
        await sleep(350 * (attempt + 1));
        continue;
      }
      try {
        return await fetchViaFetchResource(fetchResource, url, {}, timeoutMs);
      } catch {
        return { status: 0, buf: Buffer.alloc(0) };
      }
    }
  }
  return { status: 0, buf: Buffer.alloc(0) };
}

export async function mapLimit<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<unknown>): Promise<void> {
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length || 1));
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

export function ksFirstUrl(dir6: string): string {
  return `${STATIC_SCEN}/${dir6}/scenario/first.ks`;
}

export function haremKsdUrl(dir6: string): string {
  return `${STATIC_SCEN}/${dir6}/gameData.ksd`;
}

export function haremFilmUrl(dir6: string): string {
  return `${STATIC_SCEN}/${dir6}/scenario.json`;
}
