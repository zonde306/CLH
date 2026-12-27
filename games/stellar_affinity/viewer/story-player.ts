import { StoryControls } from '../../../app/viewer/story-controls.ts';
import * as PIXI from 'pixi.js';
import { Physics } from '@esotericsoftware/spine-core';
import { makeMediaResolver, loadSpineAsset, createSpine, assetUrl } from './spine-common.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface StageState {
  bg: string;
  video: string;
  music: string;
  c1: any | null;
  c2: any | null;
}

interface SpineSlotRender {
  app: any;
  spine: any;
  id: string;
  anim: string;
  face: string;
  canvas: HTMLCanvasElement;
}

const nonEmpty = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function isSpineChar(id: string): boolean {
  return /^h0\d{4}$/i.test(id);
}

export class StellarStoryPlayer {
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
  videoWrap: HTMLElement;
  videoEl: HTMLVideoElement;
  videoStill: HTMLImageElement;
  videoBadge: HTMLElement;
  actorLayers: Record<'c1' | 'c2', HTMLElement>;
  dialogue: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  branchBox: HTMLElement;
  controls: StoryControls;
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

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;

  data: any = null;
  lines: any[] = [];
  states: StageState[] = [];
  orderToIndex = new Map<number, number>();
  position = -1;
  autoPlay = false;
  skipMode = false;
  voiceEnabled = true;
  bgmEnabled = true;
  lang: 'ja' | 'zh' = 'ja';
  cleanMode = false;
  currentBg = '';
  currentVideo = '';
  currentMusic = '';
  currentFaceCache: Record<'c1' | 'c2', string> = { c1: '', c2: '' };
  currentAnimCache: Record<'c1' | 'c2', string> = { c1: '', c2: '' };
  currentCharCache: Record<'c1' | 'c2', string> = { c1: '', c2: '' };
  spineSlots: Record<'c1' | 'c2', SpineSlotRender | null> = { c1: null, c2: null };
  npcImgs: Record<'c1' | 'c2', HTMLImageElement | null> = { c1: null, c2: null };

  voiceSeq = 0;
  bgSeq = 0;
  videoSeq = 0;
  slotSeq: Record<'c1' | 'c2', number> = { c1: 0, c2: 0 };
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  seAudios: HTMLAudioElement[] = [];
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    this.root = node('div', 'sa-reader-root');
    this.root.dataset.engine = 'stellar-affinity';
    this.root.dataset.position = '-1';
    this.stage = node('div', 'sa-stage');
    this.stage.tabIndex = 0;

    this.bgImg = node('img', 'sa-bg-img');
    this.bgImg.alt = '剧情背景';
    this.stage.append(this.bgImg);

    this.actorLayers = { c1: node('div', 'sa-actor-layer sa-actor-c1'), c2: node('div', 'sa-actor-layer sa-actor-c2') };
    this.stage.append(this.actorLayers.c1, this.actorLayers.c2);

    this.videoWrap = node('div', 'sa-video-layer');
    this.videoWrap.hidden = true;
    this.videoEl = node('video', 'sa-video-el');
    this.videoEl.controls = true;
    this.videoEl.playsInline = true;
    this.videoEl.loop = true;
    this.videoStill = node('img', 'sa-video-still');
    this.videoStill.hidden = true;
    this.videoBadge = node('div', 'sa-video-badge', '动态 CG');
    this.videoWrap.append(this.videoEl, this.videoStill, this.videoBadge);
    this.stage.append(this.videoWrap);

    const clickHint = node('button', 'sa-stage-advance', '▾');
    clickHint.type = 'button';
    clickHint.title = '下一句';
    clickHint.setAttribute('aria-label', '下一句');
    this.stage.append(clickHint);

    this.dialogue = node('div', 'sa-dialogue');
    const dlgHead = node('div', 'sa-dialogue-head');
    this.speakerEl = node('div', 'sa-speaker', '');
    this.replayVoiceBtn = node('button', 'sa-voice-replay', '🔊 重播语音');
    this.replayVoiceBtn.type = 'button';
    this.replayVoiceBtn.hidden = true;
    this.replayVoiceBtn.addEventListener('click', e => {
      e.stopPropagation();
      const line = this.lines[this.position];
      if (line?.voice) this.playVoice(line.voice, true);
    });
    this.posEl = node('span', 'sa-position', '0 / 0');
    dlgHead.append(this.speakerEl, this.replayVoiceBtn, this.posEl);

