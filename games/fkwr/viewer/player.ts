import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { PixiFactory, WorldClock } from '@md5crypt/dragonbones-pixi';

export interface ModelInfo {
  u?: string;
  file?: string;
  atlas?: string;
  textures?: string[];
  armature?: string;
  kind?: string;
  label?: string;
  animations?: string[];
  defaultAnimation?: string;
  [key: string]: unknown;
}

export function assetUrl(assetRoot: string, rel: string): string {
  const base = new URL(assetRoot || 'library/', location.href);
  const clean = String(rel || '').replace(/^\/+/, '').split('?')[0];
  return new URL(clean.split('/').map(segment => encodeURIComponent(segment)).join('/'), base).href;
}

const factory = PixiFactory.factory;
let keySeq = 0;

function loadBaseTexture(url: string): Promise<PIXI.BaseTexture> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const bt = new PIXI.BaseTexture(img, { scaleMode: PIXI.SCALE_MODES.LINEAR });
      bt.update();
      resolve(bt);
    };
    img.onerror = () => reject(new Error('模型贴图加载失败。'));
    img.src = url;
  });
}

async function fetchJson<T = any>(url: string, what: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${what}读取失败（HTTP ${response.status}）`);
  return await response.json() as T;
}

export class FkwrPlayer {
  host: HTMLElement;
  app: PIXI.Application | null = null;
  disp: any = null;
  clock = new WorldClock();
  rafId = 0;
  lastTick = 0;
  stageRoot: PIXI.Container | null = null;
  staticImg: HTMLImageElement | null = null;
  resizeObs: ResizeObserver | null = null;
  statusEl: HTMLDivElement;
  loadToken = 0;
  destroyed = false;
  assetRoot = 'library/';
  animations: string[] = [];
  currentAnim = '';
  loop = true;
  dbKey = '';
  taKey = '';
  baseTexture: PIXI.BaseTexture | null = null;
  fitTimer: number | null = null;
  onResizeLayout: (() => void) | null = null;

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
    (host as HTMLElement & { __fkwPlayer?: FkwrPlayer }).__fkwPlayer = this;

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'fkw-player-status';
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
      autoStart: false,
      sharedTicker: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'fkw-player-canvas';
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.host.append(view);
    this.stageRoot = new PIXI.Container();
    this.app.stage.addChild(this.stageRoot);
    this.lastTick = performance.now();
    const loop = (now: number) => {
      if (this.destroyed || !this.app) return;
      const dt = Math.min(0.08, Math.max(0.001, (now - this.lastTick) / 1000));
      this.lastTick = now;
      try {
        this.clock.advanceTime(dt);
        this.app.render();
      } catch { /* ignore invalid frame */ }
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private clearContent(): void {
    if (this.fitTimer !== null) { window.clearTimeout(this.fitTimer); this.fitTimer = null; }
    if (this.disp) {
      try { this.disp.removeFromParent?.(); } catch { /* ignore */ }
      try { this.disp.dispose?.(); } catch { /* ignore */ }
      this.disp = null;
    }
    if (this.stageRoot) {
      try { this.stageRoot.removeChildren(); } catch { /* ignore */ }
    }
    if (this.staticImg) { this.staticImg.remove(); this.staticImg = null; }
    if (this.dbKey) { try { factory.removeDragonBonesData(this.dbKey); } catch { /* ignore */ } this.dbKey = ''; }
    if (this.taKey) { try { factory.removeTextureAtlasData(this.taKey); } catch { /* ignore */ } this.taKey = ''; }
    if (this.baseTexture) { try { this.baseTexture.destroy(); } catch { /* ignore */ } this.baseTexture = null; }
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
    if (!this.disp) return;
    try {
      this.disp.position.set(0, 0);
      this.disp.scale.set(1, 1);
      let bounds = this.disp.getLocalBounds();
      if (!isFinite(bounds.width) || !isFinite(bounds.height) || bounds.width < 1 || bounds.height < 1) bounds = this.disp.getBounds();
      const bw = Math.max(1, bounds.width);
      const bh = Math.max(1, bounds.height);
      const scale = Math.min(width / bw, height / bh) * 0.96;
      this.disp.scale.set(scale, scale);
      const cx = bounds.x + bw / 2;
      const cy = bounds.y + bh / 2;
      this.disp.position.set(width / 2 - cx * scale, height / 2 - cy * scale);
    } catch { /* ignore bounds failure */ }
  }

  private scheduleLayout(): void {
    if (this.fitTimer !== null) window.clearTimeout(this.fitTimer);
    this.fitTimer = window.setTimeout(() => {
      this.fitTimer = null;
      if (!this.destroyed) this.layout();
    }, 180);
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
    const isImage = /\.(png|jpe?g|webp|gif)$/i.test(file);
    if (isImage) {
      const img = document.createElement('img');
      img.className = 'fkw-player-image';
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

    const atlasFile = String(target.atlas || '');
    const textures = Array.isArray(target.textures) ? target.textures : [];
    const textureFile = String(textures[0] || '');
    if (!file || !atlasFile || !textureFile) {
      this.statusEl.textContent = '不支持的模型类型';
      throw new Error('不支持的模型类型');
    }

    this.ensureApp();
    const dbKey = `fkwr-db-${++keySeq}`;
    const taKey = `fkwr-ta-${keySeq}`;
    this.dbKey = dbKey;
    this.taKey = taKey;
    try {
      const [skeRaw, texJson, baseTexture] = await Promise.all([
        fetchJson(assetUrl(this.assetRoot, file), '骨骼文件'),
        fetchJson(assetUrl(this.assetRoot, atlasFile), '贴图集描述'),
        loadBaseTexture(assetUrl(this.assetRoot, textureFile)),
      ]);
      this.baseTexture = baseTexture;
      if (this.destroyed || token !== this.loadToken) return;
      factory.parseDragonBonesData(skeRaw, dbKey);
      factory.parseTextureAtlasData(texJson, baseTexture, taKey);

      const armatureName = String(target.armature || skeRaw?.armature?.[0]?.name || 'Armature');
      let disp = factory.buildArmatureDisplay(armatureName, {
        dragonBonesName: dbKey,
        textureAtlasName: taKey,
        clock: this.clock,
        throwOnError: false,
      });
      if (!disp) {
        const fallback = String(skeRaw?.armature?.[0]?.name || 'Armature');
        disp = factory.buildArmatureDisplay(fallback, {
          dragonBonesName: dbKey,
          textureAtlasName: taKey,
          clock: this.clock,
          throwOnError: true,
        });
      }
      if (!disp) throw new Error('骨骼组装失败。');
      this.disp = disp;
      this.stageRoot?.addChild(disp);

      const runtimeAnims: string[] = Array.isArray(disp.animation?.animationNames) ? disp.animation.animationNames.slice() : [];
      const modelAnims: string[] = Array.isArray(target.animations) && target.animations.length ? target.animations : [];
      this.animations = (modelAnims.length ? modelAnims : runtimeAnims).filter((name: string) => runtimeAnims.includes(name));
      if (!this.animations.length) this.animations = runtimeAnims;

      const wanted = String(options.animation || target.defaultAnimation || '');
      const pick = this.animations.includes(wanted) ? wanted : (this.animations[0] || '');
      this.currentAnim = pick;
      if (pick) {
        try { disp.animation.play(pick, 0); } catch { /* ignore */ }
      }
      this.clock.advanceTime(0.016);
      this.layout();
      try { this.app?.render(); } catch { /* ignore */ }
      this.statusEl.hidden = true;
      this.scheduleLayout();
      window.setTimeout(() => { if (!this.destroyed && token === this.loadToken) this.layout(); }, 450);
    } catch (error) {
      if (token === this.loadToken && !this.destroyed) {
        this.statusEl.hidden = false;
        this.statusEl.textContent = '模型加载失败';
      }
      throw error;
    }
  }

  async setAnimation(name: string, loop = true): Promise<void> {
    if (!name || !this.disp) return;
    const target = this.animations.includes(name) ? name : (this.animations[0] || name);
    if (!target) return;
    this.loop = loop;
    this.currentAnim = target;
    try {
      this.disp.animation.play(target, loop ? 0 : 1);
      this.clock.advanceTime(0.016);
      this.layout();
      this.app?.render();
      this.scheduleLayout();
    } catch { /* ignore */ }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.clearContent();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.stageRoot = null;
    this.statusEl.remove();
    if ((this.host as HTMLElement & { __fkwPlayer?: unknown }).__fkwPlayer === this) {
      delete (this.host as HTMLElement & { __fkwPlayer?: unknown }).__fkwPlayer;
    }
  }
}

export default FkwrPlayer;
