import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export const GAME_ID = 'dokyusei';
export const RESOURCE_VERSION = '770';
export const CDN_BASE = `https://dokyusei-aw.cdn.dmmgames.com/WebGL/${RESOURCE_VERSION}/`;
export const DEFAULT_PROXY = process.env.DOKYUSEI_PROXY || 'http://127.0.0.1:11080';
export const DEFAULT_DATA_ROOT = path.resolve(__dirname, '..', '..', '..', 'parsed-data', GAME_ID);

export interface Paths {
  root: string;
  libDir: string;
  storiesDir: string;
  metadataDir: string;
  stateDir: string;
  cacheDir: string;
  bundleCacheDir: string;
  scriptCacheDir: string;
  masterCacheDir: string;
  baseCacheDir: string;
  indexFile: string;
  metaCatalogFile: string;
  projectFile: string;
  statusFile: string;
  mediaIndexFile: string;
  manifestListFile: string;
}

export function resolvePaths(root = DEFAULT_DATA_ROOT): Paths {
  const r = path.resolve(root);
  const libDir = path.join(r, 'library');
  const cacheDir = path.join(r, 'cache');
  return {
    root: r,
    libDir,
    storiesDir: path.join(libDir, 'stories'),
    metadataDir: path.join(r, 'metadata'),
    stateDir: path.join(r, 'state'),
    cacheDir,
    bundleCacheDir: path.join(cacheDir, 'bundles'),
    scriptCacheDir: path.join(cacheDir, 'scripts'),
    masterCacheDir: path.join(cacheDir, 'master'),
    baseCacheDir: path.join(cacheDir, 'base'),
    indexFile: path.join(libDir, 'index.json'),
    metaCatalogFile: path.join(r, 'metadata', 'catalog.json'),
    projectFile: path.join(r, 'project.json'),
    statusFile: path.join(r, 'state', 'status.json'),
    mediaIndexFile: path.join(cacheDir, 'exported-media.json'),
    manifestListFile: path.join(cacheDir, 'manifest-bundles.json'),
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
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function writeSeedArchive(gameRoot: string, files: Record<string, unknown>): void {
  const gz = gzipSync(JSON.stringify({ version: 1, game: GAME_ID, files }), { level: 6 });
  const seedDir = path.join(gameRoot, 'seed');
  fs.mkdirSync(seedDir, { recursive: true });
  const target = path.join(seedDir, 'catalog.json.gz');
  fs.writeFileSync(`${target}.tmp`, gz);
  fs.renameSync(`${target}.tmp`, target);
}

export function safeKey(key: string): string {
  return String(key).replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 140) || 'item';
}

export function assetUrlPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}
