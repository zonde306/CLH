import { Spine } from '@pixi-spine/runtime-3.8';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { SpineCanvasStage, acquireSpine, releaseSpine, playSpineAnim, type SpineAsset } from './spine38.ts';

interface StoryLineModel {
  key: string;
  model: string;
  modelName: string;
  anim: string;
  pos: number;
  scale?: number;
}

interface StoryLine {
  id?: number;
  speaker?: string;
  text?: string;
  narration?: boolean;
  bg?: string;
  voice?: string;
  zoom?: number;
  camX?: number;
  camY?: number;
  models?: StoryLineModel[];
}

interface StoryData {
  id?: string;
  title?: string;
  subtitle?: string;
  kind?: string;
  lines?: StoryLine[];
}

interface StoryPlayerOptions {
  asset: (rel: string) => string;
  assetRoot: string;
  positionKey?: string;
  onError?: (err: Error) => void;
}

interface StageActor {
  key: string;
  modelName: string;
  anim: string;
  pos: number;
  sp: Spine;
  entry: SpineAsset;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Story player for eroticjourneyr Timeline commands (H Spine + camera, backgrounds, voice lines). */
export class EjrStoryPlayer {
  host: HTMLElement;
  options: StoryPlayerOptions;
  data: StoryData | null = null;
  lines: StoryLine[] = [];
  index = 0;

  wrap: HTMLDivElement;
  stageEl: HTMLDivElement;
  bgImg: HTMLImageElement;
  bgEmpty: HTMLDivElement;
  cameraEl: HTMLDivElement;
  actorHost: HTMLDivElement;
  badgeEl: HTMLSpanElement;
  animSelect: HTMLSelectElement;
  nameEl: HTMLDivElement;
  textEl: HTMLDivElement;
  replayBtn: HTMLButtonElement;
  posEl: HTMLSpanElement;
  controls: StoryControls;
  voiceBtn: HTMLButtonElement;
  autoBtn: HTMLButtonElement;
  backlogBtn: HTMLButtonElement;
  backlogEl: HTMLDivElement;

  spineStage: SpineCanvasStage;
  actors = new Map<string, StageActor>();
  pendingByKey = new Map<string, string>();
  actorGen = 0;

  voiceAudio: HTMLAudioElement;
  voiceOn = true;
  autoOn = false;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  currentBgUrl = '';
  destroyed = false;
  backlogOpen = false;
  abort = new AbortController();

