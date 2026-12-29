import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas } from '@pixi-spine/base';
import { Spine, AtlasAttachmentLoader, SkeletonBinary, Skin } from '@pixi-spine/runtime-3.8';

export interface SpineModelFiles { skel: string; atlas: string }

export interface SpineAsset {
  key: string;
  skeletonData: ConstructorParameters<typeof Spine>[0];
  animations: string[];
  skins: string[];
  defaultAnimation: string;
  width: number;
  height: number;
  pages: PIXI.BaseTexture[];
  refs: number;
  lastUsed: number;
  disposed: boolean;
}

const cache = new Map<string, SpineAsset>();
const pending = new Map<string, Promise<SpineAsset>>();
const MAX_CACHE = 24;

export function joinAssetUrl(assetRoot: string, rel: string): string {
  const root = assetRoot || 'library/';
  const base = root.endsWith('/') ? root : `${root}/`;
  return base + rel.split('/').map(encodeURIComponent).join('/');
}

function computeAtlasBounds(text: string): { maxW: number; maxH: number } {
  const lines = String(text || '').split(/\r?\n/);
  let maxW = 0, maxH = 0, rot = false, x = 0, y = 0, seenXy = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.includes(':')) { seenXy = false; continue; }
    const idx = line.indexOf(':');
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key === 'rotate') rot = val.toLowerCase() !== 'false';
    else if (key === 'xy') {
      const [a, b] = val.split(',').map(n => parseInt(n.trim(), 10) || 0);
      x = a; y = b; seenXy = true;
    } else if (key === 'size' && seenXy) {
      const [a, b] = val.split(',').map(n => parseInt(n.trim(), 10) || 0);
      const w = rot ? b : a;
      const h = rot ? a : b;
      if (x + w > maxW) maxW = x + w;
      if (y + h > maxH) maxH = y + h;
      seenXy = false;
    } else if (key === 'size') {
      maxW = Math.max(maxW, parseInt(val.split(',')[0] || '0', 10) || 0);
      maxH = Math.max(maxH, parseInt(val.split(',')[1] || '0', 10) || 0);
    }
  }
  return { maxW, maxH };
}

function evictSpines(): void {
  const all = Array.from(cache.values()).sort((a, b) => a.lastUsed - b.lastUsed);
  for (const e of all) {
    if (cache.size <= MAX_CACHE) break;
    if (e.refs > 0) continue;
    e.disposed = true;
    cache.delete(e.key);
    for (const bt of e.pages) {
      try { bt.destroy(); } catch { /* ignore already-destroyed texture */ }
    }
  }
}

async function fetchAndBuild(assetRoot: string, files: SpineModelFiles): Promise<Omit<SpineAsset, 'refs' | 'lastUsed' | 'disposed'>> {
  const skelUrl = joinAssetUrl(assetRoot, files.skel);
  const atlasUrl = joinAssetUrl(assetRoot, files.atlas);
  const [skelRes, atlasRes] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
  if (!skelRes.ok) throw new Error(`Spine 骨骼读取失败（HTTP ${skelRes.status}）`);
  if (!atlasRes.ok) throw new Error(`Spine 图集读取失败（HTTP ${atlasRes.status}）`);
  const [skelBuf, atlasText] = await Promise.all([skelRes.arrayBuffer(), atlasRes.text()]);

  const bounds = computeAtlasBounds(atlasText);
  const pageTextures: PIXI.BaseTexture[] = [];
  let atlasObjRef: TextureAtlas | null = null;
  const atlas: TextureAtlas = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error(`Spine 图集加载超时：${files.atlas}`)); }
    }, 45000);
    try {
      atlasObjRef = new TextureAtlas(atlasText, (path: string, cb: (tex: PIXI.BaseTexture) => void) => {
        const pageUrl = new URL(path, new URL(atlasUrl, window.location.href)).href;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          try {
            const iw = img.naturalWidth || img.width || 1;
            const ih = img.naturalHeight || img.height || 1;
            let source: HTMLImageElement | HTMLCanvasElement = img;
            if (bounds.maxW > iw || bounds.maxH > ih) {
              const cv = document.createElement('canvas');
              cv.width = Math.max(iw, bounds.maxW);
              cv.height = Math.max(ih, bounds.maxH);
              const ctx = cv.getContext('2d');
              if (ctx) { ctx.drawImage(img, 0, 0); source = cv; }
            }
            const bt = new PIXI.BaseTexture(source, { scaleMode: PIXI.SCALE_MODES.LINEAR });
            const isPma = Boolean(atlasObjRef?.pages?.some(pg => pg.name === path && (pg as { pma?: boolean }).pma));
            bt.alphaMode = isPma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
            pageTextures.push(bt);
            cb(bt);
          } catch (err) {
            if (!settled) { settled = true; clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); }
          }
        };
        img.onerror = () => {
          if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`Spine 贴图加载失败：${path}`)); }
        };
        img.src = pageUrl;
      }, () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (atlasObjRef) resolve(atlasObjRef);
          else reject(new Error('Spine 图集解析失败'));
        }
      });
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      reject(err);
    }
  });

  const loader = new AtlasAttachmentLoader(atlas);
  const binary = new SkeletonBinary(loader);
  const skeletonData = binary.readSkeletonData(new Uint8Array(skelBuf));
  const animations = (skeletonData.animations || []).map(a => a.name);
  const skins = (skeletonData.skins || []).map(s => s.name);
  const defaultAnimation = animations.includes('Idle') ? 'Idle' : animations[0] || '';
  const sdDims = skeletonData as { width?: number; height?: number };
  return {
    key: `${assetRoot}|${files.skel}`,
    skeletonData,
    animations,
    skins,
    defaultAnimation,
    width: sdDims.width || 1000,
    height: sdDims.height || 1400,
    pages: pageTextures,
  };
}

