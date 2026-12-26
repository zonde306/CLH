// Spine 3.8 binary loader (pixi-spine runtime-3.8) + multi-track stage for osayurrequest.
import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas } from '@pixi-spine/base';
import { Spine, AtlasAttachmentLoader, SkeletonBinary, Skin } from '@pixi-spine/runtime-3.8';

export interface ResolvedMedia {
  file: string;
  kind?: string;
  skel?: string;
  atlas?: string;
  pages?: string[];
  url?: string;
  absUrl: string;
  [key: string]: unknown;
}

const mediaCache = new Map<string, Promise<ResolvedMedia>>();

export function baseUrlOf(assetRoot?: string): string {
  const root = assetRoot || '/games/osayurrequest/library/';
  return root.replace(/library\/.*$/, '');
}

export function libraryUrl(assetRoot: string | undefined, rel: string): string {
  const base = (assetRoot || '/games/osayurrequest/library/').replace(/\/?$/, '/');
  return base + String(rel).split('/').map(encodeURIComponent).join('/');
}

export function resolveMedia(assetRoot: string | undefined, kind: string, u: string, variant?: string): Promise<ResolvedMedia> {
  const key = `${baseUrlOf(assetRoot)}|${kind}|${u}|${variant || ''}`;
  if (!mediaCache.has(key)) {
    const q = new URLSearchParams({ k: kind, u });
    if (variant) q.set('v', variant);
    const url = `${baseUrlOf(assetRoot)}api/media-resolve?${q}`;
    const p = fetch(url, { cache: 'no-store' }).then(async res => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.error) throw new Error(data?.error || `资源加载失败（HTTP ${res.status}）`);
      const absUrl = data.url ? baseUrlOf(assetRoot) + data.url : libraryUrl(assetRoot, data.file || '');
      return { ...data, absUrl } as ResolvedMedia;
    });
    mediaCache.set(key, p);
    p.catch(() => mediaCache.delete(key));
  }
  return mediaCache.get(key)!;
}

export interface SpineEntry {
  skeletonData: any;
  animations: string[];
  skins: string[];
  defaultSkin: string;
  defaultAnimation: string;
  pages: PIXI.BaseTexture[];
  refs: number;
  disposed: boolean;
  lastUsed: number;
  dispose(): void;
}

const spineCache = new Map<string, SpineEntry>();
const MAX_SPINE_CACHE = 20;

function makeDefaultAnimation(animations: string[]): string {
  if (animations.includes('idle')) return 'idle';
  const idleLike = animations.find(a => /idle/i.test(a));
  return idleLike || animations[0] || '';
}

function evictSpines() {
  const all = [...spineCache.values()].sort((a, b) => a.lastUsed - b.lastUsed);
  for (const e of all) {
    if (spineCache.size <= MAX_SPINE_CACHE) break;
    if (e.refs > 0) continue;
    e.dispose();
  }
}

// Some official .atlas region rects overhang the PNG size by 1-2px (Laya tolerates it,
// pixi Texture.frame asserts). Compute the union of region bounds to pad the canvas.
function computeAtlasBounds(text: string): { maxW: number; maxH: number } {
  const lines = String(text || '').split(/\r?\n/);
  let maxW = 0;
  let maxH = 0;
  let rot = false;
  let x = 0;
  let y = 0;
  let seenXy = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.includes(':')) {
      seenXy = false;
      continue;
    }
    const [k, rest] = line.split(':');
    const key = k.trim();
    const val = (rest || '').trim();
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

