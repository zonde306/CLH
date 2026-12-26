import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, safeSetAnimation, placeSpine, assetUrl,
  type ResolvedSpine, type SpineAsset,
} from './spine41.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface StepItem {
  slots?: number[][];
  name?: string;
  spkChar?: number;
  t?: string;
  c?: string;
  bg?: string;
  bgm?: string;
  mode?: number;
  anim?: number[][];
  animMap?: Record<string, string>;
  voice?: string;
  voices?: string[];
  sfx?: Array<{ k: string; loop?: boolean; d?: number }>;
}

interface SlotSpec {
  slot: number;
  charId: number;
  lt: number;
  cg: number;
}

interface StageState {
  bg: string;
  bgm: string;
  mode: number;
  slots: Map<number, SlotSpec>;
  anims: Map<number, string>;
}

interface RenderedSlot {
  key: string;
  spec: SlotSpec;
  sp: any;
  holder: any;
  bounds: { x: number; y: number; width: number; height: number };
}

function emptyStageState(): StageState {
  return { bg: '', bgm: '', mode: 0, slots: new Map(), anims: new Map() };
}

const VW = 1920;
const VH = 1080;

export class ZonenovaStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  asset: (file: string) => string;
  assetRoot: string;
  resolveMedia: (kind: string, u: string) => Promise<any>;

  stage: HTMLElement;
  bgImage: HTMLImageElement;
  canvasHolder: HTMLElement;
  topbar: HTMLElement;
  counter: HTMLElement;
  titleBadge: HTMLElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  hint: HTMLElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  langButton: HTMLButtonElement;

  voiceAudio: HTMLAudioElement;
  extraVoiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  sfxAudio: HTMLAudioElement;
  loopSfxAudio: HTMLAudioElement;

  app: any = null;
  world: any = null;
  spAssetCache = new Map<string, SpineAsset>();
  renderedSlots = new Map<number, RenderedSlot>();
  resizeObs: ResizeObserver | null = null;
  rafId: number | null = null;
  lastTick = 0;

  data: any = null;
  steps: StepItem[] = [];
  position = 0; // raw index in steps
  useZh = false;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  currentBg = '';
  currentBgm = '';
  currentLoopSfx = '';
  currentVoiceTag = '';
  autoTimer: number | null = null;
  renderToken = 0;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || (options.asset ? options.asset('') : 'library/');
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    host.classList.add('zn-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'ZoneNova 剧情播放器，点击画面或按空格继续');

    this.stage = node('div', 'zn-stage');
    this.bgImage = node('img', 'zn-bg');
    this.bgImage.alt = '';
    this.bgImage.hidden = true;
    this.canvasHolder = node('div', 'zn-spine-layer');

    this.topbar = node('div', 'zn-topbar');
    this.counter = node('span', 'zn-counter', '0 / 0');
    this.titleBadge = node('span', 'zn-title-badge', '');

    const makeBtn = (cls: string, label: string, fn: () => void) => {
      const b = node('button', `zn-tool-btn ${cls}`, label) as HTMLButtonElement;
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(); }, { signal: this.events.signal });
      return b;
    };
    this.langButton = makeBtn('zn-lang', '语言：日', () => this.toggleLang());
    this.langButton.setAttribute('aria-pressed', 'false');
    const backlogBtn = makeBtn('zn-backlog-btn', '记录', () => this.toggleBacklog());
    this.autoButton = makeBtn('zn-auto', '自动：关', () => this.toggleAuto());
    this.autoButton.setAttribute('aria-pressed', 'false');
    this.voiceButton = makeBtn('zn-voice-toggle', '语音：开', () => this.toggleVoice());
    this.voiceButton.setAttribute('aria-pressed', 'true');
    this.bgmButton = makeBtn('zn-bgm-toggle', 'BGM：开', () => this.toggleBgm());
    this.bgmButton.setAttribute('aria-pressed', 'true');
    this.topbar.append(this.counter, this.titleBadge, this.langButton, backlogBtn, this.autoButton, this.voiceButton, this.bgmButton);

    this.voiceBadge = makeBtn('zn-voice-badge', '🔊 重播语音', () => this.replayVoice());
    this.voiceBadge.hidden = true;

    this.dialogue = node('div', 'zn-dialogue');
    this.speaker = node('strong', 'zn-speaker');
    this.text = node('p', 'zn-text');
    this.hint = node('span', 'zn-hint', '▼');
    this.dialogue.append(this.speaker, this.text, this.hint);

    this.backlogOverlay = node('div', 'zn-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'zn-backlog-head');
    blHead.append(node('strong', '', '台词记录'), makeBtn('zn-backlog-close', '关闭', () => this.toggleBacklog(false)));
    this.backlogList = node('div', 'zn-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);
    this.backlogOverlay.addEventListener('click', e => { if (e.target === this.backlogOverlay) this.toggleBacklog(false); }, { signal: this.events.signal });

    this.stage.append(this.bgImage, this.canvasHolder, this.topbar, this.voiceBadge, this.dialogue, this.backlogOverlay);
    this.stage.addEventListener('click', e => {
      const t = e.target as HTMLElement | null;
      if (!t || t.closest('button') || t.closest('.zn-backlog')) return;
      this.next().catch(() => {});
    }, { signal: this.events.signal });

    const posEl = node('span', 'zn-position');
    this.controls = new StoryControls(host, { previous: () => this.previous(), next: () => this.next(), restart: () => this.restart() }, { className: 'zn-controls', position: posEl, onError: err => this.fail(err) });
    host.append(this.stage, this.controls.element);

    this.voiceAudio = new Audio(); this.voiceAudio.preload = 'auto';
    this.extraVoiceAudio = new Audio(); this.extraVoiceAudio.preload = 'auto';
    this.bgmAudio = new Audio(); this.bgmAudio.preload = 'auto'; this.bgmAudio.loop = true; this.bgmAudio.volume = 0.32;
    this.sfxAudio = new Audio(); this.sfxAudio.preload = 'auto'; this.sfxAudio.volume = 0.6;
    this.loopSfxAudio = new Audio(); this.loopSfxAudio.preload = 'auto'; this.loopSfxAudio.loop = true; this.loopSfxAudio.volume = 0.4;

    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.host.isConnected) return;
      const dlg = this.host.closest('dialog');
      if (dlg && !dlg.open) return;
      if (e.key === 'ArrowRight' || e.key === ' ') {
        if ((e.target as HTMLElement)?.tagName === 'SELECT') return;
        e.preventDefault();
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
    try { this.app.render(); } catch { /* ignore */ }
  }

  startLoop(): void {
    if (this.rafId !== null) return;
    const tick = (now: number) => {
      if (this.destroyed || !this.app) { this.rafId = null; return; }
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTick ? Math.min(0.1, (now - this.lastTick) / 1000) : 1 / 60;
      this.lastTick = now;
      for (const [, entry] of this.renderedSlots) {
        try { entry.sp.update(dt); } catch { /* ignore */ }
      }
      try { this.app.render(); } catch { /* ignore */ }
    };
    this.lastTick = performance.now();
    this.rafId = requestAnimationFrame(tick);
  }

  async load(data: any): Promise<void> {
    this.data = data || {};
    this.steps = Array.isArray(data?.steps) ? data.steps : [];
    this.titleBadge.textContent = String(data?.title || '').slice(0, 32);
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = !this.steps.length;
    this.ensureCanvas();
    let startPos = 0;
    try {
      const saved = Number(localStorage.getItem(this.positionKey()));
      if (Number.isInteger(saved) && saved >= 0 && saved < this.steps.length) startPos = saved;
    } catch { /* ignore */ }
    await this.goToRaw(startPos, true);
  }

  positionKey(): string {
    const prefix = this.options.positionKey || 'zonenova-pos-';
    return `${prefix}${this.metadata?.id || this.data?.id || 'story'}`;
  }

  computeStageStateAt(rawIndex: number): StageState {
    const st = emptyStageState();
    const end = Math.max(-1, Math.min(rawIndex, this.steps.length - 1));
    for (let i = 0; i <= end; i++) {
      const s = this.steps[i];
      if (!s) continue;
      if (s.bg) st.bg = s.bg;
      if (s.bgm) st.bgm = s.bgm;
      st.mode = Number(s.mode || 0);
      const list = Array.isArray(s.slots) ? s.slots : [];
      if (list.length) {
        const nextSlots = new Map<number, SlotSpec>();
        for (const item of list) {
          if (!Array.isArray(item)) continue;
          const slot = Number(item[0] || 0);
          const charId = Number(item[1] || 0);
          const lt = Number(item[2] || 0);
          const cg = Number(item[3] || 0);
          nextSlots.set(slot, { slot, charId, lt, cg });
        }
        st.slots = nextSlots;
      }
      if (s.animMap) {
        for (const [k, v] of Object.entries(s.animMap)) st.anims.set(Number(k), String(v));
      }
    }
    return st;
  }

  activeSlotsForState(st: StageState): SlotSpec[] {
    const all = Array.from(st.slots.values());
    const hasCg = all.some(s => s.lt === 2) || st.mode === 2;
    const filtered = hasCg ? all.filter(s => s.lt === 2) : all.filter(s => s.lt !== 2);
    return filtered.sort((a, b) => a.slot - b.slot);
  }

  async goToRaw(rawIndex: number, resetImmediate = false): Promise<void> {
    if (this.destroyed || !this.steps.length) return;
    const idx = Math.max(0, Math.min(rawIndex, this.steps.length - 1));
    const token = ++this.renderToken;
    this.position = idx;
    this.clearAutoTimer();
    this.voiceAudio.pause();
    this.extraVoiceAudio.pause();
    try { localStorage.setItem(this.positionKey(), String(idx)); } catch { /* ignore */ }

    const state = this.computeStageStateAt(idx);
    const step = this.steps[idx] || {};

    await Promise.all([
      this.applyBackground(state.bg),
      this.applyBgm(state.bgm, resetImmediate),
      this.applySlots(state, idx, token),
    ]);
    if (this.destroyed || token !== this.renderToken) return;
    this.applyStepUi(step, idx);
    this.playStepAudio(step, token);
    if (this.autoPlay) this.scheduleAuto();
  }

  async applyBackground(bgKey: string): Promise<void> {
    if (!bgKey || bgKey === this.currentBg) return;
    const token = this.renderToken;
    this.currentBg = bgKey;
    try {
      const r = await this.resolveMedia('bg', bgKey);
      if (this.destroyed || token !== this.renderToken) return;
      this.bgImage.src = assetUrl(this.assetRoot, (r as { file: string }).file);
      this.bgImage.hidden = false;
      this.bgImage.dataset.bg = bgKey;
    } catch {
      if (this.bgImage.dataset.bg === bgKey) { this.bgImage.hidden = true; this.bgImage.removeAttribute('src'); }
    }
  }

  async applyBgm(bgmKey: string, forceReload = false): Promise<void> {
    if (!bgmKey || (bgmKey === this.currentBgm && !forceReload)) return;
    const prev = this.currentBgm;
    this.currentBgm = bgmKey;
    if (!this.bgmEnabled) return;
    try {
      const r = await this.resolveMedia('bgm', bgmKey);
      if (this.destroyed || this.currentBgm !== bgmKey || !this.bgmEnabled) return;
      const url = assetUrl(this.assetRoot, (r as { file: string }).file);
      if (prev !== bgmKey || this.bgmAudio.src !== url || this.bgmAudio.paused) {
        if (this.bgmAudio.src !== url) this.bgmAudio.src = url;
        this.bgmAudio.play().catch(() => {});
      }
    } catch { /* ignore */ }
  }

  async applySlots(st: StageState, rawIdx: number, token: number): Promise<void> {
    this.ensureCanvas();
    const active = this.activeSlotsForState(st);
    const wantedSlots = new Set(active.map(s => s.slot));

    for (const [slotIdx, entry] of Array.from(this.renderedSlots.entries())) {
      if (!wantedSlots.has(slotIdx)) {
        try { this.world.removeChild(entry.holder); entry.sp.destroy(); } catch { /* ignore */ }
        this.renderedSlots.delete(slotIdx);
      }
    }

    const n = active.length || 1;
    const charIdsShown: number[] = [];
    await Promise.all(active.map(async (spec, orderIdx) => {
      const kindKey = spec.lt === 2 ? `cg:${spec.charId}:${spec.cg || 1}` : `p:${spec.charId}`;
      const prev = this.renderedSlots.get(spec.slot);
      charIdsShown.push(spec.charId);
      const holder = prev && prev.key === kindKey ? prev.holder : new PIXI.Container();
      const needLoad = !prev || prev.key !== kindKey;
      if (needLoad) {
        const old = this.renderedSlots.get(spec.slot);
        if (old) {
          try { this.world.removeChild(old.holder); old.sp.destroy(); } catch { /* ignore */ }
        }
        this.renderedSlots.set(spec.slot, { key: kindKey, spec, sp: null, holder, bounds: { x: 0, y: 0, width: 1000, height: 2000 } });
        holder.alpha = 0.35;
        this.world.addChild(holder);
      }
      try {
        const assetData = await this.getSpineAsset(spec, token);
        if (this.destroyed || token !== this.renderToken) return;
        const entry = this.renderedSlots.get(spec.slot);
        if (!entry) return;
        const created = !entry.sp;
        let sp = entry.sp;
        if (!sp) {
          sp = createSpine41(assetData);
          entry.sp = sp;
          entry.bounds = assetData.bounds;
          entry.holder.addChild(sp);
        }
        entry.spec = spec;
        holder.alpha = 1;
        this.layoutSlot(holder, entry, spec, active, orderIdx, n, rawIdx);

        // Animation: explicit c12 animation name -> anim index -> keep current/default.
        const stepNow = this.steps[rawIdx] || {};
        let animName = stepNow.animMap && stepNow.animMap[String(spec.slot)] ? stepNow.animMap[String(spec.slot)] : '';
        if (!animName && Array.isArray(stepNow.anim)) {
          const found = stepNow.anim.find(a => Array.isArray(a) && Number(a[0]) === spec.slot);
          if (found && assetData.animations[Number(found[1])]) animName = assetData.animations[Number(found[1])];
        }
        if (animName || created) safeSetAnimation(sp, animName || undefined, true);
        this.highlightSlot(spec, stepNow);
      } catch (err) {
        const entry = this.renderedSlots.get(spec.slot);
        if (entry && !entry.sp) holder.alpha = 0;
        console.warn(`[zonenova] slot ${spec.charId} 立绘加载失败`, err);
      }
    }));

    for (const [slotIdx, entry] of this.renderedSlots.entries()) {
      const orderIdx = active.findIndex(s => s.slot === slotIdx);
      if (orderIdx >= 0 && entry.sp) this.layoutSlot(entry.holder, entry, entry.spec, active, orderIdx, n, rawIdx);
    }
    this.stage.dataset.charIds = active.map(s => String(s.charId)).join(',');
    this.stage.dataset.slotCount = String(active.length);
    try { this.app?.render(); } catch { /* ignore */ }
  }

  async getSpineAsset(spec: SlotSpec, _token: number): Promise<SpineAsset> {
    const isCg = spec.lt === 2;
    const kind = isCg ? 'cg' : 'portrait';
    const key = isCg ? `${spec.charId}:${spec.cg || 1}` : String(spec.charId);
    const cacheKey = `${this.assetRoot}|${kind}|${key}`;
    if (this.spAssetCache.has(cacheKey)) return this.spAssetCache.get(cacheKey) as SpineAsset;
    const res = await this.resolveMedia(kind, key) as ResolvedSpine;
    const assetData = await loadSpineFromMedia(cacheKey, this.assetRoot, res);
    this.spAssetCache.set(cacheKey, assetData);
    return assetData;
  }

  layoutSlot(holder: any, entry: RenderedSlot, spec: SlotSpec, _active: SlotSpec[], orderIdx: number, n: number, _rawIdx: number): void {
    void holder;
    if (spec.lt === 2) {
      placeSpine(entry.sp, entry.bounds, 'contain', VW / 2, VH * 0.47, VW, VH * 0.94, 0.98);
    } else {
      let x: number;
      if (n === 1) x = VW * 0.5;
      else if (n === 2) x = orderIdx === 0 ? VW * 0.31 : VW * 0.69;
      else x = VW * (orderIdx + 1) / (n + 1);
      const h = n === 1 ? VH * 0.95 : VH * 0.86;
      placeSpine(entry.sp, entry.bounds, 'bottom', x, VH * 1.02, VW, h, 1);
      entry.sp.alpha = 1;
    }
  }

  highlightSlot(spec: SlotSpec, step: StepItem): void {
    const entry = this.renderedSlots.get(spec.slot);
    if (!entry || !entry.sp) return;
    if (spec.lt !== 2 && step.spkChar) {
      entry.sp.alpha = step.spkChar === spec.charId ? 1 : 0.72;
    } else {
      entry.sp.alpha = 1;
    }
  }

  applyStepUi(step: StepItem, rawIdx: number): void {
    const display = (this.useZh && step.c) ? step.c : (step.t || step.c || '');
    this.speaker.textContent = step.name || '';
    this.speaker.hidden = !step.name;
    this.text.textContent = display || '（场景 / 演出）';
    this.counter.textContent = `${rawIdx + 1} / ${this.steps.length}`;
    this.hint.textContent = rawIdx >= this.steps.length - 1 ? '終' : '▼';
    const posEl = this.controls.element.querySelector('.story-controls-position');
    if (posEl) posEl.textContent = `${this.data?.title || ''} · ${rawIdx + 1} / ${this.steps.length}`;
    this.renderBacklog(rawIdx);

    // Refresh highlight for speaker change on same step.
    for (const [slotIdx] of this.renderedSlots) {
      const spec = this.renderedSlots.get(slotIdx)?.spec;
      if (spec) this.highlightSlot(spec, step);
    }
  }

  playStepAudio(step: StepItem, token: number): void {
    const vKey = step.voice || '';
    this.currentVoiceTag = vKey;
    this.voiceBadge.dataset.voice = vKey;
    if (vKey && this.voiceEnabled) {
      this.voiceBadge.hidden = false;
      this.resolveMedia('voice', vKey).then(r => {
        if (this.destroyed || token !== this.renderToken || !this.voiceEnabled) return;
        this.voiceAudio.src = assetUrl(this.assetRoot, (r as { file: string }).file);
        this.voiceAudio.currentTime = 0;
        this.voiceAudio.play().catch(() => {});
      }).catch(() => {});
      const extras = step.voices || [];
      if (extras.length) {
        setTimeout(() => {
          if (this.destroyed || token !== this.renderToken || !this.voiceEnabled) return;
          const extraKey = extras[0];
          this.resolveMedia('voice', extraKey).then(r => {
            if (this.destroyed || token !== this.renderToken || !this.voiceEnabled) return;
            this.extraVoiceAudio.src = assetUrl(this.assetRoot, (r as { file: string }).file);
            this.extraVoiceAudio.play().catch(() => {});
          }).catch(() => {});
        }, 1600);
      }
    } else {
      this.voiceBadge.hidden = true;
      this.voiceBadge.dataset.voice = '';
    }

    // SFX: non-loop one-shot and first loop sfx.
    const sfx = Array.isArray(step.sfx) ? step.sfx : [];
    const oneShot = sfx.find(s => s.k && !s.loop);
    const loopOne = sfx.find(s => s.k && s.loop);
    if (oneShot) {
      this.resolveMedia('sfx', oneShot.k).then(r => {
        if (this.destroyed || token !== this.renderToken) return;
        this.sfxAudio.src = assetUrl(this.assetRoot, (r as { file: string }).file);
        this.sfxAudio.play().catch(() => {});
      }).catch(() => {});
    }
    const nextLoop = loopOne ? loopOne.k : '';
    if (nextLoop !== this.currentLoopSfx) {
      this.currentLoopSfx = nextLoop;
      this.loopSfxAudio.pause();
      if (nextLoop) {
        this.resolveMedia('sfx', nextLoop).then(r => {
          if (this.destroyed || this.currentLoopSfx !== nextLoop) return;
          this.loopSfxAudio.src = assetUrl(this.assetRoot, (r as { file: string }).file);
          this.loopSfxAudio.play().catch(() => {});
        }).catch(() => {});
      }
    }
  }

  renderBacklog(upTo: number): void {
    this.backlogList.replaceChildren();
    for (let i = 0; i <= upTo && i < this.steps.length; i++) {
      const s = this.steps[i];
      if (!s) continue;
      const txt = (this.useZh && s.c) ? s.c : (s.t || '');
      if (!txt) continue;
      const row = node('div', 'zn-backlog-row');
      row.append(node('strong', '', s.name || '旁白'), node('p', '', txt));
      this.backlogList.appendChild(row);
    }
    this.backlogList.scrollTop = this.backlogList.scrollHeight;
  }

  toggleLang(): void {
    this.useZh = !this.useZh;
    this.langButton.textContent = this.useZh ? '语言：简中' : '语言：日';
    this.langButton.setAttribute('aria-pressed', String(this.useZh));
    this.applyStepUi(this.steps[this.position] || {}, this.position);
  }

  toggleBacklog(force?: boolean): void {
    this.backlogOverlay.hidden = force === undefined ? !this.backlogOverlay.hidden : force;
  }

  clearAutoTimer(): void {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  toggleAuto(force?: boolean): void {
    this.autoPlay = force === undefined ? !this.autoPlay : force;
    this.autoButton.textContent = this.autoPlay ? '自动：开' : '自动：关';
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.clearAutoTimer();
    if (this.autoPlay) this.scheduleAuto();
  }

  scheduleAuto(): void {
    this.clearAutoTimer();
    const wait = this.voiceAudio.paused || !this.currentVoiceTag ? 2600 : 5200;
    this.autoTimer = window.setTimeout(() => {
      if (!this.destroyed && this.autoPlay && this.backlogOverlay.hidden) this.next().catch(() => {});
    }, wait);
  }

  toggleVoice(): void {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceButton.textContent = this.voiceEnabled ? '语音：开' : '语音：关';
    this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
    if (!this.voiceEnabled) { this.voiceAudio.pause(); this.extraVoiceAudio.pause(); }
  }

  toggleBgm(): void {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmButton.textContent = this.bgmEnabled ? 'BGM：开' : 'BGM：关';
    this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
    if (this.bgmEnabled) {
      const k = this.currentBgm;
      this.currentBgm = '';
      this.applyBgm(k || this.steps[this.position]?.bgm || '', true).catch(() => {});
    } else {
      this.bgmAudio.pause();
    }
  }

  replayVoice(): void {
    if (!this.currentVoiceTag) return;
    if (this.voiceAudio.src) { this.voiceAudio.currentTime = 0; this.voiceAudio.play().catch(() => {}); }
    else this.playStepAudio(this.steps[this.position] || {}, this.renderToken);
  }

  async next(): Promise<void> {
    if (this.destroyed || !this.steps.length) return;
    if (!this.backlogOverlay.hidden) { this.toggleBacklog(false); return; }
    if (this.position < this.steps.length - 1) await this.goToRaw(this.position + 1);
    else { this.toggleAuto(false); this.hint.textContent = '終'; }
  }

  async previous(): Promise<void> {
    if (this.destroyed || !this.steps.length) return;
    if (this.position > 0) await this.goToRaw(this.position - 1);
  }

  async restart(): Promise<void> {
    if (this.destroyed) return;
    this.currentBg = ''; this.currentBgm = '';
    this.bgmAudio.pause();
    this.toggleBacklog(false);
    await this.goToRaw(0, true);
  }

  fail(err: Error): void {
    const p = node('p', 'note', err?.message || String(err));
    p.setAttribute('role', 'alert');
    this.host.appendChild(p);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderToken++;
    this.clearAutoTimer();
    this.events.abort();
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.resizeObs?.disconnect();
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    for (const [, e] of this.renderedSlots) { try { e.sp?.destroy(); } catch { /* ignore */ } }
    this.renderedSlots.clear();
    for (const a of [this.voiceAudio, this.extraVoiceAudio, this.bgmAudio, this.sfxAudio, this.loopSfxAudio]) { try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ } }
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.host.replaceChildren();
  }
}
