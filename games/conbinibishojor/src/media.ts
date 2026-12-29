import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { mapsPath, statusPath } from './config.ts';
import { ensureBundle, bundleCachePath, readJson, writeJsonAtomic } from './source.ts';
import { runWorker } from './unity.ts';

export interface SpineUiEntry {
  bundle: string;
  initialSkinName?: string;
  startingAnimation?: string;
}

export interface ClipMapEntry {
  bundle: string;
  clip: string;
  container?: string;
  stem?: string;
  outRel?: string;
}

export interface ImageMapEntry {
  bundle: string;
  container: string;
}

export interface ConbiniMaps {
  version?: string;
  cdnBase?: string;
  storySpine: Record<string, string>;
  spineUi: Record<string, SpineUiEntry>;
  bgm: Record<string, ClipMapEntry>;
  audio: Record<string, ClipMapEntry>;
  voice: Record<string, ClipMapEntry>;
  image: Record<string, ImageMapEntry>;
  cabMap: Record<string, string>;
  bundles?: string[];
}

interface SpineWorkerResult {
  skel: string;
  atlas: string;
  skelName?: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
  initialSkinName?: string;
  startingAnimation?: string;
}

export interface ResolvedMedia {
  kind: 'spine' | 'file';
  skel?: string;
  atlas?: string;
  file?: string;
  pages?: Array<{ name: string; file: string; pma?: boolean }>;
  initialSkinName?: string;
  defaultAnimation?: string;
}

export function safeStem(s: string): string {
  const base = path.basename(String(s || '').trim()).replace(/\.[^.]+$/, '');
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'asset';
}

export function shortHash(s: string, n = 10): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
}

export function iconRelFor(iconSrc: string): string {
  return `media/icon/${shortHash(iconSrc)}_${safeStem(iconSrc)}.png`;
}

export function cgRelFor(imgKey: string): string {
  return `media/cg/${shortHash(imgKey)}_${safeStem(imgKey)}.png`;
}

export function voiceRelFor(assetPath: string): string {
  return `media/voice/${safeStem(assetPath).toLowerCase()}.m4a`;
}

export function bgmRelFor(stem: string): string {
  return `media/audio/bgm/${safeStem(stem).toLowerCase()}.m4a`;
}

export function sfxRelFor(stem: string): string {
  return `media/audio/sfx/${safeStem(stem).toLowerCase()}.m4a`;
}

