import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas, AtlasAttachmentLoader, SkeletonBinary, Spine, SpineTexture, SlotMesh } from '@esotericsoftware/spine-pixi';

PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });

const mediaPromises = new Map<string, Promise<any>>();

export const assetUrl = (assetRoot: string, rel: string): string => {
  const base = new URL(assetRoot || 'library/', location.href);
  const parts = String(rel || '').split('/').map(encodeURIComponent).join('/');
  return new URL(parts, base.toString().endsWith('/') ? base.href : `${base.href}/`).href;
};

export function makeMediaResolver(assetRoot: string) {
  const root = assetRoot || 'library/';
  const base = new URL(root, location.href);
  const p = base.pathname.replace(/\/library\/?$/, '/');
  const apiBase = `${base.origin}${p}api/media-resolve`;
  return (kind: string, u: string, variant = ''): Promise<any> => {
    const key = `${kind}|${u}|${variant}|${apiBase}`;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}${variant ? `&v=${encodeURIComponent(variant)}` : ''}`;
    const pr = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body || (!body.file && !body.skel)) throw new Error(body?.error || `HTTP ${res.status}`);
        return body;
      })
      .catch(err => { mediaPromises.delete(key); throw err; });
    mediaPromises.set(key, pr);
    return pr;
  };
}

export interface LoadedSpineAsset {
  skeletonData: any;
  dispose: () => void;
}

const skelCache = new Map<string, { last: number; promise: Promise<LoadedSpineAsset> }>();
const MAX_CACHE = 8;

function evictSkelCache() {
  while (skelCache.size > MAX_CACHE) {
    let oldestKey = '';
    let oldest = Infinity;
    for (const [k, v] of skelCache) {
      if (v.last < oldest) { oldest = v.last; oldestKey = k; }
    }
    const entry = skelCache.get(oldestKey);
    skelCache.delete(oldestKey);
    entry?.promise.then(a => a.dispose()).catch(() => {});
  }
}

export function loadSpineAsset(cacheKey: string, skelUrl: string, atlasUrl: string): Promise<LoadedSpineAsset> {
  const hit = skelCache.get(cacheKey);
  if (hit) { hit.last = Date.now(); return hit.promise; }
  const promise = (async () => {
    const [skelResp, atlasResp] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败');
    const atlas = new TextureAtlas(await atlasResp.text());
    const loadedBases: any[] = [];
    try {
      await Promise.all(atlas.pages.map(async page => {
        const pageUrl = new URL(page.name, atlasUrl).href;
        const img = await loadHtmlImage(pageUrl);
        const base = new PIXI.BaseTexture(img, { alphaMode: page.pma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK });
        page.setTexture(SpineTexture.from(base));
        loadedBases.push(base);
      }));
    } catch (err) {
      for (const b of loadedBases) { try { b.destroy(); } catch { /* ignore */ } }
      throw err;
    }
    const reader = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
    const skeletonData = reader.readSkeletonData(new Uint8Array(await skelResp.arrayBuffer()));
    return {
      skeletonData,
      dispose: () => {
        for (const b of loadedBases) { try { b.destroy(); } catch { /* ignore */ } }
      },
    };
  })();
  skelCache.set(cacheKey, { last: Date.now(), promise });
  promise.catch(() => skelCache.delete(cacheKey));
  evictSkelCache();
  return promise;
}

const isMosaicSlotName = (name: string): boolean =>
  name === 'M/MM' || name.includes('_M/MM') || name.endsWith('/M/MM') || /mosaic|mozaik/i.test(name);

export function createSpine(skeletonData: any): any {
  // @esotericsoftware/spine-pixi 4.1.x signature is new Spine(skeletonData, options?)
  const sp: any = new (Spine as any)(skeletonData, {
    autoUpdate: false,
    // Official mosaic overlay slots sample a black alpha mask (`M/MM`) expecting a custom
    // mosaic shader; hide the overlay so the underlying textured layers show cleanly.
    slotMeshFactory: () => {
      const m = new SlotMesh();
      const orig = m.updateFromSpineData.bind(m);
      m.updateFromSpineData = (...args: Parameters<SlotMesh['updateFromSpineData']>) => {
        orig(...args);
        m.renderable = !isMosaicSlotName(args[2]);
      };
      return m;
    },
  });
  // spine-pixi 4.1 sets zIndex on slot meshes but forgets sortableChildren on the Container.
  sp.sortableChildren = true;
  try {
    sp.autoUpdate = false;
    sp.skeleton.setToSetupPose();
    sp.skeleton.setSlotsToSetupPose();
    sp.skeleton.updateWorldTransform();
  } catch { /* ignore */ }
  return sp;
}

export function stepSpinePose(spine: any) {
  if (!spine?.skeleton) return;
  try {
    spine.state.update(0);
    spine.state.apply(spine.skeleton);
    spine.skeleton.updateWorldTransform();
  } catch { /* ignore */ }
}

// ---------- Standing portrait canvas compositor ----------

const imageCache = new Map<string, Promise<HTMLImageElement>>();
export function loadHtmlImage(url: string): Promise<HTMLImageElement> {
  if (imageCache.has(url)) return imageCache.get(url)!;
  const pr = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`图片加载失败：${url}`));
    img.src = url;
  });
  imageCache.set(url, pr);
  pr.catch(() => imageCache.delete(url));
  return pr;
}

export function fitCanvasToElement(canvas: HTMLCanvasElement, element: HTMLElement, maxRatio = 2): { w: number; h: number; ratio: number } {
  const rect = element.getBoundingClientRect();
  const ratio = Math.min(window.devicePixelRatio || 1, maxRatio);
  const w = Math.max(1, Math.round((rect.width || 640) * ratio));
  const h = Math.max(1, Math.round((rect.height || 360) * ratio));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return { w, h, ratio };
}

/** Draw a single standing portrait (body + expression face patch) onto a canvas. */
export async function drawStandOnCanvas(
  ctx: CanvasRenderingContext2D, assetRoot: string, meta: any, face: string,
  centerX: number, topY: number, drawHeight: number,
): Promise<void> {
  const bodyImg = await loadHtmlImage(assetUrl(assetRoot, meta.bodyFile));
  const scale = drawHeight / (meta.height || bodyImg.height || 1);
  const drawW = bodyImg.width * scale;
  const left = centerX - drawW / 2;
  ctx.drawImage(bodyImg, left, topY, drawW, drawHeight);
  const f = meta.faces?.[face];
  if (f && f.w && f.h) {
    const fImg = await loadHtmlImage(assetUrl(assetRoot, f.file));
    ctx.drawImage(fImg, left + f.x * scale, topY + f.y * scale, f.w * scale, f.h * scale);
  }
}

export const POS_ORDER: Record<string, number> = { '左': 0, '中': 1, '右': 2 };

/** Compute horizontal center fractions and height multiplier for N stands. */
export function layoutStands(stands: Array<{ pos?: string }>): Array<{ cx: number; hFactor: number }> {
  const n = stands.length;
  if (n <= 1) {
    const pos = stands[0]?.pos;
    let cx = 0.5;
    if (pos === '左') cx = 0.27;
    else if (pos === '右') cx = 0.73;
    return [{ cx, hFactor: 1 }];
  }
  if (n === 2) {
    const p0 = stands[0]?.pos, p1 = stands[1]?.pos;
    if ((p0 === '左' && p1 === '中') || (p0 === '中' && p1 === '右')) return [{ cx: 0.28, hFactor: 0.92 }, { cx: 0.74, hFactor: 0.92 }];
    if (p0 === '左' && p1 === '右') return [{ cx: 0.24, hFactor: 0.95 }, { cx: 0.76, hFactor: 0.95 }];
    return [{ cx: 0.29, hFactor: 0.92 }, { cx: 0.71, hFactor: 0.92 }];
  }
  const base = [0.2, 0.5, 0.8];
  return stands.slice(0, 3).map((_, i) => ({ cx: base[i] ?? 0.5, hFactor: 0.86 }));
}
