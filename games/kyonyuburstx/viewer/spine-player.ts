import * as PIXI from 'pixi.js';
import { makeMediaResolver, loadSpineAsset, createSpine, stepSpinePose, drawStandOnCanvas, assetUrl } from './spine-common.ts';

function containerConnected(el: HTMLElement) { return !!el && el.isConnected; }

/**
 * Unified Player used by portrait preview, inline motion preview and motion dialog.
 * - Portrait model (`kind:'stand'` / `model.face` / id `p-...`): body+face canvas + face patch buttons.
 * - Spine model (`kind:'hcg'` / `'standspine'`): Spine 4.1 runtime with looping action + select sync.
 */
export class Player {
  container: HTMLElement;
  generation = 0;
  app: any = null;
  spine: any = null;
  holder: HTMLElement | null = null;
  portraitCanvas: HTMLCanvasElement | null = null;
  portraitMeta: any = null;
  currentFace = '01';
  model: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  observer: ResizeObserver | null = null;
  toolbar: HTMLElement;
  raf = 0;
  lastTime = 0;
  destroyed = false;

  constructor(container: HTMLElement) {
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'kb-spine-toolbar';
    container.append(this.toolbar);
  }

  private isPortraitModel(model: any): boolean {
    if (model?.kind === 'hcg' || model?.kind === 'standspine') return false;
    return model?.kind === 'stand' || !!model?.face || String(model?.id || '').startsWith('p-');
  }

  async load(model: any, options: any = {}) {
    const gen = ++this.generation;
    this.model = model;
    if (options.assetRoot) {
      this.assetRoot = options.assetRoot;
      this.resolveMedia = makeMediaResolver(options.assetRoot);
    }
    this.disposeView();
    this.toolbar.replaceChildren();
    if (!containerConnected(this.container)) return;

    try {
      if (this.isPortraitModel(model)) {
        await this.loadPortrait(model, gen);
        return;
      }
      await this.loadSpine(model, options, gen);
    } catch (err: any) {
      console.error('[kyonyuburstx] spine load failed:', model?.spineKey || model?.id, err?.stack || err?.message || String(err));
      throw err;
    }
  }

  private async loadPortrait(model: any, gen: number) {
    const group = String(model.group || model.id || '').replace(/^p-/, '');
    const res = await this.resolveMedia('portrait', group);
    if (gen !== this.generation || this.destroyed || !containerConnected(this.container)) return;
    this.portraitMeta = res;

    const holder = document.createElement('div');
    holder.className = 'kb-portrait-holder';
    holder.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden;';
    const canvas = document.createElement('canvas');
    canvas.className = 'kb-portrait-canvas';
    canvas.style.cssText = 'width:100%;height:100%;display:block;';
    holder.append(canvas);
    this.container.insertBefore(holder, this.toolbar);
    this.holder = holder;
    this.portraitCanvas = canvas;

    const faceNames: string[] = Object.keys(res.faces || {}).sort();
    const initial = (model.face && res.faces?.[model.face] ? model.face : '') || res.defaultFace || faceNames[0] || '01';
    const labels = this.faceButtonLabels(faceNames, res);
    this.renderPortrait(initial);

    const row = document.createElement('div');
    row.className = 'kb-face-row';
    const labelMap: Record<string, string> = Object.fromEntries(labels.map(x => [x.key, x.label]));
    for (const f of faceNames.length ? faceNames : [initial]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `secondary-button kb-face-btn${f === initial ? ' active' : ''}`;
      b.dataset.face = f;
      b.textContent = labelMap[f] || f;
      b.title = `表情差分 ${f}（${labelMap[f] || f}）`;
      b.addEventListener('click', e => {
        e.stopPropagation();
        this.setPortraitFace(f);
      });
      row.append(b);
    }
    this.toolbar.append(row);
    this.syncSelects(faceNames, initial, labelMap);

    this.observer = new ResizeObserver(() => {
      if (this.portraitCanvas) this.renderPortrait(this.currentFace);
    });
    this.observer.observe(this.container);
  }

  private faceButtonLabels(faceNames: string[], meta: any): Array<{ key: string; label: string }> {
    // Reverse emotions map: face num -> short emotion name
    const rev: Record<string, string> = {};
    for (const [emo, f] of Object.entries(meta?.emotions || {}) as Array<[string, string]>) {
      if (!rev[f] && !emo.startsWith('特殊')) rev[f] = emo;
    }
    return faceNames.map(k => ({ key: k, label: rev[k] ? `${rev[k]}(${k})` : k }));
  }

