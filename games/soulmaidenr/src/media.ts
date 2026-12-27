import fs from 'node:fs';
import path from 'node:path';
import { getAssetIndex, type ImageResolution } from './asset-index.ts';
import { ensureBundleFile, mapLimit, readJson, slugToken, writeFileAtomic } from './source.ts';
import { runWorker } from './unity.ts';
import { readSpineAnimations } from './spine-meta.ts';

export type MediaKind = 'model' | 'image' | 'cg' | 'audio';
export const SUPPORTED_MEDIA_KINDS: MediaKind[] = ['model', 'image', 'cg', 'audio'];

const inflight = new Map<string, Promise<unknown>>();

function sleep(ms: number) { return new Promise(res => setTimeout(res, ms)); }

async function withDirLock<T>(lockDir: string, isReady: () => boolean, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + 120000;
  for (;;) {
    try { fs.mkdirSync(lockDir); break; }
    catch {
      if (isReady()) return fn(); // cached result will be read inside fn
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > 10 * 60 * 1000) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch { /* ignore */ }
      if (Date.now() > deadline) break;
      await sleep(300);
    }
  }
  try { return await fn(); }
  finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ } }
}

export function resolveModelMedia(root: string, token: string): Promise<Record<string, unknown>> {
  const u = String(token || '').trim();
  if (!u) return Promise.reject(new Error('模型资源标识为空'));
  const key = `model|${root}|${u.toLowerCase()}`;
  const hit = inflight.get(key);
  if (hit) return hit as Promise<Record<string, unknown>>;
  const p = (async () => {
    const idx = getAssetIndex(root);
    const m = idx.resolveModel(u);
    if (!m) throw new Error(`未找到模型资源：${u}`);
    const dirName = slugToken(u);
    const outDir = path.join(root, 'library', 'models', dirName);
    const doneFile = path.join(outDir, '_done.json');
    const isReady = () => {
      if (!fs.existsSync(doneFile)) return false;
      const d = readJson<{ kind?: string; model3?: string; skel?: string } | null>(doneFile, null);
      return Boolean(d && (m.kind === 'l2d' ? d.model3 && fs.existsSync(path.join(outDir, d.model3)) : d.skel && fs.existsSync(path.join(outDir, d.skel))));
    };
    return withDirLock(`${outDir}.lock`, isReady, async () => {
      if (!isReady()) {
        const stems = [m.bundleStem, ...m.deps];
        for (const extra of [`${m.bundleStem}_motions`, `${m.bundleStem}_montions`]) {
          if (idx.hasBundle(extra) && !stems.includes(extra)) stems.push(extra);
        }
        const targets = idx.collectFiles(stems);
        const files = await mapLimit(targets, 6, t => ensureBundleFile(t.urlFile, root));
        const op = m.kind === 'spine' ? 'spine' : 'l2d';
        await runWorker({ op, files, mainFile: files[0], mainAsset: m.mainAsset, outDir }, 900000);
      }
      interface DoneMeta { kind?: string; model3?: string; skel?: string; atlas?: string; animations?: string[]; pages?: Array<Record<string, unknown>> }
      const d = readJson<DoneMeta | null>(doneFile, null);
      if (!d) throw new Error('模型导出结果缺失');
      const prefix = `models/${dirName}/`;
      if (m.kind === 'spine') {
        const info = d.skel && d.atlas ? readSpineAnimations(outDir, d.skel, d.atlas) : { animations: ['idle'] };
        return {
          kind: 'spine',
          skel: prefix + d.skel,
          atlas: prefix + d.atlas,
          pages: (d.pages || []).map((p: Record<string, unknown>) => ({ ...p, file: prefix + String(p.file) })),
          animations: info.animations.length ? info.animations : ['idle'],
        };
      }
      return { kind: 'l2d', model3: prefix + (d.model3 || 'model.model3.json'), animations: d.animations || [] };
    });
  })().finally(() => inflight.delete(key));
  inflight.set(key, p as Promise<unknown>);
  return p;
}

export function imageRelativePath(img: ImageResolution, u: string): string {
  const base = slugToken(`${u}|${img.bundleStem}`);
  return `media/cg/${base}${img.ext}`;
}

