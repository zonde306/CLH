import * as PIXI from 'pixi.js';
import { L2DInstance, coreUrlForAssetRoot } from './live2d.ts';

export interface ModelInfo {
  u?: string;
  file?: string;
  kind?: string;
  label?: string;
  cover?: string;
  animations?: string[];
  defaultAnimation?: string;
  [key: string]: unknown;
}

export function assetUrl(assetRoot: string, rel: string): string {
  const base = new URL(assetRoot || 'library/', location.href);
  const clean = String(rel || '').replace(/^\/+/, '');
  return new URL(clean.split('/').map(segment => encodeURIComponent(segment)).join('/'), base).href;
}

export class SenmetsuPlayer {
  host: HTMLElement;
  app: PIXI.Application | null = null;
  l2d: L2DInstance | null = null;
  stageRoot: PIXI.Container | null = null;
  staticImg: HTMLImageElement | null = null;
  videoEl: HTMLVideoElement | null = null;
  resizeObs: ResizeObserver | null = null;
  statusEl: HTMLDivElement;
  loadToken = 0;
  destroyed = false;
  assetRoot = 'library/';
  animations: string[] = [];
  currentAnim = '';
  loop = true;
  private fitTimer: number | null = null;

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
    (host as HTMLElement & { __senPlayer?: SenmetsuPlayer }).__senPlayer = this;

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'sen-player-status';
    this.statusEl.textContent = '正在加载模型…';
    host.append(this.statusEl);
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(host);
  }

  private ensureApp(): void {
    if (this.app) return;
    const rect = this.host.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width || 800));
    const height = Math.max(240, Math.round(rect.height || 540));
    this.app = new PIXI.Application({
      width,
      height,
      backgroundAlpha: 0,
      antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      preserveDrawingBuffer: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.host.append(view);
    this.stageRoot = new PIXI.Container();
    this.app.stage.addChild(this.stageRoot);
  }

  private clearContent(): void {
    if (this.l2d) { try { this.l2d.destroy(); } catch { /* ignore */ } this.l2d = null; }
    if (this.stageRoot) {
      try { this.stageRoot.removeChildren(); } catch { /* ignore */ }
    }
    if (this.staticImg) { this.staticImg.remove(); this.staticImg = null; }
    if (this.videoEl) {
      try { this.videoEl.pause(); this.videoEl.removeAttribute('src'); this.videoEl.load(); } catch { /* ignore */ }
      this.videoEl.remove();
      this.videoEl = null;
    }
    this.animations = [];
    this.currentAnim = '';
  }

  private layout(): void {
    if (!this.app || this.destroyed) return;
    const rect = this.host.getBoundingClientRect();
    const width = rect.width || 600;
    const height = rect.height || 480;
    if (width < 2 || height < 2) return;
    if (this.app.renderer.width !== Math.round(width) || this.app.renderer.height !== Math.round(height)) {
      this.app.renderer.resize(Math.round(width), Math.round(height));
    }
    if (!this.stageRoot || !this.l2d?.display) return;
    const display = this.l2d.display;
    try {
      display.position.set(0, 0);
      display.scale.set(1, 1);
      const bounds = display.getLocalBounds();
      const bw = Math.max(1, bounds.width);
      const bh = Math.max(1, bounds.height);
      const scale = Math.min(width / bw, height / bh) * 0.98;
      display.scale.set(scale, scale);
      const cx = bounds.x + bw / 2;
      const cy = bounds.y + bh / 2;
      display.position.set(width / 2 - cx * scale, height / 2 - cy * scale);
    } catch { /* ignore */ }
  }

  async load(model: ModelInfo, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.destroyed = false;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.clearContent();
    this.statusEl.hidden = false;
    this.statusEl.textContent = '正在加载模型…';

    const target: ModelInfo = model || {};
    const file = String(target.file || '');
    const isVideo = target.kind === 'video' || /\.mp4$/i.test(file);
    const isImage = !isVideo && /\.(png|jpe?g|webp|gif)$/i.test(file);
    const isL2d = !isVideo && !isImage && (target.kind === 'l2d' || /\.model3\.json$/i.test(file));

    if (isVideo) {
      const video = document.createElement('video');
      video.className = 'sen-player-video';
      video.controls = true;
      video.playsInline = true;
      video.loop = true;
      video.preload = 'auto';
      if (target.cover) video.poster = assetUrl(this.assetRoot, String(target.cover));
      video.src = assetUrl(this.assetRoot, file);
      Object.assign(video.style, {
        position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: 'contain', background: '#02040a', display: 'block',
      });
      this.videoEl = video;
      this.host.append(video);
      this.animations = Array.isArray(target.animations) && target.animations.length ? [...target.animations] : ['播放'];
      this.currentAnim = this.animations[0];
      this.statusEl.hidden = true;
      await video.play().catch(() => { /* user gesture required */ });
      return;
    }

    if (isImage) {
      const img = document.createElement('img');
      img.className = 'sen-player-image';
      img.alt = target.label || '立绘';
      img.src = assetUrl(this.assetRoot, file);
      Object.assign(img.style, {
        position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: 'contain', display: 'block',
      });
      await new Promise<void>(resolve => {
        img.onload = () => resolve();
        img.onerror = () => resolve();
      });
      if (this.destroyed || token !== this.loadToken) return;
      this.staticImg = img;
      this.host.append(img);
      this.statusEl.hidden = true;
      return;
    }

    if (!isL2d) {
      this.statusEl.textContent = '不支持的模型类型';
      throw new Error('不支持的模型类型');
    }

    this.ensureApp();
    const model3Url = assetUrl(this.assetRoot, file);
    const l2d = new L2DInstance(this.stageRoot!);
    this.l2d = l2d;
    await l2d.init({ model3Url, coreUrl: coreUrlForAssetRoot(this.assetRoot) });
    if (this.destroyed || token !== this.loadToken) {
      try { l2d.destroy(); } catch { /* ignore */ }
      if (this.l2d === l2d) this.l2d = null;
      return;
    }
    const discovered = l2d.animations;
    this.animations = Array.isArray(target.animations) && target.animations.length ? [...target.animations] : discovered;
    const wanted = String(options.animation || target.defaultAnimation || '');
    const pick = this.animations.includes(wanted) ? wanted : (this.animations.includes('1') ? '1' : this.animations[0]);
    this.currentAnim = pick || '';
    if (pick) await l2d.playMotion(pick, true, 3).catch(() => {});
    this.layout();
    this.statusEl.hidden = true;
    if (this.fitTimer !== null) window.clearTimeout(this.fitTimer);
    this.fitTimer = window.setTimeout(() => {
      if (this.destroyed || token !== this.loadToken) return;
      try { l2d.refreshNativeSize(); } catch { /* ignore */ }
      this.layout();
    }, 500);
  }

  async setAnimation(name: string, loop?: boolean): Promise<void> {
    if (!name) return;
    const useLoop = loop ?? this.loop;
    this.currentAnim = name;
    if (this.videoEl) {
      this.videoEl.loop = useLoop;
      await this.videoEl.play().catch(() => {});
      return;
    }
    if (this.l2d) {
      await this.l2d.playMotion(name, useLoop, 3);
      this.layout();
      window.setTimeout(() => { if (!this.destroyed) this.layout(); }, 150);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    if (this.fitTimer !== null) { window.clearTimeout(this.fitTimer); this.fitTimer = null; }
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.clearContent();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.stageRoot = null;
    this.statusEl.remove();
    if ((this.host as HTMLElement & { __senPlayer?: unknown }).__senPlayer === this) {
      delete (this.host as HTMLElement & { __senPlayer?: unknown }).__senPlayer;
    }
  }
}

export default SenmetsuPlayer;
