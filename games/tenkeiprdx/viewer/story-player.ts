import * as PIXI from 'pixi.js';
import { Spine } from 'pixi-spine';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { loadSpineData, resolveAudioUrl, resolveImageBundle, resolveSpineBundle } from './player.ts';

const GAME_W = 1280;
const GAME_H = 720;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const assetRootFromOptions = (options: any): string => {
  if (options?.assetRoot) return options.assetRoot;
  if (options?.asset) {
    const probe = options.asset('__probe__');
    return String(probe).replace(/__probe__$/, '');
  }
  return './library/';
};

interface CastActor {
  root: Spine;
  container: PIXI.Container;
  lastAnim: string;
  lastSkin: string;
  loading?: Promise<void>;
}

export class TenkeiStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  assetRoot: string;
  destroyed = false;
  events = new AbortController();

  frameEl: HTMLDivElement;
  stageEl: HTMLDivElement;
  bgImg: HTMLImageElement;
  bgImgPrev: HTMLImageElement;
  insertBox: HTMLDivElement;
  insertImg: HTMLImageElement;
  pixiHost: HTMLDivElement;
  dimOverlay: HTMLDivElement;
  flashEl: HTMLDivElement;
  statusBadge: HTMLDivElement;

  centerText: HTMLDivElement;
  dialogBox: HTMLDivElement;
  speakerEl: HTMLDivElement;
  textEl: HTMLDivElement;
  voiceBtn: HTMLButtonElement;

  toolbar: StoryControls;
  positionEl: HTMLSpanElement;
  autoBtn: HTMLButtonElement;
  logBtn: HTMLButtonElement;
  voiceToggleBtn: HTMLButtonElement;
  hideUiBtn: HTMLButtonElement;
  jumpSelect: HTMLSelectElement;

  logPanel: HTMLDivElement;
  logList: HTMLDivElement;
  logCloseBtn: HTMLButtonElement;

  bgmAudio = new Audio();
  introAudio = new Audio();
  seAudio = new Audio();
  voiceAudio = new Audio();
  bgmKey = '';
  bgmSeq = 0;
  voiceSeq = 0;

  app: any = null;
  appPromise: Promise<any> | null = null;
  actors = new Map<string, CastActor>();
  bgKey = '';
  currentFrame: any = null;

  frames: any[] = [];
  page = 0;
  autoPlay = false;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  voiceEnabled = true;
  uiHidden = false;
  history: Array<{ page: number; speaker: string; text: string }> = [];
  lastSeKey = '';
  resizeObserver: ResizeObserver | null = null;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options || {};
    this.metadata = metadata || {};
    this.assetRoot = assetRootFromOptions(this.options);

    host.classList.add('tkp-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '天啟悖論剧情，点击画面、按空格或回车继续');

    this.frameEl = el('div', 'tkp-frame');
    this.stageEl = el('div', 'tkp-stage');

    this.bgImgPrev = el('img', 'tkp-bg tkp-bg-prev');
    this.bgImgPrev.alt = '';
    this.bgImg = el('img', 'tkp-bg');
    this.bgImg.alt = '';

    this.pixiHost = el('div', 'tkp-pixi');

    this.insertBox = el('div', 'tkp-insert');
    this.insertImg = el('img', 'tkp-insert-img');
    this.insertImg.alt = '';
    this.insertBox.append(this.insertImg);
    this.insertBox.hidden = true;

    this.dimOverlay = el('div', 'tkp-dim');
    this.flashEl = el('div', 'tkp-flash');
    this.statusBadge = el('div', 'tkp-status');

    this.centerText = el('div', 'tkp-center-text');

    this.dialogBox = el('div', 'tkp-dialog');
    this.speakerEl = el('div', 'tkp-speaker');
    this.textEl = el('div', 'tkp-text');
    this.voiceBtn = el('button', 'tkp-voice-btn', '▷ 重播语音');
    this.voiceBtn.type = 'button';
    this.voiceBtn.title = '重播本句语音';
    const dialogMain = el('div', 'tkp-dialog-main');
    dialogMain.append(this.speakerEl, this.textEl);
    this.dialogBox.append(dialogMain, this.voiceBtn);

    this.stageEl.append(this.bgImgPrev, this.bgImg, this.pixiHost, this.insertBox, this.dimOverlay, this.centerText, this.dialogBox, this.flashEl, this.statusBadge);
    this.frameEl.append(this.stageEl);

    this.positionEl = el('span', 'tkp-position');
    this.toolbar = new StoryControls(this.frameEl, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.goTo(0),
    }, { className: 'tkp-controls', position: this.positionEl, onError: err => this.fail(err) });

    const tools = el('div', 'tkp-extra-tools');
    this.autoBtn = el('button', 'secondary-button', '自动');
    this.autoBtn.type = 'button';
    this.autoBtn.setAttribute('aria-pressed', 'false');
    this.voiceToggleBtn = el('button', 'secondary-button', '语音：开');
    this.voiceToggleBtn.type = 'button';
    this.logBtn = el('button', 'secondary-button', '回想');
    this.logBtn.type = 'button';
    this.hideUiBtn = el('button', 'secondary-button', '隐藏界面');
    this.hideUiBtn.type = 'button';
    this.jumpSelect = el('select', 'tkp-jump secondary-button');
    this.jumpSelect.setAttribute('aria-label', '跳转到指定句子');
    tools.append(this.autoBtn, this.voiceToggleBtn, this.logBtn, this.hideUiBtn, this.jumpSelect);
    this.toolbar.element.prepend(tools);

    this.logPanel = el('div', 'tkp-log');
    this.logPanel.hidden = true;
    const logHead = el('div', 'tkp-log-head');
    logHead.append(el('strong', '', '剧情回想（点击任意句跳转）'));
    this.logCloseBtn = el('button', 'secondary-button', '关闭');
    this.logCloseBtn.type = 'button';
    logHead.append(this.logCloseBtn);
    this.logList = el('div', 'tkp-log-list');
    this.logPanel.append(logHead, this.logList);
    this.frameEl.append(this.logPanel, this.toolbar.element);
    host.replaceChildren(this.frameEl);

    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.32;
    this.introAudio.volume = 0.32;
    this.seAudio.volume = 0.55;
    this.voiceAudio.volume = 1.0;
    this.introAudio.loop = false;
    this.voiceAudio.loop = false;

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.fitStage());
    this.resizeObserver.observe(this.frameEl);
    this.fitStage();
  }

  bindEvents() {
    const sig = this.events.signal;
    this.stageEl.addEventListener('click', event => {
      const target = event.target as HTMLElement | null;
      if (target && target.closest('.tkp-voice-btn')) return;
      this.step(1);
    }, { signal: sig });
    this.voiceBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (this.currentFrame) this.playVoice(this.currentFrame, true);
    }, { signal: sig });
    this.autoBtn.addEventListener('click', event => {
      event.stopPropagation();
      this.setAuto(!this.autoPlay);
    }, { signal: sig });
    this.voiceToggleBtn.addEventListener('click', event => {
      event.stopPropagation();
      this.voiceEnabled = !this.voiceEnabled;
      this.voiceToggleBtn.textContent = this.voiceEnabled ? '语音：开' : '语音：关';
      this.voiceToggleBtn.setAttribute('aria-pressed', String(this.voiceEnabled));
      if (!this.voiceEnabled) this.voiceAudio.pause();
    }, { signal: sig });
    this.logBtn.addEventListener('click', event => {
      event.stopPropagation();
      this.toggleLog();
    }, { signal: sig });
    this.logCloseBtn.addEventListener('click', event => {
      event.stopPropagation();
      this.toggleLog(false);
    }, { signal: sig });
    this.hideUiBtn.addEventListener('click', event => {
      event.stopPropagation();
      this.setUiHidden(!this.uiHidden);
    }, { signal: sig });
    this.frameEl.addEventListener('dblclick', event => {
      if (this.uiHidden) {
        event.stopPropagation();
        this.setUiHidden(false);
      }
    }, { signal: sig });
    this.jumpSelect.addEventListener('click', event => event.stopPropagation(), { signal: sig });
    this.jumpSelect.addEventListener('change', () => {
      const target = Number(this.jumpSelect.value);
      if (Number.isInteger(target)) this.goTo(target);
    }, { signal: sig });
    this.introAudio.addEventListener('ended', () => {
      if (this.destroyed || !this.bgmKey) return;
      this.bgmAudio.play().catch(() => {});
    }, { signal: sig });
    this.voiceAudio.addEventListener('ended', () => this.scheduleAuto(), { signal: sig });
    this.host.addEventListener('keydown', event => {
      if (event.target instanceof HTMLSelectElement) return;
      if (event.key === ' ' || event.key === 'Enter' || event.key === 'ArrowRight') {
        event.preventDefault();
        this.step(1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        this.step(-1);
      } else if (event.key === 'Escape' && !this.logPanel.hidden) {
        this.toggleLog(false);
      }
    }, { signal: sig });
  }

  assetUrl(rel: string): string {
    return this.options.asset ? this.options.asset(rel) : `${this.assetRoot.replace(/\/?$/, '/')}${rel}`;
  }

  fitStage() {
    if (this.destroyed) return;
    const w = this.frameEl.clientWidth || GAME_W;
    const scale = Math.min(w / GAME_W, 2.2);
    this.frameEl.style.height = `${Math.round(GAME_H * scale)}px`;
    this.stageEl.style.width = `${GAME_W}px`;
    this.stageEl.style.height = `${GAME_H}px`;
    this.stageEl.style.transform = `scale(${scale})`;
    if (this.app) {
      this.app.renderer.resize(GAME_W, GAME_H);
      this.layoutCast(this.currentFrame?.cast || []);
      this.app.render();
    }
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.frames) || !data.frames.length) {
      throw new Error('该剧情剧本内容为空或格式无效。');
    }
    this.frames = data.frames;
    const maxPage = this.frames.length - 1;
    let startPage = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey || '') || 'null');
      if (saved && Number.isInteger(saved.page) && saved.page >= 0 && saved.page <= maxPage) startPage = saved.page;
    } catch {
      /* ignore storage errors */
    }
    this.jumpSelect.replaceChildren();
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i];
      const opt = el('option', '', '');
      opt.value = String(i);
      const text = String(f.text || '').replace(/\s+/g, ' ').trim().slice(0, 24);
      const who = f.speaker ? `${f.speaker}：` : '';
      opt.textContent = `#${i + 1} ${who}${text || '（画面演出）'}`;
      this.jumpSelect.append(opt);
    }
    this.toolbar.previous.disabled = false;
    this.toolbar.next.disabled = false;
    this.toolbar.restart.disabled = false;
    try {
      const app = await this.ensureApp();
      app.render();
    } catch (err) {
      console.warn('[tenkeiprdx] story renderer init failed', err);
    }
    this.goTo(startPage, true);
  }

  step(delta: number) {
    if (!this.frames.length) return;
    const next = Math.max(0, Math.min(this.frames.length - 1, this.page + delta));
    if (next === this.page && delta > 0) {
      this.setAuto(false);
      return;
    }
    this.goTo(next, false, delta >= 0);
  }

  goTo(page: number, initial = false, forward = true) {
    if (!this.frames.length || this.destroyed) return;
    this.clearAutoTimer();
    this.page = Math.max(0, Math.min(this.frames.length - 1, page));
    try {
      if (this.options.positionKey) localStorage.setItem(this.options.positionKey, JSON.stringify({ page: this.page }));
    } catch {
      /* ignore */
    }
    this.renderFrame(forward, initial);
  }

  restart() {
    this.goTo(0);
  }

  private renderSeq = 0;

  renderFrame(forward: boolean, initial: boolean) {
    const f = this.frames[this.page];
    this.currentFrame = f;
    const seq = ++this.renderSeq;
    this.positionEl.textContent = `${this.page + 1} / ${this.frames.length}`;
    this.jumpSelect.value = String(this.page);
    this.toolbar.previous.disabled = this.page <= 0;
    this.toolbar.next.disabled = this.page >= this.frames.length - 1;

    if (f.text) {
      const last = this.history[this.history.length - 1];
      if (!initial && (!last || last.page !== this.page)) {
        this.history.push({ page: this.page, speaker: f.speaker || '', text: String(f.text) });
        if (this.history.length > 500) this.history.shift();
      }
    }

    // Speaker & text layout (center narration vs ADV dialog)
    const isCenter = Boolean(f.center) && !f.cast?.length;
    this.host.classList.toggle('tkp-mode-center', isCenter);
    if (isCenter) {
      this.centerText.textContent = String(f.text || '').replace(/\\n/g, '\n');
      this.speakerEl.textContent = '';
      this.textEl.textContent = '';
      this.dialogBox.classList.add('tkp-dialog-minimal');
    } else {
      this.centerText.textContent = '';
      this.speakerEl.textContent = f.speaker || '';
      this.speakerEl.hidden = !f.speaker;
      this.textEl.textContent = String(f.text || '').replace(/\\n/g, '\n');
      const sizeMap: Record<number, number> = { 1: 22, 2: 25, 3: 31, 4: 36, 5: 42 };
      this.textEl.style.fontSize = f.fontSize && sizeMap[f.fontSize] ? `${sizeMap[f.fontSize]}px` : '';
      this.dialogBox.classList.remove('tkp-dialog-minimal');
    }
    this.voiceBtn.hidden = !f.voice;
    this.statusBadge.textContent = '';
    if (!this.logPanel.hidden) this.renderLog();

    // Background image (async export via CDN bundle)
    this.applyBg(f);

    // Insert (item / cut-in overlay)
    this.applyInsert(f);

    // Cast Spine actors
    this.applyCast(f.cast || [], seq).catch(() => {});

    // Audio: BGM, SE, Voice
    this.applyBgm(f.bgm);
    this.applySe(f, forward);
    this.playVoice(f, false);
    this.triggerEffects(f.effects || []);

    this.scheduleAuto();
  }

  private bgApplySeq = 0;

  async applyBg(f: any) {
    const bg = f.bg;
    const rel = bg?.rel || null;
    const key = rel || '__none__';
    if (key === this.bgKey) {
      this.bgImg.style.transform = bg?.flip ? 'scaleX(-1)' : '';
      return;
    }
    const mySeq = ++this.bgApplySeq;
    this.bgKey = key;
    if (!rel) {
      this.bgImg.removeAttribute('src');
      return;
    }
    this.statusBadge.textContent = '加载背景…';
    try {
      const res = await resolveImageBundle(this.assetRoot, rel);
      if (this.destroyed || mySeq !== this.bgApplySeq) return;
      const url = this.assetUrl(res.file);
      const img = new Image();
      img.onload = () => {
        if (this.destroyed || mySeq !== this.bgApplySeq) return;
        this.bgImgPrev.src = this.bgImg.src || url;
        this.bgImgPrev.style.opacity = '1';
        this.bgImg.src = url;
        this.bgImg.style.opacity = '1';
        this.bgImg.style.transform = bg.flip ? 'scaleX(-1)' : '';
        this.statusBadge.textContent = '';
        setTimeout(() => {
          this.bgImgPrev.style.opacity = '0';
        }, 260);
      };
      img.src = url;
    } catch {
      if (this.destroyed || mySeq !== this.bgApplySeq) return;
      this.statusBadge.textContent = '背景加载失败（已继续显示文本）';
    }
  }

  async applyInsert(f: any) {
    const ins = f.insert;
    if (!ins?.rel) {
      this.insertBox.hidden = true;
      this.insertImg.removeAttribute('src');
      return;
    }
    const isIcon = /itemicons_/.test(ins.rel);
    this.insertBox.classList.toggle('tkp-insert-icon', isIcon);
    this.insertBox.style.left = `${GAME_W / 2 + (Number(ins.x) || 0)}px`;
    this.insertBox.style.top = `${(isIcon ? GAME_H * 0.36 : GAME_H * 0.42) + (Number(ins.y) || 0)}px`;
    this.insertBox.hidden = false;
    try {
      const res = await resolveImageBundle(this.assetRoot, ins.rel);
      if (this.destroyed || this.currentFrame?.insert?.rel !== ins.rel) return;
      this.insertImg.src = this.assetUrl(res.file);
    } catch {
      if (this.currentFrame?.insert?.rel === ins.rel) this.insertBox.hidden = true;
    }
  }

  private ensureApp(): Promise<any> {
    if (this.app) return Promise.resolve(this.app);
    if (this.appPromise) return this.appPromise;
    this.appPromise = (async () => {
      const app = new PIXI.Application({
        width: GAME_W,
        height: GAME_H,
        backgroundAlpha: 0,
        antialias: true,
        autoDensity: false,
        resolution: 1,
      });
      const view = app.view as HTMLCanvasElement;
      view.style.width = '100%';
      view.style.height = '100%';
      view.style.display = 'block';
      this.pixiHost.append(view);
      this.app = app;
      return app;
    })();
    return this.appPromise;
  }

  private async ensureActor(id: string, rel: string): Promise<CastActor | null> {
    const existing = this.actors.get(id);
    if (existing) return existing;
    const placeholderContainer = new PIXI.Container();
    placeholderContainer.visible = false;
    const exported = await resolveSpineBundle(this.assetRoot, rel);
    if (this.destroyed) return null;
    const data = await loadSpineData(this.assetRoot, exported.skel, exported.atlas);
    if (this.destroyed) return null;
    const spine = new Spine(data.spineData);
    const container = new PIXI.Container();
    container.addChild(spine);
    return { root: spine, container, lastAnim: '', lastSkin: '' };
  }

  async applyCast(cast: any[], _seq: number) {
    const neededIds = new Set<string>();
    for (const c of cast) if (c?.id && c?.rel) neededIds.add(String(c.id));

    for (const [id, actor] of this.actors) {
      if (!neededIds.has(id)) {
        actor.container.removeFromParent();
        try {
          actor.root.destroy({ children: true, texture: false, baseTexture: false });
        } catch {
          /* ignore */
        }
        this.actors.delete(id);
      }
    }

    const hasCast = cast.some(c => c?.rel);
    if (hasCast) {
      try {
        await this.ensureApp();
      } catch (err) {
        console.warn('[tenkeiprdx] PIXI init failed', err);
        return;
      }
    }
    if (this.destroyed || !this.app) return;

    await Promise.all(cast.map(async (c, index) => {
      if (!c?.id || !c?.rel) return;
      const id = String(c.id);
      let actor = this.actors.get(id);
      if (!actor) {
        try {
          actor = (await this.ensureActor(id, c.rel)) || undefined;
        } catch (err) {
          console.warn('[tenkeiprdx] 立绘 Spine 加载失败', c.rel, err);
          actor = undefined;
        }
        if (!actor) return;
        if (!this.actors.has(id)) {
          this.actors.set(id, actor);
          this.app.stage.addChild(actor.container);
        }
      }
      if (this.destroyed) return;
      void index;
      this.configureActor(actor, c);
    }));

    if (this.destroyed) return;
    // Hide stale actors not in this frame
    for (const [id, actor] of this.actors) {
      if (!neededIds.has(id)) {
        actor.container.removeFromParent();
        this.actors.delete(id);
      }
    }
    this.layoutCast(cast);
    this.app.render();
  }

  private configureActor(actor: CastActor, c: any) {
    const spine: any = actor.root;
    const anims: string[] = spine.skeleton?.data?.animations?.map((a: any) => a.name) || [];
    const want = c.anim || 'idle_normal';
    const anim = anims.includes(want) ? want : anims.includes('idle_normal') ? 'idle_normal' : anims[0];
    if (anim && (actor.lastAnim !== anim || spine.state.tracks?.[0]?.animation?.name !== anim)) {
      spine.state.setAnimation(0, anim, true);
      actor.lastAnim = anim;
    }
    if (c.skin && c.skin !== actor.lastSkin && spine.skeleton?.data?.findSkin?.(c.skin)) {
      spine.skeleton.setSkinByName(c.skin);
      spine.skeleton.setSlotsToSetupPose();
      if (anim) spine.state.setAnimation(0, anim, true);
      actor.lastSkin = c.skin;
    }
    spine.update(0);
    actor.container.visible = true;
    const dim = typeof c.dim === 'number' && c.dim > 0 && c.dim < 1;
    spine.alpha = dim ? 0.85 : 1;
    spine.tint = dim ? 0x8c8ca0 : 0xffffff;
  }

  private layoutCast(cast: any[]) {
    if (!this.app) return;
    const items: Array<{ c: any; actor: CastActor; index: number }> = [];
    cast.forEach((c, index) => {
      if (!c?.id) return;
      const actor = this.actors.get(String(c.id));
      if (actor && actor.container.parent) items.push({ c, actor, index });
    });
    items.sort((a, b) => Number(b.c.posX || 0) - Number(a.c.posX || 0));

    for (const { c, actor } of items) {
      const bounds = actor.root.getLocalBounds();
      if (!(bounds.width > 0 && bounds.height > 0)) continue;
      const targetH = GAME_H * 0.86;
      const s = targetH / bounds.height;
      const dir = c.flip ? -1 : 1;
      actor.root.scale.set(s * dir, s);
      let nx: number;
      if (typeof c.posX === 'number' && Number.isFinite(c.posX)) {
        nx = 0.5 + c.posX;
      } else {
        const total = items.length;
        const ord = items.findIndex(it => it.actor === actor);
        nx = total > 1 ? 0.2 + (0.6 * Math.max(0, ord)) / (total - 1) : 0.5;
      }
      nx = Math.max(0.08, Math.min(0.92, nx));
      const footY = GAME_H * 0.96;
      // Spine origin is typically at feet; align local bounds bottom to footY for stability.
      actor.root.position.set(0, 0);
      const local = actor.root.getLocalBounds();
      actor.root.position.set(nx * GAME_W - (local.x + local.width / 2) * s * dir, footY - (local.y + local.height) * s);
    }
  }

  async applyBgm(bgm: any) {
    if (!bgm || bgm.stop || !bgm.rel) {
      if (bgm?.stop || (!bgm && this.bgmKey)) {
        this.bgmKey = '';
        this.bgmSeq++;
        this.bgmAudio.pause();
        this.introAudio.pause();
        this.bgmAudio.removeAttribute('src');
        this.introAudio.removeAttribute('src');
      }
      return;
    }
    const key = `${bgm.rel}|${bgm.introRel || ''}`;
    if (key === this.bgmKey) return;
    this.bgmKey = key;
    const seq = ++this.bgmSeq;
    this.bgmAudio.pause();
    this.introAudio.pause();
    try {
      const loopUrl = await resolveAudioUrl(this.assetRoot, 'bgm', { u: bgm.rel });
      if (this.destroyed || seq !== this.bgmSeq) return;
      this.bgmAudio.src = loopUrl;
      if (bgm.introRel && bgm.split) {
        const introUrl = await resolveAudioUrl(this.assetRoot, 'bgm', { u: bgm.introRel });
        if (this.destroyed || seq !== this.bgmSeq) return;
        this.introAudio.src = introUrl;
        this.introAudio.play().catch(() => {
          this.bgmAudio.play().catch(() => {});
        });
      } else {
        this.bgmAudio.play().catch(() => {});
      }
    } catch {
      /* BGM failure must not block story reading */
    }
  }

  async applySe(f: any, forward: boolean) {
    if (!f.se || typeof f.se !== 'string') return;
    const key = `${this.page}|${f.se}`;
    if (key === this.lastSeKey && !forward) return;
    this.lastSeKey = key;
    try {
      const url = await resolveAudioUrl(this.assetRoot, 'se', { u: f.se });
      if (this.destroyed) return;
      this.seAudio.src = url;
      this.seAudio.currentTime = 0;
      this.seAudio.play().catch(() => {});
    } catch {
      /* ignore SE failures */
    }
  }

  async playVoice(f: any, manual: boolean) {
    const seq = ++this.voiceSeq;
    this.voiceAudio.pause();
    if (!f?.voice || !this.voiceEnabled) return;
    if (!manual && !this.voiceEnabled) return;
    const params: Record<string, string> = { u: String(f.voice), s: String(f.sid || '') };
    if (f.voiceRel) params.r = String(f.voiceRel);
    try {
      const url = await resolveAudioUrl(this.assetRoot, 'voice', params);
      if (this.destroyed || seq !== this.voiceSeq) return;
      this.voiceAudio.src = url;
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => {});
    } catch {
      if (manual) this.statusBadge.textContent = `语音 ${f.voice} 暂未找到（需对应语音包）`;
      this.scheduleAuto();
    }
  }

  triggerEffects(effects: any[]) {
    if (!Array.isArray(effects) || !effects.length) return;
    let shake = false;
    let flash = false;
    let dur = 360;
    for (const e of effects) {
      const code = Number(e?.code || 0);
      const d = Math.min(1200, Math.max(120, Number(e?.dur) || 350));
      dur = Math.max(dur, d);
      if ([2, 5, 6, 7, 11, 12, 13, 14].includes(code) || code % 3 === 0) shake = true;
      else flash = true;
    }
    if (flash) {
      this.flashEl.classList.remove('tkp-flash-active');
      void this.flashEl.offsetWidth;
      this.flashEl.style.transitionDuration = `${dur}ms`;
      this.flashEl.classList.add('tkp-flash-active');
    }
    if (shake) {
      this.stageEl.classList.remove('tkp-shake');
      void this.stageEl.offsetWidth;
      this.stageEl.style.animationDuration = `${Math.min(dur, 650)}ms`;
      this.stageEl.classList.add('tkp-shake');
    }
  }

  clearAutoTimer() {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = null;
  }

  scheduleAuto() {
    this.clearAutoTimer();
    if (!this.autoPlay || this.destroyed) return;
    const f = this.currentFrame;
    const textLen = String(f?.text || '').length;
    const baseDelay = Math.min(9000, Math.max(1800, textLen * 85));
    const waitForVoice = () => {
      if (!this.autoPlay || this.destroyed) return;
      if (!this.voiceAudio.paused && this.voiceAudio.currentTime > 0) {
        this.autoTimer = setTimeout(waitForVoice, 300);
        return;
      }
      this.autoTimer = setTimeout(() => {
        this.step(1);
      }, 650);
    };
    this.autoTimer = setTimeout(waitForVoice, baseDelay);
  }

  setAuto(on: boolean) {
    this.autoPlay = on;
    this.autoBtn.setAttribute('aria-pressed', String(on));
    this.autoBtn.textContent = on ? '停止自动' : '自动';
    if (on) this.scheduleAuto();
    else this.clearAutoTimer();
  }

  toggleLog(force?: boolean) {
    const open = typeof force === 'boolean' ? force : this.logPanel.hidden;
    this.logPanel.hidden = !open;
    if (open) {
      this.renderLog();
      this.logList.scrollTop = this.logList.scrollHeight;
    }
  }

  renderLog() {
    this.logList.replaceChildren();
    for (const item of this.history.slice(-200)) {
      const row = el('button', 'tkp-log-row');
      row.type = 'button';
      if (item.speaker) row.append(el('strong', 'tkp-log-name', item.speaker));
      row.append(el('span', 'tkp-log-text', item.text));
      row.addEventListener('click', event => {
        event.stopPropagation();
        this.toggleLog(false);
        this.goTo(item.page);
      });
      this.logList.append(row);
    }
  }

  setUiHidden(hidden: boolean) {
    this.uiHidden = hidden;
    this.host.classList.toggle('tkp-ui-hidden', hidden);
    this.hideUiBtn.textContent = hidden ? '显示界面' : '隐藏界面';
  }

  fail(error: unknown) {
    const msg = el('p', 'note', `剧情播放出错：${(error as Error)?.message || String(error)}`);
    msg.setAttribute('role', 'alert');
    this.host.prepend(msg);
  }

  destroy() {
    this.destroyed = true;
    this.events.abort();
    this.clearAutoTimer();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const a of [this.voiceAudio, this.bgmAudio, this.introAudio, this.seAudio]) {
      try {
        a.pause();
        a.removeAttribute('src');
      } catch {
        /* ignore */
      }
    }
    for (const actor of this.actors.values()) {
      try {
        actor.root.destroy({ children: true, texture: false, baseTexture: false });
      } catch {
        /* ignore */
      }
    }
    this.actors.clear();
    try {
      this.app?.destroy(true, { children: true, texture: false, baseTexture: false });
    } catch {
      /* ignore */
    }
    this.app = null;
    this.toolbar.destroy();
  }
}
