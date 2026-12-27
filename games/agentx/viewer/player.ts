import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, safeSetAnimation, placeSpine,
} from './spine41.ts';

interface ModelInfo {
  id?: string;
  kind?: string;
  character?: string;
  charId?: number | string;
  stem?: string;
  modelKey?: string;
  mediaType?: string;
  videoKey?: string;
  defaultAnimation?: string;
  animations?: string[];
}

export class AgentXPlayer {
  host: HTMLElement;
  viewport: HTMLDivElement;
  selectEl: HTMLSelectElement;
  video: HTMLVideoElement | null = null;
  app: any = null;
  sp: any = null;
  container: any = null;
  spBounds = { x: 0, y: 0, width: 1000, height: 2000 };
  assetRoot = 'library/';
  resolveMedia: (kind: string, u: string) => Promise<any>;
  rafId: number | null = null;
  lastTime = 0;
  loadToken = 0;
  destroyed = false;
  mode: 'spine' | 'video' = 'spine';

  constructor(host: HTMLElement) {
    this.host = host;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.style.overflow = 'hidden';
    this.viewport = document.createElement('div');
    this.viewport.style.cssText = 'position:absolute;inset:0;overflow:hidden;';
    host.appendChild(this.viewport);
    this.selectEl = document.createElement('select');
    this.selectEl.className = 'ax-anim-select';
    this.selectEl.title = '切换立绘动作';
    this.selectEl.style.cssText = 'position:absolute;top:8px;right:8px;z-index:15;max-width:48%;font-size:12px;padding:2px 6px;border-radius:6px;background:rgba(15,23,42,.85);color:#e2e8f0;border:1px solid rgba(148,163,184,.4);display:none;';
    this.selectEl.addEventListener('change', e => {
      e.stopPropagation();
      this.setAnimation(this.selectEl.value);
      this.app?.render();
    });
    host.appendChild(this.selectEl);
    this.resolveMedia = makeMediaResolver('library/');
    // Expose debug/test handle on host element.
    (this.host as HTMLElement & { __axPlayer?: AgentXPlayer }).__axPlayer = this;
  }

  findShellSelect(): HTMLSelectElement | null {
    const inline = document.getElementById('inline-motion-stage');
    const modal = document.getElementById('motion-dialog');
    if (inline && inline.contains(this.host)) return document.getElementById('inline-animation-select') as HTMLSelectElement | null;
    if (modal && modal.contains(this.host)) return document.getElementById('animation-select') as HTMLSelectElement | null;
    return null;
  }

