import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import { createProxyConnection } from '../../../app/proxy-env.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { DEFAULT_SOCKS5, MANIFEST_URL, ORIGIN, RESOURCE_BASE } from './constants.ts';
import { unzipEntry } from './zip.ts';

export type AnyMap = { [key: string]: any };
export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

function withTimeout(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** Direct Node HTTPS/HTTP request through an explicit SOCKS5 proxy (remote DNS). */
function fetchViaProxy(url: string, timeoutMs: number, proxyUrl: string, headers: Record<string, string> = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(url);
    const proxyUrlObj = new URL(proxyUrl);
    const isHttps = targetUrl.protocol === 'https:';
    const { signal, clear } = withTimeout(timeoutMs);
    const port = Number(targetUrl.port) || (isHttps ? 443 : 80);
    const agent = new (isHttps ? https.Agent : http.Agent)({ keepAlive: false });
    const proxy = {
      kind: 'socks5',
      host: proxyUrlObj.hostname,
      port: Number(proxyUrlObj.port) || 1080,
      auth: proxyUrlObj.username ? { user: proxyUrlObj.username, pass: proxyUrlObj.password } : null,
    };
    agent.createConnection = createProxyConnection({
      proxy,
      target: { protocol: targetUrl.protocol, host: targetUrl.hostname, port, servername: targetUrl.hostname },
      signal,
    }) as any;
    const req = (isHttps ? https : http).request(targetUrl, {
      method: 'GET',
      agent,
      signal,
      headers: { ...headers, host: targetUrl.host, 'accept-encoding': 'identity' },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        clear();
        const status = res.statusCode || 0;
        if (status === 200 || status === 206) resolve(Buffer.concat(chunks));
        else reject(Object.assign(new Error(`HTTP ${status} for ${url}`), { status }));
      });
      res.on('error', err => { clear(); reject(err); });
    });
    req.on('error', err => { clear(); reject(err); });
    req.end();
  });
}

function cleanBgUrl(url: string): string {
  return url.replace(/[?&]\d+$/g, '');
}

/** Candidate URLs when a CDN asset 404s: try resources-test and mirror hosts. */
export function candidateUrls(url: string): string[] {
  const list = [url];
  const push = (u: string) => { if (u && !list.includes(u)) list.push(u); };
  if (url.includes('/resources/')) {
    const testUrl = url.replace('/resources/', '/resources-test/');
    push(testUrl);
    for (const host of ['isekai-x-resource.ingame.jp', 'isekai-x-cdn.ingame.jp']) {
      push(testUrl.replace(/https?:\/\/[^/]+/, `https://${host}`));
    }
    for (const host of ['isekai-x-cdn.ingame.jp', 'isekai-x-resource.ingame.jp']) {
      push(url.replace(/https?:\/\/[^/]+/, `https://${host}`));
    }
  }
  if (url.includes('/crc_res_sp/')) {
    const pathPart = url.slice(url.indexOf('/crc_res_sp/'));
    for (const base of [
      'https://isekai-x-resource.ingame.jp/resources',
      'https://isekai-x-cdn.ingame.jp/resources',
      'https://isekai.ingame.jp/resource',
    ]) push(`${base}${pathPart}`);
  }
  return list;
}

export function safeLocalName(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_');
}

export interface DownloadOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  preferDirect?: boolean;
}

