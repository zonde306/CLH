import { StoryControls } from '../../../app/viewer/story-controls.ts';
import {
  ALIGN_X, BG_HEIGHT, CHARA_BLINK_SEQ, FPS, STAGE_HEIGHT, STAGE_WIDTH,
  actionEntry, bgmSub, charaSub, clothesSub, itemSub, movieBase, movieSub, seSub, voiceSub
} from '../src/script-utils.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const COLORS = ['#3c3c3c', '#0076ef', '#ef33b9', '#10ab24', '#b714b7', '#d7c710', '#f27d00', '#8a442c', '#827d75', '#0000c3', '#e70c0c'];
const NO_PAUSE_BG = new Set(['bgb.jpg', 'wh.jpg', 'plo0.jpg']);

interface CharaView {
  key: string;
  x: number;
  root: HTMLElement;
  body: HTMLElement;
  fashion: HTMLElement;
  eye: HTMLElement;
  lip: HTMLElement;
  overface: HTMLElement;
  blinkTimer: ReturnType<typeof setInterval> | null;
}

export class JyogakuenStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  destroyed = false;
  token = 0;

  frame: HTMLElement;
  stage: HTMLElement;
  bgBox: HTMLElement;
  bgImg: HTMLImageElement;
  movieCanvas: HTMLCanvasElement;
  movieImg: HTMLImageElement | null = null;
  movieTimer: ReturnType<typeof setInterval> | null = null;
  moviePlaying = false;
  movieSrc = '';
  movieCache = new Map<string, HTMLImageElement>();
  itemImg: HTMLImageElement;
  charaBox: HTMLElement;
  missingBadge: HTMLElement;
  bgmBadge: HTMLElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  voiceBtn: HTMLButtonElement;
  nvlBox: HTMLElement;
  choiceBox: HTMLElement;
  endBox: HTMLElement;

  positionEl: HTMLElement;
  toolbar: StoryControls;
  autoBtn: HTMLButtonElement;
  skipBtn: HTMLButtonElement;
  logBtn: HTMLButtonElement;
  hideBtn: HTMLButtonElement;
  backdropLog: HTMLElement;
  logList: HTMLElement;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  seAudio: HTMLAudioElement;
  bgmKey = '';
  voicePlaying = false;
  voiceEnded = false;

  script: any[] = [];
  scriptKind: 'main' | 'select' | 'branch' = 'main';
  pc = 0;
  mainData: any[] = [];
  selectData: any[] | null = null;
  branchData: any[] | null = null;
  selectShown = false;
  choiceHistory: number[] = [];
  choiceCursor = 0;
  selectResolve: (() => void) | null = null;

  textBuf = '';
  nvlBuf = '';
  speakerName = '';
  currentColor = COLORS[0];
  history: { name: string; text: string }[] = [];
  pageMarks: { kind: string; pc: number; page: number }[] = [];
  pageCounter = 0;
  fastForwardTarget = -1;
  fastForwarding = false;
  autoPlay = false;
  skipMode = false;

  pausedResolve: (() => void) | null = null;
  waitTimer: ReturnType<typeof setTimeout> | null = null;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  effectTimer: ReturnType<typeof setTimeout> | null = null;
  charaViews = new Map<string, CharaView>();
  resizeObserver: ResizeObserver | null = null;
  ready = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    host.classList.add('jy-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'jyogakuen 剧情，点击画面或按空格继续');

    this.frame = el('div', 'jy-frame');
    this.stage = el('div', 'jy-stage');
    this.stage.addEventListener('click', () => this.advance(), { signal: this.events.signal });

    this.bgBox = el('div', 'jy-bg');
    this.bgImg = el('img', 'jy-bg-img');
    this.bgImg.alt = '';
    this.movieCanvas = el('canvas', 'jy-movie-canvas');
    this.movieCanvas.width = STAGE_WIDTH;
    this.movieCanvas.height = BG_HEIGHT;
    this.movieCanvas.hidden = true;
    this.bgBox.append(this.bgImg, this.movieCanvas);

    this.itemImg = el('img', 'jy-item');
    this.itemImg.alt = '';
    this.itemImg.hidden = true;

    this.charaBox = el('div', 'jy-charas');
    this.missingBadge = el('div', 'jy-missing', '图片或音频资源尚未下载（可在角色页点击「剧情」下载素材）');
    this.missingBadge.hidden = true;
    this.bgmBadge = el('div', 'jy-bgm-badge');
    this.bgmBadge.hidden = true;

    this.dialogue = el('div', 'jy-dialogue');
    this.speaker = el('div', 'jy-speaker');
    this.text = el('div', 'jy-text');
    this.voiceBtn = el('button', 'jy-voice-btn', '♪ 重播语音');
    this.voiceBtn.type = 'button';
    this.voiceBtn.hidden = true;
    this.voiceBtn.addEventListener('click', event => { event.stopPropagation(); this.playVoice(true); }, { signal: this.events.signal });
    this.dialogue.append(this.speaker, this.text, this.voiceBtn);

    this.nvlBox = el('div', 'jy-nvl');
    this.nvlBox.hidden = true;
    this.choiceBox = el('div', 'jy-choices');
    this.choiceBox.hidden = true;
    this.endBox = el('div', 'jy-end');
    this.endBox.hidden = true;

    this.stage.append(this.bgBox, this.itemImg, this.charaBox, this.missingBadge, this.bgmBadge, this.dialogue, this.nvlBox, this.choiceBox, this.endBox);
    this.frame.append(this.stage);

    this.positionEl = el('span', 'jy-position', '正在读取剧情…');
    this.toolbar = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart()
    }, { className: 'jy-controls', position: this.positionEl, onError: error => this.fail(error) });
    this.toolbar.previous.disabled = false;
    this.toolbar.next.disabled = false;
    this.toolbar.restart.disabled = false;

    this.autoBtn = el('button', 'secondary-button', '自动播放');
    this.autoBtn.type = 'button';
    this.autoBtn.addEventListener('click', () => this.toggleAuto(), { signal: this.events.signal });
    this.skipBtn = el('button', 'secondary-button', '快进');
    this.skipBtn.type = 'button';
    this.skipBtn.addEventListener('click', () => this.toggleSkip(), { signal: this.events.signal });
    this.logBtn = el('button', 'secondary-button', '回看');
    this.logBtn.type = 'button';
    this.logBtn.addEventListener('click', () => this.showLog(), { signal: this.events.signal });
    this.hideBtn = el('button', 'secondary-button', '隐藏文本');
    this.hideBtn.type = 'button';
    this.hideBtn.addEventListener('click', () => {
      const hidden = this.dialogue.classList.toggle('jy-hidden-box');
      this.hideBtn.textContent = hidden ? '显示文本' : '隐藏文本';
    }, { signal: this.events.signal });
    const nav = this.toolbar.element.querySelector('.story-controls-navigation');
    if (nav) nav.append(this.autoBtn, this.skipBtn, this.logBtn, this.hideBtn);

    this.backdropLog = el('div', 'jy-log-panel');
    this.backdropLog.hidden = true;
    const logHead = el('div', 'jy-log-head');
    const logTitle = el('span', 'jy-log-title', '对话回看');
    const logClose = el('button', 'secondary-button jy-log-close', '关闭');
    logClose.type = 'button';
    logClose.addEventListener('click', event => { event.stopPropagation(); this.backdropLog.hidden = true; }, { signal: this.events.signal });
    logHead.append(logTitle, logClose);
    this.logList = el('div', 'jy-log-list');
    this.backdropLog.append(logHead, this.logList);
    this.frame.append(this.backdropLog);

    host.replaceChildren(this.frame, this.toolbar.element);

    this.voiceAudio = new Audio();
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.4;
    this.seAudio = new Audio();
    this.voiceAudio.addEventListener('ended', () => { this.voicePlaying = false; this.voiceEnded = true; });
    this.bgmAudio.addEventListener('error', () => { this.bgmBadge.hidden = true; });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.fitStage());
      this.resizeObserver.observe(this.frame);
    }
    document.addEventListener('keydown', event => {
      if (!this.host.isConnected || this.host.closest('dialog')?.open === false) return;
      if (event.key === ' ' || event.key === 'Enter') {
        const target = event.target as Element | null;
        if (target?.closest?.('button,input,select,textarea,a')) return;
        event.preventDefault();
        this.advance();
      }
    }, { signal: this.events.signal });
    this.fitStage();
  }

  fitStage() {
    const width = this.frame.clientWidth || STAGE_WIDTH;
    const maxH = Math.max(240, Math.min(window.innerHeight * 0.76, 900));
    const scale = Math.min(width / STAGE_WIDTH, maxH / STAGE_HEIGHT);
    this.frame.style.height = `${Math.round(STAGE_HEIGHT * scale)}px`;
    this.stage.style.transform = `scale(${scale})`;
  }

  asset(file: string) {
    return this.options.asset(file);
  }

  /** 将动作字段中的资源名转换为 library 相对路径 */
  private resolveImage(sub: string) {
    return this.asset('res/' + sub);
  }

  private showMissing(message: string) {
    this.missingBadge.textContent = message;
    this.missingBadge.hidden = false;
    this.options.onError?.(new Error(message));
  }

  private clearMissing() {
    this.missingBadge.hidden = true;
  }

  // ---------- 加载与播放循环 ----------

  async load(data: any) {
    this.mainData = Array.isArray(data) ? data : [];
    this.selectData = null;
    this.branchData = null;
    this.choiceHistory = [];
    this.history = [];
    this.pageMarks = [];
    this.pageCounter = 0;
    this.fastForwardTarget = -1;
    this.fastForwarding = false;
    this.endBox.hidden = true;
    this.ready = true;
    this.startScript(this.mainData, 'main');
  }

  private cancelAsync() {
    this.token++;
    this.pausedResolve = null;
    if (this.waitTimer) { clearTimeout(this.waitTimer); this.waitTimer = null; }
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.effectTimer) { clearTimeout(this.effectTimer); this.effectTimer = null; }
  }

  private resetVisuals() {
    this.clearMovie();
    this.stopAudio();
    this.bgmAudio.pause();
    this.bgmKey = '';
    this.bgmBadge.hidden = true;
    this.bgImg.removeAttribute('src');
    this.bgImg.style.opacity = '1';
    this.itemImg.hidden = true;
    this.itemImg.removeAttribute('src');
    for (const view of this.charaViews.values()) this.removeCharaView(view);
    this.charaViews.clear();
    this.textBuf = '';
    this.nvlBuf = '';
    this.speakerName = '';
    this.renderDialogue();
    this.nvlBox.hidden = true;
    this.choiceBox.hidden = true;
    this.choiceBox.replaceChildren();
    this.voiceBtn.hidden = true;
    this.voicePlaying = false;
    this.clearMissing();
    this.stage.classList.remove('jy-tilt');
  }

  private startScript(data: any[], kind: 'main' | 'select' | 'branch') {
    this.cancelAsync();
    this.script = Array.isArray(data) ? data : [];
    this.scriptKind = kind;
    this.pc = 0;
    this.endBox.hidden = true;
    this.clearText();
    const firstMovie = this.nextMovieSrc();
    if (firstMovie) this.preloadMovie(firstMovie);
    const myToken = this.token;
    this.runLoop(myToken).catch(error => {
      if (myToken === this.token) this.fail(error);
    });
  }

  private restart() {
    this.resetVisuals();
    this.selectShown = false;
    this.choiceHistory = [];
    this.choiceCursor = 0;
    this.history = [];
    this.pageMarks = [];
    this.pageCounter = 0;
    this.fastForwardTarget = -1;
    this.fastForwarding = false;
    this.endBox.hidden = true;
    this.startScript(this.mainData, 'main');
  }

  private previous() {
    const currentPage = this.pageCounter;
    if (currentPage <= 1) { this.restart(); return; }
    this.fastForwardTo(currentPage - 1);
  }

  private next() {
    if (!this.choiceBox.hidden) return;
    if (this.pausedResolve) { this.advance(); return; }
    if (!this.endBox.hidden) { this.restart(); return; }
  }

  private fastForwardTo(targetPage: number) {
    this.resetVisuals();
    this.selectShown = false;
    this.choiceCursor = 0;
    this.history = [];
    this.pageMarks = [];
    this.pageCounter = 0;
    this.fastForwarding = true;
    this.fastForwardTarget = targetPage;
    this.endBox.hidden = true;
    this.startScript(this.mainData, 'main');
  }

  private advance() {
    if (!this.choiceBox.hidden) return;
    if (this.backdropLog.hidden === false) { this.backdropLog.hidden = true; return; }
    if (this.pausedResolve) {
      const resolve = this.pausedResolve;
      this.pausedResolve = null;
      if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
      this.positionEl.textContent = this.progressText();
      resolve();
    }
  }

  private progressText() {
    const total = this.pageMarks.length;
    if (!total) return `第 ${Math.max(1, this.pageCounter)} 页`;
    return `第 ${Math.min(this.pageCounter, total)} / ${total} 页`;
  }

  private async runLoop(myToken: number) {
    while (this.pc < this.script.length) {
      if (myToken !== this.token || this.destroyed) return;
      const action = this.script[this.pc++];
      if (!action || typeof action !== 'object') continue;
      await this.execute(action, myToken);
      if (myToken !== this.token || this.destroyed) return;
    }
    if (myToken !== this.token || this.destroyed) return;
    await this.onScriptComplete(myToken);
  }

  private async onScriptComplete(myToken: number) {
    if (this.scriptKind === 'main') {
      const select = this.metadata.select;
      if (select && !this.selectShown) {
        this.selectShown = true;
        if (!this.selectData) {
          try {
            const response = await fetch(this.asset(select.file));
            if (!response.ok) throw new Error('选项剧本读取失败');
            this.selectData = await response.json();
          } catch (error: any) {
            this.fail(error);
            return;
          }
        }
        if (myToken !== this.token) return;
        this.startScript(this.selectData || [], 'select');
        return;
      }
    }
    if (this.scriptKind === 'select') {
      // 没有 select 动作则结束
      this.finishStory();
      return;
    }
    this.finishStory();
  }

  private finishStory() {
    this.pausedResolve = null;
    if (this.waitTimer) { clearTimeout(this.waitTimer); this.waitTimer = null; }
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    this.endBox.replaceChildren();
    const label = el('div', 'jy-end-title', '— 完 —');
    const note = el('div', 'jy-end-note', this.metadata.title || '');
    const again = el('button', 'secondary-button', '从头播放');
    again.type = 'button';
    again.addEventListener('click', event => { event.stopPropagation(); this.restart(); }, { signal: this.events.signal });
    this.endBox.append(label, note, again);
    this.endBox.hidden = false;
    this.positionEl.textContent = '播放结束';
  }

  private async execute(action: any, myToken: number) {
    const entry = actionEntry(action);
    if (!entry) return;
    const kind = entry.key;
    const param = entry.val;
    if (!kind || param === undefined) return;
    switch (kind) {
      case 'bg': await this.bgAction(param as any, myToken); return;
      case 'char': await this.charAction(param as any); return;
      case 'text': this.textAction(param as any); return;
      case 'wait': await this.waitAction(param as any, myToken); return;
      case 'bgm': this.bgmAction(param as any); return;
      case 'se': this.seAction(param as any); return;
      case 'vo': this.voAction(param as any); return;
      case 'movie': this.movieAction(param as any); return;
      case 'item': this.itemAction(param as any); return;
      case 'effect': await this.effectAction(param as any, myToken); return;
      case 'select': await this.selectAction(param as any, myToken); return;
      case 'end': this.pc = this.script.length; return;
      case 'ex': return;
      default: return;
    }
  }

  // ---------- 背景 / 动态 CG / item ----------

  private setBgSrc(src: string) {
    const sub = 'bg/' + src;
    const url = this.resolveImage(sub);
    this.bgImg.src = url;
    this.bgImg.dataset.bg = src;
    this.bgImg.onerror = () => this.showMissing(`背景资源缺失：${src}`);
    this.bgImg.onload = () => this.clearMissing();
  }

  private async bgAction(param: any, myToken: number) {
    if (!param || !param.src) return;
    const src = String(param.src);
    const type = param.type;
    this.clearMovie();
    this.movieCache.clear();
    if (this.fastForwarding) {
      this.setBgSrc(src);
      return;
    }
    if (type === 'q') {
      this.setBgSrc(src);
      this.bgImg.style.opacity = '1';
      return;
    }
    const nextImg = el('img', 'jy-bg-img jy-bg-next');
    const url = this.resolveImage('bg/' + src);
    nextImg.src = url;
    nextImg.alt = '';
    nextImg.style.opacity = '0';
    nextImg.style.transition = 'opacity 800ms ease';
    let failed = false;
    const loaded = new Promise<void>(resolve => {
      nextImg.onload = () => resolve();
      nextImg.onerror = () => { failed = true; resolve(); };
    });
    this.bgBox.insertBefore(nextImg, this.movieCanvas);
    await loaded;
    if (myToken !== this.token) { nextImg.remove(); return; }
    requestAnimationFrame(() => { nextImg.style.opacity = '1'; });
    await this.delay(800, myToken);
    if (myToken !== this.token) { nextImg.remove(); return; }
    this.bgImg.src = url;
    this.bgImg.dataset.bg = src;
    this.bgImg.onerror = null;
    this.bgImg.onload = null;
    this.bgImg.style.opacity = '1';
    nextImg.remove();
    if (failed) this.showMissing(`背景资源缺失：${src}`);
    else this.clearMissing();
    if (!NO_PAUSE_BG.has(src) && !this.fastForwarding) {
      await this.waitClick('bg', myToken);
    }
  }

  private clearMovie() {
    if (this.movieTimer) { clearInterval(this.movieTimer); this.movieTimer = null; }
    this.moviePlaying = false;
    this.movieSrc = '';
    this.movieCanvas.hidden = true;
    this.movieImg = null;
    this.bgBox.classList.remove('jy-movie-on');
  }

  private preloadMovie(src: string) {
    if (!src || this.movieCache.has(src)) return;
    const img = new Image();
    img.decoding = 'async';
    img.src = this.resolveImage(movieSub(src));
    this.movieCache.set(src, img);
  }

  private nextMovieSrc(): string | null {
    for (let i = this.pc; i < this.script.length; i++) {
      const entry = actionEntry(this.script[i]);
      if (entry?.key === 'movie' && entry.val?.src) return String(entry.val.src);
    }
    return null;
  }

  private movieAction(param: any) {
    if (!param) return;
    if (param.action === 'finish') { this.clearMovie(); return; }
    const src = String(param.src || '');
    if (!src) return;
    this.clearMovie();
    const base = movieBase(src);
    const meta = this.options.library?.movies?.[base + '.jpg'] || this.options.library?.movies?.[base] || { frame: 30, fps: 12, loop: false };
    const frameCount = Math.max(1, Number(meta.frame) || 1);
    const fps = Math.max(1, Number(meta.fps) || 12);
    const loop = Boolean(meta.loop) || param.action === 'loop';
    this.movieSrc = src;
    const upcoming = this.nextMovieSrc();
    if (upcoming) this.preloadMovie(upcoming);
    for (const key of [...this.movieCache.keys()]) {
      if (key !== src && key !== upcoming) this.movieCache.delete(key);
    }
    let img = this.movieCache.get(src);
    if (!img) {
      img = new Image();
      this.movieCache.set(src, img);
      img.src = this.resolveImage(movieSub(src));
    }
    const start = () => {
      if (this.destroyed || this.movieSrc !== src) return;
      if (!img!.naturalWidth) {
        this.movieCache.delete(src);
        this.showMissing(`动态 CG 资源缺失：${movieSub(src)}`);
        this.movieCanvas.hidden = true;
        return;
      }
      this.movieImg = img!;
      this.moviePlaying = true;
      this.movieCanvas.hidden = false;
      this.bgBox.classList.add('jy-movie-on');
      const ctx = this.movieCanvas.getContext('2d');
      let frame = 0;
      const draw = () => {
        if (!ctx) return;
        const col = frame % 5;
        const row = Math.floor(frame / 5);
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, STAGE_WIDTH, BG_HEIGHT);
        ctx.drawImage(img!, col * STAGE_WIDTH, row * BG_HEIGHT, STAGE_WIDTH, BG_HEIGHT, 0, 0, STAGE_WIDTH, BG_HEIGHT);
      };
      draw();
      this.movieTimer = setInterval(() => {
        if (this.destroyed || !this.movieCanvas || this.movieCanvas.hidden) return;
        frame++;
        if (frame >= frameCount) {
          if (loop) frame = 0;
          else {
            frame = frameCount - 1;
            draw();
            if (this.movieTimer) clearInterval(this.movieTimer);
            this.movieTimer = null;
            return;
          }
        }
        draw();
      }, 1000 / fps);
    };
    if (img.complete) start();
    else {
      img.addEventListener('load', start, { once: true });
      img.addEventListener('error', () => {
        if (this.destroyed || this.movieSrc !== src) return;
        this.movieCache.delete(src);
        this.showMissing(`动态 CG 资源缺失：${movieSub(src)}`);
        this.movieCanvas.hidden = true;
      }, { once: true });
    }
  }

  private itemAction(param: any) {
    if (!param) return;
    if (param.action === 'finish') { this.itemImg.hidden = true; return; }
    if (param.src) {
      const sub = itemSub(param.src);
      this.itemImg.src = this.resolveImage(sub);
      this.itemImg.hidden = false;
      this.itemImg.onerror = () => this.showMissing(`道具资源缺失：${sub}`);
    }
  }

  // ---------- 立绘 ----------

  private removeCharaView(view: CharaView) {
    if (view.blinkTimer) { clearInterval(view.blinkTimer); view.blinkTimer = null; }
    view.root.remove();
  }

  private findOrCreateChara(src: string, align: string | undefined) {
    const key = src;
    const alignX = ALIGN_X[(align as keyof typeof ALIGN_X) || 'center'] ?? ALIGN_X.center;
    let view = this.charaViews.get(key);
    if (!view) {
      for (const [otherKey, other] of this.charaViews) {
        if (other.x === alignX) {
          this.removeCharaView(other);
          this.charaViews.delete(otherKey);
        }
      }
      const id = charaSub(src);
      const sheetUrl = this.resolveImage(id);
      const root = el('div', 'jy-chara');
      root.style.left = `${alignX}px`;
      root.style.top = '15px';
      const body = el('div', 'jy-part jy-body');
      body.style.backgroundImage = `url("${sheetUrl}")`;
      const fashion = el('div', 'jy-part jy-fashion');
      fashion.hidden = true;
      const eye = el('div', 'jy-part jy-eye');
      eye.style.backgroundImage = `url("${sheetUrl}")`;
      const lip = el('div', 'jy-part jy-lip');
      lip.style.backgroundImage = `url("${sheetUrl}")`;
      const overface = el('div', 'jy-part jy-overface');
      overface.hidden = true;
      root.append(body, fashion, lip, eye, overface);
      this.charaBox.append(root);
      view = { key, x: alignX, root, body, fashion, eye, lip, overface, blinkTimer: null };
      this.charaViews.set(key, view);
      this.setEye(view, 1);
      this.setLip(view, 1);
      // 检查立绘是否缺失
      const probe = new Image();
      probe.onerror = () => this.showMissing(`立绘资源缺失：res/${id}`);
      probe.src = sheetUrl;
    }
    return view;
  }

  private setEye(view: CharaView, n: number) {
    if (view.blinkTimer) { clearInterval(view.blinkTimer); view.blinkTimer = null; }
    if (n <= 1) {
      let i = 0;
      const apply = () => {
        const val = CHARA_BLINK_SEQ[i % CHARA_BLINK_SEQ.length];
        view.eye.style.backgroundPosition = `${-(val - 1) * 240}px -720px`;
        i++;
      };
      apply();
      view.blinkTimer = setInterval(apply, 1000 / FPS);
      return;
    }
    const xx = (n - 2) % 8;
    const yy = -(1505 + Math.floor((n - 2) / 8) * 240);
    view.eye.style.backgroundPosition = `${-240 * xx}px ${yy}px`;
  }

  private setLip(view: CharaView, n: number) {
    const index = Math.max(1, n);
    view.lip.style.backgroundPosition = `${-(index - 1) * 240}px -1200px`;
  }

  private charAction(param: any) {
    if (!param) return;
    if (param.action === 'finish') {
      for (const view of this.charaViews.values()) this.removeCharaView(view);
      this.charaViews.clear();
      return;
    }
    if (!param.src) return;
    const src = String(param.src);
    // 官方 c_AB 为未提供立绘的占位角色（CDN 无此资源），静默跳过避免误报缺图
    if (src.replace(/\.swf$/i, '') === 'c_AB') return;
    const view = this.findOrCreateChara(src, param.align);
    if (param.eye !== undefined) this.setEye(view, Number(param.eye) + 1);
    if (param.lip !== undefined) this.setLip(view, Number(param.lip) + 1);
    if (param.fashion) {
      const sub = clothesSub(String(param.fashion));
      view.fashion.style.backgroundImage = `url("${this.resolveImage(sub)}")`;
      view.fashion.hidden = false;
      view.body.style.visibility = 'hidden';
    } else {
      view.fashion.hidden = true;
      view.fashion.style.backgroundImage = '';
      view.body.style.visibility = '';
    }
  }

  // ---------- 文本 ----------

  private replaceNames(value: string) {
    return String(value || '').replace(/\{n1\}/g, 'オーナー').replace(/\{s1\}/g, '');
  }

  private renderDialogue() {
    const name = this.replaceNames(this.speakerName).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    this.speaker.textContent = name;
    this.speaker.style.color = this.currentColor;
    this.speaker.hidden = !name;
    this.text.textContent = this.replaceNames(this.textBuf);
    this.dialogue.hidden = !this.text.textContent && !name;
    if (this.nvlBuf) {
      this.nvlBox.textContent = this.replaceNames(this.nvlBuf);
      this.nvlBox.hidden = false;
      this.dialogue.hidden = true;
    } else {
      this.nvlBox.hidden = true;
    }
  }

  private textAction(param: any) {
    if (!param) return;
    if (param.name !== undefined) this.speakerName = param.name === null ? '' : String(param.name);
    if (param.color !== undefined) this.currentColor = COLORS[Number(param.color)] || COLORS[0];
    if (param.serif) {
      if (param.type === 'nvl') this.nvlBuf += String(param.serif);
      else this.textBuf += String(param.serif);
    }
    if (param.type === 'nvl') this.dialogue.hidden = true;
    this.renderDialogue();
  }

  private clearText() {
    this.textBuf = '';
    this.nvlBuf = '';
    this.speakerName = '';
    this.voiceBtn.hidden = true;
    this.renderDialogue();
  }

  private recordHistory() {
    const name = this.replaceNames(this.speakerName).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    const text = this.replaceNames(this.textBuf || this.nvlBuf);
    if (!text && !name) return;
    this.history.push({ name, text });
    const row = el('div', 'jy-log-row');
    if (name) row.append(el('strong', '', name));
    row.append(el('p', '', text));
    this.logList.append(row);
  }

  // ---------- 等待 / 交互 ----------

  private delay(ms: number, myToken: number) {
    return new Promise<void>(resolve => {
      this.waitTimer = setTimeout(() => { this.waitTimer = null; resolve(); }, ms);
      void myToken;
    });
  }

  private waitClick(kind: 'page' | 'bg', myToken: number, clearAfter = false) {
    void myToken;
    if (this.fastForwarding) {
      if (clearAfter) this.clearText();
      return Promise.resolve();
    }
    if (kind === 'page') {
      this.pageCounter++;
      this.pageMarks.push({ kind: this.scriptKind, pc: this.pc, page: this.pageCounter });
      if (this.fastForwarding) { /* unreachable */ }
      if (this.fastForwardTarget >= 0 && this.pageCounter >= this.fastForwardTarget) {
        this.fastForwarding = false;
        this.fastForwardTarget = -1;
      }
      this.recordHistory();
    }
    this.positionEl.textContent = this.progressText();
    return new Promise<void>(resolve => {
      this.pausedResolve = () => {
        if (clearAfter) this.clearText();
        resolve();
      };
      this.scheduleAutoAdvance();
    });
  }

  private scheduleAutoAdvance() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.skipMode) {
      this.autoTimer = setTimeout(() => { this.autoTimer = null; this.advance(); }, 60);
      return;
    }
    if (!this.autoPlay) return;
    const trigger = (delay: number) => {
      this.autoTimer = setTimeout(() => { this.autoTimer = null; this.advance(); }, delay);
    };
    if (this.voicePlaying && !this.voiceEnded) {
      const check = () => {
        if (this.destroyed) return;
        if (!this.voicePlaying || this.voiceEnded) trigger(700);
        else this.autoTimer = setTimeout(check, 200);
      };
      this.autoTimer = setTimeout(check, 200);
    } else {
      trigger(1000);
    }
  }

  private async waitAction(param: any, myToken: number) {
    const value = Number(param);
    if (Number.isNaN(value)) return;
    if (value > 0) {
      if (!this.fastForwarding) await this.delay(value, myToken);
      return;
    }
    if (value === 0) {
      this.clearText();
      return;
    }
    if (value === -1 || value === -2) {
      const clearAfter = value === -2;
      if (this.fastForwarding) {
        if (!clearAfter) return;
        // 快进重放：累计页计数；到达目标页时停下正常等待
        this.pageCounter++;
        if (this.pageCounter >= this.fastForwardTarget && this.fastForwardTarget >= 0) {
          this.fastForwarding = false;
          this.fastForwardTarget = -1;
          this.recordHistory();
          this.positionEl.textContent = this.progressText();
          await new Promise<void>(resolve => {
            this.pausedResolve = () => {
              if (clearAfter) this.clearText();
              resolve();
            };
            this.scheduleAutoAdvance();
          });
          return;
        }
        if (clearAfter) this.clearText();
        return;
      }
      await this.waitClick(clearAfter ? 'page' : 'bg', myToken, clearAfter);
    }
  }

  // ---------- 音频 ----------

  private stopAudio() {
    this.voiceAudio.pause();
    this.voiceAudio.currentTime = 0;
    this.seAudio.pause();
    this.seAudio.currentTime = 0;
    this.voicePlaying = false;
    this.voiceEnded = true;
  }

  private voAction(param: any) {
    const src = String(param?.src || '');
    if (!src || src === '.mp3') return;
    this.playVoiceFile(voiceSub(src));
  }

  private playVoiceFile(sub: string) {
    const url = this.resolveImage(sub);
    this.voiceAudio.pause();
    this.voiceAudio.currentTime = 0;
    this.voiceAudio.src = url;
    this.voiceAudio.onerror = () => { this.showMissing(`语音资源缺失：${sub}`); this.voicePlaying = false; };
    this.voiceEnded = false;
    this.voicePlaying = true;
    this.voiceBtn.hidden = false;
    this.voiceBtn.dataset.src = sub;
    this.voiceAudio.play().catch(() => { this.voicePlaying = false; });
  }

  private playVoice(replay = false) {
    const sub = this.voiceBtn.dataset.src || '';
    if (!sub) return;
    if (replay) {
      this.voiceAudio.currentTime = 0;
      this.voiceEnded = false;
      this.voicePlaying = true;
      this.voiceAudio.play().catch(() => { this.voicePlaying = false; });
    }
  }

  private bgmAction(param: any) {
    const src = String(param?.src || '');
    if (!src) {
      if (param?.action === 'finish') {
        this.bgmAudio.pause();
        this.bgmKey = '';
        this.bgmBadge.hidden = true;
      }
      return;
    }
    const key = src.replace(/\.mp3$/i, '');
    if (key === this.bgmKey) return;
    this.bgmKey = key;
    const sub = bgmSub(src);
    const url = this.resolveImage(sub);
    this.bgmAudio.src = url;
    this.bgmAudio.onerror = () => { this.showMissing(`BGM 资源缺失：${sub}`); this.bgmBadge.hidden = true; };
    this.bgmAudio.play().catch(() => {});
    this.bgmBadge.textContent = `♪ ${src}`;
    this.bgmBadge.hidden = false;
  }

  private seAction(param: any) {
    const src = String(param?.src || '');
    if (!src) return;
    this.seAudio.pause();
    this.seAudio.currentTime = 0;
    this.seAudio.src = this.resolveImage(seSub(src));
    this.seAudio.onerror = () => this.showMissing(`音效资源缺失：${seSub(src)}`);
    this.seAudio.play().catch(() => {});
  }

  // ---------- 特效 / 选项 ----------

  private async effectAction(param: any, myToken: number) {
    if (!param) return;
    if (param.action === 'tilt') {
      this.stage.classList.remove('jy-tilt');
      void this.stage.offsetWidth;
      this.stage.classList.add('jy-tilt');
      if (!this.fastForwarding) await this.delay(600, myToken);
      return;
    }
    const action = String(param.action || '');
    const targets: string[] = Array.isArray(param.target) ? param.target.map(String) : [];
    const cls = `jy-act-${action}`;
    const views = [...this.charaViews.values()].filter(view => !targets.length || targets.includes(view.key) || targets.includes(view.key.replace(/\.swf$/i, '')));
    const applied = views.length ? views : [...this.charaViews.values()];
    for (const view of applied) {
      view.root.classList.remove(cls);
      void view.root.offsetWidth;
      view.root.classList.add(cls);
      setTimeout(() => view.root.classList.remove(cls), 800);
    }
    if (!this.fastForwarding) await this.delay(600, myToken);
  }

  private async selectAction(param: any, myToken: number) {
    const options: any[] = Array.isArray(param) ? param : [];
    if (!options.length) return;
    const metaChoices: any[] = this.metadata.select?.choices || [];
    const openBranch = async (index: number) => {
      const meta = metaChoices[index];
      const nextFile = meta?.file || null;
      if (!nextFile) {
        this.finishStory();
        return;
      }
      try {
        const response = await fetch(this.asset(nextFile));
        if (!response.ok) throw new Error('分支剧本读取失败');
        const data = await response.json();
        if (this.destroyed) return;
        this.branchData = data;
        this.startScript(data, 'branch');
      } catch (error: any) {
        this.fail(error);
      }
    };
    if (this.fastForwarding) {
      const index = this.choiceCursor < this.choiceHistory.length ? this.choiceHistory[this.choiceCursor++] : 0;
      await openBranch(index);
      return;
    }
    this.choiceBox.replaceChildren();
    const title = el('div', 'jy-choice-title', '请选择');
    this.choiceBox.append(title);
    const choose = async (index: number) => {
      const resolve = this.selectResolve;
      this.selectResolve = null;
      this.pc = this.script.length;
      this.choiceBox.hidden = true;
      this.choiceBox.replaceChildren();
      this.choiceHistory.push(index);
      this.choiceCursor = this.choiceHistory.length;
      try {
        await openBranch(index);
      } finally {
        resolve?.();
      }
    };
    options.forEach((option: any, index: number) => {
      const btn = el('button', 'jy-choice-btn', String(option?.answer || `选项 ${index + 1}`));
      btn.type = 'button';
      btn.addEventListener('click', event => { event.stopPropagation(); choose(index).catch(error => this.fail(error)); }, { signal: this.events.signal });
      this.choiceBox.append(btn);
    });
    this.choiceBox.hidden = false;
    this.positionEl.textContent = '请选择选项';
    await new Promise<void>(resolve => { this.selectResolve = resolve; });
    void myToken;
  }

  // ---------- 自动 / 快进 / 回看 ----------

  private toggleAuto() {
    this.autoPlay = !this.autoPlay;
    if (this.autoPlay) this.skipMode = false;
    this.autoBtn.classList.toggle('active', this.autoPlay);
    this.autoBtn.textContent = this.autoPlay ? '自动播放中' : '自动播放';
    this.skipBtn.classList.toggle('active', this.skipMode);
    this.skipBtn.textContent = this.skipMode ? '快进中' : '快进';
    if (this.pausedResolve) this.scheduleAutoAdvance();
  }

  private toggleSkip() {
    this.skipMode = !this.skipMode;
    if (this.skipMode) this.autoPlay = false;
    this.skipBtn.classList.toggle('active', this.skipMode);
    this.skipBtn.textContent = this.skipMode ? '快进中' : '快进';
    this.autoBtn.classList.toggle('active', this.autoPlay);
    this.autoBtn.textContent = this.autoPlay ? '自动播放中' : '自动播放';
    if (this.pausedResolve) this.scheduleAutoAdvance();
  }

  private showLog() {
    this.backdropLog.hidden = !this.backdropLog.hidden;
    if (!this.backdropLog.hidden) this.logList.scrollTop = this.logList.scrollHeight;
  }

  fail(error: any) {
    const message = error?.message || String(error);
    this.cancelAsync();
    this.endBox.replaceChildren();
    this.endBox.append(el('div', 'jy-end-title', '剧情播放失败'), el('div', 'jy-end-note', message));
    this.endBox.hidden = false;
    this.positionEl.textContent = '播放失败';
  }

  destroy() {
    this.destroyed = true;
    this.cancelAsync();
    this.clearMovie();
    this.movieCache.clear();
    this.stopAudio();
    this.bgmAudio.pause();
    this.bgmAudio.removeAttribute('src');
    for (const view of this.charaViews.values()) this.removeCharaView(view);
    this.charaViews.clear();
    this.resizeObserver?.disconnect();
    this.toolbar.destroy();
    this.events.abort();
    this.host.replaceChildren();
  }
}
