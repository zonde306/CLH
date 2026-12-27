import fs from 'node:fs';
import path from 'node:path';
import { ensureBundle, readJson, writeJson } from './source.ts';
import { runWorker } from './unity.ts';

export type MapTuple = [string, string]; // [bundleLogicalLower, assetName]

export interface AssetMaps {
  icon: Record<string, MapTuple>;
  spine: Record<string, MapTuple>;
  bg: Record<string, MapTuple>;
  hcg: Record<string, MapTuple>;
  hubcg: Record<string, MapTuple>;
  banner: Record<string, MapTuple>;
  vo: Record<string, MapTuple>;
  sfx: Record<string, MapTuple>;
  bgm: Record<string, MapTuple>;
  video: Record<string, MapTuple>;
}

export type MediaKind = 'spine' | 'portrait' | 'image' | 'icon' | 'voice' | 'bgm' | 'video';

export const SUPPORTED_MEDIA_KINDS: MediaKind[] = ['spine', 'portrait', 'image', 'icon', 'voice', 'bgm', 'video'];

export function safeName(s: string): string {
  const out = String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return out.slice(0, 160) || 'item';
}

export function mapsPath(root: string): string {
  return path.join(root, 'metadata', 'ax-asset-maps.json');
}

let mapsCache: { file: string; mtime: number; maps: AssetMaps } | null = null;
const lowerIndexCache = new WeakMap<Record<string, MapTuple>, Record<string, string>>();
const normIndexCache = new WeakMap<Record<string, MapTuple>, Record<string, string>>();

