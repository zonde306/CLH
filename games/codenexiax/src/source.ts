import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import {
  DEFAULT_CDN_ROOT, DEFAULT_RESOURCE_VERSION, VERSION_API_URL,
  configuredProxy, bundleFileName, bundleUrlFromRoot,
  AVGBG_ASSET, AVGC_IMAGE_ASSET, BIG_CG_ASSET, ICON_ASSET,
} from './config.ts';
import { CodenexiaManifest, parseYooManifest } from './manifest.ts';
import { parseGameTable, type TableRow } from './tables.ts';
import { runUnity } from './unity.ts';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface SourceOptions {
  root: string;
  fetchResource?: FetchLike;
  proxyUrl?: string | null;
  versionApiUrl?: string;
  cdnRoot?: string;
}

export interface BundleEntry { md5: string; size: number }

export interface MapsData {
  manifestName: string;
  packageVersion: string;
  cdnRoot: string;
  bundles: Record<string, BundleEntry>;
  assetBundle: Record<string, string>;
}

export interface ResolvedSpine {
  kind: 'spine';
  u: string;
  skel: string;
  atlas: string;
  root: string;
  skelName: string;
  pages: string[];
}

export interface ResolvedFile {
  kind: 'image' | 'audio';
  u: string;
  file: string;
  assetPath?: string;
}

export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function readJsonFile<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function connectTunnel(proxyUrl: string, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  const p = new URL(proxyUrl);
  if (!p.protocol.startsWith('http')) throw new Error('仅支持 HTTP(S) 代理地址：' + proxyUrl);
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: p.hostname, port: Number(p.port || 80) });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('代理 CONNECT 超时')); }, Math.min(timeoutMs, 15000));
    let settled = false;
    sock.once('connect', () => {
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      if (settled) return;
      buf = Buffer.concat([buf, chunk]);
      const i = buf.indexOf('\r\n\r\n');
      if (i === -1) return;
      settled = true;
      clearTimeout(timer);
      sock.off('data', onData);
      const status = buf.subarray(0, i).toString('latin1');
      if (!/^HTTP\/1\.[01] 200\b/.test(status)) {
        sock.destroy();
        reject(new Error('CONNECT 被拒：' + status.split('\r\n')[0]));
        return;
      }
      resolve(sock);
    };
    sock.on('data', onData);
    sock.once('error', err => { clearTimeout(timer); if (!settled) { settled = true; reject(err); } });
  });
}

async function directProxyBuffer(url: URL, proxyUrl: string | null, timeoutMs: number): Promise<Buffer> {
  let socket: net.Socket | null = null;
  if (proxyUrl) {
    socket = await connectTunnel(proxyUrl, url.hostname, Number(url.port) || 443, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = socket;
    const finish = (err: Error | null, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) { try { sock?.destroy(); } catch { /* ignore */ } reject(err); }
      else resolve(buf || Buffer.alloc(0));
    };
    const timer = setTimeout(() => finish(new Error('请求超时：' + url.href)), timeoutMs);
    let agent: http.Agent | https.Agent;
    if (sock) {
      const secure = tls.connect({ socket: sock, servername: url.hostname, rejectUnauthorized: true });
      secure.once('error', err => finish(err));
      agent = new http.Agent({ keepAlive: false });
      agent.createConnection = () => secure;
    } else {
      agent = url.protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    }
    const mod = sock || url.protocol === 'https:' ? http : https;
    const req = mod.request(url, { method: 'GET', agent, headers: { 'accept-encoding': 'identity' } }, res => {
      const code = res.statusCode || 0;
      if (code < 200 || code >= 300) {
        res.resume();
        finish(new Error(`HTTP ${code} for ${url.href}`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (c: Buffer) => {
        chunks.push(Buffer.from(c));
        total += c.length;
        if (total > 256 * 1024 * 1024) { res.destroy(); finish(new Error('下载超过大小上限')); }
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (!buf.length) finish(new Error('下载内容为空：' + url.href));
        else finish(null, buf);
      });
      res.on('error', err => finish(err));
    });
    req.on('error', err => finish(err));
  });
}

function curlFetchBuffer(url: string, proxyUrl: string | null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), `cx-dl-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`);
    const args = ['--connect-timeout', '15', '--max-time', '300', '--retry', '2', '--retry-delay', '1', '-sS', '-o', tmp, '-w', '%{http_code}'];
    if (proxyUrl) args.push('-x', proxyUrl);
    else args.push('--noproxy', '*');
    args.push(url);
    const child = execFile('curl.exe', args, { windowsHide: true, timeout: 320000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const code = String(stdout || '').trim();
      let buf: Buffer | null = null;
      try {
        if (fs.existsSync(tmp)) buf = fs.readFileSync(tmp);
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      } finally {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      if (!err && code.startsWith('2') && buf && buf.length) resolve(buf);
      else reject(new Error(`curl 失败 HTTP ${code || 'ERR'}: ${(err ? err.message : '').slice(0, 120)}`));
    });
    child.on('error', err => reject(err));
  });
}

