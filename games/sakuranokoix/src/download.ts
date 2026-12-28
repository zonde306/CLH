import fs from 'node:fs';
import path from 'node:path';
import { fileNonEmpty, sleep } from './fsutil.ts';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
export type ProgressFn = (patch: Record<string, unknown>) => void;

const PROBE_RANGE_LIMIT = 600 * 1024;
const CHUNK_SIZE = 1024 * 1024;
const MAX_CHUNKS = 16;

let activeRequests = 0;
const requestWaiters: Array<() => void> = [];
const MAX_REQUESTS = 12;

async function acquireSlot(): Promise<() => void> {
  if (activeRequests >= MAX_REQUESTS) await new Promise<void>(resolve => requestWaiters.push(resolve));
  activeRequests++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRequests = Math.max(0, activeRequests - 1);
    const next = requestWaiters.shift();
    if (next) next();
  };
}

interface RawResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

async function requestBytes(fetcher: FetchFn, url: string, headers: Record<string, string>, timeoutMs: number, attempts: number): Promise<RawResponse> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const release = await acquireSlot();
    try {
      const res = await fetcher(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      const body = Buffer.from(await res.arrayBuffer());
      if (res.status === 404) {
        const err = new Error(`资源不存在（HTTP 404）：${url}`) as Error & { status?: number };
        err.status = 404;
        throw err;
      }
      if (!res.ok && res.status !== 206) {
        const err = new Error(`下载失败 HTTP ${res.status}：${url}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return { status: res.status, headers: res.headers, body };
    } catch (error) {
      lastError = error;
      if ((error as { status?: number })?.status === 404) throw error;
      if (attempt < attempts) await sleep(250 * attempt + Math.floor(Math.random() * 200));
    } finally {
      release();
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Fetch a URL into memory, using parallel HTTP Range chunks for large responses.
 * The sakura CDN serves anonymous bytes but single streams are slow and occasionally stall.
 */
export async function fetchBuffer(fetcher: FetchFn, url: string, options: { timeoutMs?: number; attempts?: number } = {}): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? 30000;
  const attempts = options.attempts ?? 5;

  // Range probe: one tiny request tells us the total size without streaming a slow body.
  const probe = await requestBytes(fetcher, url, { Range: 'bytes=0-0' }, Math.min(timeoutMs, 20000), attempts);
  if (probe.status === 200) return probe.body;
  if (probe.status !== 206) throw new Error(`下载失败 HTTP ${probe.status}：${url}`);
  const total = Number(/\/(\d+)\s*$/.exec(probe.headers.get('content-range') || '')?.[1] || 0);
  if (!Number.isFinite(total) || total <= 0) return probe.body;
  if (total <= PROBE_RANGE_LIMIT) {
    const whole = await requestBytes(fetcher, url, {}, timeoutMs, attempts);
    if (whole.body.length !== total) throw new Error(`大小不一致 ${whole.body.length}/${total}：${url}`);
    return whole.body;
  }

  const chunkSize = Math.min(CHUNK_SIZE, Math.max(256 * 1024, Math.ceil(total / 6)));
  const ranges: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < total && ranges.length < MAX_CHUNKS; start += chunkSize) {
    ranges.push({ start, end: Math.min(total - 1, start + chunkSize - 1) });
  }
  const buffers = new Array<Buffer>(ranges.length);
  let earlyWhole: Buffer | null = null;
  let cursor = 0;
  const worker = async () => {
    while (cursor < ranges.length) {
      if (earlyWhole) return;
      const index = cursor++;
      const { start, end } = ranges[index];
      const res = await requestBytes(fetcher, url, { Range: `bytes=${start}-${end}` }, Math.max(timeoutMs, 45000), attempts);
      if (res.status === 200 && res.body.length === total) {
        earlyWhole = res.body;
        return;
      }
      const expected = end - start + 1;
      if (res.status !== 206 || res.body.length !== expected) {
        throw new Error(`分片下载不完整（${res.body.length}/${expected}）：${url}`);
      }
      buffers[index] = res.body;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, ranges.length) }, () => worker()));
  if (earlyWhole) return earlyWhole;
  const joined = Buffer.concat(buffers);
  if (joined.length !== total) throw new Error(`大小不一致 ${joined.length}/${total}：${url}`);
  return joined;
}

export type BufferKind = 'png' | 'jpg' | 'mp3' | 'json' | 'atlas' | 'any';

export function validateBuffer(buf: Buffer, kind: BufferKind): boolean {
  if (kind === 'png') return buf.length > 32 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (kind === 'jpg') return buf.length > 64 && buf[0] === 0xff && buf[1] === 0xd8;
  if (kind === 'mp3') return buf.length > 512 && (buf.subarray(0, 3).toString('latin1') === 'ID3' || buf[0] === 0xff);
  if (kind === 'atlas') {
    if (buf.length < 16) return false;
    const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8');
    return head.includes('.png') || head.includes('size:');
  }
  if (kind === 'json') {
    if (buf.length < 2) return false;
    const head = buf.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    return head.startsWith('{') || head.startsWith('[');
  }
  return buf.length > 0;
}

const inflight = new Map<string, Promise<string>>();

/** Download to a local file atomically (tmp + rename). Existing non-empty files are reused. */
export async function downloadToFile(
  fetcher: FetchFn,
  url: string,
  dest: string,
  options: { kind?: BufferKind; timeoutMs?: number; attempts?: number } = {},
): Promise<string> {
  if (fileNonEmpty(dest)) return dest;
  const existing = inflight.get(dest);
  if (existing) return existing;
  const task = (async () => {
    const buf = await fetchBuffer(fetcher, url, { timeoutMs: options.timeoutMs, attempts: options.attempts });
    if (!validateBuffer(buf, options.kind || 'any')) throw new Error(`文件校验失败（${buf.length}B）：${url}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.part`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
    return dest;
  })().finally(() => inflight.delete(dest));
  inflight.set(dest, task);
  return task;
}
