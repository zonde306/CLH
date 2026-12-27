import * as PIXI from 'pixi.js';
import { Physics } from '@esotericsoftware/spine-core';
import { makeMediaResolver, loadSpineAsset, createSpine, assetUrl } from './spine-common.ts';

export const PORTRAIT_FACES = ['face_normal01', 'face_01', 'face_02', 'face_03', 'face_04', 'face_hot01'];
export const activePlayers = new Set<StellarPlayer>();

function isVideoModel(model: any): boolean {
  return !!model && (model.kind === 'video' || !!model.video);
}

export class StellarPlayer {
  container: HTMLElement;
  generation = 0;
  app: any = null;
  spine: any = null;
  videoEl: HTMLVideoElement | null = null;
  model: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  observer: ResizeObserver | null = null;
  toolbar: HTMLElement;
  raf = 0;
  lastTime = 0;
  currentBody = '';
  currentFace = '';
  destroyed = false;

  constructor(container: HTMLElement) {
    activePlayers.add(this);
    this.container = container;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    this.toolbar = document.createElement('div');
    this.toolbar.className = 'sa-spine-toolbar';
    container.append(this.toolbar);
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
    if (!this.container.isConnected) return;

    if (isVideoModel(model)) {
      await this.loadVideo(model, gen);
      return;
    }
    await this.loadSpine(model, options, gen);
  }

  private async loadVideo(model: any, gen: number) {
    const videoId = String(model.u || model.video || '');
    if (!videoId) throw new Error('缺少动态 CG 标识');
    const res = await this.resolveMedia('video', videoId);
    if (gen !== this.generation || this.destroyed || !this.container.isConnected) return;

    const wrap = document.createElement('div');
    wrap.className = 'sa-video-wrap';
    const video = document.createElement('video');
    video.src = assetUrl(this.assetRoot, res.file || res.url || '');
    video.controls = true;
    video.loop = true;
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    video.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#080b14;';
    wrap.append(video);
    this.container.insertBefore(wrap, this.toolbar);
    this.videoEl = video;
    this.container.dataset.saVideo = videoId;
    video.play().catch(() => { /* user can press play */ });

    const toggleSound = document.createElement('button');
    toggleSound.type = 'button';
    toggleSound.className = 'secondary-button sa-video-sound';
    toggleSound.textContent = '开启声音';
    toggleSound.addEventListener('click', e => {
      e.stopPropagation();
      video.muted = !video.muted;
      if (!video.muted) video.play().catch(() => {});
      toggleSound.textContent = video.muted ? '开启声音' : '静音';
    });
    this.toolbar.append(toggleSound);
  }

  private async loadSpine(model: any, options: any, gen: number) {
    const key = String(model.spineId || model.spine || model.u || '');
    if (!key) throw new Error('缺少立绘标识');
    const res = await this.resolveMedia('spine', key);
    if (gen !== this.generation || this.destroyed || !this.container.isConnected) return;
    const skelUrl = assetUrl(this.assetRoot, res.skel);
    const atlasUrl = assetUrl(this.assetRoot, res.atlas);
    const loaded = await loadSpineAsset(`${skelUrl}|${atlasUrl}`, skelUrl, atlasUrl);
    if (gen !== this.generation || this.destroyed || !this.container.isConnected) return;

    const app = new PIXI.Application({
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      resizeTo: this.container,
    });
    this.app = app;
    const canvas = app.view as HTMLCanvasElement;
    canvas.className = 'sa-spine-canvas';
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    this.container.insertBefore(canvas, this.toolbar);

    const spine = createSpine(loaded.skeletonData);
    this.spine = spine;
    app.stage.addChild(spine);
    this.container.dataset.saSpine = key;

    const animNames: string[] = (loaded.skeletonData.animations || []).map((a: any) => a.name);
    let preferred = options.animation || model.defaultAnimation || 'stand01';
    if (!animNames.includes(preferred)) preferred = animNames.includes('stand01') ? 'stand01' : animNames[0] || '';
    if (preferred) {
      spine.state.setAnimation(0, preferred, true);
      this.currentBody = preferred;
    }
    const faceToApply = PORTRAIT_FACES.find(f => animNames.includes(f));
    if (faceToApply) {
      spine.state.setAnimation(1, faceToApply, true);
      this.currentFace = faceToApply;
    }
    spine.skeleton.updateWorldTransform(Physics.update);

    this.syncSelects(animNames.filter(n => !n.startsWith('face_')), preferred);

    // Portrait toolbar: body animation buttons + face expression buttons (only when shell select is absent).
    const inPortraitStage = this.container.id === 'role-portrait-motion';
    const facesHere = PORTRAIT_FACES.filter(f => animNames.includes(f));
    if (inPortraitStage && facesHere.length) {
      const row = document.createElement('div');
      row.className = 'sa-face-row';
      for (const f of facesHere) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `secondary-button sa-face-btn${f === this.currentFace ? ' active' : ''}`;
        b.dataset.face = f;
        b.textContent = f.replace('face_', '').replace('normal', '默认');
        b.title = `表情 ${f}`;
        b.addEventListener('click', e => {
          e.stopPropagation();
          this.setFace(f);
        });
        row.append(b);
      }
      this.toolbar.append(row);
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

  private syncSelects(names: string[], active: string) {
    if (!names.length) return;
    const inDialog = this.container.id === 'motion-stage' || !!this.container.closest('#motion-dialog');
    const inInline = this.container.id === 'inline-motion-stage' || !!this.container.closest('#inline-motion-preview');
    let id = '';
    if (inDialog) id = 'animation-select';
    else if (inInline) id = 'inline-animation-select';
    if (!id) return;
    const sel = document.getElementById(id) as HTMLSelectElement | null;
    if (!sel) return;
    const cur = sel.value;
    sel.replaceChildren();
    for (const name of names) {
      const o = document.createElement('option');
      o.value = name; o.textContent = name;
      sel.append(o);
    }
    sel.value = names.includes(cur) ? cur : active;
  }

  setFace(face: string) {
    if (!this.spine) return;
    const names: string[] = this.spine.skeleton.data.animations.map((a: any) => a.name);
    if (!names.includes(face)) return;
    this.spine.state.setAnimation(1, face, true);
    this.currentFace = face;
    for (const b of this.toolbar.querySelectorAll<HTMLElement>('.sa-face-btn')) {
      b.classList.toggle('active', b.dataset.face === face);
    }
    this.container.dataset.saFace = face;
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
    if (!name || !this.spine) return;
    const names: string[] = this.spine.skeleton.data.animations.map((a: any) => a.name);
    if (!names.includes(name)) return;
    this.spine.state.setAnimation(0, name, loop);
    this.currentBody = name;
    this.container.dataset.saAnim = name;
  }

  disposeView() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    if (this.observer) { this.observer.disconnect(); this.observer = null; }
    if (this.videoEl) {
      try { this.videoEl.pause(); this.videoEl.removeAttribute('src'); this.videoEl.load(); } catch { /* ignore */ }
      this.videoEl.remove();
      this.videoEl = null;
    }
    this.spine = null;
    this.currentBody = '';
    this.currentFace = '';
    delete this.container.dataset.saSpine;
    delete this.container.dataset.saVideo;
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    for (const c of this.container.querySelectorAll('canvas.sa-spine-canvas')) c.remove();
    for (const c of this.container.querySelectorAll('.sa-video-wrap')) c.remove();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    activePlayers.delete(this);
    this.generation++;
    this.disposeView();
    this.toolbar.remove();
  }
}