export async function fetchBinaryBuffer(
  url: string,
  fetchResource: FetchLike,
  proxyUrl: string | null,
  hasCustomFetch: boolean,
): Promise<Buffer> {
  const errors: string[] = [];
  const tryInjected = async () => {
    const res = await fetchResource(url, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('空响应 ' + url);
    return buf;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 500 * 2 ** (attempt - 1)));
    if (hasCustomFetch) {
      try { return await tryInjected(); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      try {
        const res = await fetchModuleResource(url, { signal: AbortSignal.timeout(120000) });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length) return buf;
        }
      } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
    } else {
      // 生产路径首选 curl.exe（大文件 TLS/超时稳定），代理失败再退直连 curl（CDN 无 IP 限制）、CONNECT 隧道与宿主 fetch
      try { return await curlFetchBuffer(url, proxyUrl); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      if (proxyUrl) {
        try { return await curlFetchBuffer(url, null); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      }
      try { return await directProxyBuffer(new URL(url), proxyUrl, 180000); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      try {
        const res = await fetchModuleResource(url, { signal: AbortSignal.timeout(120000) });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length) return buf;
        }
      } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
    }
  }
  throw new Error(`下载失败（已重试）：${url} — ${errors.slice(-3).join(' | ')}`);
}

export function normalizeSpineStem(u: string): string {
  let s = String(u || '').trim();
  if (s.endsWith('.bundle')) s = s.slice(0, -7);
  if (s.startsWith('figure:')) s = 'figure_' + s.slice(7);
  if (s.startsWith('avgcg:')) s = 'avgcg_' + s.slice(6);
  if (s.startsWith('share_assets_arts_spines_')) return s;
  if (s.startsWith('figure_')) return `share_assets_arts_spines_figure_${s.slice(7)}`;
  if (s.startsWith('avgcg_')) return `share_assets_arts_spines_avgcg_${s.slice(6)}`;
  return s;
}

export function shortSpineTag(u: string): string {
  const stem = normalizeSpineStem(u);
  return stem.replace(/^share_assets_arts_spines_/, '').replace(/[^0-9A-Za-z_-]/g, '_');
}

function safeAudioClipKey(u: string): { assetPath: string; clipName: string } {
  let s = String(u || '').trim();
  if (s.startsWith('Assets/')) {
    const base = path.posix.basename(s);
    return { assetPath: s, clipName: base.replace(/\.[^.]+$/, '') };
  }
  if (/^AVG00\d$/.test(s) || /^(GameBgm|GameBgm01|GameBgm02|Event01|Stage\d+|MiniGame01)$/.test(s)) {
    return { assetPath: `Assets/GameMain/Media/${s}.mp3`, clipName: s };
  }
  if (s.startsWith('CharacterVoice/')) {
    const id = s.slice('CharacterVoice/'.length);
    return { assetPath: `Assets/GameMain/Media/${s}.ogg`, clipName: id };
  }
  if (/^\d{7}$/.test(s)) {
    return { assetPath: `Assets/GameMain/Media/CharacterVoice/${s}.ogg`, clipName: s };
  }
  // AVG1003001 等环境/喘息循环音、Finish/Sound01 等一次性 SE
  return { assetPath: `Assets/GameMain/Media/${s}.ogg`, clipName: s };
}

