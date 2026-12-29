import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { assetUrl } from './player.ts';

export interface StoryPortraitSlot {
  slot: string;
  image: string;
  pos: string;
  scale: number;
  flip: boolean;
}

export interface StoryStepEffect {
  type: string;
  target?: string;
}

export interface StoryStep {
  index: number;
  sourceId?: number;
  speaker: string;
  text: string;
  bg: string;
  cg: string;
  anim: string;
  bgm: string;
  portraits: StoryPortraitSlot[];
  sfx: string[];
  effects: StoryStepEffect[];
}

export interface StoryData {
  id?: string;
  title?: string;
  category?: string;
  anims?: Record<string, { frames: string[]; fps: number }>;
  steps: StoryStep[];
}

export interface StoryPlayerOptions {
  asset?: (file: string) => string;
  assetRoot?: string;
  positionKey?: string;
  onError?: (e: Error) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class DokyuseiStoryPlayer {
  host: HTMLElement;
  options: StoryPlayerOptions;
  assetRoot = 'library/';
  root: HTMLDivElement;
  stage: HTMLDivElement;
  frame: HTMLDivElement;
  bgImg: HTMLImageElement;
  cgImg: HTMLImageElement;
  portraitsLayer: HTMLDivElement;
  overlayFx: HTMLDivElement;
  hudEl: HTMLDivElement;
  nameEl: HTMLDivElement;
  textEl: HTMLDivElement;
  hintEl: HTMLDivElement;
  toolbar: HTMLDivElement;
  autoBtn: HTMLButtonElement;
  muteBtn: HTMLButtonElement;
  backlogBtn: HTMLButtonElement;
  uiBtn: HTMLButtonElement;
  slider: HTMLInputElement;
  posLabel: HTMLSpanElement;
  backlogPanel: HTMLDivElement | null = null;
  controls: StoryControls;

  bgmAudio: HTMLAudioElement;
  currentBgm = '';
  curBg = '';
  curCgSrc = '';
  curAnimKey = '';
  curSpeaker = '';
  curText = '';
  animTimer: number | null = null;
  animFrameIdx = 0;
  autoMode = false;
  autoTimer: number | null = null;
  uiHidden = false;
  muted = false;
  destroyed = false;
  events = new AbortController();
  timers = new Set<number>();
  activeSfx = new Set<HTMLAudioElement>();
  imgCache = new Map<string, HTMLImageElement>();
  slotImgs = new Map<string, HTMLImageElement>();

  data: StoryData = { steps: [] };
  steps: StoryStep[] = [];
  anims: Record<string, { frames: string[]; fps: number }> = {};
  index = 0;

  constructor(host: HTMLElement, options: StoryPlayerOptions = {}) {
    this.host = host;
    this.options = options || {};
    this.assetRoot = options?.assetRoot || 'library/';

    this.root = el('div', 'dk-adv');
    this.stage = el('div', 'dk-adv-stage');
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'button');
    this.stage.setAttribute('aria-label', '点击推进剧情');
    this.frame = el('div', 'dk-adv-frame');

    this.bgImg = el('img', 'dk-adv-bg');
    this.bgImg.alt = '背景';
    this.cgImg = el('img', 'dk-adv-cg');
    this.cgImg.alt = 'CG';
    this.portraitsLayer = el('div', 'dk-adv-portraits');
    this.overlayFx = el('div', 'dk-adv-fx');
    this.hudEl = el('div', 'dk-adv-hud', '准备就绪');

    this.nameEl = el('div', 'dk-adv-speaker');
    this.textEl = el('div', 'dk-adv-text');
    this.hintEl = el('div', 'dk-adv-hint', '点击继续 ▸');
    const dlg = el('div', 'dk-adv-dialogue');
    dlg.append(this.nameEl, this.textEl, this.hintEl);

    this.frame.append(this.bgImg, this.cgImg, this.portraitsLayer, this.overlayFx, this.hudEl, dlg);
    this.stage.append(this.frame);
    this.stage.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.backlogPanel) return;
      this.next();
    }, { signal: this.events.signal });

    this.toolbar = el('div', 'dk-adv-toolbar');
    this.autoBtn = el('button', 'secondary-button', '自动播放');
    this.autoBtn.type = 'button';
    this.autoBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleAuto(); }, { signal: this.events.signal });
    this.muteBtn = el('button', 'secondary-button', '静音');
    this.muteBtn.type = 'button';
    this.muteBtn.setAttribute('aria-pressed', 'false');
    this.muteBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleMute(); }, { signal: this.events.signal });
    this.backlogBtn = el('button', 'secondary-button', '台词记录');
    this.backlogBtn.type = 'button';
    this.backlogBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleBacklog(); }, { signal: this.events.signal });
    this.uiBtn = el('button', 'secondary-button', '隐藏界面');
    this.uiBtn.type = 'button';
    this.uiBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleUi(); }, { signal: this.events.signal });
    this.slider = el('input', 'dk-adv-slider');
    this.slider.type = 'range';
    this.slider.min = '0';
    this.slider.max = '0';
    this.slider.value = '0';
    this.slider.setAttribute('aria-label', '剧情进度');
    this.slider.addEventListener('input', (e) => {
      e.stopPropagation();
      this.go(Number(this.slider.value), { effects: false });
    }, { signal: this.events.signal });
    this.posLabel = el('span', 'dk-adv-pos', '0 / 0');
    this.toolbar.append(this.autoBtn, this.muteBtn, this.backlogBtn, this.uiBtn, this.slider, this.posLabel);

    this.controls = new StoryControls(this.root, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { onError: (err) => this.options?.onError?.(err) });
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;

    this.root.append(this.stage, this.toolbar, this.controls.element);
    this.host.replaceChildren(this.root);

    this.bgmAudio = document.createElement('audio');
    this.bgmAudio.className = 'dk-bgm-audio';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.35;
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.style.display = 'none';
    this.root.append(this.bgmAudio);

    document.addEventListener('keydown', (ev) => {
      if (this.destroyed) return;
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (ev.key === 'ArrowRight' || (ev.key === ' ' && tag !== 'BUTTON')) { ev.preventDefault(); this.next(); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); this.previous(); }
      else if (ev.key === 'Escape' && this.backlogPanel) this.toggleBacklog(false);
    }, { signal: this.events.signal });

    (globalThis as Record<string, unknown>).__dokyuseiStory = this;
  }

  url(rel: string): string {
    return assetUrl(this.assetRoot, rel);
  }

  private preloadImage(rel: string): HTMLImageElement | null {
    if (!rel) return null;
    const url = this.url(rel);
    let img = this.imgCache.get(url);
    if (!img) {
      img = new Image();
      img.decoding = 'sync';
      img.src = url;
      this.imgCache.set(url, img);
    }
    return img;
  }

  async load(data: StoryData): Promise<void> {
    this.data = data || { steps: [] };
    this.steps = Array.isArray(this.data.steps) ? this.data.steps : [];
    this.anims = this.data.anims || {};
    this.slider.max = String(Math.max(0, this.steps.length - 1));

    // Render step 0 synchronously so early go(i) calls are never overwritten.
    this.go(0, { effects: false });

    // Warm upcoming images in the background for smooth paging (no reset at end).
    const warm = new Set<string>();
    for (const st of this.steps.slice(0, 30)) {
      if (st.bg) warm.add(st.bg);
      if (st.cg) warm.add(st.cg);
      for (const p of st.portraits || []) if (p.image) warm.add(p.image);
      if (st.anim && this.anims[st.anim]) for (const f of this.anims[st.anim].frames) warm.add(f);
    }
    for (const rel of warm) this.preloadImage(rel);
  }

  fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    const p = el('p', 'dk-adv-error', `剧情加载失败：${msg}`);
    p.setAttribute('role', 'alert');
    this.host.replaceChildren(p);
  }

  next(): void {
    if (this.index < this.steps.length - 1) this.go(this.index + 1, { effects: true });
    else { this.hintEl.textContent = 'END · 已播完'; this.stopAuto(); }
  }

  previous(): void {
    if (this.index > 0) this.go(this.index - 1, { effects: false });
  }

  restart(): void {
    this.stopAuto();
    this.go(0, { effects: false });
  }

  go(i: number, opts: { effects?: boolean } = {}): void {
    if (!this.steps.length) return;
    const target = Math.max(0, Math.min(this.steps.length - 1, Math.floor(i) || 0));
    this.index = target;
    const st = this.steps[target];
    this.slider.value = String(target);
    this.posLabel.textContent = `${target + 1} / ${this.steps.length}`;
    this.hintEl.textContent = target === this.steps.length - 1 ? 'END · 点击重播' : '点击继续 ▸';
    if (target === this.steps.length - 1 && this.autoMode) this.stopAuto();

    // Background
    if (st.bg !== this.curBg) {
      this.curBg = st.bg;
      if (st.bg) { this.bgImg.src = this.url(st.bg); this.bgImg.style.opacity = '1'; }
      else { this.bgImg.removeAttribute('src'); this.bgImg.style.opacity = '0'; }
    }

    // CG + frame animation
    const anim = st.anim && this.anims[st.anim] ? st.anim : '';
    if (anim !== this.curAnimKey) {
      this.curAnimKey = anim;
      this.stopAnimTimer();
      if (anim) {
        const a = this.anims[anim];
        this.animFrameIdx = 0;
        this.curCgSrc = a.frames[0];
        for (const f of a.frames) this.preloadImage(f);
        const first = this.preloadImage(a.frames[0]);
        if (first) this.cgImg.src = first.src;
        this.cgImg.style.display = 'block';
        const intervalMs = Math.max(30, Math.round(1000 / Math.max(4, Math.min(30, a.fps || 12))));
        this.animTimer = window.setInterval(() => {
          if (this.destroyed) { this.stopAnimTimer(); return; }
          this.animFrameIdx = (this.animFrameIdx + 1) % a.frames.length;
          const frameRel = a.frames[this.animFrameIdx];
          const img = this.preloadImage(frameRel);
          if (img) { this.cgImg.src = img.src; this.curCgSrc = frameRel; this.cgImg.style.opacity = '1'; }
        }, intervalMs);
      } else {
        this.curCgSrc = '';
      }
    }
    if (anim) {
      this.cgImg.style.display = 'block';
      this.cgImg.style.opacity = '1';
    } else {
      const c = st.cg || '';
      if (c !== this.curCgSrc) {
        this.curCgSrc = c;
        if (c) {
          const im = this.preloadImage(c);
          this.cgImg.src = im ? im.src : this.url(c);
          this.cgImg.style.display = 'block';
          this.cgImg.style.opacity = '1';
        } else {
          this.cgImg.style.opacity = '0';
          this.cgImg.style.display = 'none';
        }
      } else if (c) {
        this.cgImg.style.display = 'block';
        this.cgImg.style.opacity = '1';
      } else {
        this.cgImg.style.opacity = '0';
        this.cgImg.style.display = 'none';
      }
    }

    // Portraits (keyed by pos+slot so multi-slot doesn't churn DOM)
    const nextKeys = new Set<string>();
    const count = st.portraits.length;
    const singles = count === 1;
    const placedCenters = new Set<number>();
    for (let idx = 0; idx < count; idx++) {
      const p = st.portraits[idx];
      const key = `${p.slot}|${p.pos}|${idx}`;
      nextKeys.add(key);
      let im = this.slotImgs.get(key);
      if (!im) {
        im = el('img', 'dk-adv-portrait');
        im.alt = `立绘 ${p.pos}`;
        this.slotImgs.set(key, im);
        this.portraitsLayer.append(im);
      }
      im.style.display = 'block';
      if (im.getAttribute('data-rel') !== p.image) {
        im.setAttribute('data-rel', p.image);
        const cached = this.preloadImage(p.image);
        im.src = cached ? cached.src : this.url(p.image);
      }
      const scale = Number(p.scale) > 0 ? Number(p.scale) : 1;
      const hPct = (singles ? 70 : count === 2 ? 54 : 45) * scale;
      const flipCss = p.flip ? 'scaleX(-1) ' : '';
      // Cutin boxes are 1024x1024 with the character centered horizontally;
      // centering the box centers the character on screen.
      let centerPct: number;
      if (count === 1) centerPct = p.pos === 'LEFT' ? 35 : p.pos === 'RIGHT' ? 65 : 50;
      else if (count === 2) {
        const slotCenter = p.pos === 'LEFT' ? 27 : p.pos === 'RIGHT' ? 73 : (idx === 0 ? 27 : 73);
        centerPct = slotCenter;
        if (placedCenters.has(centerPct)) centerPct = centerPct < 50 ? 73 : 27;
      } else {
        const preferred = p.pos === 'LEFT' ? 20 : p.pos === 'RIGHT' ? 80 : 50;
        const candidates = [preferred, 20, 50, 80].filter(c => !placedCenters.has(c));
        centerPct = candidates[0] || 50;
      }
      placedCenters.add(centerPct);
      im.style.height = `${Math.min(110, hPct).toFixed(1)}%`;
      im.style.left = `${centerPct}%`;
      im.style.right = 'auto';
      im.style.transform = `${flipCss}translateX(-50%)`.trim();
    }
    for (const [key, im] of this.slotImgs) {
      if (!nextKeys.has(key)) { im.remove(); this.slotImgs.delete(key); }
    }

    // Text
    if (st.speaker !== this.curSpeaker) {
      this.curSpeaker = st.speaker || '';
      this.nameEl.textContent = this.curSpeaker;
      this.nameEl.style.display = this.curSpeaker ? 'block' : 'none';
    }
    if (st.text !== this.curText) {
      this.curText = st.text || '';
      this.textEl.textContent = this.curText;
    }

    // BGM state (applies on any navigation so returning lands on right music)
    if (st.bgm !== this.currentBgm) {
      this.currentBgm = st.bgm;
      this.bgmAudio.volume = this.muted ? 0 : 0.35;
      if (st.bgm) {
        this.bgmAudio.src = this.url(st.bgm);
        if (!this.muted) this.bgmAudio.play().catch(() => {});
      } else {
        this.bgmAudio.pause();
        this.bgmAudio.removeAttribute('src');
      }
    }
    let hudText = '';
    if (st.bgm) hudText = '♪ BGM 播放中';
    else if (st.cg || st.anim) hudText = 'CG 鉴赏';
    this.hudEl.textContent = hudText;

    if (opts.effects !== false) {
      for (const se of st.sfx || []) this.playSe(se);
      for (const ef of st.effects || []) this.playEffect(ef.type, ef.target);
    }
  }

  private playSe(rel: string): void {
    if (this.muted || !rel) return;
    try {
      const a = new Audio(this.url(rel));
      a.volume = 0.5;
      this.activeSfx.add(a);
      a.addEventListener('ended', () => this.activeSfx.delete(a), { once: true });
      a.addEventListener('error', () => this.activeSfx.delete(a), { once: true });
      a.play().catch(() => this.activeSfx.delete(a));
    } catch { /* ignore */ }
  }

  private playEffect(type: string, target?: string): void {
    const clsMap: Record<string, string> = {
      shake: 'dk-fx-shake', amaze: 'dk-fx-amaze', roll: 'dk-fx-roll',
      'flash-white': 'dk-fx-flash-white', 'flash-black': 'dk-fx-flash-black',
      'fade-out': 'dk-fx-fade-out', 'fade-in': 'dk-fx-fade-in',
    };
    const cls = clsMap[type];
    if (!cls) return;
    const t = String(target || '').toUpperCase();
    const onStage = type.startsWith('flash') || type.startsWith('fade') || type === 'roll';
    let targetEl: HTMLElement = this.portraitsLayer;
    if (onStage) targetEl = this.frame;
    else if (t) {
      const firstVisible = Array.from(this.slotImgs.values()).find(im => im.style.left !== 'auto' || im.style.right !== 'auto');
      targetEl = firstVisible || this.portraitsLayer;
    }
    targetEl.classList.remove(cls);
    // Force reflow so repeated effect retriggers
    void targetEl.offsetWidth;
    targetEl.classList.add(cls);
    const tid = window.setTimeout(() => {
      targetEl.classList.remove(cls);
      this.timers.delete(tid);
    }, 900);
    this.timers.add(tid);
  }

  toggleAuto(): void {
    if (this.autoMode) this.stopAuto();
    else {
      this.autoMode = true;
      this.autoBtn.classList.add('active');
      this.autoBtn.textContent = '停止自动';
      const tick = () => {
        if (!this.autoMode || this.destroyed) return;
        const len = (this.curText || '').length;
        const wait = Math.min(7000, Math.max(2200, 1500 + len * 65));
        const tid = window.setTimeout(() => {
          this.timers.delete(tid);
          if (!this.autoMode || this.destroyed) return;
          if (this.index < this.steps.length - 1) { this.next(); tick(); }
          else this.stopAuto();
        }, wait);
        this.timers.add(tid);
      };
      tick();
    }
  }

  private stopAuto(): void {
    this.autoMode = false;
    this.autoBtn.classList.remove('active');
    this.autoBtn.textContent = '自动播放';
  }

  toggleMute(): void {
    this.muted = !this.muted;
    this.bgmAudio.muted = this.muted;
    this.bgmAudio.volume = this.muted ? 0 : 0.35;
    if (this.muted) {
      for (const a of this.activeSfx) { try { a.pause(); } catch { /* ignore */ } }
      this.activeSfx.clear();
    }
    this.muteBtn.classList.toggle('active', this.muted);
    this.muteBtn.setAttribute('aria-pressed', String(this.muted));
    this.muteBtn.textContent = this.muted ? '取消静音' : '静音';
  }

  toggleBacklog(force?: boolean): void {
    const open = force !== undefined ? force : this.backlogPanel === null;
    if (!open) { this.backlogPanel?.remove(); this.backlogPanel = null; return; }
    if (this.backlogPanel) return;
    const panel = el('div', 'dk-adv-backlog');
    panel.addEventListener('click', (e) => { e.stopPropagation(); if (e.target === panel) this.toggleBacklog(false); }, { signal: this.events.signal });
    const box = el('div', 'dk-adv-backlog-box');
    const head = el('div', 'dk-adv-backlog-head', `台词记录（0–${this.index + 1}）`);
    const closeBtn = el('button', 'secondary-button', '关闭');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleBacklog(false); }, { signal: this.events.signal });
    head.append(closeBtn);
    const list = el('div', 'dk-adv-backlog-list');
    for (let i = 0; i <= this.index && i < this.steps.length; i++) {
      const st = this.steps[i];
      if (!st.text) continue;
      const item = el('div', 'dk-adv-backlog-item');
      item.append(el('strong', '', st.speaker || '旁白'), el('p', '', st.text));
      list.append(item);
    }
    box.append(head, list);
    panel.append(box);
    this.root.append(panel);
    this.backlogPanel = panel;
    list.scrollTop = list.scrollHeight;
  }

  toggleUi(): void {
    this.uiHidden = !this.uiHidden;
    this.root.classList.toggle('dk-ui-hidden', this.uiHidden);
    this.uiBtn.textContent = this.uiHidden ? '显示界面' : '隐藏界面';
  }

  private stopAnimTimer(): void {
    if (this.animTimer !== null) { clearInterval(this.animTimer); this.animTimer = null; }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopAuto();
    this.stopAnimTimer();
    this.events.abort();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const a of this.activeSfx) { try { a.pause(); } catch { /* ignore */ } }
    this.activeSfx.clear();
    try { this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    for (const im of this.slotImgs.values()) im.remove();
    this.slotImgs.clear();
    this.controls.destroy();
    if ((globalThis as Record<string, unknown>).__dokyuseiStory === this) {
      (globalThis as Record<string, unknown>).__dokyuseiStory = undefined;
    }
  }
}
