import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Spine, loadSpine42, type SpineMediaBody } from './spine42.ts';
import { makeApiResolver } from './player.ts';

export interface StoryActor {
  pos: number;
  u: string;
}

export interface StoryCg {
  kind: 'spine' | 'image';
  u: string;
  anims?: string[];
}

export interface StoryStep {
  speaker?: string;
  text?: string;
  bg?: string;
  bgm?: string;
  sound?: string;
  se?: string[];
  actors?: StoryActor[];
  cg?: StoryCg | null;
  shake?: boolean;
}

export interface StoryDocument {
  id?: string;
  title?: string;
  steps: StoryStep[];
}

export interface StoryPlayerOptions {
  asset?: (file: string) => string;
  assetRoot?: string;
  positionKey?: string;
  characterName?: string;
  onError?: (error: unknown) => void;
}

interface SlotView {
  u: string;
  sp: Spine;
  holder: PIXI.Container;
  token: number;
}

interface ResolveBody {
  file?: string;
  skel?: string;
  atlas?: string;
  pages?: string[];
  error?: string;
}

function isZero(v: string | undefined): boolean {
  const s = String(v ?? '').trim();
  return !s || s === '0';
}

export class CodenexiaStoryPlayer {
  host: HTMLElement;
  options: StoryPlayerOptions;
  root: HTMLDivElement;
  stage: HTMLDivElement;
  bgImg: HTMLImageElement;
  cgImg: HTMLImageElement;
  dialogueEl: HTMLDivElement;
  speakerEl: HTMLDivElement;
  textEl: HTMLDivElement;
  toolbar: HTMLDivElement;
  posSpan: HTMLSpanElement;
  jumpSelect: HTMLSelectElement;
  autoBtn: HTMLButtonElement;
  muteBtn: HTMLButtonElement;
  statusEl: HTMLDivElement;
  controls: StoryControls;

  app: PIXI.Application | null = null;
  stageRoot: PIXI.Container | null = null;
  cgHolder: PIXI.Container | null = null;
  actorsHolder: PIXI.Container | null = null;
  cgSpine: Spine | null = null;
  slots: Record<string, SlotView> = {};

  bgmAudio: HTMLAudioElement;
  soundAudio: HTMLAudioElement;
  activeSe: HTMLAudioElement[] = [];
  bgmToken = 0;
  soundToken = 0;
  stepToken = 0;
  cgToken = 0;
  curBgKey = '';
  curBgm = '';
  curSound = '';
  curCgKey = '';

  steps: StoryStep[] = [];
  title = '';
  index = 0;
  autoPlay = false;
  muted = false;
  dialogHidden = false;
  destroyed = false;
  assetRoot: string;
  api: (kind: string, u: string) => string;
  resolveCache = new Map<string, Promise<ResolveBody>>();
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  resizeObs: ResizeObserver | null = null;
  private seGen = 0;

