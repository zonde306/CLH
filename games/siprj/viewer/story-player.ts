import * as PIXI from 'pixi.js';
import '@pixi/unsafe-eval';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { compileScript, type ParsedScript, type CompiledStep, type CompiledCmd } from '../shared/script-parser.ts';
import { L2DInstance, apiResolveUrl, encPath } from './live2d-player.ts';

const STAGE_W = 1920;
const STAGE_H = 1080;
const BASE_L2D_PX = 680;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function setRichHtml(target: HTMLElement, html: string) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const n of doc.querySelectorAll('script,iframe,object,embed,style')) n.remove();
  const frag = document.createDocumentFragment();
  for (const child of Array.from(doc.body.childNodes)) frag.appendChild(document.importNode(child, true));
  target.replaceChildren(frag);
}

function parseHexColor(col?: string): { tint: number; alpha: number } | null {
  if (!col || col.length < 6) return null;
  const hex = col.slice(0, 8).padEnd(8, 'f');
  return { tint: parseInt(hex.slice(0, 6), 16), alpha: parseInt(hex.slice(6, 8), 16) / 255 };
}

function lerpColor(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  const r = Math.round(ar + (br - ar) * t), g = Math.round(ag + (bg - ag) * t), bl = Math.round(ab + (bb - ab) * t);
  return (r << 16) | (g << 8) | bl;
}

