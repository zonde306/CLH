import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { AUDIO_TRACKS } from '../src/constants.ts';
import { assetUrl, loadSpineAsset, makeMediaResolver, SpineCanvas } from './spine.ts';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

interface StoryFigureState {
  kind: 'skin' | 'cg';
  key: string;
  anim: string;
  loop: boolean;
}

interface StoryLineState {
  id: string;
  step: string;
  type: number;
  speaker: string;
  text: string;
  bg: string | null;
  figure: StoryFigureState | null;
  next: number[];
  voice?: string;
}

export class SakuraStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  asset: (file: string) => string;
  assetRoot: string;

  root: HTMLElement;
  stage: HTMLElement;
  bgImg: HTMLImageElement;
  figureHost: HTMLElement;
  figureCanvas: SpineCanvas | null = null;
  dialogue: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  branchBox: HTMLElement;
  posEl: HTMLElement;
  controls: StoryControls;
  bgmSelect: HTMLSelectElement;
  bgmButton: HTMLButtonElement;
  cleanButton: HTMLButtonElement;
  autoButton: HTMLButtonElement;
  skipButton: HTMLButtonElement;
  logButton: HTMLButtonElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  bgmAudio: HTMLAudioElement;

  data: any = null;
  lines: StoryLineState[] = [];
  position = -1;
  history: number[] = [];
  autoPlay = false;
  autoTimer: ReturnType<typeof setInterval> | null = null;
  skipMode = false;
  cleanMode = false;
  bgmEnabled = true;
  bgmKey = 'bgm_story';
  bgmSrcLoaded = '';
  bgSeq = 0;
  figureSeq = 0;
  currentBg: string | null = null;
  currentFigure = '';
  figureLoadedKey = '';
  destroyed = false;
  autoplayUnlockBound = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    this.root = node('div', 'sa-reader-root');
    this.root.dataset.engine = 'sakuranokoix';
    this.root.dataset.position = '-1';
    this.stage = node('div', 'sa-stage');
    this.stage.tabIndex = 0;

    this.bgImg = node('img', 'sa-bg-img');
    this.bgImg.alt = '剧情背景';
    this.bgImg.hidden = true;
    this.bgImg.addEventListener('error', () => { this.bgImg.hidden = true; }, { signal: this.events.signal });
    this.stage.append(this.bgImg);

    this.figureHost = node('div', 'sa-figure-host');
    this.figureHost.hidden = true;
    this.stage.append(this.figureHost);

    const advance = node('button', 'sa-stage-advance', '▾');
    advance.type = 'button';
    advance.title = '下一句';
    advance.setAttribute('aria-label', '下一句');
    advance.addEventListener('click', event => {
      event.stopPropagation();
      if (this.cleanMode) { this.toggleClean(); return; }
      this.next();
    }, { signal: this.events.signal });
    this.stage.append(advance);

    this.dialogue = node('div', 'sa-dialogue');
    const head = node('div', 'sa-dialogue-head');
    this.speakerEl = node('div', 'sa-speaker', '');
    this.posEl = node('span', 'sa-position', '0 / 0');
    head.append(this.speakerEl, this.posEl);

    this.textEl = node('div', 'sa-text', '…');
    this.branchBox = node('div', 'sa-branches');
    this.branchBox.hidden = true;

    const bar = node('div', 'sa-bar');
    const mkBtn = (cls: string, label: string, fn: () => void) => {
      const button = node('button', `secondary-button ${cls}`, label);
      button.type = 'button';
      button.addEventListener('click', event => { event.stopPropagation(); fn(); });
      bar.append(button);
      return button;
    };
    this.bgmSelect = node('select', 'sa-bgm-select');
    this.bgmSelect.setAttribute('aria-label', '背景音乐');
    for (const [key, track] of Object.entries(AUDIO_TRACKS)) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = track.label;
      this.bgmSelect.append(option);
    }
    this.bgmSelect.value = this.bgmKey;
    this.bgmSelect.addEventListener('change', event => {
      event.stopPropagation();
      this.bgmKey = this.bgmSelect.value;
      this.bgmEnabled = true;
      this.bgmButton.textContent = 'BGM：开';
      this.bgmButton.setAttribute('aria-pressed', 'true');
      this.applyMusic(this.bgmKey, true);
    }, { signal: this.events.signal });
    bar.append(this.bgmSelect);
    this.bgmButton = mkBtn('sa-btn-bgm', 'BGM：开', () => {
      this.bgmEnabled = !this.bgmEnabled;
      this.bgmButton.textContent = this.bgmEnabled ? 'BGM：开' : 'BGM：关';
      this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
      if (this.bgmEnabled) this.applyMusic(this.bgmKey, true);
      else this.bgmAudio.pause();
    });
    this.bgmButton.setAttribute('aria-pressed', 'true');
    this.autoButton = mkBtn('sa-btn-auto', '自动', () => this.toggleAuto());
    this.skipButton = mkBtn('sa-btn-skip', '跳到分歧', () => this.toggleSkip());
    this.cleanButton = mkBtn('sa-btn-clean', '隐藏界面', () => this.toggleClean());
    this.logButton = mkBtn('sa-btn-log', '回顾', () => {
      this.backlogOverlay.hidden = !this.backlogOverlay.hidden;
      if (!this.backlogOverlay.hidden) {
        this.renderBacklog();
        this.backlogList.scrollTop = this.backlogList.scrollHeight;
      }
    });

    this.dialogue.append(head, this.textEl, this.branchBox, bar);
    this.root.append(this.stage, this.dialogue);

    this.backlogOverlay = node('div', 'sa-backlog-overlay');
    this.backlogOverlay.hidden = true;
    const logHead = node('div', 'sa-backlog-head');
    const close = node('button', 'secondary-button', '关闭');
    close.type = 'button';
    close.addEventListener('click', event => { event.stopPropagation(); this.backlogOverlay.hidden = true; }, { signal: this.events.signal });
    logHead.append(node('strong', '', '剧情回顾'), close);
    this.backlogList = node('div', 'sa-backlog-list');
    this.backlogOverlay.append(logHead, this.backlogList);
    this.root.append(this.backlogOverlay);

    this.controls = new StoryControls(this.root, {
      previous: () => this.prev(),
      next: () => this.next(),
      restart: () => { this.stopAuto(); this.skipMode = false; this.history = []; this.goto(0);
      },
    }, { className: 'sa-story-controls', position: this.posEl, onError: (err: unknown) => this.options?.onError?.(err) });
    this.root.append(this.controls.element);
    host.replaceChildren(this.root);

    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';

    this.stage.addEventListener('click', () => {
      if (this.cleanMode) { this.toggleClean(); return; }
      this.next();
    }, { signal: this.events.signal });
    this.dialogue.addEventListener('click', event => {
      const target = event.target as HTMLElement | null;
      if (target && target.closest('button,select')) return;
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
  }

  async load(data: any) {
    if (this.destroyed) return;
    this.data = data;
    this.lines = Array.isArray(data?.lines) ? (data.lines.map((line: any) => ({
      id: String(line.id || ''),
      step: String(line.step || ''),
      type: Number(line.type || 0),
      speaker: String(line.speaker || ''),
      text: String(line.text || ''),
      bg: line.bg ? String(line.bg) : null,
      figure: line.figure && line.figure.key ? {
        kind: line.figure.kind === 'cg' ? 'cg' : 'skin',
        key: String(line.figure.key),
        anim: String(line.figure.anim || ''),
        loop: line.figure.loop !== false,
      } : null,
      next: Array.isArray(line.next) ? line.next.filter((n: unknown) => Number.isInteger(n)) : [],
      voice: line.voice ? String(line.voice) : undefined,
    })) as StoryLineState[]) : [];
    this.root.dataset.storyId = String(this.metadata?.id || data?.id || '');
    if (data?.bgm && Object.prototype.hasOwnProperty.call(AUDIO_TRACKS, data.bgm)) this.bgmKey = String(data.bgm);
    this.bgmSelect.value = this.bgmKey;
    let start = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.positionKey()) || 'null');
      if (saved && Number.isInteger(saved.i) && saved.i >= 0 && saved.i < this.lines.length) {
        start = saved.i;
        this.history = Array.isArray(saved.h) ? saved.h.filter((n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < this.lines.length) : [];
      }
    } catch { /* ignore */ }
    if (this.lines.length) this.goto(start, false);
    else this.textEl.textContent = '（剧本为空）';
  }

  private positionKey(): string {
    return this.options?.positionKey || `sakura-position-${this.metadata?.id || 'default'}`;
  }

  private savePosition() {
    try { localStorage.setItem(this.positionKey(), JSON.stringify({ i: this.position, h: this.history.slice(-200) })); } catch { /* ignore */ }
  }

  goto(index: number, push = true) {
    if (!this.lines.length || this.destroyed) return;
    const clamped = Math.max(0, Math.min(this.lines.length - 1, index));
    if (push && this.position >= 0 && this.position !== clamped) {
      this.history.push(this.position);
      if (this.history.length > 200) this.history.shift();
    }
    this.position = clamped;
    const line = this.lines[clamped];
    this.root.dataset.position = String(clamped);
    this.root.dataset.figure = line.figure?.key || '';
    this.root.dataset.bg = line.bg || '';
    this.posEl.textContent = `${clamped + 1} / ${this.lines.length}`;
    this.savePosition();
    this.applyBackground(line.bg);
    this.applyFigure(line.figure);
    this.applyMusic(this.bgmKey, false);
    this.bgmSelect.value = this.bgmKey;
    this.renderDialogue(line);
    this.renderBranches(line);
    this.renderBacklog();
    if (this.bgmEnabled) this.tryStartBgm();
  }

  private resolveIndex(target: number): number {
    if (!this.lines.length) return 0;
    return Math.max(0, Math.min(this.lines.length - 1, target));
  }

  private currentLine(): StoryLineState | null {
    return this.position >= 0 ? this.lines[this.position] || null : null;
  }

  next() {
    const line = this.currentLine();
    if (!line) return;
    if (line.next.length > 1) return; // wait for branch choice
    if (!line.next.length) {
      this.textEl.dataset.end = '1';
      this.showEndHint();
      return;
    }
    this.goto(this.resolveIndex(line.next[0]));
  }

  prev() {
    if (!this.lines.length) return;
    const previous = this.history.pop();
    if (previous != null) {
      this.goto(previous, false);
      return;
    }
    if (this.position > 0) this.goto(this.position - 1, false);
  }

  private showEndHint() {
    this.branchBox.hidden = false;
    this.branchBox.replaceChildren();
    const title = node('div', 'sa-choice-title', '本篇已播放完毕');
    const restart = node('button', 'sa-choice-btn', '从头重新播放');
    restart.type = 'button';
    restart.addEventListener('click', event => { event.stopPropagation(); this.history = []; this.goto(0, false); });
    this.branchBox.append(title, restart);
  }

  private renderDialogue(line: StoryLineState) {
    this.speakerEl.textContent = line.speaker || '';
    this.speakerEl.hidden = !line.speaker;
    this.textEl.textContent = line.text;
    delete this.textEl.dataset.end;
    this.repositionSpeaker();
  }

  private repositionSpeaker() {
    this.dialogue.classList.toggle('has-speaker', !!this.speakerEl.textContent);
  }

  private renderBranches(line: StoryLineState) {
    if (line.next.length <= 1) {
      this.branchBox.hidden = true;
      this.branchBox.replaceChildren();
      return;
    }
    this.branchBox.hidden = false;
    this.branchBox.replaceChildren();
    this.branchBox.append(node('div', 'sa-choice-title', '请选择接下来的行动'));
    line.next.forEach((target, index) => {
      const nextLine = this.lines[this.resolveIndex(target)];
      const button = node('button', 'sa-choice-btn', nextLine?.text ? `选项 ${index + 1}：${nextLine.text.slice(0, 40)}` : `选项 ${index + 1}`);
      button.type = 'button';
      button.dataset.target = String(target);
      button.addEventListener('click', event => {
        event.stopPropagation();
        this.goto(this.resolveIndex(target));
      });
      this.branchBox.append(button);
    });
  }

  private renderBacklog() {
    if (this.backlogOverlay.hidden) return;
    this.backlogList.replaceChildren();
    for (let i = 0; i <= this.position && i < this.lines.length; i++) {
      const row = node('div', 'sa-backlog-row');
      const speaker = this.lines[i].speaker;
      row.append(node('strong', 'sa-backlog-speaker', speaker || '—'), node('span', 'sa-backlog-text', this.lines[i].text));
      this.backlogList.append(row);
    }
    this.backlogList.scrollTop = this.backlogList.scrollHeight;
  }

  private applyBackground(key: string | null) {
    if (key === this.currentBg) return;
    this.currentBg = key;
    const seq = ++this.bgSeq;
    if (!key) {
      this.bgImg.hidden = true;
      return;
    }
    this.resolveMedia('image', key).then(res => {
      if (this.destroyed || seq !== this.bgSeq) return;
      const file = String(res.file || '');
      if (!file) return;
      this.bgImg.onload = () => { if (seq === this.bgSeq) this.bgImg.hidden = false; };
      this.bgImg.src = assetUrl(this.assetRoot, file);
    }).catch(() => {
      if (seq === this.bgSeq) this.bgImg.hidden = true;
    });
  }

  private applyFigure(figure: StoryFigureState | null) {
    const signature = figure ? `${figure.kind}|${figure.key}|${figure.anim}|${figure.loop ? 1 : 0}` : '';
    if (signature === this.currentFigure) return;
    this.currentFigure = signature;
    const seq = ++this.figureSeq;
    if (!figure) {
      this.figureHost.hidden = true;
      if (this.figureCanvas) this.figureCanvas.clear();
      this.figureLoadedKey = '';
      return;
    }
    this.resolveMedia('model', figure.key).then(async res => {
      if (this.destroyed || seq !== this.figureSeq) return;
      const file = String(res.file || '');
      const atlas = String(res.atlas || '');
      if (!file || !atlas) return;
      const entry = await loadSpineAsset(assetUrl(this.assetRoot, file), assetUrl(this.assetRoot, atlas));
      if (this.destroyed || seq !== this.figureSeq) return;
      if (!this.figureCanvas) {
        this.figureCanvas = new SpineCanvas(this.figureHost);
        this.figureCanvas.setCover(figure.kind === 'cg');
      }
      this.figureHost.hidden = false;
      this.figureCanvas.setCover(figure.kind === 'cg');
      const animation = figure.anim && entry.animations.includes(figure.anim) ? figure.anim : (entry.animations[0] || '');
      this.figureCanvas.setSkeleton(entry, animation, figure.loop, '');
      this.figureLoadedKey = figure.key;
    }).catch(error => {
      if (seq === this.figureSeq) {
        this.figureHost.hidden = true;
        this.options?.onError?.(error);
      }
    });
  }

  private applyMusic(key: string, restart: boolean) {
    const audioKey = key && (AUDIO_TRACKS as Record<string, unknown>)[key] ? key : 'bgm_story';
    this.bgmKey = audioKey;
    if (this.bgmSrcLoaded !== audioKey) {
      this.resolveMedia('audio', audioKey).then(res => {
        if (this.destroyed) return;
        const file = String(res.file || '');
        if (!file) return;
        this.bgmSrcLoaded = audioKey;
        this.bgmAudio.src = assetUrl(this.assetRoot, file);
        this.bgmAudio.loop = true;
        if (this.bgmEnabled) this.tryStartBgm();
      }).catch(() => { /* audio is optional */ });
    } else if ((restart || this.bgmAudio.paused) && this.bgmEnabled) {
      this.tryStartBgm();
    }
  }

  private tryStartBgm() {
    if (!this.bgmEnabled || this.destroyed || !this.bgmAudio.src) return;
    const p = this.bgmAudio.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        // Autoplay blocked: start after the first user interaction inside the reader.
        if (this.autoplayUnlockBound) return;
        this.autoplayUnlockBound = true;
        const unlock = () => {
          this.autoplayUnlockBound = false;
          if (this.bgmEnabled && this.bgmAudio.paused) this.bgmAudio.play().catch(() => {});
        };
        this.root.addEventListener('pointerdown', unlock, { once: true, signal: this.events.signal });
        this.root.addEventListener('keydown', unlock, { once: true, signal: this.events.signal });
      });
    }
  }

  private toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoButton.textContent = this.autoPlay ? '自动：开' : '自动';
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    if (this.autoTimer) { clearInterval(this.autoTimer); this.autoTimer = null; }
    if (this.autoPlay) {
      this.autoTimer = setInterval(() => {
        if (this.destroyed || !this.root.isConnected) { this.stopAuto(); return; }
        const line = this.currentLine();
        if (!line || line.next.length !== 1) { this.stopAuto(); return; }
        this.next();
      }, 3200);
    }
  }

  private stopAuto() {
    this.autoPlay = false;
    if (this.autoTimer) { clearInterval(this.autoTimer); this.autoTimer = null; }
    if (this.autoButton) {
      this.autoButton.textContent = '自动';
      this.autoButton.setAttribute('aria-pressed', 'false');
    }
  }

  private toggleSkip() {
    this.skipMode = !this.skipMode;
    this.skipButton.textContent = this.skipMode ? '停止跳转' : '跳到分歧';
    if (!this.skipMode) return;
    let guard = 0;
    while (!this.destroyed && guard++ < 1000) {
      const line = this.currentLine();
      if (!line || line.next.length !== 1) break;
      this.goto(this.resolveIndex(line.next[0]));
    }
    this.skipMode = false;
    this.skipButton.textContent = '跳到分歧';
  }

  private toggleClean() {
    this.cleanMode = !this.cleanMode;
    this.root.classList.toggle('sa-clean', this.cleanMode);
    this.cleanButton.textContent = this.cleanMode ? '显示界面' : '隐藏界面';
  }

  fail(error: unknown) {
    if (this.destroyed) return;
    this.root.dataset.failed = '1';
    this.branchBox.hidden = false;
    this.branchBox.replaceChildren();
    const message = node('div', 'sa-choice-title', `剧情播放失败：${error instanceof Error ? error.message : String(error)}`);
    message.setAttribute('role', 'alert');
    this.branchBox.append(message);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopAuto();
    this.events.abort();
    try { this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    try { this.figureCanvas?.destroy(); } catch { /* ignore */ }
    this.figureCanvas = null;
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.host.replaceChildren();
  }
}
