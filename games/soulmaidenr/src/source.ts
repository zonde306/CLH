import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BUNDLE_PATH_PREFIX, CDN_HOST, DEFAULT_PROXY, EDGE_IPS } from './config.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** HTTP CONNECT to an explicit edge IP through the local proxy, then TLS with SNI=h.cgg4game.com.
 * Avoids region-blocked CN edge nodes that plain proxy hostname routing can pick. */
function fetchViaEdgeIp(ip: string, urlPath: string, timeoutMs: number): Promise<HttpResult> {
  const proxy = new URL(DEFAULT_PROXY);
  const proxyHost = proxy.hostname || '127.0.0.1';
  const proxyPort = Number(proxy.port || 11080);
  return new Promise((resolve, reject) => {
    let finished = false;
    const fail = (err: Error) => {
      if (finished) return;
      finished = true;
      try { sock?.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    const sock: net.Socket = net.connect({ host: proxyHost, port: proxyPort });
    sock.setTimeout(timeoutMs, () => fail(new Error(`CONNECT 超时 (${ip})`)));
    sock.on('error', fail);
    sock.once('connect', () => {
      sock.write(`CONNECT ${ip}:443 HTTP/1.1\r\nHost: ${ip}:443\r\n\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const sep = head.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const statusLine = head.subarray(0, sep).toString('latin1').split('\r\n')[0];
      if (!/ 200 /.test(statusLine)) {
        fail(new Error(`代理 CONNECT 失败: ${statusLine}`));
        return;
      }
      sock.off('data', onData);
      sock.setTimeout(0);
      const tlsSock = tls.connect({ socket: sock, servername: CDN_HOST }, () => {
        tlsSock.setTimeout(timeoutMs, () => fail(new Error(`HTTP 请求超时 (${urlPath})`)));
        tlsSock.write(`GET ${urlPath} HTTP/1.1\r\nHost: ${CDN_HOST}\r\nUser-Agent: ${UA}\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`);
        let all = head.subarray(sep + 4);
        let parsed = false;
        const tryFinish = () => {
          if (parsed || finished) return;
          const he = all.indexOf('\r\n\r\n');
          if (he < 0) return;
          const headerText = all.subarray(0, he).toString('latin1');
          const status = Number(headerText.split('\r\n')[0].split(' ')[1]) || 0;
          const headers: Record<string, string> = {};
          for (const line of headerText.split('\r\n').slice(1)) {
            const idx = line.indexOf(':');
            if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
          let rawBody = all.subarray(he + 4);
          if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
            const out: Buffer[] = [];
            let pos = 0;
            for (;;) {
              const le = rawBody.indexOf('\r\n', pos);
              if (le < 0) return; // wait more
              const chunkLen = Number.parseInt(rawBody.subarray(pos, le).toString('latin1').split(';')[0], 16);
              if (Number.isNaN(chunkLen)) { fail(new Error('chunked 编码解析失败')); return; }
              if (chunkLen === 0) break;
              if (rawBody.length < le + 2 + chunkLen + 2) return; // wait more
              out.push(rawBody.subarray(le + 2, le + 2 + chunkLen));
              pos = le + 2 + chunkLen + 2;
            }
            rawBody = Buffer.concat(out);
          } else if (headers['content-length'] !== undefined) {
            const expected = Number(headers['content-length']);
            if (rawBody.length < expected) return; // wait more
            rawBody = rawBody.subarray(0, expected);
          } else {
            return; // connection close delimits body; handled on close below
          }
          parsed = true;
          finished = true;
          tlsSock.destroy();
          resolve({ status, headers, body: rawBody });
        };
        tlsSock.on('data', (c: Buffer) => {
          if (parsed) return;
          all = Buffer.concat([all, Buffer.from(c)]);
          tryFinish();
        });
        tlsSock.on('close', () => {
          if (parsed || finished) return;
          finished = true;
          const he = all.indexOf('\r\n\r\n');
          if (he < 0) { reject(new Error('连接提前关闭（无响应头）')); return; }
          const headerText = all.subarray(0, he).toString('latin1');
          const status = Number(headerText.split('\r\n')[0].split(' ')[1]) || 0;
          const headers: Record<string, string> = {};
          for (const line of headerText.split('\r\n').slice(1)) {
            const idx = line.indexOf(':');
            if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
          resolve({ status, headers, body: all.subarray(he + 4) });
        });
        tlsSock.on('error', fail);
      });
      tlsSock.on('error', fail);
    };
    sock.on('data', onData);
  });
}

// Non-CN networks can reach the CDN hostname directly (CN edge IPs answer HTTP 403).
// Probe direct once; cache negative result briefly so bundles don't each pay a failed RTT.
let directBlockedUntil = 0;
const fullCdnUrl = (urlPath: string) => `https://${CDN_HOST}${urlPath.startsWith('/') ? '' : '/'}${urlPath}`;

async function fetchDirectOnce(urlPath: string): Promise<HttpResult | null> {
  if (Date.now() < directBlockedUntil) return null;
  try {
    const res = await fetch(fullCdnUrl(urlPath), {
      headers: { 'user-agent': UA, accept: '*/*' },
      signal: AbortSignal.timeout(12000),
    });
    const body = Buffer.from(await res.arrayBuffer());
    if (res.status === 200) return { status: 200, headers: Object.fromEntries(res.headers.entries()), body };
    directBlockedUntil = Date.now() + 10 * 60 * 1000;
    return { status: res.status, headers: {}, body };
  } catch {
    directBlockedUntil = Date.now() + 10 * 60 * 1000;
    return null;
  }
}

export async function fetchCdn(pathOrUrl: string, retries = 10, timeoutMs = 120000): Promise<HttpResult> {
  const rawPath = pathOrUrl.startsWith('http') ? new URL(pathOrUrl).pathname + new URL(pathOrUrl).search : pathOrUrl;
  const urlPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const direct = await fetchDirectOnce(urlPath);
  if (direct && direct.status === 200) return direct;
  if (direct && direct.status === 404) throw new Error(`CDN HTTP 404 (${urlPath})`);
  let lastError: Error | null = direct ? new Error(`CDN HTTP ${direct.status} (direct)`) : null;
  for (let attempt = 0; attempt < retries; attempt++) {
    const ip = EDGE_IPS[attempt % EDGE_IPS.length];
    try {
      const r = await fetchViaEdgeIp(ip, urlPath, timeoutMs);
      if (r.status === 200) return r;
      lastError = new Error(`CDN HTTP ${r.status} (${ip})`);
      if (r.status === 404) throw lastError;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
    }
    await new Promise(res => setTimeout(res, 400 * (attempt + 1)));
  }
  throw lastError || new Error(`CDN 请求失败: ${urlPath}`);
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeFileAtomic(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, data);
  for (let i = 0; i < 20; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i === 19) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    }
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  writeFileAtomic(file, JSON.stringify(data));
}

export function sha1Hex(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function slugToken(s: string): string {
  const clean = String(s || '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'item';
  return `${clean}-${sha1Hex(String(s)).slice(0, 8)}`;
}

export function isUnityBundle(buf: Buffer): boolean {
  return buf.length > 1024 && buf.subarray(0, 64).includes('UnityFS');
}

const inflightBundles = new Map<string, Promise<string>>();

/** Download and cache a bundle by its manifest URL filename (`<stem>_<hash>.ab`). */
export function ensureBundleFile(urlFile: string, root: string): Promise<string> {
  const safe = path.basename(urlFile).replace(/[^a-zA-Z0-9_.()-]/g, '_');
  const dest = path.join(root, 'cache', 'bundles', safe);
  const hit = inflightBundles.get(dest);
  if (hit) return hit;
  const p = (async () => {
    try {
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
        const fd = fs.openSync(dest, 'r');
        const head = Buffer.alloc(32);
        fs.readSync(fd, head, 0, 32, 0);
        fs.closeSync(fd);
        if (head.includes('UnityFS')) return dest;
      }
      const r = await fetchCdn(BUNDLE_PATH_PREFIX + encodeURIComponent(safe), 6, 180000);
      if (!isUnityBundle(r.body)) throw new Error(`非 UnityFS 文件: ${safe} (${r.status}, ${r.body.length}B)`);
      writeFileAtomic(dest, r.body);
      return dest;
    } finally {
      inflightBundles.delete(dest);
    }
  })();
  inflightBundles.set(dest, p);
  return p;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}