export function loadMaps(root: string): ConbiniMaps {
  const p = mapsPath(root);
  if (!fs.existsSync(p)) throw new Error('缺少资源映射文件 metadata/conbinibishojor-maps.json（请先打开一次项目或执行同步）。');
  const maps = readJson<ConbiniMaps | null>(p, null);
  if (!maps || !maps.spineUi || !maps.storySpine) throw new Error('资源映射文件格式无效。');
  return maps;
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

const mediaLocks = new Map<string, Promise<ResolvedMedia>>();
let extCache: Record<string, string> | null = null;
let extCacheAt = 0;

export async function resolveMedia(root: string, kind: string, u: string): Promise<ResolvedMedia> {
  const cleanU = String(u || '').trim();
  if (!cleanU || cleanU.length > 260 || cleanU.includes('..') || !/^[A-Za-z0-9_./ \-]+$/.test(cleanU)) {
    throw new Error('非法的资源标识符。');
  }
  const cacheKey = `${root}|${kind}|${cleanU}`;
  const inflight = mediaLocks.get(cacheKey);
  if (inflight) return inflight;
  const p = resolveMediaInner(root, kind, cleanU).finally(() => mediaLocks.delete(cacheKey));
  mediaLocks.set(cacheKey, p);
  return p;
}

async function resolveMediaInner(root: string, kind: string, u: string): Promise<ResolvedMedia> {
  const maps = loadMaps(root);
  if (kind === 'portrait') {
    const key = u.toLowerCase();
    const entry = maps.spineUi[key];
    if (!entry || !entry.bundle) throw new Error(`未找到立绘 Spine 映射: ${u}`);
    return ensureSpineModel(root, 'portrait', u, entry.bundle, '', entry.initialSkinName || '', entry.startingAnimation || 'normal_idle', maps);
  }
  if (kind === 'storySpine' || kind === 'r18' || kind === 'motion') {
    const bundleRel = maps.storySpine[u] || maps.spineUi[u.toLowerCase()]?.bundle;
    if (!bundleRel) throw new Error(`未找到剧情/动态 CG Spine 映射: ${u}`);
    const initialHint = maps.spineUi[u.toLowerCase()]?.initialSkinName || '';
    return ensureSpineModel(root, 'storySpine', u, bundleRel, u, initialHint, 'normal_idle', maps);
  }
  if (kind === 'cg' || kind === 'icon') {
    const entry = maps.image[u];
    if (!entry) throw new Error(`未找到静态图映射: ${u}`);
    const relFile = kind === 'icon' ? iconRelFor(u) : cgRelFor(u);
    const absFile = path.join(root, 'library', relFile);
    if (!fs.existsSync(absFile)) {
      const sub = kind === 'icon' ? 'media/icon' : 'media/cg';
      await extractImagesInDir(root, entry.bundle, [{ container: entry.container, fileBase: path.basename(relFile, '.png') }], sub);
    }
    if (!fs.existsSync(absFile)) throw new Error(`静态图导出失败: ${u}`);
    return { kind: 'file', file: toPosix(relFile) };
  }
  throw new Error(`不支持的媒体类型: ${kind}`);
}

async function ensureSpineModel(
  root: string,
  kind: string,
  u: string,
  bundleRel: string,
  prefab: string,
  initialSkinName: string,
  defaultAnimation: string,
  maps: ConbiniMaps,
): Promise<ResolvedMedia> {
  const folder = `${kind === 'portrait' ? 'p' : 's'}-${shortHash(`${bundleRel}|${prefab || 'any'}|${initialSkinName}`, 12)}`;
  const outDir = path.join(root, 'library', 'media', 'spine', folder);
  const metaFile = path.join(outDir, 'model.json');
  const existing = readJson<(ResolvedMedia & { bundleRel?: string; prefabUsed?: string }) | null>(metaFile, null);
  if (existing && existing.kind === 'spine' && existing.skel && existing.atlas &&
      fs.existsSync(path.join(root, 'library', existing.skel)) && fs.existsSync(path.join(root, 'library', existing.atlas))) {
    return existing;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const ab = await ensureBundle(root, bundleRel);
  const now = Date.now();
  if (!extCache || now - extCacheAt > 10000) {
    const next: Record<string, string> = {};
    for (const [cabLower, rel] of Object.entries(maps.cabMap || {})) {
      const cp = bundleCachePath(root, rel);
      if (fs.existsSync(cp)) next[cabLower] = cp;
    }
    extCache = next;
    extCacheAt = now;
  }
  const extFiles: Record<string, string> = { ...extCache };

  let res: SpineWorkerResult | null = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      res = await runWorker<SpineWorkerResult>({
        cmd: 'spine', ab, outDir, prefab, initialSkinName, extFiles,
      });
      break;
    } catch (err) {
      const needCab = (err as Error & { needCab?: string }).needCab;
      const cabKey = needCab ? needCab.toLowerCase() : '';
      const cabRel = cabKey ? maps.cabMap?.[cabKey] : '';
      if (!cabRel) throw err;
      const extPath = await ensureBundle(root, cabRel);
      extFiles[cabKey] = extPath;
    }
  }
  if (!res) throw new Error(`Spine 解包失败: ${u}`);

  const rel = (name: string) => toPosix(path.posix.join('media', 'spine', folder, name));
  const finalSkin = initialSkinName || res.initialSkinName || '';
  const model: ResolvedMedia = {
    kind: 'spine',
    skel: rel(res.skel),
    atlas: rel(res.atlas),
    pages: res.pages.map(p => ({ name: p.name, file: rel(p.file), pma: Boolean(p.pma) })),
    initialSkinName: finalSkin,
    defaultAnimation: defaultAnimation && defaultAnimation !== 'normal_idle'
      ? defaultAnimation
      : (res.startingAnimation || defaultAnimation || 'normal_idle'),
  };
  writeJsonAtomic(metaFile, model);
  return model;
}