    this.textEl = node('div', 'sa-text', '…');
    this.branchBox = node('div', 'sa-branches');
    this.branchBox.hidden = true;

    const bar = node('div', 'sa-bar');
    const mkBtn = (cls: string, label: string, fn: () => void) => {
      const b = node('button', `secondary-button ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(); });
      bar.append(b);
      return b;
    };
    this.autoButton = mkBtn('sa-btn-auto', '自动', () => this.toggleAuto());
    this.skipButton = mkBtn('sa-btn-skip', '跳到分歧', () => this.toggleSkip());
    this.voiceButton = mkBtn('sa-btn-voice', '语音：开', () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.voiceButton.textContent = this.voiceEnabled ? '语音：开' : '语音：关';
      this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
      if (this.voiceEnabled) {
        const line = this.lines[this.position];
        if (line?.voice) this.playVoice(line.voice, true);
      } else this.voiceAudio.pause();
    });
    this.voiceButton.setAttribute('aria-pressed', 'true');
    this.bgmButton = mkBtn('sa-btn-bgm', 'BGM：开', () => {
      this.bgmEnabled = !this.bgmEnabled;
      this.bgmButton.textContent = this.bgmEnabled ? 'BGM：开' : 'BGM：关';
      this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
      if (this.bgmEnabled) this.applyMusic(this.currentMusic || this.states[this.position]?.music || '', true);
      else this.bgmAudio.pause();
    });
    this.bgmButton.setAttribute('aria-pressed', 'true');
    this.langButton = mkBtn('sa-btn-lang', '语言：日', () => {
      this.lang = this.lang === 'ja' ? 'zh' : 'ja';
      this.langButton.textContent = this.lang === 'ja' ? '语言：日' : '语言：繁';
      this.renderDialogue(this.lines[this.position]);
    });
    this.cleanButton = mkBtn('sa-btn-clean', '隐藏界面', () => this.toggleClean());
    this.logButton = mkBtn('sa-btn-log', '回顾', () => { this.backlogOverlay.hidden = !this.backlogOverlay.hidden; });

    this.dialogue.append(dlgHead, this.textEl, this.branchBox, bar);
    this.root.append(this.stage, this.dialogue);

    this.backlogOverlay = node('div', 'sa-backlog-overlay');
    this.backlogOverlay.hidden = true;
    const logHead = node('div', 'sa-backlog-head');
    logHead.append(node('strong', '', '剧情回顾'), (() => {
      const close = node('button', 'secondary-button', '关闭');
      close.type = 'button';
      close.addEventListener('click', e => { e.stopPropagation(); this.backlogOverlay.hidden = true; });
      return close;
    })());
    this.backlogList = node('div', 'sa-backlog-list');
    this.backlogOverlay.append(logHead, this.backlogList);
    this.root.append(this.backlogOverlay);

    this.controls = new StoryControls(this.root, {
      previous: () => this.prev(),
      next: () => this.next(),
      restart: () => { this.skipMode = false; this.autoPlay = false; this.goto(0); },
    }, { className: 'sa-story-controls', position: this.posEl, onError: err => this.options?.onError?.(err) });
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;
    this.root.append(this.controls.element);
    host.replaceChildren(this.root);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';

    this.stage.addEventListener('click', e => {
      if (this.cleanMode) { this.toggleClean(); return; }
      const t = e.target as HTMLElement | null;
      if (t && t.closest('video')) return;
      this.next();
    }, { signal: this.events.signal });
    clickHint.addEventListener('click', e => { e.stopPropagation(); this.next(); }, { signal: this.events.signal });
    this.dialogue.addEventListener('click', e => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest('button')) return;
      if (this.backlogOverlay.hidden === false) return;
      this.next();
    }, { signal: this.events.signal });
    this.videoStill.addEventListener('click', () => this.next(), { signal: this.events.signal });

    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.host.isConnected) return;
      const dlg = this.host.closest('dialog');
      if (dlg && !dlg.open) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
      if (e.key === 'ArrowRight' || e.key === 'Enter' || (e.key === ' ' && target?.tagName !== 'BUTTON')) {
        e.preventDefault();
        this.next();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.prev();
      } else if (e.key === 'Escape' && this.cleanMode) {
        e.preventDefault();
        this.toggleClean();
      }
    }, { signal: this.events.signal });
  }

  async load(data: any) {
    if (this.destroyed) return;
    this.data = data;
    this.lines = Array.isArray(data?.lines) ? data.lines : [];
    this.root.dataset.storyId = String(this.metadata?.id || data?.id || '');
    this.precomputeStates();
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(this.positionKey()) || '0');
      if (Number.isInteger(saved) && saved >= 0 && saved < this.lines.length) start = saved;
    } catch { /* ignore */ }
    if (start === 0) start = this.firstDialogueIndex(0);
    if (this.lines.length) this.goto(start);
    else this.textEl.textContent = '（剧本为空）';
  }

  private positionKey(): string {
    return this.options?.positionKey || `stellar-affinity-pos-${this.metadata?.id || 'default'}`;
  }

  private precomputeStates() {
    this.orderToIndex.clear();
    this.states = [];
    const cur: StageState = { bg: '', video: '', music: '', c1: null, c2: null };
    for (let i = 0; i < this.lines.length; i++) {
      const l = this.lines[i];
      const ord = Number(l.order);
      if (Number.isFinite(ord) && !this.orderToIndex.has(ord)) this.orderToIndex.set(ord, i);
      if (nonEmpty(l.bg)) {
        cur.bg = nonEmpty(l.bg);
        if (!nonEmpty(l.video)) cur.video = '';
      }
      if (nonEmpty(l.video)) cur.video = nonEmpty(l.video);
      if (nonEmpty(l.music)) cur.music = nonEmpty(l.music);
      if (l.c1 && nonEmpty(l.c1.id)) {
        const base = cur.c1 && cur.c1.id === l.c1.id ? cur.c1 : {};
        cur.c1 = { ...base, ...l.c1 };
      } else {
        cur.c1 = null;
      }
      if (l.c2 && nonEmpty(l.c2.id)) {
        const base = cur.c2 && cur.c2.id === l.c2.id ? cur.c2 : {};
        cur.c2 = { ...base, ...l.c2 };
      } else {
        cur.c2 = null;
      }
      this.states.push({ bg: cur.bg, video: cur.video, music: cur.music, c1: cur.c1 ? { ...cur.c1 } : null, c2: cur.c2 ? { ...cur.c2 } : null });
    }
  }

  private gotoIndexForOrder(order: number): number {
    const found = this.orderToIndex.get(Number(order));
    if (found !== undefined) return found;
    let best = 0;
    for (let i = 0; i < this.lines.length; i++) {
      if (Number(this.lines[i].order) <= Number(order)) best = i;
    }
    return best;
  }

  goto(index: number) {
    if (!this.lines.length || this.destroyed) return;
    const clamped = Math.max(0, Math.min(this.lines.length - 1, index));
    this.position = clamped;
    this.root.dataset.position = String(clamped);
    this.root.dataset.order = String(this.lines[clamped].order ?? '');
    this.posEl.textContent = `${clamped + 1} / ${this.lines.length}`;
    try { localStorage.setItem(this.positionKey(), String(clamped)); } catch { /* ignore */ }
    const st = this.states[clamped];
    const line = this.lines[clamped];
    this.applyBackground(st.bg);
    this.applyVideo(st.video);
    this.applyActors(st);
    this.applyMusic(st.music, false);
    this.playLineVoiceAndSe(line);
    this.renderDialogue(line);
    this.renderBacklog();
    this.scheduleAuto();
  }

  private isStageOnly(line: any): boolean {
    return Boolean(line) && !nonEmpty(line.text) && !nonEmpty(line.zh) && !(Array.isArray(line.branches) && line.branches.length) && !line.video && !line.voice;
  }

  private firstDialogueIndex(from: number): number {
    for (let i = Math.max(0, from); i < this.lines.length; i++) {
      if (!this.isStageOnly(this.lines[i])) return i;
    }
    return Math.max(0, Math.min(this.lines.length - 1, from));
  }

  next() {
    if (this.destroyed || !this.lines.length) return;
    const line = this.lines[this.position];
    if (Array.isArray(line?.branches) && line.branches.length) return; // wait for branch choice
    const nextOrder = Number(line?.next);
    if (line && line.next !== undefined && line.next !== null && Number.isFinite(nextOrder) && nextOrder !== Number(line.order)) {
      this.goto(this.gotoIndexForOrder(nextOrder));
      return;
    }
    if (this.position < this.lines.length - 1) this.goto(this.firstDialogueIndex(this.position + 1));
    else {
      this.autoPlay = false;
      this.skipMode = false;
      this.syncAutoButtons();
    }
  }

  prev() {
    if (this.destroyed || this.position <= 0) return;
    let target = this.position - 1;
    while (target > 0 && this.isStageOnly(this.lines[target])) target--;
    this.goto(target);
  }

  private chooseBranch(order: number) {
    this.skipMode = false;
    this.goto(this.gotoIndexForOrder(order));
  }

  private applyBackground(bg: string) {
    if (bg === this.currentBg) return;
    this.currentBg = bg;
    const seq = ++this.bgSeq;
    this.root.dataset.bg = bg || '';
    if (!bg) {
      this.bgImg.removeAttribute('src');
      this.bgImg.style.opacity = '0';
      return;
    }
    this.resolveMedia('bg', bg).then(res => {
      if (this.destroyed || seq !== this.bgSeq) return;
      const url = assetUrl(this.assetRoot, res.file);
      const pre = new Image();
      pre.onload = () => {
        if (this.destroyed || seq !== this.bgSeq) return;
        this.bgImg.src = url;
        this.bgImg.style.opacity = '1';
        this.bgImg.dataset.loadedBg = bg;
      };
      pre.src = url;
    }).catch(() => { /* keep previous background */ });
  }

  private applyVideo(videoId: string) {
    if (videoId === this.currentVideo) return;
    this.currentVideo = videoId;
    this.root.dataset.video = videoId || '';
    const seq = ++this.videoSeq;
    this.videoStill.hidden = true;
    this.videoStill.removeAttribute('src');
    if (!videoId) {
      try { this.videoEl.pause(); this.videoEl.removeAttribute('src'); this.videoEl.load(); } catch { /* ignore */ }
      this.videoWrap.hidden = true;
      this.bgmAudio.volume = 0.38;
      return;
    }
    this.videoWrap.hidden = false;
    this.bgmAudio.volume = 0.15;
    this.resolveMedia('video', videoId).then(res => {
      if (this.destroyed || seq !== this.videoSeq) return;
      const url = assetUrl(this.assetRoot, res.file);
      this.videoEl.src = url;
      this.videoEl.muted = !this.voiceEnabled;
      this.videoEl.dataset.loadedVideo = videoId;
      this.videoEl.play().catch(() => {
        this.videoEl.muted = true;
        this.videoEl.play().catch(() => {});
      });
    }).catch(() => {
      if (this.destroyed || seq !== this.videoSeq) return;
      this.videoEl.hidden = true;
      const cgId = videoId.replace(/^(?:chapter_|activity_)/, '');
      this.resolveMedia('cg', cgId).then(r2 => {
        if (this.destroyed || seq !== this.videoSeq) return;
        this.videoStill.src = assetUrl(this.assetRoot, r2.file);
        this.videoStill.hidden = false;
      }).catch(() => {});
    });
    this.videoEl.onloadedmetadata = () => { this.videoEl.hidden = false; };
    this.videoEl.onerror = () => {
      if (this.destroyed || seq !== this.videoSeq) return;
      this.videoEl.hidden = true;
    };
  }

  private applyActors(st: StageState) {
    for (const key of ['c1', 'c2'] as const) {
      this.renderSlot(key, st[key]);
    }
  }

  private renderSlot(key: 'c1' | 'c2', slot: any) {
    const seq = ++this.slotSeq[key];
    const layer = this.actorLayers[key];
    if (!slot || !nonEmpty(slot.id)) {
      this.disposeSlot(key);
      layer.hidden = true;
      delete layer.dataset.char;
      return;
    }
    const id = nonEmpty(slot.id);
    const sx = Number.isFinite(Number(slot.sx)) && Number(slot.sx) !== 0 ? Number(slot.sx) : 110;
    const x = Number.isFinite(Number(slot.x)) ? Number(slot.x) : 0;
    const ratio = Math.max(0.14, Math.min(0.86, 0.5 + (x / 1200) * 0.45));
    const leftPct = `${(ratio * 100).toFixed(2)}%`;
    layer.hidden = false;
    layer.dataset.char = id;
    layer.dataset.x = String(x);

    if (!isSpineChar(id)) {
      this.disposeSpineSlot(key);
      layer.dataset.mode = 'image';
      if (this.npcImgs[key] && this.currentCharCache[key] === id) {
        this.npcImgs[key]!.style.left = leftPct;
        return;
      }
      this.disposeSlotImage(key);
      this.currentCharCache[key] = id;
      const img = node('img', 'sa-npc-img');
      img.style.left = leftPct;
      layer.append(img);
      this.npcImgs[key] = img;
      this.resolveMedia('npc', id).then(res => {
        if (this.destroyed || seq !== this.slotSeq[key] || this.currentCharCache[key] !== id) return;
        img.src = assetUrl(this.assetRoot, res.file);
        img.dataset.loadedChar = id;
      }).catch(() => {});
      return;
    }

    this.disposeSlotImage(key);
    layer.dataset.mode = 'spine';
    const face = nonEmpty(slot.face);
    const anim = nonEmpty(slot.anim) || 'stand01';
    if (this.spineSlots[key] && this.currentCharCache[key] === id) {
      this.updateSpineSlotPose(key, slot, leftPct, sx);
      return;
    }
    this.disposeSpineSlot(key);
    this.currentCharCache[key] = id;
    this.currentFaceCache[key] = face;
    this.currentAnimCache[key] = anim;
    layer.dataset.spineId = id;

    const holder = document.createElement('div');
    holder.className = 'sa-slot-holder';
    holder.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    layer.append(holder);

    this.resolveMedia('spine', id).then(async res => {
      if (this.destroyed || seq !== this.slotSeq[key] || this.currentCharCache[key] !== id || !holder.isConnected) return;
      const skelUrl = assetUrl(this.assetRoot, res.skel);
      const atlasUrl = assetUrl(this.assetRoot, res.atlas);
      const loaded = await loadSpineAsset(`${skelUrl}|${atlasUrl}`, skelUrl, atlasUrl);
      if (this.destroyed || seq !== this.slotSeq[key] || this.currentCharCache[key] !== id || !holder.isConnected) return;

      const app = new PIXI.Application({
        backgroundAlpha: 0,
        antialias: true,
        autoDensity: true,
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        resizeTo: this.stage,
      });
      const canvas = app.view as HTMLCanvasElement;
      canvas.className = `sa-slot-canvas sa-slot-canvas-${key}`;
      canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
      holder.append(canvas);

      const spine = createSpine(loaded.skeletonData);
      app.stage.addChild(spine);
      const renderObj: SpineSlotRender = { app, spine, id, anim: '', face: '', canvas };
      this.spineSlots[key] = renderObj;
      this.applySlotSpineParams(key, slot, renderObj);
      (spine as any).__tickLast = performance.now();
      this.fitSlotSpine(key, slot, renderObj);
      (renderObj as any).observer = new ResizeObserver(() => this.fitSlotSpine(key, this.states[this.position]?.[key] || slot, renderObj));
      (renderObj as any).observer.observe(this.stage);
      (renderObj as any).tick = (now: number) => {
        if (this.destroyed || this.spineSlots[key] !== renderObj) return;
        const last = (renderObj as any).last || now;
        const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
        (renderObj as any).last = now;
        try {
          spine.state.update(dt);
          spine.state.apply(spine.skeleton);
          spine.skeleton.updateWorldTransform(Physics.update);
        } catch { /* ignore */ }
        app.render();
        (renderObj as any).raf = requestAnimationFrame((renderObj as any).tick);
      };
      (renderObj as any).last = performance.now();
      (renderObj as any).raf = requestAnimationFrame((renderObj as any).tick);
      layer.dataset.face = face;
      layer.dataset.anim = anim;
    }).catch(() => { /* leave text/video unaffected */ });
  }

  private updateSpineSlotPose(key: 'c1' | 'c2', slot: any, leftPct: string, sx: number) {
    const r = this.spineSlots[key];
    if (!r) return;
    this.applySlotSpineParams(key, slot, r);
    this.fitSlotSpine(key, slot, r);
    const layer = this.actorLayers[key];
    layer.dataset.face = nonEmpty(slot.face);
    layer.dataset.anim = nonEmpty(slot.anim) || 'stand01';
    layer.dataset.x = String(Number(slot.x) || 0);
    layer.dataset.sx = String(sx);
    void leftPct;
  }

  private applySlotSpineParams(key: 'c1' | 'c2', slot: any, r: SpineSlotRender) {
    const names: string[] = r.spine.skeleton.data.animations.map((a: any) => a.name);
    const anim = nonEmpty(slot.anim) || 'stand01';
    if (anim !== r.anim || names.indexOf(anim) < 0) {
      if (names.includes(anim)) r.spine.state.setAnimation(0, anim, true);
      else if (names.includes('stand01')) r.spine.state.setAnimation(0, 'stand01', true);
      r.anim = anim;
      this.currentAnimCache[key] = anim;
    }
    const face = nonEmpty(slot.face);
    if (face !== r.face) {
      if (face && names.includes(face)) {
        r.spine.state.setAnimation(1, face, true);
        r.face = face;
      } else if (!face && r.face) {
        r.spine.state.clearTrack(1);
        r.face = '';
      }
      this.currentFaceCache[key] = face;
    }
    try {
      r.spine.state.update(0);
      r.spine.state.apply(r.spine.skeleton);
      r.spine.skeleton.updateWorldTransform(Physics.update);
    } catch { /* ignore */ }
  }

  private fitSlotSpine(_key: 'c1' | 'c2', slot: any, r: SpineSlotRender) {
    if (!r.spine || !r.app) return;
    try {
      const w = this.stage.clientWidth || 960;
      const h = this.stage.clientHeight || 540;
      const sxVal = Number(slot.sx) || 110;
      const syVal = Number(slot.sy) || 110;
      const xVal = Number(slot.x) || 0;
      r.spine.scale.set(1, 1);
      r.spine.position.set(0, 0);
      r.spine.update(0);
      const b = r.spine.getBounds();
      const bw = Math.max(1, b.width), bh = Math.max(1, b.height);
      // Official portrait canvas mapping: x in [-600,600], y baseline -800, scale 110%.
      const yVal = Number.isFinite(Number(slot.y)) ? Number(slot.y) : -800;
      const baseScale = (h * 0.88) / bh * (syVal / 110);
      const sSigned = sxVal < 0 ? -baseScale : baseScale;
      const centerX = (0.5 + xVal / 1440) * w;
      const feetY = h * 0.96 + ((-800 - yVal) / 1920) * h;
      const cxLocal = b.x + bw / 2;
      r.spine.scale.set(sSigned, baseScale);
      r.spine.position.set(centerX - cxLocal * sSigned, feetY - (b.y + bh) * baseScale);
      r.spine.skeleton.updateWorldTransform(Physics.update);
      r.app.render();
    } catch { /* ignore */ }
  }

  private disposeSlotImage(key: 'c1' | 'c2') {
    if (this.npcImgs[key]) {
      this.npcImgs[key]!.remove();
      this.npcImgs[key] = null;
    }
  }

  private disposeSpineSlot(key: 'c1' | 'c2') {
    const r = this.spineSlots[key];
    this.spineSlots[key] = null;
    if (!r) return;
    const rec: any = r;
    if (rec.raf) cancelAnimationFrame(rec.raf);
    if (rec.observer) { try { rec.observer.disconnect(); } catch { /* ignore */ } }
    for (const c of r.canvas.parentElement ? Array.from(r.canvas.parentElement.children) : []) {
      try { (c as HTMLElement).remove(); } catch { /* ignore */ }
    }
    try { r.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
  }

  private disposeSlot(key: 'c1' | 'c2') {
    this.disposeSpineSlot(key);
    this.disposeSlotImage(key);
    this.currentCharCache[key] = '';
    this.currentFaceCache[key] = '';
    this.currentAnimCache[key] = '';
  }

  private applyMusic(music: string, force: boolean) {
    if (music === 'bgm_000' || music === '0') {
      this.bgmAudio.pause();
      this.currentMusic = '';
      return;
    }
    if (!music) {
      this.bgmAudio.pause();
      return;
    }
    if (!force && music === this.currentMusic && (!this.bgmAudio.paused || !this.bgmEnabled)) {
      this.bgmAudio.volume = this.currentVideo ? 0.15 : 0.38;
      return;
    }
    this.currentMusic = music;
    if (!this.bgmEnabled) return;
    const target = music;
    this.resolveMedia('bgm', target).then(res => {
      if (this.destroyed || !this.bgmEnabled || this.currentMusic !== target) return;
      const url = assetUrl(this.assetRoot, res.file);
      if (this.bgmAudio.src !== url) {
        this.bgmAudio.src = url;
      }
      this.bgmAudio.volume = this.currentVideo ? 0.15 : 0.38;
      this.bgmAudio.loop = true;
      this.bgmAudio.play().catch(() => {});
    }).catch(() => { /* ignore missing bgm */ });
  }

  private playVoice(clip: string, force: boolean) {
    const seq = ++this.voiceSeq;
    this.voiceAudio.pause();
    if (!clip || (!this.voiceEnabled && !force)) return;
    this.resolveMedia('voice', clip).then(res => {
      if (this.destroyed || seq !== this.voiceSeq || !this.voiceEnabled) return;
      this.voiceAudio.src = assetUrl(this.assetRoot, res.file);
      this.voiceAudio.volume = 1;
      this.voiceAudio.play().catch(() => {});
    }).catch(() => { /* unreleased voice clip — silently continue text */ });
  }

  private playLineVoiceAndSe(line: any) {
    if (!line) return;
    if (line.voice) this.playVoice(line.voice, false);
    else {
      this.voiceSeq++;
      this.voiceAudio.pause();
    }
    if (line.sound) {
      this.resolveMedia('se', line.sound).then(res => {
        if (this.destroyed || !this.voiceEnabled) return;
        const a = new Audio(assetUrl(this.assetRoot, res.file));
        a.volume = 0.55;
        this.seAudios.push(a);
        if (this.seAudios.length > 6) {
          const old = this.seAudios.shift();
          try { old?.pause(); } catch { /* ignore */ }
        }
        a.play().catch(() => {});
      }).catch(() => {});
    }
  }

  private renderDialogue(line: any) {
    if (!line) return;
    let speaker = '';
    if (this.lang === 'zh') speaker = nonEmpty(line.speakerZh) || nonEmpty(line.speaker);
    else speaker = nonEmpty(line.speaker);
    if (!speaker && line.video && !nonEmpty(line.text)) speaker = '动态 CG';
    this.speakerEl.textContent = speaker;
    this.speakerEl.hidden = !speaker;

    let text = '';
    if (this.lang === 'zh') text = nonEmpty(line.zh) || nonEmpty(line.text);
    else text = nonEmpty(line.text) || nonEmpty(line.zh);
    if (!text && line.video) text = '（动态 CG 演出中…点击画面继续）';
    if (this.position === this.lines.length - 1) text += '\n（本篇完）';
    this.textEl.textContent = text;
    this.replayVoiceBtn.hidden = !line.voice;

    this.branchBox.replaceChildren();
    const branches = Array.isArray(line.branches) ? line.branches : [];
    this.branchBox.hidden = !branches.length;
    this.root.dataset.branches = String(branches.length);
    for (const br of branches) {
      let label = nonEmpty(br.label);
      if (this.lang === 'zh' && nonEmpty(br.labelZh)) label = nonEmpty(br.labelZh);
      const b = node('button', 'sa-branch-btn secondary-button', label || '继续');
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); this.chooseBranch(Number(br.order)); });
      this.branchBox.append(b);
    }
  }

  private renderBacklog() {
    this.backlogList.replaceChildren();
    const end = Math.max(0, this.position);
    const start = Math.max(0, end - 120);
    for (let i = start; i <= end && i < this.lines.length; i++) {
      const l = this.lines[i];
      const row = node('div', `sa-backlog-row${i === end ? ' current' : ''}`);
      const spk = nonEmpty(l.speaker);
      if (spk) row.append(node('span', 'sa-backlog-speaker', spk));
      row.append(node('span', 'sa-backlog-text', nonEmpty(l.text) || (l.video ? '（动态 CG）' : '')));
      if (l.voice) {
        const vb = node('button', 'sa-backlog-voice', '▶');
        vb.type = 'button';
        vb.title = '播放此句语音';
        vb.addEventListener('click', e => { e.stopPropagation(); this.playVoice(l.voice, true); });
        row.append(vb);
      }
      this.backlogList.append(row);
    }
    this.backlogList.scrollTop = this.backlogList.scrollHeight;
  }

  private toggleAuto() {
    this.autoPlay = !this.autoPlay;
    if (this.autoPlay) this.skipMode = false;
    this.syncAutoButtons();
    this.scheduleAuto();
  }

  private toggleSkip() {
    this.skipMode = !this.skipMode;
    if (this.skipMode) this.autoPlay = false;
    this.syncAutoButtons();
    this.scheduleAuto();
  }

  private syncAutoButtons() {
    this.autoButton.classList.toggle('active', this.autoPlay);
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.skipButton.classList.toggle('active', this.skipMode);
    this.skipButton.setAttribute('aria-pressed', String(this.skipMode));
  }

  private toggleClean() {
    this.cleanMode = !this.cleanMode;
    this.root.classList.toggle('sa-clean', this.cleanMode);
    this.cleanButton.textContent = this.cleanMode ? '显示界面' : '隐藏界面';
  }

  private scheduleAuto() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if ((!this.autoPlay && !this.skipMode) || this.destroyed) return;
    const line = this.lines[this.position];
    if (!line || (Array.isArray(line.branches) && line.branches.length) || this.position >= this.lines.length - 1) return;
    const len = (nonEmpty(line.text) || nonEmpty(line.zh)).length;
    const delay = this.skipMode ? 90 : Math.max(1600, Math.min(8000, 1400 + len * 85));
    const expectedPos = this.position;
    this.autoTimer = setTimeout(() => {
      if (this.destroyed || this.position !== expectedPos) return;
      if (!this.skipMode && this.voiceEnabled && !this.voiceAudio.paused && line.voice) {
        this.voiceAudio.addEventListener('ended', () => {
          if (!this.destroyed && this.position === expectedPos && this.autoPlay) this.next();
        }, { once: true });
        return;
      }
      this.next();
    }, delay);
  }

  fail(error: unknown) {
    const p = node('p', 'note', error instanceof Error ? error.message : String(error));
    p.setAttribute('role', 'alert');
    this.host.replaceChildren(p);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.events.abort(); } catch { /* ignore */ }
    if (this.autoTimer) clearTimeout(this.autoTimer);
    for (const el of [this.voiceAudio, this.bgmAudio, ...this.seAudios]) {
      try { el.pause(); el.removeAttribute('src'); el.load(); } catch { /* ignore */ }
    }
    this.seAudios = [];
    this.disposeSlot('c1');
    this.disposeSlot('c2');
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.root.remove();
  }
}