  constructor(host: HTMLElement, options: StoryPlayerOptions, _metadata?: unknown) {
    this.host = host;
    this.options = options;

    this.wrap = el('div', 'ejr-story-wrap');
    this.stageEl = el('div', 'ejr-stage');
    this.bgImg = el('img', 'ejr-bg');
    this.bgImg.alt = '';
    this.bgEmpty = el('div', 'ejr-bg-empty');
    this.cameraEl = el('div', 'ejr-camera');
    this.actorHost = el('div', 'ejr-actors');
    this.cameraEl.appendChild(this.actorHost);

    const topOverlay = el('div', 'ejr-stage-top');
    this.badgeEl = el('span', 'ejr-badge', '剧情');
    this.animSelect = el('select', 'ejr-anim-select');
    this.animSelect.setAttribute('aria-label', '切换当前模型动作');
    this.animSelect.hidden = true;
    topOverlay.append(this.badgeEl, this.animSelect);

    this.stageEl.append(this.bgEmpty, this.bgImg, this.cameraEl, topOverlay);

    const dialogBox = el('div', 'ejr-dialog');
    const nameRow = el('div', 'ejr-name-row');
    this.nameEl = el('div', 'ejr-speaker');
    this.replayBtn = el('button', 'ejr-replay-btn', '▷ 重播语音');
    this.replayBtn.type = 'button';
    this.replayBtn.hidden = true;
    nameRow.append(this.nameEl, this.replayBtn);
    this.textEl = el('div', 'ejr-text');
    dialogBox.append(nameRow, this.textEl);

    this.posEl = el('span', 'ejr-pos');
    this.controls = new StoryControls(this.host, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, {
      position: this.posEl,
      onError: err => this.options.onError?.(err),
    });

    const nav = this.controls.element.querySelector('.story-controls-navigation') || this.controls.element;
    this.voiceBtn = el('button', 'secondary-button', '语音：开');
    this.voiceBtn.type = 'button';
    this.voiceBtn.setAttribute('aria-label', '切换剧情语音');
    this.autoBtn = el('button', 'secondary-button', '自动：关');
    this.autoBtn.type = 'button';
    this.autoBtn.setAttribute('aria-label', '切换自动播放');
    this.backlogBtn = el('button', 'secondary-button', '日志');
    this.backlogBtn.type = 'button';
    this.backlogBtn.setAttribute('aria-label', '打开对话日志');
    nav.append(this.voiceBtn, this.autoBtn, this.backlogBtn);

    this.backlogEl = el('div', 'ejr-backlog');
    this.backlogEl.hidden = true;
    this.wrap.append(this.stageEl, dialogBox, this.controls.element, this.backlogEl);
    host.replaceChildren(this.wrap);

    this.spineStage = new SpineCanvasStage(this.actorHost, 1280, 720);
    this.spineStage.onTick = dt => {
      for (const a of this.actors.values()) {
        try { a.sp.update(dt); } catch { /* ignore */ }
      }
    };

    this.voiceAudio = new Audio();

    this.abort.signal.addEventListener('abort', () => { /* noop marker */ }, { once: true });
    dialogBox.addEventListener('click', () => this.next(), { signal: this.abort.signal });
    this.stageEl.addEventListener('click', ev => {
      if ((ev.target as HTMLElement).closest('select, button')) return;
      this.next();
    }, { signal: this.abort.signal });

    this.replayBtn.addEventListener('click', ev => { ev.stopPropagation(); this.playCurrentVoice(); }, { signal: this.abort.signal });
    this.voiceBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleVoice(); }, { signal: this.abort.signal });
    this.autoBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleAuto(); }, { signal: this.abort.signal });
    this.backlogBtn.addEventListener('click', ev => { ev.stopPropagation(); this.toggleBacklog(); }, { signal: this.abort.signal });
    this.animSelect.addEventListener('change', ev => {
      ev.stopPropagation();
      const value = this.animSelect.value;
      for (const a of this.actors.values()) {
        if (Number(a.modelName) >= 1000000 || this.actors.size === 1) {
          a.anim = playSpineAnim(a.sp, a.entry, value);
        }
      }
      this.layoutActors();
      this.spineStage.renderNow();
    }, { signal: this.abort.signal });

    document.addEventListener('keydown', ev => this.onKeyDown(ev), { capture: true, signal: this.abort.signal });
    window.addEventListener('resize', () => { this.layoutActors(); this.spineStage.renderNow(); }, { signal: this.abort.signal });
  }

  private onKeyDown(ev: KeyboardEvent): void {
    if (this.destroyed || !this.host.isConnected) return;
    const dialog = this.host.closest('dialog');
    if (dialog && !dialog.open) return;
    const tag = (ev.target as HTMLElement | null)?.tagName || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (ev.key === 'Escape' && this.backlogOpen) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      this.toggleBacklog(false);
      return;
    }
    if (this.backlogOpen) return;
    if (ev.key === 'ArrowRight' || ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); this.next(); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); ev.stopPropagation(); this.previous(); }
  }

  async load(data: StoryData): Promise<void> {
    this.data = data || {};
    this.lines = Array.isArray(this.data.lines) ? this.data.lines : [];
    let start = 0;
    try {
      const saved = Number(localStorage.getItem(this.options.positionKey || '') || '');
      if (Number.isInteger(saved) && saved >= 0 && saved < this.lines.length) start = saved;
    } catch { /* ignore storage error */ }
    this.index = start;
    if (this.lines.length) this.goTo(start, false);
    else {
      this.nameEl.textContent = '';
      this.textEl.textContent = '该剧情没有可播放的台词步骤。';
      this.updateControlsState();
    }
    this.badgeEl.textContent = this.data.kind === 'h' ? 'R18 动态场景' : this.data.kind === 'prologue' ? '主线序章' : '角色剧情';
  }

  fail(error: unknown): void {
    const p = el('p', 'note', error instanceof Error ? error.message : String(error));
    p.setAttribute('role', 'alert');
    this.host.replaceChildren(p);
  }

  private updateControlsState(): void {
    this.controls.previous.disabled = this.lines.length === 0 || this.index <= 0;
    this.controls.next.disabled = this.lines.length === 0 || this.index >= this.lines.length - 1;
    this.controls.restart.disabled = this.lines.length === 0;
    this.posEl.textContent = this.lines.length ? `${this.index + 1} / ${this.lines.length}` : '0 / 0';
  }

  goTo(idx: number, persist = true): void {
    if (!this.lines.length) return;
    const nextIdx = Math.max(0, Math.min(this.lines.length - 1, idx));
    this.index = nextIdx;
    if (persist) {
      try { if (this.options.positionKey) localStorage.setItem(this.options.positionKey, String(nextIdx)); } catch { /* ignore */ }
    }
    this.renderLine(this.lines[nextIdx]);
    this.updateControlsState();
    this.scheduleAuto();
    if (this.backlogOpen) this.renderBacklog();
  }

  next(): void {
    if (this.index < this.lines.length - 1) this.goTo(this.index + 1);
    else if (this.autoOn) this.toggleAuto();
  }

  previous(): void { if (this.index > 0) this.goTo(this.index - 1); }
  restart(): void { this.goTo(0); }

  private renderLine(line: StoryLine): void {
    const speaker = line.speaker || '';
    this.nameEl.textContent = speaker || '旁白';
    this.nameEl.classList.toggle('ejr-narration-name', !speaker);
    this.textEl.textContent = line.text || '';
    this.replayBtn.hidden = !line.voice;

    const bg = line.bg || '';
    const url = bg ? this.options.asset(bg) : '';
    if (url !== this.currentBgUrl) {
      this.currentBgUrl = url;
      if (url) {
        this.bgImg.src = url;
        this.bgImg.style.opacity = '1';
        this.bgEmpty.style.opacity = '0';
      } else {
        this.bgImg.removeAttribute('src');
        this.bgImg.style.opacity = '0';
        this.bgEmpty.style.opacity = '1';
      }
    }

    const zoom = line.zoom && line.zoom > 0 ? Math.min(2.4, Math.max(0.7, line.zoom)) : 1;
    const tx = -(line.camX || 0) * 0.6;
    const ty = (line.camY || 0) * 0.5;
    this.cameraEl.style.transform = zoom === 1 && tx === 0 && ty === 0
      ? 'none'
      : `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${zoom.toFixed(3)})`;

    this.syncActors(line);
    this.updateAnimSelect(line);
    this.playCurrentVoice();
  }

  private removeActor(key: string): void {
    const a = this.actors.get(key);
    if (!a) return;
    this.actors.delete(key);
    try { this.spineStage.holder.removeChild(a.sp); a.sp.destroy(); } catch { /* ignore */ }
    releaseSpine(a.entry);
  }

  private syncActors(line: StoryLine): void {
    const gen = ++this.actorGen;
    const specs = line.models || [];
    const wantedKeys = new Set(specs.map(m => m.key));
    for (const key of Array.from(this.actors.keys())) {
      if (!wantedKeys.has(key)) this.removeActor(key);
    }
    for (const [key, pendingModel] of Array.from(this.pendingByKey.entries())) {
      if (!wantedKeys.has(key) || !specs.some(s => s.key === key && s.modelName === pendingModel)) {
        this.pendingByKey.delete(key);
      }
    }

    for (const m of specs) {
      if (!m.modelName) continue;
      const existing = this.actors.get(m.key);
      if (existing && existing.modelName === m.modelName) {
        existing.pos = m.pos;
        if (m.anim && existing.anim !== m.anim) {
          existing.anim = playSpineAnim(existing.sp, existing.entry, m.anim);
        }
        continue;
      }
      if (this.pendingByKey.get(m.key) === m.modelName) continue;
      if (existing) this.removeActor(m.key);
      this.pendingByKey.set(m.key, m.modelName);
      const modelName = m.modelName;
      const files = { skel: `models/${modelName}/skeleton.skel`, atlas: `models/${modelName}/atlas.atlas` };
      acquireSpine(this.options.assetRoot, files).then(entry => {
        if (this.pendingByKey.get(m.key) === modelName) this.pendingByKey.delete(m.key);
        if (this.destroyed || gen !== this.actorGen || !this.host.isConnected) { releaseSpine(entry); return; }
        const sp = new Spine(entry.skeletonData);
        this.spineStage.holder.addChild(sp);
        const anim = playSpineAnim(sp, entry, m.anim || entry.defaultAnimation);
        this.actors.set(m.key, { key: m.key, modelName, anim, pos: m.pos, sp, entry });
        this.layoutActors();
        this.updateAnimSelect(this.lines[this.index] || line);
        this.spineStage.renderNow();
      }).catch(err => {
        if (this.pendingByKey.get(m.key) === modelName) this.pendingByKey.delete(m.key);
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    }
    this.layoutActors();
  }

  private layoutActors(): void {
    if (!this.spineStage || this.spineStage.destroyed) return;
    const list = Array.from(this.actors.values());
    const W = this.spineStage.screenW, H = this.spineStage.screenH;
    for (const a of list) {
      try { a.sp.update(0); } catch { /* ignore */ }
      a.sp.skeleton.updateWorldTransform();
      const b = a.sp.getLocalBounds();
      const bw = Math.max(1, b.width || 1), bh = Math.max(1, b.height || 1);
      const isH = Number(a.modelName) >= 1000000;
      let s: number, cx: number, cy: number;
      if (list.length === 1) {
        cx = W * 0.5;
        cy = isH ? H * 0.52 : H * 0.99;
        s = isH ? Math.min((W * 0.94) / bw, (H * 0.96) / bh) * 1.06 : Math.min((W * 0.72) / bw, (H * 0.98) / bh);
      } else {
        cx = a.pos <= -0.5 ? W * 0.23 : a.pos >= 0.5 ? W * 0.77 : W * 0.5;
        cy = isH ? H * 0.52 : H * 0.99;
        s = isH ? Math.min((W * 0.55) / bw, (H * 0.86) / bh) : Math.min((W * 0.52) / bw, (H * 0.95) / bh);
      }
      if (isH) a.sp.position.set(cx - (b.x + bw * 0.5) * s, cy - (b.y + bh * 0.5) * s);
      else a.sp.position.set(cx - (b.x + bw * 0.5) * s, cy - (b.y + bh) * s);
      a.sp.scale.set(s, s);
    }
  }

  private updateAnimSelect(line: StoryLine): void {
    const specs = line.models || [];
    const hModel = specs.find(m => Number(m.modelName) >= 1000000);
    const targetModel = hModel || specs[0];
    if (!targetModel) { this.animSelect.hidden = true; return; }
    const view = Array.from(this.actors.values()).find(a => a.modelName === targetModel.modelName);
    const anims = view ? view.entry.animations : [];
    if (!anims.length) { this.animSelect.hidden = true; return; }
    const prev = this.animSelect.value;
    const wanted = targetModel.anim && anims.includes(targetModel.anim) ? targetModel.anim : (prev && anims.includes(prev) ? prev : anims[0]);
    if (this.animSelect.options.length !== anims.length || Array.from(this.animSelect.options).some((o, i) => o.value !== anims[i])) {
      this.animSelect.replaceChildren(...anims.map(a => new Option(a, a)));
    }
    this.animSelect.value = wanted;
    this.animSelect.hidden = false;
  }

  private playCurrentVoice(): void {
    const line = this.lines[this.index];
    this.voiceAudio.pause();
    if (line && line.voice && this.voiceOn) {
      this.voiceAudio.src = this.options.asset(line.voice);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => { /* autoplay unlocked after user gesture */ });
    }
  }

  private toggleVoice(): void {
    this.voiceOn = !this.voiceOn;
    this.voiceBtn.textContent = this.voiceOn ? '语音：开' : '语音：关';
    if (!this.voiceOn) this.voiceAudio.pause();
    else this.playCurrentVoice();
    this.scheduleAuto();
  }

  private scheduleAuto(): void {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (!this.autoOn || this.destroyed) return;
    const line = this.lines[this.index];
    if (!line) return;
    const base = Math.max(2600, Math.min(11000, (line.text || '').length * 110));
    const wait = line.voice && this.voiceOn ? base + 1500 : base;
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      if (this.destroyed || !this.autoOn) return;
      if (this.voiceOn && line.voice && !this.voiceAudio.paused && !this.voiceAudio.ended) {
        this.voiceAudio.addEventListener('ended', () => this.next(), { once: true });
        return;
      }
      this.next();
    }, wait);
  }

  private toggleAuto(): void {
    this.autoOn = !this.autoOn;
    this.autoBtn.textContent = this.autoOn ? '自动：开' : '自动：关';
    this.scheduleAuto();
  }

  private toggleBacklog(force?: boolean): void {
    this.backlogOpen = typeof force === 'boolean' ? force : !this.backlogOpen;
    this.backlogEl.hidden = !this.backlogOpen;
    this.backlogBtn.setAttribute('aria-pressed', String(this.backlogOpen));
    if (this.backlogOpen) this.renderBacklog();
  }

  private renderBacklog(): void {
    this.backlogEl.replaceChildren();
    const head = el('div', 'ejr-backlog-head');
    head.append(el('strong', '', '对话日志（点击任意行跳转）'));
    const close = el('button', 'secondary-button', '关闭日志');
    close.type = 'button';
    close.addEventListener('click', () => this.toggleBacklog(false), { signal: this.abort.signal });
    head.appendChild(close);
    this.backlogEl.appendChild(head);
    const list = el('div', 'ejr-backlog-list');
    for (let i = 0; i <= this.index && i < this.lines.length; i++) {
      const line = this.lines[i];
      const item = el('button', i === this.index ? 'ejr-backlog-item ejr-current' : 'ejr-backlog-item');
      item.type = 'button';
      item.append(el('span', 'ejr-backlog-name', line.speaker || '旁白'), el('span', 'ejr-backlog-text', line.text || ''));
      item.addEventListener('click', () => { this.toggleBacklog(false); this.goTo(i); }, { signal: this.abort.signal });
      list.appendChild(item);
    }
    this.backlogEl.appendChild(list);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort.abort();
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    try { this.voiceAudio.pause(); this.voiceAudio.removeAttribute('src'); this.voiceAudio.load(); } catch { /* ignore */ }
    for (const key of Array.from(this.actors.keys())) this.removeActor(key);
    this.actors.clear();
    this.spineStage.destroy();
    this.controls.destroy();
    if (document.fullscreenElement && this.host.contains(document.fullscreenElement)) {
      document.exitFullscreen().catch(() => { /* ignore */ });
    }
    this.host.replaceChildren();
  }
}