  constructor(host: HTMLElement, options: StoryPlayerOptions = {}) {
    this.host = host;
    this.options = options || {};
    this.assetRoot = this.options.assetRoot || 'library/';
    this.api = makeApiResolver(this.assetRoot);

    host.innerHTML = '';
    host.classList.add('cnx-adv-host');

    this.root = document.createElement('div');
    this.root.className = 'cnx-adv';
    // SAFETY: 挂载调试引用供自动化 E2E 与壳层诊断读取播放状态。
    (this.root as HTMLDivElement & { __cnxStory?: CodenexiaStoryPlayer }).__cnxStory = this;

    this.stage = document.createElement('div');
    this.stage.className = 'cnx-adv-stage';
    this.stage.tabIndex = 0;

    this.bgImg = document.createElement('img');
    this.bgImg.className = 'cnx-adv-bg';
    this.bgImg.alt = '';
    this.bgImg.decoding = 'async';
    this.bgImg.hidden = true;

    this.cgImg = document.createElement('img');
    this.cgImg.className = 'cnx-adv-cg';
    this.cgImg.alt = '';
    this.cgImg.decoding = 'async';
    this.cgImg.hidden = true;

    this.dialogueEl = document.createElement('div');
    this.dialogueEl.className = 'cnx-adv-dialogue';
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'cnx-adv-speaker';
    this.textEl = document.createElement('div');
    this.textEl.className = 'cnx-adv-text';
    this.dialogueEl.append(this.speakerEl, this.textEl);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'cnx-adv-status';
    this.statusEl.hidden = true;

    this.stage.append(this.bgImg, this.cgImg, this.dialogueEl, this.statusEl);

    this.toolbar = document.createElement('div');
    this.toolbar.className = 'cnx-adv-toolbar';

    this.autoBtn = document.createElement('button');
    this.autoBtn.type = 'button';
    this.autoBtn.textContent = '自动播放';
    this.autoBtn.addEventListener('click', () => this.toggleAuto());

    this.muteBtn = document.createElement('button');
    this.muteBtn.type = 'button';
    this.muteBtn.textContent = '静音';
    this.muteBtn.addEventListener('click', () => this.toggleMute());

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.textContent = '隐藏文本框';
    hideBtn.addEventListener('click', () => {
      this.dialogHidden = !this.dialogHidden;
      this.root.classList.toggle('cnx-dialog-hidden', this.dialogHidden);
      hideBtn.setAttribute('aria-pressed', String(this.dialogHidden));
    });

    this.jumpSelect = document.createElement('select');
    this.jumpSelect.className = 'cnx-adv-jump';
    this.jumpSelect.setAttribute('aria-label', '跳转到指定句');
    this.jumpSelect.addEventListener('change', () => {
      const idx = Number(this.jumpSelect.value);
      if (Number.isInteger(idx) && idx >= 0) this.showStep(idx);
    });

    this.posSpan = document.createElement('span');
    this.posSpan.className = 'cnx-adv-pos';

    this.toolbar.append(this.autoBtn, this.muteBtn, hideBtn, this.jumpSelect);
    this.root.append(this.stage, this.toolbar);

    this.controls = new StoryControls(this.root, {
      previous: () => this.showStep(this.index - 1),
      next: () => this.showStep(this.index + 1),
      restart: () => this.showStep(0),
    }, { position: this.posSpan, onError: err => this.options.onError?.(err) });
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;
    this.root.append(this.controls.element);
    host.append(this.root);

    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.4;
    this.soundAudio = new Audio();
    this.soundAudio.loop = true;
    this.soundAudio.volume = 0.6;

    this.bgmAudio.addEventListener('error', () => { /* 音频懒加载未完成时静默 */ });
    this.soundAudio.addEventListener('error', () => { /* ignore */ });

    this.stage.addEventListener('click', ev => {
      if (ev.target === this.bgImg || ev.target === this.cgImg || ev.target === this.stage) this.showStep(this.index + 1);
    });
    this.stage.addEventListener('keydown', ev => {
      if (ev.key === 'ArrowRight' || ev.key === ' ' || ev.key === 'Enter') {
        ev.preventDefault();
        this.showStep(this.index + 1);
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        this.showStep(this.index - 1);
      }
    });

    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(this.stage);
  }