interface ImageJobItem { container: string; fileBase: string }

async function extractImagesInDir(root: string, bundleRel: string, items: ImageJobItem[], subDir: string): Promise<void> {
  const ab = await ensureBundle(root, bundleRel);
  const outDir = path.join(root, 'library', subDir.replace(/\//g, path.sep));
  const res = await runWorker<{ images: Array<{ file: string }>; missing: string[] }>({
    cmd: 'image',
    ab,
    outDir,
    force: false,
    targets: items.map(i => ({ container: i.container, outName: i.fileBase })),
  }, 600000);
  void res;
}

interface ClipJobItem { match: string; outName: string }

async function extractClipsInDir(root: string, bundleRel: string, items: ClipJobItem[], subDir: string): Promise<void> {
  const ab = await ensureBundle(root, bundleRel);
  const outDir = path.join(root, 'library', subDir.replace(/\//g, path.sep));
  await runWorker({
    cmd: 'audio',
    ab,
    outDir,
    targets: items.map(i => ({ match: i.match, outName: i.outName })),
  }, 600000);
}

function isNonEmptyFile(p: string): boolean {
  try { return fs.existsSync(p) && fs.statSync(p).size > 64; } catch { return false; }
}

let staticPreparePromise: Promise<{ stats: Record<string, number> }> | null = null;
const staticStatus = { running: false, phase: '', done: 0, total: 0, error: '' };

export function getStaticPrepareState() {
  return { ...staticStatus };
}

export function ensureStaticMedia(root: string): Promise<{ stats: Record<string, number> }> {
  if (staticPreparePromise) return staticPreparePromise;
  staticPreparePromise = doEnsureStaticMedia(root).finally(() => {
    staticPreparePromise = null;
  });
  return staticPreparePromise;
}

async function doEnsureStaticMedia(root: string): Promise<{ stats: Record<string, number> }> {
  const maps = loadMaps(root);
  const libDir = path.join(root, 'library');
  const index = readJson<{ characters?: Array<{ iconSrc?: string; icon?: string; cg?: Array<{ file?: string; src?: string }> }> }>(
    path.join(libDir, 'index.json'), {});

  // 1. Static images grouped by (bundle, subDir)
  const imgGroups = new Map<string, { bundle: string; subDir: string; items: Map<string, ImageJobItem> }>();
  const addImg = (src: string, relOut: string) => {
    if (!src || !relOut) return;
    const entry = maps.image[src];
    if (!entry) return;
    const absOut = path.join(libDir, relOut);
    if (isNonEmptyFile(absOut)) return;
    const subDir = path.posix.dirname(relOut);
    const gk = `${entry.bundle}|${subDir}`;
    let grp = imgGroups.get(gk);
    if (!grp) { grp = { bundle: entry.bundle, subDir, items: new Map() }; imgGroups.set(gk, grp); }
    grp.items.set(relOut, { container: entry.container, fileBase: path.basename(relOut, '.png') });
  };
  for (const [src] of Object.entries(maps.image)) {
    const isIcon = src.toLowerCase().startsWith('cardhead/');
    addImg(src, isIcon ? iconRelFor(src) : cgRelFor(src));
  }
  for (const c of index.characters || []) {
    if (c.iconSrc) addImg(c.iconSrc, iconRelFor(c.iconSrc));
    for (const cg of c.cg || []) if (cg.src) addImg(cg.src, cg.file || cgRelFor(cg.src));
  }

  // 2. Voice, BGM and Audio18 groups
  const voiceGroups = new Map<string, Map<string, ClipJobItem>>();
  for (const [assetPath, clip] of Object.entries(maps.voice)) {
    const relOut = voiceRelFor(assetPath);
    if (isNonEmptyFile(path.join(libDir, relOut))) continue;
    const gk = `${clip.bundle}`;
    if (!voiceGroups.has(gk)) voiceGroups.set(gk, new Map());
    voiceGroups.get(gk)!.set(relOut, { match: clip.clip || assetPath, outName: safeStem(assetPath).toLowerCase() });
  }
  const bgmGroups = new Map<string, Map<string, ClipJobItem>>();
  for (const [bgmPath, clip] of Object.entries(maps.bgm)) {
    const relOut = clip.outRel || bgmRelFor(clip.stem || clip.clip);
    if (isNonEmptyFile(path.join(libDir, relOut))) continue;
    if (!bgmGroups.has(clip.bundle)) bgmGroups.set(clip.bundle, new Map());
    bgmGroups.get(clip.bundle)!.set(relOut, { match: clip.clip || bgmPath, outName: safeStem(clip.stem || clip.clip).toLowerCase() });
  }
  const sfxGroups = new Map<string, Map<string, ClipJobItem>>();
  for (const [auPath, clip] of Object.entries(maps.audio)) {
    const relOut = clip.outRel || sfxRelFor(clip.stem || clip.clip);
    if (isNonEmptyFile(path.join(libDir, relOut))) continue;
    if (!sfxGroups.has(clip.bundle)) sfxGroups.set(clip.bundle, new Map());
    sfxGroups.get(clip.bundle)!.set(relOut, { match: clip.clip || auPath, outName: safeStem(clip.stem || clip.clip).toLowerCase() });
  }

  const totalTasks = imgGroups.size + voiceGroups.size + bgmGroups.size + sfxGroups.size;
  staticStatus.running = true; staticStatus.phase = '静态资源解包'; staticStatus.done = 0; staticStatus.total = totalTasks; staticStatus.error = '';
  const bump = (phase: string) => {
    staticStatus.done++;
    staticStatus.phase = phase;
    try {
      writeJsonAtomic(statusPath(root), { state: 'ready', phase: 'media', message: `正在解出静态资产 (${staticStatus.done}/${totalTasks})`, mediaProgress: getStaticPrepareState(), updated: new Date().toISOString() });
    } catch { /* ignore status write */ }
  };

  try {
    await Promise.all([
      runPool([...imgGroups.values()], 3, async g => {
        await extractImagesInDir(root, g.bundle, [...g.items.values()], g.subDir).catch(e => {
          console.warn('[conbini] image group failed', g.bundle, e?.message || e);
        });
        bump(`图片解包 ${g.subDir}`);
      }),
      runPool([...voiceGroups.entries()], 3, async ([bundleRel, m]) => {
        await extractClipsInDir(root, bundleRel, [...m.values()], 'media/voice').catch(e => {
          console.warn('[conbini] voice bundle failed', bundleRel, e?.message || e);
        });
        bump('角色语音解包');
      }),
      runPool([...bgmGroups.entries()], 1, async ([bundleRel, m]) => {
        await extractClipsInDir(root, bundleRel, [...m.values()], 'media/audio/bgm').catch(e => {
          console.warn('[conbini] bgm bundle failed', bundleRel, e?.message || e);
        });
        bump('BGM 解包');
      }),
      runPool([...sfxGroups.entries()], 1, async ([bundleRel, m]) => {
        await extractClipsInDir(root, bundleRel, [...m.values()], 'media/audio/sfx').catch(e => {
          console.warn('[conbini] sfx bundle failed', bundleRel, e?.message || e);
        });
        bump('音效解包');
      }),
    ]);
  } finally {
    staticStatus.running = false;
  }
  writeJsonAtomic(path.join(libDir, 'media', 'static-media-state.json'), {
    finishedAt: new Date().toISOString(),
    totalGroups: totalTasks,
  });
  return { stats: { imageBundles: imgGroups.size, voiceBundles: voiceGroups.size, bgmBundles: bgmGroups.size, sfxBundles: sfxGroups.size } };
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < Math.min(concurrency, queue.length); i++) {
    workers.push((async () => {
      while (queue.length) {
        const item = queue.shift();
        if (item === undefined) break;
        await fn(item);
      }
    })());
  }
  await Promise.all(workers);
}
