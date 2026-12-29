import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { TextureAtlas } from '@pixi-spine/base';
import { Spine, AtlasAttachmentLoader, SkeletonBinary, type SkeletonData } from '@pixi-spine/runtime-4.0';
import { assetUrl } from './player.ts';

interface ModelView {
  slot: number;
  kind: string;
  modelId?: string;
  image?: string;
  charId?: string;
  x: number;
  y: number;
  scale: number;
  anim: string;
}

interface StoryStep {
  speaker?: string;
  text?: string;
  bg?: string | null;
  bgm?: string | null;
  video?: string | null;
  videoLoop?: boolean;
  sfx?: Array<{ file: string; delay: number }>;
  models?: ModelView[];
}

interface StoryData {
  id?: string;
  title?: string;
  category?: string;
  models?: Record<string, ModelAssetsLite>;
  steps?: StoryStep[];
}

interface ModelAssetsLite {
  kind?: string;
  skel: string;
  atlas: string;
  pages?: Array<{ name: string; file: string; pma?: boolean }>;
  animations?: string[];
  defaultAnimation?: string;
}

type SpineInstance = InstanceType<typeof Spine>;

interface SlotRender {
  modelId: string;
  sp: SpineInstance;
  curAnim: string;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
};

export class DemoinnStoryPlayer {
  host: HTMLElement;
  options: { assetRoot?: string; onError?: (e: Error) => void };
  root: HTMLDivElement;
  stage: HTMLDivElement;
  frame: HTMLDivElement;
  bgImg: HTMLImageElement;
  stillsLayer: HTMLDivElement;
  canvasHost: HTMLDivElement;
  hudEl: HTMLDivElement;
  nameEl: HTMLDivElement;
  textEl: HTMLDivElement;
  toolbar: HTMLDivElement;
  autoBtn: HTMLButtonElement;
  uiBtn: HTMLButtonElement;
  posLabel: HTMLSpanElement;
  slider: HTMLInputElement;
  controls: StoryControls;

  app: PIXI.Application | null = null;
  modelLayer: PIXI.Container | null = null;
  renders = new Map<number, SlotRender>();
  videoEl: HTMLVideoElement | null = null;
  currentVideo = '';
  bgmAudio: HTMLAudioElement;
  currentBgm = '';
  curBg = '';
  curVideo = '';
  uiHidden = false;
  autoMode = false;
  autoTimer: number | null = null;
  timers = new Set<number>();
  events = new AbortController();

  data: StoryData = { steps: [] };
  steps: StoryStep[] = [];
  index = 0;
  assetRoot = 'library/';
  destroyed = false;
  gen = 0;
  spineCache = new Map<string, Promise<SkeletonData>>();

  constructor(host: HTMLElement, options: { assetRoot?: string; onError?: (e: Error) => void } = {}) {
    this.host = host;
    this.options = options || {};
    this.assetRoot = options?.assetRoot || 'library/';

    this.root = el('div', 'di-adv');
    (this.root as HTMLDivElement & { __diStory?: DemoinnStoryPlayer }).__diStory = this;
    (globalThis as Record<string, unknown>).__diStory = this;

    this.stage = el('div', 'di-adv-stage');
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'button');
    this.stage.setAttribute('aria-label', '点击推进剧情');
    this.frame = el('div', 'di-adv-frame');

    this.bgImg = el('img', 'di-adv-bg');
    this.bgImg.alt = '背景';
    this.stillsLayer = el('div', 'di-adv-stills');
    this.canvasHost = el('div', 'di-adv-canvas');

    this.hudEl = el('div', 'di-adv-hud', '准备就绪');
    this.nameEl = el('div', 'di-adv-speaker');
    this.textEl = el('div', 'di-adv-text');
    const hint = el('div', 'di-adv-hint', '点击继续 ▸');
    const dlg = el('div', 'di-adv-dialogue');
    dlg.append(this.nameEl, this.textEl, hint);

    this.frame.append(this.bgImg, this.stillsLayer, this.canvasHost, this.hudEl, dlg);
    this.stage.append(this.frame);
    this.stage.addEventListener('click', () => this.next(), { signal: this.events.signal });

