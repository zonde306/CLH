import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { CDN_RES_BASE, defaultUsProxy } from './config.ts';

const require = createRequire(__filename);
const proxyEnv = require('../../../app/proxy-env.ts') as typeof import('../../../app/proxy-env.ts');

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
  const timeoutMs = opts.timeoutMs ?? 45000;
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

    const reqOpts: http.RequestOptions & { rejectUnauthorized?: boolean } = {
      method: opts.method || (bodyBuf ? 'POST' : 'GET'),
      headers,
      signal,
      agent: false
    };

    let agent: http.Agent | https.Agent | null = null;
    if (opts.proxyUrl) {
      const proxy = proxyEnv.parseProxy(opts.proxyUrl);
      const target = {
        protocol: u.protocol,
        host: u.hostname,
        port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
        servername: u.hostname
      };
      (reqOpts as any).lookup = (_h: string, o: any, cb: any) =>
        o?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
      const Ag = u.protocol === 'https:' ? https.Agent : http.Agent;
      agent = new Ag({ keepAlive: false });
      (agent as any).createConnection = proxyEnv.createProxyConnection({ proxy, target, signal });
      reqOpts.agent = agent;
    }

    const req = mod.request(u, reqOpts, res => {
      const chunks: Buffer[] = [];
      let len = 0;
      let aborted = false;
      res.on('data', (c: Buffer) => {
        len += c.length;
        if (len > maxBytes && !aborted) {
          aborted = true;
          req.destroy(new Error('响应超过大小上限'));
          return;
        }
        chunks.push(c);
      });
      res.on('error', err => { if (!aborted) reject(err); });
      res.on('end', () => {
        if (aborted) return;
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch { /* keep raw */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, body: buf });
        agent?.destroy();
      });
    });
    req.on('error', err => { agent?.destroy(); reject(err); });
    req.on('close', () => { if (agent) agent.destroy(); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function usProxyUrl(): string | null {
  return defaultUsProxy() || null;
}

let cdnDirectFailures = 0;

/** 主游戏 CDN（骨骼、图标、特效，公开无鉴权）：直连快试，超时/失败立即回退美区代理；若直连连续不可达则后续直连跳过直连直接走代理。 */
export async function cdnFetch(urlOrRel: string, opts: { binary?: boolean; timeoutMs?: number } = {}): Promise<Buffer> {
  const url = /^https?:\/\//i.test(urlOrRel) ? urlOrRel : CDN_RES_BASE + urlOrRel.replace(/^\/+/, '');
  const timeoutMs = opts.timeoutMs ?? 25000;
  const proxy = usProxyUrl();
  let firstErr: any = null;
  if (!proxy || cdnDirectFailures < 2) {
    try {
      const r = await requestBuffer(url, { timeoutMs: Math.min(timeoutMs, 4500), maxBytes: 64 * 1024 * 1024 });
      if (r.status >= 200 && r.status < 300) { cdnDirectFailures = 0; return r.body; }
      firstErr = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status === 404) throw firstErr;
    } catch (e: any) {
      firstErr = e;
      if (/HTTP 404/.test(String(e?.message || ''))) throw e;
      cdnDirectFailures++;
    }
  }
  if (proxy) {
    const r = await requestBuffer(url, { proxyUrl: proxy, timeoutMs: Math.max(timeoutMs, 45000), maxBytes: 64 * 1024 * 1024 });
    if (r.status >= 200 && r.status < 300) return r.body;
    throw new Error(`代理请求 CDN 返回 HTTP ${r.status}：${url}`);
  }
  throw firstErr || new Error(`CDN 请求失败：${url}`);
}

/** 美区代理必走域名（xyres .bin / m3u8 播放列表与密钥服务）。 */
export async function proxyFetch(url: string, opts: HttpOpts = {}): Promise<HttpResult> {
  const proxy = usProxyUrl();
  return requestBuffer(url, { ...opts, proxyUrl: proxy });
}

export function decryptBin(buf: Buffer, keyB64: string): Buffer {
  let key: Buffer = Buffer.from(String(keyB64).trim(), 'base64');
  if (key.length !== 16 && /^[0-9a-f]{32}$/i.test(String(keyB64).trim())) key = Buffer.from(keyB64.trim(), 'hex');
  if (key.length !== 16) throw new Error(`无效的 AES-128 资源密钥长度：${key.length}`);
  if (buf.length < 32 || (buf.length - 16) % 16 !== 0) throw new Error(`无效的 AES-128 加密资源长度：${buf.length}`);
  const iv = buf.subarray(0, 16);
  const data = buf.subarray(16);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function inflateIfNeeded(buf: Buffer): Buffer {
  if (buf.length > 2 && ((buf[0] === 0x1f && buf[1] === 0x8b) || buf[0] === 0x78)) {
    for (const fn of [zlib.gunzipSync, zlib.inflateSync, (b: Buffer) => zlib.inflateRawSync(b)]) {
      try { return fn(buf); } catch { /* try next */ }
    }
  }
  return buf;
}

export function parsePossiblyCompressedJson(buf: Buffer): any {
  const dec = inflateIfNeeded(buf);
  const text = dec.toString('utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

export function decryptJsonBin(buf: Buffer, keyB64: string): any {
  return parsePossiblyCompressedJson(decryptBin(buf, keyB64));
}

/** 与官方 prod_app.js $s 完全一致：AES-128-ECB + PKCS7（key 为 serviceToken 最后 16 个字符的 UTF-8 字节），输出 base64。 */
export function encryptParamEcb(plainText: string, serviceToken: string): string {
  const st = String(serviceToken || '');
  if (st.length < 16) throw new Error('serviceToken 长度不足');
  const key = Buffer.from(st.slice(-16), 'utf8');
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  const enc = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
  return enc.toString('base64');
}

export function aesCbcDecryptSegment(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data), d.final()]);
}

export function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
}

export function sniffExtAndMime(buf: Buffer, hintName = ''): { ext: string; mime: string } {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return { ext: 'mp4', mime: 'video/mp4' };
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { ext: 'webm', mime: 'video/webm' };
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') return { ext: 'ogg', mime: 'audio/ogg' };
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return { ext: 'wav', mime: 'audio/wav' };
  if (buf.length >= 3 && (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))) return { ext: 'mp3', mime: 'audio/mpeg' };
  if (hintName.endsWith('.wav')) return { ext: 'wav', mime: 'audio/wav' };
  if (hintName.endsWith('.png')) return { ext: 'png', mime: 'image/png' };
  if (hintName.endsWith('.mp3')) return { ext: 'mp3', mime: 'audio/mpeg' };
  return { ext: 'jpg', mime: 'image/jpeg' };
}

export function writeAtomic(target: string, data: Buffer | string): void {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, target);
  } catch {
    try { fs.writeFileSync(target, data); } catch { throw new Error(`写入文件失败：${target}`); }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length || 1) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