export async function loadSpine(assetRoot: string | undefined, spineKey: string): Promise<SpineEntry> {
  const res = await resolveMedia(assetRoot, 'spine', spineKey);
  const skelRel = res.skel || res.file;
  const atlasRel = res.atlas || '';
  const pageRels = Array.isArray(res.pages) ? res.pages : [];
  const key = `${baseUrlOf(assetRoot)}|${skelRel}`;
  const cached = spineCache.get(key);
  if (cached && !cached.disposed) {
    cached.refs++;
    cached.lastUsed = Date.now();
    evictSpines();
    return cached;
  }
  const skelUrl = libraryUrl(assetRoot, skelRel);
  const atlasUrl = libraryUrl(assetRoot, atlasRel);
  const [skelRes, atlasRes] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
  if (!skelRes.ok) throw new Error(`Spine 骨骼读取失败（HTTP ${skelRes.status}）`);
  if (!atlasRes.ok) throw new Error(`Spine 图集读取失败（HTTP ${atlasRes.status}）`);
  const [skelBuf, atlasText] = await Promise.all([skelRes.arrayBuffer(), atlasRes.text()]);
  const pageUrlByBase = new Map<string, string>();
  for (const pr of pageRels) {
    const name = pr.split('/').pop() || pr;
    pageUrlByBase.set(name, libraryUrl(assetRoot, pr));
  }
  const bounds = computeAtlasBounds(atlasText);
  const pageTextures: PIXI.BaseTexture[] = [];
  const atlas: TextureAtlas = await new Promise((resolve, reject) => {
    let settled = false;
    let atlasObj: TextureAtlas | null = null;
    try {
      atlasObj = new TextureAtlas(atlasText, (path: string, cb: (tex: PIXI.BaseTexture) => void) => {
        const baseName = path.split('/').pop() || path;
        const pageUrl = pageUrlByBase.get(baseName) || new URL(path, atlasUrl).href;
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
            const isPma = Boolean(atlasObj?.pages?.some((pg: any) => pg.name === baseName && pg.pma));
            bt.alphaMode = isPma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
            pageTextures.push(bt);
            cb(bt);
          } catch (err) {
            if (!settled) { settled = true; reject(err instanceof Error ? err : new Error(String(err))); }
          }
        };
        img.onerror = () => {
          if (!settled) { settled = true; reject(new Error(`Spine 贴图加载失败：${baseName}`)); }
        };
        img.src = pageUrl;
      }, () => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(atlasObj as TextureAtlas); }
      });
      const timer = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error(`Spine 图集加载超时：${spineKey}`)); }
      }, 45000);
    } catch (err) {
      settled = true;
      reject(err);
    }
  });

  const loader = new AtlasAttachmentLoader(atlas);
  const binary = new SkeletonBinary(loader);
  const skeletonData = binary.readSkeletonData(new Uint8Array(skelBuf));
  const animations: string[] = (skeletonData.animations || []).map((a: any) => a.name);
  const skins: string[] = (skeletonData.skins || []).map((s: any) => s.name);
  const entry: SpineEntry = {
    skeletonData,
    animations,
    skins,
    defaultSkin: skins[0] || 'default',
    defaultAnimation: makeDefaultAnimation(animations),
    pages: pageTextures,
    refs: 1,
    disposed: false,
    lastUsed: Date.now(),
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      spineCache.delete(key);
      for (const bt of this.pages) {
        try { bt.destroy(); } catch { /* ignore */ }
      }
    },
  };
  spineCache.set(key, entry);
  evictSpines();
  return entry;
}

export function releaseSpine(entry: SpineEntry | null | undefined) {
  if (!entry || entry.disposed) return;
  entry.refs = Math.max(0, entry.refs - 1);
  entry.lastUsed = Date.now();
  evictSpines();
}

export function combinedSkin(skel: any, names: string[], fallbackSkin?: string): any {
  const clean = (names || []).filter(n => n && skel.data?.findSkin?.(n));
  if (!clean.length) {
    const def = fallbackSkin && skel.data?.findSkin?.(fallbackSkin) ? fallbackSkin : (skel.skin?.name || 'default');
    return skel.data?.findSkin?.(def) || skel.data?.skins?.[0] || null;
  }
  const defSkin = (fallbackSkin && skel.data?.findSkin?.(fallbackSkin)) || skel.data?.findSkin?.('default');
  if (clean.length === 1 && clean[0] === defSkin?.name) return defSkin;
  const merged: any = new Skin(clean.join('+'));
  // Expression-only skins (face_00_*) only carry facial attachments; layer them over the default skin.
  const needBase = Boolean(defSkin && !clean.includes(defSkin.name) && clean.some(n => /^(?:face_|exp_)/i.test(n)));
  if (needBase && defSkin) merged.addSkin(defSkin);
  for (const name of clean) {
    const found = skel.data.findSkin(name);
    if (!found) continue;
    if (typeof merged.addSkin === 'function') merged.addSkin(found);
    else if (found.attachments) {
      for (const k of Object.keys(found.attachments)) {
        merged.attachments[k] = { ...(merged.attachments[k] || {}), ...found.attachments[k] };
      }
    }
  }
  return merged;
}

