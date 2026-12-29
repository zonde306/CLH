import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas } from '@pixi-spine/base';
import { Spine, AtlasAttachmentLoader, SkeletonBinary } from '@pixi-spine/runtime-4.0';

export interface ModelTarget {
  kind?: string;
  video?: string;
  skel?: string;
  atlas?: string;
  pages?: Array<{ name: string; file: string; pma?: boolean }>;
  animations?: string[];
  defaultAnimation?: string;
  [key: string]: unknown;
}

export function assetUrl(assetRoot: string, rel: string): string {
  const encoded = String(rel || '').split('/').map(encodeURIComponent).join('/');
  return new URL(encoded, new URL(assetRoot || 'library/', location.href)).href;
}

type SpineInstance = InstanceType<typeof Spine>;

export class DemoinnPlayer {
  host: HTMLElement;
  app: PIXI.Application | null = null;
  assetRoot = 'library/';
  sp: SpineInstance | null = null;
  modelLayer: PIXI.Container | null = null;
  videoEl: HTMLVideoElement | null = null;
  resizeObs: ResizeObserver | null = null;
  destroyed = false;
  loadToken = 0;
  currentAnim = '';
  animations: string[] = [];
  defaultAnimation = '';
  statusEl: HTMLDivElement;

  constructor(host: HTMLElement) {
    this.host = host;
    if (host.classList.contains('portrait-motion')) {
      host.style.position = 'absolute';
      host.style.inset = '0 0 34px';
      host.style.width = 'auto';
      host.style.height = 'auto';
      host.style.minHeight = '0';
    } else if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }
    host.style.overflow = 'hidden';
    this.statusEl = document.createElement('div');
    this.statusEl.className = 'di-player-status';
    this.statusEl.textContent = '正在加载模型…';
    this.ensureApp();
    host.append(this.statusEl);
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(host);
  }

  private ensureApp(): void {
    if (this.app || this.destroyed) return;
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(200, Math.round(rect.width || 540));
    const h = Math.max(200, Math.round(rect.height || 800));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    view.style.position = 'absolute';
    view.style.inset = '0';
    this.host.prepend(view);
    this.modelLayer = new PIXI.Container();
    this.app.stage.addChild(this.modelLayer);
  }

  private clearModel(): void {
    if (this.sp) { try { this.sp.destroy(); } catch { /* ignore */ } }
    this.sp = null;
    if (this.videoEl) { try { this.videoEl.pause(); this.videoEl.remove(); } catch { /* ignore */ } }
    this.videoEl = null;
  }

  async load(model: ModelTarget, opts: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    if (this.destroyed) return;
    const token = ++this.loadToken;
    if (opts.assetRoot) this.assetRoot = opts.assetRoot;
    this.clearModel();
    this.ensureApp();
    this.statusEl.textContent = '正在加载…';
    this.statusEl.style.display = '';

    if (model.kind === 'video' || (model.video && !model.skel)) {
      const src = assetUrl(this.assetRoot, model.video || '');
      const v = document.createElement('video');
      v.className = 'di-player-video';
      v.src = src;
      v.controls = true;
      v.loop = true;
      v.playsInline = true;
      v.autoplay = true;
      v.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#05060b;z-index:3;';
      if (this.app) (this.app.view as HTMLCanvasElement).style.visibility = 'hidden';
      this.host.append(v);
      this.videoEl = v;
      this.statusEl.style.display = 'none';
      v.play().catch(() => { /* user gesture needed */ });
      v.onloadeddata = () => { if (token === this.loadToken) this.statusEl.style.display = 'none'; };
      v.onerror = () => { if (token === this.loadToken) { this.statusEl.textContent = '视频加载失败'; this.statusEl.style.display = ''; } };
      return;
    }

    if (this.app) (this.app.view as HTMLCanvasElement).style.visibility = 'visible';
    try {
      const skelUrl = assetUrl(this.assetRoot, model.skel || '');
      const atlasUrl = assetUrl(this.assetRoot, model.atlas || '');
      const [skelRes, atlasRes] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
      if (!skelRes.ok) throw new Error(`skeleton HTTP ${skelRes.status}`);
      if (!atlasRes.ok) throw new Error(`atlas HTTP ${atlasRes.status}`);
      const skelBuf = await skelRes.arrayBuffer();
      const atlasText = await atlasRes.text();
      if (token !== this.loadToken || this.destroyed) return;

      const pages = model.pages || [];
      const atlas = new TextureAtlas(atlasText, (pageName: string, done: (bt: PIXI.BaseTexture) => void) => {
        const lower = String(pageName).toLowerCase();
        const baseLower = lower.split('/').pop() || lower;
        const found = pages.find(p => p.name === pageName)
          || pages.find(p => p.name.toLowerCase() === lower)
          || pages.find(p => (p.name.split('/').pop() || '').toLowerCase() === baseLower)
          || pages[0];
        done(PIXI.BaseTexture.from(assetUrl(this.assetRoot, found ? found.file : String(pageName))));
      });
      const sd = new SkeletonBinary(new AtlasAttachmentLoader(atlas)).readSkeletonData(new Uint8Array(skelBuf));
      if (token !== this.loadToken || this.destroyed) return;

      const sp = new Spine(sd);
      this.animations = sd.animations.map(a => a.name);
      this.defaultAnimation = model.defaultAnimation || this.animations[0] || '';
      const wanted = opts.animation || this.defaultAnimation;
      const anim = this.animations.includes(wanted) ? wanted : this.defaultAnimation;
      if (anim) sp.state.setAnimation(0, anim, true);
      this.currentAnim = anim || '';
      this.sp = sp;
      this.modelLayer?.addChild(sp);
      this.layout();
      this.statusEl.style.display = 'none';
    } catch (err) {
      if (token !== this.loadToken) return;
      this.statusEl.textContent = `模型加载失败：${(err as Error).message}`;
      this.statusEl.style.display = '';
    }
  }

  setAnimation(name: string): void {
    if (!this.sp || !name) return;
    if (this.animations.length && !this.animations.includes(name)) return;
    this.currentAnim = name;
    this.sp.state.setAnimation(0, name, true);
    this.sp.update(0);
    this.layout();
  }

  layout(): void {
    if (!this.app || this.destroyed) return;
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(200, Math.round(rect.width || 540));
    const h = Math.max(200, Math.round(rect.height || 800));
    if (Math.abs(this.app.screen.width - w) > 2 || Math.abs(this.app.screen.height - h) > 2) {
      this.app.renderer.resize(w, h);
    }
    if (!this.sp) return;
    const sp = this.sp;
    sp.state.update(0);
    sp.state.apply(sp.skeleton);
    sp.skeleton.updateWorldTransform();
    const b = sp.getLocalBounds();
    if (!b.width || !b.height) return;
    const s = Math.min(w / b.width, h / b.height) * 0.94;
    sp.scale.set(s, s);
    sp.position.set(w / 2 - (b.x + b.width / 2) * s, h / 2 - (b.y + b.height / 2) * s);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    this.resizeObs?.disconnect();
    this.clearModel();
    if (this.app) {
      try { this.app.destroy(true); } catch { /* ignore */ }
      this.app = null;
    }
    this.statusEl.remove();
  }
}
