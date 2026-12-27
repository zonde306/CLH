import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectionScope, resUrl, RESOLVE_KINDS, type ResolveKind } from './constants.ts';
import { readJsonFile, writeJsonFile, writeBufferAtomic } from './fsutil.ts';
import { fetchBuffer, type AnyMap, type FetchFn } from './source.ts';
import { portraitRelFile, resolvePortrait, type StandsInfo } from './portrait.ts';

export interface ResolvedMedia {
  kind: string;
  file: string;
}

function badRequest(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

function sha16(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function safeResPath(u: string, extRe: RegExp, prefixes: string[]): string {
  const clean = String(u || '').trim();
  if (!clean || clean.length > 1024 || clean.includes('..') || clean.startsWith('/') || /^https?:/i.test(clean)) {
    throw badRequest('资源路径无效。');
  }
  if (!extRe.test(clean) || !prefixes.some(p => clean.startsWith(p))) {
    throw badRequest(`资源类型或目录不受支持：${clean.slice(0, 80)}`);
  }
  return clean;
}

function safeLibraryRel(rel: string): string {
  const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (!norm.startsWith('media/') || norm.startsWith('..') || norm.startsWith('/')) throw badRequest('非法本地资源路径。');
  return norm;
}

function libraryAbs(root: string, rel: string): string {
  const base = path.resolve(root, 'library');
  const abs = path.resolve(base, safeLibraryRel(rel));
  if (!abs.startsWith(base + path.sep)) throw badRequest('非法本地资源路径。');
  return abs;
}

export function targetRelForKind(kind: string, u: string): string {
  if (kind === 'portrait') return portraitRelFile(u);
  if (kind === 'icon') {
    if (!/^[A-Za-z0-9_]{1,48}$/.test(u)) throw badRequest('头像立绘标识无效。');
    return `media/icons/${u.toLowerCase()}.webp`;
  }
  if (kind === 'image') {
    const p = safeResPath(u, /\.webp$/i, ['bg/', 'chara/', 'movie/', 'effect/', 'frame/', 'ui/', 'adventure/']);
    return `media/images/${sha16(p)}.webp`;
  }
  if (kind === 'video') {
    const p = safeResPath(u, /\.mp4$/i, ['chara/', 'bg/', 'movie/', 'movie2/']);
    return `media/videos/${sha16(p)}.mp4`;
  }
  if (kind === 'audio') {
    const p = safeResPath(u, /\.mp3$/i, ['voice/', 'sound/']);
    return `media/audio/${sha16(p)}.mp3`;
  }
  throw badRequest(`不支持的资源类型：${kind}`);
}

let mapCache: { mtime: number; byFile: Map<string, { kind: string; u: string }> } | null = null;
let mapCacheFile = '';

export function loadAssetMap(root: string): Map<string, { kind: string; u: string }> {
  const file = path.join(root, 'metadata', 'asset-map.json');
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (mapCache && mapCacheFile === file && mapCache.mtime === mtime) return mapCache.byFile;
    const raw = readJsonFile<AnyMap>(file, {});
    const byFile = new Map<string, { kind: string; u: string }>();
    for (const [rel, entry] of Object.entries(raw.files || {})) {
      const e = entry as AnyMap;
      if (e && typeof e.kind === 'string' && typeof e.u === 'string') byFile.set(rel, { kind: e.kind, u: e.u });
    }
    mapCache = { mtime, byFile };
    mapCacheFile = file;
    return byFile;
  } catch {
    return new Map();
  }
}

const inflight = new Map<string, Promise<string>>();

async function downloadRawToLibrary(root: string, kind: string, u: string, rel: string, fetcher: FetchFn): Promise<void> {
  const abs = libraryAbs(root, rel);
  if (fs.existsSync(abs) && fs.statSync(abs).size > 64) return;
  let remoteRel = u;
  if (kind === 'icon') remoteRel = `chara/${u}/icon_m.webp`;
  const buf = await fetchBuffer(fetcher, resUrl(remoteRel), kind === 'video' ? 300_000 : 90_000, 3);
  if (buf.length <= 64) throw new Error(`资源内容为空：${u}`);
  writeBufferAtomic(abs, buf);
}

export async function resolveMedia(root: string, kind: string, u: string, fetchResource?: FetchFn, standsInfo?: StandsInfo): Promise<ResolvedMedia> {
  if (!RESOLVE_KINDS.includes(kind as ResolveKind)) throw badRequest(`不支持的资源类型：${kind}`);
  const fetcher: FetchFn | undefined = fetchResource;
  if (!fetcher) throw Object.assign(new Error('缺少资源下载通道。'), { status: 500 });
  const cleanU = String(u || '').trim();
  if (!cleanU || cleanU.length > 2048) throw badRequest('资源标识无效。');

  // Support u = local media/... path via asset-map reverse lookup (self-healing <img>).
  if (cleanU.startsWith('media/')) {
    const norm = safeLibraryRel(cleanU);
    const absLocal = libraryAbs(root, norm);
    if (fs.existsSync(absLocal) && fs.statSync(absLocal).size > 64) return { kind, file: norm };
    const mapped = loadAssetMap(root).get(norm);
    if (!mapped) throw Object.assign(new Error('本地文件尚未下载且无远程映射。'), { status: 404 });
    return resolveMedia(root, mapped.kind, mapped.u, fetcher, standsInfo);
  }

  const rel = targetRelForKind(kind, cleanU);
  const abs = libraryAbs(root, rel);
  if (fs.existsSync(abs) && fs.statSync(abs).size > 64) return { kind, file: rel };

  const key = `${path.resolve(root)}|${rel}`;
  const cur = inflight.get(key);
  if (cur) {
    await cur;
    return { kind, file: rel };
  }
  const task = (async () => {
    if (kind === 'portrait') await resolvePortrait(root, cleanU, fetcher, standsInfo);
    else await downloadRawToLibrary(root, kind, cleanU, rel, fetcher);
  })().then(() => rel).finally(() => inflight.delete(key));
  inflight.set(key, task);
  await task;
  return { kind, file: rel };
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'collect-status.json');
}