  private ensureApp(): void {
    if (this.app) return;
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || 960));
    const h = Math.max(180, Math.round(rect.height || 540));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'cnx-adv-canvas';
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    view.style.position = 'absolute';
    view.style.inset = '0';
    view.style.zIndex = '2';
    this.stage.insertBefore(view, this.dialogueEl);

    this.stageRoot = new PIXI.Container();
    this.cgHolder = new PIXI.Container();
    this.actorsHolder = new PIXI.Container();
    this.stageRoot.addChild(this.cgHolder, this.actorsHolder);
    this.app.stage.addChild(this.stageRoot);
  }

  async load(data: StoryDocument): Promise<void> {
    this.destroyed = false;
    this.title = String(data?.title || '');
    this.steps = Array.isArray(data?.steps) ? data.steps : [];
    this.ensureApp();
    this.jumpSelect.replaceChildren(
      ...this.steps.map((s, i) => {
        const sp = s.speaker ? `【${s.speaker}】` : '';
        const txt = String(s.text || '').replace(/\n/g, ' ').slice(0, 24);
        return new Option(`${i + 1}. ${sp}${txt}`, String(i));
      }),
    );
    this.showStep(0);
  }

  fail(error: unknown): void {
    this.statusEl.hidden = false;
    this.statusEl.textContent = `剧情加载失败：${error instanceof Error ? error.message : String(error)}`;
  }

  private resolveMedia(kind: string, u: string): Promise<ResolveBody> {
    const key = `${kind}|${u}`;
    let p = this.resolveCache.get(key);
    if (!p) {
      p = fetch(this.api(kind, u))
        .then(r => r.json().then(b => ({ ok: r.ok, body: b as ResolveBody })))
        .then(({ ok, body }) => {
          if (!ok || (!body.file && !body.skel)) throw new Error(body?.error || `${kind} 解析失败：${u}`);
          return body;
        })
        .catch(err => {
          this.resolveCache.delete(key);
          throw err;
        });
      this.resolveCache.set(key, p);
    }
    return p;
  }

  private async mediaFileUrl(kind: string, u: string): Promise<string> {
    const body = await this.resolveMedia(kind, u);
    const file = String(body.file || '').replace(/^library\//, '').replace(/^\//, '');
    if (this.options.asset) {
      // options.asset 拼的是 session.library/，对 media/... 相对路径直接可用
      return new URL(this.options.asset(file), location.href).href;
    }
    const base = new URL(this.assetRoot.endsWith('/') ? this.assetRoot : `${this.assetRoot}/`, location.href);
    return new URL(file.split('/').map(encodeURIComponent).join('/'), base).href;
  }

  async showStep(index: number): Promise<void> {
    if (this.destroyed || !this.steps.length) return;
    const nextIdx = Math.max(0, Math.min(this.steps.length - 1, index));
    const changedIndex = nextIdx !== this.index || !this.root.dataset.ready;
    this.index = nextIdx;
    this.stepToken++;
    this.root.dataset.ready = '1';
    const step = this.steps[this.index] || {};

    this.speakerEl.textContent = String(step.speaker || '');
    this.speakerEl.hidden = !step.speaker;
    this.textEl.textContent = String(step.text || '');
    this.posSpan.textContent = `${this.index + 1} / ${this.steps.length}`;
    if (this.jumpSelect.value !== String(this.index)) this.jumpSelect.value = String(this.index);

    if (step.shake) {
      this.stage.classList.remove('cnx-shake');
      // 触发重排以重启动画
      void this.stage.offsetWidth;
      this.stage.classList.add('cnx-shake');
    }

    // 背景
    const bgKey = String(step.bg || '');
    if (bgKey && bgKey !== this.curBgKey) {
      this.curBgKey = bgKey;
      this.applyBg(bgKey);
    }

    // 音频通道（按状态保持，不随换行重播）
    const bgmKey = String(step.bgm || '');
    if (bgmKey !== this.curBgm) {
      this.curBgm = bgmKey;
      this.applyLoopAudio('bgm', bgmKey);
    }
    const soundKey = String(step.sound || '');
    if (soundKey !== this.curSound) {
      this.curSound = soundKey;
      this.applyLoopAudio('sound', soundKey);
    }
    if (changedIndex) this.applySe(Array.isArray(step.se) ? step.se : []);

    // 立绘或 CG
    if (step.cg) {
      await this.applyCg(step.cg);
    } else {
      this.clearCg();
      this.cgImg.hidden = true;
      await this.applyActors(Array.isArray(step.actors) ? step.actors : []);
    }

    // 预取下几句背景
    for (let j = this.index + 1; j < Math.min(this.steps.length, this.index + 5); j++) {
      const nbg = String(this.steps[j]?.bg || '');
      if (nbg && nbg !== this.curBgKey) {
        this.mediaFileUrl('image', nbg).then(url => { const im = new Image(); im.src = url; }).catch(() => {});
      }
    }
  }

  private async applyBg(bgToken: string): Promise<void> {
    try {
      const url = await this.mediaFileUrl('image', bgToken);
      if (this.curBgKey === bgToken) {
        this.bgImg.src = url;
        this.bgImg.hidden = false;
      }
    } catch { /* 背景缺失不阻断文本阅读 */ }
  }

  private async applyLoopAudio(which: 'bgm' | 'sound', id: string): Promise<void> {
    const audio = which === 'bgm' ? this.bgmAudio : this.soundAudio;
    const myToken = which === 'bgm' ? ++this.bgmToken : ++this.soundToken;
    if (isZero(id)) {
      audio.pause();
      audio.removeAttribute('src');
      return;
    }
    try {
      const url = await this.mediaFileUrl('audio', id);
      const curToken = which === 'bgm' ? this.bgmToken : this.soundToken;
      if (curToken !== myToken || this.destroyed) return;
      audio.src = url;
      audio.muted = this.muted;
      await audio.play().catch(() => { /* 浏览器自动播放限制时静默 */ });
    } catch { /* 音频拉取失败不中断剧情 */ }
  }

  private applySe(ids: string[]): void {
    this.seGen++;
    for (const a of this.activeSe) {
      try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ }
    }
    this.activeSe = [];
    const list = ids.filter(id => !isZero(id)).slice(0, 4);
    if (!list.length) return;
    const gen = this.seGen;
    for (const id of list) {
      this.mediaFileUrl('audio', id).then(url => {
        if (this.destroyed || gen !== this.seGen) return;
        const a = new Audio(url);
        a.volume = 0.75;
        a.muted = this.muted;
        this.activeSe.push(a);
        a.play().catch(() => {});
      }).catch(() => {});
    }
  }

  private clearCg(): void {
    this.cgToken++;
    this.curCgKey = '';
    if (this.cgSpine) {
      try { this.cgSpine.parent?.removeChild(this.cgSpine); this.cgSpine.destroy(); } catch { /* ignore */ }
      this.cgSpine = null;
    }
  }

  private async applyCg(cg: StoryCg): Promise<void> {
    for (const k of Object.keys(this.slots)) this.removeSlot(k);
    this.ensureApp();
    if (this.actorsHolder) this.actorsHolder.visible = false;
    const cgKey = `${cg.kind}:${cg.u}:${(cg.anims || []).join(',')}`;
    if (this.curCgKey === cgKey && (cg.kind === 'spine' ? Boolean(this.cgSpine) : (!this.cgImg.hidden && Boolean(this.cgImg.src)))) return;
    const token = ++this.cgToken;

    if (cg.kind === 'image') {
      this.cgImg.hidden = true;
      try {
        const url = await this.mediaFileUrl('image', cg.u);
        if (token !== this.cgToken || this.destroyed) return;
        this.clearCg();
        this.curCgKey = cgKey;
        this.cgImg.src = url;
        this.cgImg.hidden = false;
      } catch { /* 保留背景 */ }
      return;
    }

    this.cgImg.hidden = true;
    try {
      const body = await this.resolveMedia('spine', cg.u);
      const media: SpineMediaBody = { kind: 'spine', skel: String(body.skel), atlas: String(body.atlas), pages: body.pages };
      const loaded = await loadSpine42(cg.u, this.assetRoot, media);
      if (token !== this.cgToken || this.destroyed) return;
      this.clearCg();
      this.curCgKey = cgKey;
      const sp = new Spine(loaded.skeletonData);
      this.cgSpine = sp;
      this.cgHolder!.addChild(sp);
      const anims = (cg.anims || []).map(a => String(a || '').trim()).filter(Boolean);
      const avail = loaded.animations;
      try {
        if (anims.length >= 2) {
          const first = avail.includes(anims[0]) ? anims[0] : avail[0];
          const lastPick = anims[anims.length - 1];
          const last = avail.includes(lastPick) ? lastPick : (avail.find(a => /loop/i.test(a)) || avail[0] || '');
          if (first) sp.state.setAnimation(0, first, false);
          if (last) sp.state.addAnimation(0, last, true, 0);
        } else {
          const single = anims[0] || (avail.find(a => a === 'Loop_mid') || avail.find(a => /loop/i.test(a)) || avail[0] || '');
          if (single) sp.state.setAnimation(0, single, true);
        }
      } catch { /* ignore */ }
      this.layout();
    } catch (err) {
      this.options.onError?.(err);
    }
  }

  private removeSlot(k: string): void {
    const view = this.slots[k];
    if (!view) return;
    try { view.sp.parent?.removeChild(view.sp); view.sp.destroy(); } catch { /* ignore */ }
    delete this.slots[k];
  }

  private async applyActors(actors: StoryActor[]): Promise<void> {
    this.ensureApp();
    if (this.actorsHolder) this.actorsHolder.visible = true;
    const byPos = new Map<string, StoryActor>();
    for (const a of actors) byPos.set(String(Number(a.pos) || 2), a);
    for (const k of Object.keys(this.slots)) if (!byPos.has(k)) this.removeSlot(k);

    await Promise.all([...byPos.entries()].map(async ([k, a]) => {
      const prev = this.slots[k];
      if (prev && prev.u === a.u) return;
      this.removeSlot(k);
      const token = this.stepToken;
      try {
        const body = await this.resolveMedia('spine', a.u);
        const media: SpineMediaBody = { kind: 'spine', skel: String(body.skel), atlas: String(body.atlas), pages: body.pages };
        const loaded = await loadSpine42(a.u, this.assetRoot, media);
        // 若剧情已切到 CG 模式则不再插入立绘
        if (this.destroyed || token !== this.stepToken) return;
        const latest = this.steps[this.index];
        if (latest?.cg) return;
        const stillWanted = (latest?.actors || []).some(x => String(Number(x.pos) || 2) === k);
        if (!stillWanted || this.slots[k]) return;
        const sp = new Spine(loaded.skeletonData);
        const holder = new PIXI.Container();
        holder.addChild(sp);
        this.actorsHolder!.addChild(holder);
        const anims = loaded.animations;
        const idle = anims.includes('Idle') ? 'Idle' : anims[0] || '';
        if (idle) {
          try { sp.state.setAnimation(0, idle, true); } catch { /* ignore */ }
        }
        this.slots[k] = { u: a.u, sp, holder, token };
      } catch (err) {
        this.options.onError?.(err);
      }
    }));
    this.layout();
  }

  layout(): void {
    if (!this.app || this.destroyed) return;
    const rect = this.stage.getBoundingClientRect();
    const w = rect.width || 960;
    const h = rect.height || 540;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    if (this.cgSpine) {
      try {
        this.cgSpine.position.set(0, 0);
        this.cgSpine.scale.set(1, 1);
        const b = this.cgSpine.getLocalBounds();
        if (b && b.width > 1 && b.height > 1) {
          const s = Math.max(w / b.width, h / b.height);
          this.cgSpine.scale.set(s, s);
          this.cgSpine.position.set(w / 2 - (b.x + b.width / 2) * s, h / 2 - (b.y + b.height / 2) * s);
        }
      } catch { /* ignore */ }
    }
    const ratios: Record<string, number> = { '1': 0.25, '2': 0.5, '3': 0.75 };
    for (const [k, view] of Object.entries(this.slots)) {
      const rx = ratios[k] || 0.5;
      try {
        view.sp.position.set(0, 0);
        view.sp.scale.set(1, 1);
        const b = view.sp.getLocalBounds();
        if (b && b.width > 1 && b.height > 1) {
          const s = Math.min((h * 0.94) / b.height, (w * 0.52) / b.width);
          view.sp.scale.set(s, s);
          view.sp.position.set(w * rx - (b.x + b.width / 2) * s, h * 0.99 - (b.y + b.height) * s);
        }
      } catch { /* ignore */ }
    }
  }

  private toggleAuto(): void {
    this.autoPlay = !this.autoPlay;
    this.autoBtn.setAttribute('aria-pressed', String(this.autoPlay));
    this.autoBtn.textContent = this.autoPlay ? '停止自动' : '自动播放';
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.autoPlay) {
      const tick = () => {
        if (!this.autoPlay || this.destroyed) return;
        if (this.index + 1 >= this.steps.length) {
          this.autoPlay = false;
          this.autoBtn.setAttribute('aria-pressed', 'false');
          this.autoBtn.textContent = '自动播放';
          return;
        }
        this.showStep(this.index + 1);
        this.autoTimer = setTimeout(tick, 2300);
      };
      this.autoTimer = setTimeout(tick, 2300);
    }
  }

  private toggleMute(): void {
    this.muted = !this.muted;
    this.bgmAudio.muted = this.muted;
    this.soundAudio.muted = this.muted;
    for (const a of this.activeSe) a.muted = this.muted;
    this.muteBtn.setAttribute('aria-pressed', String(this.muted));
    this.muteBtn.textContent = this.muted ? '取消静音' : '静音';
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.bgmToken++;
    this.soundToken++;
    this.stepToken++;
    this.cgToken++;
    try { this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    try { this.soundAudio.pause(); this.soundAudio.removeAttribute('src'); } catch { /* ignore */ }
    for (const a of this.activeSe) {
      try { a.pause(); a.removeAttribute('src'); } catch { /* ignore */ }
    }
    this.activeSe = [];
    for (const k of Object.keys(this.slots)) this.removeSlot(k);
    this.clearCg();
    try { this.app?.destroy(true); } catch { /* ignore */ }
    this.app = null;
    try { this.controls.destroy(); } catch { /* ignore */ }
    this.root.remove();
  }
}