export class CodenexiaSource {
  readonly root: string;
  readonly fetchResource: FetchLike;
  readonly hasCustomFetch: boolean;
  readonly proxyUrl: string | null;
  readonly versionApiUrl: string;
  readonly fallbackCdnRoot: string;

  private manifest: CodenexiaManifest | null = null;
  private maps: MapsData | null = null;
  private bundleInflight = new Map<string, Promise<string>>();
  private mediaInflight = new Map<string, Promise<unknown>>();
  private tableCache = new Map<string, TableRow[]>();
  private i2Ja: Record<string, string> | null = null;
  private i2Zh: Record<string, string> | null = null;
  private tablesReady = false;

  constructor(opts: SourceOptions) {
    this.root = path.resolve(opts.root);
    this.fetchResource = opts.fetchResource || fetchModuleResource;
    this.hasCustomFetch = !!opts.fetchResource && opts.fetchResource !== fetchModuleResource;
    this.proxyUrl = opts.proxyUrl !== undefined ? opts.proxyUrl : configuredProxy();
    this.versionApiUrl = opts.versionApiUrl || VERSION_API_URL;
    this.fallbackCdnRoot = opts.cdnRoot || DEFAULT_CDN_ROOT;
  }

  private p(...parts: string[]): string { return path.join(this.root, ...parts); }

  async fetchVersionInfo(): Promise<{ packageVersion: string; cdnRoot: string }> {
    try {
      let json: { data?: { resourceVersion?: string; cdnUrl?: string } } | null = null;
      if (this.hasCustomFetch) {
        const res = await this.fetchResource(this.versionApiUrl, { signal: AbortSignal.timeout(30000) });
        if (res.ok) json = await res.json() as typeof json;
      } else {
        const buf = await directProxyBuffer(new URL(this.versionApiUrl), this.proxyUrl, 30000)
          .catch(() => directProxyBuffer(new URL(this.versionApiUrl), null, 30000));
        json = JSON.parse(buf.toString('utf8')) as typeof json;
      }
      const pv = json?.data?.resourceVersion;
      const cdn = json?.data?.cdnUrl;
      if (pv) return { packageVersion: pv, cdnRoot: cdn || this.fallbackCdnRoot };
    } catch { /* 使用回退版本 */ }
    const cachedPv = this.maps?.packageVersion || DEFAULT_RESOURCE_VERSION;
    return { packageVersion: cachedPv, cdnRoot: this.maps?.cdnRoot || this.fallbackCdnRoot };
  }

