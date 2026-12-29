import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

export const GAME_ID = 'demoinn';
export const DEFAULT_DATA_ROOT = path.resolve(__dirname, '..', '..', '..', 'parsed-data', GAME_ID);

// CloudFront production CDN (binary asset bundles, anonymous)
export const CDN_BASES = [
  'https://d3ap9jbf2y87n5.cloudfront.net/di/wegl/dmm/StreamingAssets/Assetbundle/WebGL/',
  'https://m4assetDMM.s3-ap-northeast-1.amazonaws.com/di/wegl/dmm/StreamingAssets/Assetbundle/WebGL/',
];
// Public origin directory (newer text tables + anonymous directory listing)
export const ORIGIN_BUNDLES =
  'https://apigamedemoninspector.click/di/wegl/dmm/StreamingAssets/Assetbundle/WebGL/';
export const ORIGIN_BUNDLES_ALT =
  'https://axgameartimyth.com/di/wegl/dmm/StreamingAssets/Assetbundle/WebGL/';

export interface Paths {
  root: string;
  libDir: string;
  libraryDir: string;
  storiesDir: string;
  metadataDir: string;
  stateDir: string;
  cacheDir: string;
  bundleCacheDir: string;
  indexFile: string;
  metaCatalogFile: string;
  projectFile: string;
  statusFile: string;
  seedDir: string;
}

export function resolvePaths(root = DEFAULT_DATA_ROOT): Paths {
  const r = path.resolve(root);
  const libDir = path.join(r, 'library');
  return {
    root: r,
    libDir,
    libraryDir: libDir,
    storiesDir: path.join(libDir, 'stories'),
    metadataDir: path.join(r, 'metadata'),
    stateDir: path.join(r, 'state'),
    cacheDir: path.join(r, 'cache'),
    bundleCacheDir: path.join(r, 'cache', 'bundles'),
    indexFile: path.join(libDir, 'index.json'),
    metaCatalogFile: path.join(r, 'metadata', 'catalog.json'),
    projectFile: path.join(r, 'project.json'),
    statusFile: path.join(r, 'state', 'status.json'),
    seedDir: path.join(r, 'seed'),
  };
}

export function readJson<T>(file: string, fallback?: T): T {
  if (!fs.existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw new Error(`缺少文件：${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function writeSeedArchive(root: string, files: Record<string, unknown>): void {
  const gz = gzipSync(JSON.stringify({ version: 1, game: GAME_ID, files }), { level: 6 });
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, 'catalog.json.gz');
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, target);
}

export function readBundledSeed<T>(name: string): T {
  const file = path.resolve(__dirname, '..', 'seed', name);
  const raw = fs.readFileSync(file);
  return JSON.parse(name.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')) as T;
}

export function safeKey(key: string): string {
  return String(key).replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 120) || 'item';
}

export async function fetchBytes(url: string, timeoutMs = 120000): Promise<Buffer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}