export function acquireSpine(assetRoot: string, files: SpineModelFiles): Promise<SpineAsset> {
  const key = `${assetRoot}|${files.skel}`;
  const cached = cache.get(key);
  if (cached && !cached.disposed) {
    cached.refs++;
    cached.lastUsed = Date.now();
    evictSpines();
    return Promise.resolve(cached);
  }
  const inflight = pending.get(key);
  if (inflight) return inflight.then(entry => { entry.refs++; entry.lastUsed = Date.now(); return entry; });
  const p = fetchAndBuild(assetRoot, files).then(core => {
    const entry: SpineAsset = { ...core, refs: 1, lastUsed: Date.now(), disposed: false };
    cache.set(key, entry);
    pending.delete(key);
    evictSpines();
    return entry;
  }, err => {
    pending.delete(key);
    throw err;
  });
  pending.set(key, p);
  return p;
}

export function releaseSpine(entry: SpineAsset | null | undefined): void {
  if (!entry || entry.disposed) return;
  entry.refs = Math.max(0, entry.refs - 1);
  entry.lastUsed = Date.now();
  evictSpines();
}

export function pickSkin(sp: Spine, entry: SpineAsset, preferred?: string): void {
  if (!entry.skins.length) return;
  const target = preferred && entry.skins.includes(preferred)
    ? preferred
    : entry.skins.find(n => n !== 'default') || entry.skins[0];
  const skin = sp.skeleton.data.findSkin(target);
  if (skin) {
    sp.skeleton.setSkin(skin as Skin);
    sp.skeleton.setSlotsToSetupPose();
  }
}

export function playSpineAnim(sp: Spine, entry: SpineAsset, name: string): string {
  let chosen = name;
  if (!chosen || !entry.animations.includes(chosen)) {
    chosen = entry.defaultAnimation || entry.animations[0] || '';
  }
  if (chosen) {
    const loop = !/(?:done|end)$/i.test(chosen);
    sp.state.setAnimation(0, chosen, loop);
  }
  try { sp.update(0.03); } catch { /* pose apply guard */ }
  sp.skeleton.updateWorldTransform();
  return chosen;
}

/** Shared single-canvas PIXI stage with a manual 33ms ticker. */
export class SpineCanvasStage {
  container: HTMLElement;
  app: PIXI.Application;
  holder: PIXI.Container;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ro: ResizeObserver | null = null;
  private lastTick = 0;
  onTick: ((dt: number) => void) | null = null;
  destroyed = false;

  constructor(container: HTMLElement, widthHint = 800, heightHint = 600) {
    this.container = container;
    const rect = container.getBoundingClientRect();
    const w = Math.max(64, Math.round(rect.width || widthHint));
    const h = Math.max(64, Math.round(rect.height || heightHint));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true, autoStart: false, preserveDrawingBuffer: true,
    });
    this.holder = new PIXI.Container();
    this.app.stage.addChild(this.holder);
    // SAFETY: Pixi v7 Application view is an HTMLCanvasElement in browser.
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.appendChild(view);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.lastTick = performance.now();
    this.timer = setInterval(() => this.tick(), 33);
  }

  get screenW(): number { return this.app.screen.width || this.container.clientWidth || 800; }
  get screenH(): number { return this.app.screen.height || this.container.clientHeight || 600; }

  resize(): void {
    if (this.destroyed || (this.app.renderer as { destroyed?: boolean }).destroyed) return;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (w > 1 && h > 1 && (this.app.screen.width !== w || this.app.screen.height !== h)) {
      this.app.renderer.resize(w, h);
    }
  }

  private tick(): void {
    if (this.destroyed || (this.app.renderer as { destroyed?: boolean }).destroyed) return;
    if (typeof document !== 'undefined' && document.hidden) { this.lastTick = performance.now(); return; }
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0.001, (now - this.lastTick) / 1000));
    this.lastTick = now;
    try {
      this.onTick?.(dt);
      this.app.render();
    } catch { /* ignore transient render errors during model swaps */ }
  }

  renderNow(): void {
    if (this.destroyed) return;
    try { this.app.render(); } catch { /* ignore */ }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.ro?.disconnect();
    this.ro = null;
    this.holder.removeChildren();
    try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
  }
}
