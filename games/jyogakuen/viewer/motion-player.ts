/** 动态 CG 帧表播放器：读取 4700×4200（5 列 × 6 行，单格 940×700）序列帧图，按 movie.json 的 frame/fps/loop 循环播放。 */
const FRAME_W = 940;
const FRAME_H = 700;
const COLS = 5;

function encodePath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

export class JyogakuenMotionPlayer {
  host: HTMLElement;
  canvas: HTMLCanvasElement | null = null;
  ctx: CanvasRenderingContext2D | null = null;
  img: HTMLImageElement | null = null;
  assetRoot = 'library/';
  model: any = null;
  rafId: number | null = null;
  loadToken = 0;
  startTime = 0;
  frameIndex = 0;
  destroyed = false;
  loaded = false;

  constructor(host: HTMLElement) {
    this.host = host;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    this.host.style.overflow = 'hidden';
    (this.host as HTMLElement & { __jyMotionPlayer?: JyogakuenMotionPlayer }).__jyMotionPlayer = this;
  }

  private ensureCanvas(): HTMLCanvasElement {
    if (this.canvas) return this.canvas;
    const canvas = document.createElement('canvas');
    canvas.className = 'jy-motion-canvas';
    canvas.width = FRAME_W;
    canvas.height = FRAME_H;
    canvas.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;background:#05070c;';
    this.host.replaceChildren(canvas);
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    return canvas;
  }

  private drawFrame(index: number): void {
    if (!this.ctx || !this.img) return;
    const total = Math.max(1, Number(this.model?.frame) || 1);
    const i = Math.max(0, Math.min(total - 1, index));
    this.frameIndex = i;
    const sx = (i % COLS) * FRAME_W;
    const sy = Math.floor(i / COLS) * FRAME_H;
    this.ctx.clearRect(0, 0, FRAME_W, FRAME_H);
    this.ctx.drawImage(this.img, sx, sy, FRAME_W, FRAME_H, 0, 0, FRAME_W, FRAME_H);
  }

  private tick = (now: number): void => {
    if (this.destroyed || !this.model) return;
    const fps = Math.max(1, Number(this.model.fps) || 12);
    const total = Math.max(1, Number(this.model.frame) || 1);
    const loop = this.model.loop !== false;
    if (!this.startTime) this.startTime = now;
    const elapsed = (now - this.startTime) / 1000;
    let index = Math.floor(elapsed * fps);
    if (loop) index %= total;
    else if (index >= total - 1) { index = total - 1; this.drawFrame(index); this.rafId = null; return; }
    if (index !== this.frameIndex) this.drawFrame(index);
    this.rafId = requestAnimationFrame(this.tick);
  };

  async load(model: any, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    this.destroy();
    const token = ++this.loadToken;
    this.destroyed = false;
    this.model = model;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    if (!model?.file) throw new Error('动态 CG 文件缺失。');
    const src = String(this.assetRoot).endsWith('/') ? String(this.assetRoot) + encodePath(model.file) : `${this.assetRoot}/${encodePath(model.file)}`;
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('动态 CG 加载超时。')), 30000);
        const done = () => { clearTimeout(timer); resolve(); };
        const fail = () => { clearTimeout(timer); reject(new Error('动态 CG 读取失败。')); };
        if (img.complete && img.naturalWidth > 0) done();
        else {
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', fail, { once: true });
        }
      });
    } catch (error) {
      if (token === this.loadToken) { this.destroy(); }
      throw error;
    }
    if (token !== this.loadToken || this.destroyed) return;
    this.img = img;
    this.ensureCanvas();
    this.startTime = 0;
    this.frameIndex = -1;
    this.drawFrame(0);
    this.loaded = true;
    this.rafId = requestAnimationFrame(this.tick);
  }

  setAnimation(_name: string): void {
    if (!this.img || this.destroyed) return;
    if (this.rafId != null) cancelAnimationFrame(this.rafId);
    this.startTime = 0;
    this.frameIndex = -1;
    this.drawFrame(0);
    this.rafId = requestAnimationFrame(this.tick);
  }

  destroy(): void {
    this.destroyed = true;
    this.loadToken++;
    this.loaded = false;
    if (this.rafId != null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    if (this.ctx && this.canvas) { try { this.ctx.clearRect(0, 0, FRAME_W, FRAME_H); } catch { /* ignore */ } }
    this.img = null;
    this.canvas = null;
    this.ctx = null;
    this.model = null;
    this.frameIndex = 0;
    this.startTime = 0;
    this.host.replaceChildren();
  }
}
