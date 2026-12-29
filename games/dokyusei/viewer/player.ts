export interface FrameModelTarget {
  kind?: string;
  file?: string;
  frames?: string[];
  fps?: number;
  animations?: string[];
  defaultAnimation?: string;
  [key: string]: unknown;
}

export function assetUrl(assetRoot: string, rel: string): string {
  const encoded = String(rel || '').split('/').map(encodeURIComponent).join('/');
  return new URL(encoded, new URL(assetRoot || 'library/', location.href)).href;
}

export function parseFpsFromLabel(label: string, fallback = 12): number {
  const m = /(\d{1,2})\s*fps/i.exec(String(label || ''));
  if (m) return Math.max(2, Math.min(60, Number(m[1])));
  if (String(label || '').includes('慢')) return 8;
  if (String(label || '').includes('快')) return 20;
  return fallback;
}

/** Lightweight frame-sequence player for anime CG groups (anime_xxxxN). */
export class DokyuseiPlayer {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  statusEl: HTMLDivElement;
  assetRoot = 'library/';
  model: FrameModelTarget | null = null;
  images: Array<HTMLImageElement | null> = [];
  frameIndex = 0;
  fps = 12;
  currentAnim = '';
  destroyed = false;
  rafId = 0;
  lastTick = 0;
  loadToken = 0;

  constructor(host: HTMLElement) {
    this.host = host;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.style.overflow = 'hidden';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'dk-motion-canvas';
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
    this.ctx = this.canvas.getContext('2d');
    this.statusEl = document.createElement('div');
    this.statusEl.className = 'dk-motion-status';
    this.statusEl.textContent = '正在加载动画…';
    this.statusEl.style.cssText = 'position:absolute;left:10px;bottom:10px;padding:4px 8px;font-size:12px;color:#fff;background:rgba(0,0,0,.55);border-radius:4px;pointer-events:none;z-index:2';
    host.append(this.canvas, this.statusEl);
    this.tick = this.tick.bind(this);
  }

  async load(model: FrameModelTarget, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.destroyed = false;
    this.model = model;
    this.assetRoot = options?.assetRoot || 'library/';
    const frames = (model?.frames && model.frames.length ? model.frames : (model?.file && !String(model.file).startsWith('anim-') ? [model.file] : []));
    if (!frames.length) throw new Error('没有可播放的动画帧');
    this.fps = Number(model?.fps) > 0 ? Number(model.fps) : 12;
    this.currentAnim = '';
    if (options?.animation) this.setAnimation(options.animation);
    this.frameIndex = 0;
    this.lastTick = 0;
    this.images = Array.from({ length: frames.length }, () => null);
    this.resizeCanvas();

    // Preload in parallel; draw as soon as individual frames become available
    let loaded = 0;
    await Promise.all(frames.map((rel, idx) => new Promise<void>((resolve) => {
      const img = new Image();
      img.onload = () => {
        if (token !== this.loadToken || this.destroyed) { resolve(); return; }
        this.images[idx] = img;
        loaded++;
        this.statusEl.textContent = `已加载 ${loaded}/${frames.length} 帧`;
        if (loaded === 1) { this.statusEl.remove(); this.drawCurrent(); }
        resolve();
      };
      img.onerror = () => { resolve(); };
      img.src = assetUrl(this.assetRoot, rel);
    })));

    if (token !== this.loadToken || this.destroyed) return;
    if (loaded === 0) throw new Error('动画帧图片全部加载失败');
    this.statusEl.remove();
    cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(this.tick);
  }

  setAnimation(name: string): void {
    if (!this.model) return;
    this.currentAnim = name;
    this.fps = parseFpsFromLabel(name, Number(this.model.fps) || 12);
  }

  private resizeCanvas(): void {
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(64, Math.round((rect.width || 540) * Math.min(window.devicePixelRatio || 1, 2)));
    const h = Math.max(64, Math.round((rect.height || 720) * Math.min(window.devicePixelRatio || 1, 2)));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
  }

  private drawCurrent(): void {
    if (!this.ctx || !this.images.length) return;
    const { width: cw, height: ch } = this.canvas;
    this.ctx.fillStyle = '#0a0b12';
    this.ctx.fillRect(0, 0, cw, ch);
    let img = this.images[this.frameIndex];
    if (!img) {
      for (let d = 1; d < this.images.length; d++) {
        img = this.images[(this.frameIndex + d) % this.images.length];
        if (img) break;
      }
    }
    if (!img || !img.naturalWidth) return;
    const scale = Math.min(cw / img.naturalWidth, ch / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    this.ctx.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  }

  private tick(now: number): void {
    if (this.destroyed || !this.model) return;
    const interval = 1000 / Math.max(1, this.fps);
    if (!this.lastTick || now - this.lastTick >= interval) {
      const steps = this.lastTick ? Math.max(1, Math.floor((now - this.lastTick) / interval)) : 1;
      this.frameIndex = (this.frameIndex + steps) % this.images.length;
      this.lastTick = now;
      this.drawCurrent();
    }
    this.rafId = requestAnimationFrame(this.tick);
  }

  destroy(): void {
    this.destroyed = true;
    this.loadToken++;
    cancelAnimationFrame(this.rafId);
    this.model = null;
    this.images = [];
    try { this.canvas.remove(); this.statusEl.remove(); } catch { /* ignore */ }
  }
}
