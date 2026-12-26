import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  TextureAtlas, AtlasAttachmentLoader, SkeletonBinary,
} from '@esotericsoftware/spine-pixi/node_modules/@esotericsoftware/spine-core/dist/index.js';
import { Spine } from '@esotericsoftware/spine-pixi/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi/dist/SpineTexture.js';


export interface SpineAsset {
  skeletonData: any;
  animations: string[];
  bounds: { x: number; y: number; width: number; height: number };
  dispose: () => void;
}

interface CacheEntry { last: number; promise: Promise<SpineAsset> }

const skelCache = new Map<string, CacheEntry>();
const MAX_CACHE = 20;

function evictCache(): void {
  if (skelCache.size <= MAX_CACHE) return;
  const entries = [...skelCache.entries()].sort((a, b) => a[1].last - b[1].last);
  for (const [k, entry] of entries) {
    if (skelCache.size <= MAX_CACHE) break;
    skelCache.delete(k);
    entry.promise.then(a => a.dispose()).catch(() => {});
  }
}

export interface ResolvedMediaFile {
  kind: 'file';
  file: string;
}

export interface ResolvedSpine {
  kind: 'spine';
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string }>;
}

export type ResolvedMedia = ResolvedMediaFile | ResolvedSpine;

const mediaCache = new Map<string, Promise<ResolvedMedia>>();

export function makeMediaResolver(assetRoot: string) {
  const root = assetRoot || 'library/';
  const apiBase = root.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string): Promise<ResolvedMedia> => {
    const key = `${root}|${kind}|${u}`;
    if (mediaCache.has(key)) return mediaCache.get(key) as Promise<ResolvedMedia>;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`;
    const p = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = await res.json().catch(() => ({} as Record<string, string>));
        if (!res.ok || (!body.file && !body.skel)) throw new Error(body.error || `HTTP ${res.status}`);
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

export function loadSpineFromMedia(
  cacheKey: string,
  assetRoot: string,
  media: ResolvedSpine,
): Promise<SpineAsset> {
  const hit = skelCache.get(cacheKey);
  if (hit) { hit.last = Date.now(); return hit.promise; }
  const promise = (async () => {
    const skelUrl = assetUrl(assetRoot, media.skel);
    const atlasUrl = assetUrl(assetRoot, media.atlas);
    const [skelResp, atlasResp] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败');
    const atlasText = (await atlasResp.text()).replace(/[\r\n]+/g, '\n');
    const skelBuf = await skelResp.arrayBuffer();
    const atlas = new TextureAtlas(atlasText);
    const bases: PIXI.BaseTexture[] = [];
    try {
      await Promise.all(atlas.pages.map(async page => {
        const pageUrl = assetUrl(assetRoot, media.pages.find(p => p.name === page.name)?.file || `${media.skel.split('/').slice(0, -1).join('/')}/${page.name}`);
        const img = await loadImage(pageUrl);
        const baseTex = PIXI.BaseTexture.from(img);
        baseTex.alphaMode = page.pma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
        page.setTexture(SpineTexture.from(baseTex));
        bases.push(baseTex);
      }));
      const reader = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
      const skeletonData = reader.readSkeletonData(new Uint8Array(skelBuf));
      const animations = skeletonData.animations.map((a: { name: string }) => a.name);
      const b = skeletonData as { x?: number; y?: number; width?: number; height?: number };
      const bounds = {
        x: Number(b.x || 0),
        y: Number(b.y || 0),
        width: Number(b.width || 1000),
        height: Number(b.height || 2000),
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

export function computeBounds(sp: any, fallback: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
  try {
    applyPoseOnce(sp);
    const r = sp.skeleton.getBoundsRect();
    if (r && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 10 && r.height > 10) {
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
  } catch { /* use skeletonData bounds */ }
  return fallback;
}

/** Fit spine bottom-center to (bottomCenterX, bottomY) with target box height (or fit inside box when mode='contain'). */
export function placeSpine(
  sp: any,
  fallbackBounds: { x: number; y: number; width: number; height: number },
  mode: 'contain' | 'bottom',
  x: number,
  y: number,
  width: number,
  height: number,
  fill = 0.94,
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

export function safeSetAnimation(sp: any, name: string | undefined, loop: boolean): string {
  const names: string[] = sp.skeleton.data.animations.map((a: { name: string }) => a.name);
  let chosen = name && names.includes(name) ? name : '';
  if (!chosen) {
    if (loop) {
      chosen = names.find(n => /idle$/i.test(n)) || names.find(n => !/hurt/i.test(n)) || names[0] || '';
    } else {
      chosen = name && names.some(n => n.includes(name)) ? names.find(n => n.includes(name)) as string : names[0] || '';
    }
  }
  if (chosen) {
    try { sp.state.setAnimation(0, chosen, loop); } catch { /* ignore */ }
  }
  applyPoseOnce(sp);
  return chosen;
}