export interface SpineFitOptions {
  mode?: 'portrait' | 'cg' | 'contain' | 'spine-cg';
  scaleMult?: number;
  dxRatio?: number;
  dyRatio?: number;
  nativeScale?: number;
  dx?: number;
  dy?: number;
}

export class SpineStage {
  container: HTMLElement;
  app: PIXI.Application;
  holder: PIXI.Container;
  sp: Spine | null = null;
  entry: SpineEntry | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ro: ResizeObserver | null = null;
  private lastTick = 0;
  private lastTrackCount = 0;
  private fitOpts: SpineFitOptions = {};
  onReady: ((entry: SpineEntry, anims: string[]) => void) | null = null;
  onComplete: ((trackIndex: number) => void) | null = null;

  constructor(container: HTMLElement, widthHint = 800, heightHint = 600) {
    this.container = container;
    const w = Math.max(64, container.clientWidth || widthHint);
    const h = Math.max(64, container.clientHeight || heightHint);
    this.app = new PIXI.Application({
      width: w,
      height: h,
      backgroundAlpha: 0,
      antialias: true,
      autoStart: false,
      preserveDrawingBuffer: true,
    });
    this.holder = new PIXI.Container();
    this.app.stage.addChild(this.holder);
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    container.appendChild(view);
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(container);
    }
    this.lastTick = performance.now();
    this.timer = setInterval(() => this.tick(), 33);
  }

  private resize() {
    if (!this.app || (this.app.renderer as any).destroyed) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!w || !h) return;
    if (this.app.screen.width !== w || this.app.screen.height !== h) this.app.renderer.resize(w, h);
    this.fit(this.fitOpts);
  }

  private tick() {
    if (!this.sp || (this.app.renderer as any).destroyed) return;
    if (typeof document !== 'undefined' && document.hidden) { this.lastTick = performance.now(); return; }
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0.001, (now - this.lastTick) / 1000));
    this.lastTick = now;
    try {
      this.sp.update(dt);
      this.app.render();
    } catch { /* ignore transient render error during swap */ }
  }

  setModel(entry: SpineEntry, opts: {
    anims?: string[];
    loop?: boolean;
    skins?: string[];
    skin?: string;
    fit?: SpineFitOptions;
    fitAfterUpdate?: boolean;
  } = {}) {
    if (this.sp) {
      this.holder.removeChild(this.sp);
      try { this.sp.destroy(); } catch { /* ignore */ }
      this.sp = null;
    }
    if (this.entry && this.entry !== entry) releaseSpine(this.entry);
    this.entry = entry;
    entry.lastUsed = Date.now();
    const sp = new Spine(entry.skeletonData);
    this.sp = sp;
    this.holder.addChild(sp);
    this.lastTrackCount = 0;
    this.fitOpts = opts.fit || { mode: 'portrait' };
    let skinNames: string[] = [];
    if (opts.skins?.length) skinNames = opts.skins;
    else if (opts.skin) skinNames = [opts.skin];
    const skin = combinedSkin(sp.skeleton, skinNames, entry.defaultSkin);
    if (skin) { sp.skeleton.setSkin(skin); sp.skeleton.setSlotsToSetupPose(); }
    let anims: string[] = [];
    if (opts.anims?.length) anims = opts.anims;
    else if (entry.defaultAnimation) anims = [entry.defaultAnimation];
    this.playLayers(anims, opts.loop !== false);
    sp.update(0.05);
    sp.skeleton.updateWorldTransform();
    sp.state.addListener({
      complete: (trackEntry: any) => {
        if (this.sp === sp) this.onComplete?.(trackEntry.trackIndex);
      },
    });
    this.fit(this.fitOpts);
    this.app.render();
    this.onReady?.(entry, anims);
  }

  setSkin(nameOrNames: string | string[]) {
    if (!this.sp || !this.entry) return;
    const names = Array.isArray(nameOrNames) ? nameOrNames : [nameOrNames];
    const curAnims = this.currentAnimations();
    const skin = combinedSkin(this.sp.skeleton, names, this.entry.defaultSkin);
    if (skin) { this.sp.skeleton.setSkin(skin); this.sp.skeleton.setSlotsToSetupPose(); }
    if (curAnims.length) this.playLayers(curAnims, true);
    this.sp.skeleton.updateWorldTransform();
    this.app.render();
  }

  currentAnimations(): string[] {
    if (!this.sp) return [];
    const out: string[] = [];
    for (let i = 0; i < this.lastTrackCount; i++) {
      const cur = this.sp.state.getCurrent(i);
      out.push(cur?.animation?.name || '');
    }
    return out.filter(Boolean);
  }

  playLayers(anims: string[], loop = true) {
    if (!this.sp || !anims.length) return;
    const state: any = this.sp.state;
    for (let i = 0; i < anims.length; i++) {
      const name = anims[i];
      if (!name || !this.entry?.animations.includes(name)) continue;
      state.setAnimation(i, name, loop);
    }
    const upto = Math.max(this.lastTrackCount, anims.length, 6);
    for (let i = anims.length; i < upto; i++) {
      try { state.setEmptyAnimation(i, 0.15); } catch { /* ignore */ }
    }
    this.lastTrackCount = anims.length;
  }

  setLoop(loop: boolean) {
    if (!this.sp) return;
    for (let i = 0; i < Math.max(1, this.lastTrackCount); i++) {
      const cur = this.sp.state.getCurrent(i);
      if (cur) cur.loop = loop;
    }
  }

  fit(opts: SpineFitOptions = {}) {
    if (!this.sp) return;
    if (opts && Object.keys(opts).length) this.fitOpts = opts;
    const o = this.fitOpts || {};
    const sp = this.sp;
    if (o.mode === 'spine-cg') {
      const W0 = this.app.screen.width || this.container.clientWidth || 800;
      const H0 = this.app.screen.height || this.container.clientHeight || 450;
      const k = W0 / 1770;
      const s0 = (o.nativeScale && o.nativeScale > 0 ? o.nativeScale : 0.5) * k;
      sp.scale.set(s0, s0);
      sp.position.set(W0 / 2 + (o.dx || 0) * k, H0 / 2 - (o.dy || 0) * k);
      this.app.render();
      return;
    }
    sp.scale.set(1, 1);
    sp.position.set(0, 0);
    // Apply current animation pose to compute real mesh vertex positions before measuring bounds.
    try { sp.update(0); } catch { /* ignore */ }
    sp.skeleton.updateWorldTransform();
    const b = sp.getLocalBounds();
    const bw = Math.max(1, b.width || 1);
    const bh = Math.max(1, b.height || 1);
    const W = this.app.screen.width || this.container.clientWidth || 800;
    const H = this.app.screen.height || this.container.clientHeight || 600;
    const isPortrait = (o.mode || 'portrait') === 'portrait';
    const availW = W * (isPortrait ? 0.92 : 0.97);
    const availH = H * (isPortrait ? 0.90 : 0.96);
    const s = Math.min(availW / bw, availH / bh) * (o.scaleMult || 1);
    sp.scale.set(s, s);
    const cx = W / 2 + (o.dxRatio || 0) * W;
    const cy = H * 0.5 + (o.dyRatio || 0) * H;
    let px = cx - (b.x + bw / 2) * s;
    let py = cy - (b.y + bh / 2) * s;
    // Keep model on screen even if dx/dy is large in design units.
    const boxLeft = px + b.x * s;
    const boxTop = py + b.y * s;
    const boxRight = boxLeft + bw * s;
    const boxBottom = boxTop + bh * s;
    if (boxRight < W * 0.15) px += W * 0.15 - boxRight;
    if (boxLeft > W * 0.85) px -= boxLeft - W * 0.85;
    if (boxBottom < H * 0.15) py += H * 0.15 - boxBottom;
    if (boxTop > H * 0.85) py -= boxTop - H * 0.85;
    sp.position.set(px, py);
    this.app.render();
  }

  clearModel() {
    if (this.sp) {
      this.holder.removeChild(this.sp);
      try { this.sp.destroy(); } catch { /* ignore */ }
      this.sp = null;
    }
  }

  destroy() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.ro) { this.ro.disconnect(); this.ro = null; }
    this.clearModel();
    releaseSpine(this.entry);
    this.entry = null;
    try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
  }
}