  private async renderPortrait(face: string) {
    const canvas = this.portraitCanvas;
    const meta = this.portraitMeta;
    if (!canvas || !meta) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const gen = this.generation;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round((rect.width || canvas.clientWidth || 400) * ratio));
    const h = Math.max(1, Math.round((rect.height || canvas.clientHeight || 500) * ratio));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.clearRect(0, 0, w, h);
    const drawH = h * 0.98;
    const drawW = (meta.width || 1400) * (drawH / (meta.height || 2048));
    if (drawW > w * 0.98) {
      // Wide body: fit by width
      await drawStandOnCanvas(ctx, this.assetRoot, meta, face, w / 2, (h - w * 0.98 * (meta.height / meta.width)) / 2, w * 0.98 * (meta.height / meta.width));
    } else {
      await drawStandOnCanvas(ctx, this.assetRoot, meta, face, w / 2, h - drawH, drawH);
    }
    if (gen !== this.generation) return;
  }

  private setPortraitFace(face: string) {
    const res = this.portraitMeta;
    if (!res) return;
    const faces = res.faces || {};
    const resolved = faces[face] ? face : (res.emotions?.[face] || res.defaultFace || Object.keys(faces)[0] || '01');
    this.currentFace = resolved;
    this.renderPortrait(resolved);
    for (const b of Array.from(this.toolbar.querySelectorAll<HTMLElement>('.kb-face-btn'))) {
      b.classList.toggle('active', b.dataset.face === resolved);
    }
    for (const id of this.selectIds()) {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (sel && [...sel.options].some(o => o.value === resolved)) sel.value = resolved;
    }
  }

  private selectIds(): string[] {
    const inDialog = this.container.id === 'motion-stage' || !!this.container.closest('#motion-dialog');
    if (inDialog) return ['animation-select'];
    const inInline = this.container.id === 'inline-motion-stage' || !!this.container.closest('#inline-motion-preview');
    if (inInline) return ['inline-animation-select'];
    return [];
  }

  private syncSelects(names: string[], active: string, labelMap: Record<string, string> = {}) {
    if (!names.length) return;
    for (const id of this.selectIds()) {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (!sel) continue;
      sel.replaceChildren();
      for (const name of names) {
        const o = document.createElement('option');
        o.value = name;
        o.textContent = labelMap[name] || name;
        sel.append(o);
      }
      sel.value = names.includes(active) ? active : names[0];
    }
    if (names.length > 1 && !labelMap[names[0]]) {
      const note = document.getElementById('inline-motion-note');
      if (note && this.container.id === 'inline-motion-stage') note.textContent = `${names.length} 个动作`;
    }
  }

  private async loadSpine(model: any, options: any, gen: number) {
    const key = String(model.spineKey || model.cgId || model.file || '');
    if (!key) throw new Error('缺少 Spine 模型标识');
    const res = await this.resolveMedia('spine', key);
    if (gen !== this.generation || this.destroyed || !containerConnected(this.container)) return;
    const skelUrl = assetUrl(this.assetRoot, res.skel);
    const atlasUrl = assetUrl(this.assetRoot, res.atlas);
    const loaded = await loadSpineAsset(`${skelUrl}|${atlasUrl}`, skelUrl, atlasUrl);
    if (gen !== this.generation || this.destroyed || !containerConnected(this.container)) return;

    const app = new PIXI.Application({
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      resizeTo: this.container,
    });
    this.app = app;
    app.ticker.stop();
    const canvas = app.view as HTMLCanvasElement;
    canvas.className = 'kb-spine-canvas';
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    this.container.insertBefore(canvas, this.toolbar);

    const spine = createSpine(loaded.skeletonData);
    this.spine = spine;
    app.stage.addChild(spine);

    const skelAnims: string[] = (loaded.skeletonData.animations || []).map((a: any) => a.name);
    const anims: string[] = skelAnims.length ? skelAnims : (res.animations || []);
    let preferred = options.animation || model.defaultAnimation || '';
    if (preferred && anims.length && !anims.includes(preferred)) preferred = anims[0];
    if (!preferred) preferred = anims[0] || '';
    if (preferred) spine.state.setAnimation(0, preferred, true);
    stepSpinePose(spine);
    this.syncSelects(anims, preferred);

    if (!this.toolbar.querySelector('select') && anims.length > 1) {
      const ids = this.selectIds();
      if (!ids.some(id => document.getElementById(id))) {
        const sel = document.createElement('select');
        sel.className = 'secondary-button kb-spine-select';
        for (const n of anims) {
          const o = document.createElement('option');
          o.value = n; o.textContent = n; sel.append(o);
        }
        sel.value = preferred;
        sel.addEventListener('change', e => {
          e.stopPropagation();
          this.setAnimation(sel.value, true);
        });
        this.toolbar.append(sel);
      }
    }

    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(this.container);
    this.fit();
    this.lastTime = performance.now();
    const tick = (now: number) => {
      if (this.destroyed || this.spine !== spine || !this.app) return;
      const dt = Math.min(0.1, Math.max(0, (now - this.lastTime) / 1000));
      this.lastTime = now;
      try {
        spine.state.update(dt);
        spine.state.apply(spine.skeleton);
        spine.skeleton.updateWorldTransform();
      } catch { /* ignore */ }
      this.app.render();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  fit() {
    if (!this.spine || !this.app) return;
    try {
      const w = this.container.clientWidth || this.app.screen.width || 640;
      const h = this.container.clientHeight || this.app.screen.height || 400;
      this.spine.scale.set(1, 1);
      this.spine.position.set(0, 0);
      this.spine.update(0);
      const bounds = this.spine.getBounds();
      const bw = Math.max(1, bounds.width), bh = Math.max(1, bounds.height);
      const scale = Math.min(w / bw, h / bh) * 0.94;
      this.spine.scale.set(scale, scale);
      this.spine.position.set(w / 2 - (bounds.x + bw / 2) * scale, h / 2 - (bounds.y + bh / 2) * scale);
      this.app.render();
    } catch { /* ignore */ }
  }

  async setAnimation(name: string, loop = true) {
    if (!name) return;
    if (this.isPortraitModel(this.model)) {
      this.setPortraitFace(name);
      return;
    }
    if (!this.spine) return;
    const names: string[] = this.spine.skeleton.data.animations.map((a: any) => a.name);
    if (!names.includes(name)) return;
    this.spine.state.setAnimation(0, name, loop);
    setTimeout(() => this.fit(), 120);
  }

  disposeView() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    if (this.observer) { this.observer.disconnect(); this.observer = null; }
    this.spine = null;
    this.portraitMeta = null;
    this.portraitCanvas = null;
    if (this.holder) { this.holder.remove(); this.holder = null; }
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    for (const c of Array.from(this.container.querySelectorAll('canvas.kb-spine-canvas'))) c.remove();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.disposeView();
    this.toolbar.remove();
  }
}
