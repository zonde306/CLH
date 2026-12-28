import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { L2DInstance, coreUrlForAssetRoot } from './live2d.ts';
import { assetUrl } from './player.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface StoryLine {
  order: number;
  speaker: string;
  speakerZh: string;
  text: string;
  textZh: string;
  bg: string;
  bgm: string;
  figure: string;
  head: string;
  live2d: string;
  motion: { name: string; ani: number; playOnce: boolean } | null;
  voice: string;
  voiceLoop: boolean;
  transition: boolean;
}

const nonEmpty = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export class SenmetsuStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  asset: (file: string) => string;
  assetRoot: string;

  root: HTMLElement;
  stage: HTMLElement;
  bgImg: HTMLImageElement;
  figureImg: HTMLImageElement;
  l2dLayer: HTMLElement;
  transitionEl: HTMLElement;
  dialogue: HTMLElement;
  dlgHead: HTMLElement;
  headImg: HTMLImageElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  posEl: HTMLElement;
  replayVoiceBtn: HTMLButtonElement;
  autoButton: HTMLButtonElement;
  skipButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  langButton: HTMLButtonElement;
  cleanButton: HTMLButtonElement;
  logButton: HTMLButtonElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  app: PIXI.Application | null = null;
  stageRoot: PIXI.Container | null = null;
  l2d: L2DInstance | null = null;
  l2dModel = '';
  l2dSeq = 0;
  resizeObs: ResizeObserver | null = null;

  data: any = null;
  lines: StoryLine[] = [];
  position = -1;
  autoPlay = false;
  skipMode = false;
  voiceEnabled = true;
  bgmEnabled = true;
  lang: 'ja' | 'zh' = 'ja';
  cleanMode = false;
  currentBg = '';
  currentFigure = '';
  currentHead = '';
  currentBgm = '';
  currentVoiceClip = '';
  voiceSeq = 0;
  bgSeq = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  transitionTimer: ReturnType<typeof setTimeout> | null = null;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || 'library/';

    this.root = node('div', 'sen-reader-root');
    this.root.dataset.engine = 'senmetsu-kikor';
    this.root.dataset.position = '-1';

    this.stage = node('div', 'sen-stage');
    this.stage.tabIndex = 0;
    this.bgImg = node('img', 'sen-bg-img');
    this.bgImg.alt = '剧情背景';
    this.bgImg.hidden = true;
    this.figureImg = node('img', 'sen-figure-img');
    this.figureImg.alt = '立绘';
    this.figureImg.hidden = true;
    this.l2dLayer = node('div', 'sen-l2d-layer');
    this.transitionEl = node('div', 'sen-transition');
    this.stage.append(this.bgImg, this.figureImg, this.l2dLayer, this.transitionEl);

    const clickHint = node('button', 'sen-stage-advance', '▾');
    clickHint.type = 'button';
    clickHint.title = '下一句';
    clickHint.setAttribute('aria-label', '下一句');
    this.stage.append(clickHint);

    this.dialogue = node('div', 'sen-dialogue');
    this.dlgHead = node('div', 'sen-dialogue-head');
    this.headImg = node('img', 'sen-head-img');
    this.headImg.alt = '角色头像';
    this.headImg.hidden = true;
    this.speakerEl = node('div', 'sen-speaker', '');
    this.replayVoiceBtn = node('button', 'sen-voice-replay', '🔊 重播语音');
    this.replayVoiceBtn.type = 'button';
    this.replayVoiceBtn.hidden = true;
    this.replayVoiceBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (this.currentVoiceClip) this.playVoice(this.currentVoiceClip, true, this.lines[this.position]?.voiceLoop || false);
    });
    this.posEl = node('span', 'sen-position', '0 / 0');
    this.dlgHead.append(this.headImg, this.speakerEl, this.replayVoiceBtn, this.posEl);

    this.textEl = node('div', 'sen-text', '…');
    const bar = node('div', 'sen-bar');
    const makeButton = (cls: string, label: string, action: () => void) => {
      const button = node('button', `secondary-button ${cls}`, label);
      button.type = 'button';
      button.addEventListener('click', event => { event.stopPropagation(); action(); });
      bar.append(button);
      return button;
    };
    this.autoButton = makeButton('sen-btn-auto', '自动', () => this.toggleAuto());
    this.skipButton = makeButton('sen-btn-skip', '快进', () => this.toggleSkip());
    this.voiceButton = makeButton('sen-btn-voice', '语音：开', () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.voiceButton.textContent = this.voiceEnabled ? '语音：开' : '语音：关';
      this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
      if (this.voiceEnabled) {
        if (this.currentVoiceClip) this.playVoice(this.currentVoiceClip, true, this.lines[this.position]?.voiceLoop || false);
      } else {
        this.voiceSeq++;
        this.voiceAudio.pause();
      }
    });
    this.voiceButton.setAttribute('aria-pressed', 'true');
    this.bgmButton = makeButton('sen-btn-bgm', 'BGM：开', () => {
      this.bgmEnabled = !this.bgmEnabled;
      this.bgmButton.textContent = this.bgmEnabled ? 'BGM：开' : 'BGM：关';
      this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
      if (this.bgmEnabled) this.applyMusic(this.currentBgm, true);
      else this.bgmAudio.pause();
    });
    this.bgmButton.setAttribute('aria-pressed', 'true');
    this.langButton = makeButton('sen-btn-lang', '语言：日', () => {
      this.lang = this.lang === 'ja' ? 'zh' : 'ja';
      this.langButton.textContent = this.lang === 'ja' ? '语言：日' : '语言：中';
      this.renderDialogue(this.lines[this.position]);
    });
    this.cleanButton = makeButton('sen-btn-clean', '隐藏界面', () => this.toggleClean());
    this.logButton = makeButton('sen-btn-log', '回顾', () => { this.backlogOverlay.hidden = !this.backlogOverlay.hidden; });
    this.dialogue.append(this.dlgHead, this.textEl, bar);
    this.root.append(this.stage, this.dialogue);

    this.backlogOverlay = node('div', 'sen-backlog-overlay');
    this.backlogOverlay.hidden = true;
    const logHead = node('div', 'sen-backlog-head');
    logHead.append(node('strong', '', '剧情回顾'), (() => {
      const close = node('button', 'secondary-button', '关闭');
      close.type = 'button';
      close.addEventListener('click', event => { event.stopPropagation(); this.backlogOverlay.hidden = true; });
      return close;
    })());
    this.backlogList = node('div', 'sen-backlog-list');
    this.backlogOverlay.append(logHead, this.backlogList);
    this.root.append(this.backlogOverlay);

    this.controls = new StoryControls(this.root, {
      previous: () => this.prev(),
      next: () => this.next(),
      restart: () => { this.skipMode = false; this.autoPlay = false; this.syncAutoButtons(); this.goto(0); },
    }, { className: 'sen-story-controls', onError: error => this.options?.onError?.(error) });
    this.root.append(this.controls.element);
    host.replaceChildren(this.root);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';

    this.stage.addEventListener('click', event => {
      if (this.cleanMode) { this.toggleClean(); return; }
      const target = event.target as HTMLElement | null;
      if (target?.closest('video,button')) return;
      this.next();
    }, { signal: this.events.signal });
    clickHint.addEventListener('click', event => { event.stopPropagation(); this.next(); }, { signal: this.events.signal });
    this.dialogue.addEventListener('click', event => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button')) return;
      if (!this.backlogOverlay.hidden) return;
      this.next();
    }, { signal: this.events.signal });

    document.addEventListener('keydown', event => {
      if (this.destroyed || !this.host.isConnected) return;
      const dialog = this.host.closest('dialog');
      if (dialog && !dialog.open) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
      if (event.key === 'ArrowRight' || event.key === 'Enter' || (event.key === ' ' && target?.tagName !== 'BUTTON')) {
        event.preventDefault();
        this.next();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        this.prev();
      } else if (event.key === 'Escape' && this.cleanMode) {
        event.preventDefault();
        this.toggleClean();
      }
    }, { signal: this.events.signal });

    this.resizeObs = new ResizeObserver(() => this.resizeStage());
    this.resizeObs.observe(this.stage);
  }

  async load(data: any): Promise<void> {
    if (this.destroyed) return;
    this.data = data;
    this.lines = Array.isArray(data?.lines) ? data.lines.map((line: any) => ({
      order: Number(line.order) || 0,
      speaker: nonEmpty(line.speaker),
      speakerZh: nonEmpty(line.speakerZh),
      text: nonEmpty(line.text),
      textZh: nonEmpty(line.textZh),
      bg: nonEmpty(line.bg),
      bgm: nonEmpty(line.bgm),
      figure: nonEmpty(line.figure),
      head: nonEmpty(line.head),
      live2d: nonEmpty(line.live2d),
      motion: line.motion && typeof line.motion === 'object' ? line.motion : null,
      voice: nonEmpty(line.voice),
      voiceLoop: Boolean(line.voiceLoop),
      transition: Boolean(line.transition),
    })) : [];
    this.root.dataset.storyId = String(this.metadata?.id || data?.id || '');
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;
    if (!this.lines.length) {
      this.textEl.textContent = '（剧本为空）';
      return;
    }
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(this.positionKey()) || '0');
      if (Number.isInteger(saved) && saved >= 0 && saved < this.lines.length) start = saved;
    } catch { /* ignore */ }
    this.goto(start);
  }

  private positionKey(): string {
    return this.options?.positionKey || `senmetsu-kikor-pos-${this.metadata?.id || 'default'}`;
  }

  goto(index: number): void {
    if (!this.lines.length || this.destroyed) return;
    const clamped = Math.max(0, Math.min(this.lines.length - 1, index));
    this.position = clamped;
    const line = this.lines[clamped];
    this.root.dataset.position = String(clamped);
    this.root.dataset.order = String(line.order ?? '');
    this.posEl.textContent = `${clamped + 1} / ${this.lines.length}`;
    try { localStorage.setItem(this.positionKey(), String(clamped)); } catch { /* ignore */ }

    this.applyBackground(line.bg);
    this.applyFigure(line.figure);
    this.applyHead(line.head);
    this.applyMusic(line.bgm, false);
    this.applyLive2d(line.live2d, line.motion);
    this.playLineVoice(line);
    this.renderDialogue(line);
    this.renderBacklog();
    if (line.transition) this.flashTransition();
    this.scheduleAuto();
  }

  next(): void {
    if (this.destroyed || !this.lines.length) return;
    if (this.position < this.lines.length - 1) this.goto(this.position + 1);
    else {
      this.autoPlay = false;
      this.skipMode = false;
      this.syncAutoButtons();
    }
  }

  prev(): void {
    if (this.destroyed || this.position <= 0) return;
    this.goto(this.position - 1);
  }

  private flashTransition(): void {
    if (this.transitionTimer) clearTimeout(this.transitionTimer);
    this.transitionEl.style.transition = 'none';
    this.transitionEl.style.opacity = '0.95';
    // Force style flush so the fade-out always runs.
    void this.transitionEl.offsetWidth;
    this.transitionEl.style.transition = 'opacity 0.55s ease';
    this.transitionEl.style.opacity = '0';
    this.transitionTimer = setTimeout(() => {
      this.transitionEl.style.opacity = '0';
      this.transitionTimer = null;
    }, 600);
  }

  private applyBackground(bg: string): void {
    if (bg === this.currentBg) return;
    this.currentBg = bg;
    const seq = ++this.bgSeq;
    this.root.dataset.bg = bg || '';
    if (!bg) {
      this.bgImg.hidden = true;
      this.bgImg.removeAttribute('src');
      return;
    }
    const base = `media/ui1/movie/bg/${bg}`;
    const candidates = [`${base}_R.jpg`, `${base}.jpg`];
    const load = (attempt: number) => {
      if (this.destroyed || seq !== this.bgSeq || attempt >= candidates.length) return;
      const url = assetUrl(this.assetRoot, candidates[attempt]);
      const probe = new Image();
      probe.onload = () => {
        if (this.destroyed || seq !== this.bgSeq) return;
        this.bgImg.src = url;
        this.bgImg.hidden = false;
        this.bgImg.dataset.loadedBg = bg;
      };
      probe.onerror = () => load(attempt + 1);
      probe.src = url;
    };
    load(0);
  }

  private applyFigure(figure: string): void {
    if (figure === this.currentFigure) return;
    this.currentFigure = figure;
    this.root.dataset.figure = figure || '';
    if (!figure) {
      this.figureImg.hidden = true;
      this.figureImg.removeAttribute('src');
      return;
    }
    this.figureImg.src = assetUrl(this.assetRoot, `media/a_icon/b_icon_wj_b/${figure}.png`);
    this.figureImg.hidden = !!this.l2dModel;
  }

  private applyHead(head: string): void {
    if (head === this.currentHead) return;
    this.currentHead = head;
    this.root.dataset.head = head || '';
    if (!head) {
      this.headImg.hidden = true;
      this.headImg.removeAttribute('src');
      return;
    }
    this.headImg.src = assetUrl(this.assetRoot, `media/a_icon/b_icon_wj/${head}.png`);
    this.headImg.hidden = false;
  }

  private applyMusic(bgm: string, force: boolean): void {
    if (!bgm) return;
    if (!force && bgm === this.currentBgm && !this.bgmAudio.paused) return;
    this.currentBgm = bgm;
    this.root.dataset.bgm = bgm;
    if (!this.bgmEnabled) return;
    const url = assetUrl(this.assetRoot, `media/ui1/movie/bgm/${bgm}.mp3`);
    if (this.bgmAudio.src !== url) this.bgmAudio.src = url;
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.42;
    this.bgmAudio.play().catch(() => { /* autoplay may need a gesture */ });
  }

  private ensureStageApp(): void {
    if (this.app) return;
    const width = Math.max(320, this.stage.clientWidth || 960);
    const height = Math.max(180, this.stage.clientHeight || 540);
    this.app = new PIXI.Application({
      width,
      height,
      backgroundAlpha: 0,
      antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      preserveDrawingBuffer: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'sen-l2d-canvas';
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.l2dLayer.append(view);
    this.stageRoot = new PIXI.Container();
    this.app.stage.addChild(this.stageRoot);
  }

  private resizeStage(): void {
    if (!this.app) return;
    const width = this.stage.clientWidth;
    const height = this.stage.clientHeight;
    if (width < 2 || height < 2) return;
    if (this.app.renderer.width !== Math.round(width) || this.app.renderer.height !== Math.round(height)) {
      this.app.renderer.resize(Math.round(width), Math.round(height));
    }
    this.fitL2d();
  }

  private fitL2d(): void {
    if (!this.app || !this.l2d?.display) return;
    const width = this.stage.clientWidth || this.app.renderer.width;
    const height = this.stage.clientHeight || this.app.renderer.height;
    if (width < 2 || height < 2) return;
    const display = this.l2d.display;
    try {
      display.position.set(0, 0);
      display.scale.set(1, 1);
      const bounds = display.getLocalBounds();
      const bw = Math.max(1, bounds.width);
      const bh = Math.max(1, bounds.height);
      const scale = Math.min(width / bw, height / bh) * 0.99;
      display.scale.set(scale, scale);
      const cx = bounds.x + bw / 2;
      const cy = bounds.y + bh / 2;
      display.position.set(width / 2 - cx * scale, height / 2 - cy * scale);
    } catch { /* ignore */ }
  }

  private disposeL2d(): void {
    if (this.l2d) {
      try { this.l2d.destroy(); } catch { /* ignore */ }
      this.l2d = null;
    }
    if (this.stageRoot) {
      try { this.stageRoot.removeChildren(); } catch { /* ignore */ }
    }
    this.l2dLayer.classList.remove('visible');
  }

  private applyLive2d(modelName: string, motion: StoryLine['motion']): void {
    if (!modelName) {
      if (this.l2dModel) {
        this.l2dModel = '';
        this.l2dSeq++;
        this.disposeL2d();
        this.root.dataset.live2d = '';
        this.figureImg.hidden = !this.currentFigure;
      }
      return;
    }
    this.figureImg.hidden = true;
    if (this.l2dModel !== modelName) {
      this.l2dModel = modelName;
      const seq = ++this.l2dSeq;
      this.disposeL2d();
      this.ensureStageApp();
      this.root.dataset.live2d = modelName;
      const modelFile = `media/ui1/movie/live2d/${modelName}_R/${modelName}_R.model3.json`;
      const l2d = new L2DInstance(this.stageRoot!);
      this.l2d = l2d;
      this.l2dLayer.classList.add('visible');
      l2d.init({ model3Url: assetUrl(this.assetRoot, modelFile), coreUrl: coreUrlForAssetRoot(this.assetRoot) })
        .then(async () => {
          if (this.destroyed || seq !== this.l2dSeq || this.l2d !== l2d) return;
          this.fitL2d();
          const ani = motion?.ani || 1;
          await l2d.playMotion(String(ani), true, 3).catch(() => {});
          if (this.destroyed || seq !== this.l2dSeq) return;
          this.fitL2d();
          window.setTimeout(() => { if (!this.destroyed && seq === this.l2dSeq) this.fitL2d(); }, 400);
        })
        .catch(() => { /* keep text/background */ });
      return;
    }
    if (motion && this.l2d) {
      const seq = this.l2dSeq;
      const ani = motion.ani || 1;
      this.l2d.playMotion(String(ani), true, 3).then(() => {
        if (!this.destroyed && seq === this.l2dSeq) this.fitL2d();
      }).catch(() => {});
    }
  }

  private playLineVoice(line: StoryLine): void {
    const code = line.voice;
    if (!code) {
      this.voiceSeq++;
      this.currentVoiceClip = '';
      this.voiceAudio.pause();
      this.voiceAudio.removeAttribute('src');
      return;
    }
    if (code === 'same') {
      if (this.voiceEnabled && this.currentVoiceClip && this.voiceAudio.paused && this.voiceAudio.ended) {
        this.playVoice(this.currentVoiceClip, false, line.voiceLoop);
      }
      return;
    }
    this.currentVoiceClip = code;
    this.playVoice(code, false, line.voiceLoop);
  }

  private playVoice(clip: string, force: boolean, loop: boolean): void {
    const seq = ++this.voiceSeq;
    this.voiceAudio.pause();
    if (!clip || (!this.voiceEnabled && !force)) return;
    const url = assetUrl(this.assetRoot, `media/ui1/movie/voice/${clip}.mp3`);
    if (this.voiceAudio.src !== url) this.voiceAudio.src = url;
    this.voiceAudio.loop = loop;
    this.voiceAudio.volume = 1;
    this.voiceAudio.play().catch(() => { /* autoplay may need a gesture */ });
    void seq;
  }

  private renderDialogue(line: StoryLine | undefined): void {
    if (!line) return;
    const speaker = this.lang === 'zh' ? (line.speakerZh || line.speaker) : line.speaker;
    const text = this.lang === 'zh' ? (line.textZh || line.text) : (line.text || line.textZh);
    this.speakerEl.textContent = speaker;
    this.speakerEl.hidden = !speaker;
    this.textEl.textContent = text || '（场景演出）';
    this.replayVoiceBtn.hidden = !this.currentVoiceClip;
  }

  private renderBacklog(): void {
    this.backlogList.replaceChildren();
    const end = Math.max(0, this.position);
    const start = Math.max(0, end - 120);
    for (let i = start; i <= end && i < this.lines.length; i++) {
      const line = this.lines[i];
      const row = node('div', `sen-backlog-row${i === end ? ' current' : ''}`);
      const speaker = this.lang === 'zh' ? (line.speakerZh || line.speaker) : line.speaker;
      const text = this.lang === 'zh' ? (line.textZh || line.text) : (line.text || line.textZh);
      if (speaker) row.append(node('span', 'sen-backlog-speaker', speaker));
      row.append(node('span', 'sen-backlog-text', text || '（场景演出）'));
      if (line.voice && line.voice !== 'same') {
        const replay = node('button', 'sen-backlog-voice', '▶');
        replay.type = 'button';
        replay.title = '播放此句语音';
        replay.addEventListener('click', event => {
          event.stopPropagation();
          this.playVoice(line.voice, true, line.voiceLoop);
        });
        row.append(replay);
      }
      this.backlogList.append(row);
    }
    this.backlogList.scrollTop = this.backlogList.scrollHeight;
  }

  private toggleAuto(): void {
    this.autoPlay = !this.autoPlay;
    if (this.autoPlay) this.skipMode = false;
    this.syncAutoButtons();
    this.scheduleAuto();
  }

  private toggleSkip(): void {
    this.skipMode = !this.skipMode;
    if (this.skipMode) this.autoPlay = false;
    this.syncAutoButtons();
    this.scheduleAuto();
  }

  private syncAutoButtons(): void {
    this.autoButton.classList.toggle('active', this.autoPlay);
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.skipButton.classList.toggle('active', this.skipMode);
    this.skipButton.setAttribute('aria-pressed', String(this.skipMode));
  }

  private toggleClean(): void {
    this.cleanMode = !this.cleanMode;
    this.root.classList.toggle('sen-clean', this.cleanMode);
    this.cleanButton.textContent = this.cleanMode ? '显示界面' : '隐藏界面';
  }

  private scheduleAuto(): void {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if ((!this.autoPlay && !this.skipMode) || this.destroyed) return;
    const line = this.lines[this.position];
    if (!line || this.position >= this.lines.length - 1) return;
    const length = (line.text || line.textZh).length;
    const delay = this.skipMode ? 60 : Math.max(1500, Math.min(8000, 1200 + length * 85));
    const expected = this.position;
    this.autoTimer = setTimeout(() => {
      if (this.destroyed || this.position !== expected) return;
      if (!this.skipMode && this.voiceEnabled && !this.voiceAudio.paused && !this.voiceAudio.ended && line.voice) {
        this.voiceAudio.addEventListener('ended', () => {
          if (!this.destroyed && this.position === expected && this.autoPlay) this.next();
        }, { once: true });
        return;
      }
      this.next();
    }, delay);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.events.abort(); } catch { /* ignore */ }
    if (this.autoTimer) clearTimeout(this.autoTimer);
    if (this.transitionTimer) clearTimeout(this.transitionTimer);
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.l2dSeq++;
    this.disposeL2d();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.stageRoot = null;
    for (const audio of [this.voiceAudio, this.bgmAudio]) {
      try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
    }
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.root.remove();
  }
}

export default SenmetsuStoryPlayer;
