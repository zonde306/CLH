import { Spine, PIXI, loadSpine42, applySpineAnimation } from './spine42.ts';

interface ModelInfoLike {
  id?: string;
  file?: string;
  skel?: string;
  atlas?: string;
  kind?: string;
  label?: string;
  animations?: string[];
  defaultAnimation?: string;
}

export class YokujoPlayer {
  host: HTMLElement;
  app: import('pixi.js').Application | null = null;
  sp: Spine | null = null;
  statusEl: HTMLDivElement;
  assetRoot = 'library/';
  animations: string[] = [];
  currentAnim = '';
  loadToken = 0;
  destroyed = false;
  isPortrait = false;
  baseBounds: { x: number; y: number; width: number; height: number } | null = null;
  resizeObs: ResizeObserver | null = null;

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
    this.statusEl.className = 'yb-player-status';
    this.statusEl.textContent = '正在准备 Spine 模型…';
    host.append(this.statusEl);
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(host);
  }

  private ensureApp(): void {
    if (this.app) return;
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width || 800));
    const h = Math.max(280, Math.round(rect.height || 600));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
      preserveDrawingBuffer: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.host.insertBefore(view, this.statusEl);
  }

  private clearModel(): void {
    if (this.sp) {
      try { this.sp.parent?.removeChild(this.sp); this.sp.destroy({ texture: false, baseTexture: false } as never); } catch { /* ignore */ }
      this.sp = null;
    }
    this.baseBounds = null;
  }

  async load(model: ModelInfoLike, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.destroyed = false;
    this.ensureApp();
    this.clearModel();
    this.statusEl.hidden = false;
    this.statusEl.textContent = '正在加载 Spine 模型…';

    const skel = String(model?.skel || model?.file || '').trim();
    const atlas = String(model?.atlas || (skel ? skel.replace(/\.json$/, '.atlas') : '')).trim();
    if (!skel || !atlas) throw new Error('模型缺少 skel/atlas 路径');
    this.isPortrait = model.kind === 'portrait' || !!model.id?.startsWith('role-spine-');
    const cacheKey = model.id || skel;
    const data = await loadSpine42(cacheKey, this.assetRoot, { skel, atlas });
    if (this.destroyed || token !== this.loadToken) return;

    const sp = new Spine(data.skeletonData);
    this.sp = sp;
    this.app!.stage.addChild(sp);
    this.animations = data.animations.slice();
    const initial = options.animation || model.defaultAnimation || (data.animations.includes('idle01') ? 'idle01' : this.animations[0] || '');
    this.currentAnim = applySpineAnimation(sp, initial, this.isPortrait || !initial.startsWith('in'), !this.isPortrait && initial.startsWith('in') ? initial : undefined);
    if (!this.isPortrait && initial.startsWith('in') && data.animations.includes(model.defaultAnimation || 'idle01')) {
      const idle = model.defaultAnimation && data.animations.includes(model.defaultAnimation) ? model.defaultAnimation : 'idle01';
      sp.state.clearTracks();
      sp.state.setAnimation(0, initial, false);
      sp.state.addAnimation(0, idle, true, 0);
      this.currentAnim = idle;
    }
    sp.update(0);
    try {
      const b = sp.getLocalBounds();
      if (b && b.width > 1 && b.height > 1) this.baseBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch { /* ignore */ }
    this.layout();
    this.syncSelects(model);
    this.statusEl.hidden = true;
  }

  private syncSelects(source?: ModelInfoLike): void {
    if (source && Array.isArray(source.animations)) source.animations.splice(0, source.animations.length, ...this.animations);
    const pairs: Array<[string, string]> = [['motion-stage', 'animation-select'], ['inline-motion-stage', 'inline-animation-select']];
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.getElementById(selId) as HTMLSelectElement | null;
      if (!sel || !this.animations.length) continue;
      const prev = sel.value;
      sel.replaceChildren(...this.animations.map(a => new Option(a, a)));
      sel.disabled = false;
      sel.value = this.animations.includes(prev) ? prev : (this.animations[0] || '');
    }
  }

  layout(): void {
    if (!this.app || this.destroyed || !this.sp || !this.baseBounds) return;
    const rect = this.host.getBoundingClientRect();
    const w = rect.width || 600, h = rect.height || 600;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    const b = this.baseBounds;
    this.sp.scale.set(1, 1);
    const s = Math.min(w / b.width, h / b.height) * (this.isPortrait ? 0.94 : 0.97);
    this.sp.scale.set(s, s);
    if (this.isPortrait) {
      this.sp.position.set(w / 2 - (b.x + b.width / 2) * s, h * 0.99 - (b.y + b.height) * s);
    } else {
      this.sp.position.set(w / 2 - (b.x + b.width / 2) * s, h / 2 - (b.y + b.height / 2) * s);
    }
  }

  setAnimation(name: string): void {
    if (!name || !this.sp) return;
    this.currentAnim = applySpineAnimation(this.sp, name, true);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.clearModel();
    try { this.app?.destroy(true); } catch { /* ignore */ }
    this.app = null;
    this.statusEl.remove();
  }
}
