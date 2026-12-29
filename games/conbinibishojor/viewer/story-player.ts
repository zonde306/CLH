import { ConbiniSpinePlayer } from './profile.ts';
import { safeSetAnimation } from './spine41.ts';

interface StorySpineSpec {
  slot: number;
  u: string;
  anim?: string;
  loop?: boolean;
  isSay?: boolean;
  size?: number;
  h?: boolean;
}

interface StoryStep {
  idx?: number;
  text?: string;
  narration?: boolean;
  name?: string;
  bg?: string;
  bgFile?: string;
  bgBlack?: boolean;
  curtain?: string;
  spines?: StorySpineSpec[];
  hMotion?: boolean;
  bgmKey?: string;
  bgmFile?: string;
  seKey?: string;
  seFile?: string;
  seLoop?: boolean;
}

interface StoryData {
  id?: string;
  title?: string;
  steps?: StoryStep[];
}

interface StoryPlayerOptions {
  asset: (rel: string) => string;
  assetRoot: string;
  positionKey?: string;
  characterName?: string;
  onError?: (err: Error) => void;
}

interface SlotView {
  host: HTMLDivElement;
  player: ConbiniSpinePlayer;
  u: string;
  anim: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Story player for conbinibishojor Timeline steps: background/CG, 3 Spine slots or full-stage H Spine, BGM + Audio18 SE/voice. */
export class ConbiniStoryPlayer {
  host: HTMLElement;
  options: StoryPlayerOptions;
  data: StoryData | null = null;
  steps: StoryStep[] = [];
  index = 0;

  wrap: HTMLDivElement | null = null;
  stage: HTMLDivElement | null = null;
  bgImg: HTMLImageElement | null = null;
  curtainEl: HTMLDivElement | null = null;
  layerEl: HTMLDivElement | null = null;
  nameEl: HTMLElement | null = null;
  textEl: HTMLElement | null = null;
  posEl: HTMLElement | null = null;
  sliderEl: HTMLInputElement | null = null;
  prevBtn: HTMLButtonElement | null = null;
  nextBtn: HTMLButtonElement | null = null;
  bgmBtn: HTMLButtonElement | null = null;
  seBtn: HTMLButtonElement | null = null;
  autoBtn: HTMLButtonElement | null = null;

  bgAudio: HTMLAudioElement;
  seAudio: HTMLAudioElement;
  bgmOn = true;
  seOn = true;
  currentBgm = '';
  currentSe = '';
  currentBgUrl = '';
  slots = new Map<number, SlotView>();
  autoTimer: number | null = null;
  autoOn = false;
  destroyed = false;
  abort = new AbortController();

  constructor(host: HTMLElement, options: StoryPlayerOptions, _metadata?: unknown) {
    this.host = host;
    this.options = options;
    this.bgAudio = new Audio();
    this.bgAudio.loop = true;
    this.bgAudio.volume = 0.45;
    this.bgAudio.preload = 'auto';
    this.seAudio = new Audio();
    this.seAudio.preload = 'auto';
    this.seAudio.volume = 0.95;
    (host as HTMLElement & { __conbiniStory?: ConbiniStoryPlayer }).__conbiniStory = this;
  }

