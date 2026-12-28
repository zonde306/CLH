import * as PIXI from 'pixi.js';
import { Spine, loadSpine42, safeSetAnimation, type SpineMediaBody } from './spine42.ts';

interface ModelInfoLike {
  u?: string;
  file?: string;
  kind?: string;
  label?: string;
  animations?: string[];
  defaultAnimation?: string;
}

export function makeApiResolver(assetRoot: string) {
  const base = new URL(assetRoot || 'library/', location.href);
  return (kind: string, u: string) => {
    const url = new URL('../api/media-resolve', base);
    url.searchParams.set('k', kind);
    url.searchParams.set('u', u);
    return url.href;
  };
}

export class CodenexiaPlayer {
  host: HTMLElement;
  app: PIXI.Application | null = null;
  sp: Spine | null = null;
  sceneRoot: PIXI.Container | null = null;
  statusEl: HTMLDivElement;
  assetRoot = 'library/';
  animations: string[] = [];
  currentAnim = '';
  loop = true;
  loadToken = 0;
  destroyed = false;
  resizeObs: ResizeObserver | null = null;
  api: (kind: string, u: string) => string;
  private fitMode: 'contain' | 'cover' = 'contain';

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
    // SAFETY: 挂载调试引用便于壳与 E2E 检查实例状态。
    (host as HTMLElement & { __cnxPlayer?: CodenexiaPlayer }).__cnxPlayer = this;

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'cnx-player-status';
    this.statusEl.textContent = '正在准备模型…';
    host.append(this.statusEl);

    this.api = makeApiResolver(this.assetRoot);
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
    this.host.insertBefore(view, this.statusEl);
    this.sceneRoot = new PIXI.Container();
    this.app.stage.addChild(this.sceneRoot);
  }

  private clearModel(): void {
    if (this.sp) {
      try { this.sp.parent?.removeChild(this.sp); this.sp.destroy(); } catch { /* ignore */ }
      this.sp = null;
    }
    if (this.sceneRoot) {
      try { this.sceneRoot.removeChildren(); } catch { /* ignore */ }
    }
    this.animations = [];
    this.currentAnim = '';
  }

  private async resolveModel(u: string): Promise<SpineMediaBody> {
    const res = await fetch(this.api('spine', u));
    const body = await res.json();
    if (!res.ok || !body.skel) throw new Error(body?.error || `模型解析失败（${res.status}）`);
    return body as SpineMediaBody;
  }

  async load(model: ModelInfoLike, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.api = makeApiResolver(this.assetRoot);
    this.destroyed = false;
    this.ensureApp();
    this.clearModel();
    this.statusEl.hidden = false;
    this.statusEl.textContent = '正在获取 Spine 模型…';

    const target = model || {};
    const u = String(target.u || '').trim();
    if (!u) throw new Error('缺少模型标识 u');
    this.fitMode = u.startsWith('figure:') || target.kind === 'portrait' ? 'contain' : 'cover';

    const media = await this.resolveModel(u);
    if (this.destroyed || token !== this.loadToken) return;
    this.statusEl.textContent = '正在解析骨骼与贴图…';
    const data = await loadSpine42(u, this.assetRoot, media);
    if (this.destroyed || token !== this.loadToken) return;

    const sp = new Spine(data.skeletonData);
    this.sp = sp;
    this.sceneRoot!.addChild(sp);
    this.animations = data.animations.slice();
    const initial = options.animation || target.defaultAnimation || (this.animations.includes('Idle') ? 'Idle' : this.animations[0] || '');
    this.currentAnim = safeSetAnimation(sp, initial, this.loop, this.animations);
    this.layout();
    this.syncSelects(model);
    this.statusEl.hidden = true;
  }

  private syncSelects(source?: ModelInfoLike): void {
    if (source && Array.isArray(source.animations)) source.animations.splice(0, source.animations.length, ...this.animations);
    const pairs: Array<[string, string]> = [
      ['motion-stage', 'animation-select'],
      ['inline-motion-stage', 'inline-animation-select'],
    ];
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.getElementById(selId) as HTMLSelectElement | null;
      if (!sel || !this.animations.length) continue;
      const prev = sel.value;
      sel.replaceChildren(...this.animations.map(a => new Option(a, a)));
      sel.disabled = false;
      sel.value = this.animations.includes(prev) ? prev : this.currentAnim;
      if (!this.animations.includes(sel.value)) sel.value = this.animations[0];
      const noteId = stageId === 'motion-stage' ? 'motion-note' : 'inline-motion-note';
      const note = document.getElementById(noteId);
      if (note) note.textContent = `${this.animations.length} 个动作`;
    }
  }

  layout(): void {
    if (!this.app || this.destroyed || !this.sp) return;
    const rect = this.host.getBoundingClientRect();
    const w = rect.width || 600;
    const h = rect.height || 700;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    this.sp.position.set(0, 0);
    this.sp.scale.set(1, 1);
    let b: PIXI.Rectangle | null = null;
    try { b = this.sp.getLocalBounds(); } catch { b = null; }
    if (!b || !(b.width > 1) || !(b.height > 1)) return;
    const s = this.fitMode === 'cover'
      ? Math.max(w / b.width, h / b.height)
      : Math.min(w / b.width, h / b.height) * 0.96;
    this.sp.scale.set(s, s);
    this.sp.position.set(w / 2 - (b.x + b.width / 2) * s, h / 2 - (b.y + b.height / 2) * s);
  }

  async setAnimation(name: string, loop?: boolean): Promise<void> {
    if (!name || !this.sp) return;
    const useLoop = loop === undefined ? this.loop : loop;
    this.currentAnim = safeSetAnimation(this.sp, name, useLoop, this.animations);
    this.layout();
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
