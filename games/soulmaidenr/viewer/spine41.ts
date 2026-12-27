import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  TextureAtlas, AtlasAttachmentLoader, SkeletonBinary,
} from '@esotericsoftware/spine-pixi/node_modules/@esotericsoftware/spine-core/dist/index.js';
import { Spine } from '@esotericsoftware/spine-pixi/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi/dist/SpineTexture.js';

export interface BoundsBox { x: number; y: number; width: number; height: number }

export interface SpineAsset {
  skeletonData: any;
  animations: string[];
  bounds: BoundsBox;
  dispose: () => void;
}

export interface ResolvedMediaFile {
  kind: 'file';
  file: string;
}

export interface ResolvedSpine {
  kind: 'spine';
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
}

export type ResolvedMedia = ResolvedMediaFile | ResolvedSpine;

interface CacheEntry { last: number; promise: Promise<SpineAsset> }

const skelCache = new Map<string, CacheEntry>();
const mediaCache = new Map<string, Promise<ResolvedMedia>>();
const MAX_SKEL_CACHE = 16;

function evictCache(): void {
  if (skelCache.size <= MAX_SKEL_CACHE) return;
  const entries = [...skelCache.entries()].sort((a, b) => a[1].last - b[1].last);
  for (const [k, entry] of entries) {
    if (skelCache.size <= MAX_SKEL_CACHE) break;
    skelCache.delete(k);
    entry.promise.then(a => a.dispose()).catch(() => {});
  }
}

