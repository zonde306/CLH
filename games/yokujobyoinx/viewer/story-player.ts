import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Spine, PIXI, loadSpine42, applySpineAnimation, setSpineDim, assetUrl } from './spine42.ts';

export interface PortraitSpec {
  key: string;
  name?: string;
  skin: string;
  anchor: number;
  offsetX?: number;
  offsetY?: number;
  flip?: number;
  face?: string;
}

export interface CgSpec {
  key: string;
  skel: string;
  atlas: string;
  anim: string;
  intro?: string;
  speed?: number;
}

export interface StoryStep {
  idx: number;
  group?: number;
  kind?: string;
  bg?: string;
  transition?: string;
  flash?: boolean;
  dream?: boolean;
  camera?: { scale?: number; x?: number; y?: number };
  portraits?: PortraitSpec[];
  cg?: CgSpec | null;
  bgm?: Array<{ channel: string; file: string; loop: boolean; volume: number }>;
  ses?: string[];
  charAction?: { key: string; code: number; times: number } | null;
  speakerKey?: string;
  speaker?: string;
  text?: string;
  voiceFile?: string;
  options?: Array<{ label: string; target: number; group?: number }>;
  delayMs?: number;
  next?: number | null;
  end?: boolean;
}

export interface StoryDocument {
  id?: string;
  title?: string;
  steps: StoryStep[];
}

export interface StoryPlayerOptions {
  asset?: (file: string) => string;
  assetRoot?: string;
  positionKey?: string;
  characterName?: string;
  library?: unknown;
  onError?: (error: unknown) => void;
}

interface PortraitView {
  key: string;
  skin: string;
  face: string;
  pt: PortraitSpec;
  sp: Spine;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

function spineBounds(sp: Spine): { x: number; y: number; width: number; height: number } | null {
  try {
    sp.scale.set(1, 1);
    const b = sp.getLocalBounds();
    if (b && b.width > 1 && b.height > 1) return { x: b.x, y: b.y, width: b.width, height: b.height };
  } catch { /* ignore */ }
  return null;
}

export class YokujoStoryPlayer {
  host: HTMLElement;
  options: StoryPlayerOptions;
  assetRoot: string;
  root: HTMLDivElement;
  stage: HTMLDivElement;
  bgImg: HTMLImageElement;
  flashEl: HTMLDivElement;
  dialogueEl: HTMLDivElement;
  speakerEl: HTMLDivElement;
  textEl: HTMLDivElement;
  nextHintEl: HTMLSpanElement;
  branchEl: HTMLDivElement;
  endEl: HTMLDivElement;
  backlogEl: HTMLDivElement;
  statusEl: HTMLDivElement;
  toolbar: HTMLDivElement;
  posSpan: HTMLSpanElement;
  jumpSelect: HTMLSelectElement;
  autoBtn: HTMLButtonElement;
  muteBtn: HTMLButtonElement;
  backlogBtn: HTMLButtonElement;
  hideBtn: HTMLButtonElement;
  controls: StoryControls;

  app: import('pixi.js').Application | null = null;
  stageRoot: import('pixi.js').Container | null = null;
  cgHolder: import('pixi.js').Container | null = null;
  portraitHolder: import('pixi.js').Container | null = null;
  portraitViews = new Map<string, PortraitView>();
  cgSp: Spine | null = null;
  curCgSkel = '';
  curCgAnim = '';
  curBgFile = '';
  resizeObs: ResizeObserver | null = null;

  bgmMap = new Map<string, HTMLAudioElement>();
  voiceAudio: HTMLAudioElement;
  activeSe: HTMLAudioElement[] = [];

  steps: StoryStep[] = [];
  title = '';
  index = 0;
  autoPlay = false;
  muted = false;
  dialogHidden = false;
  destroyed = false;
  stepToken = 0;
  cgToken = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  chapterTimer: ReturnType<typeof setTimeout> | null = null;
  typeTimer: ReturnType<typeof setInterval> | null = null;
  typing = false;
  fullText = '';
  shakeUntil = 0;
  shakeHolder: import('pixi.js').Container | null = null;
  shakeBaseX = new WeakMap<object, number>();
  cgBounds = new WeakMap<object, { x: number; y: number; width: number; height: number }>();

