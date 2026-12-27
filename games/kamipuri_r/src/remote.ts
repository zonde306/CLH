import { USER_AGENT } from './config.ts';

export type AnyMap = { [key: string]: any };
export type FetchFn = (url: string, options?: RequestInit & { timeoutMs?: number }) => Promise<Response>;

export async function fetchBuffer(url: string, fetcher?: FetchFn, timeoutMs = 120_000): Promise<Buffer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`下载超时：${url}`)), timeoutMs);
  timer.unref?.();
  try {
    let res: Response;
    if (fetcher) {
      res = await fetcher(url, { signal: ctrl.signal, headers: { 'user-agent': USER_AGENT, referer: 'https://osapi.games.dmm.com/' } });
    } else {
      res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': USER_AGENT, Referer: 'https://osapi.games.dmm.com/' } });
    }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${url}`), { status: res.status });
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson(url: string, fetcher?: FetchFn, timeoutMs = 30_000): Promise<AnyMap> {
  const buf = await fetchBuffer(url, fetcher, timeoutMs);
  return JSON.parse(buf.toString('utf8'));
}

export function isImageBuffer(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  if (buf[0] === 0x89 && buf[1] === 0x50) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8) return true;
  return false;
}

export function isAudioBuffer(buf: Buffer): boolean {
  if (buf.length < 64) return false;
  const head = buf.subarray(0, 16).toString('utf8');
  if (head.startsWith('<') || head.startsWith('{')) return false;
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return true;
}

export function isVideoBuffer(buf: Buffer): boolean {
  if (buf.length < 32) return false;
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  if (buf.subarray(0, 4).toString('ascii') === '\x1aE\xdf\xa3' || buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return true;
  return false;
}
