import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  makeMediaResolver, assetUrl, loadSpineFromMedia, createSpine41, applyPoseOnce, computeBounds,
} from './spine41.ts';

interface IcgPhase {
  AnimationName?: string;
  IsLoop?: number | boolean;
  SpineSpeedFactor?: number;
  speakerText?: string;
  dialogueText?: string;
  AudioKey?: string;
  VOLoopAudio?: string;
  SFXLoopAudio?: string[];
  SFXLoopAudioSpeedFactor?: number;
}

export interface IcgConfig {
  infoId: number;
  charId: number;
  spineCharId: number;
  spineCgIndex: number;
  ClicksToFinish: number;
  ClickDecayDelay: number;
  ClickDecayPerSecond: number;
  ClicksToActiveState: number;
  ClicksToIntenseState: number;
  States: IcgPhase[];
  EndingStates: IcgPhase[];
}

export class InteractiveCGPlayer {
  host: HTMLElement;
  dialog: HTMLDialogElement;
  assetRoot: string;
  resolveMedia: (kind: string, u: string) => Promise<any>;
  app: any = null;
  sp: any = null;
  spHolder: any = null;
  bounds = { x: 0, y: 0, width: 2000, height: 1000 };
  events = new AbortController();

  phases: IcgPhase[] = [];
  phaseIdx = 0;
  clicksInPhase = 0;
  lastClickAt = 0;
  autoClick = false;
  autoTimer: number | null = null;
  rafId: number | null = null;
  lastTick = 0;

  oneShotAudio: HTMLAudioElement;
  loopVoice: HTMLAudioElement;
  loopSfx: HTMLAudioElement;
  audioEnabled = true;

  progressFill: HTMLElement;
  phaseLabel: HTMLElement;
  clickCounter: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  phaseButtons: HTMLButtonElement[] = [];
  autoBtn: HTMLButtonElement;
  statusEl: HTMLElement;
  destroyed = false;
  loadToken = 0;

  constructor(assetRoot: string) {
    this.assetRoot = assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    this.dialog = document.createElement('dialog');
    this.dialog.className = 'zn-icg-dialog';
    const wrap = document.createElement('div');
    wrap.className = 'zn-icg-wrap';

    const head = document.createElement('div');
    head.className = 'zn-icg-head';
    this.phaseLabel = document.createElement('strong');
    this.phaseLabel.className = 'zn-icg-phase-label';
    head.appendChild(this.phaseLabel);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'secondary-button';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', () => this.close(), { signal: this.events.signal });
    head.appendChild(closeBtn);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'zn-icg-status';
    this.statusEl.textContent = '正在加载互动 CG 模型…';

    const canvasBox = document.createElement('div');
    canvasBox.className = 'zn-icg-canvas-box';
    canvasBox.appendChild(this.statusEl);
    canvasBox.addEventListener('pointerdown', e => {
      e.preventDefault();
      this.click();
    }, { signal: this.events.signal });

    const meter = document.createElement('div');
    meter.className = 'zn-icg-meter';
    this.progressFill = document.createElement('div');
    this.progressFill.className = 'zn-icg-meter-fill';
    meter.appendChild(this.progressFill);
    this.clickCounter = document.createElement('span');
    this.clickCounter.className = 'zn-icg-clicks';
    this.clickCounter.textContent = '0 次点击';

    const phaseBar = document.createElement('div');
    phaseBar.className = 'zn-icg-phase-bar';

    const bar = document.createElement('div');
    bar.className = 'zn-icg-dialogue';
    this.speakerEl = document.createElement('strong');
    this.speakerEl.className = 'zn-icg-speaker';
    this.textEl = document.createElement('p');
    this.textEl.className = 'zn-icg-text';
    bar.append(this.speakerEl, this.textEl);

    const tools = document.createElement('div');
    tools.className = 'zn-icg-tools';
    this.autoBtn = document.createElement('button');
    this.autoBtn.type = 'button';
    this.autoBtn.className = 'secondary-button';
    this.autoBtn.textContent = '自动互动：关';
    this.autoBtn.addEventListener('click', () => this.toggleAuto(), { signal: this.events.signal });
    const audioBtn = document.createElement('button');
    audioBtn.type = 'button';
    audioBtn.className = 'secondary-button';
    audioBtn.textContent = '声音：开';
    audioBtn.addEventListener('click', () => {
      this.audioEnabled = !this.audioEnabled;
      audioBtn.textContent = this.audioEnabled ? '声音：开' : '声音：关';
      if (this.audioEnabled) this.applyPhaseAudio();
      else { this.loopVoice.pause(); this.loopSfx.pause(); this.oneShotAudio.pause(); }
    }, { signal: this.events.signal });
    const replayBtn = document.createElement('button');
    replayBtn.type = 'button';
    replayBtn.className = 'secondary-button';
    replayBtn.textContent = '重播语音';
    replayBtn.addEventListener('click', () => this.playPhaseOneShot(true), { signal: this.events.signal });
    const hint = document.createElement('span');
    hint.className = 'zn-icg-hint';
    hint.textContent = '提示：点击画面增加互动进度，自动推进阶段；也可点击下方阶段按钮直接切换。';
    tools.append(this.autoBtn, audioBtn, replayBtn, hint);

    wrap.append(head, canvasBox, meter, this.clickCounter, phaseBar, bar, tools);
    this.dialog.appendChild(wrap);
    document.body.appendChild(this.dialog);
    this.phaseBarEl = phaseBar;
  }