  async loadManifest(forceVersionCheck = false): Promise<CodenexiaManifest> {
    if (this.manifest && !forceVersionCheck) return this.manifest;
    const cacheFile = this.p('cache', 'manifest.bytes');
    if (!forceVersionCheck && fs.existsSync(cacheFile)) {
      try {
        const m = new CodenexiaManifest(parseYooManifest(fs.readFileSync(cacheFile)));
        if (m.bundleCount > 100) { this.manifest = m; this.maps = this.buildMapsFromManifest(m); this.persistMaps(); return m; }
      } catch { /* 重新下载 */ }
    }
    const ver = await this.fetchVersionInfo();
    const manifestName = `DefaultPackage_${ver.packageVersion}.bytes`;
    const url = `${ver.cdnRoot.replace(/\/+$/, '')}/Release/WebGL/${manifestName}`;
    const buf = await fetchBinaryBuffer(url, this.fetchResource, this.proxyUrl, this.hasCustomFetch);
    const parsed = parseYooManifest(buf);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, buf);
    this.manifest = new CodenexiaManifest(parsed);
    this.maps = this.buildMapsFromManifest(this.manifest);
    this.persistMaps();
    return this.manifest;
  }

  private buildMapsFromManifest(m: CodenexiaManifest): MapsData {
    const bundles: Record<string, BundleEntry> = {};
    for (const b of m.parsed.bundles) bundles[b.stem] = { md5: b.md5, size: b.size };
    const assetBundle: Record<string, string> = {};
    for (const a of m.parsed.assets) {
      const b = m.parsed.bundles[a.bi];
      if (b) assetBundle[a.path] = b.stem;
    }
    return {
      manifestName: `DefaultPackage_${m.packageVersion}.bytes`,
      packageVersion: m.packageVersion,
      cdnRoot: this.fallbackCdnRoot,
      bundles,
      assetBundle,
    };
  }

  private persistMaps(): void {
    if (this.maps) writeJsonAtomic(this.p('metadata', 'maps.json'), this.maps);
  }

  /** 懒解析只需要 maps.json（种子已内置），不必下载 manifest.bytes。 */
  async ensureMaps(): Promise<MapsData> {
    if (this.maps) return this.maps;
    const disk = readJsonFile<MapsData>(this.p('metadata', 'maps.json'));
    if (disk && disk.bundles && Object.keys(disk.bundles).length > 100) {
      this.maps = disk;
      return disk;
    }
    await this.loadManifest(false);
    return this.maps!;
  }

  bundleUrl(stem: string, maps: MapsData): string {
    const clean = stem.endsWith('.bundle') ? stem.slice(0, -7) : stem;
    const b = maps.bundles[clean];
    if (!b) throw new Error('清单中未找到资源包：' + stem);
    return bundleUrlFromRoot(maps.cdnRoot, clean, b.md5);
  }

  async ensureBundle(stem: string): Promise<string> {
    const clean = stem.endsWith('.bundle') ? stem.slice(0, -7) : stem;
    if (!/^[A-Za-z0-9_-]+$/.test(clean)) throw new Error('非法资源包名：' + stem);
    const maps = await this.ensureMaps();
    const entry = maps.bundles[clean];
    if (!entry) throw new Error('未找到资源包映射：' + clean);

    const dir = this.p('cache', 'bundles');
    const file = path.join(dir, `${clean}.bundle`);
    if (fs.existsSync(file)) {
      const st = fs.statSync(file);
      if (st.size > 64 && (!entry.size || st.size === entry.size)) {
        const fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(7);
        fs.readSync(fd, head, 0, 7, 0);
        fs.closeSync(fd);
        if (head.toString('latin1') === 'UnityFS') return file;
      }
    }
    const inflight = this.bundleInflight.get(clean);
    if (inflight) return inflight;

    const job = (async () => {
      const url = this.bundleUrl(clean, maps);
      const buf = await fetchBinaryBuffer(url, this.fetchResource, this.proxyUrl, this.hasCustomFetch);
      if (buf.subarray(0, 7).toString('latin1') !== 'UnityFS') {
        throw new Error(`资源包不是 UnityFS（可能已被清理或 CDN 变更）：${clean}`);
      }
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.part`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
      return file;
    })();
    this.bundleInflight.set(clean, job);
    try { return await job; } finally { this.bundleInflight.delete(clean); }
  }

  private bundleForAssetPath(maps: MapsData, assetPath: string): string {
    const direct = maps.assetBundle[assetPath];
    if (direct) return direct;
    const lower = assetPath.toLowerCase();
    for (const k of Object.keys(maps.assetBundle)) {
      if (k.toLowerCase() === lower) return maps.assetBundle[k];
    }
    throw new Error('未找到资产对应的资源包：' + assetPath);
  }

  private dedupeMedia<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.mediaInflight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const p = fn();
    this.mediaInflight.set(key, p);
    p.finally(() => { if (this.mediaInflight.get(key) === p) this.mediaInflight.delete(key); }).catch(() => {});
    return p;
  }

  async resolveSpine(u: string): Promise<ResolvedSpine> {
    const stem = normalizeSpineStem(u);
    const tag = shortSpineTag(stem);
    return this.dedupeMedia(`spine:${tag}`, async () => {
      const outDir = this.p('library', 'media', 'spine', tag);
      const marker = readJsonFile<{ skel: string; atlas: string; skelName?: string; pages?: string[] }>(path.join(outDir, '_done.json'));
      if (marker?.skel && marker?.atlas && fs.existsSync(path.join(outDir, marker.skel)) && fs.existsSync(path.join(outDir, marker.atlas))) {
        return {
          kind: 'spine', u: stem,
          skel: `media/spine/${tag}/${marker.skel}`,
          atlas: `media/spine/${tag}/${marker.atlas}`,
          root: `media/spine/${tag}/`,
          skelName: marker.skelName || tag,
          pages: marker.pages || [],
        };
      }
      const bundle = await this.ensureBundle(stem);
      const res = await runUnity<SpineExportResult>(this.root, { op: 'spine', bundle, outDir });
      if (!res || !res.skel || !res.atlas) throw new Error('Spine 解包失败：' + u);
      return {
        kind: 'spine', u: stem,
        skel: `media/spine/${tag}/${res.skel}`,
        atlas: `media/spine/${tag}/${res.atlas}`,
        root: `media/spine/${tag}/`,
        skelName: res.skelName || tag,
        pages: res.pages || [],
      };
    });
  }

  async resolveImage(u: string): Promise<ResolvedFile> {
    const assetPath = this.imageAssetPath(u);
    const tag = imageTagForAsset(assetPath);
    const relFile = `media/image/${tag}.png`;
    return this.dedupeMedia(`image:${tag}`, async () => {
      const absOut = this.p('library', relFile);
      if (fs.existsSync(absOut) && fs.statSync(absOut).size > 0) {
        return { kind: 'image', u, file: relFile, assetPath };
      }
      const maps = await this.ensureMaps();
      const stem = this.bundleForAssetPath(maps, assetPath);
      const bundle = await this.ensureBundle(stem);
      const texName = path.posix.basename(assetPath).replace(/\.png$/i, '');
      const outDir = this.p('library', 'media', 'image');
      await runUnity(this.root, { op: 'image', bundle, names: [texName], outDir, outNames: { [texName]: tag } });
      if (!fs.existsSync(absOut)) throw new Error('图片导出失败：' + u);
      return { kind: 'image', u, file: relFile, assetPath };
    });
  }

  imageAssetPath(u: string): string {
    const s = String(u || '').trim();
    if (s.startsWith('Assets/')) return s;
    if (s.startsWith('icon:')) return ICON_ASSET(s.slice(5));
    if (s.startsWith('avgbg:')) return AVGBG_ASSET(s.slice(6));
    if (s.startsWith('bigcg:')) return BIG_CG_ASSET(s.slice(6));
    if (s.startsWith('avgc:')) return AVGC_IMAGE_ASSET(s.slice(5));
    // 纯 ID 的常用猜测：优先在 maps 中匹配存在的资源路径
    if (/^\d{3}[ab]$/.test(s)) return AVGBG_ASSET(s);
    return s;
  }

  async resolveAudio(u: string): Promise<ResolvedFile> {
    const { assetPath, clipName } = safeAudioClipKey(u);
    const tag = safeAudioFileBase(clipName, assetPath);
    return this.dedupeMedia(`audio:${tag}`, async () => {
      const outDir = this.p('library', 'media', 'audio');
      const maps = await this.ensureMaps();
      let stem: string;
      try { stem = this.bundleForAssetPath(maps, assetPath); }
      catch {
        // 语音/SE 若 assetBundle 未直接列出（或扩展名差异），回退到已知公共音频包
        if (clipName.startsWith('AVG1') || clipName.startsWith('AVG2') || ['Sound01', 'Sound02', 'Sound03', 'Finish'].includes(clipName)) {
          stem = 'assets_gamemain_media';
        } else if (/^\d{7}$/.test(clipName)) {
          stem = 'assets_gamemain_media_charactervoice';
        } else throw new Error('未找到音频资源：' + u);
      }
      const cached = findExistingAudio(outDir, tag);
      if (cached) return { kind: 'audio', u, file: `media/audio/${cached}`, assetPath };
      const bundle = await this.ensureBundle(stem);
      const res = await runUnity<AudioExportResult>(this.root, { op: 'audio', bundle, names: [clipName], outDir });
      let found = findExistingAudio(outDir, tag);
      if (!found && res?.files) {
        for (const [, fname] of Object.entries(res.files)) {
          if (fname && fs.existsSync(path.join(outDir, fname))) {
            const target = `${tag}${path.extname(fname)}`;
            fs.renameSync(path.join(outDir, fname), path.join(outDir, target));
            found = target;
            break;
          }
        }
      }
      if (!found) throw new Error('音频解包未产出文件：' + u);
      return { kind: 'audio', u, file: `media/audio/${found}`, assetPath };
    });
  }

  async ensureTables(): Promise<boolean> {
    if (this.tablesReady) return true;
    const cacheDir = this.p('cache', 'tables');
    const doneMarker = path.join(cacheDir, '_done.json');
    const cachedOk = fs.existsSync(doneMarker) && fs.existsSync(path.join(cacheDir, 'AVGStory.csv')) && fs.existsSync(path.join(cacheDir, 'i2-ja.json'));
    if (!cachedOk) {
      const bundle = await this.ensureBundle('assets_gamemain_datatables');
      await runUnity(this.root, { op: 'tables', bundle, cacheDir });
      writeJsonAtomic(doneMarker, { ok: true, time: Date.now() });
    }
    this.tableCache.clear();
    this.i2Ja = readJsonFile<Record<string, string>>(path.join(cacheDir, 'i2-ja.json')) || {};
    this.i2Zh = readJsonFile<Record<string, string>>(path.join(cacheDir, 'i2-zh.json')) || {};
    this.tablesReady = true;
    return true;
  }

  table(name: string): TableRow[] {
    if (this.tableCache.has(name)) return this.tableCache.get(name)!;
    const file = this.p('cache', 'tables', `${name}.csv`);
    if (!fs.existsSync(file)) throw new Error('数据表未缓存：' + name);
    const rows = parseGameTable(fs.readFileSync(file, 'utf8'));
    this.tableCache.set(name, rows);
    return rows;
  }

  i2(key: string, fallback = ''): string {
    if (!key) return fallback;
    return this.i2Ja?.[key] || this.i2Zh?.[key] || fallback;
  }

  /** 供打包 seed 使用：导出当前 maps 数据。 */
  exportMapsSync(): MapsData | null {
    return this.maps || readJsonFile<MapsData>(this.p('metadata', 'maps.json'));
  }
}

interface SpineExportResult { skel?: string; atlas?: string; skelName?: string; pages?: string[] }
interface AudioExportResult { files?: Record<string, string> }

function safeAudioFileBase(clipName: string, assetPath: string): string {
  const clean = clipName.replace(/[^0-9A-Za-z_-]/g, '_');
  if (clean) return clean;
  return path.posix.basename(assetPath).replace(/\.[^.]+$/, '').replace(/[^0-9A-Za-z_-]/g, '_') || 'audio';
}

function findExistingAudio(dir: string, tag: string): string | null {
  for (const ext of ['.m4a', '.ogg', '.wav', '.mp3']) {
    const f = `${tag}${ext}`;
    if (fs.existsSync(path.join(dir, f))) return f;
  }
  return null;
}

function imageTagForAsset(assetPath: string): string {
  const base = path.posix.basename(assetPath).replace(/\.png$/i, '').replace(/[^0-9A-Za-z_-]/g, '_');
  if (assetPath.includes('/AVGBG/')) return `bg_${base}`;
  if (assetPath.includes('/FriendShipBigSprites/')) return `cg_${base}`;
  if (assetPath.includes('/AVGCG/')) return `avgc_${base}`;
  if (assetPath.includes('/Icon/Character/')) return `icon_${base}`;
  return `img_${base}`;
}

export { bundleFileName };
