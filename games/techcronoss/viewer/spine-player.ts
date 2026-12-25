import * as PIXI from 'pixi.js';
import { makeMediaResolver, loadSkeleton42, createSpine, applyFace, spineSkinNames, setSpineSkin, fitSpineToBox } from './spine-common.ts';

const FACE_LABELS: Array<[string, string]> = [
  ['em_default', '通常'], ['em_warau', '笑顔'], ['em_kao1', '差分1'], ['em_kao2', '差分2'],
  ['em_kao3', '差分3'], ['em_kao4', '差分4'], ['em_tereru', '照れ'], ['em_okoru', '怒り'],
  ['em_naku', '泣き'], ['em_mu', '無'], ['em_komaru', '困り'], ['em_odoroku', '驚き'], ['em_gensaku', '原画'],
];

/** Generic Spine 4.2 viewer used by role portrait (`#role-portrait-motion`) and motion modal. */
export class Player {
  container: HTMLElement;
  generation = 0;
  app: any = null;
  spine: any = null;
  holder: any = null;
  model: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  observer: ResizeObserver | null = null;
  toolbar: HTMLElement;
  destroyed = false;

  constructor(container: HTMLElement) {
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'tcx-spine-toolbar';
    container.append(this.toolbar);
  }

  async load(model: any, options: any = {}) {
    const gen = ++this.generation;
    this.model = model;
    if (options.assetRoot) {
      this.assetRoot = options.assetRoot;
      this.resolveMedia = makeMediaResolver(options.assetRoot);
    }
    this.disposeApp();
    this.toolbar.replaceChildren();
    if (!containerConnected(this.container)) return;

    const key = model.spineKey || model.file;
    if (!key) throw new Error('缺少 Spine 路径');
    const loaded = await loadSkeleton42(key, this.assetRoot, this.resolveMedia);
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
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    this.container.insertBefore(canvas, this.toolbar);

    const spine = createSpine(loaded.skeletonData);
    this.spine = spine;
    app.stage.addChild(spine);

    const animNames: string[] = (loaded.skeletonData.animations || []).map((a: any) => a.name);
    const preferred = options.animation || model.defaultAnimation || (animNames.includes('em_default') ? 'em_default' : '');
    if (preferred && animNames.includes(preferred)) applyFace(spine, preferred);
    else {
      const firstEm = (animNames.includes('loop') ? 'loop' : '') || animNames.find(n => n.startsWith('em_')) || animNames.find(n => !/^(mo_|eye)/.test(n));
      if (firstEm) applyFace(spine, firstEm);
      else if (animNames[0]) spine.state.setAnimation(0, animNames[0], true);
    }

    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(this.container);
    this.fit();
    this.renderToolbar(animNames);
    this.populateSelects(animNames);
  }

  fit() {
    if (!this.spine || !this.app) return;
    const w = this.container.clientWidth || this.app.screen.width || 400;
    const h = this.container.clientHeight || this.app.screen.height || 600;
    fitSpineToBox(this.spine, w, h, 0.92);
  }

  private renderToolbar(animNames: string[]) {
    const faces = FACE_LABELS.filter(([id]) => animNames.includes(id));
    if (faces.length > 1 && this.container.id === 'role-portrait-motion') {
      const row = document.createElement('div');
      row.className = 'tcx-face-row';
      for (const [id, label] of faces.slice(0, 13)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `secondary-button tcx-face-btn${id === 'em_default' ? ' active' : ''}`;
        b.textContent = label;
        b.title = id;
        b.addEventListener('click', e => {
          e.stopPropagation();
          applyFace(this.spine, id);
          this.fit();
          for (const el of row.querySelectorAll('.tcx-face-btn')) el.classList.toggle('active', el === b);
        });
        row.append(b);
      }
      this.toolbar.append(row);
    }
    const skins = spineSkinNames(this.model?.skeletonData || this.spine?.skeleton?.data).filter(s => s !== 'default');
    if (skins.length && this.container.id === 'role-portrait-motion') {
      const sel = document.createElement('select');
      sel.className = 'tcx-skin-select secondary-button';
      const opt0 = document.createElement('option');
      opt0.value = 'default'; opt0.textContent = '默认外观';
      sel.append(opt0);
      for (const sk of skins.slice(0, 30)) {
        const o = document.createElement('option');
        o.value = sk; o.textContent = sk.replace(/^add_skin_/, '');
        sel.append(o);
      }
      sel.addEventListener('change', e => { e.stopPropagation(); setSpineSkin(this.spine, sel.value); });
      this.toolbar.append(sel);
    }
  }

  private populateSelects(animNames: string[]) {
    const active = this.spine?.state?.tracks?.[0]?.animation?.name || animNames[0] || '';
    for (const id of ['inline-animation-select', 'animation-select']) {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (!sel) continue;
      const current = sel.value;
      sel.replaceChildren();
      for (const name of animNames) {
        const o = document.createElement('option');
        o.value = name;
        o.textContent = name;
        sel.append(o);
      }
      const pick = animNames.includes(current) ? current : active;
      sel.value = pick;
    }
  }

  async setAnimation(name: string, loop = true) {
    if (!this.spine || !name) return;
    const names: string[] = this.spine.skeleton.data.animations.map((a: any) => a.name);
    if (!names.includes(name)) return;
    if (name.startsWith('em_')) applyFace(this.spine, name);
    else { this.spine.state.setAnimation(0, name, loop); }
    this.fit();
  }

  disposeApp() {
    if (this.observer) { this.observer.disconnect(); this.observer = null; }
    this.spine = null;
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    for (const c of this.container.querySelectorAll('canvas')) c.remove();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.disposeApp();
    this.toolbar.remove();
  }
}

function containerConnected(el: HTMLElement) { return el && el.isConnected; }
