import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, safeSetAnimation, placeSpine, assetUrl,
} from './spine41.ts';
import type { PlayerOptions } from './chat-player.ts';

interface SlotState { slot: number; modelKey: string; stem: string; x: number; scale: number; depth: number }
interface StepData {
  t: string;
  c?: string;
  spk?: string;
  spkZh?: string;
  spkChar?: string;
  bg?: string;
  bgm?: string;
  voice?: string;
  slots?: SlotState[];
  video?: { key?: string; loop?: boolean; stop?: boolean };
  dur?: number;
  silent?: boolean;
}
interface StoryDoc {
  kind: 'avg';
  id: string;
  title: string;
  titleZh?: string;
  steps: StepData[];
}

interface SpineActor {
  slot: number;
  modelKey: string;
  stem: string;
  sp: any;
  depth: number;
  curX: number;
  targetX: number;
  curScaleH: number;
  targetScaleH: number;
  animDur: number;
  animElapsed: number;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export class AgentXStoryPlayer {
  host: HTMLElement;
  options: PlayerOptions;
  metadata: { id?: string; title?: string; character?: string };
  assetRoot: string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  events = new AbortController();
  destroyed = false;

  lang: 'zh' | 'ja' = 'zh';
  auto = false;
  voiceEnabled = true;
  bgmEnabled = true;
  typing = false;
  index = 0;
  doc: StoryDoc | null = null;

  rootEl = h('div', 'ax-reader');
  stageEl = h('div', 'ax-stage');
  bgImg = h('img', 'ax-bg');
  pixiHost = h('div', 'ax-spine-layer');
  videoEl = h('video', 'ax-video');
  flashEl = h('div', 'ax-flash');
  speakerEl = h('div', 'ax-speaker');
  textEl = h('div', 'ax-text');
  dialogBox = h('div', 'ax-dialog');
  voiceBadge = h('span', 'ax-voice-badge');
  hintEl = h('span', 'ax-next-hint', '▼ 点击继续');
  posEl = h('span', 'ax-pos');

  langBtn = h('button', 'ax-chip');
  autoBtn = h('button', 'ax-chip');
  voiceBtn = h('button', 'ax-chip');
  bgmBtn = h('button', 'ax-chip');
  logBtn = h('button', 'ax-chip');
  toolbarEl = h('div', 'ax-chips');

  controls: StoryControls;
  app: any = null;
  spineContainer: any = null;
  actors = new Map<number, SpineActor>();
  skeletons = new Map<string, { assetData: unknown; stem: string }>();
  voiceAudio = new Audio();
  bgmAudio = new Audio();
  curBg = '';
  curBgm = '';
  curVideoKey = '';
  videoShowing = false;
  autoTimer: number | null = null;
  typeTimer: number | null = null;
  fullText = '';
  rafId: number | null = null;
  lastTick = 0;
  backlog: Array<{ spk: string; text: string }> = [];
  logOverlay: HTMLDivElement | null = null;

  constructor(host: HTMLElement, options: PlayerOptions = {}, metadata: { id?: string; title?: string; character?: string } = {}) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);
    this.voiceAudio.preload = 'auto';
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.32;
    this.voiceAudio.volume = 0.95;
    this.videoEl.playsInline = true;
    this.videoEl.muted = true;
    this.videoEl.preload = 'auto';
    this.bgImg.alt = '';
    this.bgImg.decoding = 'async';

    this.langBtn.type = 'button'; this.langBtn.textContent = '简中'; this.langBtn.dataset.lang = 'zh';
    this.autoBtn.type = 'button'; this.autoBtn.textContent = '自动:关'; this.autoBtn.dataset.on = '0';
    this.voiceBtn.type = 'button'; this.voiceBtn.textContent = '语音:开'; this.voiceBtn.dataset.on = '1';
    this.bgmBtn.type = 'button'; this.bgmBtn.textContent = 'BGM:开'; this.bgmBtn.dataset.on = '1';
    this.logBtn.type = 'button'; this.logBtn.textContent = '回顾';
    for (const b of [this.langBtn, this.autoBtn, this.voiceBtn, this.bgmBtn, this.logBtn]) b.classList.add('secondary-button');
    this.toolbarEl.append(this.langBtn, this.autoBtn, this.voiceBtn, this.bgmBtn, this.logBtn);