export function readAssetMaps(root: string): AssetMaps {
  const file = mapsPath(root);
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { throw new Error('素材映射尚未生成，请先点击「同步最新目录与剧本」或完成初始化。'); }
  if (mapsCache && mapsCache.file === file && mapsCache.mtime === mtime) return mapsCache.maps;
  let parsed: { maps: AssetMaps };
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    throw new Error(`素材映射读取失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!parsed.maps) throw new Error('素材映射格式无效');
  mapsCache = { file, mtime, maps: parsed.maps };
  return parsed.maps;
}

function lookupMap(rec: Record<string, MapTuple> | undefined, key: string): [string, MapTuple] | null {
  if (!rec) return null;
  if (Object.prototype.hasOwnProperty.call(rec, key)) return [key, rec[key]];
  let lower = lowerIndexCache.get(rec);
  if (!lower) {
    lower = {};
    for (const k of Object.keys(rec)) {
      const lk = k.toLowerCase();
      if (!(lk in lower)) lower[lk] = k;
    }
    lowerIndexCache.set(rec, lower);
  }
  const hit = lower[key.toLowerCase()];
  return hit ? [hit, rec[hit]] : null;
}

function normVo(s: string): string {
  return s.toLowerCase().replace(/-/g, '_').replace(/0+(\d+)/g, '$1');
}

function lookupVo(rec: Record<string, MapTuple>, key: string): [string, MapTuple] | null {
  const direct = lookupMap(rec, key);
  if (direct) return direct;
  let norm = normIndexCache.get(rec);
  if (!norm) {
    norm = {};
    for (const k of Object.keys(rec)) {
      const nk = normVo(k);
      if (!(nk in norm)) norm[nk] = k;
    }
    normIndexCache.set(rec, norm);
  }
  const hit = norm[normVo(key)];
  if (hit) return [hit, rec[hit]];
  const cid = key.split('_')[0];
  if (cid && /^\d+$/.test(cid)) {
    const alt = `${cid}_${cid}_${key.slice(cid.length + 1)}`;
    const d2 = lookupMap(rec, alt);
    if (d2) return d2;
  }
  return null;
}

export function assertMediaKey(u: string): string {
  const s = String(u || '').trim();
  if (!s || s.length > 160 || s.includes('..') || /[\\/:*?"<>|\0]/.test(s)) {
    throw new Error(`无效的资源键：${u}`);
  }
  return s;
}

interface SpinePage { name: string; file: string; width?: number; height?: number }

async function resolveSpine(root: string, key: string): Promise<Record<string, unknown>> {
  const maps = readAssetMaps(root);
  let mk = key;
  if (!maps.spine[mk]) mk = `${key}_1`;
  const found = lookupMap(maps.spine, mk);
  if (!found) throw new Error(`未找到立绘 Spine 模型：${key}`);
  const [modelKey, tuple] = found;
  const stem = modelKey.split('_')[0];
  const relDir = `media/spine/${stem}`;
  const absDir = path.join(root, 'library', relDir);
  const manifestFile = path.join(absDir, 'manifest.json');
  const skelRel = `${relDir}/${stem}.skel`;
  const atlasRel = `${relDir}/${stem}.atlas`;
  if (fs.existsSync(path.join(root, 'library', skelRel)) && fs.existsSync(path.join(root, 'library', atlasRel)) && fs.existsSync(manifestFile)) {
    const m = readJson<{ pages?: SpinePage[] } | null>(manifestFile, null);
    if (m && Array.isArray(m.pages) && m.pages.length) {
      return {
        kind: 'spine', stem, modelKey, skel: skelRel, atlas: atlasRel,
        pages: m.pages.map(p => ({ ...p, file: `${relDir}/${p.file}` })),
      };
    }
  }
  const ab = await ensureBundle(root, tuple[0]);
  const res = await runWorker<{ skel: string; atlas: string; pages: SpinePage[] }>({
    cmd: 'spine', ab, outDir: absDir, stem,
  });
  writeJson(manifestFile, {
    stem, modelKey,
    pages: res.pages.map(p => ({ name: p.name, file: p.file, width: p.width, height: p.height })),
  });
  return {
    kind: 'spine', stem, modelKey, skel: `${relDir}/${res.skel}`, atlas: `${relDir}/${res.atlas}`,
    pages: res.pages.map(p => ({ ...p, file: `${relDir}/${p.file}` })),
  };
}

function imageTuple(maps: AssetMaps, kind: MediaKind, key: string): [string, MapTuple] | null {
  if (kind === 'icon') return lookupMap(maps.icon, key) || lookupMap(maps.icon, `${key}`);
  return lookupMap(maps.bg, key) || lookupMap(maps.hcg, key) || lookupMap(maps.hubcg, key)
    || lookupMap(maps.banner, key) || lookupMap(maps.icon, key);
}

const bundleImageQueues = new Map<string, Promise<void>>();

async function resolveImage(root: string, kind: MediaKind, key: string): Promise<Record<string, unknown>> {
  const maps = readAssetMaps(root);
  const found = imageTuple(maps, kind, key);
  if (!found) throw new Error(`未找到图片素材：${key}`);
  const [actualKey, tuple] = found;
  const fname = `${safeName(actualKey)}.png`;
  const rel = `media/img/${fname}`;
  const abs = path.join(root, 'library', rel);
  if (fs.existsSync(abs) && fs.statSync(abs).size > 128) return { kind: 'file', file: rel, key: actualKey };
  const outDir = path.dirname(abs);
  fs.mkdirSync(outDir, { recursive: true });
  const ab = await ensureBundle(root, tuple[0]);

  // Serialize extractions per bundle and batch sibling assets so a single bundle (e.g. charicon/0 with 63 icons)
  // is unpacked once in one UnityPy pass rather than spawning dozens of concurrent Python processes.
  const sourceMap = kind === 'icon' ? maps.icon : { ...maps.bg, ...maps.hcg, ...maps.hubcg, ...maps.banner };
  const siblings = Object.entries(sourceMap)
    .filter(([, t]) => t[0] === tuple[0])
    .slice(0, 64);

  await new Promise<void>((resolve) => {
    const prev = bundleImageQueues.get(ab) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      if (fs.existsSync(abs) && fs.statSync(abs).size > 128) return;
      const tmpDir = path.join(root, 'cache', 'img-batch', safeName(tuple[0]));
      fs.mkdirSync(tmpDir, { recursive: true });
      const targets = new Map<string, string>();
      for (const [k, t] of siblings) {
        const dst = path.join(outDir, `${safeName(k)}.png`);
        if (!fs.existsSync(dst) || fs.statSync(dst).size <= 128) targets.set(t[1] || k, dst);
      }
      if (!targets.has(tuple[1] || actualKey)) targets.set(tuple[1] || actualKey, abs);
      const res = await runWorker<{ images: Array<{ name: string; file: string }> }>({
        cmd: 'image', ab, outDir: tmpDir, names: Array.from(targets.keys()),
      });
      for (const got of res.images || []) {
        const produced = path.join(tmpDir, got.file);
        // Match produced filename back to one or more requested asset names (case-insensitive / prefix-safe).
        for (const [assetName, dst] of targets) {
          if (got.name === assetName || got.name.toLowerCase() === assetName.toLowerCase()) {
            if (!fs.existsSync(dst) && fs.existsSync(produced)) fs.copyFileSync(produced, dst);
          }
        }
      }
      // Clean temp batch dir files.
      for (const f of fs.readdirSync(tmpDir)) {
        try { fs.unlinkSync(path.join(tmpDir, f)); } catch { /* ignore */ }
      }
    }).catch(() => {});
    bundleImageQueues.set(ab, run);
    run.then(() => resolve(), () => resolve());
  });

  if (!fs.existsSync(abs) || fs.statSync(abs).size <= 128) {
    // Fallback: single-asset extraction if batch matcher missed the exact output filename.
    const tmpDir = path.join(root, 'cache', 'img-single', safeName(actualKey));
    fs.mkdirSync(tmpDir, { recursive: true });
    const res = await runWorker<{ images: Array<{ name: string; file: string }> }>({
      cmd: 'image', ab, outDir: tmpDir, names: [tuple[1] || actualKey],
    });
    const got = res.images[0];
    if (got && fs.existsSync(path.join(tmpDir, got.file))) fs.copyFileSync(path.join(tmpDir, got.file), abs);
  }
  if (!fs.existsSync(abs)) throw new Error(`图片解包为空：${key}`);
  return { kind: 'file', file: rel, key: actualKey };
}

async function resolveAudio(root: string, kind: 'voice' | 'bgm', key: string): Promise<Record<string, unknown>> {
  const maps = readAssetMaps(root);
  const found = kind === 'voice' ? lookupVo(maps.vo, key) : (lookupMap(maps.bgm, key) || lookupMap(maps.sfx, key));
  if (!found) throw new Error(`未找到音频素材：${key}`);
  const [actualKey, tuple] = found;
  const sub = kind === 'voice' ? 'voice' : 'bgm';
  const relDir = `media/${sub}`;
  const outDir = path.join(root, 'library', relDir);
  fs.mkdirSync(outDir, { recursive: true });
  const baseName = safeName(key);
  for (const ext of ['.m4a', '.mp3', '.ogg', '.wav']) {
    if (fs.existsSync(path.join(outDir, baseName + ext))) {
      return { kind: 'file', file: `${relDir}/${baseName}${ext}`, key: actualKey };
    }
  }
  const ab = await ensureBundle(root, tuple[0]);
  const res = await runWorker<{ clips: Array<{ name: string; key: string; file: string; size: number; ext: string }> }>({
    cmd: 'audio', ab, outDir, extractAll: false, names: [tuple[1] || actualKey, actualKey],
  });
  if (!res.clips.length) throw new Error(`音频解包为空：${key}`);
  const best = res.clips.find(c => c.name.toLowerCase() === (tuple[1] || actualKey).toLowerCase()) || res.clips[0];
  const fname = `${baseName}${best.ext}`;
  const target = path.join(outDir, fname);
  const produced = path.join(outDir, best.file);
  if (produced !== target) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    fs.copyFileSync(produced, target);
    try { fs.unlinkSync(produced); } catch { /* ignore */ }
  }
  return { kind: 'file', file: `${relDir}/${fname}`, key: actualKey };
}

async function resolveVideo(root: string, key: string): Promise<Record<string, unknown>> {
  const maps = readAssetMaps(root);
  const found = lookupMap(maps.video, key);
  if (!found) throw new Error(`未找到视频素材：${key}`);
  const [actualKey, tuple] = found;
  const relDir = 'media/video';
  const outDir = path.join(root, 'library', relDir);
  fs.mkdirSync(outDir, { recursive: true });
  const base = `${safeName(actualKey)}.webm`;
  if (fs.existsSync(path.join(outDir, base)) && fs.statSync(path.join(outDir, base)).size > 1024) {
    return { kind: 'file', file: `${relDir}/${base}`, key: actualKey };
  }
  const ab = await ensureBundle(root, tuple[0]);
  const res = await runWorker<{ videos: Array<{ name: string; file: string; ext: string }> }>({
    cmd: 'video', ab, outDir, names: [tuple[1] || actualKey],
  });
  if (!res.videos.length) throw new Error(`视频解包为空：${key}`);
  const got = res.videos[0];
  const target = path.join(outDir, `${safeName(actualKey)}${got.ext}`);
  const produced = path.join(outDir, got.file);
  if (produced !== target) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    fs.renameSync(produced, target);
  }
  return { kind: 'file', file: `${relDir}/${path.basename(target)}`, key: actualKey };
}

const inflight = new Map<string, Promise<Record<string, unknown>>>();

export async function resolveMedia(root: string, kind: MediaKind, rawKey: string): Promise<Record<string, unknown>> {
  const key = assertMediaKey(rawKey);
  const ik = `${root}|${kind}|${key}`;
  const hit = inflight.get(ik);
  if (hit) return hit;
  const p = (async () => {
    if (kind === 'spine' || kind === 'portrait') return resolveSpine(root, key);
    if (kind === 'image' || kind === 'icon') return resolveImage(root, kind, key);
    if (kind === 'voice' || kind === 'bgm') return resolveAudio(root, kind, key);
    if (kind === 'video') return resolveVideo(root, key);
    throw new Error(`不支持的资源类型：${kind}`);
  })();
  inflight.set(ik, p);
  p.finally(() => { inflight.delete(ik); }).catch(() => {});
  return p;
}

export function copyViewerMetadata(_root: string): void {
  // All runtime lookups use metadata/ax-asset-maps.json server-side; nothing extra needed in library/.
}