  buildDom(): void {
    if (this.wrap) return;
    const wrap = el('div', 'cb-wrap');
    const stage = el('div', 'cb-stage');
    const bgImg = el('img', 'cb-bg');
    bgImg.alt = '';
    bgImg.draggable = false;
    const curtainEl = el('div', 'cb-curtain');
    const layerEl = el('div', 'cb-spine-layer');
    const hud = el('div', 'cb-hud');
    const titleSpan = el('span', 'cb-hud-title', this.data?.title || '');
    hud.append(titleSpan);
    stage.append(bgImg, curtainEl, layerEl, hud);
    stage.addEventListener('click', () => this.next());

    const dlg = el('div', 'cb-dialogue');
    dlg.setAttribute('role', 'button');
    dlg.tabIndex = 0;
    this.nameEl = el('div', 'cb-name', '');
    this.textEl = el('p', 'cb-text', '');
    dlg.append(this.nameEl, this.textEl);
    dlg.addEventListener('click', () => this.next());

    const bar = el('div', 'cb-bar');
    bar.addEventListener('click', e => e.stopPropagation());
    this.prevBtn = el('button', 'cb-btn', '上一句');
    this.prevBtn.type = 'button';
    this.nextBtn = el('button', 'cb-btn cb-primary', '下一句');
    this.nextBtn.type = 'button';
    this.sliderEl = el('input', 'cb-slider');
    this.sliderEl.type = 'range';
    this.sliderEl.min = '0';
    this.posEl = el('span', 'cb-pos', '0 / 0');
    this.bgmBtn = el('button', 'cb-btn cb-toggle', 'BGM 开');
    this.bgmBtn.type = 'button';
    this.seBtn = el('button', 'cb-btn cb-toggle', '配音 开');
    this.seBtn.type = 'button';
    this.autoBtn = el('button', 'cb-btn cb-toggle', '自动');
    this.autoBtn.type = 'button';

    this.prevBtn.addEventListener('click', () => this.prev());
    this.nextBtn.addEventListener('click', () => this.next());
    this.bgmBtn.addEventListener('click', () => {
      this.bgmOn = !this.bgmOn;
      this.bgmBtn!.textContent = this.bgmOn ? 'BGM 开' : 'BGM 关';
      this.bgmBtn!.classList.toggle('off', !this.bgmOn);
      this.applyAudio(this.steps[this.index] || {}, false);
    });
    this.seBtn.addEventListener('click', () => {
      this.seOn = !this.seOn;
      this.seBtn!.textContent = this.seOn ? '配音 开' : '配音 关';
      this.seBtn!.classList.toggle('off', !this.seOn);
      this.applyAudio(this.steps[this.index] || {}, false);
    });
    this.autoBtn.addEventListener('click', () => this.toggleAuto());
    this.sliderEl.addEventListener('input', () => {
      const v = Number(this.sliderEl!.value);
      if (Number.isFinite(v)) this.goTo(v);
    });

    bar.append(this.prevBtn, this.nextBtn, this.sliderEl, this.posEl, this.bgmBtn, this.seBtn, this.autoBtn);
    wrap.append(stage, dlg, bar);
    this.host.replaceChildren(wrap);
    this.host.addEventListener('pointerdown', () => {
      // First user gesture inside story unlocks Web Audio / media playback.
      if (this.bgmOn && this.bgAudio.paused && this.bgAudio.src) this.bgAudio.play().catch(() => {});
    }, { signal: this.abort.signal });
    window.addEventListener('keydown', this.onKey, { signal: this.abort.signal });

    this.wrap = wrap;
    this.stage = stage;
    this.bgImg = bgImg;
    this.curtainEl = curtainEl;
    this.layerEl = layerEl;
  }

  onKey = (ev: KeyboardEvent): void => {
    if (this.destroyed || !document.getElementById('story-dialog')?.hasAttribute('open')) return;
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
    if (ev.key === 'ArrowRight' || ev.key === 'Enter') { ev.preventDefault(); this.next(); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); this.prev(); }
    else if (ev.key === ' ' && !(active && active.tagName === 'BUTTON')) { ev.preventDefault(); this.next(); }
  };