  constructor(host: HTMLElement, options: StoryPlayerOptions = {}) {
    this.host = host;
    this.options = options || {};
    this.assetRoot = options.assetRoot || 'library/';

    host.innerHTML = '';
    host.classList.add('yb-adv-host');

    this.root = document.createElement('div');
    this.root.className = 'yb-adv';
    // SAFETY: 调试引用供 E2E 测试读取当前 step、音频与渲染实例。
    (this.root as HTMLDivElement & { __ybStory?: YokujoStoryPlayer }).__ybStory = this;

    this.stage = document.createElement('div');
    this.stage.className = 'yb-adv-stage';
    this.stage.tabIndex = 0;

    this.bgImg = document.createElement('img');
    this.bgImg.className = 'yb-adv-bg';
    this.bgImg.alt = '';
    this.bgImg.decoding = 'async';

    this.flashEl = document.createElement('div');
    this.flashEl.className = 'yb-adv-flash';
    this.flashEl.hidden = true;

    this.dialogueEl = document.createElement('div');
    this.dialogueEl.className = 'yb-adv-dialogue';
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'yb-adv-speaker';
    this.textEl = document.createElement('div');
    this.textEl.className = 'yb-adv-text';
    this.nextHintEl = document.createElement('span');
    this.nextHintEl.className = 'yb-adv-next-hint';
    this.nextHintEl.textContent = '▼';
    this.dialogueEl.append(this.speakerEl, this.textEl, this.nextHintEl);

    this.branchEl = document.createElement('div');
    this.branchEl.className = 'yb-adv-branches';
    this.branchEl.hidden = true;

    this.endEl = document.createElement('div');
    this.endEl.className = 'yb-adv-end-banner';
    this.endEl.hidden = true;

    this.backlogEl = document.createElement('div');
    this.backlogEl.className = 'yb-adv-backlog';
    this.backlogEl.hidden = true;

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'yb-adv-status';
    this.statusEl.hidden = true;

    this.stage.append(this.bgImg, this.flashEl, this.dialogueEl, this.branchEl, this.endEl, this.backlogEl, this.statusEl);

    this.toolbar = document.createElement('div');
    this.toolbar.className = 'yb-adv-toolbar';
    this.autoBtn = document.createElement('button');
    this.autoBtn.type = 'button'; this.autoBtn.textContent = '自动播放';
    this.autoBtn.addEventListener('click', () => this.toggleAuto());
    this.muteBtn = document.createElement('button');
    this.muteBtn.type = 'button'; this.muteBtn.textContent = '静音';
    this.muteBtn.addEventListener('click', () => this.toggleMute());
    this.backlogBtn = document.createElement('button');
    this.backlogBtn.type = 'button'; this.backlogBtn.textContent = '台词记录';
    this.backlogBtn.addEventListener('click', () => this.toggleBacklog());
    this.hideBtn = document.createElement('button');
    this.hideBtn.type = 'button'; this.hideBtn.textContent = '隐藏文本框';
    this.hideBtn.addEventListener('click', () => {
      this.dialogHidden = !this.dialogHidden;
      this.root.classList.toggle('yb-dialog-hidden', this.dialogHidden);
      this.hideBtn.setAttribute('aria-pressed', String(this.dialogHidden));
    });
    this.jumpSelect = document.createElement('select');
    this.jumpSelect.className = 'yb-adv-jump';
    this.jumpSelect.setAttribute('aria-label', '跳转到指定句');
    this.jumpSelect.addEventListener('change', () => {
      const idx = Number(this.jumpSelect.value);
      if (Number.isInteger(idx) && idx >= 0) {
        this.stopAuto();
        this.showStep(idx);
      }
    });
    this.posSpan = document.createElement('span');
    this.posSpan.className = 'yb-adv-pos';
    this.toolbar.append(this.autoBtn, this.muteBtn, this.backlogBtn, this.hideBtn, this.jumpSelect);
    this.root.append(this.stage, this.toolbar);

    this.controls = new StoryControls(this.root, {
      previous: () => { this.stopAuto(); this.showStep(this.index - 1); },
      next: () => { this.stopAuto(); this.advance(); },
      restart: () => { this.stopAuto(); this.showStep(0); },
    }, { position: this.posSpan, onError: err => this.options.onError?.(err) });
    this.root.append(this.controls.element);
    host.append(this.root);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';

    this.stage.addEventListener('click', ev => {
      const t = ev.target as HTMLElement | null;
      if (!t) return;
      if (t.closest('.yb-adv-branches') || t.closest('.yb-adv-backlog') || t.closest('.yb-adv-end-banner')) return;
      if (this.backlogEl.hidden === false) return;
      this.advanceOrSkipType();
    });
    this.stage.addEventListener('keydown', ev => {
      if (!this.backlogEl.hidden) { if (ev.key === 'Escape') this.backlogEl.hidden = true; return; }
      if (ev.key === 'ArrowRight' || ev.key === ' ' || ev.key === 'Enter') {
        ev.preventDefault(); this.advanceOrSkipType();
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault(); this.stopAuto(); this.showStep(this.index - 1);
      }
    });

    this.resizeObs = new ResizeObserver(() => { this.layoutAll(); });
    this.resizeObs.observe(this.stage);
  }

