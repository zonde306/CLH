import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Spine } from '@esotericsoftware/spine-pixi/dist/Spine.js';
import {
  loadSpineFromMedia, safeSetAnimation, computeBounds, assetUrl,
  type SpineAsset, type BoundsBox,
} from './spine41.ts';

interface ModelView {
  slot: number;
  kind: 'portrait' | 'cg';
  charId: number;
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
  animations: string[];
  defaultAnimation: string;
  x: number;
  y: number;
  scale: number;
  anim: string;
  loop: boolean;
  dim: boolean;
}

interface StoryStep {
  speaker?: string;
  speakerCharId?: number;
  text?: string;
  bg?: string | null;
  bgm?: string | null;
  sfx?: string[];
  voice?: string[];
  models?: ModelView[];
}

interface StoryData {
  id?: string;
  title?: string;
  category?: string;
  steps?: StoryStep[];
}

interface ModelRender {
  key: string;
  m: ModelView;
  sp: any;
  bounds: BoundsBox;
  assetData: SpineAsset;
  curAnim: string;
  loop: boolean;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
};

function modelKey(m: ModelView): string {
  return `${m.slot}:${m.skel}`;
}

export class SinPhantomStoryPlayer {
  host: HTMLElement;
  options: { assetRoot?: string; asset?: (file: string) => string; onError?: (e: Error) => void };
  root: HTMLDivElement;
  stage: HTMLDivElement;
  bgImg: HTMLImageElement;
  nameEl: HTMLDivElement;
  textEl: HTMLDivElement;
  hudEl: HTMLDivElement;
  controls: StoryControls;
  autoBtn: HTMLButtonElement;
  jumpSelect: HTMLSelectElement;
  app: PIXI.Application | null = null;
  modelLayer: PIXI.Container | null = null;
  renders = new Map<string, ModelRender>();
  data: StoryData = { steps: [] };
  steps: StoryStep[] = [];
  index = 0;
  assetRoot = 'library/';
  destroyed = false;
  modelGen = 0;
  autoTimer: number | null = null;
  bgmAudio: HTMLAudioElement | null = null;
  voiceAudio: HTMLAudioElement | null = null;
  sfxAudios: HTMLAudioElement[] = [];
  voiceSeq = 0;
  currentBgm = '';
  currentBg = '';
  resizeObs: ResizeObserver | null = null;
  events = new AbortController();

  constructor(host: HTMLElement, options: { assetRoot?: string; asset?: (file: string) => string; onError?: (e: Error) => void } = {}) {
    this.host = host;
    this.options = options || {};
    this.assetRoot = options?.assetRoot || 'library/';

    this.root = el('div', 'sp-adv');
    (this.root as HTMLDivElement & { __spStory?: SinPhantomStoryPlayer }).__spStory = this;
    (globalThis as Record<string, unknown>).__spStory = this;

    this.stage = el('div', 'sp-adv-stage');
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'button');
    this.stage.setAttribute('aria-label', '点击推进剧情');
    this.bgImg = el('img', 'sp-adv-bg');
    this.bgImg.alt = '剧情背景';
    this.hudEl = el('div', 'sp-adv-hud', '准备就绪');
    this.nameEl = el('div', 'sp-adv-speaker');
    this.textEl = el('div', 'sp-adv-text');
    const hint = el('div', 'sp-adv-hint', '点击继续 ▸');

    const dlg = el('div', 'sp-adv-dialogue');
    dlg.append(this.nameEl, this.textEl, hint);
    this.stage.append(this.bgImg, this.hudEl, dlg);

    const bar = el('div', 'sp-adv-toolbar');
    this.autoBtn = el('button', 'secondary-button', '自动播放：关');
    this.autoBtn.type = 'button';
    this.jumpSelect = el('select', 'sp-adv-jump');
    this.jumpSelect.setAttribute('aria-label', '跳转到剧情段落');
    bar.append(this.autoBtn, this.jumpSelect);

    this.root.append(this.stage, bar);
    this.host.replaceChildren(this.root);

    this.controls = new StoryControls(this.root, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { onError: e => this.handleError(e) });
    this.root.append(this.controls.element);
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;

