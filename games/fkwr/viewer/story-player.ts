import { StoryControls } from '../../../app/viewer/story-controls.ts';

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
  figure: string;
  sound: string;
  transition: boolean;
}

const nonEmpty = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export class FkwrStoryPlayer {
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
  transitionEl: HTMLElement;
  dialogue: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  posEl: HTMLElement;
  replaySoundBtn: HTMLButtonElement;
  autoButton: HTMLButtonElement;
  skipButton: HTMLButtonElement;
  soundButton: HTMLButtonElement;
  cleanButton: HTMLButtonElement;
  logButton: HTMLButtonElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;

  bgmAudio: HTMLAudioElement;
  resizeObs: ResizeObserver | null = null;

  data: any = null;
  lines: StoryLine[] = [];
  position = -1;
  autoPlay = false;
  skipMode = false;
  soundEnabled = true;
  cleanMode = false;
  currentBg = '';
  currentFigure = '';
  currentSound = '';
  soundSeq = 0;
  bgSeq = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  transitionTimer: ReturnType<typeof setTimeout> | null = null;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => file);
    this.assetRoot = options.assetRoot || 'library/';

    this.root = node('div', 'fkw-reader-root');
    this.root.dataset.engine = 'fkwr';
    this.root.dataset.position = '-1';
    (this.root as HTMLElement & { __fkwStory?: FkwrStoryPlayer }).__fkwStory = this;

    this.stage = node('div', 'fkw-stage');
    this.stage.tabIndex = 0;
    this.bgImg = node('img', 'fkw-bg-img');
    this.bgImg.alt = '剧情背景';
    this.bgImg.hidden = true;
    this.figureImg = node('img', 'fkw-figure-img');
    this.figureImg.alt = '立绘';
    this.figureImg.hidden = true;
    this.transitionEl = node('div', 'fkw-transition');
    this.stage.append(this.bgImg, this.figureImg, this.transitionEl);

    const clickHint = node('button', 'fkw-stage-advance', '▾');
    clickHint.type = 'button';
    clickHint.title = '下一句';
    clickHint.setAttribute('aria-label', '下一句');
    this.stage.append(clickHint);

    this.dialogue = node('div', 'fkw-dialogue');
    const head = node('div', 'fkw-dialogue-head');
    this.speakerEl = node('div', 'fkw-speaker', '');
    this.replaySoundBtn = node('button', 'fkw-sound-replay', '🔊 重播音轨');
    this.replaySoundBtn.type = 'button';
    this.replaySoundBtn.hidden = true;
    this.replaySoundBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (this.currentSound) this.playSound(this.currentSound, true);
    });
    this.posEl = node('span', 'fkw-position', '0 / 0');
    head.append(this.speakerEl, this.replaySoundBtn, this.posEl);

    this.textEl = node('div', 'fkw-text', '…');
    const bar = node('div', 'fkw-bar');
    const makeButton = (cls: string, label: string, action: () => void) => {
      const button = node('button', `secondary-button ${cls}`, label);
      button.type = 'button';
      button.addEventListener('click', event => { event.stopPropagation(); action(); });
      bar.append(button);
      return button;
    };
    this.autoButton = makeButton('fkw-btn-auto', '自动', () => this.toggleAuto());
    this.skipButton = makeButton('fkw-btn-skip', '快进', () => this.toggleSkip());
    this.soundButton = makeButton('fkw-btn-sound', '音轨：开', () => {
      this.soundEnabled = !this.soundEnabled;
      this.soundButton.textContent = this.soundEnabled ? '音轨：开' : '音轨：关';
      this.soundButton.setAttribute('aria-pressed', String(this.soundEnabled));
      if (this.soundEnabled) this.playSound(this.currentSound, true);
      else this.bgmAudio.pause();
    });
    this.soundButton.setAttribute('aria-pressed', 'true');
    this.cleanButton = makeButton('fkw-btn-clean', '隐藏界面', () => this.toggleClean());
    this.logButton = makeButton('fkw-btn-log', '回顾', () => { this.backlogOverlay.hidden = !this.backlogOverlay.hidden; });
    this.dialogue.append(head, this.textEl, bar);
    this.root.append(this.stage, this.dialogue);

    this.backlogOverlay = node('div', 'fkw-backlog-overlay');
    this.backlogOverlay.hidden = true;
    const logHead = node('div', 'fkw-backlog-head');
    logHead.append(node('strong', '', '剧情回顾'), (() => {
      const close = node('button', 'secondary-button', '关闭');
      close.type = 'button';
      close.addEventListener('click', event => { event.stopPropagation(); this.backlogOverlay.hidden = true; });
      return close;
    })());
    this.backlogList = node('div', 'fkw-backlog-list');
    this.backlogOverlay.append(logHead, this.backlogList);
    this.root.append(this.backlogOverlay);

    this.controls = new StoryControls(this.root, {
      previous: () => this.prev(),
      next: () => this.next(),
      restart: () => { this.skipMode = false; this.autoPlay = false; this.syncAutoButtons(); this.goto(0); },
    }, { className: 'fkw-story-controls', onError: error => this.options?.onError?.(error) });
    this.root.append(this.controls.element);
    host.replaceChildren(this.root);

    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.volume = 0.6;

    this.stage.addEventListener('click', event => {
      if (this.cleanMode) { this.toggleClean(); return; }
      const target = event.target as HTMLElement | null;
      if (target?.closest('video,audio,button')) return;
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

    this.resizeObs = new ResizeObserver(() => { /* layout is CSS driven; observer keeps stage measurements fresh */ });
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
      figure: nonEmpty(line.figure),
      sound: nonEmpty(line.sound),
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
    return this.options?.positionKey || `fkwr-pos-${this.metadata?.id || 'default'}`;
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
    this.playLineSound(line.sound);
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
    const url = this.asset(bg);
    const probe = new Image();
    probe.onload = () => {
      if (this.destroyed || seq !== this.bgSeq) return;
      this.bgImg.src = url;
      this.bgImg.hidden = false;
      this.bgImg.dataset.loadedBg = bg;
    };
    probe.onerror = () => {
      if (this.destroyed || seq !== this.bgSeq) return;
      this.bgImg.hidden = true;
    };
    probe.src = url;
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
    this.figureImg.src = this.asset(figure);
    this.figureImg.hidden = false;
  }

  private playLineSound(sound: string): void {
    if (!sound) return;
    if (sound === this.currentSound && !this.bgmAudio.paused) return;
    this.currentSound = sound;
    this.root.dataset.sound = sound;
    this.playSound(sound, false);
  }

  private playSound(sound: string, force: boolean): void {
    const seq = ++this.soundSeq;
    if (!sound) { this.bgmAudio.pause(); return; }
    if (!this.soundEnabled && !force) return;
    const url = this.asset(sound);
    if (this.bgmAudio.src !== url) this.bgmAudio.src = url;
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.6;
    this.bgmAudio.currentTime = 0;
    this.bgmAudio.play().catch(() => { /* autoplay may need a gesture */ });
    void seq;
  }

  private renderDialogue(line: StoryLine | undefined): void {
    if (!line) return;
    const speaker = line.speaker;
    const text = line.text || line.textZh;
    this.speakerEl.textContent = speaker;
    this.speakerEl.hidden = !speaker;
    this.textEl.textContent = text || '（场景演出）';
    this.replaySoundBtn.hidden = !this.currentSound;
  }

  private renderBacklog(): void {
    this.backlogList.replaceChildren();
    const end = Math.max(0, this.position);
    const start = Math.max(0, end - 120);
    for (let i = start; i <= end && i < this.lines.length; i++) {
      const line = this.lines[i];
      const row = node('div', `fkw-backlog-row${i === end ? ' current' : ''}`);
      if (line.speaker) row.append(node('span', 'fkw-backlog-speaker', line.speaker));
      row.append(node('span', 'fkw-backlog-text', line.text || '（场景演出）'));
      if (line.sound) {
        const replay = node('button', 'fkw-backlog-sound', '▶');
        replay.type = 'button';
        replay.title = '播放此句音轨';
        replay.addEventListener('click', event => {
          event.stopPropagation();
          this.playSound(line.sound, true);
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
    this.root.classList.toggle('fkw-clean', this.cleanMode);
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
    try { this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); this.bgmAudio.load(); } catch { /* ignore */ }
    try { this.controls.destroy(); } catch { /* ignore */ }
    if ((this.root as HTMLElement & { __fkwStory?: unknown }).__fkwStory === this) {
      delete (this.root as HTMLElement & { __fkwStory?: unknown }).__fkwStory;
    }
    this.root.remove();
  }
}

export default FkwrStoryPlayer;