  private asset(file: string): string {
    return this.options.asset ? this.options.asset(file) : assetUrl(this.assetRoot, file);
  }

  private ensureApp(): void {
    if (this.app) return;
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || 960));
    const h = Math.max(180, Math.round(rect.height || 540));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
      preserveDrawingBuffer: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'yb-adv-canvas';
    view.style.width = '100%'; view.style.height = '100%';
    view.style.display = 'block'; view.style.position = 'absolute';
    view.style.inset = '0'; view.style.zIndex = '2';
    this.stage.insertBefore(view, this.dialogueEl);
    this.stageRoot = new PIXI.Container();
    this.cgHolder = new PIXI.Container();
    this.portraitHolder = new PIXI.Container();
    this.stageRoot.addChild(this.cgHolder, this.portraitHolder);
    this.app.stage.addChild(this.stageRoot);
    this.app.ticker.add(() => {
      const holder = this.shakeHolder;
      if (!holder) return;
      const baseX = this.shakeBaseX.get(holder) ?? holder.position.x;
      if (Date.now() >= this.shakeUntil) {
        holder.position.x = baseX;
        this.shakeHolder = null;
      } else {
        holder.position.x = baseX + Math.sin(Date.now() * 0.06) * 7;
      }
    });
  }

  async load(data: StoryDocument): Promise<void> {
    this.destroyed = false;
    this.title = String(data?.title || '');
    this.steps = Array.isArray(data?.steps) ? data.steps : [];
    this.ensureApp();
    this.jumpSelect.replaceChildren(...this.steps.map((s, i) => {
      const sp = s.speaker ? `【${s.speaker}】` : '';
      const txt = String(s.text || '').replace(/\s+/g, ' ').slice(0, 24);
      return new Option(`${i + 1}. ${sp}${txt}`, String(i));
    }));
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;
    let start = 0;
    if (this.options.positionKey) {
      try {
        const saved = Number(localStorage.getItem(this.options.positionKey));
        if (Number.isInteger(saved) && saved > 0 && saved < this.steps.length) start = saved;
      } catch { /* ignore */ }
    }
    await this.showStep(start);
  }

  fail(error: unknown): void {
    this.statusEl.hidden = false;
    this.statusEl.textContent = `剧情加载失败：${error instanceof Error ? error.message : String(error)}`;
  }

  private clearTimers(): void {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.chapterTimer) { clearTimeout(this.chapterTimer); this.chapterTimer = null; }
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.typing = false;
  }

  stopAuto(): void {
    this.autoPlay = false;
    this.autoBtn.textContent = '自动播放';
    this.autoBtn.setAttribute('aria-pressed', 'false');
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private scheduleAuto(): void {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (!this.autoPlay || this.destroyed) return;
    const s = this.steps[this.index];
    if (!s || s.kind === 'branch' || (Array.isArray(s.options) && s.options.length)) { this.stopAuto(); return; }
    const wait = Math.min(7000, 2200 + String(s.text || '').length * 55 + (s.voiceFile ? 1500 : 0));
    this.autoTimer = setTimeout(() => {
      if (this.autoPlay && !this.destroyed) this.advance();
    }, wait);
  }

  toggleAuto(): void {
    if (this.autoPlay) { this.stopAuto(); return; }
    this.autoPlay = true;
    this.autoBtn.textContent = '停止自动';
    this.autoBtn.setAttribute('aria-pressed', 'true');
    this.scheduleAuto();
  }

  toggleMute(): void {
    this.muted = !this.muted;
    for (const a of this.bgmMap.values()) a.muted = this.muted;
    this.voiceAudio.muted = this.muted;
    for (const a of this.activeSe) a.muted = this.muted;
    this.muteBtn.textContent = this.muted ? '取消静音' : '静音';
    this.muteBtn.setAttribute('aria-pressed', String(this.muted));
  }

  toggleBacklog(): void {
    this.backlogEl.hidden = !this.backlogEl.hidden;
    if (this.backlogEl.hidden) return;
    this.backlogEl.replaceChildren();
    const head = document.createElement('div');
    head.className = 'yb-adv-backlog-head';
    head.textContent = '台词记录（点击任意台词可跳转）';
    const close = document.createElement('button');
    close.type = 'button'; close.textContent = '关闭'; close.className = 'secondary-button';
    close.addEventListener('click', e => { e.stopPropagation(); this.backlogEl.hidden = true; });
    head.append(close);
    this.backlogEl.append(head);
    for (let i = 0; i <= this.index && i < this.steps.length; i++) {
      const s = this.steps[i];
      if (!s.text) continue;
      const row = document.createElement('div');
      row.className = 'yb-adv-log-line';
      const sp = document.createElement('span');
      sp.className = 'yb-adv-log-speaker'; sp.textContent = s.speaker ? `${s.speaker}：` : '';
      const tx = document.createElement('span');
      tx.textContent = s.text;
      row.append(sp, tx);
      row.addEventListener('click', e => {
        e.stopPropagation();
        this.backlogEl.hidden = true;
        this.stopAuto();
        this.showStep(i);
      });
      this.backlogEl.append(row);
    }
    this.backlogEl.scrollTop = this.backlogEl.scrollHeight;
  }

  advanceOrSkipType(): void {
    if (this.typing) { this.finishTyping(); return; }
    this.advance();
  }

  advance(): void {
    const s = this.steps[this.index];
    if (!s) return;
    if (s.kind === 'branch' || (Array.isArray(s.options) && s.options.length)) return;
    if (s.end || s.next === null || this.index >= this.steps.length - 1) {
      this.showEndBanner();
      return;
    }
    this.showStep(typeof s.next === 'number' ? s.next : this.index + 1);
  }

  private showEndBanner(): void {
    this.stopAuto();
    this.endEl.replaceChildren();
    const label = document.createElement('span');
    label.textContent = '本篇剧情已播放完毕';
    const restart = document.createElement('button');
    restart.type = 'button'; restart.textContent = '重新播放'; restart.className = 'secondary-button';
    restart.addEventListener('click', e => { e.stopPropagation(); this.showStep(0); });
    const close = document.createElement('button');
    close.type = 'button'; close.textContent = '关闭'; close.className = 'secondary-button';
    close.addEventListener('click', e => { e.stopPropagation(); this.endEl.hidden = true; });
    this.endEl.append(label, restart, close);
    this.endEl.hidden = false;
  }

  private renderBranches(options: Array<{ label: string; target: number }>): void {
    this.branchEl.replaceChildren();
    const title = document.createElement('div');
    title.className = 'yb-adv-branch-title';
    title.textContent = '请选择分支';
    this.branchEl.append(title);
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'yb-branch-button';
      btn.textContent = opt.label || '分支';
      btn.dataset.target = String(opt.target);
      btn.addEventListener('click', e => {
        e.stopPropagation();
        this.stopAuto();
        this.showStep(opt.target);
      });
      this.branchEl.append(btn);
    }
    this.branchEl.hidden = false;
    this.stopAuto();
  }

  async showStep(targetIndex: number): Promise<void> {
    if (this.destroyed || !this.steps.length || !Number.isFinite(targetIndex)) return;
    const i = Math.max(0, Math.min(this.steps.length - 1, Math.trunc(targetIndex)));
    this.index = i;
    if (this.options.positionKey) {
      try { localStorage.setItem(this.options.positionKey, String(i)); } catch { /* ignore */ }
    }
    this.clearTimers();
    this.endEl.hidden = true;
    this.jumpSelect.value = String(i);
    this.posSpan.textContent = `${i + 1} / ${this.steps.length}`;
    const s = this.steps[i];

    this.renderStepVisual(s);
    this.renderStepAudio(s);

    const options = Array.isArray(s.options) && s.options.length ? s.options : null;
    if (s.kind === 'branch' || options) {
      this.finishTyping();
      this.dialogueEl.style.opacity = '0';
      this.renderBranches(options || []);
    } else {
      this.branchEl.hidden = true;
      this.dialogueEl.style.opacity = '';
      this.speakerEl.textContent = s.speaker || (s.kind === 'chapter' ? this.title : '');
      this.root.classList.toggle('yb-chapter-card', s.kind === 'chapter');
      this.startTyping(String(s.text || ''));
      if (s.kind === 'chapter') {
        const delay = Math.min(2200, Math.max(1000, s.delayMs || 1500));
        this.chapterTimer = setTimeout(() => { if (!this.destroyed) this.advance(); }, delay);
      } else {
        this.scheduleAuto();
      }
    }
  }

  private startTyping(text: string): void {
    this.fullText = text;
    if (!text) { this.textEl.textContent = ''; this.typing = false; return; }
    this.typing = true;
    this.textEl.textContent = '';
    let pos = 0;
    const stepChars = text.length > 80 ? 3 : 2;
    this.typeTimer = setInterval(() => {
      pos += stepChars;
      this.textEl.textContent = text.slice(0, pos);
      if (pos >= text.length) {
        if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
        this.typing = false;
      }
    }, 28);
  }

  private finishTyping(): void {
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.textEl.textContent = this.fullText;
    this.typing = false;
  }

  private renderStepVisual(s: StoryStep): void {
    this.ensureApp();
    if (s.bg && s.bg !== this.curBgFile) {
      this.curBgFile = s.bg;
      this.bgImg.src = this.asset(s.bg);
    }
    if (s.flash) {
      this.flashEl.hidden = false;
      this.flashEl.style.opacity = '1';
      setTimeout(() => {
        this.flashEl.style.opacity = '0';
        setTimeout(() => { if (!this.destroyed) this.flashEl.hidden = true; }, 260);
      }, 60);
    }
    this.root.classList.toggle('yb-dream', Boolean(s.dream));

    const token = this.stepToken + 1;
    this.stepToken = token;
    if (s.cg) {
      this.portraitHolder!.visible = false;
      void this.updateCg(s.cg, token);
    } else {
      void this.clearCg();
      this.portraitHolder!.visible = true;
      this.syncPortraits(s.portraits || [], s, token);
    }
  }

  private async clearCg(): Promise<void> {
    this.cgToken++;
    if (this.cgSp) {
      try { this.cgSp.parent?.removeChild(this.cgSp); this.cgSp.destroy({ texture: false, baseTexture: false } as never); } catch { /* ignore */ }
      this.cgSp = null;
    }
    this.curCgSkel = '';
    this.curCgAnim = '';
  }

  private async updateCg(cg: CgSpec, stepToken: number): Promise<void> {
    const speed = Number(cg.speed) > 0 ? Number(cg.speed) : 1;
    if (this.cgSp && this.curCgSkel === cg.skel) {
      if (this.curCgAnim !== cg.anim) {
        this.curCgAnim = applySpineAnimation(this.cgSp, cg.anim || 'idle01', true);
      }
      this.cgSp.state.timeScale = speed;
      this.layoutCg();
      return;
    }
    const cgToken = ++this.cgToken;
    const oldSp = this.cgSp;
    this.cgSp = null;
    this.curCgSkel = cg.skel;
    this.curCgAnim = cg.anim || 'idle01';
    if (oldSp) {
      try { oldSp.parent?.removeChild(oldSp); oldSp.destroy({ texture: false, baseTexture: false } as never); } catch { /* ignore */ }
    }
    this.statusEl.hidden = false;
    this.statusEl.textContent = '正在加载动态场景…';
    try {
      const loaded = await loadSpine42(`cg:${cg.skel}`, this.assetRoot, { skel: cg.skel, atlas: cg.atlas || cg.skel.replace(/\.json$/, '.atlas') });
      if (this.destroyed || cgToken !== this.cgToken || stepToken !== this.stepToken) return;
      const sp = new Spine(loaded.skeletonData);
      sp.state.timeScale = speed;
      const useIntro = cg.intro && loaded.animations.includes(cg.intro) && cg.intro !== cg.anim;
      applySpineAnimation(sp, cg.anim || 'idle01', true, useIntro ? cg.intro : undefined);
      sp.update(0);
      const b = spineBounds(sp);
      if (b) this.cgBounds.set(sp, b);
      this.cgHolder!.addChild(sp);
      this.cgSp = sp;
      this.curCgAnim = cg.anim || 'idle01';
      this.statusEl.hidden = true;
      this.layoutCg();
    } catch (err) {
      if (this.destroyed || cgToken !== this.cgToken) return;
      this.statusEl.hidden = false;
      this.statusEl.textContent = `动态场景加载失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private layoutCg(): void {
    if (!this.app || !this.cgSp) return;
    const w = this.stage.clientWidth || this.app.renderer.width;
    const h = this.stage.clientHeight || this.app.renderer.height;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    const b = this.cgBounds.get(this.cgSp) || spineBounds(this.cgSp);
    if (b) this.cgBounds.set(this.cgSp, b);
    if (!b) return;
    const s = Math.min((w * 0.97) / b.width, (h * 0.86) / b.height);
    this.cgSp.scale.set(s, s);
    this.cgSp.position.set(w / 2 - (b.x + b.width / 2) * s, h * 0.47 - (b.y + b.height / 2) * s);
  }

  private async syncPortraits(list: PortraitSpec[], s: StoryStep, token: number): Promise<void> {
    const wanted = new Map<string, PortraitSpec>();
    for (const pt of list) {
      if (!pt || !pt.skin) continue;
      wanted.set(String(pt.key || pt.skin), pt);
    }
    for (const [key, view] of [...this.portraitViews.entries()]) {
      if (!wanted.has(key)) {
        try { view.sp.parent?.removeChild(view.sp); view.sp.destroy({ texture: false, baseTexture: false } as never); } catch { /* ignore */ }
        this.portraitViews.delete(key);
      }
    }
    for (const [key, pt] of wanted.entries()) {
      const existing = this.portraitViews.get(key);
      const face = pt.face || 'Normal';
      if (existing && existing.skin === pt.skin) {
        existing.pt = pt;
        if (existing.face !== face) {
          applySpineAnimation(existing.sp, face, true);
          existing.face = face;
        }
        continue;
      }
      if (existing) {
        try { existing.sp.parent?.removeChild(existing.sp); existing.sp.destroy({ texture: false, baseTexture: false } as never); } catch { /* ignore */ }
        this.portraitViews.delete(key);
      }
      const skel = `media/spine/role_spine/${pt.skin}/skeleton.json`;
      const atlas = `media/spine/role_spine/${pt.skin}/skeleton.atlas`;
      try {
        const loaded = await loadSpine42(`portrait:${pt.skin}`, this.assetRoot, { skel, atlas });
        if (this.destroyed || token !== this.stepToken || !wanted.has(key)) return;
        const sp = new Spine(loaded.skeletonData);
        applySpineAnimation(sp, face, true);
        sp.update(0);
        const bounds = spineBounds(sp) || { x: -200, y: -500, width: 400, height: 1000 };
        this.portraitHolder!.addChild(sp);
        this.portraitViews.set(key, { key, skin: pt.skin, face, pt, sp, bounds });
      } catch (err) {
        if (!this.destroyed) this.options.onError?.(err);
      }
    }
    this.applyPortraitLayoutAndDim(s);
  }

  private applyPortraitLayoutAndDim(s: StoryStep): void {
    const w = this.stage.clientWidth || 960, h = this.stage.clientHeight || 540;
    const visibleViews = [...this.portraitViews.values()].filter(v => (s.portraits || []).some(pt => String(pt.key || pt.skin) === v.key));
    const n = visibleViews.length;
    const speakerKey = s.speakerKey || '';
    const speakerName = s.speaker || '';
    const isSpeaker = (v: PortraitView): boolean => {
      if (speakerKey && (v.key === speakerKey || v.pt.key === speakerKey)) return true;
      if (speakerName && v.pt.name === speakerName) return true;
      return false;
    };
    const anySpeakerOnStage = speakerName && speakerName !== 'レオ' && speakerName !== 'player' && visibleViews.some(isSpeaker);
    for (const v of visibleViews) {
      const anchor = v.pt.anchor;
      let rx = 0.5;
      if (anchor === -1) rx = n > 1 ? 0.24 : 0.32;
      else if (anchor === 1) rx = n > 1 ? 0.76 : 0.68;
      const b = v.bounds!;
      let scale = (h * 0.86) / b.height;
      scale = Math.min(scale, (w * 0.6) / b.width);
      const sx = v.pt.flip ? -scale : scale;
      v.sp.scale.set(sx, scale);
      const x = w * rx + (Number(v.pt.offsetX) || 0) * 0.8 - (b.x + b.width / 2) * sx;
      const y = h * 0.99 - (b.y + b.height) * scale + (Number(v.pt.offsetY) || 0) * 0.3;
      v.sp.position.set(x, y);
      setSpineDim(v.sp, anySpeakerOnStage && !isSpeaker(v));
      if (s.charAction && (s.charAction.key === v.key || s.charAction.key === v.pt.key || s.charAction.key === v.pt.name) && Date.now() >= this.shakeUntil) {
        this.shakeHolder = v.sp;
        this.shakeBaseX.set(v.sp, x);
        this.shakeUntil = Date.now() + 480;
      }
    }
    if (this.app) {
      const cw = this.stage.clientWidth, ch = this.stage.clientHeight;
      if (cw >= 2 && ch >= 2 && (this.app.renderer.width !== Math.round(cw) || this.app.renderer.height !== Math.round(ch))) {
        this.app.renderer.resize(Math.round(cw), Math.round(ch));
      }
    }
  }

  private layoutAll(): void {
    this.layoutCg();
    const cur = this.steps[this.index];
    if (cur && !cur.cg && this.app) this.applyPortraitLayoutAndDim(cur);
  }

  private renderStepAudio(s: StoryStep): void {
    const wantedChannels = new Map<string, { file: string; loop: boolean; volume: number }>();
    for (const b of s.bgm || []) if (b && b.file) wantedChannels.set(String(b.channel || b.file), b);
    for (const [ch, audio] of [...this.bgmMap.entries()]) {
      if (!wantedChannels.has(ch)) {
        try { audio.pause(); audio.removeAttribute('src'); } catch { /* ignore */ }
        this.bgmMap.delete(ch);
      }
    }
    for (const [ch, b] of wantedChannels.entries()) {
      let audio = this.bgmMap.get(ch);
      const fileKey = String(b.file);
      if (!audio || audio.dataset.file !== fileKey) {
        if (audio) { try { audio.pause(); } catch { /* ignore */ } }
        audio = new Audio();
        audio.dataset.file = fileKey;
        audio.src = this.asset(b.file);
        this.bgmMap.set(ch, audio);
      }
      audio.loop = Boolean(b.loop);
      audio.volume = Math.max(0, Math.min(1, (b.volume ?? 1) * 0.42));
      audio.muted = this.muted;
      if (audio.paused) audio.play().catch(() => { /* autoplay policy */ });
    }

    for (const a of this.activeSe) { try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ } }
    this.activeSe = [];
    for (const se of s.ses || []) {
      if (!se) continue;
      const a = new Audio(this.asset(se));
      a.volume = 0.45;
      a.muted = this.muted;
      a.play().catch(() => { /* ignore */ });
      this.activeSe.push(a);
    }

    try { this.voiceAudio.pause(); } catch { /* ignore */ }
    if (s.voiceFile) {
      this.voiceAudio.src = this.asset(s.voiceFile);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.muted = this.muted;
      this.voiceAudio.play().catch(() => { /* autoplay policy */ });
    } else {
      this.voiceAudio.removeAttribute('src');
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearTimers();
    this.stepToken++;
    this.cgToken++;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    for (const a of this.bgmMap.values()) { try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ } }
    this.bgmMap.clear();
    try { this.voiceAudio.pause(); this.voiceAudio.removeAttribute('src'); } catch { /* ignore */ }
    for (const a of this.activeSe) { try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ } }
    this.activeSe = [];
    for (const view of this.portraitViews.values()) {
      try { view.sp.parent?.removeChild(view.sp); view.sp.destroy({ texture: false, baseTexture: false } as never); } catch { /* ignore */ }
    }
    this.portraitViews.clear();
    void this.clearCg();
    try { this.app?.destroy(true); } catch { /* ignore */ }
    this.app = null;
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.root.remove();
  }
}