    this.stage.addEventListener('click', e => {
      e.stopPropagation();
      void this.next();
    }, { signal: this.events.signal });
    this.autoBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.toggleAuto();
    }, { signal: this.events.signal });
    this.jumpSelect.addEventListener('change', e => {
      e.stopPropagation();
      const v = Number(this.jumpSelect.value);
      if (Number.isInteger(v) && v >= 0 && v < this.steps.length) this.showStep(v);
    }, { signal: this.events.signal });
    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.root.isConnected) return;
      const active = document.activeElement;
      if (active && (active.tagName === 'SELECT' || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
      const dlgEl = this.host.closest('dialog');
      if (dlgEl && !dlgEl.open) return;
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); void this.next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.previous(); }
    }, { signal: this.events.signal });

    this.ensureApp();
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(this.stage);
  }

  private ensureApp(): void {
    if (this.app) return;
    this.app = new PIXI.Application({
      width: 1920, height: 1080, backgroundAlpha: 0, antialias: true,
      resolution: 1, autoDensity: false, autoStart: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'sp-adv-canvas';
    Object.assign(view.style, {
      position: 'absolute', left: '0', top: '0', width: '100%', height: '100%',
      pointerEvents: 'none', zIndex: '2',
    });
    this.bgImg.after(view);
    this.modelLayer = new PIXI.Container();
    this.app.stage.addChild(this.modelLayer);
  }

  async load(data: StoryData): Promise<void> {
    this.data = data || { steps: [] };
    this.steps = Array.isArray(this.data.steps) ? this.data.steps : [];
    this.jumpSelect.replaceChildren();
    this.steps.forEach((st, i) => {
      const spkPart = st.speaker ? `${st.speaker}：` : '';
      const raw = (st.text || '').trim() || '♪';
      this.jumpSelect.append(new Option(`${String(i + 1).padStart(3, '0')} ${spkPart}${raw.replace(/\n/g, ' ').slice(0, 18)}`, String(i)));
    });
    if (!this.steps.length) {
      this.nameEl.textContent = this.data.title || '剧情';
      this.textEl.textContent = '该剧本暂无内容。';
      return;
    }
    this.showStep(0);
    void this.preloadWindow(0, 12);
  }

  fail(error: unknown): void {
    this.nameEl.textContent = '加载失败';
    this.textEl.textContent = error instanceof Error ? error.message : String(error);
  }

  private handleError(error: Error): void {
    this.options.onError?.(error);
  }

  private async preloadWindow(from: number, count: number): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    for (let i = from; i < Math.min(this.steps.length, from + count); i++) {
      const s = this.steps[i];
      const bg = this.effectiveBg(i);
      if (bg) {
        const img = new Image();
        img.src = assetUrl(this.assetRoot, bg);
      }
      for (const m of s.models || []) {
        jobs.push(loadSpineFromMedia(`${this.assetRoot}|${m.skel}`, this.assetRoot, {
          kind: 'spine', skel: m.skel, atlas: m.atlas, pages: m.pages || [],
        }).catch(() => null));
      }
    }
    await Promise.all(jobs);
  }

  private effectiveBg(i: number): string | null {
    for (let k = i; k >= 0; k--) {
      const v = this.steps[k]?.bg;
      if (v !== undefined) return v || '';
    }
    return '';
  }

  private effectiveBgm(i: number): string | null {
    for (let k = i; k >= 0; k--) {
      const v = this.steps[k]?.bgm;
      if (v !== undefined) return v || null;
    }
    return null;
  }

  showStep(i: number): void {
    if (this.destroyed || i < 0 || i >= this.steps.length) return;
    this.index = i;
    const s = this.steps[i];
    this.nameEl.textContent = s.speaker || '';
    this.nameEl.hidden = !s.speaker;
    const tx = (s.text || '').trim();
    this.textEl.textContent = tx || (s.voice?.length ? '♪' : '♪ 音效');
    this.jumpSelect.value = String(i);
    this.controls.element.dataset.stepIndex = String(i);
    this.stage.dataset.stepIndex = String(i);
    this.hudEl.textContent = `${this.data.title || '剧情'} · ${i + 1}/${this.steps.length}`;

    const bg = (this.effectiveBg(i) || '').trim();
    this.stage.dataset.bg = bg;
    if (bg) {
      if (bg !== this.currentBg) {
        this.currentBg = bg;
        this.bgImg.src = assetUrl(this.assetRoot, bg);
      }
      this.bgImg.style.opacity = '1';
    } else {
      this.currentBg = '';
      this.bgImg.style.opacity = '0';
    }

    const bgm = this.effectiveBgm(i);
    this.stage.dataset.bgm = bgm || '';
    if (bgm && bgm !== this.currentBgm) this.playBgm(bgm);
    else if (!bgm && this.currentBgm) this.stopBgm();

    this.playVoice(s.voice || []);
    this.playSfx(s.sfx || []);
    void this.updateModels(s.models || []);
    this.layout();

    if (this.autoTimer !== null) {
      window.clearTimeout(this.autoTimer);
      this.scheduleAutoNext();
    }
  }

  private async updateModels(models: ModelView[]): Promise<void> {
    const gen = ++this.modelGen;
    const wanted = new Map<string, ModelView>();
    for (const m of models) wanted.set(modelKey(m), m);

    for (const [key, r] of this.renders) {
      if (!wanted.has(key)) {
        try { r.sp?.destroy(); } catch { /* ignore */ }
        this.renders.delete(key);
      }
    }

    const tasks: Promise<void>[] = [];
    for (const [key, m] of wanted) {
      const existing = this.renders.get(key);
      if (existing) {
        const anim = m.anim || m.defaultAnimation;
        const loop = m.loop !== false;
        if ((anim && anim !== existing.curAnim) || loop !== existing.loop) {
          existing.curAnim = safeSetAnimation(existing.sp, anim, loop, m.animations || [anim]);
          existing.loop = loop;
          existing.bounds = computeBounds(existing.sp, existing.assetData.bounds);
        }
        existing.m = m;
        continue;
      }
      tasks.push((async () => {
        try {
          const assetData = await loadSpineFromMedia(`${this.assetRoot}|${m.skel}`, this.assetRoot, {
            kind: 'spine', skel: m.skel, atlas: m.atlas, pages: m.pages || [],
          });
          if (this.destroyed || gen !== this.modelGen || this.renders.has(key)) return;
          const sp = new Spine(assetData.skeletonData);
          const anim = m.anim || m.defaultAnimation;
          const curAnim = safeSetAnimation(sp, anim, m.loop !== false, m.animations || [anim]);
          const bounds = computeBounds(sp, assetData.bounds);
          this.renders.set(key, { key, m, sp, bounds, assetData, curAnim, loop: m.loop !== false });
        } catch (err) {
          this.handleError(err instanceof Error ? err : new Error(String(err)));
        }
      })());
    }
    await Promise.all(tasks);
    if (this.destroyed || gen !== this.modelGen || !this.modelLayer) return;
    // Match compiler back-to-front draw order: add/attach in `models` sequence.
    const ordered: PIXI.Container[] = [];
    for (const m of models) {
      const r = this.renders.get(modelKey(m));
      if (r && !ordered.includes(r.sp)) ordered.push(r.sp);
    }
    this.modelLayer.removeChildren();
    for (const sp of ordered) this.modelLayer.addChild(sp);
    this.layout();
  }

  layout(): void {
    if (!this.app || !this.modelLayer || this.destroyed) return;
    const rect = this.stage.getBoundingClientRect();
    const w = rect.width || 960;
    const h = rect.height || 540;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    const k = Math.min(w / 1920, h / 1080);
    const ox = (w - 1920 * k) / 2;
    const oy = (h - 1080 * k) / 2;
    for (const r of this.renders.values()) {
      const { m, sp, bounds: b } = r;
      if (!sp || b.height < 1 || b.width < 1) continue;
      if (m.kind === 'cg') {
        const s = Math.min(1920 / b.width, 1080 / b.height) * 0.98 * (m.scale || 1) * k;
        const cx = ox + (960 + (m.x || 0)) * k;
        const cy = oy + (540 - (m.y || 0)) * k;
        sp.scale.set(s, s);
        sp.position.set(cx - (b.x + b.width / 2) * s, cy - (b.y + b.height / 2) * s);
        r.sp.alpha = 1;
      } else {
        const s = (860 / b.height) * ((m.scale || 1.5) / 1.5) * k;
        const px = ox + (960 + (m.x || 0)) * k;
        const bottomY = oy + (540 - (m.y === 0 ? -350 : m.y)) * k;
        sp.scale.set(s, s);
        sp.position.set(px - (b.x + b.width / 2) * s, bottomY - (b.y + b.height) * s);
        r.sp.alpha = m.dim ? 0.55 : 1;
      }
    }
  }

  private stopBgm(): void {
    this.currentBgm = '';
    if (this.bgmAudio) { try { this.bgmAudio.pause(); } catch { /* ignore */ } this.bgmAudio = null; }
  }

  private playBgm(rel: string): void {
    this.stopBgm();
    this.currentBgm = rel;
    const a = new Audio(assetUrl(this.assetRoot, rel));
    a.loop = true;
    a.volume = 0.3;
    this.bgmAudio = a;
    a.play().catch(() => { /* autoplay policy */ });
  }

  private stopVoices(): void {
    this.voiceSeq++;
    if (this.voiceAudio) { try { this.voiceAudio.pause(); } catch { /* ignore */ } this.voiceAudio = null; }
  }

  private playVoice(files: string[]): void {
    this.stopVoices();
    const seq = this.voiceSeq;
    const list = files.filter(Boolean);
    if (!list.length) return;
    const playAt = (idx: number) => {
      if (this.destroyed || seq !== this.voiceSeq || idx >= list.length) return;
      const a = new Audio(assetUrl(this.assetRoot, list[idx]));
      a.volume = 0.95;
      this.voiceAudio = a;
      a.addEventListener('ended', () => { if (seq === this.voiceSeq) playAt(idx + 1); }, { once: true });
      a.play().catch(() => {});
    };
    playAt(0);
  }

  private playSfx(files: string[]): void {
    for (const a of this.sfxAudios) { try { a.pause(); } catch { /* ignore */ } }
    this.sfxAudios = [];
    for (const rel of files.filter(Boolean)) {
      const a = new Audio(assetUrl(this.assetRoot, rel));
      a.volume = 0.55;
      this.sfxAudios.push(a);
      a.play().catch(() => {});
    }
  }

  async next(): Promise<void> {
    if (this.index + 1 < this.steps.length) this.showStep(this.index + 1);
    else this.stopAuto();
    if (this.bgmAudio?.paused) this.bgmAudio.play().catch(() => {});
  }

  previous(): void {
    if (this.index > 0) this.showStep(this.index - 1);
  }

  restart(): void {
    this.stopAuto();
    this.showStep(0);
  }

  toggleAuto(): void {
    if (this.autoTimer !== null) { this.stopAuto(); return; }
    this.autoBtn.textContent = '自动播放：开';
    this.scheduleAutoNext();
  }

  private scheduleAutoNext(): void {
    if (this.autoTimer !== null) window.clearTimeout(this.autoTimer);
    const tx = this.steps[this.index]?.text || '';
    const delay = Math.max(3000, Math.min(11000, tx.length * 130 + 1600));
    this.autoTimer = window.setTimeout(() => {
      this.autoTimer = null;
      if (this.destroyed) return;
      if (this.index + 1 < this.steps.length) {
        this.showStep(this.index + 1);
      } else {
        this.stopAuto();
      }
    }, delay);
  }

  stopAuto(): void {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); clearInterval(this.autoTimer); this.autoTimer = null; }
    this.autoBtn.textContent = '自动播放：关';
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.modelGen++;
    this.stopAuto();
    this.stopBgm();
    this.stopVoices();
    for (const a of this.sfxAudios) { try { a.pause(); } catch { /* ignore */ } }
    this.sfxAudios = [];
    this.events.abort();
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    for (const r of this.renders.values()) { try { r.sp?.destroy(); } catch { /* ignore */ } }
    this.renders.clear();
    this.controls.destroy();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    if ((globalThis as Record<string, unknown>).__spStory === this) delete (globalThis as Record<string, unknown>).__spStory;
    this.root.remove();
  }
}
