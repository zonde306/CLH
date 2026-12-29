import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { Spine } from '@esotericsoftware/spine-pixi/dist/Spine.js';
import {
  loadSpineFromMedia, safeSetAnimation, computeBounds, placeSpine, assetUrl,
  type ResolvedSpine, type SpineAsset, type BoundsBox,
} from './spine41.ts';

export interface ModelTarget {
  skel?: string;
  atlas?: string;
  pages?: Array<{ name: string; file: string; pma?: boolean }>;
  animations?: string[];
  defaultAnimation?: string;
  [key: string]: unknown;
}

export class SinPhantomPlayer {
  host: HTMLElement;
  app: PIXI.Application | null = null;
  assetRoot = 'library/';
  sp: any = null;
  modelLayer: PIXI.Container | null = null;
  resizeObs: ResizeObserver | null = null;
  loadToken = 0;
  destroyed = false;
  currentAnim = '';
  loop = true;
  animations: string[] = [];
  bounds: BoundsBox | null = null;
  assetData: SpineAsset | null = null;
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
    (host as HTMLElement & { __sinPhantomPlayer?: SinPhantomPlayer }).__sinPhantomPlayer = this;

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'sp-player-status';
    this.statusEl.textContent = '正在加载模型…';
    this.ensureApp();
    host.append(this.statusEl);
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(host);
  }

  private ensureApp(): void {
    if (this.app) return;
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || 800));
    const h = Math.max(320, Math.round(rect.height || 600));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
      preserveDrawingBuffer: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.host.prepend(view);
    this.modelLayer = new PIXI.Container();
    this.app.stage.addChild(this.modelLayer);
  }

  private clearModel(): void {
    if (this.sp) { try { this.sp.destroy(); } catch { /* ignore */ } }
    this.sp = null;
    this.bounds = null;
    this.assetData = null;
    this.animations = [];
    this.currentAnim = '';
  }

  private syncSelects(): void {
    const pairs: Array<[string, string, string]> = [
      ['motion-stage', 'animation-select', 'motion-note'],
      ['inline-motion-stage', 'inline-animation-select', 'inline-motion-note'],
    ];
    for (const [stageId, selId, noteId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.getElementById(selId) as HTMLSelectElement | null;
      if (!sel || !this.animations.length) continue;
      sel.replaceChildren(...this.animations.map(a => new Option(a, a)));
      sel.disabled = false;
      sel.value = this.animations.includes(this.currentAnim) ? this.currentAnim : this.animations[0];
      const note = document.getElementById(noteId);
      if (note) note.textContent = `${this.animations.length} 个动作`;
    }
  }

  async load(model: ModelTarget, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.destroyed = false;
    this.ensureApp();
    this.clearModel();
    this.statusEl.hidden = false;
    this.statusEl.textContent = '正在加载 Spine 模型…';

    const target: ModelTarget = model || {};
    if (!target.skel || !target.atlas) throw new Error('缺少模型文件信息');
    const media: ResolvedSpine = { kind: 'spine', skel: target.skel, atlas: target.atlas, pages: target.pages || [] };
    const assetData = await loadSpineFromMedia(`${this.assetRoot}|${target.skel}`, this.assetRoot, media);
    if (this.destroyed || token !== this.loadToken) return;

    const sp = new Spine(assetData.skeletonData);
    this.modelLayer!.addChild(sp);
    this.sp = sp;
    this.assetData = assetData;
    this.animations = (target.animations && target.animations.length) ? target.animations.slice() : assetData.animations;
    const wanted = options.animation || target.defaultAnimation || this.animations[0];
    this.currentAnim = safeSetAnimation(sp, wanted, true, this.animations);
    this.bounds = computeBounds(sp, assetData.bounds);
    this.layout();
    this.syncSelects();
    this.statusEl.hidden = true;
  }

  layout(): void {
    if (!this.app || this.destroyed) return;
    const rect = this.host.getBoundingClientRect();
    const w = rect.width || 600;
    const h = rect.height || 700;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    if (!this.sp || !this.assetData) return;
    placeSpine(this.sp, this.bounds || this.assetData.bounds, 'contain', w / 2, h / 2, w, h, 0.94);
  }

  async setAnimation(name: string, loop?: boolean): Promise<void> {
    if (!name || !this.sp) return;
    const useLoop = loop ?? this.loop;
    this.currentAnim = safeSetAnimation(this.sp, name, useLoop, this.animations);
    if (this.assetData) this.bounds = computeBounds(this.sp, this.assetData.bounds);
    this.layout();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.clearModel();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.statusEl.remove();
    if ((this.host as HTMLElement & { __sinPhantomPlayer?: unknown }).__sinPhantomPlayer === this) {
      delete (this.host as HTMLElement & { __sinPhantomPlayer?: unknown }).__sinPhantomPlayer;
    }
  }
}

export { assetUrl };
