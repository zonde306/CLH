import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas } from '@pixi-spine/base';
import { Spine, AtlasAttachmentLoader, SkeletonJson } from '@pixi-spine/runtime-3.8';

PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });

export function assetUrl(assetRoot: string, rel: string): string {
  const root = assetRoot || 'library/';
  const base = new URL(root.endsWith('/') ? root : root + '/', location.href);
  return new URL(String(rel || '').split('/').map(encodeURIComponent).join('/'), base).href;
}

const globalMediaCache = new Map<string, Promise<Record<string, unknown>>>();

export function makeMediaResolver(assetRoot: string) {
  const root = assetRoot || 'library/';
  const apiBase = root.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string, variant = ''): Promise<Record<string, unknown>> => {
    const key = `${kind}|${u}|${variant}`;
    const hit = globalMediaCache.get(key);
    if (hit) return hit;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}${variant ? `&v=${encodeURIComponent(variant)}` : ''}`;
    const p = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body || (!body.file && !body.atlas)) throw new Error(body?.error || `HTTP ${res.status}`);
        return body as Record<string, unknown>;
      })
      .catch(err => { globalMediaCache.delete(key); throw err; });
    globalMediaCache.set(key, p);
    return p;
  };
}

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
    for (const [key, value] of spineCache) {
      if (value.last < oldest) { oldest = value.last; oldestKey = key; }
    }
    const item = spineCache.get(oldestKey);
    if (item) item.entry.then(entry => { if (entry.refs <= 0) entry.dispose(); }).catch(() => {});
    spineCache.delete(oldestKey);
  }
}

function pagePmaMap(atlasText: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const lines = atlasText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.trim() !== line || line.includes(':')) continue;
    let isPma = false, sawHeader = false;
    for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
      const sub = lines[j];
      if (!sub.trim()) break;
      if (sub.trim() !== sub) break;
      if (sub.includes(':')) {
        sawHeader = true;
        if (/^pma\s*:\s*true\s*$/i.test(sub)) isPma = true;
      } else break;
    }
    if (sawHeader) out.set(line.trim(), isPma);
  }
  return out;
}

/** Convert legacy Spine 3.6/3.7 JSON (skins map, array curves) into the 3.8 shape expected by @pixi-spine/runtime-3.8. */
export function normalizeSpineJson(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') throw new Error('Spine JSON 无效');
  const json = JSON.parse(JSON.stringify(raw));
  const skeleton = json.skeleton || (json.skeleton = {});
  const version = String(skeleton.spine || '');
  const parts = version.split('.').map(Number);
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const oldVersion = !version || major < 3 || (major === 3 && minor < 8);

  if (json.skins && !Array.isArray(json.skins)) {
    const skins: Array<{ name: string; attachments: Record<string, unknown> }> = [];
    for (const [name, slots] of Object.entries(json.skins as Record<string, unknown>)) {
      if (!slots || typeof slots !== 'object') continue;
      skins.push({ name, attachments: slots as Record<string, unknown> });
    }
    json.skins = skins;
  }
  if (version && !/^3\.8\./.test(version)) skeleton.spine = '3.8.99';

  if (oldVersion && json.animations && typeof json.animations === 'object') {
    const fixCurve = (frame: Record<string, unknown>) => {
      const curve = frame.curve;
      if (Array.isArray(curve) && curve.length === 4) {
        frame.curve = Number(curve[0]);
        frame.c2 = Number(curve[1]);
        frame.c3 = Number(curve[2]);
        frame.c4 = Number(curve[3]);
      }
    };
    const walkTimelines = (timelines: Record<string, unknown>) => {
      for (const timeline of Object.values(timelines || {})) {
        if (!timeline) continue;
        if (Array.isArray(timeline)) {
          for (const frame of timeline) if (frame && typeof frame === 'object') fixCurve(frame as Record<string, unknown>);
        } else if (typeof timeline === 'object') {
          // 3.6 deform timeline: { skin: { slot: { attachment: [frames] } } } or { slot: { attachment: [frames] } }
          for (const level of Object.values(timeline as Record<string, unknown>)) {
            if (!level || typeof level !== 'object') continue;
            if (Array.isArray(level)) {
              for (const frame of level) if (frame && typeof frame === 'object') fixCurve(frame as Record<string, unknown>);
            } else {
              for (const frames of Object.values(level as Record<string, unknown>)) {
                if (!Array.isArray(frames)) continue;
                for (const frame of frames) if (frame && typeof frame === 'object') fixCurve(frame as Record<string, unknown>);
              }
            }
          }
        }
      }
    };
    for (const anim of Object.values(json.animations as Record<string, unknown>)) {
      if (!anim || typeof anim !== 'object') continue;
      walkTimelines(anim as Record<string, unknown>);
    }
  }
  return json;
}

export function loadSpineAsset(jsonUrl: string, atlasUrl: string): Promise<SpineEntry> {
  const key = `${jsonUrl}|${atlasUrl}`;
  const hit = spineCache.get(key);
  if (hit) { hit.last = Date.now(); return hit.entry; }

  const entryPromise = (async (): Promise<SpineEntry> => {
    const [skelResp, atlasResp] = await Promise.all([fetch(jsonUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败（请先下载或检查网络）。');
    const skelRaw = await skelResp.json();
    const atlasText = await atlasResp.text();
    const pmaMap = pagePmaMap(atlasText);
    const skelJson = normalizeSpineJson(skelRaw);

    const loadedBaseTextures: Array<{ destroy: () => void }> = [];
    const atlas = await new Promise<TextureAtlas>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Spine 图集纹理加载超时')), 90000);
      try {
        new TextureAtlas(atlasText, (path, cb) => {
          const pageUrl = new URL(path, atlasUrl).href;
          PIXI.Assets.load(pageUrl).then(tex => {
            const base = (tex as { baseTexture: any }).baseTexture;
            base.alphaMode = pmaMap.get(path) ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
            loadedBaseTextures.push(base);
            cb(base);
          }).catch(() => cb(null));
        }, (atlasObj) => {
          clearTimeout(timer);
          if (atlasObj) resolve(atlasObj);
          else reject(new Error('Spine 图集页面缺失'));
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });

    try {
      const skeletonData = new SkeletonJson(new AtlasAttachmentLoader(atlas)).readSkeletonData(skelJson as never);
      const animations = (skeletonData.animations || []).map(a => a.name);
      const skins = (skeletonData.skins || []).map(s => s.name);
      const sk = (skelJson.skeleton as { width?: number; height?: number } | undefined) || {};
      return {
        skeletonData,
        animations,
        skins,
        width: Number(sk.width) || 1024,
        height: Number(sk.height) || 1024,
        refs: 0,
        lastUsed: Date.now(),
        dispose: () => {
          for (const bt of loadedBaseTextures) {
            try { bt.destroy(); } catch { /* ignore */ }
          }
        },
      };
    } catch (error) {
      for (const bt of loadedBaseTextures) {
        try { bt.destroy(); } catch { /* ignore */ }
      }
      throw error;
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
  const found = skins.find((skin: { name: string }) => skin.name === skinName);
  if (!found) return false;
  try {
    sp.skeleton.setSkin(found);
    sp.skeleton.setSlotsToSetupPose();
    sp.update(0);
    return true;
  } catch { return false; }
}

/**
 * Persistent single-canvas Spine stage that steps skeletons manually via setInterval so animations
 * advance even in background/headless tabs where requestAnimationFrame is throttled.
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

  constructor(container: HTMLElement) {
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.mount = document.createElement('div');
    this.mount.className = 'sakura-spine-mount';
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
      else { this.computeBaseBounds(); this.fit(); }
      this.renderNow();
    }
    return ok;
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
      try {
        this.app?.stage.removeChild(this.sp);
        this.sp.destroy({ children: true, texture: false, baseTexture: false });
      } catch { /* ignore */ }
      this.sp = null;
    }
    if (this.entry) {
      this.entry.refs = Math.max(0, this.entry.refs - 1);
      this.entry = null;
    }
    this.baseBounds = null;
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