function fileCached(libRoot: string, rel: string): boolean {
  if (!rel || !rel.startsWith('media/')) return false;
  try {
    const p = path.join(libRoot, rel);
    return fs.existsSync(p) && fs.statSync(p).size > 64;
  } catch { return false; }
}

export function refreshDownloadFlags(root: string): AnyMap {
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJsonFile<AnyMap>(indexFile, {});
  if (!Array.isArray(index.characters)) return index;
  const libRoot = path.join(root, 'library');
  for (const ch of index.characters) {
    let total = 0, present = 0;
    const checkList = (list: AnyMap[]) => {
      for (const item of list || []) {
        if (!item.file || !item.file.startsWith('media/')) continue;
        const ok = fileCached(libRoot, item.file);
        item.downloaded = ok;
        total++; if (ok) present++;
      }
    };
    checkList(ch.portraits);
    checkList(ch.cg);
    checkList(ch.motions);
    checkList(ch.voices);
    ch.collected = total > 0 && present >= total * 0.95;
  }
  writeJsonFile(indexFile, index);
  return index;
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    runners.push((async () => {
      while (next < items.length) {
        const item = items[next++];
        await worker(item);
      }
    })());
  }
  await Promise.all(runners);
}

export interface CollectOptions {
  roles?: string[];
  scope?: string;
  fetchResource?: FetchFn;
  onProgress?: (patch: AnyMap) => void;
}

export async function collect(root: string, opts: CollectOptions): Promise<AnyMap> {
  const scope = collectionScope(opts.scope || 'all');
  const fetcher = opts.fetchResource;
  if (!fetcher) throw new Error('缺少下载通道。');
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJsonFile<AnyMap>(indexFile, { characters: [], stories: [] });
  const characters: AnyMap[] = Array.isArray(index.characters) ? index.characters : [];
  const roles = opts.roles && opts.roles.length ? opts.roles : ['all'];
  const selected = roles.includes('all') ? characters : characters.filter(c => roles.includes(c.id));

  type Task = { kind: string; u: string; bucket: 'portraits' | 'cg' | 'motions' | 'voices' };
  const tasks: Task[] = [];
  const seen = new Set<string>();
  const pushTask = (kind: string, u: string, bucket: Task['bucket']) => {
    const k = `${kind}|${u}`;
    if (seen.has(k)) return;
    seen.add(k);
    tasks.push({ kind, u, bucket });
  };

  for (const ch of selected) {
    if (scope === 'all' || scope === 'portraits') {
      if (ch.iconU) pushTask('icon', ch.iconU, 'portraits');
      for (const p of ch.portraits || []) {
        if (p.u) pushTask('portrait', p.u, 'portraits');
        if (p.iconU) pushTask('icon', p.iconU, 'portraits');
      }
    }
    if (scope === 'all' || scope === 'cg') {
      for (const c of ch.cg || []) if (c.u) pushTask('image', c.u, 'cg');
    }
    if (scope === 'all' || scope === 'motions') {
      for (const m of ch.motions || []) {
        if (m.u) pushTask('video', m.u, 'motions');
        for (const s of m.sources || []) if (s.u) pushTask('video', s.u, 'motions');
      }
    }
    if (scope === 'all' || scope === 'voices') {
      for (const v of ch.voices || []) {
        if (v.u) pushTask('audio', v.u, 'voices');
      }
    }
  }

  const status: AnyMap = {
    state: 'running', phase: scope, scope, roles,
    targets: tasks.length, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [],
    started: new Date().toISOString(), pid: process.pid,
  };
  writeJsonFile(statusPath(root), status);
  opts.onProgress?.({ ...status });
  let lastPersist = 0;

  const runOne = async (t: Task) => {
    const rel = targetRelForKind(t.kind, t.u);
    const already = fileCached(path.join(root, 'library'), rel);
    try {
      await resolveMedia(root, t.kind, t.u, fetcher);
      if (already) status.skipped++; else status.saved++;
    } catch (error) {
      status.failed++;
      if (status.errors.length < 30) status.errors.push(`${t.u}: ${error instanceof Error ? error.message : String(error)}`);
    }
    status.checked++;
    if (Date.now() - lastPersist > 1000) {
      lastPersist = Date.now();
      writeJsonFile(statusPath(root), status);
      opts.onProgress?.({ ...status });
    }
  };

  await mapLimit(tasks, scope === 'all' || scope === 'portraits' ? 4 : 8, runOne);

  const finalIndex = refreshDownloadFlags(root);
  void finalIndex;
  const finalState: AnyMap = {
    ...status,
    state: status.failed === 0 ? 'ready' : (status.saved > 0 || status.skipped > 0 ? 'partial' : 'failed'),
    phase: 'done',
    finished: new Date().toISOString(),
  };
  writeJsonFile(statusPath(root), finalState);
  opts.onProgress?.(finalState);
  return finalState;
}