  phaseBarEl: HTMLElement;

  async open(cfg: IcgConfig): Promise<void> {
    this.dialog.dataset.infoId = String(cfg.infoId);
    this.phases = [...(cfg.States || []), ...(cfg.EndingStates || [])].map(p => ({ ...p }));
    const t0 = Math.max(3, Number(cfg.ClicksToActiveState || 5));
    const t1 = Math.max(4, Number(cfg.ClicksToIntenseState || 10));
    const tf = Math.max(8, Number(cfg.ClicksToFinish || 25));
    this.thresholds = [t0, t1, Math.max(t1, Math.round(tf * 0.6)), Math.max(t1 + 2, Math.round(tf * 0.8)), 999999];
    this.phaseIdx = 0;
    this.clicksInPhase = 0;
    this.renderPhaseButtons();
    if (!this.dialog.open) this.dialog.showModal();

    this.ensureApp();
    const token = ++this.loadToken;
    try {
      const key = `${cfg.spineCharId}:${cfg.spineCgIndex}`;
      const res = await this.resolveMedia('cg', key);
      const assetData = await loadSpineFromMedia(`${this.assetRoot}|cg|${key}`, this.assetRoot, res);
      if (this.destroyed || token !== this.loadToken) return;
      if (this.sp) { this.spHolder.removeChild(this.sp); this.sp.destroy(); }
      this.sp = createSpine41(assetData);
      this.spBounds = assetData.bounds;
      this.spHolder.addChild(this.sp);
      this.statusEl.hidden = true;
      this.applyPhase(0, true);
      this.startLoop();
    } catch (err) {
      this.statusEl.textContent = `加载失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  spBounds = { x: 0, y: 0, width: 2000, height: 1000 };

  ensureApp(): void {
    if (this.app) return;
    const box = this.dialog.querySelector('.zn-icg-canvas-box') as HTMLElement;
    this.app = new PIXI.Application({
      width: 1280, height: 800, backgroundAlpha: 0, antialias: true, autoStart: false,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true, resizeTo: box,
    });
    this.app.view.style.width = '100%';
    this.app.view.style.height = '100%';
    this.app.view.style.display = 'block';
    box.insertBefore(this.app.view, this.statusEl);
    this.spHolder = new PIXI.Container();
    this.app.stage.addChild(this.spHolder);
    this.oneShotAudio = new Audio();
    this.loopVoice = new Audio(); this.loopVoice.loop = true;
    this.loopSfx = new Audio(); this.loopSfx.loop = true; this.loopSfx.volume = 0.55;
    this.resizeObserver = new ResizeObserver(() => { this.layout(); });
    this.resizeObserver.observe(box);
  }

  resizeObserver: ResizeObserver | null = null;

  layout(): void {
    if (!this.sp || !this.app) return;
    const w = this.app.renderer.screen.width || 1280;
    const h = this.app.renderer.screen.height || 800;
    const b = computeBounds(this.sp, this.spBounds);
    const s = Math.min(w / b.width, h / b.height) * 0.97;
    this.sp.scale.set(s, s);
    this.sp.position.set(w / 2 - (b.x + b.width / 2) * s, h / 2 - (b.y + b.height / 2) * s);
  }

  renderPhaseButtons(): void {
    this.phaseBarEl.replaceChildren();
    this.phaseButtons = [];
    const names = ['① 慢速', '② 快速', '③ 加速', '④ 高潮', '⑤ 事后'];
    this.phases.forEach((_p, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'secondary-button zn-icg-phase-btn';
      btn.textContent = names[i] || `阶段 ${i + 1}`;
      btn.dataset.phaseIdx = String(i);
      btn.addEventListener('click', () => this.applyPhase(i, true), { signal: this.events.signal });
      this.phaseBarEl.appendChild(btn);
      this.phaseButtons.push(btn);
    });
  }

  thresholdForPhase(idx: number): number {
    return this.thresholds[idx] || 20;
  }

  thresholds: number[] = [5, 6, 15, 20, 999999];

  applyPhase(idx: number, userInitiated = false): void {
    if (!this.phases.length) return;
    this.phaseIdx = Math.max(0, Math.min(this.phases.length - 1, idx));
    this.clicksInPhase = 0;
    const st = this.phases[this.phaseIdx];
    if (this.sp && st.AnimationName) {
      const animNames: string[] = this.sp.skeleton.data.animations.map((a: { name: string }) => a.name);
      const target = animNames.includes(st.AnimationName) ? st.AnimationName : (animNames[this.phaseIdx] || animNames[0] || '');
      if (target) this.sp.state.setAnimation(0, target, Boolean(st.IsLoop ?? true));
    } else if (this.sp && this.phaseIdx === 0) {
      const animNames: string[] = this.sp.skeleton.data.animations.map((a: { name: string }) => a.name);
      if (animNames.length) this.sp.state.setAnimation(0, animNames[0], true);
    }
    if (this.sp?.state) {
      this.sp.state.timeScale = Number(st.SpineSpeedFactor || 1);
      applyPoseOnce(this.sp);
    }
    this.layout();
    const names = ['阶段 1 · 慢速', '阶段 2 · 快速', '阶段 3 · 加速', '阶段 4 · 高潮', '阶段 5 · 事后'];
    this.phaseLabel.textContent = `${names[this.phaseIdx] || `阶段 ${this.phaseIdx + 1}`}`;
    for (let i = 0; i < this.phaseButtons.length; i++) this.phaseButtons[i].classList.toggle('is-active', i === this.phaseIdx);
    this.speakerEl.textContent = st.speakerText || '';
    this.textEl.textContent = st.dialogueText || '';
    this.updateMeter(this.thresholdForPhase(this.phaseIdx));
    if (this.audioEnabled || userInitiated) this.applyPhaseAudio();
    try { this.app?.render(); } catch { /* ignore */ }
  }

  applyPhaseAudio(): void {
    if (!this.audioEnabled) return;
    const st = this.phases[this.phaseIdx];
    if (!st) return;
    const voKey = st.VOLoopAudio || '';
    if (voKey) {
      this.resolveMedia('voice', voKey).then(r => {
        if (!this.audioEnabled || !this.dialog.open || this.phases[this.phaseIdx] !== st) return;
        const url = this.libraryAsset(r.file);
        if (this.loopVoice.dataset.key !== voKey || !this.loopVoice.src) {
          this.loopVoice.dataset.key = voKey;
          this.loopVoice.src = url;
          this.loopVoice.currentTime = 0;
        }
        this.loopVoice.play().catch(() => {});
      }).catch(() => {});
    } else {
      this.loopVoice.pause();
    }
    const sfxList = st.SFXLoopAudio || [];
    const sfxKey = sfxList[0] || '';
    if (sfxKey) {
      this.resolveMedia('sfx', sfxKey).then(r => {
        if (!this.audioEnabled || !this.dialog.open || this.phases[this.phaseIdx] !== st) return;
        const url = this.libraryAsset(r.file);
        this.loopSfx.playbackRate = Number(st.SFXLoopAudioSpeedFactor || 1) || 1;
        if (this.loopSfx.dataset.key !== sfxKey || !this.loopSfx.src) {
          this.loopSfx.dataset.key = sfxKey;
          this.loopSfx.src = url;
        }
        this.loopSfx.play().catch(() => {});
      }).catch(() => {});
    } else {
      this.loopSfx.pause();
    }
    this.playPhaseOneShot(true);
  }

  lastOneShotAt = 0;

  playPhaseOneShot(force = false): void {
    const st = this.phases[this.phaseIdx];
    if (!st || !this.audioEnabled) return;
    const key = st.AudioKey || '';
    if (!key) return;
    const now = Date.now();
    if (!force && now - this.lastOneShotAt < 1100) return;
    this.lastOneShotAt = now;
    this.resolveMedia('voice', key).then(r => {
      if (!this.audioEnabled || !this.dialog.open) return;
      this.oneShotAudio.src = this.libraryAsset(r.file);
      this.oneShotAudio.currentTime = 0;
      this.oneShotAudio.play().catch(() => {});
    }).catch(() => {});
  }

  libraryAsset(rel: string): string {
    return assetUrl(this.assetRoot, rel);
  }

  click(): void {
    if (!this.dialog.open) return;
    const now = Date.now();
    this.lastClickAt = now;
    this.clicksInPhase++;
    this.playPhaseOneShot(false);
    const threshold = this.thresholdForPhase(this.phaseIdx);
    if (this.clicksInPhase >= threshold && this.phaseIdx < this.phases.length - 1) {
      this.applyPhase(this.phaseIdx + 1);
    } else {
      this.updateMeter(threshold);
    }
  }

  updateMeter(threshold: number): void {
    let pct = 0;
    if (threshold > 0 && threshold < 100000) pct = Math.min(100, (this.clicksInPhase / threshold) * 100);
    else if (this.phaseIdx === this.phases.length - 1) pct = 100;
    this.progressFill.style.width = `${pct.toFixed(1)}%`;
    this.clickCounter.textContent = this.phaseIdx < this.phases.length - 1 ? `本阶段点击 ${this.clicksInPhase} / ${threshold}（再点击 ${Math.max(0, threshold - this.clicksInPhase)} 次推进阶段）` : '已到达事后阶段 · 可自由切换上方阶段';
  }

  startLoop(): void {
    if (this.rafId !== null) return;
    const tick = (now: number) => {
      if (this.destroyed || !this.dialog.open || !this.app) { this.rafId = null; return; }
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTick ? Math.min(0.1, (now - this.lastTick) / 1000) : 1 / 60;
      this.lastTick = now;
      // Click decay (applied to a temporary progress hint only; keep phase clean).
      if (this.sp) {
        try { this.sp.update(dt); } catch { /* ignore */ }
      }
      try { this.app.render(); } catch { /* ignore */ }
    };
    this.lastTick = performance.now();
    this.rafId = requestAnimationFrame(tick);
  }

  toggleAuto(): void {
    this.autoClick = !this.autoClick;
    this.autoBtn.textContent = this.autoClick ? '自动互动：开' : '自动互动：关';
    this.autoBtn.classList.toggle('is-active', this.autoClick);
    if (this.autoTimer) { clearInterval(this.autoTimer); this.autoTimer = null; }
    if (this.autoClick) {
      this.autoTimer = window.setInterval(() => { if (this.dialog.open) this.click(); }, 110);
    }
  }

  close(): void {
    this.loadToken++;
    if (this.autoClick) this.toggleAuto();
    this.oneShotAudio?.pause();
    this.loopVoice?.pause();
    this.loopSfx?.pause();
    if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    if (this.dialog.open) this.dialog.close();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.close();
    this.destroyed = true;
    this.events.abort();
    this.resizeObserver?.disconnect();
    try { this.sp?.destroy(); } catch { /* ignore */ }
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    this.dialog.remove();
  }
}
