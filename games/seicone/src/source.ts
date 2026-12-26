import https from 'node:https';
import http from 'node:http';
import { createProxyConnection } from '../../../app/proxy-env.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { DEFAULT_SOCKS5, ORIGIN, RESOURCE_BASE, THIRD_HOST } from './constants.ts';
import { unzipEntry } from './zip.ts';

export type AnyMap = { [key: string]: any };
export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

function withTimeout(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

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

/** Candidate URLs when a CDN asset 404s or fails: swap third-scene origin dirs, strip/try mirrors. */
export function candidateUrls(url: string): string[] {
  const list: string[] = [];
  const push = (u: string) => { if (u && !list.includes(u)) list.push(u); };
  push(url);
  // R18 external scenes: unreleased heroes live under resources-test/ while prod heroes live under resources/.
  if (url.includes('/resources/')) {
    push(url.replace('/resources/', '/resources-test/'));
  } else if (url.includes('/resources-test/')) {
    push(url.replace('/resources-test/', '/resources/'));
  }
  // Mirror hosts for third scenes.
  if (url.includes(THIRD_HOST)) {
    for (const host of ['https://isekai-x-resource.ingame.jp']) {
      const alt = url.replace(THIRD_HOST, host);
      push(alt);
      if (alt.includes('/resources/')) push(alt.replace('/resources/', '/resources-test/'));
      if (alt.includes('/resources-test/')) push(alt.replace('/resources-test/', '/resources/'));
    }
  }
  // Strip cache-busting query for plain CDN files (config.zz?v=... also works without query).
  if (/\?v=[0-9a-f]{6,}$/i.test(url)) {
    const bare = url.replace(/\?v=[0-9a-f]+$/i, '');
    push(bare);
  }
  return list;
}

export function safeLocalName(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_');
}

export interface DownloadOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  preferProxy?: boolean;
}

export function createRemoteSource(fetchResource?: FetchFn) {
  const hostFetch: FetchFn = fetchResource || (fetchModuleResource as FetchFn);
  const socks = process.env.SEICONE_SOCKS5 || process.env.SOCKS5_PROXY || DEFAULT_SOCKS5;
  const memory = new Map<string, { at: number; data: unknown }>();

  function cached<T>(key: string, ttlMs: number): T | undefined {
    const hit = memory.get(key);
    if (!hit || Date.now() - hit.at > ttlMs) { memory.delete(key); return undefined; }
    return hit.data as T;
  }

  async function fetchBuffer(url: string, options: DownloadOptions = {}): Promise<Buffer> {
    const candidates = candidateUrls(url);
    const timeoutMs = options.timeoutMs ?? 90_000;
    const headers = options.headers || {};
    let lastError: unknown;
    const socksFirst = Boolean(options.preferProxy && socks);
    const tryProxy = async (u: string, timeout: number) => {
      if (!socks) throw new Error('未配置 SOCKS5 代理');
      return fetchViaProxy(u, timeout, socks, headers);
    };

    if (socksFirst) {
      for (const candidate of candidates) {
        try { return await tryProxy(candidate, timeoutMs); } catch (error) { lastError = error; }
      }
    }

    // Direct CDN fetch first (fast enough and works without local proxy), supports Range.
    for (const candidate of candidates) {
      const { signal, clear } = withTimeout(timeoutMs);
      try {
        const response = await hostFetch(candidate, { signal, headers });
        if (response.status !== 200 && response.status !== 206) {
          lastError = Object.assign(new Error(`HTTP ${response.status} for ${candidate}`), { status: response.status });
          try { await response.body?.cancel(); } catch { /* ignore */ }
          // On clean 404 immediately try next candidate URL.
          continue;
        }
        const ab = await response.arrayBuffer();
        if (!ab.byteLength) { lastError = new Error(`空响应 ${candidate}`); continue; }
        return Buffer.from(ab);
      } catch (error) {
        lastError = error;
      } finally {
        clear();
      }
    }

    if (!socksFirst && socks) {
      for (const candidate of candidates) {
        try { return await tryProxy(candidate, Math.max(timeoutMs, 120_000)); } catch (error) { lastError = error; }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || `无法下载 ${url}`));
  }

  async function fetchJson<T = AnyMap>(url: string, options: DownloadOptions = {}): Promise<T> {
    const clean = url.split('?')[0];
    const key = `json:${clean}`;
    const hit = cached<T>(key, 10 * 60_000);
    if (hit !== undefined && !options.headers) return hit;
    const buf = await fetchBuffer(url, options);
    const text = buf.toString('utf8').replace(/^﻿/, '');
    const data = JSON.parse(text) as T;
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
    const data = JSON.parse(entry.data.toString('utf8').replace(/^﻿/, '')) as AnyMap;
    memory.set(key, { at: Date.now(), data });
    return data;
  }

  async function peekModelAnimations(skeUrl: string, fallbackJsonUrl?: string): Promise<{ armature: string; animations: string[] }> {
    const key = `peek:${skeUrl}`;
    const hit = cached<{ armature: string; animations: string[] }>(key, 30 * 60_000);
    if (hit) return hit;
    try {
      const buf = await fetchBuffer(skeUrl, { timeoutMs: 40_000, headers: { Range: 'bytes=0-98304' } });
      if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'DBDT') {
        const slen = buf.readUInt32LE(8);
        let slice = buf;
        if (slice.length < 12 + slen) {
          const end = Math.min(slen + 12, 8 * 1024 * 1024) - 1;
          slice = await fetchBuffer(skeUrl, { timeoutMs: 60_000, headers: { Range: `bytes=0-${end}` } });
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
    } catch { /* fall back to skejson */ }
    if (fallbackJsonUrl) {
      try {
        const json = await fetchJson<AnyMap>(fallbackJsonUrl, { timeoutMs: 60_000 });
        const armature = json.armature?.[0]?.name || 'armatureName';
        let animations: string[] = [];
        if (Array.isArray(json.armature?.[0]?.animation)) animations = json.armature[0].animation.map((a: AnyMap) => String(a.name));
        else if (Array.isArray(json.animation)) animations = json.animation.map((a: AnyMap) => String(a.name));
        const out = { armature, animations };
        memory.set(key, { at: Date.now(), data: out });
        return out;
      } catch { /* ignore */ }
    }
    return { armature: 'armatureName', animations: [] };
  }

  async function loadGameData(forceRefresh = false): Promise<{ ver: AnyMap; config: AnyMap; defaultRes: AnyMap; version: string }> {
    if (forceRefresh) memory.clear();
    const version = String(Date.now());
    const ver = await fetchZipJson(`${RESOURCE_BASE}/verc.ios?v=${version}`);
    const cfgHash = ver?.variant_lan?.jp?.cfg?.['config.zz'];
    const cfgUrl = cfgHash
      ? `${RESOURCE_BASE}/variant_lan/jp/cfg/config.zz?v=${cfgHash}`
      : `${RESOURCE_BASE}/variant_lan/jp/cfg/config.zz`;
    const config = await fetchZipJson(cfgUrl);
    const defaultRes = await fetchJson<AnyMap>(`${RESOURCE_BASE}/default.res.json`, { timeoutMs: 90_000 });
    return { ver, config, defaultRes, version: cfgHash || version };
  }

  return { fetchBuffer, fetchJson, fetchZipJson, peekModelAnimations, loadGameData };
}

export type RemoteSource = ReturnType<typeof createRemoteSource>;
export { ORIGIN };
