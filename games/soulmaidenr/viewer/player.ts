import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { Spine } from '@esotericsoftware/spine-pixi/dist/Spine.js';
import {
  loadSpineFromMedia, safeSetAnimation, assetUrl,
  type ResolvedSpine, type SpineAsset,
} from './spine41.ts';
import { L2DInstance, coreUrlForAssetRoot } from './live2d-player.ts';

interface ModelLayerSpec {
  u: string;
  role?: 'bg' | 'main' | 'fg' | string;
}

interface ModelTarget {
  u?: string;
  file?: string;
  model3?: string;
  model?: string;
  layers?: ModelLayerSpec[];
  defaultAnimation?: string;
  animations?: string[];
}

interface ResolvedModelResponse {
  kind: 'l2d' | 'spine' | 'file';
  model3?: string;
  skel?: string;
  atlas?: string;
  pages?: Array<{ name: string; file: string; pma?: boolean }>;
  animations?: string[];
  file?: string;
}

export function makeApiResolver(assetRoot: string) {
  const base = new URL(assetRoot || 'library/', location.href);
  return (kind: string, u: string) => {
    const u2 = new URL('../api/media-resolve', base);
    u2.searchParams.set('k', kind);
    u2.searchParams.set('u', u);
    return u2.href;
  };
}

