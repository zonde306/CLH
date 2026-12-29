import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { createProxyConnection } from '../../../app/proxy-env.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { DEFAULT_SOCKS5, defaultPackageUrls, defaultRawPackageUrls } from './constants.ts';

export type AnyMap = { [key: string]: any };
export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export interface RawResponse { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; }

function bodyBuffer(body: Buffer | string | null | undefined): Buffer | null {
  if (body == null) return null;
  return Buffer.isBuffer(body) ? body : Buffer.from(body);
}

function socksProxyConfig(proxyUrl: string) {
  const parsed = new URL(proxyUrl);
  return {
    kind: 'socks5' as const,
    host: parsed.hostname,
    port: Number(parsed.port) || 1080,
    auth: parsed.username ? { user: decodeURIComponent(parsed.username), pass: decodeURIComponent(parsed.password) } : null,
  };
}

function socksAgent(url: string, timeoutMs: number): any {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const proxyUrl = socksUrl();
  if (!proxyUrl) return false;
  const target = { protocol: u.protocol, host: u.hostname, port: Number(u.port) || (isHttps ? 443 : 80), servername: u.hostname };
  const agent = new (isHttps ? https.Agent : http.Agent)({ keepAlive: false });
  agent.createConnection = createProxyConnection({
    proxy: socksProxyConfig(proxyUrl), target, signal: AbortSignal.timeout(timeoutMs),
  }) as any;
  return agent;
}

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
  const proxyUrl = opts.proxyUrl !== undefined ? opts.proxyUrl : socksUrl();
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(url); } catch { reject(new Error(`无效 URL：${url}`)); return; }
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers: Record<string, string | number> = { 'user-agent': UA, 'accept-encoding': 'identity', ...(opts.headers || {}) };
    const bodyBuf = bodyBuffer(opts.body);
    if (bodyBuf) headers['content-length'] = bodyBuf.length;
    let agent: any = false;
    if (proxyUrl) agent = socksAgent(u.href, timeoutMs);
    const reqOpts: https.RequestOptions = { method, headers: headers as any, agent, timeout: timeoutMs };
    const req = mod.request(u, reqOpts, res => {
      const status = res.statusCode || 0;
      const chunks: Buffer[] = [];
      const location = res.headers.location;
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (status >= 300 && status < 400 && location && redirects > 0) {
          rawRequest(new URL(location, u).href, { ...opts, redirects: redirects - 1 }).then(resolve, reject);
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

export interface RawVideoEntry { path: string; hash: string; size: number; crc: string; }

interface Cursor { p: number; }

function u16(b: Buffer, c: Cursor): number { const v = b.readUInt16LE(c.p); c.p += 2; return v; }
function u32(b: Buffer, c: Cursor): number { const v = b.readUInt32LE(c.p); c.p += 4; return v; }
function u64(b: Buffer, c: Cursor): number { const v = Number(b.readBigUInt64LE(c.p)); c.p += 8; return v; }
function u16Str(b: Buffer, c: Cursor): string { const n = u16(b, c); const s = b.toString('utf8', c.p, c.p + n); c.p += n; return s; }

/** Parse YooAsset RawPackage .bytes manifest (OOY 2.3.1 RawFileBuildPipeline layout, byte-exact). */
export function parseRawPackageManifest(buf: Buffer): RawVideoEntry[] {
  const c: Cursor = { p: 4 };
  u16Str(buf, c); // FileVersion ('2.3.1')
  c.p += 11;
  for (let i = 0; i < 4; i++) u16Str(buf, c); // BuildPipeline, PackageName, PackageVersion, PackageNote
  const assetCount = u32(buf, c);
  const assets: Array<{ path: string; bundleId: number }> = [];
  for (let i = 0; i < assetCount; i++) {
    u16(buf, c); // Address length (0)
    const path = u16Str(buf, c);
    u32(buf, c);
    const bundleId = u32(buf, c);
    u16(buf, c);
    assets.push({ path, bundleId });
  }
  const bundleCount = u32(buf, c);
  const bundles: Array<{ hash: string; crc: string; size: number }> = [];
  for (let i = 0; i < bundleCount; i++) {
    u16Str(buf, c); // BundleName (assets_gamedata_video_*.mp4)
    u32(buf, c);
    const hash = u16Str(buf, c);
    const crc = u16Str(buf, c);
    const size = u64(buf, c);
    c.p += 5;
    bundles.push({ hash, crc, size });
  }
  const out: RawVideoEntry[] = [];
  for (let i = 0; i < Math.min(assets.length, bundles.length); i++) {
    const b = bundles[i];
    out.push({ path: assets[i].path, hash: b.hash, size: b.size, crc: b.crc });
  }
  return out;
}

/** Parse DefaultPackage .bytes binary manifest (OOY 2.3.1 BuiltinBuildPipeline layout, byte-exact). */
export function parseDefaultPackageManifest(buf: Buffer): AnyMap {
  const head = buf.toString('utf8', 0, Math.min(buf.length, 32)).trim();
  if (head.startsWith('{')) return JSON.parse(buf.toString('utf8'));
  let p = 0;
  const need = (n: number) => { if (p + n > buf.length) throw new Error('清单数据提前结束'); };
  const u8 = () => { need(1); return buf[p++]; };
  const u16 = () => { need(2); const v = buf.readUInt16LE(p); p += 2; return v; };
  const u32 = () => { need(4); const v = buf.readUInt32LE(p); p += 4; return v; };
  const i64 = () => { need(8); const v = Number(buf.readBigInt64LE(p)); p += 8; return v; };
  const str = () => { const n = u16(); need(n); const s = buf.toString('utf8', p, p + n); p += n; return s; };
  const strArr = () => { const n = u16(); const a: string[] = []; for (let i = 0; i < n; i++) a.push(str()); return a; };
  const intArr = () => { const n = u16(); const a: number[] = []; for (let i = 0; i < n; i++) a.push(u32()); return a; };

  const magic = buf.toString('latin1', 0, 3);
  if (magic !== 'OOY') throw new Error(`未知清单头：${magic}`);
  p = 3;
  const flagByte = u8();
  const fileVersion = str();
  p += 11; // 4 bool/enum flags + 7 reserved bytes after FileVersion string
  const buildPipeline = str();
  const packageName = str();
  const packageVersion = str();
  const packageNote = str();
  void flagByte;

  const assetCount = u32();
  const AssetList: AnyMap[] = [];
  for (let i = 0; i < assetCount; i++) {
    const Address = str();
    const AssetPath = str();
    const AssetGUID = str();
    const AssetTags = strArr();
    const BundleID = u32();
    const DependBundleIDs = intArr();
    AssetList.push({ Address, AssetPath, AssetGUID, AssetTags, BundleID, DependBundleIDs });
  }

  const bundleCount = u32();
  const BundleList: AnyMap[] = [];
  for (let i = 0; i < bundleCount; i++) {
    const BundleName = str();
    const UnityCRC = u32();
    const FileHash = str();
    const FileCRC = str();
    const FileSize = i64();
    const Encrypted = Boolean(u8());
    const Tags = strArr();
    const DependBundleIDs = intArr();
    BundleList.push({ BundleName, UnityCRC, FileHash, FileCRC, FileSize, Encrypted, Tags, DependBundleIDs });
  }
  return {
    FileVersion: fileVersion, PackageName: packageName, PackageVersion: packageVersion,
    PackageNote: packageNote, BuildPipeline: buildPipeline, AssetList, BundleList,
  };
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

export function socksUrl(): string {
  const raw = process.env.RENKAKOUKI_SOCKS5 || process.env.SOCKS5_PROXY || DEFAULT_SOCKS5 || '';
  if (!raw || raw === 'off' || raw === 'direct') return '';
  if (/^socks5:\/\//i.test(raw)) return raw;
  return `socks5://${raw.replace(/^\w+:\/\//, '')}`;
}

export interface DefaultManifest {
  version: string;
  manifest: AnyMap;
  assetByPath: Map<string, AnyMap>;
  assetByLowerPath: Map<string, AnyMap>;
  bundleById: Map<number, AnyMap>;
}

export interface RemoteSource {
  fetchBuffer(url: string, opts?: { timeoutMs?: number; retries?: number; headers?: Record<string, string> }): Promise<Buffer>;
  fetchText(url: string, opts?: { timeoutMs?: number; retries?: number }): Promise<string>;
  downloadToFile(url: string, dest: string, opts?: { size?: number; retries?: number }): Promise<void>;
  fetchDefaultManifest(forceRefresh?: boolean): Promise<DefaultManifest>;
  fetchRawVideos(forceRefresh?: boolean): Promise<{ version: string; videos: RawVideoEntry[] }>;
}

export function createRemoteSource(_fetchResource?: FetchFn): RemoteSource {
  const cacheDir = path.join(os.tmpdir(), 'renkakouki-cache');
  const manifestCacheFile = path.join(cacheDir, 'default-manifest.json');
  const rawCacheFile = path.join(cacheDir, 'raw-videos.json');

  async function fetchBuffer(url: string, opts: { timeoutMs?: number; retries?: number; headers?: Record<string, string> } = {}): Promise<Buffer> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const retries = opts.retries ?? 4;
    let lastErr: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const r = await rawRequest(url, { headers: opts.headers, timeoutMs, proxyUrl: socksUrl() || null });
        if (r.status >= 200 && r.status < 300) return r.body;
        lastErr = new Error(`HTTP ${r.status} for ${url}`);
      } catch (err) { lastErr = err; }
      await sleep(500 * Math.pow(1.6, attempt));
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async function fetchText(url: string, opts: { timeoutMs?: number; retries?: number } = {}): Promise<string> {
    return (await fetchBuffer(url, opts)).toString('utf8').trim();
  }

  function downloadOnce(url: string, tmp: string, expectedSize: number | undefined, startOffset: number): Promise<void> {
    const timeoutMs = 120_000;
    return new Promise<void>((resolve, reject) => {
      const u = new URL(url);
      const isHttps = u.protocol === 'https:';
      const mod = isHttps ? https : http;
      const headers: Record<string, string> = { 'user-agent': UA, 'accept-encoding': 'identity' };
      if (startOffset > 0) headers.Range = `bytes=${startOffset}-`;
      const agent = socksAgent(url, timeoutMs);
      const req = mod.request(u, { method: 'GET', headers: headers as any, agent, timeout: timeoutMs }, res => {
        const status = res.statusCode || 0;
        if (status === 416) { res.resume(); resolve(); return; }
        if (status < 200 || status >= 300) { res.resume(); reject(new Error(`HTTP ${status} downloading ${url}`)); return; }
        const append = startOffset > 0 && status === 206;
        const ws = fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' });
        let written = append ? startOffset : 0;
        res.on('data', (chunk: Buffer) => { written += chunk.length; });
        res.pipe(ws);
        ws.on('finish', () => {
          ws.close(err => {
            if (err) { reject(err); return; }
            if (expectedSize != null && written !== expectedSize) { reject(new Error(`大小不匹配 ${written} != ${expectedSize}`)); return; }
            resolve();
          });
        });
        ws.on('error', reject);
        res.on('error', err => { ws.destroy(); reject(err); });
      });
      req.on('timeout', () => req.destroy(new Error(`下载超时 ${url}`)));
      req.on('error', reject);
      req.end();
    });
  }

  async function downloadToFile(url: string, dest: string, opts: { size?: number; retries?: number } = {}): Promise<void> {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) {
      const st = fs.statSync(dest);
      if (opts.size == null || st.size === opts.size) return;
      fs.unlinkSync(dest);
    }
    const tmp = `${dest}.part`;
    const retries = opts.retries ?? 6;
    let lastErr: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        let existing = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
        if (opts.size != null && existing > opts.size) { fs.unlinkSync(tmp); existing = 0; }
        await downloadOnce(url, tmp, opts.size, existing);
        fs.renameSync(tmp, dest);
        return;
      } catch (err) { lastErr = err; await sleep(600 * (attempt + 1)); }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async function fetchDefaultManifest(forceRefresh = false): Promise<DefaultManifest> {
    const version = await fetchText(defaultPackageUrls('x').versionUrl);
    let manifest: AnyMap | null = null;
    if (!forceRefresh && fs.existsSync(manifestCacheFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(manifestCacheFile, 'utf8'));
        if (cached.version === version && Array.isArray(cached.manifest?.AssetList)) manifest = cached.manifest;
      } catch { /* ignore */ }
    }
    if (!manifest) {
      const raw = await fetchBuffer(defaultPackageUrls(version).manifestUrl, { retries: 5, timeoutMs: 90_000 });
      manifest = parseDefaultPackageManifest(raw);
      writeAtomicFileSync(manifestCacheFile, JSON.stringify({ version, manifest }));
    }
    const manifestObj = manifest as AnyMap;
    const assetByPath = new Map<string, AnyMap>();
    const assetByLowerPath = new Map<string, AnyMap>();
    const bundleById = new Map<number, AnyMap>();
    (manifestObj.BundleList || []).forEach((b: AnyMap, i: number) => bundleById.set(i, b));
    for (const a of manifestObj.AssetList || []) {
      assetByPath.set(a.AssetPath, a);
      assetByLowerPath.set(String(a.AssetPath).toLowerCase(), a);
    }
    return { version, manifest: manifestObj, assetByPath, bundleById, assetByLowerPath };
  }

  async function fetchRawVideos(forceRefresh = false) {
    const version = await fetchText(defaultRawPackageUrls('x').versionUrl);
    if (!forceRefresh && fs.existsSync(rawCacheFile)) {
      try {
        const c = JSON.parse(fs.readFileSync(rawCacheFile, 'utf8'));
        if (c.version === version && Array.isArray(c.videos) && c.videos.length) return c as { version: string; videos: RawVideoEntry[] };
      } catch { /* ignore */ }
    }
    const raw = await fetchBuffer(defaultRawPackageUrls(version).manifestUrl);
    const videos = parseRawPackageManifest(raw);
    writeAtomicFileSync(rawCacheFile, JSON.stringify({ version, videos }));
    return { version, videos };
  }

  return { fetchBuffer, fetchText, downloadToFile, fetchDefaultManifest, fetchRawVideos };
}