    this.langBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleLang(); }, { signal: this.events.signal });
    this.autoBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleAuto(); }, { signal: this.events.signal });
    this.voiceBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleVoice(); }, { signal: this.events.signal });
    this.bgmBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleBgm(); }, { signal: this.events.signal });
    this.logBtn.addEventListener('click', ev => { ev.stopPropagation(); this.openLog(); }, { signal: this.events.signal });

    const dlgHead = h('div', 'ax-dialog-head');
    dlgHead.append(this.speakerEl, this.voiceBadge);
    this.dialogBox.append(dlgHead, this.textEl, h('div', 'ax-dialog-foot'));
    this.dialogBox.querySelector('.ax-dialog-foot')!.append(this.hintEl);

    this.stageEl.append(this.bgImg, this.pixiHost, this.videoEl, this.flashEl, this.toolbarEl, this.dialogBox);
    this.stageEl.addEventListener('click', () => this.next(), { signal: this.events.signal });

    this.controls = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { position: this.posEl, onError: err => this.fail(err) });

    this.rootEl.append(this.stageEl, this.controls.element);
    this.host.replaceChildren(this.rootEl);
    // SAFETY: E2E diagnostic handle.
    (globalThis as unknown as Record<string, unknown>).__axLastStory = this;

    this.voiceAudio.addEventListener('ended', () => {
      if (this.auto && !this.destroyed) {
        this.clearAutoTimer();
        this.autoTimer = window.setTimeout(() => { if (!this.destroyed && this.auto) this.advanceNow(); }, 450);
      }
    }, { signal: this.events.signal });

    this.videoEl.addEventListener('ended', () => {
      if (!this.videoEl.loop) {
        this.hideVideo();
      }
    }, { signal: this.events.signal });

    this.controls.events.signal.addEventListener('abort', () => this.cleanup(), { signal: this.events.signal });
  }

  ensurePixi(): void {
    if (this.app) return;
    this.app = new PIXI.Application({
      width: 1920, height: 1080, backgroundAlpha: 0, antialias: true, autoStart: false, resolution: 1,
    });
    this.app.view.style.cssText = 'width:100%;height:100%;display:block;';
    this.spineContainer = new PIXI.Container();
    this.spineContainer.sortableChildren = true;
    this.app.stage.addChild(this.spineContainer);
    this.pixiHost.replaceChildren(this.app.view);
    this.startRaf();
  }

  startRaf(): void {
    const tick = (now: number) => {
      if (this.destroyed || !this.app) return;
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTick ? Math.min(0.1, (now - this.lastTick) / 1000) : 1 / 60;
      this.lastTick = now;
      let dirty = false;
      for (const actor of this.actors.values()) {
        if (!actor.sp) continue;
        if (actor.animElapsed < actor.animDur) {
          actor.animElapsed = Math.min(actor.animDur, actor.animElapsed + dt);
          const k = actor.animDur > 0 ? actor.animElapsed / actor.animDur : 1;
          actor.curX = actor.curX + (actor.targetX - actor.curX) * Math.min(1, k * 0.45 + 0.08);
          actor.curScaleH = actor.curScaleH + (actor.targetScaleH - actor.curScaleH) * Math.min(1, k * 0.45 + 0.08);
          this.placeActor(actor);
          dirty = true;
        }
        try { actor.sp.update(dt); dirty = true; } catch { /* ignore */ }
      }
      if (dirty) { try { this.app.render(); } catch { /* ignore */ } }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  placeActor(actor: SpineActor): void {
    if (!actor.sp) return;
    // 1080 reference canvas; default character bounds height normalized to ~1130px at scale=1.
    const b = actor.sp.skeleton?.data ? { height: actor.sp.skeleton.data.height || 1800 } : { height: 1800 };
    const nativeH = Math.max(400, Number(b.height || 1800));
    placeSpine(actor.sp, { x: 0, y: -nativeH / 2, width: nativeH * 0.5, height: nativeH }, 'bottom', actor.curX, 1095, 1920, actor.curScaleH, 1.0);
  }

  async load(data: StoryDoc): Promise<void> {
    this.doc = data;
    this.ensurePixi();
    for (const b of [this.controls.previous, this.controls.next, this.controls.restart]) b.disabled = false;
    let start = 0;
    if (this.options.positionKey) {
      try {
        const saved = Number(localStorage.getItem(this.options.positionKey));
        if (Number.isFinite(saved) && saved > 0 && saved < (data.steps?.length || 0)) start = Math.floor(saved);
      } catch { /* ignore */ }
    }
    await this.renderStep(start);
    // Warm next few backgrounds in idle time so clicks feel instant.
    this.prefetchAhead(start);
  }

  prefetchAhead(index: number): void {
    const steps = this.doc?.steps || [];
    window.setTimeout(() => {
      if (this.destroyed) return;
      for (let i = index + 1; i <= Math.min(steps.length - 1, index + 4); i++) {
        const st = steps[i];
        if (st.bg) this.resolveMedia('image', st.bg).catch(() => {});
      }
    }, 350);
  }

  currentText(step: StepData): { spk: string; text: string } {
    let text = step.t || '';
    if (this.lang === 'zh') text = step.c || step.t || '';
    const spk = this.lang === 'zh' ? (step.spkZh || step.spk || '') : (step.spk || step.spkZh || '');
    return { spk, text };
  }

  async renderStep(i: number): Promise<void> {
    const steps = this.doc?.steps || [];
    if (!steps.length) { this.textEl.textContent = '本篇没有文本'; return; }
    const idx = Math.max(0, Math.min(steps.length - 1, i));
    this.index = idx;
    const step = steps[idx];
    this.clearAutoTimer();

    this.posEl.textContent = `${idx + 1} / ${steps.length}`;
    if (this.options.positionKey) {
      try { localStorage.setItem(this.options.positionKey, String(idx)); } catch { /* ignore */ }
    }
    (this.rootEl as HTMLElement).dataset.index = String(idx);

    // Background.
    const nextBg = step.bg || '';
    if (nextBg && nextBg !== this.curBg) {
      this.curBg = nextBg;
      this.resolveMedia('image', nextBg).then(res => {
        if (!this.destroyed && this.curBg === nextBg) {
          this.bgImg.src = assetUrl(this.assetRoot, (res as { file: string }).file);
          this.bgImg.style.opacity = '1';
        }
      }).catch(() => {});
    } else if (!nextBg && !this.videoShowing && !this.actors.size) {
      this.bgImg.style.opacity = '0';
    }

    // Video commands.
    this.applyVideo(step);

    // Spine layout updates only when slots field is present.
    if (step.slots) this.updateActors(step.slots, step.dur || 0.35).catch(() => {});

    // BGM.
    if (step.bgm && step.bgm !== this.curBgm) {
      this.curBgm = step.bgm;
      this.playBgm(step.bgm);
    }

    // Voice.
    if (step.voice && this.voiceEnabled) {
      this.playVoice(step.voice, idx);
    } else {
      this.voiceAudio.pause();
      this.voiceBadge.textContent = '';
      this.voiceBadge.dataset.tag = '';
    }

    const { spk, text } = this.currentText(step);
    this.speakerEl.textContent = spk;
    this.speakerEl.style.display = spk ? '' : 'none';
    this.speakerEl.classList.toggle('is-narration', !step.spkChar && !spk);
    this.backlog.push({ spk, text });
    if (this.backlog.length > 300) this.backlog.shift();

    this.startTypewriter(text, step);
    this.prefetchAhead(idx);
  }

  startTypewriter(text: string, step: StepData): void {
    if (this.typeTimer !== null) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.fullText = text;
    this.typing = false;
    this.hintEl.style.opacity = '0.4';
    if (!text || this.auto) {
      this.textEl.textContent = text;
      if (this.auto) this.scheduleAutoAdvance(step);
      return;
    }
    // Fast typewriter (16ms tick showing several chars at once so long lines are snappy).
    let shown = 0;
    const stepChars = text.length > 120 ? 6 : 3;
    this.typing = true;
    this.textEl.textContent = '';
    this.typeTimer = window.setInterval(() => {
      if (this.destroyed) { if (this.typeTimer !== null) clearInterval(this.typeTimer); return; }
      shown = Math.min(text.length, shown + stepChars);
      this.textEl.textContent = text.slice(0, shown);
      if (shown >= text.length) {
        if (this.typeTimer !== null) clearInterval(this.typeTimer);
        this.typeTimer = null;
        this.typing = false;
        this.hintEl.style.opacity = '1';
        if (this.auto) this.scheduleAutoAdvance(step);
      }
    }, 16);
  }

  finishTyping(): boolean {
    if (!this.typing) return false;
    if (this.typeTimer !== null) { clearInterval(this.typeTimer); this.typeTimer = null; }
    this.typing = false;
    this.textEl.textContent = this.fullText;
    this.hintEl.style.opacity = '1';
    if (this.auto) {
      const st = this.doc?.steps?.[this.index];
      if (st) this.scheduleAutoAdvance(st);
    }
    return true;
  }

  scheduleAutoAdvance(step: StepData): void {
    this.clearAutoTimer();
    // If voice is playing, 'ended' listener advances; otherwise timer based on text length.
    const voicePlaying = this.voiceEnabled && !this.voiceAudio.paused && this.voiceAudio.readyState > 1;
    if (voicePlaying) return;
    const len = this.currentText(step).text.length;
    const ms = step.silent && !len ? 850 : Math.min(7000, Math.max(1700, 900 + len * 80));
    this.autoTimer = window.setTimeout(() => { if (!this.destroyed && this.auto) this.advanceNow(); }, ms);
  }

  clearAutoTimer(): void {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  applyVideo(step: StepData): void {
    const cmd = step.video;
    if (!cmd) return;
    if (cmd.stop) {
      this.stopVideo();
      return;
    }
    const key = cmd.key || '';
    if (!key) return;
    const isLoop = Boolean(cmd.loop);
    if (isLoop && this.curVideoKey === key && this.videoShowing && !this.videoEl.paused) return;
    this.curVideoKey = key;
    this.resolveMedia('video', key).then(res => {
      if (this.destroyed || this.curVideoKey !== key) return;
      this.videoEl.src = assetUrl(this.assetRoot, (res as { file: string }).file);
      this.videoEl.loop = isLoop;
      this.videoShowing = true;
      this.videoEl.style.display = 'block';
      this.videoEl.currentTime = 0;
      this.videoEl.play().catch(() => {});
    }).catch(e => {
      console.error('[agentx] video load failed', key, e);
    });
  }

  hideVideo(): void {
    this.videoShowing = false;
    this.videoEl.style.display = 'none';
    try { this.videoEl.pause(); } catch { /* ignore */ }
    this.flashEl.style.background = 'rgba(0,0,0,0.55)';
    this.flashEl.style.opacity = '0.5';
    window.setTimeout(() => { this.flashEl.style.opacity = '0'; }, 60);
  }

  stopVideo(): void {
    this.curVideoKey = '';
    this.hideVideo();
    try { this.videoEl.removeAttribute('src'); this.videoEl.load(); } catch { /* ignore */ }
  }

  async getSkeleton(stem: string): Promise<{ assetData: any; stem: string }> {
    const cached = this.skeletons.get(stem);
    if (cached) return cached as { assetData: any; stem: string };
    const res = await this.resolveMedia('spine', stem) as { skel: string; modelKey?: string };
    const assetData = await loadSpineFromMedia(`${this.assetRoot}|spine|${res.modelKey || stem}`, this.assetRoot, res as never);
    const entry = { assetData, stem };
    this.skeletons.set(stem, entry);
    return entry;
  }

  async updateActors(slots: SlotState[], dur: number): Promise<void> {
    this.ensurePixi();
    const wanted = new Map<number, SlotState>();
    for (const s of slots) wanted.set(s.slot, s);

    for (const [id, actor] of this.actors) {
      if (!wanted.has(id)) {
        try { this.spineContainer.removeChild(actor.sp); actor.sp.destroy(); } catch { /* ignore */ }
        this.actors.delete(id);
      }
    }

    for (const [id, s] of wanted) {
      let actor = this.actors.get(id);
      if (actor && actor.modelKey !== s.modelKey) {
        try { this.spineContainer.removeChild(actor.sp); actor.sp.destroy(); } catch { /* ignore */ }
        this.actors.delete(id);
        actor = undefined;
      }
      const isNew = !actor;
      if (!actor) {
        const temp: SpineActor = {
          slot: id, modelKey: s.modelKey, stem: s.stem, sp: null, depth: s.depth,
          curX: s.x, targetX: s.x, curScaleH: 1130 * (s.scale || 1), targetScaleH: 1130 * (s.scale || 1),
          animDur: 0.2, animElapsed: 0,
        };
        this.actors.set(id, temp);
        try {
          const sk = await this.getSkeleton(s.stem);
          if (this.destroyed || this.actors.get(id) !== temp) continue;
          const sp = createSpine41(sk.assetData);
          safeSetAnimation(sp, '', true);
          this.spineContainer.addChild(sp);
          temp.sp = sp;
          this.placeActor(temp);
          this.app.render();
        } catch (e) {
          console.error('[agentx] spine actor failed', s.stem, e);
          continue;
        }
        actor = temp;
      }
      actor.targetX = s.x;
      actor.targetScaleH = Math.round(1130 * (s.scale || 1));
      actor.depth = s.depth;
      if (actor.sp) {
        actor.sp.zIndex = s.depth;
        if (isNew) {
          actor.curX = s.x;
          actor.curScaleH = actor.targetScaleH;
          this.placeActor(actor);
        } else {
          actor.animDur = Math.max(0.05, dur);
          actor.animElapsed = 0;
        }
      }
    }
    if (this.app) { try { this.app.render(); } catch { /* ignore */ } }
  }

  playVoice(tag: string, stepIdx: number): void {
    this.resolveMedia('voice', tag).then(res => {
      if (this.destroyed || this.index !== stepIdx || !this.voiceEnabled) return;
      this.voiceBadge.textContent = `♪ ${tag}`;
      this.voiceBadge.dataset.tag = tag;
      this.voiceAudio.src = assetUrl(this.assetRoot, (res as { file: string }).file);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().then(() => {
        if (this.auto) this.clearAutoTimer();
      }).catch(() => { /* autoplay blocked until click */ });
    }).catch(() => {
      this.voiceBadge.textContent = `语音不可用 ${tag}`;
      this.voiceBadge.dataset.tag = tag;
    });
  }

  playBgm(key: string): void {
    if (!this.bgmEnabled) return;
    this.resolveMedia('bgm', key).then(res => {
      if (this.destroyed || !this.bgmEnabled || this.curBgm !== key) return;
      const nextSrc = assetUrl(this.assetRoot, (res as { file: string }).file);
      if (this.bgmAudio.src !== nextSrc) this.bgmAudio.src = nextSrc;
      this.bgmAudio.play().catch(() => {});
    }).catch(() => {});
  }

  toggleLang(): void {
    this.lang = this.lang === 'zh' ? 'ja' : 'zh';
    this.langBtn.textContent = this.lang === 'zh' ? '简中' : '日文';
    this.langBtn.dataset.lang = this.lang;
    const st = this.doc?.steps?.[this.index];
    if (st) {
      const { spk, text } = this.currentText(st);
      this.speakerEl.textContent = spk;
      this.textEl.textContent = text;
      this.fullText = text;
    }
  }

  toggleAuto(): void {
    this.auto = !this.auto;
    this.autoBtn.textContent = this.auto ? '自动:开' : '自动:关';
    this.autoBtn.dataset.on = this.auto ? '1' : '0';
    this.autoBtn.classList.toggle('is-active', this.auto);
    if (this.auto) {
      this.finishTyping();
      const st = this.doc?.steps?.[this.index];
      if (st) this.scheduleAutoAdvance(st);
    } else {
      this.clearAutoTimer();
    }
  }

  toggleVoice(): void {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceBtn.textContent = this.voiceEnabled ? '语音:开' : '语音:关';
    this.voiceBtn.dataset.on = this.voiceEnabled ? '1' : '0';
    if (!this.voiceEnabled) { this.voiceAudio.pause(); this.voiceBadge.textContent = ''; }
  }

  toggleBgm(): void {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmBtn.textContent = this.bgmEnabled ? 'BGM:开' : 'BGM:关';
    this.bgmBtn.dataset.on = this.bgmEnabled ? '1' : '0';
    if (!this.bgmEnabled) this.bgmAudio.pause();
    else if (this.curBgm) { this.bgmAudio.play().catch(() => {}); }
  }

  openLog(): void {
    if (this.logOverlay) { this.closeLog(); return; }
    const ov = h('div', 'ax-log-overlay');
    const box = h('div', 'ax-log-box');
    const close = h('button', 'secondary-button ax-log-close', '关闭回顾');
    close.type = 'button';
    close.addEventListener('click', ev => { ev.stopPropagation(); this.closeLog(); }, { signal: this.events.signal });
    box.append(close);
    for (const item of this.backlog.slice(-120)) {
      const row = h('div', 'ax-log-row');
      if (item.spk) row.append(h('strong', '', `${item.spk}：`));
      row.append(document.createTextNode(item.text));
      box.append(row);
    }
    ov.append(box);
    ov.addEventListener('click', ev => { if (ev.target === ov) this.closeLog(); }, { signal: this.events.signal });
    this.stageEl.append(ov);
    this.logOverlay = ov;
  }

  closeLog(): void {
    if (this.logOverlay) { this.logOverlay.remove(); this.logOverlay = null; }
  }

  advanceNow(): void {
    const max = (this.doc?.steps?.length || 1) - 1;
    if (this.index < max) this.renderStep(this.index + 1).catch(err => this.fail(err as Error));
  }

  next(): void {
    if (this.finishTyping()) return;
    this.advanceNow();
  }

  previous(): void {
    this.finishTyping();
    if (this.index > 0) this.renderStep(this.index - 1).catch(err => this.fail(err as Error));
  }

  restart(): void {
    this.clearAutoTimer();
    if (this.options.positionKey) {
      try { localStorage.removeItem(this.options.positionKey); } catch { /* ignore */ }
    }
    this.renderStep(0).catch(err => this.fail(err as Error));
  }

  goTo(index: number): Promise<void> {
    return this.renderStep(index);
  }

  fail(error: Error): void {
    this.textEl.textContent = error?.message || String(error);
    this.speakerEl.textContent = '';
  }

  cleanup(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearAutoTimer();
    if (this.typeTimer !== null) clearInterval(this.typeTimer);
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    try { this.voiceAudio.pause(); this.voiceAudio.removeAttribute('src'); } catch { /* ignore */ }
    try { this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    try { this.videoEl.pause(); } catch { /* ignore */ }
    this.actors.clear();
    if (this.app) { try { this.app.destroy(true, { children: true }); } catch { /* ignore */ } this.app = null; }
  }

  destroy(): void {
    this.events.abort();
    this.controls.destroy();
    this.cleanup();
    this.rootEl.remove();
  }
}