export class SoulMaidenPlayer {
  host: HTMLElement;
  app: PIXI.Application | null = null;
  assetRoot = 'library/';
  l2d: L2DInstance | null = null;
  sp: any = null;
  modelLayer: PIXI.Container | null = null;
  sceneRoot: PIXI.Container | null = null;
  private allL2d: L2DInstance[] = [];
  private allSp: any[] = [];
  private layerObjs: Array<{ obj: any; role: string; kind: 'l2d' | 'spine' }> = [];
  staticImg: HTMLImageElement | null = null;
  resizeObs: ResizeObserver | null = null;
  loadToken = 0;
  destroyed = false;
  currentAnim = '';
  loop = true;
  animations: string[] = [];
  statusEl: HTMLDivElement;
  private l2dFitTimer: number | null = null;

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
    (host as HTMLElement & { __soulPlayer?: SoulMaidenPlayer }).__soulPlayer = this;

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'soul-player-status';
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
    this.host.append(view);
    this.modelLayer = new PIXI.Container();
    this.app.stage.addChild(this.modelLayer);
  }

  private clearModel(): void {
    for (const l of this.allL2d) { try { l.destroy(); } catch { /* ignore */ } }
    this.allL2d = [];
    for (const s of this.allSp) { try { s.destroy(); } catch { /* ignore */ } }
    this.allSp = [];
    this.l2d = null;
    this.sp = null;
    this.layerObjs = [];
    if (this.sceneRoot) {
      try { this.sceneRoot.parent?.removeChild(this.sceneRoot); this.sceneRoot.destroy({ children: true }); } catch { /* ignore */ }
      this.sceneRoot = null;
    }
    try { this.staticImg?.remove(); } catch { /* ignore */ }
    this.staticImg = null;
    this.animations = [];
    this.currentAnim = '';
  }

  private resolveOneModel(u: string): Promise<ResolvedModelResponse> {
    const resolver = makeApiResolver(this.assetRoot);
    return fetch(resolver('model', u)).then(async r => {
      const body = await r.json() as { error?: string } & ResolvedModelResponse;
      if (!r.ok) throw new Error(body?.error || `模型解析失败 (${r.status})`);
      return body;
    });
  }

  private loadInitialLayer(r: ResolvedModelResponse, u: string, role: string, initialAnim: string): Promise<{ obj: any; kind: 'l2d' | 'spine' }> {
    if (r.kind === 'l2d' && r.model3) {
      const l2d = new L2DInstance(this.sceneRoot!);
      this.allL2d.push(l2d);
      return l2d.init({ model3Url: assetUrl(this.assetRoot, r.model3), coreUrl: coreUrlForAssetRoot(this.assetRoot) })
        .then(async () => {
          const anims = l2d.animations.length ? l2d.animations : (r.animations || ['idle']);
          let pick = anims.includes(initialAnim) ? initialAnim : (anims.includes('idle') ? 'idle' : anims[0]);
          if (pick) await l2d.playMotion(pick, true, role === 'main' ? 3 : 1);
          this.layerObjs.push({ obj: l2d.display, role, kind: 'l2d' });
          return { obj: l2d.display, kind: 'l2d' as const, anims, pick, l2d };
        });
    }
    if (r.kind === 'spine' && r.skel && r.atlas) {
      const media: ResolvedSpine = { kind: 'spine', skel: r.skel, atlas: r.atlas, pages: r.pages || [] };
      const cacheKey = `${this.assetRoot}|spine|${u || r.skel}`;
      return loadSpineFromMedia(cacheKey, this.assetRoot, media).then(assetData => {
        const sp = new Spine(assetData.skeletonData);
        this.allSp.push(sp);
        this.sceneRoot!.addChild(sp);
        const anims = assetData.animations;
        const wanted = anims.includes(initialAnim) ? initialAnim : (anims.includes('idle') ? 'idle' : anims[0]);
        const pick = safeSetAnimation(sp, wanted, true, anims.slice(0, 2));
        this.layerObjs.push({ obj: sp, role, kind: 'spine' });
        return { obj: sp, kind: 'spine' as const, anims, pick, sp };
      });
    }
    return Promise.reject(new Error(`图层不支持: ${u}`));
  }

  private selectTargets(): Array<[string, string]> {
    return [
      ['motion-stage', 'animation-select'],
      ['inline-motion-stage', 'inline-animation-select'],
    ];
  }

  private syncSelects(source?: ModelInfoLike): void {
    if (source && Array.isArray(source.animations)) source.animations.splice(0, source.animations.length, ...this.animations);
    const pairs = this.selectTargets();
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.getElementById(selId) as HTMLSelectElement | null;
      if (!sel || !this.animations.length) continue;
      const prev = sel.value;
      sel.replaceChildren(...this.animations.map(a => new Option(a, a)));
      sel.disabled = false;
      sel.value = this.animations.includes(prev) ? prev : this.currentAnim;
      sel.value = this.animations.includes(sel.value) ? sel.value : this.animations[0];
      const noteId = stageId === 'motion-stage' ? 'motion-note' : 'inline-motion-note';
      const note = document.getElementById(noteId);
      if (note) note.textContent = `${this.animations.length} 个动作`;
    }
  }

  async load(model: ModelInfoLike, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.destroyed = false;
    this.ensureApp();
    this.clearModel();
    this.statusEl.hidden = false;
    this.statusEl.textContent = '正在获取模型…';

    const target: ModelTarget = model || {};
    const u = target.u || '';
    this.sceneRoot = new PIXI.Container();
    this.modelLayer!.addChild(this.sceneRoot);

    if (!u && target.model3) {
      const res = await this.loadInitialLayer({ kind: 'l2d', model3: target.model3, animations: target.animations }, u, 'main', options.animation || target.defaultAnimation || 'idle') as { anims?: string[] };
      if (this.destroyed || token !== this.loadToken) return;
      this.l2d = this.allL2d[this.allL2d.length - 1];
      this.animations = res.anims?.length ? res.anims : (target.animations || ['idle']);
      this.currentAnim = target.defaultAnimation || 'idle';
      this.layout();
      this.syncSelects(model);
      this.statusEl.hidden = true;
      return;
    }

    if (target.file && !u && /\.(png|jpg|jpeg|webp)$/i.test(target.file)) {
      this.renderStaticImage(target.file);
      this.statusEl.hidden = true;
      return;
    }
    if (!u && !target.layers?.length) throw new Error('缺少模型标识 u');

    // Normalize layer list: explicit layers from multi-layer scene, otherwise single-model scene
    let layerSpecs: Array<{ u: string; role: string }> = Array.isArray(target.layers) && target.layers.length
      ? target.layers.map(l => ({ u: l.u, role: l.role || 'main' }))
      : [{ u, role: 'main' }];
    if (!layerSpecs.some(l => l.role === 'main')) layerSpecs[0].role = 'main';
    const mainIdx = Math.max(0, layerSpecs.findIndex(l => l.role === 'main'));

    // Resolve main layer first so UI can show progress early; resolve other layers concurrently.
    this.statusEl.textContent = layerSpecs.length > 1 ? `正在加载多层模型 (${layerSpecs.length} 层)…` : '正在获取模型…';
    const resolvedList: Array<ResolvedModelResponse | null> = await Promise.all(layerSpecs.map(async (spec, i) => {
      try {
        return await this.resolveOneModel(spec.u);
      } catch (err) {
        if (i === mainIdx || layerSpecs.length === 1) throw err;
        console.debug('[soulmaidenr] skip secondary layer:', spec.u, err instanceof Error ? err.message : err);
        return null;
      }
    }));
    if (this.destroyed || token !== this.loadToken) return;

    const mainResolved = resolvedList[mainIdx];
    if (!mainResolved) throw new Error('主模型解析失败');

    let mainAnims: string[] = [];
    for (let i = 0; i < layerSpecs.length; i++) {
      const spec = layerSpecs[i];
      const r = resolvedList[i];
      if (!r) continue;
      if (r.kind === 'file' && r.file) {
        this.renderStaticImage(r.file);
        this.statusEl.hidden = true;
        return;
      }
      const isMain = i === mainIdx;
      const initial = isMain ? (options.animation || target.defaultAnimation || 'idle') : 'idle';
      this.statusEl.textContent = `正在加载模型图层 ${i + 1}/${layerSpecs.length}…`;
      const loaded = await this.loadInitialLayer(r, spec.u, spec.role, initial) as {
        obj: any; kind: 'l2d' | 'spine'; anims: string[]; pick: string; l2d?: L2DInstance; sp?: any;
      };
      if (this.destroyed || token !== this.loadToken) return;
      if (isMain) {
        mainAnims = loaded.anims;
        this.currentAnim = loaded.pick;
        if (loaded.l2d) this.l2d = loaded.l2d;
        if (loaded.sp) this.sp = loaded.sp;
      }
    }

    this.animations = mainAnims.length ? mainAnims : (Array.isArray(target.animations) && target.animations.length ? target.animations : ['idle']);
    this.layout();
    this.syncSelects(model);
    this.statusEl.hidden = true;
    if (this.l2dFitTimer !== null) window.clearTimeout(this.l2dFitTimer);
    this.l2dFitTimer = window.setTimeout(() => {
      if (!this.destroyed && token === this.loadToken) this.layout();
    }, 500);
  }

  private renderStaticImage(rel: string): void {
    const img = document.createElement('img');
    img.className = 'soul-player-static';
    img.src = assetUrl(this.assetRoot, rel);
    img.alt = '静态立绘';
    Object.assign(img.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      objectFit: 'contain', display: 'block',
    });
    this.host.append(img);
    this.staticImg = img;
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
    if (!this.sceneRoot || !this.layerObjs.length) return;
    // Frame on bg + main layers (exclude sparse foreground overlays like flying petals)
    const frameSet = this.layerObjs.filter(x => x.role !== 'fg');
    const useSet = frameSet.length ? frameSet : this.layerObjs;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const item of useSet) {
      try {
        item.obj.position.set(0, 0);
        item.obj.scale.set(1, 1);
        const b = item.obj.getLocalBounds();
        if (!b || !(b.width > 1) || !(b.height > 1)) continue;
        minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.width); maxY = Math.max(maxY, b.y + b.height);
      } catch { /* ignore */ }
    }
    const gw = maxX - minX, gh = maxY - minY;
    if (Number.isFinite(gw) && Number.isFinite(gh) && gw > 1 && gh > 1) {
      const s = Math.min(w / gw, h / gh) * 0.96;
      this.sceneRoot.scale.set(s, s);
      this.sceneRoot.position.set(w / 2 - (minX + gw / 2) * s, h / 2 - (minY + gh / 2) * s);
    }
  }

  async setAnimation(name: string, loop?: boolean): Promise<void> {
    if (!name) return;
    const useLoop = loop ?? this.loop;
    this.currentAnim = name;
    if (this.l2d) {
      await this.l2d.playMotion(name, useLoop, 3);
    } else if (this.sp) {
      safeSetAnimation(this.sp, name, useLoop, this.animations);
    }
    this.layout();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    if (this.l2dFitTimer !== null) { window.clearTimeout(this.l2dFitTimer); this.l2dFitTimer = null; }
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.clearModel();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.statusEl.remove();
    if ((this.host as HTMLElement & { __soulPlayer?: unknown }).__soulPlayer === this) {
      delete (this.host as HTMLElement & { __soulPlayer?: unknown }).__soulPlayer;
    }
  }
}

type ModelInfoLike = ModelTarget;
export type { SpineAsset };
