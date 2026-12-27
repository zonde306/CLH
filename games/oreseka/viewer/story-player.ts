import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, safeSetAnimation, placeSpine, assetUrl,
  type ResolvedSpine, type SpineAsset, type BoundsBox,
} from './spine41.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface R18Ref {
  u: string;
  key?: string;
  anim?: string;
  loop?: boolean;
  cnum?: number;
}

interface StepItem {
  name?: string;
  text?: string;
  bgm?: string;
  voice?: string;
  moan?: string;
  moanLoop?: boolean;
  r18?: R18Ref[];
  char?: number;
}

interface StageState {
  bgm: string;
  moan: string;
  moanLoop: boolean;
  r18: R18Ref[];
  portraitCnum: number;
  voicePath: string;
  hasAnyR18: boolean;
}

interface RenderedItem {
  key: string;
  sp: any;
  asset: SpineAsset;
  holder: PIXI.Container;
  bounds: BoundsBox;
  anim: string;
}

const VW = 1920;
const VH = 1080;
const NUM_ANIM_MAP: Record<string, string> = {
  '1': 'normal', '2': 'harder', '3': 'harder1', '4': 'dash', '5': 'spurt', '6': 'done',
  '7': 'harder2', '8': 'done',
};

function speakerLabel(name?: string): string {
  if (!name) return '';
  if (name === 'Player') return 'オレ';
  return name;
}

