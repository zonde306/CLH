import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createProxyConnection } from '../../../app/proxy-env.ts';
import { DEFAULT_SOCKS5, GET_SDK_URL, HLS_BUNDLE_ID, RESOURCE_BASE, SDK_GAME_ID } from './constants.ts';
import { unzipEntry } from './zip.ts';

export type AnyMap = { [key: string]: any };
export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function socksUrl(): string {
  return process.env.INTERX_SOCKS5 || process.env.SOCKS5_PROXY || DEFAULT_SOCKS5;
}

export function safeLocalName(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function resolveFfmpeg(): string {
  if (process.env.INTERX_FFMPEG) return process.env.INTERX_FFMPEG;
  if (process.platform === 'win32' && fs.existsSync('D:/CmdStart/ffmpeg.exe')) return 'D:/CmdStart/ffmpeg.exe';
  return 'ffmpeg';
}

export interface RawResponse { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; }

export function rawRequest(url: string, opts: {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string | null;
  timeoutMs?: number;
  proxyUrl?: string | null;
  redirects?: number;
} = {}): Promise<RawResponse> {
  const method = opts.method || 'GET';
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const redirects = opts.redirects ?? 3;
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch { reject(new Error(`无效 URL：${url}`)); return; }
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers: Record<string, string | number> = { 'user-agent': UA, 'accept-encoding': 'identity', ...(opts.headers || {}) };
    const bodyBuf = opts.body != null ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body)) : null;
    if (bodyBuf) headers['content-length'] = bodyBuf.length;
    const reqOpts: https.RequestOptions = { method, headers: headers as any, agent: false, timeout: timeoutMs };
    if (opts.proxyUrl) {
      try {
        const parsed = new URL(opts.proxyUrl);
        const target = { protocol: u.protocol, host: u.hostname, port: Number(u.port) || (isHttps ? 443 : 80), servername: u.hostname };
        const proxy = { kind: 'socks5' as const, host: parsed.hostname, port: Number(parsed.port) || 1080, auth: parsed.username ? { user: parsed.username, pass: parsed.password } : null };
        const Ag = isHttps ? https.Agent : http.Agent;
        const agent = new Ag({ keepAlive: false });
        agent.createConnection = createProxyConnection({ proxy, target, signal: AbortSignal.timeout(timeoutMs) }) as any;
        reqOpts.agent = agent;
      } catch (error) { reject(error); return; }
    }
    const req = mod.request(u, reqOpts, res => {
      const status = res.statusCode || 0;
      const chunks: Buffer[] = [];
      const location = res.headers.location;
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (status >= 300 && status < 400 && location && redirects > 0) {
          const next = new URL(location, u).href;
          rawRequest(next, { ...opts, method: method === 'HEAD' ? 'GET' : method, body: method === 'POST' ? opts.body : null, redirects: redirects - 1, timeoutMs })
            .then(resolve, reject);
          return;
        }
        resolve({ status, headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时 ${url}`)));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

const TABLE_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeXmlText(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return TABLE_ENTITIES[code] ?? all;
  });
}

/** Parse the CoCos/mySQL-style table XML (`<table name><row><field>value</field>…`) into plain records. */
export function parseTablesInto(xml: string, target: AnyMap): AnyMap {
  const tableRe = /<table\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/table>/g;
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  const fieldRe = /<([A-Za-z0-9_]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  let tm: RegExpExecArray | null;
  while ((tm = tableRe.exec(xml))) {
    const name = tm[1];
    const rows: AnyMap[] = [];
    let rm: RegExpExecArray | null;
    rowRe.lastIndex = 0;
    while ((rm = rowRe.exec(tm[2]))) {
      const row: AnyMap = {};
      let fm: RegExpExecArray | null;
      fieldRe.lastIndex = 0;
      while ((fm = fieldRe.exec(rm[1]))) row[fm[1]] = decodeXmlText(fm[2]);
      rows.push(row);
    }
    target[name] = rows;
  }
  return target;
}

export function createRemoteSource(fetchResource?: FetchFn) {
  const socks = socksUrl();
  const mockFetch = fetchResource;
  const memory = new Map<string, { at: number; data: unknown }>();
  const tableCache = new Map<string, string>();

  function cached<T>(key: string, ttlMs: number): T | undefined {
    const hit = memory.get(key);
    if (!hit || Date.now() - hit.at > ttlMs) { memory.delete(key); return undefined; }
    return hit.data as T;
  }

  function wantsSocksFirst(url: string): boolean {
    // The upstream CDN is faster and more stable through the local SOCKS5 proxy; direct is the fallback.
    try { return Boolean(socks) && /^https?:$/.test(new URL(url).protocol); } catch { return false; }
  }

  async function directFetch(url: string, opts: { method?: string; headers?: Record<string, string>; body?: any; timeoutMs: number }): Promise<RawResponse> {
    if (mockFetch) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`请求超时（${Math.round(opts.timeoutMs / 1000)}s）`)), opts.timeoutMs);
      timer.unref?.();
      try {
        const response = await mockFetch(url, { method: opts.method || 'GET', headers: opts.headers, body: opts.body, signal: controller.signal });
        const body = Buffer.from(await response.arrayBuffer());
        const headers: Record<string, string> = {};
        response.headers.forEach((v, k) => { headers[k] = v; });
        return { status: response.status, headers, body };
      } finally { clearTimeout(timer); }
    }
    return rawRequest(url, { method: opts.method, headers: opts.headers, body: opts.body, timeoutMs: opts.timeoutMs, proxyUrl: null });
  }

  async function viaSocks(url: string, opts: { method?: string; headers?: Record<string, string>; body?: any; timeoutMs: number }): Promise<RawResponse> {
    if (!socks) throw new Error('未配置 SOCKS5 代理');
    return rawRequest(url, { method: opts.method, headers: opts.headers, body: opts.body, timeoutMs: opts.timeoutMs, proxyUrl: socks });
  }

  async function requestOk(url: string, opts: { method?: string; headers?: Record<string, string>; body?: any; timeoutMs?: number; prefer?: 'socks' | 'direct' } = {}): Promise<RawResponse> {
    const timeoutMs = opts.timeoutMs ?? 90_000;
    const order: Array<'direct' | 'socks'> = opts.prefer === 'socks'
      ? ['socks', 'direct']
      : opts.prefer === 'direct' ? ['direct', 'socks'] : (wantsSocksFirst(url) ? ['socks', 'direct'] : ['direct', 'socks']);
    let lastError: unknown;
    for (const mode of order) {
      try {
        const res = mode === 'socks'
          ? await viaSocks(url, { ...opts, timeoutMs })
          : await directFetch(url, { ...opts, timeoutMs });
        if (res.status >= 200 && res.status < 300) return res;
        lastError = Object.assign(new Error(`HTTP ${res.status} for ${url}`), { status: res.status });
        if ([401, 403, 404, 410].includes(res.status) && mode === order[0]) {
          // oops: try the other route once, but a clean 4xx from the CDN itself is final.
        }
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || `无法下载 ${url}`));
  }

  async function fetchBuffer(url: string, options: { timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<Buffer> {
    const res = await requestOk(url, { timeoutMs: options.timeoutMs ?? 90_000, headers: options.headers });
    if (!res.body.length) throw new Error(`空响应 ${url}`);
    return res.body;
  }

  async function fetchJson<T = AnyMap>(url: string, options: { timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<T> {
    const clean = url.split('?')[0];
    const key = `json:${clean}`;
    if (!options.headers) {
      const hit = cached<T>(key, 10 * 60_000);
      if (hit !== undefined) return hit;
    }
    const buf = await fetchBuffer(url, options);
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(text) as T;
    memory.set(key, { at: Date.now(), data });
    return data;
  }

  async function loadTables(forceRefresh = false): Promise<{ defaultRes: AnyMap; tables: Record<string, AnyMap[]>; version: string }> {
    if (forceRefresh) memory.clear();
    const defaultRes = await fetchJson<AnyMap>(`${RESOURCE_BASE}/default.res.json`, { timeoutMs: 90_000 });
    const tables: Record<string, AnyMap[]> = {};
    // Merge order mirrors the game's Common.getXML(): data4 overrides data1, then data2, then data3.
    for (const n of [3, 2, 1, 4]) {
      const cacheKey = `tables:${n}`;
      let xml = forceRefresh ? undefined : tableCache.get(cacheKey);
      if (!xml) {
        const zip = await fetchBuffer(`${RESOURCE_BASE}/assets/5xml/data${n}.zip`, { timeoutMs: 180_000 });
        xml = unzipEntry(zip).data.toString('utf8');
        tableCache.set(cacheKey, xml);
      }
      parseTablesInto(xml, tables);
    }
    return { defaultRes, tables, version: String(defaultRes?.version || defaultRes?.resVersion || 'live') };
  }

  // ---------------- HLS video pipeline ----------------

  let sdkCache: { at: number; data: AnyMap } | null = null;

  async function getSdk(gameParam: string, force = false): Promise<AnyMap> {
    if (!force && sdkCache && Date.now() - sdkCache.at < 6 * 60_000) return sdkCache.data;
    const res = await requestOk(GET_SDK_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://play.games.dmm.co.jp',
        referer: 'https://play.games.dmm.co.jp/',
      },
      body: JSON.stringify({ gameid: SDK_GAME_ID, token: '', gameParam }),
      timeoutMs: 30_000,
      prefer: 'direct',
    });
    const json = JSON.parse(res.body.toString('utf8')) as AnyMap;
    if (!json?.data?.data?.serviceToken) {
      if (json?.data?.serviceToken) { sdkCache = { at: Date.now(), data: json.data }; return json.data; }
      throw new Error(`获取视频 SDK 失败：${res.body.toString('utf8').slice(0, 160)}`);
    }
    sdkCache = { at: Date.now(), data: json.data.data };
    return sdkCache.data;
  }

  function encryptHlsParam(rel: string, serviceToken: string): string {
    const key = Buffer.from(serviceToken.slice(-16), 'utf8');
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    return Buffer.concat([cipher.update(Buffer.from(rel, 'utf8')), cipher.final()]).toString('base64');
  }

  function parseAttrList(line: string): Record<string, string> {
    const out: Record<string, string> = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) out[m[1]] = m[2].replace(/^"|"$/g, '');
    return out;
  }

  function decryptSegment(data: Buffer, key: Buffer, iv: Buffer): Buffer {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
    decipher.setAutoPadding(false);
    let out = Buffer.concat([decipher.update(data), decipher.final()]);
    // Strip PKCS#7 padding if valid.
    const pad = out[out.length - 1];
    if (pad >= 1 && pad <= 16 && out.length >= pad) {
      let ok = true;
      for (let i = out.length - pad; i < out.length; i++) if (out[i] !== pad) { ok = false; break; }
      if (ok) out = out.subarray(0, out.length - pad);
    }
    return out;
  }

  function sequenceIv(seq: number): Buffer {
    const iv = Buffer.alloc(16);
    let n = seq;
    for (let i = 15; i >= 8; i--) { iv[i] = n & 0xff; n = Math.floor(n / 256); }
    return iv;
  }

  async function downloadHls(primaryName: string, fallbackName?: string, opts: { concurrency?: number; tmpDir?: string } = {}): Promise<Buffer> {
    const attempts: Array<{ bundle: string; name: string; gameParam: string }> = [];
    attempts.push({ bundle: 'other1', name: primaryName, gameParam: primaryName });
    if (fallbackName && fallbackName !== primaryName) attempts.push({ bundle: 'normal', name: fallbackName, gameParam: fallbackName });
    attempts.push({ bundle: 'other1', name: fallbackName || primaryName, gameParam: fallbackName || primaryName });

    let lastError: unknown;
    for (const attempt of attempts) {
      for (let sdkTry = 0; sdkTry < 2; sdkTry++) {
        try {
          const sdk = await getSdk(`mp4_#${attempt.gameParam}`, sdkTry > 0);
          const rel = `${HLS_BUNDLE_ID}/remote/${attempt.bundle}/mp4/${attempt.name}`;
          const param = encryptHlsParam(rel, String(sdk.serviceToken));
          const q = new URLSearchParams({ token: String(sdk.serviceToken), resourceId: String(sdk.resourceId), param });
          const masterUrl = `${sdk.serviceUrl}/videos/m3u8/${HLS_BUNDLE_ID}/master.m3u8?${q}`;
          const master = await requestOk(masterUrl, { timeoutMs: 30_000, prefer: 'socks' });
          const masterText = master.body.toString('utf8');
          const lines = masterText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          const variants: Array<{ url: string; bw: number }> = [];
          for (let i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
            const next = lines[i + 1];
            if (!next || next.startsWith('#')) continue;
            const attrs = parseAttrList(lines[i]);
            variants.push({ url: new URL(next, masterUrl).href, bw: Number(attrs.BANDWIDTH || 0) });
            i++;
          }
          if (!variants.length) throw new Error('主播放列表缺少变体');
          variants.sort((a, b) => b.bw - a.bw);
          let lastVariantError: unknown;
          for (const variant of variants.slice(0, 3)) {
            try {
              const playlist = await requestOk(variant.url, { timeoutMs: 30_000, prefer: 'socks' });
              const pLines = playlist.body.toString('utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
              let mediaSeq = 0;
              let keyUri = '';
              let keyIv: Buffer | null = null;
              const segments: Array<{ url: string; seq: number; keyUri: string; iv: Buffer | null }> = [];
              for (const line of pLines) {
                if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSeq = Number(line.split(':')[1]) || 0;
                else if (line.startsWith('#EXT-X-KEY:')) {
                  const attrs = parseAttrList(line.slice('#EXT-X-KEY:'.length));
                  if (attrs.METHOD === 'NONE') { keyUri = ''; keyIv = null; }
                  else if (attrs.URI) {
                    keyUri = new URL(attrs.URI, variant.url).href;
                    keyIv = attrs.IV && /^0x[0-9a-fA-F]+$/.test(attrs.IV) ? Buffer.from(attrs.IV.slice(2).padStart(32, '0'), 'hex') : null;
                  }
                } else if (!line.startsWith('#')) {
                  segments.push({ url: new URL(line, variant.url).href, seq: mediaSeq + segments.length, keyUri, iv: keyIv });
                }
              }
              if (!segments.length) throw new Error('变体播放列表没有分片');
              const keys = new Map<string, Buffer>();
              const getKey = async (uri: string) => {
                if (!uri) return null;
                let key = keys.get(uri);
                if (!key) {
                  const res = await requestOk(uri, { timeoutMs: 30_000, prefer: 'socks' });
                  key = res.body.subarray(0, 16);
                  keys.set(uri, key);
                }
                return key;
              };
              const parts: Buffer[] = new Array(segments.length);
              const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 5));
              let cursor = 0;
              let failed: unknown = null;
              const worker = async () => {
                while (cursor < segments.length && !failed) {
                  const index = cursor++;
                  const seg = segments[index];
                  const res = await requestOk(seg.url, { timeoutMs: 60_000, prefer: 'socks' });
                  let data = res.body;
                  const key = await getKey(seg.keyUri);
                  if (key) {
                    const decrypted = decryptSegment(data, key, seg.iv || sequenceIv(seg.seq));
                    if (decrypted[0] === 0x47) data = decrypted;
                    else {
                      const alt = decryptSegment(res.body, key, key);
                      data = alt[0] === 0x47 ? alt : decrypted;
                    }
                  }
                  parts[index] = data;
                }
              };
              await Promise.all(Array.from({ length: concurrency }, () => worker().catch(error => { failed = error; })));
              if (failed) throw failed;
              const ts = Buffer.concat(parts);
              if (!ts.length || ts[0] !== 0x47) throw new Error('分片拼接结果不是有效的 MPEG-TS');
              const tmpDir = opts.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'interx-hls-'));
              fs.mkdirSync(tmpDir, { recursive: true });
              const base = `${safeLocalName(attempt.name)}-${Date.now()}`;
              const tsFile = path.join(tmpDir, `${base}.ts`);
              const mp4File = path.join(tmpDir, `${base}.mp4`);
              fs.writeFileSync(tsFile, ts);
              try {
                await runFfmpeg(['-y', '-loglevel', 'error', '-f', 'mpegts', '-i', tsFile, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', mp4File], 180_000);
              } catch {
                await runFfmpeg(['-y', '-loglevel', 'error', '-f', 'mpegts', '-i', tsFile, '-c', 'copy', '-movflags', '+faststart', mp4File], 180_000);
              }
              const out = fs.readFileSync(mp4File);
              try { fs.unlinkSync(tsFile); fs.unlinkSync(mp4File); } catch { /* ignore */ }
              if (out.length < 1024) throw new Error('转换后的视频为空');
              return out;
            } catch (error) { lastVariantError = error; }
          }
          throw lastVariantError instanceof Error ? lastVariantError : new Error(String(lastVariantError || '所有视频变体均下载失败'));
        } catch (error) {
          lastError = error;
          const status = Number((error as AnyMap)?.status);
          if (status === 401 || status === 403) continue; // refresh SDK token and retry once
          break;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || `视频 ${primaryName} 下载失败`));
  }

  function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = execFile(resolveFfmpeg(), args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, _stdout, stderr) => {
        if (error) reject(new Error(`ffmpeg 失败：${String(stderr || error.message).slice(0, 400)}`));
        else resolve();
      });
      child.on('error', reject);
    });
  }

  return { fetchBuffer, fetchJson, loadTables, downloadHls, rawRequest: (url: string, opts?: Parameters<typeof rawRequest>[1]) => rawRequest(url, opts) };
}

export type RemoteSource = ReturnType<typeof createRemoteSource>;
