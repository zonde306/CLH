import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas } from '@pixi-spine/base';
import { Spine, AtlasAttachmentLoader, SkeletonJson, Skeleton, AnimationState } from '@pixi-spine/runtime-3.8';

PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });

export function assetUrl(assetRoot: string, rel: string): string {
  const root = assetRoot || 'library/';
  const base = new URL(root.endsWith('/') ? root : root + '/', location.href);
  return new URL(String(rel || '').split('/').map(encodeURIComponent).join('/'), base).href;
}

export function makeMediaResolver(assetRoot: string) {
  const root = assetRoot || 'library/';
  const apiBase = root.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string, variant = ''): Promise<Record<string, unknown>> => {
    const key = `${kind}|${u}|${variant}`;
    const mediaPromises = globalMediaCache;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}${variant ? `&v=${encodeURIComponent(variant)}` : ''}`;
    const p = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body || (!body.file && !body.atlas)) throw new Error(body?.error || `HTTP ${res.status}`);
        return body;
      })
      .catch(err => { mediaPromises.delete(key); throw err; });
    mediaPromises.set(key, p);
    return p;
  };
}

const globalMediaCache = new Map<string, Promise<Record<string, unknown>>>();

export interface SpineEntry {
  skeletonData: unknown;
  animations: string[];
  skins: string[];
  width: number;
  height: number;
  refs: number;
  lastUsed: number;
  dispose: () => void;
}

const spineCache = new Map<string, { entry: Promise<SpineEntry>; last: number }>();

function evictSpines() {
  while (spineCache.size > 10) {
    let oldestKey = '', oldest = Infinity;
    for (const [k, v] of spineCache) {
      if (v.last < oldest) { oldest = v.last; oldestKey = k; }
    }
    const item = spineCache.get(oldestKey);
    if (item) {
      item.entry.then(e => { if (e.refs <= 0) e.dispose(); }).catch(() => {});
    }
    spineCache.delete(oldestKey);
  }
}

function pagePmaMap(atlasText: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const lines = atlasText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.trim() !== line || line.includes(':')) continue;
    // Candidate page header: scan following non-indented colon lines for pma.
    let isPma = false, sawHeader = false;
    for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
      const sub = lines[j];
      if (!sub.trim()) break;
      if (sub.trim() !== sub) break; // indented region line -> no headers found
      if (sub.includes(':')) {
        sawHeader = true;
        if (/^pma\s*:\s*true\s*$/i.test(sub)) isPma = true;
      } else break;
    }
    if (sawHeader) out.set(line.trim(), isPma);
  }
  return out;
}

export function loadSpineAsset(jsonUrl: string, atlasUrl: string): Promise<SpineEntry> {
  const key = `${jsonUrl}|${atlasUrl}`;
  const hit = spineCache.get(key);
  if (hit) { hit.last = Date.now(); return hit.entry; }

  const entryPromise = (async (): Promise<SpineEntry> => {
    const [skelResp, atlasResp] = await Promise.all([fetch(jsonUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败（请先下载或检查网络）。');
    const skelJson = await skelResp.json();
    const atlasText = await atlasResp.text();
    const pmaMap = pagePmaMap(atlasText);

    const loadedBaseTextures: unknown[] = [];
    const atlas = await new Promise<TextureAtlas>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Spine 图集纹理加载超时')), 90000);
      let obj: TextureAtlas | null = null;
      try {
        obj = new TextureAtlas(atlasText, (path, cb) => {
          const pageUrl = new URL(path, atlasUrl).href;
          PIXI.Assets.load(pageUrl).then(tex => {
            const base = tex.baseTexture;
            base.alphaMode = pmaMap.get(path) ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
            loadedBaseTextures.push(base);
            cb(base);
          }).catch(() => cb(null));
        }, atlasObj => {
          clearTimeout(timer);
          if (atlasObj) resolve(atlasObj);
          else reject(new Error('Spine 图集页面缺失'));
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
      void obj;
    });

    try {
      const skeletonData = new SkeletonJson(new AtlasAttachmentLoader(atlas)).readSkeletonData(skelJson);
      const animations = (skeletonData.animations || []).map(a => a.name);
      const skins = (skeletonData.skins || []).map(s => s.name);
      const sk = (skelJson as { skeleton?: { width?: number; height?: number } }).skeleton || {};
      const entry: SpineEntry = {
        skeletonData,
        animations,
        skins,
        width: sk.width || 1024,
        height: sk.height || 1024,
        refs: 0,
        lastUsed: Date.now(),
        dispose: () => {
          for (const bt of loadedBaseTextures) {
            try { (bt as { destroy: () => void }).destroy(); } catch { /* ignore */ }
          }
        },
      };
      return entry;
    } catch (err) {
      for (const bt of loadedBaseTextures) {
        try { (bt as { destroy: () => void }).destroy(); } catch { /* ignore */ }
      }
      throw err;
    }
  })();

  spineCache.set(key, { entry: entryPromise, last: Date.now() });
  entryPromise.catch(() => spineCache.delete(key));
  evictSpines();
  return entryPromise;
}

export function applySkin(sp: any, skinName: string): boolean {
  if (!skinName || !sp?.skeleton) return false;
  const skins = sp.skeleton.data?.skins || [];
  const found = skins.find((s: { name: string }) => s.name === skinName);
  if (!found) return false;
  try {
    sp.skeleton.setSkin(found);
    sp.skeleton.setSlotsToSetupPose();
    sp.update(0);
    return true;
  } catch { return false; }
}

function applySkeletonSkin(skel: any, skinName: string): boolean {
  const skins = skel?.data?.skins || [];
  const found = skins.find((s: { name: string }) => s.name === skinName);
  if (!found) return false;
  try { skel.setSkin(found); skel.setSlotsToSetupPose(); skel.updateWorldTransform(); return true; } catch { return false; }
}

interface BoxAcc { minX: number; minY: number; maxX: number; maxY: number }

function accumulateSlotVertices(box: BoxAcc, slot: any): void {
  const att = slot?.attachment;
  if (slot.bone?.active === false || slot.color?.a < 0.02) return;
  if (!att || att.color?.a < 0.02 || typeof att.computeWorldVertices !== 'function') return;
  const isRegion = !!(att.offset && att.offset.length === 8 && typeof att.worldVerticesLength !== 'number');
  const count = isRegion ? 8 : Number(att.worldVerticesLength || 0);
  if (!count || count > 40000) return;
  const arr = new Float32Array(count * 2);
  try {
    if (isRegion) att.computeWorldVertices(slot, arr, 0, 2);
    else att.computeWorldVertices(slot, 0, count, arr, 0, 2);
  } catch { return; }
  for (let i = 0; i < count; i++) {
    const px = arr[i * 2], py = -arr[i * 2 + 1];
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
    if (px < box.minX) box.minX = px;
    if (px > box.maxX) box.maxX = px;
    if (py < box.minY) box.minY = py;
    if (py > box.maxY) box.maxY = py;
  }
}

/** Tight world-space AABB of currently attached visible region/mesh slots, converted to PIXI local coords (y down). */
function visibleSkeletonBounds(skel: any): { x: number; y: number; width: number; height: number } | null {
  const box: BoxAcc = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const slot of skel?.slots || []) accumulateSlotVertices(box, slot);
  const { minX, minY, maxX, maxY } = box;
  if (!Number.isFinite(minX) || maxX - minX < 4 || maxY - minY < 4) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Persistent single-canvas Spine stage that steps skeletons manually via setInterval so animations
 * advance smoothly even in background/headless tabs where requestAnimationFrame is throttled.
 */
export class SpineCanvas {
  container: HTMLElement;
  mount: HTMLElement;
  app: any;
  sp: any = null;
  entry: SpineEntry | null = null;
  baseBounds: { x: number; y: number; width: number; height: number } | null = null;
  timer: ReturnType<typeof setInterval>;
  observer: ResizeObserver;
  lastTime = 0;
  destroyed = false;
  currentAnimation = '';
  currentLoop = true;
  currentSkin = '';
  cover = false;
  boundsCache = new Map<string, { x: number; y: number; width: number; height: number }>();

  constructor(container: HTMLElement) {
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.mount = document.createElement('div');
    this.mount.className = 'asr-spine-mount';
    this.mount.style.cssText = 'position:absolute;inset:0;';
    container.append(this.mount);

    const w = Math.max(16, container.clientWidth || 640);
    const h = Math.max(16, container.clientHeight || 480);
    this.app = new PIXI.Application({
      backgroundAlpha: 0, width: w, height: h,
      resolution: window.devicePixelRatio || 1, autoDensity: true, antialias: true,
      preserveDrawingBuffer: true, powerPreference: 'low-power',
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%'; view.style.height = '100%'; view.style.display = 'block';
    this.mount.append(view);

    this.lastTime = Date.now();
    this.timer = setInterval(() => this.tick(), 33);
    this.observer = new ResizeObserver(() => { this.resize(); });
    this.observer.observe(container);
  }

  private tick() {
    if (this.destroyed || !this.app) return;
    if (!this.container.isConnected) return;
    const now = Date.now();
    const dt = Math.min(0.1, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;
    if (this.sp && this.container.clientWidth > 0) {
      try { this.sp.update(dt); } catch { /* ignore */ }
      try { this.app.render(); } catch { /* ignore */ }
    }
  }

  private resize() {
    if (this.destroyed || !this.app) return;
    const w = Math.max(16, this.container.clientWidth || 640);
    const h = Math.max(16, this.container.clientHeight || 480);
    this.app.renderer.resize(w, h);
    this.fit();
    this.renderNow();
  }

  setCover(cover: boolean) {
    this.cover = cover;
    if (this.sp) { this.fit(); this.renderNow(); }
  }

  setSkeleton(entry: SpineEntry, animation = '', loop = true, skinName = '') {
    this.clearSpine();
    this.entry = entry;
    entry.refs++;
    this.sp = new Spine(entry.skeletonData as never);
    this.sp.autoUpdate = false;
    this.app.stage.addChild(this.sp);
    if (skinName) applySkin(this.sp, skinName);
    this.computeBaseBounds();
    if (skinName) applySkin(this.sp, skinName);
    this.currentSkin = skinName;
    this.setAnimation(animation || entry.animations[0] || '', loop);
    this.fit();
    this.renderNow();
  }

  private computeBaseBounds() {
    if (!this.sp) return;
    try {
      const prev = this.sp.state.tracks.slice();
      void prev;
      this.sp.skeleton.setToSetupPose();
      this.sp.update(0);
      const b = this.sp.getLocalBounds();
      if (b && Number.isFinite(b.x) && b.width > 4 && b.height > 4) {
        this.baseBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      }
    } catch { /* ignore */ }
    if (!this.baseBounds || this.baseBounds.width < 4) {
      const d = this.sp.spineData || {};
      const dx = d.x ?? 0, dy = d.y ?? 0, dw = d.width || this.entry?.width || 1024, dh = d.height || this.entry?.height || 1024;
      this.baseBounds = { x: dx, y: -(dy + dh), width: dw, height: dh };
    }
  }

  setAnimation(name: string, loop = true): boolean {
    if (!this.sp || !name) return false;
    const anims: string[] = this.sp.spineData?.animations?.map((a: { name: string }) => a.name) || [];
    if (!anims.includes(name)) return false;
    try {
      this.sp.state.setAnimation(0, name, loop);
      this.currentAnimation = name;
      this.currentLoop = loop;
      this.sp.update(0);
      this.refreshPoseBounds();
      this.fit();
      this.renderNow();
      return true;
    } catch { return false; }
  }

  setSkin(name: string): boolean {
    if (!this.sp || !name) return false;
    const ok = applySkin(this.sp, name);
    if (ok) {
      this.currentSkin = name;
      if (this.currentAnimation) this.setAnimation(this.currentAnimation, this.currentLoop);
      else { this.refreshPoseBounds(); this.fit(); }
      this.renderNow();
    }
    return ok;
  }

  private refreshPoseBounds() {
    if (!this.sp) return;
    if (!this.cover) { this.computeBaseBounds(); return; }
    const key = `${this.currentSkin}|${this.currentAnimation}`;
    const cached = this.boundsCache.get(key);
    if (cached) { this.baseBounds = cached; return; }
    const b = this.samplePoseBounds(this.currentAnimation, this.currentLoop, this.currentSkin);
    if (b) {
      this.boundsCache.set(key, b);
      this.baseBounds = b;
    } else {
      this.computeBaseBounds();
    }
  }

  /** Compute tight visible mesh/region bounds across steady animation frames using a detached skeleton (never mutates the live display pose). */
  private samplePoseBounds(animName: string, loop: boolean, skinName: string) {
    if (!this.sp || !animName) return null;
    try {
      const skel = new Skeleton(this.sp.skeleton.data) as any;
      if (skinName && skinName !== 'default') applySkeletonSkin(skel, skinName);
      else if (this.sp.skeleton.skin && this.sp.skeleton.skin.name !== 'default') skel.setSkin(this.sp.skeleton.skin);
      skel.setToSetupPose();
      const state = new AnimationState(this.sp.state.data) as any;
      const anim = skel.data.animations.find((a: any) => a.name === animName);
      const dur = anim && anim.duration > 0 ? anim.duration : 1;
      state.setAnimation(0, animName, loop);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const samples = [0.15, 0.4, 0.65, 0.9];
      for (const frac of samples) {
        const t = Math.min(dur, Math.max(0.02, dur * frac));
        state.clearTracks();
        state.setAnimation(0, animName, loop);
        state.update(t);
        state.apply(skel);
        skel.update(0);
        skel.updateWorldTransform();
        const sb = visibleSkeletonBounds(skel);
        if (sb) {
          minX = Math.min(minX, sb.x); minY = Math.min(minY, sb.y);
          maxX = Math.max(maxX, sb.x + sb.width); maxY = Math.max(maxY, sb.y + sb.height);
        }
      }
      if (Number.isFinite(minX) && maxX - minX > 4 && maxY - minY > 4) {
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      }
    } catch { /* fall back to getLocalBounds */ }
    return null;
  }

  playSkinAnimate(anims: string[]) {
    if (!this.sp || !Array.isArray(anims)) return;
    const available: string[] = this.sp.spineData?.animations?.map((a: { name: string }) => a.name) || [];
    let track = 1;
    for (const a of anims) {
      if (available.includes(a) && track < 4) {
        try { this.sp.state.setAnimation(track++, a, false); } catch { /* ignore */ }
      }
    }
    this.renderNow();
  }

  fit(padding?: number) {
    if (!this.sp || !this.app) return;
    const b = this.baseBounds;
    const w = Math.max(16, this.container.clientWidth || 640);
    const h = Math.max(16, this.container.clientHeight || 480);
    const bw = b && b.width > 4 ? b.width : (this.entry?.width || 1024);
    const bh = b && b.height > 4 ? b.height : (this.entry?.height || 1024);
    const bx = b ? b.x : 0, by = b ? b.y : -bh;
    const pad = padding ?? (this.cover ? 1.02 : 0.96);
    const ratio = this.cover ? Math.max(w / bw, h / bh) : Math.min(w / bw, h / bh);
    const scale = (ratio * pad) || 0.1;
    this.sp.scale.set(scale, scale);
    this.sp.position.set(w / 2 - (bx + bw / 2) * scale, h / 2 - (by + bh / 2) * scale);
  }

  renderNow() {
    if (!this.app || this.destroyed) return;
    try { this.app.render(); } catch { /* ignore */ }
  }

  clearSpine() {
    if (this.sp) {
      try { this.app?.stage.removeChild(this.sp); this.sp.destroy({ children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.sp = null;
    }
    if (this.entry) {
      this.entry.refs = Math.max(0, this.entry.refs - 1);
      this.entry = null;
    }
    this.baseBounds = null;
    this.boundsCache.clear();
  }

  clear() { this.clearSpine(); this.renderNow(); }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.timer);
    this.observer.disconnect();
    this.clearSpine();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
  }
}