function easeT(t: number, easing?: string): number {
  if (easing === 'linear') return t;
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function vec2(raw?: string, fallback?: [number, number]): [number, number] {
  if (!raw) return fallback || [0, 0];
  const p = raw.split(',').map(Number);
  return [Number.isFinite(p[0]) ? p[0] : 0, Number.isFinite(p[1]) ? p[1] : 0];
}

function normScale(v: number): number {
  if (v === 0) return 0.0001;
  return Math.abs(v) > 10 ? v / 100 : v;
}

interface TweenItem {
  t: number;
  dur: number;
  easing?: string;
  update: (p: number) => void;
  done?: () => void;
}

interface CharaEntry {
  name: string;
  kind: 'l2d' | 'image';
  src: string;
  holder: PIXI.Container;
  l2d?: L2DInstance;
  sprite?: PIXI.Sprite;
  ready: Promise<void>;
  scaleFactor: number;
  baseAlpha: number;
  x: number;
  y: number;
  kuchipaku: boolean;
  failed?: boolean;
}

const EMOTION_MAP: Record<string, string> = {
  exclamation: '❗', question: '❓', bright: '✨', shine: '✨', sweat: '💦', sweatdrop: '💦',
  angry: '💢', anger: '💢', heart: '❤️', love: '❤️', music: '🎵', note: '🎵', shock: '⚡',
  idea: '💡', star: '⭐', sleep: '💤', worry: '💧', happy: '🎉', surprise: '❗',
};

export class StoryPlayer {
  host: HTMLElement;
  options: Record<string, unknown> & { assetRoot?: string; positionKey?: string };
  metadata: Record<string, unknown>;
  assetRoot: string;
  apiBase: string;

  app: PIXI.Application | null = null;
  bgLayer = new PIXI.Container();
  charaLayer = new PIXI.Container();
  fxLayer = new PIXI.Container();

  stageEl: HTMLElement;
  curtainEl: HTMLElement;
  curtainLabel: HTMLElement;
  dialogueEl: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  hintEl: HTMLElement;
  hiddenUiBtn: HTMLButtonElement;
  toastEl: HTMLElement;
  statusEl: HTMLElement;
  controls: StoryControls;
  backlogOverlay: HTMLElement;
  backlogListEl: HTMLElement;
  jumpOverlay: HTMLElement;
  jumpListEl: HTMLElement;
  jumpFilter: HTMLInputElement;
  emotionLayer: HTMLElement;

  voiceAudio = new Audio();
  bgmAudio = new Audio();
  seAudios = new Map<string, HTMLAudioElement>();
  bgmUserVol = 0.45;
  bgmLevel = 1;
  audioCtx: AudioContext | null = null;
  analyser: AnalyserNode | null = null;
  audioData: Uint8Array<ArrayBuffer> | null = null;
  userUnlocked = false;

  data: any = null;
  rawScript = '';
  script: ParsedScript | null = null;
  sayIndices: number[] = [];
  position = -1;
  cursor = -1;
  runToken = 0;
  skipGen = 0;
  advancing = false;
  isTyping = false;
  typeTimer: number | null = null;
  fullTypeTarget = '';
  currentSayText = '';
  currentSayHtml = '';
  autoMode = false;
  autoTimer: number | null = null;
  voiceEnabled = true;
  bgmEnabled = true;
  destroyed = false;
  events = new AbortController();

  mediaPromises = new Map<string, Promise<{ url: string; body: any }>>();
  texturePromises = new Map<string, Promise<PIXI.Texture>>();
  l2dPool = new Map<string, L2DInstance>();
  charas = new Map<string, CharaEntry>();
  bgCurrent: { src: string; sprite: PIXI.Sprite; x: number; y: number; scaleX: number; scaleY: number; alpha: number; tint: number } | null = null;
  bgEntryMap = new Map<string, PIXI.Sprite>();
  tweens: TweenItem[] = [];
  rafId = 0;
  lastFrameTime = 0;
  lastVoiceSrc = '';
  private stepVoiceSrc = '';
  private voiceSeq = 0;
  bgNameMap = new Map<string, { src: string; name: string }>();
  bgmState: { key: string; volume: number } | null = null;
  preinstantCurtain = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata || {};
    (globalThis as any).__siprjSP = this;
    this.assetRoot = options.assetRoot || (options.asset ? options.asset('') : 'library/');
    this.apiBase = new URL('../api/', new URL(this.assetRoot, location.href)).href;

    host.classList.add('siprj-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'STELLAR IDOL PROJECT 剧情，点击画面或按空格继续');

    this.stageEl = el('div', 'sp-stage');
    this.curtainEl = el('div', 'sp-curtain');
    this.curtainLabel = el('div', 'sp-curtain-label', '正在读取剧本…');
    this.curtainEl.append(this.curtainLabel);

    this.emotionLayer = el('div', 'sp-emotion-layer');

    this.dialogueEl = el('div', 'sp-dialogue');
    this.speakerEl = el('div', 'sp-speaker');
    this.textEl = el('div', 'sp-text');
    this.hintEl = el('span', 'sp-hint', '▼');
    this.dialogueEl.append(this.speakerEl, this.textEl, this.hintEl);

    this.hiddenUiBtn = el('button', 'sp-show-ui', '显示对话框') as HTMLButtonElement;
    this.hiddenUiBtn.type = 'button';
    this.hiddenUiBtn.hidden = true;
    this.hiddenUiBtn.addEventListener('click', e => { e.stopPropagation(); this.setDialogueVisible(true); }, { signal: this.events.signal });

    this.toastEl = el('div', 'sp-toast');
    this.toastEl.hidden = true;

    this.backlogOverlay = el('div', 'sp-overlay sp-backlog');
    this.backlogOverlay.hidden = true;
    this.backlogListEl = el('div', 'sp-backlog-list');
    const blHead = this.overlayHeader('台词回溯', () => { this.backlogOverlay.hidden = true; });
    this.backlogOverlay.append(blHead, this.backlogListEl);

    this.jumpOverlay = el('div', 'sp-overlay sp-jump');
    this.jumpOverlay.hidden = true;
    this.jumpListEl = el('div', 'sp-jump-list');
    this.jumpFilter = el('input', 'sp-jump-filter') as HTMLInputElement;
    this.jumpFilter.type = 'search';
    this.jumpFilter.placeholder = '搜索台词、角色或场景…';
    this.jumpFilter.addEventListener('input', () => this.renderJumpList(), { signal: this.events.signal });
    this.jumpOverlay.append(this.overlayHeader('跳转到指定场景/台词', () => { this.jumpOverlay.hidden = true; }), this.jumpFilter, this.jumpListEl);

    this.stageEl.append(this.emotionLayer, this.dialogueEl, this.hiddenUiBtn, this.curtainEl, this.toastEl, this.backlogOverlay, this.jumpOverlay);

    this.statusEl = el('span', 'sp-status', '准备中');
    this.controls = new StoryControls(host, {
      previous: () => { this.unlockAudio(); this.stepPrev(); },
      next: () => { this.unlockAudio(); this.advance(); },
      restart: () => { this.unlockAudio(); this.seekPosition(0, true); },
    }, { className: 'sp-controls', position: this.statusEl, onError: (e: Error) => this.fail(e) });

    this.buildExtraButtons();

    const audioSink = el('div');
    audioSink.hidden = true;
    audioSink.append(this.voiceAudio, this.bgmAudio);
    this.host.replaceChildren(this.stageEl, this.controls.element, audioSink);

    this.stageEl.addEventListener('click', e => {
      const t = e.target as HTMLElement;
      if (t.closest('button,input,.sp-overlay,.sp-backlog')) return;
      this.unlockAudio();
      this.advance();
    }, { signal: this.events.signal });
    this.host.addEventListener('keydown', e => this.onKey(e), { signal: this.events.signal });
    window.addEventListener('pointerdown', () => this.unlockAudio(), { once: true, signal: this.events.signal });
  }

  private overlayHeader(title: string, close: () => void): HTMLElement {
    const h = el('div', 'sp-overlay-head');
    h.append(el('strong', '', title));
    const b = el('button', 'secondary-button', '关闭') as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('click', e => { e.stopPropagation(); close(); }, { signal: this.events.signal });
    h.append(b);
    return h;
  }

  private buildExtraButtons() {
    const wrap = el('div', 'sp-extra-buttons');
    const mk = (label: string, action: () => void, title = '') => {
      const b = el('button', 'secondary-button', label) as HTMLButtonElement;
      b.type = 'button'; b.title = title;
      b.addEventListener('click', e => { e.stopPropagation(); this.unlockAudio(); action(); }, { signal: this.events.signal });
      wrap.append(b);
      return b;
    };
    const autoB = mk('自动', () => {
      this.autoMode = !this.autoMode;
      autoB.textContent = this.autoMode ? '自动中' : '自动';
      autoB.setAttribute('aria-pressed', String(this.autoMode));
      if (!this.autoMode) this.clearAutoTimer();
      else if (!this.isTyping && this.position >= 0) this.scheduleAuto();
    }, '自动播放台词');
    mk('回溯', () => this.showBacklog(), '查看并跳回历史台词');
    mk('跳转', () => { this.jumpOverlay.hidden = false; this.backlogOverlay.hidden = true; this.renderJumpList(); this.jumpFilter.focus(); }, '跳转到任意场景或台词');
    mk('重播语音', () => { if (this.lastVoiceSrc) this.playVoiceKey(this.lastVoiceSrc, true); }, '重播当前句语音');
    mk('快进对话', () => { this.skipGen++; }, '立即完成当前打字与过场');
    mk('隐藏UI', () => this.setDialogueVisible(false), '隐藏对话框欣赏立绘/CG');
    this.controls.element.prepend(wrap);
  }

  private setDialogueVisible(v: boolean) {
    this.dialogueEl.style.display = v ? '' : 'none';
    this.hiddenUiBtn.hidden = v;
  }

  private ensureStageCanvas() {
    if (this.app || this.destroyed) return;
    this.app = new PIXI.Application({ backgroundAlpha: 0, antialias: true, autoDensity: true, width: STAGE_W, height: STAGE_H, resolution: 1 });
    const c = this.app.view as HTMLCanvasElement;
    c.className = 'sp-canvas';
    this.app.stage.addChild(this.bgLayer, this.charaLayer, this.fxLayer);
    this.stageEl.prepend(c);
    this.lastFrameTime = performance.now();
    const loop = () => {
      if (this.destroyed) return;
      const now = performance.now();
      const dt = Math.min(0.1, (now - this.lastFrameTime) / 1000);
      this.lastFrameTime = now;
      this.tickTweens(dt);
      this.tickLipSync();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private onKey(e: KeyboardEvent) {
    if ((e.target as HTMLElement)?.closest('input,textarea')) return;
    if (e.key === 'Escape') {
      if (!this.backlogOverlay.hidden) { this.backlogOverlay.hidden = true; e.preventDefault(); }
      if (!this.jumpOverlay.hidden) { this.jumpOverlay.hidden = true; e.preventDefault(); }
      return;
    }
    if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowRight') {
      if (!this.jumpOverlay.hidden || !this.backlogOverlay.hidden) return;
      e.preventDefault(); this.unlockAudio(); this.advance();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault(); this.unlockAudio(); this.stepPrev();
    }
  }

  async load(data: any) {
    if (!data || typeof data.raw !== 'string') throw new Error('剧情文件缺少剧本内容。');
    this.data = data;
    this.rawScript = data.raw;
    this.script = compileScript(this.rawScript);
    this.sayIndices = [];
    for (let i = 0; i < this.script.steps.length; i++) if (this.script.steps[i].say) this.sayIndices.push(i);
    if (!this.sayIndices.length) throw new Error('该剧本中没有可播放的对话段落。');

    this.ensureStageCanvas();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;

    this.backlogListEl.replaceChildren();
    this.sayIndices.forEach((stepIdx, i) => {
      const say = this.script!.steps[stepIdx].say!;
      const row = el('div', 'sp-backlog-item');
      const nm = el('strong', 'sp-bl-name', say.alias === 'narration' ? '' : (say.name || ''));
      const body = el('span', 'sp-bl-text', say.text.slice(0, 90));
      row.append(nm, body);
      row.addEventListener('click', () => { this.backlogOverlay.hidden = true; this.unlockAudio(); this.seekPosition(i, true); }, { signal: this.events.signal });
      this.backlogListEl.append(row);
    });

    let startPos = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey || '') || 'null');
      if (saved && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.sayIndices.length) startPos = saved.line;
    } catch { /* ignore */ }
    this.position = -1;
    this.cursor = -1;
    this.curtainLabel.textContent = '正在加载初始画面…';
    this.curtainEl.style.opacity = '1';
    await this.seekPosition(startPos, true);
    this.host.focus({ preventScroll: true });
  }

  private savePos() {
    try { localStorage.setItem(this.options.positionKey || '', JSON.stringify({ id: this.data?.id || this.data?.advId, line: Math.max(0, this.position) })); } catch { /* ignore */ }
  }

  unlockAudio() {
    this.userUnlocked = true;
    try {
      if (!this.audioCtx) {
        const AC = window.AudioContext;
        if (AC) {
          this.audioCtx = new AC();
          const src = this.audioCtx.createMediaElementSource(this.voiceAudio);
          this.analyser = this.audioCtx.createAnalyser();
          this.analyser.fftSize = 256;
          this.audioData = new Uint8Array(new ArrayBuffer(this.analyser.fftSize));
          src.connect(this.analyser);
          this.analyser.connect(this.audioCtx.destination);
        }
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') this.audioCtx.resume().catch(() => {});
    } catch { /* audio graph optional */ }
    if (this.bgmEnabled && this.bgmState && this.bgmAudio.paused && this.bgmAudio.src) {
      this.bgmAudio.play().catch(() => {});
    }
  }

  private resolveMedia(kind: 'image' | 'audio', key: string): Promise<{ url: string; body: any }> {
    const ck = `${kind}|${key}`;
    let p = this.mediaPromises.get(ck);
    if (!p) {
      p = (async () => {
        const u = new URL(apiResolveUrl(this.assetRoot, kind, key));
        const res = await fetch(u);
        const body = await res.json();
        if (!res.ok || !body.ok || !body.file) throw new Error(body.error || `${kind} 素材获取失败: ${key}`);
        return { url: new URL(encPath(body.file), new URL(this.assetRoot, location.href)).href, body };
      })();
      this.mediaPromises.set(ck, p);
      p.catch(() => { if (this.mediaPromises.get(ck) === p) this.mediaPromises.delete(ck); });
    }
    return p;
  }

  private async getTexture(key: string): Promise<PIXI.Texture> {
    let p = this.texturePromises.get(key);
    if (!p) {
      p = (async () => {
        const { url } = await this.resolveMedia('image', key);
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.src = url;
        if (im.decode) await im.decode();
        else await new Promise<void>((ok, err) => { im.onload = () => ok(); im.onerror = () => err(new Error('图片加载失败')); });
        const tex = new PIXI.Texture(new PIXI.BaseTexture(im, { scaleMode: PIXI.SCALE_MODES.LINEAR }));
        return tex as PIXI.Texture;
      })();
      this.texturePromises.set(key, p);
      p.catch(() => { if (this.texturePromises.get(key) === p) this.texturePromises.delete(key); });
    }
    return p;
  }

  private addTween(dur: number, easing: string | undefined, instant: boolean, update: (p: number) => void, done?: () => void) {
    if (instant || dur <= 0.01) { update(1); done?.(); return; }
    this.tweens.push({ t: 0, dur, easing, update, done });
  }

  private tickTweens(dt: number) {
    for (let i = this.tweens.length - 1; i >= 0; i--) {
      const tw = this.tweens[i];
      tw.t += dt;
      const raw = Math.min(1, tw.t / tw.dur);
      tw.update(easeT(raw, tw.easing));
      if (raw >= 1) { this.tweens.splice(i, 1); tw.done?.(); }
    }
  }

  private tickLipSync() {
    let mouth = 0;
    if (this.analyser && this.audioData && !this.voiceAudio.paused && this.voiceEnabled) {
      this.analyser.getByteTimeDomainData(this.audioData);
      let sum = 0;
      for (let i = 0; i < this.audioData.length; i++) { const v = (this.audioData[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / this.audioData.length);
      mouth = Math.min(1, Math.max(0, (rms - 0.015) * 5.5));
    }
    for (const e of this.charas.values()) {
      if (e.l2d) e.l2d.mouthOpen = e.kuchipaku ? mouth : 0;
    }
  }

  private toast(msg: string) {
    if (!msg) { this.toastEl.hidden = true; return; }
    this.toastEl.textContent = msg;
    this.toastEl.hidden = false;
  }

  // ---- Playback control ----

  private clearAutoTimer() { if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; } }

  private scheduleAuto() {
    this.clearAutoTimer();
    if (!this.autoMode || this.destroyed) return;
    const voiceDur = !this.voiceAudio.paused && Number.isFinite(this.voiceAudio.duration) ? Math.max(0, this.voiceAudio.duration - this.voiceAudio.currentTime) * 1000 : 0;
    const ms = Math.max(2200, Math.min(15000, voiceDur + 800 || this.currentSayText.length * 90 + 1200));
    this.autoTimer = window.setTimeout(() => { this.autoTimer = null; this.advance(); }, ms);
  }

  private showSay(step: CompiledStep, instantType: boolean) {
    const say = step.say!;
    this.clearAutoTimer();
    this.voiceSeq++;
    this.voiceAudio.pause();
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    const speaker = say.alias === 'narration' ? '' : (say.name || say.alias || say.speaker || '');
    this.speakerEl.textContent = speaker;
    this.speakerEl.style.display = speaker ? '' : 'none';
    this.speakerEl.dataset.alias = say.alias || '';
    this.currentSayText = say.text;
    this.currentSayHtml = say.html || escapeHtml(say.text).replace(/\n/g, '<br>');
    this.textEl.replaceChildren();
    this.hintEl.style.visibility = 'hidden';
    if (this.stepVoiceSrc && this.voiceEnabled) {
      const vk = this.stepVoiceSrc;
      this.lastVoiceSrc = vk;
      this.playVoiceKey(vk, false);
    }
    this.setDialogueVisible(true);
    if (this.hiddenUiBtn) this.hiddenUiBtn.hidden = true;

    if (instantType) {
      this.isTyping = false;
      setRichHtml(this.textEl, this.currentSayHtml.replace(/\n/g, '<br>'));
      this.textEl.style.whiteSpace = '';
      this.hintEl.style.visibility = 'visible';
      this.scheduleAuto();
      return;
    }
    this.isTyping = true;
    const chars = Array.from(say.text);
    let i = 0;
    const tick = () => {
      if (this.destroyed) return;
      i += 2;
      if (i >= chars.length) {
        if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
        this.isTyping = false;
        setRichHtml(this.textEl, this.currentSayHtml.replace(/\n/g, '<br>'));
        this.textEl.style.whiteSpace = '';
        this.hintEl.style.visibility = 'visible';
        this.scheduleAuto();
        return;
      }
      this.textEl.textContent = chars.slice(0, i).join('');
      this.textEl.style.whiteSpace = 'pre-wrap';
    };
    this.textEl.style.whiteSpace = 'pre-wrap';
    this.typeTimer = window.setInterval(tick, 26);
    tick();
  }

  private finishTyping() {
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.isTyping = false;
    this.textEl.style.whiteSpace = '';
    setRichHtml(this.textEl, this.currentSayHtml.replace(/\n/g, '<br>'));
    this.hintEl.style.visibility = 'visible';
    this.scheduleAuto();
  }

  advance() {
    this.clearAutoTimer();
    if (this.isTyping) { this.finishTyping(); return; }
    if (this.advancing) { this.skipGen++; return; }
    if (this.backlogOverlay.hidden === false || this.jumpOverlay.hidden === false) return;
    if (this.position < this.sayIndices.length - 1) this.seekPosition(this.position + 1, false);
    else {
      this.toast('已播放完本篇剧情');
      setTimeout(() => { if (!this.destroyed) this.toast(''); }, 2200);
    }
  }

  stepPrev() {
    this.clearAutoTimer();
    if (this.position > 0) this.seekPosition(this.position - 1, true);
  }

  seekPosition(nextPos: number, instant: boolean) {
    if (!this.script || !this.sayIndices.length) return Promise.resolve();
    const clamped = Math.max(0, Math.min(this.sayIndices.length - 1, nextPos));
    const token = ++this.runToken;
    this.skipGen++;
    this.clearAutoTimer();
    if (this.typeTimer) { clearInterval(this.typeTimer); this.typeTimer = null; }

    const targetStepIdx = this.sayIndices[clamped];
    const forward = instant ? targetStepIdx > this.cursor + 1 && false : targetStepIdx > this.cursor;
    this.advancing = true;
    this.statusEl.textContent = instant ? '回放状态…' : '播放中…';

    return (async () => {
      if (forward) {
        const lastStep = Math.max(this.position >= 0 ? this.sayIndices[this.position] : -1, this.cursor);
        for (let i = lastStep + 1; i <= targetStepIdx; i++) {
          if (token !== this.runToken || this.destroyed) return;
          const st = this.script!.steps[i];
          await this.applyStep(st, false, i === targetStepIdx);
        }
      } else {
        this.resetStageForReplay();
        for (let i = 0; i <= targetStepIdx; i++) {
          if (token !== this.runToken || this.destroyed) return;
          await this.applyStep(this.script!.steps[i], true, i === targetStepIdx);
        }
        await Promise.all([...this.charas.values()].map(e => e.ready.catch(() => {})));
        if (this.replayBgmKey) {
          this.applyBgm({ op: 'bgm', type: 'bgm', name: '', method: 'play', src: this.replayBgmKey, args: [], params: { volume: String(this.replayBgmVol), isLoop: 'true' } });
          this.replayBgmKey = null;
        }
      }
      if (token !== this.runToken || this.destroyed) return;
      this.position = clamped;
      this.cursor = targetStepIdx;
      this.savePos();
      this.statusEl.textContent = `第 ${clamped + 1} / ${this.sayIndices.length} 句`;
      const lastSay = this.script!.steps[targetStepIdx].say;
      if (lastSay) this.showSay({ ...this.script!.steps[targetStepIdx], say: lastSay }, instant && this.voiceAudio.paused ? false : false);
      if (instant) {
        // Re-apply final positions/scales now that async L2D textures & bounds are ready.
        for (const e of this.charas.values()) {
          this.placeEntry(e, e.x, e.y);
          const sign = (e as any).dir === 'left' ? -1 : 1;
          e.holder.scale.x = Math.abs(e.holder.scale.x) * sign;
          e.holder.alpha = e.baseAlpha;
        }
        // Instant rebuild leaves curtain at whatever state replay produced; ensure not stuck black if curtain never opened.
        if (this.curtainEl.style.opacity === '1' && !this.curtainExplicitClosed) this.setCurtain(0, false, true, 0);
      }
    })().catch(e => {
      if (token === this.runToken) this.fail(e);
    }).finally(() => {
      if (token === this.runToken) {
        this.advancing = false;
        this.statusEl.textContent = `第 ${clamped + 1} / ${this.sayIndices.length} 句`;
        if (this.autoMode && !this.isTyping) this.scheduleAuto();
      }
    });
  }

  private curtainExplicitClosed = false;

  private resetStageForReplay() {
    this.bgmAudio.pause();
    this.bgmState = null;
    this.voiceAudio.pause();
    for (const a of this.seAudios.values()) a.pause();
    this.curtainExplicitClosed = false;
    this.tweens.length = 0;
    // Hide all chara holders; replay commands will place & show them again.
    for (const e of this.charas.values()) {
      e.holder.visible = false;
      if (e.l2d) e.l2d.lipSyncEnabled = false;
    }
    for (const s of this.bgEntryMap.values()) s.visible = false;
    this.bgCurrent = null;
    // Remove transient chara instances not in pool? All are in pool or map and reused.
    this.charas.clear();
  }

  private setCurtain(opacity: number, white: boolean, instant: boolean, durSec = 1) {
    this.curtainLabel.style.display = opacity > 0.5 ? '' : 'none';
    if (opacity > 0.99) this.curtainLabel.style.display = 'none';
    this.curtainEl.style.backgroundColor = white ? '#ffffff' : '#000000';
    if (instant || durSec <= 0.02) {
      this.curtainEl.style.transition = 'none';
      this.curtainEl.style.opacity = String(opacity);
      // force reflow so transition setting takes effect next frame
      void this.curtainEl.offsetWidth;
      this.curtainEl.style.transition = '';
    } else {
      this.curtainEl.style.transition = `opacity ${durSec}s linear, background-color 0.15s`;
      this.curtainEl.style.opacity = String(opacity);
    }
  }

  private sleep(ms: number, instant: boolean): Promise<void> {
    if (instant || ms <= 0) return Promise.resolve();
    const startGen = this.skipGen;
    return new Promise(resolve => {
      const start = performance.now();
      const check = () => {
        if (this.destroyed || startGen !== this.skipGen || performance.now() - start >= ms) resolve();
        else setTimeout(check, 40);
      };
      check();
    });
  }

  private async applyStep(step: CompiledStep, instant: boolean, isTarget: boolean) {
    this.stepVoiceSrc = '';
    for (const cmd of step.cmds) {
      if (this.destroyed) return;
      if (cmd.op === 'voice' && cmd.method !== 'stop') {
        this.stepVoiceSrc = cmd.src || String(cmd.params?.src || '') || '';
        continue;
      }
      if (instant && (cmd.op === 'bgm' || cmd.op === 'se')) {
        this.queueAudioReplay(cmd);
        continue;
      }
      await this.applyCmd(cmd, instant);
    }
    if (!instant && !isTarget && this.stepVoiceSrc && this.voiceEnabled) {
      this.lastVoiceSrc = this.stepVoiceSrc;
      this.playVoiceKey(this.stepVoiceSrc, false);
    }
    if (!instant) {
      // Handle non-blocking says in intermediate steps (shouldn't happen for consecutive sayIndices, but guard).
      if (step.say && !isTarget) this.showSay(step, false);
    }
  }

  private replayBgmKey: string | null = null;
  private replayBgmVol = 1;

  private queueAudioReplay(cmd: CompiledCmd) {
    if (cmd.op === 'bgm') {
      if (cmd.method === 'play') {
        const src = cmd.src || this.script?.setup.bgm[cmd.name]?.src || '';
        if (src) { this.replayBgmKey = src; this.replayBgmVol = Number(cmd.params.volume || 1); }
      } else if (cmd.method === 'fadeOut' || cmd.method === 'stop') {
        this.replayBgmKey = null;
      }
    }
  }

  private async applyCmd(cmd: CompiledCmd, instant: boolean) {
    const p = cmd.params || {};
    const dur = Math.max(0, Number(p.duration) || 0);
    switch (cmd.op) {
      case 'delay':
        await this.sleep((Number(p.sec ?? cmd.args[0]) || 0) * 1000, instant);
        return;
      case 'curtain': {
        const mode = String(cmd.name || cmd.method || cmd.args[0] || 'open');
        const closing = mode === 'close' || mode === 'closed';
        const isNow = mode === 'closed' || mode === 'opened';
        this.curtainExplicitClosed = closing;
        const curtainDur = dur || (isNow ? 0 : 0.8);
        this.setCurtain(closing ? 1 : 0, p.white === 'true', instant || isNow, curtainDur);
        if (!instant && closing && !isNow) await this.sleep(curtainDur * 1000, instant);
        return;
      }
      case 'screen':
        if (cmd.name === 'window' || cmd.args.includes('window')) {
          if (cmd.method === 'hide') this.setDialogueVisible(false);
          else if (cmd.method === 'show') this.setDialogueVisible(true);
        }
        return;
      case 'bgm': this.applyBgm(cmd); return;
      case 'se': this.applySe(cmd); return;
      case 'voice':
        if (cmd.method === 'play') {
          const part = p.part || cmd.args[0] || '';
          const src = cmd.src || this.script?.setup.voiceByPart[part]?.src || '';
          this.stepVoiceSrc = src;
        } else if (cmd.method === 'stop') {
          this.voiceAudio.pause();
        }
        return;
      case 'bg': await this.applyBg(cmd, instant); return;
      case 'chara': await this.applyChara(cmd, instant); return;
      case 'unload': this.removeChara(cmd.name || cmd.args[0] || ''); return;
      case 'particle': this.applyParticle(cmd); return;
      default: return;
    }
  }

  // ---- Audio ----

  private applyBgm(cmd: CompiledCmd) {
    const src = cmd.src || this.script?.setup.bgm[cmd.name]?.src || '';
    if (cmd.method === 'play') {
      if (!src) return;
      if (this.bgmState?.key === src && !this.bgmAudio.paused) {
        if (cmd.params.volume != null) this.bgmLevel = Number(cmd.params.volume);
        this.bgmAudio.volume = Math.min(1, Math.max(0, this.bgmUserVol * this.bgmLevel));
        return;
      }
      this.bgmState = { key: src, volume: Number(cmd.params.volume ?? 1) };
      this.bgmLevel = this.bgmState.volume;
      this.bgmAudio.loop = cmd.params.isLoop !== 'false';
      this.resolveMedia('audio', src).then(({ url }) => {
        if (this.bgmState?.key !== src || this.destroyed) return;
        this.bgmAudio.src = url;
        this.bgmAudio.volume = this.bgmEnabled ? Math.min(1, this.bgmUserVol * this.bgmLevel) : 0;
        this.bgmAudio.play().catch(() => {});
      }).catch(() => {});
    } else if (cmd.method === 'transVolume') {
      const target = Number(cmd.params.volume ?? 1);
      const from = this.bgmLevel;
      if (this.bgmState) this.bgmState.volume = target;
      const start = performance.now(), durMs = Math.max(50, Number(cmd.params.duration || 1) * 1000);
      const stepFn = () => {
        if (this.destroyed || !this.bgmState) return;
        const t = Math.min(1, (performance.now() - start) / durMs);
        this.bgmLevel = from + (target - from) * t;
        this.bgmAudio.volume = this.bgmEnabled ? Math.min(1, this.bgmUserVol * this.bgmLevel) : 0;
        if (t < 1) requestAnimationFrame(stepFn);
      };
      stepFn();
    } else if (cmd.method === 'fadeOut' || cmd.method === 'stop') {
      const durMs = Math.max(50, Number(cmd.params.duration || 0) * 1000);
      const prevKey = this.bgmState?.key;
      if (durMs < 60 || cmd.method === 'stop') {
        this.bgmAudio.pause();
        if (!prevKey || this.bgmState?.key === prevKey) this.bgmState = null;
      } else {
        const from = this.bgmAudio.volume;
        const start = performance.now();
        const stepFn = () => {
          if (this.destroyed) return;
          const t = Math.min(1, (performance.now() - start) / durMs);
          this.bgmAudio.volume = Math.max(0, from * (1 - t));
          if (t < 1) requestAnimationFrame(stepFn);
          else { this.bgmAudio.pause(); if (this.bgmState?.key === prevKey) this.bgmState = null; }
        };
        stepFn();
      }
    }
  }

  private applySe(cmd: CompiledCmd) {
    const src = cmd.src || this.script?.setup.se[cmd.name]?.src || '';
    const ch = cmd.name || '_default';
    if (cmd.method === 'play' && src) {
      this.resolveMedia('audio', src).then(({ url }) => {
        if (this.destroyed) return;
        const a = new Audio(url);
        a.loop = cmd.params.isLoop === 'true';
        a.volume = 0.55;
        a.play().catch(() => {});
        this.seAudios.set(ch, a);
        if (!a.loop) a.addEventListener('ended', () => { if (this.seAudios.get(ch) === a) this.seAudios.delete(ch); });
      }).catch(() => {});
    } else if (cmd.method === 'stop' || cmd.method === 'fadeOut') {
      const targets = cmd.name ? [this.seAudios.get(ch)] : [...this.seAudios.values()];
      for (const a of targets) if (a) { a.pause(); }
      if (cmd.name) this.seAudios.delete(ch); else this.seAudios.clear();
    }
  }

  private playVoiceKey(key: string, force: boolean) {
    if (!this.voiceEnabled && !force) return;
    this.lastVoiceSrc = key;
    const seq = ++this.voiceSeq;
    this.resolveMedia('audio', key).then(({ url }) => {
      if (this.destroyed || seq !== this.voiceSeq) return;
      this.voiceAudio.src = url;
      this.voiceAudio.dataset.curKey = key;
      this.voiceAudio.volume = 1;
      this.voiceAudio.play().catch(() => {});
      if (this.autoMode) this.scheduleAuto();
    }).catch(() => {});
  }

  // ---- Backgrounds & CG ----

  private async applyBg(cmd: CompiledCmd, instant: boolean) {
    const p = cmd.params;
    const dur = Math.max(0, Number(p.duration) || 0);
    const name = cmd.name;
    const src = cmd.src || this.script?.setup.bg[name]?.src || (name && /\.(png|jpg|webp)$/i.test(name) ? name : '');
    if (cmd.method === 'unload' || cmd.method === 'remove') {
      if (this.bgCurrent) { this.bgCurrent.sprite.visible = false; this.bgCurrent = null; }
      return;
    }
    if (!src && !this.bgCurrent) return;
    const bgKey = src || this.bgCurrent!.src;
    let tex: PIXI.Texture;
    try { tex = await this.getTexture(bgKey); } catch { this.toast(`背景读取失败：${name}`); return; }
    if (!tex || this.destroyed) return;

    const targetColor = parseHexColor(p.color);
    const posParam = p.to || p.pos;
    const [px, py] = vec2(posParam, this.bgCurrent ? [this.bgCurrent.x, this.bgCurrent.y] : [0, 0]);
    const fallbackScale: [number, number] = this.bgCurrent ? [this.bgCurrent.scaleX * 100, this.bgCurrent.scaleY * 100] : [100, 100];
    const [sxRaw, syRaw] = vec2(p.to_scale || p.scale, fallbackScale);
    const sx = normScale(sxRaw), sy = normScale(syRaw);

    if (cmd.method === 'set' || !this.bgCurrent || (cmd.method === 'fadeIn' && !src && false)) {
      // New bg layer replaces previous background.
      for (const s of this.bgEntryMap.values()) s.visible = false;
      let sprite = this.bgEntryMap.get(bgKey);
      if (!sprite) {
        sprite = new PIXI.Sprite(tex);
        sprite.anchor.set(0.5, 0.5);
        this.bgEntryMap.set(bgKey, sprite);
      }
      sprite.texture = tex;
      sprite.visible = true;
      this.bgLayer.addChild(sprite);
      const targetX = sx, targetY = sy;
      sprite.position.set(STAGE_W / 2 + px, STAGE_H / 2 - py);
      sprite.scale.set(targetX, targetY);
      const alphaTarget = targetColor ? targetColor.alpha : 1;
      const fromAlpha = cmd.method === 'set' ? alphaTarget : 0;
      if (targetColor) sprite.tint = targetColor.tint;
      sprite.alpha = instant || cmd.method === 'set' ? alphaTarget : fromAlpha;
      this.bgCurrent = { src: bgKey, sprite, x: px, y: py, scaleX: sx, scaleY: sy, alpha: alphaTarget, tint: targetColor ? targetColor.tint : 0xffffff };
      if (!instant && cmd.method !== 'set' && fromAlpha !== alphaTarget) {
        this.addTween(dur || 1, p.easing, instant, pr => { sprite!.alpha = fromAlpha + (alphaTarget - fromAlpha) * pr; });
      }
      return;
    }

    const cur = this.bgCurrent;
    const sp = cur.sprite;
    const fromX = cur.x, fromY = cur.y;
    const fromSX = cur.scaleX, fromSY = cur.scaleY;
    const fromAlpha = cmd.method === 'fadeIn' ? 0 : sp.alpha, fromTint = Number(sp.tint) || 0xffffff;
    if (cmd.method === 'fadeIn') { sp.visible = true; sp.alpha = 0; }
    if (targetColor && cmd.method === 'transColor' && instant) sp.tint = targetColor.tint;
    this.addTween(dur, p.easing, instant, t => {
      if (cmd.method === 'move' || cmd.method === 'set') {
        cur.x = fromX + (px - fromX) * t; cur.y = fromY + (py - fromY) * t;
        sp.position.set(STAGE_W / 2 + cur.x, STAGE_H / 2 - cur.y);
        cur.scaleX = fromSX + (sx - fromSX) * t; cur.scaleY = fromSY + (sy - fromSY) * t;
        sp.scale.set(cur.scaleX, cur.scaleY);
      }
      if (targetColor) {
        sp.alpha = fromAlpha + (targetColor.alpha - fromAlpha) * t;
        sp.tint = lerpColor(fromTint, targetColor.tint, t);
      } else if (cmd.method === 'fadeOut' || cmd.method === 'fadeIn') {
        let toA = targetColor ? targetColor.alpha : 1;
        if (cmd.method === 'fadeOut') toA = 0;
        sp.alpha = fromAlpha + (toA - fromAlpha) * t;
      }
    }, () => {
      cur.scaleX = sx; cur.scaleY = sy;
      if (cmd.method === 'fadeOut') { sp.visible = false; }
    });
    if (cmd.method === 'quake') {
      const dx = Number(p.dx || 15), dy = Number(p.dy || 15);
      this.addTween(dur || 0.6, 'linear', instant, t => {
        const k = 1 - t;
        sp.position.set(STAGE_W / 2 + cur.x + Math.sin(t * 60) * dx * k, STAGE_H / 2 - cur.y + Math.cos(t * 52) * dy * k);
      }, () => { sp.position.set(STAGE_W / 2 + cur.x, STAGE_H / 2 - cur.y); });
    }
  }

  // ---- Characters (L2D & 2D cut-in) ----

  private removeChara(name: string) {
    const e = this.charas.get(name);
    if (!e) return;
    e.holder.visible = false;
    e.holder.removeFromParent();
    if (e.l2d) {
      e.l2d.holder.visible = false;
      e.l2d.lipSyncEnabled = false;
      this.l2dPool.set(e.src, e.l2d);
    }
    this.charas.delete(name);
  }

  private computeEntryScale(e: CharaEntry, scRaw: number): number {
    if (e.kind === 'l2d') {
      const nativeH = e.l2d && e.l2d.nativeH > 0 ? e.l2d.nativeH : 1100;
      return (BASE_L2D_PX / nativeH) * scRaw;
    }
    // Image chara scaleFactor is stored as a native-pixel multiplier (scale=100 -> 1.0).
    return scRaw || 0.001;
  }

  private placeEntry(e: CharaEntry, px: number, py: number) {
    e.x = px; e.y = py;
    e.holder.position.set(STAGE_W / 2 + px, STAGE_H / 2 - py);
    const sc = this.computeEntryScale(e, e.scaleFactor);
    e.holder.scale.set(((e as any).dir === 'left' ? -1 : 1) * sc, sc);
  }

  private async ensureChara(cmd: CompiledCmd): Promise<CharaEntry | null> {
    const name = cmd.name || cmd.args[0] || '';
    if (!name) return null;
    let entry = this.charas.get(name);
    const src = cmd.src || this.script?.setup.chara[name]?.src || '';
    if (!src) return null;

    if (entry && entry.src !== src) { this.removeChara(name); entry = undefined; }

    if (entry) {
      // Ensure on top if not already last child, and visible.
      this.charaLayer.addChild(entry.holder);
      entry.holder.visible = true;
      return entry;
    }
    const isL2d = src.endsWith('.prefab');
    if (isL2d) {
      const pooled = this.l2dPool.get(src);
      const l2d = pooled || new L2DInstance(this.charaLayer);
      this.l2dPool.delete(src);
      const holder = l2d.holder;
      this.charaLayer.addChild(holder);
      holder.visible = true;
      holder.alpha = 0;
      const ready: Promise<void> = l2d.display
        ? Promise.resolve()
        : l2d.init(this.assetRoot, { prefabKey: src }, 'NONE').then(() => {}).catch(err => {
            console.warn('L2D load failed', src, err);
            this.toast('Live2D 加载失败，尝试静态立绘…');
            this.fallbackStaticChara(this.charas.get(name) || null, cmd);
          });
      ready.catch(() => {});
      const created: CharaEntry = { name, kind: 'l2d', src, holder, l2d, ready, scaleFactor: 1.8, baseAlpha: 1, x: 0, y: -360, kuchipaku: false };
      this.charas.set(name, created);
      return created;
    }
    const holder = new PIXI.Container();
    this.charaLayer.addChild(holder);
    holder.visible = true;
    const created: CharaEntry = { name, kind: 'image', src, holder, ready: Promise.resolve(), scaleFactor: 1, baseAlpha: 1, x: 0, y: -200, kuchipaku: false };
    const ready = this.getTexture(src).then(tex => {
      if (this.destroyed || this.charas.get(name) !== created) return;
      const sprite = new PIXI.Sprite(tex);
      sprite.anchor.set(0.5, 0.5);
      holder.addChild(sprite);
      created.sprite = sprite;
      this.placeEntry(created, created.x, created.y);
    }).catch(err => { console.warn('chara img failed', src, err); });
    created.ready = ready;
    this.charas.set(name, created);
    return created;
  }

  private async fallbackStaticChara(entry: CharaEntry | null, cmd: CompiledCmd) {
    if (!entry) return;
    // Try to find a static unit_full matching character code as visual fallback.
    const m = entry.src.match(/unit_live2d_(\d{3})/);
    if (!m) return;
    const fallbackKey = `UnitIllust/unit_full/unit_full_${m[1]}001.png`;
    try {
      const tex = await this.getTexture(fallbackKey);
      if (this.destroyed) return;
      const holder = entry.holder;
      holder.removeChildren();
      const sp = new PIXI.Sprite(tex);
      sp.anchor.set(0.5, 0.5);
      holder.addChild(sp);
      holder.alpha = 1;
      holder.scale.set((1300 / (tex.height || 1300)) * (entry.scaleFactor / 1.8));
      void cmd;
    } catch { /* ignore */ }
  }

  private async applyChara(cmd: CompiledCmd, instant: boolean) {
    const p = cmd.params;
    const dur = Math.max(0, Number(p.duration) || 0);
    const method = cmd.method || 'set';
    if (method === 'unload' || method === 'delete') { this.removeChara(cmd.name); return; }

    if (['setParam', 'addParam', 'mulParam', 'unsetParam'].includes(method)) {
      const entry = await this.ensureChara(cmd);
      if (entry?.l2d) {
        await entry.ready.catch(() => {});
        entry.l2d?.paramMethod(method, p);
      }
      return;
    }

    if (method === 'emotion') {
      const entry = await this.ensureChara(cmd);
      this.spawnEmotion(entry, p.type || cmd.args[1] || 'bright');
      return;
    }

    const entry = await this.ensureChara(cmd);
    if (!entry) return;

    const color = parseHexColor(p.color);
    if (p.scale) {
      const [s0] = vec2(p.scale, [entry.kind === 'l2d' ? 1.8 : 100, 1]);
      entry.scaleFactor = entry.kind === 'l2d' ? (s0 || 1) : normScale(s0);
    }

    if (method === 'set') {
      if (p.align !== 'standby') {
        const [px, py] = vec2(p.pos, [entry.x, entry.y]);
        this.placeEntry(entry, px, py);
      }
      if (p.dir === 'left' || p.dir === 'right') {
        (entry as any).dir = p.dir;
        const s = Math.abs(entry.holder.scale.y);
        entry.holder.scale.x = p.dir === 'left' ? -s : s;
      }
      if (!color && entry.holder.alpha < 0.01) { entry.holder.alpha = 1; }
      if (color) {
        entry.holder.alpha = color.alpha;
        if (entry.l2d) entry.l2d.holder.alpha = color.alpha;
        if (entry.sprite) entry.sprite.tint = color.tint;
      }
      entry.baseAlpha = entry.holder.alpha;
      if (p.expression && entry.l2d) {
        await entry.ready.catch(() => {});
        entry.l2d?.setExpression(Number(p.expression));
      }
      if (p.kuchipaku !== undefined && entry.l2d) {
        entry.l2d.lipSyncEnabled = p.kuchipaku === 'true';
        entry.kuchipaku = entry.l2d.lipSyncEnabled;
      }
      if (p.eye_blink !== undefined && entry.l2d) {
        const blink = p.eye_blink !== 'true';
        entry.l2d.paramOverrides.set('ParamEyeLOpen', blink ? 0 : 1);
      }
      return;
    }

    const fromAlpha = entry.holder.alpha;
    const [tx, ty] = p.to ? vec2(p.to) : [entry.x, entry.y];
    const fromX = entry.x, fromY = entry.y;

    if (method === 'fadeIn') {
      const targetAlpha = color ? color.alpha : 1;
      entry.holder.alpha = 0;
      entry.baseAlpha = targetAlpha;
      this.addTween(dur, p.easing, instant, t => {
        entry.holder.alpha = targetAlpha * t;
        if (p.to) this.placeEntry(entry, tx * t + fromX * (1 - t), ty * t + fromY * (1 - t));
      });
      return;
    }
    if (method === 'fadeOut') {
      const toA = 0;
      this.addTween(dur, p.easing, instant, t => { entry.holder.alpha = fromAlpha + (toA - fromAlpha) * t; }, () => { if (toA === 0) entry.holder.visible = false; });
      if (!instant && dur > 0.05) await this.sleep(Math.min(dur * 1000, 600), false);
      return;
    }
    if (method === 'move') {
      const sfFrom = entry.scaleFactor;
      const hasToScale = Boolean(p.to_scale) && p.with_scale !== 'false';
      const sxRaw = hasToScale ? Number(String(p.to_scale).split(',')[0]) : sfFrom;
      const targetSf = entry.kind === 'l2d' ? (sxRaw || 0.001) : normScale(sxRaw);
      this.addTween(dur, p.easing, instant, t => {
        if (hasToScale) entry.scaleFactor = sfFrom + (targetSf - sfFrom) * t;
        this.placeEntry(entry, fromX + (tx - fromX) * t, fromY + (ty - fromY) * t);
      });
      return;
    }
    if (method === 'transColor' && color) {
      const fromTint = entry.sprite ? (Number(entry.sprite.tint) || 0xffffff) : 0xffffff;
      this.addTween(dur, p.easing, instant, t => {
        entry.holder.alpha = fromAlpha + (color.alpha - fromAlpha) * t;
        if (entry.sprite) entry.sprite.tint = lerpColor(fromTint, color.tint, t);
      });
      return;
    }
    if (method === 'jump') {
      const h = Number(p.height || 90) * 0.7;
      this.addTween(dur || 0.5, 'linear', instant, t => {
        entry.holder.position.y = STAGE_H / 2 - entry.y - Math.sin(Math.PI * t) * h;
      });
      return;
    }
    if (method === 'quake') {
      const dx = Number(p.dx || 18), dy = Number(p.dy || 8);
      this.addTween(dur || 0.6, 'linear', instant, t => {
        const k = 1 - t;
        entry.holder.position.x = STAGE_W / 2 + entry.x + Math.sin(t * 70) * dx * k;
        entry.holder.position.y = STAGE_H / 2 - entry.y + Math.cos(t * 60) * dy * k;
      }, () => { entry.holder.position.set(STAGE_W / 2 + entry.x, STAGE_H / 2 - entry.y); });
      return;
    }
  }

  private spawnEmotion(entry: CharaEntry | null, type: string) {
    const key = (type || 'bright').toLowerCase().replace(/[^a-z]/g, '');
    const icon = EMOTION_MAP[key] || '✨';
    const node = el('div', 'sp-emotion', icon);
    const px = entry ? entry.x : 0;
    const py = entry ? entry.y - 260 : -100;
    node.style.left = `${((STAGE_W / 2 + px) / STAGE_W) * 100}%`;
    node.style.top = `${((STAGE_H / 2 - py) / STAGE_H) * 100}%`;
    this.emotionLayer.append(node);
    setTimeout(() => node.remove(), 2600);
  }

  private applyParticle(cmd: CompiledCmd) {
    const p = cmd.params;
    if (cmd.method === 'set' || cmd.method === 'play' || cmd.method === 'add') {
      this.spawnEmotion(null, p.type || 'bright');
    }
  }

  // ---- Modals & lifecycle ----

  private showBacklog() {
    this.jumpOverlay.hidden = true;
    this.backlogOverlay.hidden = !this.backlogOverlay.hidden;
    this.backlogListEl.scrollTop = this.backlogListEl.scrollHeight;
  }

  private renderJumpList() {
    const q = this.jumpFilter.value.trim().toLowerCase();
    this.jumpListEl.replaceChildren();
    let shown = 0;
    this.sayIndices.forEach((stepIdx, i) => {
      const say = this.script!.steps[stepIdx].say!;
      const line = `${i + 1}. ${say.name ? `[${say.name}] ` : ''}${say.text.replace(/\s+/g, ' ')}`;
      if (q && !line.toLowerCase().includes(q)) return;
      if (++shown > 500) return;
      const cls = i === this.position ? 'sp-jump-item active' : 'sp-jump-item';
      const b = el('button', cls, line.slice(0, 110));
      b.type = 'button';
      b.addEventListener('click', () => {
        this.jumpOverlay.hidden = true;
        this.seekPosition(i, true);
      }, { signal: this.events.signal });
      this.jumpListEl.append(b);
    });
    if (!shown) this.jumpListEl.append(el('p', 'note', '没有匹配的台词'));
  }

  fail(error: Error) {
    console.error('[siprj player]', error);
    try { (this.options as { onError?: (e: Error) => void }).onError?.(error); } catch { /* ignore */ }
    if (!this.curtainLabel) return;
    this.curtainEl.style.opacity = '1';
    this.curtainLabel.style.display = '';
    this.curtainLabel.textContent = `播放出错：${error.message}`;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    ++this.runToken;
    this.events.abort();
    this.clearAutoTimer();
    if (this.typeTimer) clearInterval(this.typeTimer);
    cancelAnimationFrame(this.rafId);
    try { this.voiceAudio.pause(); this.voiceAudio.removeAttribute('src'); this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    for (const a of this.seAudios.values()) { try { a.pause(); } catch { /* ignore */ } }
    this.seAudios.clear();
    for (const l2d of this.l2dPool.values()) l2d.destroy();
    this.l2dPool.clear();
    for (const e of this.charas.values()) e.l2d?.destroy();
    this.charas.clear();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.controls.destroy();
    this.host.replaceChildren();
  }
}
