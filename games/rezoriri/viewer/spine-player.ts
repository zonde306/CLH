import * as PIXI from 'pixi.js';
import { Physics } from '@esotericsoftware/spine-core';
import { makeMediaResolver, loadSpineAsset, createSpine, stepSpinePose, assetUrl } from './spine-common.ts';

function containerConnected(el: HTMLElement) { return el && el.isConnected; }

/**
 * Unified Player used by portrait (#role-portrait-motion), inline motion
 * (#inline-motion-stage) and motion dialog (#motion-stage).
 * - Portrait model (`model.face` or id starts with `p-`): composite PNG with crossfade + face buttons.
 * - Spine model (`model.cgId`): Spine 4.2 runtime rendering with looping action + toolbar select.
 */
export class Player {
  container: HTMLElement;
  generation = 0;
  app: any = null;
  spine: any = null;
  holder: HTMLElement | null = null;
  portraitImg: HTMLImageElement | null = null;
  portraitMeta: any = null;
  currentFace = 'face01';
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
    this.toolbar.className = 'rez-spine-toolbar';
    container.append(this.toolbar);
  }

  private isPortraitModel(model: any): boolean {
    return !!(model?.face || String(model?.id || '').startsWith('p-'));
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

    if (this.isPortraitModel(model)) {
      await this.loadPortrait(model, gen);
      return;
    }
    await this.loadSpine(model, options, gen);
  }

  private async loadPortrait(model: any, gen: number) {
    const group = String(model.group || '');
    const res = await this.resolveMedia('portrait', group);
    if (gen !== this.generation || this.destroyed || !containerConnected(this.container)) return;
    this.portraitMeta = res;
    const faceNames: string[] = Object.keys(res.faces || {});
    const initial = model.face && (res.faces || {})[model.face] ? model.face : (res.face || faceNames[0] || 'face01');

    const holder = document.createElement('div');
    holder.className = 'rez-portrait-holder';
    const img = document.createElement('img');
    img.className = 'rez-portrait-img';
    img.alt = `角色立绘 ${group}`;
    holder.append(img);
    this.container.insertBefore(holder, this.toolbar);
    this.holder = holder;
    this.portraitImg = img;
    this.setPortraitFace(initial);

    const facesToShow = faceNames.length ? faceNames : [initial];
    const row = document.createElement('div');
    row.className = 'rez-face-row';
    for (const f of facesToShow) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `secondary-button rez-face-btn${f === initial ? ' active' : ''}`;
      b.dataset.face = f;
      b.textContent = f;
      b.title = `表情差分 ${f}`;
      b.addEventListener('click', e => {
        e.stopPropagation();
        this.setPortraitFace(f);
      });
      row.append(b);
    }
    this.toolbar.append(row);
    this.syncSelects(facesToShow, initial);
  }

  private setPortraitFace(face: string) {
    const res = this.portraitMeta;
    if (!res || !this.portraitImg) return;
    const faces = res.faces || {};
    const info = faces[face] || faces[res.face] || faces[Object.keys(faces)[0]];
    if (!info?.file) return;
    this.currentFace = face;
    this.portraitImg.src = assetUrl(this.assetRoot, info.file);
    this.portraitImg.dataset.face = face;
    for (const b of this.toolbar.querySelectorAll<HTMLElement>('.rez-face-btn')) {
      b.classList.toggle('active', b.dataset.face === face);
    }
    for (const id of this.selectIds()) {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (sel && [...sel.options].some(o => o.value === face)) sel.value = face;
    }
  }

  private selectIds(): string[] {
    const inDialog = this.container.id === 'motion-stage' || !!this.container.closest('#motion-dialog');
    if (inDialog) return ['animation-select'];
    const inInline = this.container.id === 'inline-motion-stage' || !!this.container.closest('#inline-motion-preview');
    if (inInline) return ['inline-animation-select'];
    return [];
  }

  private syncSelects(names: string[], active: string) {
    if (names.length < 1) return;
    for (const id of this.selectIds()) {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (!sel) continue;
      const cur = sel.value;
      sel.replaceChildren();
      for (const name of names) {
        const o = document.createElement('option');
        o.value = name;
        o.textContent = name;
        sel.append(o);
      }
      sel.value = names.includes(cur) ? cur : active;
    }
  }

  private async loadSpine(model: any, options: any, gen: number) {
    const key = String(model.cgId || model.spineKey || model.file || '');
    if (!key) throw new Error('缺少动态 CG 标识');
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
    const canvas = app.view as HTMLCanvasElement;
    canvas.className = 'rez-spine-canvas';
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    this.container.insertBefore(canvas, this.toolbar);

    const spine = createSpine(loaded.skeletonData);
    this.spine = spine;
    app.stage.addChild(spine);

    const animNames: string[] = (loaded.skeletonData.animations || []).map((a: any) => a.name);
    let preferred = options.animation || model.defaultAnimation || '';
    if (preferred && !animNames.includes(preferred)) {
      const sameNum = animNames.find(n => n.endsWith(preferred) || preferred.endsWith(n));
      preferred = sameNum || '';
    }
    if (!preferred || !animNames.includes(preferred)) preferred = animNames[0] || '';
    if (preferred) spine.state.setAnimation(0, preferred, true);
    stepSpinePose(spine);

    this.syncSelects(animNames, preferred);

    if (!this.toolbar.querySelector('select') && animNames.length > 1) {
      // Fallback selector inside toolbar when shell select is not linked to this container.
      const ids = this.selectIds();
      if (!ids.some(id => document.getElementById(id))) {
        const sel = document.createElement('select');
        sel.className = 'secondary-button rez-spine-select';
        for (const n of animNames) {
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
        spine.skeleton.updateWorldTransform(Physics.update);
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
      const scale = Math.min(w / bw, h / bh) * 0.96;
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
    this.fit();
  }

  disposeView() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    if (this.observer) { this.observer.disconnect(); this.observer = null; }
    this.spine = null;
    this.portraitMeta = null;
    this.portraitImg = null;
    if (this.holder) { this.holder.remove(); this.holder = null; }
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    for (const c of this.container.querySelectorAll('canvas.rez-spine-canvas')) c.remove();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.disposeView();
    this.toolbar.remove();
  }
}