  async load(data: StoryData): Promise<void> {
    this.data = data;
    this.steps = Array.isArray(data.steps) ? data.steps : [];
    this.buildDom();
    if (this.sliderEl) this.sliderEl.max = String(Math.max(0, this.steps.length - 1));
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(this.options.positionKey || '') || 0);
      if (Number.isFinite(saved) && saved > 0 && saved < this.steps.length) start = Math.floor(saved);
    } catch { /* storage unavailable */ }
    this.goTo(start, true);
  }

  goTo(idx: number, initial = false): void {
    if (!this.steps.length) return;
    const clamped = Math.max(0, Math.min(this.steps.length - 1, Math.floor(idx)));
    const changed = initial || clamped !== this.index;
    this.index = clamped;
    const step = this.steps[clamped];
    try { localStorage.setItem(this.options.positionKey || '', String(clamped)); } catch { /* ignore */ }

    this.renderBackground(step);
    this.renderSpines(step);
    this.applyAudio(step, changed || initial);

    if (this.nameEl) {
      const nm = (step.name || '').trim();
      this.nameEl.textContent = nm || (step.narration ? '旁白' : '');
      this.nameEl.style.visibility = nm || step.narration ? 'visible' : 'hidden';
    }
    if (this.textEl) this.textEl.textContent = step.text || '（无文本）';
    if (this.posEl) this.posEl.textContent = `${clamped + 1} / ${this.steps.length}`;
    if (this.sliderEl && document.activeElement !== this.sliderEl) this.sliderEl.value = String(clamped);
    if (this.prevBtn) this.prevBtn.disabled = clamped <= 0;
    if (this.nextBtn) {
      this.nextBtn.disabled = clamped >= this.steps.length - 1;
      this.nextBtn.textContent = clamped >= this.steps.length - 1 ? '已完结' : '下一句';
    }
    const hudTitle = this.wrap?.querySelector<HTMLElement>('.cb-hud-title');
    if (hudTitle) hudTitle.textContent = `${this.data?.title || ''}`;
    if (this.autoOn) this.scheduleAuto();
  }

  renderBackground(step: StoryStep): void {
    if (!this.bgImg || !this.curtainEl) return;
    const url = step.bgFile ? this.options.asset(step.bgFile) : '';
    if (url !== this.currentBgUrl) {
      this.currentBgUrl = url;
      if (url) {
        this.bgImg.src = url;
        this.bgImg.style.opacity = '1';
      } else {
        this.bgImg.removeAttribute('src');
        this.bgImg.style.opacity = '0';
      }
    }
    let color = '';
    if (step.curtain) {
      const m = /#[0-9a-fA-F]{6}/.exec(step.curtain);
      if (m) color = m[0];
    }
    if (color) {
      this.curtainEl.style.background = color;
      this.curtainEl.style.opacity = step.bgBlack ? '0.85' : '0.35';
    } else if (step.bgBlack) {
      this.curtainEl.style.background = '#000';
      this.curtainEl.style.opacity = url ? '0.15' : '1';
    } else {
      this.curtainEl.style.opacity = '0';
    }
  }

  renderSpines(step: StoryStep): void {
    if (!this.layerEl) return;
    const wanted = new Map<number, StorySpineSpec>();
    for (const s of step.spines || []) {
      if (s && s.u) wanted.set(Number(s.slot) || 2, s);
    }
    for (const [slotKey, view] of [...this.slots.entries()]) {
      if (!wanted.has(slotKey)) {
        view.player.destroy();
        view.host.remove();
        this.slots.delete(slotKey);
      }
    }
    const anySay = [...wanted.values()].some(s => s.isSay);
    const multi = wanted.size > 1;
    const isHScene = Boolean(step.hMotion || [...wanted.values()].some(s => s.h));

    for (const [slotKey, spec] of wanted) {
      const centerH = Boolean(spec.h || isHScene) && wanted.size === 1;
      const seqPos = spec.u;
      const loop = Boolean(spec.loop) || !/done$|special/i.test(spec.anim || '');
      const dim = multi && anySay && !spec.isSay && !centerH;
      let view = this.slots.get(slotKey);
      if (view && view.u === seqPos && view.host.dataset.center === (centerH ? '1' : '0')) {
        const anim = spec.anim || '';
        if (view.anim !== anim) {
          view.anim = anim;
          this.playSlotAnim(view.player, anim, loop);
        }
        view.host.style.opacity = dim ? '0.86' : '1';
        view.host.style.zIndex = String(slotKey);
        continue;
      }
      if (view) {
        view.player.destroy();
        view.host.remove();
      }
      const hostDiv = el('div', centerH ? 'cb-slot cb-slot-h' : `cb-slot cb-slot-${slotKey}`);
      hostDiv.dataset.center = centerH ? '1' : '0';
      hostDiv.style.zIndex = String(slotKey);
      hostDiv.style.opacity = dim ? '0.86' : '1';
      this.layerEl.appendChild(hostDiv);
      const player = new ConbiniSpinePlayer(hostDiv);
      const model = { mk: 'storySpine', u: spec.u, defaultAnimation: spec.anim || '' };
      view = { host: hostDiv, player, u: seqPos, anim: spec.anim || '' };
      this.slots.set(slotKey, view);
      const expectedAnim = spec.anim || '';
      const expectedLoop = loop;
      player.load(model, { assetRoot: this.options.assetRoot, animation: spec.anim || undefined })
        .then(() => {
          if (this.destroyed || !this.slots.has(slotKey) || this.slots.get(slotKey) !== view) return;
          if (expectedAnim && player.currentAnim !== expectedAnim) this.playSlotAnim(player, expectedAnim, expectedLoop);
        })
        .catch(err => {
          if (this.destroyed || this.slots.get(slotKey) !== view) return;
          this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
        });
    }
  }

  playSlotAnim(player: ConbiniSpinePlayer, anim: string, loop: boolean): void {
    if (!player.sp) return;
    const hasAnim = !!anim && player.sp.skeleton.data.animations.some((a: { name: string }) => a.name === anim);
    let chosen = player.currentAnim || '';
    if (hasAnim || !player.currentAnim) {
      chosen = safeSetAnimation(player.sp, anim, loop, ['r18_pose1_normal', 'normal_idle', 'idle']);
    } else if (player.sp.state?.tracks?.[0]) {
      player.sp.state.tracks[0].loop = loop;
    }
    if (!loop && player.sp.state && !(player.sp.state as { __cbHook?: boolean }).__cbHook) {
      (player.sp.state as { __cbHook?: boolean }).__cbHook = true;
      player.sp.state.addListener({
        complete: (entry: { animation?: { name?: string } }) => {
          const curName = entry?.animation?.name || '';
          if (/special|done$/i.test(curName) && player.sp && player.sp.skeleton.data.findAnimation('normal_idle')) {
            safeSetAnimation(player.sp, 'normal_idle', true);
          }
        },
      });
    }
    void chosen;
    player.layout();
  }

  applyAudio(step: StoryStep, stepChanged: boolean): void {
    const bgm = step.bgmFile || '';
    if (bgm !== this.currentBgm) {
      this.currentBgm = bgm;
      if (bgm) {
        this.bgAudio.src = this.options.asset(bgm);
        this.bgAudio.loop = true;
      } else {
        this.bgAudio.pause();
        this.bgAudio.removeAttribute('src');
      }
    }
    if (this.bgmOn && this.currentBgm) {
      if (this.bgAudio.paused) this.bgAudio.play().catch(() => {});
    } else if (!this.bgmOn) {
      this.bgAudio.pause();
    }

    const se = step.seFile || '';
    const isLoop = Boolean(step.seLoop);
    if (isLoop) {
      if (se !== this.currentSe) {
        this.currentSe = se;
        if (se) {
          this.seAudio.src = this.options.asset(se);
          this.seAudio.loop = true;
          this.seAudio.currentTime = 0;
        } else {
          this.seAudio.pause();
        }
      }
      if (this.seOn && this.currentSe && this.seAudio.paused) this.seAudio.play().catch(() => {});
      if (!this.seOn) this.seAudio.pause();
    } else {
      if (this.currentSe && this.seAudio.loop) {
        this.seAudio.pause();
        this.currentSe = se;
      }
      if (se && this.seOn && (stepChanged || this.seAudio.paused)) {
        this.currentSe = se;
        if (!this.seAudio.src.endsWith(encodeURIComponent(se.split('/').pop() || '')) || this.seAudio.src !== this.options.asset(se)) {
          this.seAudio.src = this.options.asset(se);
        }
        this.seAudio.loop = false;
        try { this.seAudio.currentTime = 0; } catch { /* ignore */ }
        this.seAudio.play().catch(() => {});
      } else if (!se && this.currentSe && !this.seAudio.loop) {
        this.seAudio.pause();
        this.currentSe = '';
      }
    }
  }

  toggleAuto(): void {
    this.autoOn = !this.autoOn;
    if (this.autoBtn) {
      this.autoBtn.classList.toggle('on', this.autoOn);
      this.autoBtn.textContent = this.autoOn ? '停止自动' : '自动';
    }
    this.scheduleAuto();
  }

  scheduleAuto(): void {
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (!this.autoOn || this.destroyed) return;
    const len = (this.steps[this.index]?.text || '').length;
    const delay = Math.min(9000, Math.max(2200, 1600 + len * 120));
    this.autoTimer = window.setTimeout(() => {
      this.autoTimer = null;
      if (!this.autoOn || this.destroyed) return;
      if (this.index >= this.steps.length - 1) { this.toggleAuto(); return; }
      this.next();
    }, delay);
  }

  next(): void {
    if (this.index < this.steps.length - 1) this.goTo(this.index + 1);
    else if (this.autoOn) this.toggleAuto();
  }

  prev(): void {
    if (this.index > 0) this.goTo(this.index - 1);
  }

  fail(err: unknown): void {
    const p = el('p', 'note', `剧情加载失败：${err instanceof Error ? err.message : String(err)}`);
    this.host.replaceChildren(p);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort.abort();
    if (this.autoTimer !== null) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    for (const view of this.slots.values()) {
      view.player.destroy();
      view.host.remove();
    }
    this.slots.clear();
    try { this.bgAudio.pause(); this.bgAudio.removeAttribute('src'); } catch { /* ignore */ }
    try { this.seAudio.pause(); this.seAudio.removeAttribute('src'); } catch { /* ignore */ }
    if ((this.host as HTMLElement & { __conbiniStory?: ConbiniStoryPlayer }).__conbiniStory === this) {
      delete (this.host as HTMLElement & { __conbiniStory?: unknown }).__conbiniStory;
    }
  }
}