    this.toolbar = el('div', 'di-adv-toolbar');
    this.autoBtn = el('button', 'secondary-button', '自动播放');
    this.autoBtn.type = 'button';
    this.autoBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleAuto(); }, { signal: this.events.signal });
    this.uiBtn = el('button', 'secondary-button', '隐藏界面');
    this.uiBtn.type = 'button';
    this.uiBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleUi(); }, { signal: this.events.signal });
    this.slider = el('input', 'di-adv-slider');
    this.slider.type = 'range';
    this.slider.min = '0';
    this.slider.value = '0';
    this.slider.addEventListener('input', (e) => {
      e.stopPropagation();
      this.go(Number(this.slider.value));
    }, { signal: this.events.signal });
    this.posLabel = el('span', 'di-adv-pos', '0 / 0');
    this.toolbar.append(this.autoBtn, this.uiBtn, this.slider, this.posLabel);

    this.controls = new StoryControls(this.root, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, {
      onError: (err) => { this.options?.onError?.(err); },
    });
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;

    this.root.append(this.stage, this.toolbar, this.controls.element);
    this.host.replaceChildren(this.root);
    (globalThis as Record<string, unknown>).__diStory = this;

    this.bgmAudio = document.createElement('audio');
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.45;
    this.bgmAudio.preload = 'auto';

    this.ensureApp();
    document.addEventListener('keydown', (ev) => {
      if (this.destroyed) return;
      if (ev.key === 'ArrowRight' || ev.key === ' ') { ev.preventDefault(); this.next(); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); this.previous(); }
    }, { signal: this.events.signal });
  }

  private ensureApp(): void {
    if (this.app) return;
    this.app = new PIXI.Application({
      width: 540, height: 960, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.canvasHost.append(view);
    this.modelLayer = new PIXI.Container();
    this.app.stage.addChild(this.modelLayer);
  }

  private loadSpineSkeleton(model: ModelAssetsLite, assetRoot: string): Promise<SkeletonData> {
    const key = `${assetRoot}|${model.skel}`;
    const existing = this.spineCache.get(key);
    if (existing) return existing;
    const promise = (async () => {
      const [skelRes, atlasRes] = await Promise.all([
        fetch(assetUrl(assetRoot, model.skel)),
        fetch(assetUrl(assetRoot, model.atlas)),
      ]);
      if (!skelRes.ok) throw new Error(`skel HTTP ${skelRes.status}`);
      if (!atlasRes.ok) throw new Error(`atlas HTTP ${atlasRes.status}`);
      const skelBuf = await skelRes.arrayBuffer();
      const atlasText = await atlasRes.text();
      const pages = model.pages || [];
      const atlas = new TextureAtlas(atlasText, (pageName: string, done: (bt: PIXI.BaseTexture) => void) => {
        const lower = String(pageName).toLowerCase();
        const baseLower = lower.split('/').pop() || lower;
        const found = pages.find(p => p.name === pageName)
          || pages.find(p => p.name.toLowerCase() === lower)
          || pages.find(p => (p.name.split('/').pop() || '').toLowerCase() === baseLower)
          || pages[0];
        done(PIXI.BaseTexture.from(assetUrl(assetRoot, found ? found.file : String(pageName))));
      });
      return new SkeletonBinary(new AtlasAttachmentLoader(atlas)).readSkeletonData(new Uint8Array(skelBuf));
    })();
    this.spineCache.set(key, promise);
    return promise;
  }

  async load(data: StoryData): Promise<void> {
    if (this.destroyed) return;
    this.stopAuto();
    this.data = data || { steps: [] };
    this.steps = this.data.steps || [];
    this.slider.max = String(Math.max(0, this.steps.length - 1));
    this.index = 0;
    this.curBg = '';
    this.curVideo = '';
    await this.renderStep(0);
  }

  async showStep(i: number): Promise<void> {
    if (!this.steps.length) return;
    const clamped = Math.max(0, Math.min(this.steps.length - 1, i));
    await this.renderStep(clamped);
  }

  effectiveBg(i: number): string {
    for (let k = Math.min(i, this.steps.length - 1); k >= 0; k--) {
      const b = this.steps[k].bg;
      if (b) return b;
    }
    return this.curBg;
  }

  restart(): void { this.go(0); }
  previous(): void { this.go(this.index - 1); }
  next(): void {
    if (this.index >= this.steps.length - 1) { this.stopAuto(); return; }
    this.go(this.index + 1);
  }

  go(index: number): void {
    if (!this.steps.length) return;
    const clamped = Math.max(0, Math.min(this.steps.length - 1, index));
    this.renderStep(clamped).catch(err => this.options?.onError?.(err as Error));
  }

  private toggleAuto(): void {
    this.autoMode = !this.autoMode;
    this.autoBtn.textContent = this.autoMode ? '停止自动' : '自动播放';
    this.autoBtn.classList.toggle('active', this.autoMode);
    if (this.autoMode) this.scheduleAuto();
    else this.clearAutoTimer();
  }

  private stopAuto(): void {
    this.autoMode = false;
    this.autoBtn.textContent = '自动播放';
    this.autoBtn.classList.remove('active');
    this.clearAutoTimer();
  }

  private clearAutoTimer(): void {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private scheduleAuto(): void {
    this.clearAutoTimer();
    if (!this.autoMode || this.destroyed) return;
    this.autoTimer = window.setTimeout(() => {
      if (this.index >= this.steps.length - 1) { this.stopAuto(); return; }
      this.go(this.index + 1);
    }, 2800);
  }

  private toggleUi(): void {
    this.uiHidden = !this.uiHidden;
    this.root.classList.toggle('di-ui-hidden', this.uiHidden);
    this.uiBtn.textContent = this.uiHidden ? '显示界面' : '隐藏界面';
  }

  private async renderStep(i: number): Promise<void> {
    const gen = ++this.gen;
    this.index = i;
    const step = this.steps[i];
    if (!step) return;
    this.controls.element.dataset.stepIndex = String(i);

    if (step.bg !== undefined) {
      this.curBg = step.bg || '';
      if (this.curBg) {
        this.bgImg.src = assetUrl(this.assetRoot, this.curBg);
        this.bgImg.style.opacity = '1';
      } else {
        this.bgImg.style.opacity = '0';
      }
    }
    if (step.bgm !== undefined && step.bgm !== this.currentBgm) {
      this.currentBgm = step.bgm || '';
      if (this.currentBgm) {
        this.bgmAudio.src = assetUrl(this.assetRoot, this.currentBgm);
        this.bgmAudio.play().catch(() => { /* autoplay policy */ });
      } else {
        this.bgmAudio.pause();
      }
    }

    this.nameEl.textContent = step.speaker || '';
    this.nameEl.style.display = step.speaker ? '' : 'none';
    this.textEl.textContent = step.text || '';
    this.hudEl.textContent = '';
    this.slider.value = String(i);
    this.posLabel.textContent = `${i + 1} / ${this.steps.length}`;
    this.controls.previous.disabled = i <= 0;
    this.controls.next.disabled = i >= this.steps.length - 1;

    // Video
    if (step.video !== undefined && (step.video || '') !== this.curVideo) {
      this.curVideo = step.video || '';
      if (this.videoEl) { try { this.videoEl.pause(); this.videoEl.remove(); } catch { /* ignore */ } this.videoEl = null; }
      if (this.curVideo) {
        const v = el('video', 'di-adv-video');
        v.src = assetUrl(this.assetRoot, this.curVideo);
        v.loop = Boolean(step.videoLoop);
        v.autoplay = true;
        v.playsInline = true;
        v.controls = true;
        v.addEventListener('click', ev => ev.stopPropagation(), { signal: this.events.signal });
        v.play().catch(() => { /* user gesture */ });
        this.frame.insertBefore(v, this.hudEl);
        this.videoEl = v;
      }
    } else if (this.videoEl && step.video !== null) {
      this.videoEl.loop = Boolean(step.videoLoop ?? this.videoEl.loop);
    }

    // SFX
    for (const s of (step.sfx || [])) {
      const playOne = () => {
        if (this.destroyed) return;
        const a = new Audio(assetUrl(this.assetRoot, s.file));
        a.volume = 0.7;
        a.play().catch(() => { /* ignore */ });
      };
      if (s.delay > 0) {
        const t = window.setTimeout(() => { this.timers.delete(t); playOne(); }, s.delay * 1000);
        this.timers.add(t);
      } else playOne();
    }

    await this.renderModels(step.models || [], gen);
    if (gen === this.gen && this.autoMode) this.scheduleAuto();
  }

  private async renderModels(views: ModelView[], gen: number): Promise<void> {
    const hasStill = views.some(v => v.kind === 'still');
    const activeSlots = new Set(views.filter(v => v.kind !== 'still').map(v => v.slot));
    for (const [slotNum, r] of Array.from(this.renders)) {
      if (hasStill || !activeSlots.has(slotNum)) {
        try { r.sp.destroy(); } catch { /* ignore */ }
        this.renders.delete(slotNum);
      }
    }

    // Still images (by draw order)
    this.stillsLayer.replaceChildren();
    const modelsById = this.data.models || {};
    const assetRoot = this.assetRoot;

    for (let idx = 0; idx < views.length; idx++) {
      const v = views[idx];
      if (v.kind === 'still' || !v.modelId) {
        if (v.image) {
          const img = el('img', 'di-adv-still-img');
          img.src = assetUrl(assetRoot, v.image);
          img.alt = 'CG';
          this.stillsLayer.append(img);
        }
        continue;
      }
      const model = modelsById[v.modelId];
      if (!model || !model.skel) continue;
      try {
        const sd = await this.loadSpineSkeleton(model, assetRoot);
        if (this.destroyed || gen !== this.gen) return;
        let r = this.renders.get(v.slot);
        if (!r || r.modelId !== v.modelId) {
          if (r) { try { r.sp.destroy(); } catch { /* ignore */ } }
          const sp = new Spine(sd);
          r = { modelId: v.modelId, sp, curAnim: '' };
          this.renders.set(v.slot, r);
        }
        const anim = v.anim || model.defaultAnimation || model.animations?.[0] || '';
        if (anim && anim !== r.curAnim && (model.animations || []).includes(anim)) {
          r.sp.state.setAnimation(0, anim, true);
          r.curAnim = anim;
        } else if (!r.curAnim && model.defaultAnimation) {
          r.sp.state.setAnimation(0, model.defaultAnimation, true);
          r.curAnim = model.defaultAnimation;
        }
        r.sp.state.update(0);
        r.sp.state.apply(r.sp.skeleton);
        r.sp.skeleton.updateWorldTransform();

        const b = r.sp.getLocalBounds();
        const bw = b.width || 1000, bh = b.height || 1800;
        if (v.kind === 'portrait') {
          const scaleFactor = Math.max(0.45, Math.min(2.6, (v.scale || 1) / 1.2));
          const s = (710 * scaleFactor) / bh;
          r.sp.scale.set(s, s);
          const px = Math.max(60, Math.min(480, 270 + (v.x / 1080) * 380));
          const bottomY = 840 - (v.y / 1920) * 960;
          r.sp.position.set(px - (b.x + bw / 2) * s, bottomY - (b.y + bh) * s);
        } else {
          const scaleFactor = Math.max(0.3, Math.min(2.5, (v.scale || 1) / 1.2));
          const s = Math.min(540 / bw, 920 / bh) * scaleFactor;
          r.sp.scale.set(s, s);
          const cx = 270 + v.x * 0.3;
          const cy = 465 - v.y * 0.3;
          r.sp.position.set(cx - (b.x + bw / 2) * s, cy - (b.y + bh / 2) * s);
        }
      } catch (err) {
        console.warn('[demoinn] spine render failed', v.modelId, err);
      }
    }

    // Enforce z-order of Spine children matching views order
    if (this.modelLayer) {
      const ordered: SpineInstance[] = [];
      for (const v of views) {
        const r = this.renders.get(v.slot);
        if (r && v.kind !== 'still') ordered.push(r.sp);
      }
      for (const sp of ordered) this.modelLayer.addChild(sp); // addChild reorders to end in call order
    }
  }

  fail(error: unknown): void {
    this.hudEl.textContent = `剧情加载失败：${error instanceof Error ? error.message : String(error)}`;
    this.textEl.textContent = '';
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.gen++;
    this.stopAuto();
    this.events.abort();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    try { this.bgmAudio.pause(); this.bgmAudio.src = ''; } catch { /* ignore */ }
    if (this.videoEl) { try { this.videoEl.pause(); this.videoEl.remove(); } catch { /* ignore */ } this.videoEl = null; }
    for (const [, r] of this.renders) { try { r.sp.destroy(); } catch { /* ignore */ } }
    this.renders.clear();
    this.spineCache.clear();
    if (this.app) { try { this.app.destroy(true); } catch { /* ignore */ } this.app = null; }
    this.controls.destroy();
    this.root.remove();
    (globalThis as Record<string, unknown>).__diStory = undefined;
  }
}
