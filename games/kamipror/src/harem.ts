/** On-demand harem bundle resolution and CDN URL media caching (server-side). */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildKsdBundle } from './ksd.ts';
import { buildFilmManifest } from './film.ts';
import { cdnGet, localLibraryFile, writeJson, readJson } from './source.ts';
import { STATIC_SCEN } from './ks.ts';

export interface HaremDescriptor {
  version: 1;
  mode: 'ksd' | 'film';
  bundle?: string;
  manifest?: string;
  dir6: string;
  filmFormat?: 2;
}

const assetMaps = new Map<string, Map<string, string>>();
const dirtyMaps = new Set<string>();
let flushTimer: NodeJS.Timeout | null = null;

function getAssetMap(root: string): Map<string, string> {
  let m = assetMaps.get(root);
  if (!m) {
    const data = readJson(path.join(root, 'metadata/asset-map.json'), {});
    m = new Map<string, string>(Object.entries(data || {}));
    assetMaps.set(root, m);
  }
  return m;
}

function scheduleFlush(root: string) {
  dirtyMaps.add(root);
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushAssetMaps();
    }, 3000);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }
}

export function flushAssetMaps() {
  for (const root of dirtyMaps) {
    const m = assetMaps.get(root);
    if (m) {
      const obj: Record<string, string> = {};
      for (const [k, v] of m) obj[k] = v;
      writeJson(path.join(root, 'metadata/asset-map.json'), obj);
    }
  }
  dirtyMaps.clear();
}

function extFromUrl(url: string): string {
  try {
    const p = new URL(url).pathname;
    const m = p.match(/\.(png|jpe?g|gif|webp|mp3|ogg|wav)$/i);
    if (m) return '.' + m[1].toLowerCase().replace('jpeg', 'jpg');
  } catch { /* ignore */ }
  return '.bin';
}

export function cachedUrlRel(root: string, url: string): string | null {
  const m = getAssetMap(root);
  const rel = m.get(url);
  if (rel && fs.existsSync(localLibraryFile(root, rel))) return rel;
  return null;
}

/** Download a CDN media URL into library/media/files/ (or return cached local path). Returns library-relative path. */
export async function ensureUrlMedia(root: string, fetchResource: any, url: string): Promise<string | null> {
  if (!url || typeof url !== 'string' || !url.startsWith('https://')) return null;
  const u = new URL(url);
  if (u.hostname !== 'static-r.kamihimeproject.net' && u.hostname !== 'r.kamihimeproject.net') return null;

  const existing = cachedUrlRel(root, url);
  if (existing) return existing;

  const hash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 24);
  const rel = `media/files/${hash}${extFromUrl(url)}`;
  const dest = localLibraryFile(root, rel);
  if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
    const res = await cdnGet(fetchResource, url, { retries: 4, timeoutMs: 90000 });
    if (res.status !== 200 || !res.buf.length) return null;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, res.buf);
    fs.renameSync(tmp, dest);
  }
  const m = getAssetMap(root);
  m.set(url, rel);
  scheduleFlush(root);
  return rel;
}

export function haremRelDir(dir6: string): string {
  if (!/^[0-9a-f]{3}\/[0-9a-f]{3}\/[0-9a-f]{40,64}$/.test(dir6)) throw new Error(`dir6 格式无效：${dir6}`);
  return `media/harem/${crypto.createHash('sha256').update(dir6).digest('hex').slice(0, 16)}`;
}

/** Resolve a harem scenario dir6 to a local KSD bundle or classic film manifest, caching on disk. */
export async function resolveHarem(root: string, fetchResource: any, dir6: string, opts: { force?: boolean } = {}): Promise<HaremDescriptor> {
  const relDir = haremRelDir(dir6);
  const absDir = localLibraryFile(root, relDir);
  const descFile = path.join(absDir, 'descriptor.json');

  const cached = readJson(descFile, null) as (HaremDescriptor & { filmFormat?: number }) | null;
  if (!opts.force && cached?.version === 1) {
    if (cached.mode === 'ksd' && cached.bundle && fs.existsSync(localLibraryFile(root, cached.bundle))) return cached;
    if (cached.mode === 'film' && cached.filmFormat === 2 && cached.manifest && fs.existsSync(localLibraryFile(root, cached.manifest))) return cached;
  }

  // Upgrade pre-fix film manifests without re-checking/downloading gameData.ksd.
  if (cached?.mode === 'film' && cached.version === 1) {
    const filmRes0 = await cdnGet(fetchResource, `${STATIC_SCEN}/${dir6}/scenario.json`, { retries: 2, timeoutMs: 30000 });
    if (filmRes0.status === 200 && filmRes0.buf.length) {
      const manifest = buildFilmManifest(filmRes0.buf.toString('utf8'), dir6);
      const manifestRel = `${relDir}/manifest.json`;
      writeJson(localLibraryFile(root, manifestRel), manifest);
      const desc: HaremDescriptor = { version: 1, mode: 'film', manifest: manifestRel, dir6, filmFormat: 2 };
      writeJson(descFile, desc);
      return desc;
    }
  }

  // Try Harem 2.0 KSD bundle first (anonymous CDN).
  const ksdUrl = `${STATIC_SCEN}/${dir6}/gameData.ksd`;
  const ksdRes = await cdnGet(fetchResource, ksdUrl, { retries: 2, timeoutMs: 90000 });
  if (ksdRes.status === 200 && ksdRes.buf.length > 2000) {
    try {
      const bundle = await buildKsdBundle(ksdRes.buf, absDir, relDir);
      if (bundle && Array.isArray(bundle.steps)) {
        const desc: HaremDescriptor = { version: 1, mode: 'ksd', bundle: `${relDir}/bundle.json`, dir6 };
        writeJson(descFile, desc);
        return desc;
      }
    } catch (error) {
      console.warn('[kamipror] KSD 解码失败，尝试经典胶片模式：', (error as Error)?.message || error);
    }
  }

  // Fallback to classic film scenario.json.
  const filmRes = await cdnGet(fetchResource, `${STATIC_SCEN}/${dir6}/scenario.json`, { retries: 3, timeoutMs: 30000 });
  if (filmRes.status !== 200 || !filmRes.buf.length) {
    throw new Error(`场景资源不可用（KSD 与 scenario.json 请求失败，HTTP ${ksdRes.status}/${filmRes.status}）。`);
  }
  const manifest = buildFilmManifest(filmRes.buf.toString('utf8'), dir6);
  const manifestRel = `${relDir}/manifest.json`;
  writeJson(localLibraryFile(root, manifestRel), manifest);
  const desc: HaremDescriptor = { version: 1, mode: 'film', manifest: manifestRel, dir6, filmFormat: 2 };
  writeJson(descFile, desc);
  return desc;
}
