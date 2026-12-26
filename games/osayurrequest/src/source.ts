import fs from 'node:fs';
import path from 'node:path';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { CDN_BASE, ORIGIN_BASE } from './constants.ts';

export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

export function readJsonFile<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function writeBufferFile(file: string, data: Buffer | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export class HttpError extends Error {
  status: number;
  constructor(message: string, status = 404) { super(message); this.status = status; }
}

function withTimeout(callerSignal: any, ms: number): AbortSignal {
  const own = AbortSignal.timeout(ms);
  if (!callerSignal) return own;
  try { return (AbortSignal as any).any ? (AbortSignal as any).any([callerSignal, own]) : own; } catch { return own; }
}

export function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  });
  return Promise.all(runners) as Promise<R[]>;
}

/**
 * CDN-first HTTP fetcher with automatic origin fallback.
 * Official CDN (cdn-re18) currently returns 514 Frequency Capped on all paths; origin serves identical files.
 */
export function createRemoteFetcher(fetchResource: FetchFn) {
  let cdnSkipUntil = 0; // circuit breaker only for timeouts/network failures (not fast HTTP 514 responses)
  let cdnSuccesses = 0;
  let originFallbacks = 0;

  async function tryUrl(url: string, timeoutMs: number, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<Response> {
    return fetchResource(url, { method: 'GET', signal: withTimeout(signal, timeoutMs), headers: extraHeaders || {} });
  }

  async function fetchBinary(relPath: string, opts: { timeoutMs?: number; originTimeoutMs?: number; retries?: number; signal?: AbortSignal } = {}): Promise<{ buf: Buffer; usedCdn: boolean }> {
    const rel = relPath.replace(/^\/+/, '');
    const cdnTimeout = opts.timeoutMs || 5000;
    const originTimeout = opts.originTimeoutMs || 90000;
    const retries = opts.retries ?? 3;
    const tryCdn = Date.now() >= cdnSkipUntil;
    let cdnErrorStatus = 0;

    if (tryCdn) {
      try {
        const res = await tryUrl(CDN_BASE + rel, cdnTimeout, opts.signal);
        if (res.ok) {
          const arr = Buffer.from(await res.arrayBuffer());
          if (arr.length) { cdnSuccesses++; return { buf: arr, usedCdn: true }; }
          cdnErrorStatus = 404;
        } else {
          cdnErrorStatus = res.status;
          res.body?.cancel().catch(() => {});
          // Fast error such as 514 Frequency Capped: back off briefly so batches don't pay per-file latency.
          cdnSkipUntil = Date.now() + 30_000;
        }
        if (cdnErrorStatus >= 500 && cdnErrorStatus !== 514) {
          // real 5xx server error; still go straight to origin
        }
      } catch {
        // Network error or timeout on CDN -> open circuit breaker so batch downloads stay fast.
        cdnSkipUntil = Date.now() + 120_000;
      }
    }

    let lastError: any = new HttpError(`资源不存在：${rel}`, cdnErrorStatus === 404 ? 404 : 502);
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const res = await tryUrl(ORIGIN_BASE + rel, originTimeout, opts.signal);
        if (res.ok) {
          const arr = Buffer.from(await res.arrayBuffer());
          if (arr.length) { originFallbacks++; return { buf: arr, usedCdn: false }; }
          lastError = new HttpError(`资源为空：${rel}`, 404);
        } else {
          lastError = new HttpError(`HTTP ${res.status}：${rel}`, res.status === 404 ? 404 : res.status);
          res.body?.cancel().catch(() => {});
          if (res.status === 404) break; // genuinely missing on origin too
        }
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt + 1 < retries) await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
    }
    throw lastError;
  }

  async function fetchText(relPath: string, opts?: { timeoutMs?: number; originTimeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    const { buf } = await fetchBinary(relPath, opts);
    return buf.toString('utf8');
  }

  async function postApi(apiPath: string, body: Record<string, unknown> = {}): Promise<any> {
    const bodyStr = JSON.stringify(body);
    const clean = apiPath.replace(/^\/+/, '');
    const url = `${ORIGIN_BASE}${clean}`;
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchResource(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: bodyStr,
          signal: AbortSignal.timeout(45000),
        });
        if (res.ok) {
          const outer = await res.json();
          if (outer && typeof outer === 'object') {
            if (outer.code !== undefined && outer.code !== 0 && !outer.channel) {
              // API-level error
            }
            if (typeof outer.msg === 'string' && outer.msg.trim().startsWith('{')) {
              try { return JSON.parse(outer.msg); } catch { return outer; }
            }
            if (outer.data && typeof outer.data === 'string' && outer.data.trim().startsWith('{')) {
              try { return JSON.parse(outer.data); } catch { return outer; }
            }
          }
          return outer;
        } else {
          lastErr = new HttpError(`API HTTP ${res.status}：${clean}`, res.status);
          res.body?.cancel().catch(() => {});
        }
      } catch (err) { lastErr = err; }
      if (attempt < 2) await new Promise(r => setTimeout(r, 400));
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  return {
    fetchBinary,
    fetchText,
    postApi,
    stats: () => ({ cdnSuccesses, originFallbacks }),
  };
}

export type RemoteFetcher = ReturnType<typeof createRemoteFetcher>;

export function defaultFetchResource(): FetchFn {
  // SAFETY: fetchModuleResource has signature (input, options?) => Promise<Response>, matching FetchFn.
  return fetchModuleResource as unknown as FetchFn;
}