export class OresekaStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  asset: (file: string) => string;
  assetRoot: string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;

  stage: HTMLElement;
  bgImage: HTMLImageElement;
  canvasHolder: HTMLElement;
  counter: HTMLElement;
  titleBadge: HTMLElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  textEl: HTMLElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;

  voiceAudio: HTMLAudioElement;
  moanAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;

  app: any = null;
  world: any = null;
  rendered: RenderedItem[] = [];
  resizeObs: ResizeObserver | null = null;
  rafId: number | null = null;
  lastTick = 0;

  data: any = {};
  steps: StepItem[] = [];
  position = 0;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  currentBgm = '';
  currentMoan = '';
  currentVoicePath = '';
  audioUnlocked = false;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  bgToken = 0;
  stageToken = 0;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    host.classList.add('or-reader');
    (host as HTMLElement & { __oresekaStory?: OresekaStoryPlayer }).__oresekaStory = this;
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'オレ鍛冶 剧情播放器，点击画面或按空格继续');

    this.stage = node('div', 'or-stage');
    this.bgImage = node('img', 'or-bg');
    this.bgImage.alt = '';
    this.bgImage.hidden = true;
    this.canvasHolder = node('div', 'or-spine-layer');

    const topbar = node('div', 'or-topbar');
    this.counter = node('span', 'or-counter', '0 / 0');
    this.titleBadge = node('span', 'or-title-badge', '');
    const makeBtn = (cls: string, label: string, fn: () => void) => {
      const b = node('button', `or-tool-btn ${cls}`, label) as HTMLButtonElement;
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(); }, { signal: this.events.signal });
      return b;
    };
    const backlogBtn = makeBtn('or-backlog-btn', '记录', () => this.toggleBacklog());
    this.autoButton = makeBtn('or-auto', '自动：关', () => this.toggleAuto());
    this.autoButton.setAttribute('aria-pressed', 'false');
    this.voiceButton = makeBtn('or-voice-toggle', '语音：开', () => this.toggleVoice());
    this.voiceButton.setAttribute('aria-pressed', 'true');
    this.bgmButton = makeBtn('or-bgm-toggle', 'BGM：开', () => this.toggleBgm());
    this.bgmButton.setAttribute('aria-pressed', 'true');
    topbar.append(this.counter, this.titleBadge, backlogBtn, this.autoButton, this.voiceButton, this.bgmButton);

    this.voiceBadge = makeBtn('or-voice-badge', '🔊 重播语音', () => this.replayVoice());
    this.voiceBadge.hidden = true;

    this.dialogue = node('div', 'or-dialogue');
    this.speaker = node('strong', 'or-speaker');
    this.textEl = node('p', 'or-text');
    const hint = node('span', 'or-hint', '▼');
    this.dialogue.append(this.speaker, this.textEl, hint);

    this.backlogOverlay = node('div', 'or-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'or-backlog-head');
    blHead.append(node('strong', '', '台词记录'), makeBtn('or-backlog-close', '关闭', () => this.toggleBacklog(false)));
    this.backlogList = node('div', 'or-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);
    this.backlogOverlay.addEventListener('click', e => {
      if (e.target === this.backlogOverlay) this.toggleBacklog(false);
    }, { signal: this.events.signal });

    this.stage.append(this.bgImage, this.canvasHolder, topbar, this.voiceBadge, this.dialogue, this.backlogOverlay);
    this.stage.addEventListener('click', e => {
      const t = e.target as HTMLElement | null;
      if (!t || t.closest('button') || t.closest('.or-backlog')) return;
      this.unlockAudio();
      this.next().catch(() => {});
    }, { signal: this.events.signal });

    const posEl = node('span', 'or-position');
    this.controls = new StoryControls(host, {
      previous: () => this.previous(), next: () => this.next(), restart: () => this.restart(),
    }, { className: 'or-controls', position: posEl, onError: err => this.fail(err) });
    host.append(this.stage, this.controls.element);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.moanAudio = new Audio();
    this.moanAudio.preload = 'auto';
    this.moanAudio.loop = true;
    this.moanAudio.volume = 0.42;
    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.3;

    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.host.isConnected) return;
      const dlg = this.host.closest('dialog');
      if (dlg && !dlg.open) return;
      if ((e.key === 'ArrowRight' || e.key === ' ') && (e.target as HTMLElement)?.tagName !== 'BUTTON') {
        e.preventDefault();
        this.unlockAudio();
        this.next().catch(() => {});
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.previous().catch(() => {});
      }
    }, { signal: this.events.signal });
  }

  ensureCanvas(): void {
    if (this.app) return;
    this.app = new PIXI.Application({
      width: VW, height: VH, backgroundAlpha: 0, antialias: true, autoStart: false,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    this.app.view.style.width = '100%';
    this.app.view.style.height = '100%';
    this.app.view.style.display = 'block';
    this.canvasHolder.replaceChildren(this.app.view);
    this.world = new PIXI.Container();
    this.app.stage.addChild(this.world);
    this.resizeObs = new ResizeObserver(() => this.fitWorld());
    this.resizeObs.observe(this.stage);
    this.fitWorld();
    this.startLoop();
  }

  fitWorld(): void {
    if (!this.app || !this.world) return;
    const rect = this.stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.app.renderer.resize(Math.round(rect.width), Math.round(rect.height));
    const s = Math.min(rect.width / VW, rect.height / VH);
    this.world.scale.set(s, s);
    this.world.position.set((rect.width - VW * s) / 2, (rect.height - VH * s) / 2);
    this.layoutRendered();
    try { this.app.render(); } catch { /* ignore */ }
  }

  layoutRendered(): void {
    for (const r of this.rendered) {
      if (r.key.startsWith('r18:')) {
        placeSpine(r.sp, r.bounds, 'contain', VW / 2, VH * 0.46, VW * 1.35, VH * 1.02, 0.98);
      } else {
        placeSpine(r.sp, r.bounds, 'bottom', VW / 2, VH * 1.02, VW, VH * 0.96, 0.96);
      }
    }
  }

  startLoop(): void {
    if (this.rafId !== null) return;
    const tick = (now: number) => {
      if (this.destroyed || !this.app) { this.rafId = null; return; }
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTick ? Math.min(0.1, (now - this.lastTick) / 1000) : 1 / 60;
      this.lastTick = now;
      for (const r of this.rendered) {
        try { r.sp.update(dt); } catch { /* ignore */ }
      }
      try { this.app.render(); } catch { /* ignore */ }
    };
    this.lastTick = performance.now();
    this.rafId = requestAnimationFrame(tick);
  }

  positionKey(): string {
    return this.options.positionKey || `oreseka-pos-${this.data?.id || this.metadata?.id || ''}`;
  }

  async load(data: any): Promise<void> {
    this.data = data || {};
    this.steps = Array.isArray(data?.steps) ? data.steps : [];
    this.titleBadge.textContent = String(data?.title || '').slice(0, 40);
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = !this.steps.length;
    this.ensureCanvas();
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(this.positionKey()));
      if (Number.isInteger(saved) && saved > 0 && saved < this.steps.length) start = saved;
    } catch { /* ignore */ }
    await this.goToRaw(start, true);
  }

  computeStateAt(idx: number): StageState {
    const fallbackPortrait = Number(this.data?.charCnum || 1);
    const st: StageState = { bgm: '', moan: '', moanLoop: true, r18: [], portraitCnum: fallbackPortrait, voicePath: '', hasAnyR18: false };
    for (let i = 0; i <= idx && i < this.steps.length; i++) {
      const s = this.steps[i];
      if (s.bgm) st.bgm = s.bgm;
      if (s.voice) st.voicePath = s.voice;
      if (s.moan) { st.moan = s.moan; st.moanLoop = s.moanLoop !== false; }
      if (Array.isArray(s.r18) && s.r18.length) { st.r18 = s.r18; st.hasAnyR18 = true; }
      if (s.char && s.char >= 1 && s.char <= 30) st.portraitCnum = s.char;
    }
    return st;
  }

  async goToRaw(rawIndex: number, immediate = false): Promise<void> {
    if (!this.steps.length) return;
    const nextPos = Math.max(0, Math.min(this.steps.length - 1, rawIndex));
    this.position = nextPos;
    try { localStorage.setItem(this.positionKey(), String(nextPos)); } catch { /* ignore */ }
    const step = this.steps[nextPos];
    const st = this.computeStateAt(nextPos);

    this.counter.textContent = `${nextPos + 1} / ${this.steps.length}`;
    this.speaker.textContent = speakerLabel(step.name);
    this.textEl.textContent = String(step.text || '').trim() || '（场景 / 动作）';
    this.voiceBadge.hidden = !st.voicePath;

    this.clearAutoTimer();
    this.applyBackground(st);
    this.applyBgm(st.bgm);
    this.applyMoan(st);
    const token = ++this.stageToken;
    await this.applyModels(st, step, token);
    this.playVoice(st.voicePath, token);
    if (this.autoPlay) this.scheduleAuto();
    if (immediate) this.layoutRendered();
  }

  async applyBackground(st?: StageState): Promise<void> {
    const defaultCg = String(this.data?.defaultCg || '');
    const token = ++this.bgToken;
    if (st && st.r18.length > 0 && defaultCg) {
      if (this.destroyed || token !== this.bgToken) return;
      this.bgImage.src = assetUrl(this.assetRoot, defaultCg);
      this.bgImage.classList.add('or-bg-soft');
      this.bgImage.hidden = false;
      return;
    }
    this.bgImage.classList.remove('or-bg-soft');
    const bgName = String(this.data?.bg || 'SceneBack_1');
    try {
      const r = await this.resolveMedia('bg', bgName);
      if (this.destroyed || token !== this.bgToken || r.kind !== 'file') return;
      this.bgImage.src = assetUrl(this.assetRoot, r.file);
      this.bgImage.hidden = false;
    } catch {
      if (!this.destroyed && token === this.bgToken && defaultCg) {
        this.bgImage.src = assetUrl(this.assetRoot, defaultCg);
        this.bgImage.hidden = false;
      }
    }
  }

  async applyModels(st: StageState, step: StepItem, token: number): Promise<void> {
    const desired: Array<{ key: string; mk: string; u: string; anim: string; loop: boolean }> = [];
    const isR18Story = this.data?.category === 'r18' || this.data?.adult;
    if (st.r18.length) {
      for (const ref of st.r18.slice(0, 2)) {
        desired.push({
          key: `r18:${ref.u}`, mk: 'r18', u: ref.u,
          anim: ref.anim || 'normal', loop: true,
        });
      }
    } else if (st.portraitCnum >= 1) {
      const wantedChar = step.char && step.char > 0 ? step.char : st.portraitCnum;
      desired.push({ key: `portrait:${wantedChar}`, mk: 'portrait', u: String(wantedChar), anim: 'idle', loop: true });
      st.portraitCnum = wantedChar;
    } else if (!isR18Story) {
      desired.push({ key: `portrait:${st.portraitCnum}`, mk: 'portrait', u: String(st.portraitCnum), anim: 'idle', loop: true });
    }

    const sameKeys = desired.length === this.rendered.length && desired.every((d, i) => this.rendered[i]?.key === d.key);
    if (sameKeys) {
      for (let i = 0; i < desired.length; i++) {
        const d = desired[i];
        const item = this.rendered[i];
        const target = this.pickStepAnim(item.asset, d.anim, d.loop);
        if (target !== item.anim) {
          item.anim = safeSetAnimation(item.sp, target, d.loop, ['normal', 'idle']);
        }
      }
      try { this.app?.render(); } catch { /* ignore */ }
      return;
    }

    const nextItems: RenderedItem[] = [];
    for (const d of desired) {
      const keepIdx = this.rendered.findIndex(r => r.key === d.key && r.anim !== '__never__');
      if (keepIdx >= 0) {
        const kept = this.rendered.splice(keepIdx, 1)[0];
        const target = this.pickStepAnim(kept.asset, d.anim, d.loop);
        kept.anim = safeSetAnimation(kept.sp, target, d.loop, ['normal', 'idle']);
        nextItems.push(kept);
        continue;
      }
      try {
        const r = await this.resolveMedia(d.mk, d.u);
        if (this.destroyed || token !== this.stageToken || r.kind !== 'spine') return;
        const asset = await loadSpineFromMedia(`${this.assetRoot}|${d.mk}|${d.u}`, this.assetRoot, r as ResolvedSpine);
        if (this.destroyed || token !== this.stageToken) { asset.dispose(); return; }
        const sp = createSpine41(asset);
        const holder = new PIXI.Container();
        holder.addChild(sp);
        this.world.addChild(holder);
        const target = this.pickStepAnim(asset, d.anim, d.loop);
        const anim = safeSetAnimation(sp, target, d.loop, ['normal', 'idle']);
        nextItems.push({ key: d.key, sp, asset, holder, bounds: asset.bounds, anim });
      } catch (err) {
        console.warn('[oreseka] 模型加载失败', d.u, err);
      }
    }
    if (token !== this.stageToken) {
      for (const it of nextItems) {
        if (!this.rendered.includes(it)) { this.world.removeChild(it.holder); it.holder.destroy({ children: true }); }
      }
      return;
    }
    for (const old of this.rendered) {
      this.world.removeChild(old.holder);
      try { old.holder.destroy({ children: true }); } catch { /* ignore */ }
    }
    this.rendered = nextItems;
    this.layoutRendered();
    try { this.app?.render(); } catch { /* ignore */ }
  }

  private pickStepAnim(asset: SpineAsset, wanted: string, loop: boolean): string {
    if (asset.animations.includes(wanted)) return wanted;
    const mapped = NUM_ANIM_MAP[wanted];
    if (mapped && asset.animations.includes(mapped)) return mapped;
    if (mapped === 'harder1' && asset.animations.includes('harder')) return 'harder';
    if (loop && asset.animations.includes('normal')) return 'normal';
    if (loop && asset.animations.includes('idle')) return 'idle';
    return asset.animations[0] || '';
  }

  private async resolveFileUrl(kind: string, u: string): Promise<string> {
    const r = await this.resolveMedia(kind, u);
    if (r.kind !== 'file') throw new Error('资源不是文件类型');
    return assetUrl(this.assetRoot, r.file);
  }

  async applyBgm(bgmPath: string): Promise<void> {
    const target = this.bgmEnabled ? bgmPath : '';
    if (target === this.currentBgm) return;
    this.currentBgm = target;
    if (!target) { this.bgmAudio.pause(); return; }
    try {
      const url = await this.resolveFileUrl('bgm', target);
      if (this.destroyed || target !== this.currentBgm) return;
      if (this.bgmAudio.src !== url) { this.bgmAudio.src = url; this.bgmAudio.load(); }
      this.bgmAudio.play().catch(() => {});
    } catch (err) { console.warn('[oreseka] BGM 解析失败', target, err); }
  }

  async applyMoan(st: StageState): Promise<void> {
    const target = this.voiceEnabled ? st.moan : '';
    const loopKey = target ? `${target}|${st.moanLoop}` : '';
    if (loopKey === this.currentMoan) return;
    this.currentMoan = loopKey;
    if (!target) { this.moanAudio.pause(); return; }
    try {
      const url = await this.resolveFileUrl('voice', target);
      if (this.destroyed || loopKey !== this.currentMoan) return;
      this.moanAudio.loop = st.moanLoop;
      if (this.moanAudio.src !== url) { this.moanAudio.src = url; this.moanAudio.load(); }
      this.moanAudio.play().catch(() => {});
    } catch (err) { console.warn('[oreseka] 情景配音解析失败', target, err); }
  }

  async playVoice(voicePath: string, token: number): Promise<void> {
    this.voiceAudio.pause();
    if (!voicePath || !this.voiceEnabled) return;
    try {
      const url = await this.resolveFileUrl('voice', voicePath);
      if (this.destroyed || token !== this.stageToken || !this.voiceEnabled) return;
      this.voiceAudio.src = url;
      this.voiceAudio.load();
      this.voiceAudio.play().catch(() => {});
    } catch { /* missing voice non-fatal */ }
  }

  unlockAudio(): void {
    if (this.audioUnlocked) return;
    this.audioUnlocked = true;
    if (this.currentBgm && this.bgmEnabled) {
      this.bgmAudio.play().catch(() => {});
    }
  }

  toggleBacklog(force?: boolean): void {
    let show = !this.backlogOverlay.hidden;
    if (force === undefined) show = !show;
    else show = force;
    this.backlogOverlay.hidden = !show;
    if (show) this.renderBacklog();
  }

  renderBacklog(): void {
    this.backlogList.replaceChildren();
    for (let i = 0; i <= this.position; i++) {
      const s = this.steps[i];
      const line = node('div', 'or-backlog-line');
      const who = speakerLabel(s.name) || '旁白';
      line.append(node('strong', '', who), node('span', '', String(s.text || '').trim()));
      line.style.cursor = 'pointer';
      line.addEventListener('click', () => {
        this.toggleBacklog(false);
        this.goToRaw(i).catch(() => {});
      });
      this.backlogList.appendChild(line);
    }
  }

  toggleAuto(force?: boolean): void {
    if (force === undefined) this.autoPlay = !this.autoPlay;
    else this.autoPlay = force;
    this.autoButton.textContent = `自动：${this.autoPlay ? '开' : '关'}`;
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.clearAutoTimer();
    if (this.autoPlay) this.scheduleAuto();
  }

  private clearAutoTimer(): void {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = null;
  }

  scheduleAuto(): void {
    this.clearAutoTimer();
    const step = this.steps[this.position];
    const len = String(step?.text || '').length;
    const advance = () => {
      if (this.destroyed || !this.autoPlay) return;
      if (this.position < this.steps.length - 1) this.next().catch(() => {});
      else this.toggleAuto(false);
    };
    if (this.voiceEnabled && step?.voice) {
      const started = Date.now();
      const waitCheck = () => {
        if (this.destroyed || !this.autoPlay) return;
        if ((this.voiceAudio.ended || this.voiceAudio.paused) && Date.now() - started > 1200) advance();
        else this.autoTimer = setTimeout(waitCheck, 400);
      };
      this.autoTimer = setTimeout(waitCheck, 1800);
    } else {
      this.autoTimer = setTimeout(advance, Math.max(1800, len * 95 + 900));
    }
  }

  toggleVoice(): void {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceButton.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`;
    this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
    if (this.voiceEnabled) {
      this.goToRaw(this.position).catch(() => {});
    } else {
      this.voiceAudio.pause();
      this.moanAudio.pause();
      this.currentMoan = '';
    }
  }

  toggleBgm(): void {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmButton.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`;
    this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
    if (this.bgmEnabled) {
      const st = this.computeStateAt(this.position);
      this.applyBgm(st.bgm).catch(() => {});
    } else {
      this.bgmAudio.pause();
      this.currentBgm = '';
    }
  }

  replayVoice(): void {
    const st = this.computeStateAt(this.position);
    if (st.voicePath) this.playVoice(st.voicePath, this.stageToken).catch(() => {});
  }

  async next(): Promise<void> {
    if (this.position < this.steps.length - 1) await this.goToRaw(this.position + 1);
    else if (this.autoPlay) this.toggleAuto(false);
  }

  async previous(): Promise<void> {
    if (this.position > 0) await this.goToRaw(this.position - 1);
  }

  async restart(): Promise<void> {
    await this.goToRaw(0, true);
  }

  fail(err: Error): void {
    if (this.destroyed) return;
    const p = node('p', 'note', err.message || String(err));
    p.setAttribute('role', 'alert');
    this.dialogue.appendChild(p);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stageToken++;
    this.bgToken++;
    this.clearAutoTimer();
    this.events.abort();
    this.controls.destroy();
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    for (const a of [this.voiceAudio, this.moanAudio, this.bgmAudio]) {
      a.pause();
      a.removeAttribute('src');
      a.load();
    }
    for (const r of this.rendered) {
      try { r.holder.destroy({ children: true }); } catch { /* ignore */ }
    }
    this.rendered = [];
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
  }
}
