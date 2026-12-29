import crypto from 'node:crypto';
import path from 'node:path';

export const GAME_ID = 'thesinphantom';
export const CDN_BASE = 'https://d20y12gip9twnd.cloudfront.net/m5gameassetDMM/Prod/';
export const VERSION_BUNDLE_HASH = '1D330B2007429978055B6EF9BBB58A15';
export const VERSION_MANIFEST_URL = `${CDN_BASE}AssetBundles/WebGL/${VERSION_BUNDLE_HASH}.ab`;

export function bundleFileHash(abName: string): string {
  return crypto.createHash('md5').update(`WebGL${abName}`, 'utf8').digest('hex').toUpperCase();
}

export function bundleUrl(abName: string): string {
  return `${CDN_BASE}AssetBundles/WebGL/${bundleFileHash(abName)}.ab`;
}

export interface BundleMeta {
  hash?: string;
  fileSizeInMB?: number;
  dependencies?: string[];
  rawChecksum?: string;
}

export interface RemoteManifest {
  version?: number;
  assetBundleMetadatas: Record<string, BundleMeta>;
}

export function decodeVersionManifest(raw: Uint8Array | Buffer): RemoteManifest {
  const out = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw[i] ^ (i % 63);
  const json = JSON.parse(out.toString('utf8')) as RemoteManifest;
  if (!json || typeof json.assetBundleMetadatas !== 'object') throw new Error('无效的远程包清单');
  return json;
}

export function safeKey(input: string): string {
  return String(input || '').toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'item';
}

export function paths(root: string) {
  const stateDir = path.join(root, 'state');
  const libraryDir = path.join(root, 'library');
  return {
    stateDir,
    libraryDir,
    bundleCacheDir: path.join(root, 'cache', 'bundles'),
    statusFile: path.join(stateDir, 'status.json'),
    manifestCache: path.join(stateDir, 'online_version.json'),
    assetIndexCache: path.join(stateDir, 'asset-index.json'),
    mediaMapFile: path.join(stateDir, 'media-map.json'),
    indexFile: path.join(libraryDir, 'index.json'),
    storiesDir: path.join(libraryDir, 'stories'),
    metaCatalogFile: path.join(root, 'metadata', 'catalog.json'),
  };
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    const fs = require('node:fs');
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  const fs = require('node:fs') as typeof import('node:fs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

export function seedPath(...parts: string[]): string {
  return path.resolve(__dirname, '..', 'seed', ...parts);
}