export function resolveImageMedia(root: string, u: string, preferH = false): Promise<Record<string, unknown>> {
  const raw = String(u || '').trim();
  if (!raw) return Promise.reject(new Error('图片资源标识为空'));
  const key = `img|${root}|${preferH}|${raw.toLowerCase()}`;
  const hit = inflight.get(key);
  if (hit) return hit as Promise<Record<string, unknown>>;
  const p = (async () => {
    const idx = getAssetIndex(root);
    const img = idx.resolveImage(raw, preferH);
    if (!img) throw new Error(`未找到图片资源：${raw}`);
    const rel = imageRelativePath(img, raw);
    const outFile = path.join(root, 'library', rel);
    const b = idx.getBundle(img.bundleStem);
    if (!b) throw new Error(`未找到图片所在资源包：${img.bundleStem}`);
    return withDirLock(`${outFile}.lock`, () => fs.existsSync(outFile) && fs.statSync(outFile).size > 0, async () => {
      if (!fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
        const file = await ensureBundleFile(b.urlFile, root);
        await runWorker({
          op: 'image', files: [file], mainFile: file, stem: img.assetName.replace(/\.[^.]+$/, ''),
          format: img.ext === '.png' ? 'png' : 'jpeg', outFile,
        }, 300000);
      }
      if (!fs.existsSync(outFile)) {
        // export_image may have changed suffix based on alpha; find sibling
        const stemPart = outFile.slice(0, -4);
        const altPng = `${stemPart}.png`, altJpg = `${stemPart}.jpg`;
        const found = [altPng, altJpg].find(f => fs.existsSync(f));
        if (found) {
          const finalRel = path.relative(path.join(root, 'library'), found).replace(/\\/g, '/');
          return { kind: 'file', file: finalRel };
        }
        throw new Error(`图片导出失败：${raw}`);
      }
      return { kind: 'file', file: rel };
    });
  })().finally(() => inflight.delete(key));
  inflight.set(key, p as Promise<unknown>);
  return p;
}

export function audioRelativePath(u: string): string {
  return `media/audio/${slugToken(u.trim().toLowerCase())}.m4a`;
}

export function resolveAudioMedia(root: string, u: string): Promise<Record<string, unknown>> {
  const raw = String(u || '').trim();
  if (!raw || raw.toLowerCase() === 'stop') return Promise.reject(new Error('音频资源标识无效'));
  const key = `audio|${root}|${raw.toLowerCase()}`;
  const hit = inflight.get(key);
  if (hit) return hit as Promise<Record<string, unknown>>;
  const p = (async () => {
    const idx = getAssetIndex(root);
    const stem = idx.resolveAudio(raw);
    if (!stem) throw new Error(`未找到音频资源：${raw}`);
    const b = idx.getBundle(stem);
    if (!b) throw new Error(`未找到音频包：${stem}`);
    const outDir = path.join(root, 'library', 'media', 'audio');
    const outName = slugToken(raw.toLowerCase());
    const isReady = () => fs.existsSync(path.join(outDir, `${outName}.m4a`)) || fs.existsSync(path.join(outDir, `${outName}.ogg`)) || fs.existsSync(path.join(outDir, `${outName}.wav`));
    return withDirLock(`${path.join(outDir, outName)}.lock`, isReady, async () => {
      const file = await ensureBundleFile(b.urlFile, root);
      const mBgm = /^Story_BG_(\d+)$/i.exec(raw);
      const clipStem = mBgm ? `story_bgm_${mBgm[1].padStart(2, '0')}` : raw;
      const res = await runWorker<{ filePath: string; fileName: string }>({
        op: 'audio', files: [file], outDir, outName, clipStem,
      }, 300000);
      const rel = path.relative(path.join(root, 'library'), res.filePath).replace(/\\/g, '/');
      return { kind: 'file', file: rel, fileName: res.fileName };
    });
  })().finally(() => inflight.delete(key));
  inflight.set(key, p as Promise<unknown>);
  return p;
}

export function resolveMedia(root: string, kind: MediaKind, u: string): Promise<Record<string, unknown>> {
  if (kind === 'model') return resolveModelMedia(root, u);
  if (kind === 'audio') return resolveAudioMedia(root, u);
  return resolveImageMedia(root, u, kind === 'image' && u.includes('#H'));
}

export const ICON_ATLAS_STEMS = ['allatlas_heroicon_atlas', 'allatlas_heroicon2_atlas', 'allatlas_heroicon3_atlas'];

export function resolveIcons(root: string, items: Array<{ key: string; token: string }>, iconBundleUrlFile: string | string[]): Promise<Record<string, unknown>> {
  const outDir = path.join(root, 'library', 'media', 'icons');
  return (async () => {
    const list = Array.isArray(iconBundleUrlFile) ? iconBundleUrlFile : [iconBundleUrlFile];
    const files = await Promise.all(list.map(u => ensureBundleFile(u, root)));
    return runWorker<Record<string, unknown>>({ op: 'icons', files, outDir, icons: items }, 300000);
  })();
}

export function writeBufferIfAbsent(file: string, buf: Buffer) {
  if (!fs.existsSync(file)) writeFileAtomic(file, buf);
}