  ensureApp(): void {
    if (this.app) return;
    const rect = this.viewport.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || this.viewport.clientWidth || 800));
    const h = Math.max(320, Math.round(rect.height || this.viewport.clientHeight || 600));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true, autoStart: false,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    this.app.view.style.cssText = 'width:100%;height:100%;display:block;';
    this.container = new PIXI.Container();
    this.app.stage.addChild(this.container);
    this.viewport.replaceChildren(this.app.view);
    this.resizeObs = new ResizeObserver(() => {
      if (!this.app || this.mode !== 'spine') return;
      const r = this.viewport.getBoundingClientRect();
      if (!r.width || !r.height) return;
      this.app.renderer.resize(Math.round(r.width), Math.round(r.height));
      this.layoutSpine();
      this.app.render();
    });
    this.resizeObs.observe(this.viewport);
    this.startLoop();
  }

  resizeObs: ResizeObserver | null = null;

  layoutSpine(): void {
    if (!this.app || !this.sp) return;
    const r = this.viewport.getBoundingClientRect();
    const w = r.width || this.app.renderer.width;
    const h = r.height || this.app.renderer.height;
    placeSpine(this.sp, this.spBounds, 'contain', w / 2, h / 2, w, h, 0.94);
  }

  startLoop(): void {
    const tick = (now: number) => {
      if (this.destroyed || !this.app) return;
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTime ? Math.min(0.1, (now - this.lastTime) / 1000) : 1 / 60;
      this.lastTime = now;
      if (this.sp && this.mode === 'spine') {
        try { this.sp.update(dt); } catch { /* ignore */ }
      }
      try { this.app.render(); } catch { /* ignore */ }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopVideo(): void {
    if (!this.video) return;
    try { this.video.pause(); } catch { /* ignore */ }
    this.video.removeAttribute('src');
    try { this.video.load(); } catch { /* ignore */ }
    this.video.remove();
    this.video = null;
  }

  clearSpine(): void {
    if (this.sp && this.container) {
      try { this.container.removeChild(this.sp); } catch { /* ignore */ }
      try { this.sp.destroy(); } catch { /* ignore */ }
    }
    this.sp = null;
  }

  async load(model: ModelInfo, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    const assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.assetRoot = assetRoot;
    this.resolveMedia = makeMediaResolver(assetRoot);
    this.selectEl.style.display = 'none';
    this.selectEl.replaceChildren();

    const inlineControls = this.host.id === 'inline-motion-stage' ? document.getElementById('inline-motion-controls') : null;
    if (model.mediaType === 'video' || model.videoKey) {
      this.mode = 'video';
      if (inlineControls) inlineControls.style.display = 'none';
      this.clearSpine();
      if (this.resizeObs) { this.resizeObs.disconnect(); this.resizeObs = null; }
      if (this.app) { try { this.app.destroy(true, { children: true }); } catch { /* ignore */ } this.app = null; }
      this.stopVideo();
      const key = model.videoKey || model.stem || '';
      if (!key) throw new Error('视频模型缺少键');
      const res = await this.resolveMedia('video', key);
      if (this.destroyed || token !== this.loadToken) return;
      const v = document.createElement('video');
      v.playsInline = true;
      v.controls = true;
      v.loop = !/_end$/i.test(key);
      v.muted = true;
      v.autoplay = true;
      v.style.cssText = 'width:100%;height:100%;object-fit:contain;background:#05070d;display:block;';
      v.src = this.toAssetUrl(res.file);
      this.video = v;
      this.viewport.replaceChildren(v);
      try { await v.play(); } catch { /* autoplay gesture required; native controls available */ }
      return;
    }

    this.mode = 'spine';
    if (inlineControls) inlineControls.style.display = '';
    this.stopVideo();
    this.ensureApp();
    const stem = String(model.stem || model.modelKey?.split('_')[0] || model.charId || model.character || '');
    if (!stem) throw new Error('立绘模型缺少编号');
    const res = await this.resolveMedia('spine', stem);
    const assetData = await loadSpineFromMedia(`${assetRoot}|spine|${res.modelKey || stem}`, assetRoot, res);
    if (this.destroyed || token !== this.loadToken) return;
    this.clearSpine();
    this.sp = createSpine41(assetData);
    this.container.addChild(this.sp);

    const names: string[] = assetData.animations || [];
    this.selectEl.replaceChildren(...names.map(n => new Option(n, n)));
    this.selectEl.style.display = names.length ? 'block' : 'none';

    const shellSel = this.findShellSelect();
    if (shellSel && names.length) {
      const cur = shellSel.value;
      shellSel.replaceChildren(...names.map(n => new Option(n, n)));
      shellSel.value = names.includes(cur) ? cur : names[0];
    }

    let wanted = options.animation || model.defaultAnimation || '';
    if (shellSel && names.includes(shellSel.value)) wanted = shellSel.value;
    if (wanted === 'Normal') wanted = '';
    this.currentAnimation = safeSetAnimation(this.sp, wanted, true);
    if (this.selectEl && names.length) this.selectEl.value = this.currentAnimation;
    this.layoutSpine();
    try { this.app.render(); } catch { /* ignore */ }
  }

  currentAnimation = '';

  setAnimation(name: string): void {
    if (!this.sp || this.mode !== 'spine' || !name) return;
    this.currentAnimation = safeSetAnimation(this.sp, name, true);
    if (this.selectEl.value !== this.currentAnimation && Array.from(this.selectEl.options).some(o => o.value === this.currentAnimation)) {
      this.selectEl.value = this.currentAnimation;
    }
    this.layoutSpine();
    try { this.app?.render(); } catch { /* ignore */ }
  }

  toAssetUrl(file: string): string {
    if (!file) return '';
    if (/^https?:\/\//i.test(file)) return file;
    const root = this.assetRoot || 'library/';
    const cleanRoot = root.endsWith('/') ? root : `${root}/`;
    const encoded = file.split('/').map(encodeURIComponent).join('/');
    return new URL(encoded, new URL(cleanRoot, location.href)).href;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.host.id === 'inline-motion-stage') {
      const ic = document.getElementById('inline-motion-controls');
      if (ic) ic.style.display = '';
    }
    this.loadToken++;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    if (this.resizeObs) { this.resizeObs.disconnect(); this.resizeObs = null; }
    this.stopVideo();
    try { this.sp?.destroy(); } catch { /* ignore */ }
    this.sp = null;
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    this.viewport.remove();
    this.selectEl.remove();
  }
}