export function createRemoteSource(fetchResource?: FetchFn) {
  const hostFetch: FetchFn = fetchResource || (fetchModuleResource as FetchFn);
  const socks = process.env.YUUSHAX_SOCKS5 || process.env.SOCKS5_PROXY || DEFAULT_SOCKS5;
  const memory = new Map<string, { at: number; data: unknown }>();

  function cached<T>(key: string, ttlMs: number): T | undefined {
    const hit = memory.get(key);
    if (!hit || Date.now() - hit.at > ttlMs) { memory.delete(key); return undefined; }
    return hit.data as T;
  }

  async function fetchBuffer(url: string, options: DownloadOptions = {}): Promise<Buffer> {
    const candidates = candidateUrls(url);
    const timeoutMs = options.timeoutMs ?? 60_000;
    let lastError: unknown;
    const useSocks = !options.preferDirect && !!socks && net.isIP(new URL(url).hostname) === 0;
    for (const candidate of candidates) {
      if (useSocks) {
        try {
          return await fetchViaProxy(candidate, timeoutMs, socks, options.headers);
        } catch (error) { lastError = error; }
      }
      const { signal, clear } = withTimeout(timeoutMs);
      try {
        const response = await hostFetch(cleanBgUrl(candidate), { signal, headers: options.headers });
        if (response.status !== 200 && response.status !== 206) {
          lastError = new Error(`HTTP ${response.status} for ${candidate}`);
          continue;
        }
        const ab = await response.arrayBuffer();
        if (!ab.byteLength) { lastError = new Error(`空响应 ${candidate}`); continue; }
        return Buffer.from(ab);
      } catch (error) { lastError = error; } finally { clear(); }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || `无法下载 ${url}`));
  }

  async function fetchJson<T = AnyMap>(url: string, options: DownloadOptions = {}): Promise<T> {
    const clean = url.split('?')[0];
    const key = `json:${clean}`;
    const hit = cached<T>(key, 10 * 60_000);
    if (hit !== undefined) return hit;
    const buf = await fetchBuffer(url, options);
    const data = JSON.parse(buf.toString('utf8')) as T;
    memory.set(key, { at: Date.now(), data });
    return data;
  }

  async function fetchZipJson(url: string): Promise<AnyMap> {
    const clean = url.split('?')[0];
    const key = `zip:${clean}`;
    const hit = cached<AnyMap>(key, 10 * 60_000);
    if (hit !== undefined) return hit;
    const buf = await fetchBuffer(url, { timeoutMs: 120_000 });
    const entry = unzipEntry(buf);
    const data = JSON.parse(entry.data.toString('utf8')) as AnyMap;
    memory.set(key, { at: Date.now(), data });
    return data;
  }

  /**
   * Read animation names and armature names from the leading JSON header of a
   * `.dbbin` binary via HTTP Range (falls back to skejsonPath JSON for third bundles).
   */
  async function peekModelAnimations(skeUrl: string, fallbackJsonUrl?: string): Promise<{ armature: string; animations: string[] }> {
    const key = `peek:${skeUrl}`;
    const hit = cached<{ armature: string; animations: string[] }>(key, 30 * 60_000);
    if (hit) return hit;
    try {
      const buf = await fetchBuffer(skeUrl, { timeoutMs: 30_000, headers: { Range: 'bytes=0-65535' } });
      if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'DBDT') {
        const slen = buf.readUInt32LE(8);
        let slice = buf;
        if (slice.length < 12 + slen) {
          const end = Math.min(slen + 12, 8 * 1024 * 1024) - 1;
          slice = await fetchBuffer(skeUrl, { timeoutMs: 45_000, headers: { Range: `bytes=0-${end}` } });
        }
        const header = JSON.parse(slice.subarray(12, 12 + slen).toString('utf8')) as AnyMap;
        const arms: AnyMap[] = Array.isArray(header.armature) ? header.armature : [];
        const armature = arms[0]?.name ? String(arms[0].name) : 'armatureName';
        const seen = new Set<string>();
        const animations: string[] = [];
        for (const arm of arms) {
          let list: AnyMap[] = [];
          if (Array.isArray(arm.animation)) list = arm.animation;
          else if (Array.isArray(header.animation)) list = header.animation;
          for (const a of list) {
            const name = String(a?.name || '');
            if (name && !seen.has(name)) { seen.add(name); animations.push(name); }
          }
        }
        if (animations.length) {
          const out = { armature, animations };
          memory.set(key, { at: Date.now(), data: out });
          return out;
        }
      }
    } catch { /* fall back to skejsonPath */ }
    if (fallbackJsonUrl) {
      try {
        const json = await fetchJson<AnyMap>(fallbackJsonUrl, { timeoutMs: 60_000 });
        const armature = json.armature?.[0]?.name || 'armatureName';
        const animations = Array.isArray(json.animation) ? json.animation.map((a: AnyMap) => String(a.name)) : [];
        const out = { armature, animations };
        memory.set(key, { at: Date.now(), data: out });
        return out;
      } catch { /* ignore */ }
    }
    return { armature: 'armatureName', animations: [] };
  }

  async function loadManifestVersion(): Promise<{ version: string; urls: string[] }> {
    const manifest = await fetchJson<AnyMap>(MANIFEST_URL);
    const hash = String(manifest?.verData2 || '1FBD439D043CA5FC24DD3EDB516D2DB8');
    return {
      version: hash,
      urls: [
        `${ORIGIN}/resource/verc.ios?v=${hash}`,
        `https://isekai-x-resource.ingame.jp/resource/verc.ios?v=${hash}`,
      ],
    };
  }

  async function loadGameData(forceRefresh = false): Promise<{ ver: AnyMap; config: AnyMap; version: string }> {
    if (forceRefresh) memory.clear();
    const { version, urls } = await loadManifestVersion();
    let ver: AnyMap | null = null;
    for (const u of urls) {
      try { ver = await fetchZipJson(u); break; } catch { /* try next mirror */ }
    }
    if (!ver) ver = await fetchZipJson(`${ORIGIN}/resource/verc.ios?v=${version}`);
    const cfgHash = ver?.variant_lan?.jp?.cfg?.['config.zz'];
    if (!cfgHash) throw new Error('ver.json 缺少 jp config.zz 哈希。');
    const cfgUrls = [
      `${RESOURCE_BASE}/variant_lan/jp/cfg/${cfgHash}.zz`,
      `https://isekai-x-resource.ingame.jp/resources/crc_res_sp/variant_lan/jp/cfg/${cfgHash}.zz`,
    ];
    let config: AnyMap | null = null;
    for (const u of cfgUrls) {
      try { config = await fetchZipJson(u); break; } catch { /* try next */ }
    }
    if (!config) throw new Error('无法下载 config.zz。');
    return { ver, config, version };
  }

  return { fetchBuffer, fetchJson, fetchZipJson, peekModelAnimations, loadGameData, loadManifestVersion };
}

export type RemoteSource = ReturnType<typeof createRemoteSource>;
