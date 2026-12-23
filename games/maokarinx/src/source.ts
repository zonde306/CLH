import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const CDN_ORIGIN = 'https://assets.karinchan-rpg.com';
export const WEB_ROOT = `${CDN_ORIGIN}/webgl`;
export const VALID_SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'];

export function readJson<T = any>(file: string, fallback: T | undefined = undefined as any): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { if (fallback !== undefined) return fallback; throw new Error(`无法读取 ${file}`); }
}

export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function safeName(value: string, fallback = 'item') {
  const clean = String(value || '').replace(/[^0-9A-Za-z_.-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  return clean.slice(0, 120) || fallback;
}

export function safeId(value: string) {
  return String(value || '').replace(/[^0-9A-Za-z_.-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 160) || 'item';
}

export async function resolveVersion(fetchResource: any, fallback = ''): Promise<string> {
  try {
    const response = await fetchResource(`${WEB_ROOT}/index.html`, { signal: AbortSignal.timeout(30000) });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    const match = /buildUrl\s*=\s*["']([^/"']+)\//.exec(html) || /["']([0-9][0-9A-Za-z_.-]+)\/TemplateData\//.exec(html);
    if (match && /^[0-9A-Za-z_.-]+$/.test(match[1])) return match[1];
  } catch (error) {
    if (!fallback) throw error;
  }
  if (fallback) return fallback;
  throw new Error('无法读取游戏资源版本。');
}

export function catalogUrl(version: string) {
  return `${WEB_ROOT}/${encodeURIComponent(version)}/StreamingAssets/aa/catalog.json`;
}

export function bundleUrl(version: string, bundle: string) {
  return `${WEB_ROOT}/${encodeURIComponent(version)}/StreamingAssets/aa/WebGL/${encodeURIComponent(bundle)}`;
}

export function bundleCacheFile(root: string, url: string) {
  return path.join(root, 'cache/bundles', createHash('sha256').update(url).digest('hex') + '.bundle');
}

export interface AssetRef { key: string; bundle: string; type?: string }

/**
 * Parses an Addressables catalog.json into key -> bundle metadata.
 * The catalog stores its key/bucket/entry tables as base64-encoded binary blobs.
 */
export function parseAddressablesCatalog(catalog: any): Map<string, AssetRef> {
  const b64 = (value: string) => Buffer.from(String(value || ''), 'base64');
  const keyData = b64(catalog.m_KeyDataString);
  const bucketData = b64(catalog.m_BucketDataString);
  const entryData = b64(catalog.m_EntryDataString);
  const internal: string[] = Array.isArray(catalog.m_InternalIds) ? catalog.m_InternalIds : [];
  const providers: string[] = Array.isArray(catalog.m_ProviderIds) ? catalog.m_ProviderIds : [];
  const resourceTypes: any[] = Array.isArray(catalog.m_resourceTypes) ? catalog.m_resourceTypes : [];

  let pos = 4;
  const keyCount = keyData.readInt32LE(0);
  const keys: { offset: number; value: string }[] = [];
  for (let i = 0; i < keyCount && pos < keyData.length; i += 1) {
    const offset = pos;
    const type = keyData[pos]; pos += 1;
    let value = '';
    if (type === 0 || type === 6 || type === 7) {
      const length = keyData.readUInt32LE(pos); pos += 4;
      value = keyData.subarray(pos, pos + length).toString('utf8'); pos += length;
    } else if (type === 1) {
      const length = keyData.readUInt32LE(pos); pos += 4;
      value = keyData.subarray(pos, pos + length * 2).toString('utf16le'); pos += length * 2;
    } else if (type === 2) {
      value = String(keyData.readUInt16LE(pos)); pos += 2;
    } else if (type === 3 || type === 4) {
      value = String(keyData.readInt32LE(pos)); pos += 4;
    } else if (type === 5) {
      value = keyData.subarray(pos, pos + 16).toString('hex'); pos += 16;
    } else {
      break;
    }
    keys.push({ offset, value });
  }

  const buckets = new Map<number, number[]>();
  const bucketCount = bucketData.readInt32LE(0);
  pos = 4;
  for (let i = 0; i < bucketCount; i += 1) {
    const keyOffset = bucketData.readInt32LE(pos); pos += 4;
    const entryCount = bucketData.readInt32LE(pos); pos += 4;
    const entries: number[] = [];
    for (let j = 0; j < entryCount; j += 1) { entries.push(bucketData.readInt32LE(pos)); pos += 4; }
    buckets.set(keyOffset, entries);
  }

  const entryCount = entryData.readInt32LE(0);
  const entries: number[][] = [];
  for (let i = 0; i < entryCount; i += 1) {
    const at = 4 + 28 * i;
    if (at + 28 > entryData.length) break;
    entries.push([
      entryData.readInt32LE(at), entryData.readInt32LE(at + 4), entryData.readInt32LE(at + 8),
      entryData.readInt32LE(at + 12), entryData.readInt32LE(at + 16), entryData.readInt32LE(at + 20),
      entryData.readInt32LE(at + 24)
    ]);
  }

  const map = new Map<string, AssetRef>();
  for (const { offset, value } of keys) {
    for (const entryIndex of buckets.get(offset) || []) {
      const entry = entries[entryIndex];
      if (!entry) continue;
      const provider = providers[entry[1]] || '';
      let bundle = '';
      if (provider.endsWith('BundledAssetProvider')) bundle = (internal[entry[2]] || '').split('/').pop() || '';
      else if (provider.endsWith('AssetBundleProvider')) bundle = (internal[entry[0]] || '').split('/').pop() || '';
      if (!bundle) continue;
      const type = resourceTypes[entry[6]]?.m_ClassName || '';
      const previous = map.get(value);
      if (!previous || (previous.type !== 'UnityEngine.Texture2D' && type === 'UnityEngine.Texture2D')) {
        map.set(value, { key: value, bundle, type });
      }
    }
  }
  return map;
}

export async function fetchBundleBytes(root: string, url: string, fetchResource: any, maxBytes = 256 * 1024 * 1024) {
  const cache = bundleCacheFile(root, url);
  if (fs.existsSync(cache)) return { file: cache, bytes: fs.statSync(cache).size, cached: true };
  const response = await fetchResource(url, { signal: AbortSignal.timeout(180000) });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error('资源超过大小限制。');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  writeAtomicFileSync(cache, bytes);
  return { file: cache, bytes: bytes.length, cached: false };
}

export async function downloadBundles(root: string, items: { key: string; url: string }[], { fetchResource, concurrency = 4, onProgress }: any = {}) {
  const unique = [...new Map(items.map(item => [item.url, item])).values()];
  const result: { key: string; url: string; file?: string; bytes?: number; cached?: boolean; error?: string }[] = [];
  let cursor = 0, done = 0;
  const worker = async () => {
    while (cursor < unique.length) {
      const item = unique[cursor++];
      try {
        const fetched = await fetchBundleBytes(root, item.url, fetchResource);
        result.push({ ...item, ...fetched });
      } catch (error: any) {
        result.push({ ...item, error: error?.message || String(error) });
      }
      done += 1;
      onProgress?.({ done, total: unique.length });
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), unique.length || 1) }, () => worker()));
  const byUrl = new Map(result.map(item => [item.url, item]));
  return { results: unique.map(item => items.find(candidate => candidate.url === item.url) ? byUrl.get(item.url)! : byUrl.get(item.url)!), byUrl };
}