export function makeMediaResolver(assetRoot: string) {
  const root = assetRoot || 'library/';
  const apiBase = root.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string): Promise<ResolvedMedia> => {
    const key = `${root}|${kind}|${u}`;
    const hit = mediaCache.get(key);
    if (hit) return hit;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`;
    const p = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = (await res.json().catch(() => ({}))) as Partial<ResolvedMedia> & { error?: string };
        const ok = res.ok && (body.kind === 'file' ? Boolean(body.file) : body.kind === 'spine' && Boolean(body.skel));
        if (!ok) throw new Error(body.error || `HTTP ${res.status}`);
        return body as ResolvedMedia;
      })
      .catch(err => { mediaCache.delete(key); throw err; });
    mediaCache.set(key, p);
    return p;
  };
}

export function assetUrl(assetRoot: string, rel: string): string {
  const encoded = rel.split('/').map(encodeURIComponent).join('/');
  return new URL(encoded, new URL(assetRoot || 'library/', location.href)).href;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`贴图加载失败: ${src}`));
    img.src = src;
  });
}

export function loadSpineFromMedia(cacheKey: string, assetRoot: string, media: ResolvedSpine): Promise<SpineAsset> {
  const hit = skelCache.get(cacheKey);
  if (hit) { hit.last = Date.now(); return hit.promise; }
  const promise = (async () => {
    const skelUrl = assetUrl(assetRoot, media.skel);
    const atlasUrl = assetUrl(assetRoot, media.atlas);
    const [skelResp, atlasResp] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败');
    // Preserve blank lines: Spine TextureAtlas uses blank lines to separate pages.
    const atlasText = (await atlasResp.text()).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const skelBuf = await skelResp.arrayBuffer();
    const atlas = new TextureAtlas(atlasText);
    const bases: PIXI.BaseTexture[] = [];
    try {
      await Promise.all(atlas.pages.map(async page => {
        const meta = media.pages.find(p => p.name === page.name) || media.pages[0];
        const pageUrl = assetUrl(assetRoot, meta.file);
        const img = await loadImage(pageUrl);
        const baseTex = PIXI.BaseTexture.from(img);
        baseTex.alphaMode = meta.pma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
        page.setTexture(SpineTexture.from(baseTex));
        bases.push(baseTex);
        // Unity may downscale (maxTextureSize) or POT-pad Texture2D pages relative to the atlas
        // header's `size:`. Scale all region pixel fields into the actual texture pixel space and
        // recompute UVs so MeshAttachment/RegionAttachment UV formulas stay consistent.
        const imgW = img.naturalWidth || img.width;
        const imgH = img.naturalHeight || img.height;
        if (page.width > 0 && page.height > 0 && imgW > 0 && imgH > 0) {
          const sx = imgW / page.width, sy = imgH / page.height;
          if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6) {
            const regions = atlas.regions.filter(r => r.page === page);
            for (const r of regions) {
              r.x = Math.round(r.x * sx); r.y = Math.round(r.y * sy);
              r.width = Math.round(r.width * sx); r.height = Math.round(r.height * sy);
              r.offsetX = Math.round(r.offsetX * sx); r.offsetY = Math.round(r.offsetY * sy);
              r.originalWidth = Math.round(r.originalWidth * sx); r.originalHeight = Math.round(r.originalHeight * sy);
            }
            page.width = imgW; page.height = imgH;
            for (const r of regions) {
              r.u = r.x / page.width; r.v = r.y / page.height;
              r.u2 = (r.x + (r.degrees === 90 ? r.height : r.width)) / page.width;
              r.v2 = (r.y + (r.degrees === 90 ? r.width : r.height)) / page.height;
            }
          }
        }
      }));
      const reader = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
      const skeletonData = reader.readSkeletonData(new Uint8Array(skelBuf));
      const animations = skeletonData.animations.map((a: { name: string }) => a.name);
      const bounds: BoundsBox = {
        x: Number(skeletonData.x || 0),
        y: Number(skeletonData.y || 0),
        width: Number(skeletonData.width || 1000) || 1000,
        height: Number(skeletonData.height || 1800) || 1800,
      };
      return {
        skeletonData,
        animations,
        bounds,
        dispose: () => {
          for (const base of bases) { try { base.destroy(); } catch { /* ignore */ } }
        },
      };
    } catch (err) {
      for (const base of bases) { try { base.destroy(); } catch { /* ignore */ } }
      throw err;
    }
  })();
  skelCache.set(cacheKey, { last: Date.now(), promise });
  promise.catch(() => skelCache.delete(cacheKey));
  evictCache();
  return promise;
}

export function createSpine41(assetData: SpineAsset): any {
  const sp = new Spine(assetData.skeletonData, { autoUpdate: false });
  sp.skeleton.setToSetupPose();
  sp.skeleton.setSlotsToSetupPose();
  return sp;
}

export function applyPoseOnce(sp: any): void {
  if (!sp) return;
  sp.state.update(0);
  sp.state.apply(sp.skeleton);
  sp.skeleton.updateWorldTransform();
}

export function computeBounds(sp: any, fallback: BoundsBox): BoundsBox {
  try {
    applyPoseOnce(sp);
    const r = sp.skeleton.getBoundsRect();
    if (r && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 10 && r.height > 10) {
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
  } catch { /* fallback below */ }
  return fallback;
}

export function placeSpine(
  sp: any,
  fallbackBounds: BoundsBox,
  mode: 'contain' | 'bottom',
  x: number,
  y: number,
  width: number,
  height: number,
  fill = 0.96,
): void {
  const b = computeBounds(sp, fallbackBounds);
  if (!(b.width > 1) || !(b.height > 1)) return;
  sp.scale.set(1, 1);
  if (mode === 'contain') {
    const s = Math.min(width / b.width, height / b.height) * fill;
    sp.scale.set(s, s);
    sp.position.set(x - (b.x + b.width / 2) * s, y - (b.y + b.height / 2) * s);
  } else {
    const s = height / b.height;
    sp.scale.set(s, s);
    sp.position.set(x - (b.x + b.width / 2) * s, y - (b.y + b.height) * s);
  }
}

export function pickAnimation(sp: any, wanted: string | undefined, fallbackKeywords: string[]): string {
  const names: string[] = sp.skeleton.data.animations.map((a: { name: string }) => a.name);
  if (!names.length) return '';
  if (wanted && names.includes(wanted)) return wanted;
  for (const kw of fallbackKeywords) {
    const hit = names.find(n => n.toLowerCase() === kw.toLowerCase());
    if (hit) return hit;
  }
  return names[0];
}

export function safeSetAnimation(sp: any, name: string | undefined, loop = true, fallbacks: string[] = ['idle', 'normal']): string {
  const chosen = pickAnimation(sp, name, fallbacks);
  if (chosen) {
    try { sp.state.setAnimation(0, chosen, loop); } catch { /* ignore */ }
  }
  applyPoseOnce(sp);
  return chosen;
}
