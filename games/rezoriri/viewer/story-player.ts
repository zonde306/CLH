import { StoryControls } from '../../../app/viewer/story-controls.ts';
import * as PIXI from 'pixi.js';
import { Physics } from '@esotericsoftware/spine-core';
import { makeMediaResolver, loadSpineAsset, createSpine, assetUrl } from './spine-common.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface ActorDom {
  el: HTMLElement;
  img: HTMLImageElement;
  group: string;
  src: string;
}

const posToLeft = (pos: number) => `${(8 + (Math.max(1, Math.min(13, pos || 7)) - 1) * (84 / 12)).toFixed(2)}%`;

export class RezoririStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();

  stage: HTMLElement;
  bgImage: HTMLImageElement;
  bgColorLayer: HTMLElement;
  weatherLayer: HTMLElement;
  actorsLayer: HTMLElement;
  dcgWrap: HTMLElement;
  curtainLayer: HTMLElement;
  flashLayer: HTMLElement;
  revealLayer: HTMLElement;
  titleCard: HTMLElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speakerEl: HTMLElement;
  textEl: HTMLElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;
  status: HTMLElement;
  autoButton: HTMLButtonElement;
  skipButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  bgvAudio: HTMLAudioElement;
  seAudio: HTMLAudioElement;

  app: any = null;
  dcgSpine: any = null;
  dcgKey = '';
  dcgObserver: ResizeObserver | null = null;
  raf = 0;
  lastTime = 0;

  actorEls = new Map<string, ActorDom>();
  portraitPromises = new Map<string, Promise<any>>();
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  asset: (file: string) => string;
  assetRoot: string;

  data: any = null;
  frames: any[] = [];
  position = -1;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  currentVoiceTag = '';
  currentBgmTag = '';
  currentBgvTag = '';
  currentBg = '';
  voiceSeq = 0;
  renderSeq = 0;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    host.classList.add('rez-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'レゾナンスリリウム 剧情播放器（点击画面或按空格继续）');

    this.stage = node('div', 'rez-stage');
    this.bgImage = node('img', 'rez-layer rez-bg');
    this.bgImage.alt = '';
    this.bgColorLayer = node('div', 'rez-layer rez-bgcolor');
    this.weatherLayer = node('div', 'rez-layer rez-weather');
    this.actorsLayer = node('div', 'rez-actors');
    this.dcgWrap = node('div', 'rez-dcg-wrap');
    this.dcgWrap.hidden = true;
    this.curtainLayer = node('div', 'rez-layer rez-curtain');
    this.flashLayer = node('div', 'rez-layer rez-flash');
    this.revealLayer = node('div', 'rez-layer rez-reveal');
    this.titleCard = node('div', 'rez-title-card');
    this.titleCard.hidden = true;
    this.voiceBadge = node('button', 'rez-voice-badge', '🔊 重播语音') as HTMLButtonElement;
    this.voiceBadge.type = 'button';
    this.voiceBadge.hidden = true;
    this.voiceBadge.dataset.tag = '';
    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.playCurrentVoice(true); }, { signal: this.events.signal });

    this.dialogue = node('div', 'rez-dialogue');
    this.speakerEl = node('strong', 'rez-speaker');
    this.textEl = node('p', 'rez-text');
    this.dialogue.append(this.speakerEl, this.textEl, node('span', 'rez-hint', '▼'));

    this.backlogOverlay = node('div', 'rez-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'rez-backlog-head');
    const blClose = node('button', 'secondary-button', '关闭');
    blClose.type = 'button';
    blClose.addEventListener('click', () => { this.backlogOverlay.hidden = true; }, { signal: this.events.signal });
    blHead.append(node('strong', '', '台词回溯'), blClose);
    this.backlogList = node('div', 'rez-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);

    this.stage.append(
      this.bgColorLayer, this.bgImage, this.actorsLayer, this.dcgWrap,
      this.weatherLayer, this.curtainLayer, this.flashLayer, this.revealLayer,
      this.titleCard, this.voiceBadge, this.dialogue, this.backlogOverlay,
    );

    this.voiceAudio = new Audio(); this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio(); this.bgmAudio.loop = true; this.bgmAudio.volume = 0.35;
    this.bgvAudio = new Audio(); this.bgvAudio.loop = true; this.bgvAudio.volume = 0.5;
    this.seAudio = new Audio(); this.seAudio.preload = 'auto';
    this.voiceAudio.addEventListener('ended', () => this.scheduleAuto(true), { signal: this.events.signal });

    this.stage.addEventListener('click', e => {
      if (this.backlogOverlay && !this.backlogOverlay.hidden) return;
      const target = e.target as HTMLElement;
      if (target.closest('button')) return;
      this.step(1);
    }, { signal: this.events.signal });

    host.addEventListener('keydown', e => {
      if (e.key === ' ' || e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); this.step(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
      else if (e.key === 'Escape' && !this.backlogOverlay.hidden) { e.preventDefault(); this.backlogOverlay.hidden = true; }
    }, { signal: this.events.signal });

    this.status = node('span', 'rez-position', '正在读取剧情…');
    this.controls = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart(),
    }, { className: 'rez-controls', position: this.status, onError: e => this.fail(e) });

    const extra = node('div', 'rez-extra-controls');
    this.autoButton = this.toolBtn('自动播放', () => this.toggleAuto());
    this.skipButton = this.toolBtn('跳过演出', () => this.skipToNextText());
    this.voiceButton = this.toolBtn('语音：开', () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.voiceButton.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`;
      if (this.voiceEnabled) this.playCurrentVoice(true);
      else this.voiceAudio.pause();
    });
    this.bgmButton = this.toolBtn('BGM：开', () => {
      this.bgmEnabled = !this.bgmEnabled;
      this.bgmButton.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`;
      if (this.bgmEnabled && this.currentBgmTag) this.playBgm(this.currentBgmTag, 0.8, true);
      else this.bgmAudio.pause();
    });
    const vol = node('input', 'rez-bgm-vol') as HTMLInputElement;
    vol.type = 'range'; vol.min = '0'; vol.max = '100'; vol.value = '35'; vol.title = 'BGM 音量';
    vol.addEventListener('input', () => { this.bgmAudio.volume = Number(vol.value) / 100; }, { signal: this.events.signal });
    const blBtn = this.toolBtn('台词回溯', () => this.showBacklog());
    extra.append(this.autoButton, this.skipButton, this.voiceButton, this.bgmButton, vol, blBtn);

    host.append(this.stage, this.controls.element, extra);
  }

  private toolBtn(label: string, action: () => void): HTMLButtonElement {
    const b = node('button', 'secondary-button', label) as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('click', e => { e.stopPropagation(); action(); }, { signal: this.events.signal });
    return b;
  }

  async load(data: any) {
    this.data = data;
    this.frames = Array.isArray(data?.frames) ? data.frames : [];
    if (!this.frames.length) throw new Error('剧本内容为空。');
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = false;
    this.status.textContent = `0 / ${this.frames.length}`;
    this.restart();
  }

  fail(error: Error) {
    this.status.textContent = error?.message || '播放出错';
    this.options.onError?.(error);
  }

  restart() {
    this.clearAuto();
    this.currentBg = '';
    this.currentBgmTag = '';
    this.currentBgvTag = '';
    this.bgmAudio.pause();
    this.bgvAudio.pause();
    this.voiceAudio.pause();
    this.goTo(this.firstSpokenIndex(0, 1), false);
  }

  private firstSpokenIndex(start: number, dir: number): number {
    let i = start;
    let guard = 0;
    while (i >= 0 && i < this.frames.length && guard < 200) {
      const f = this.frames[i];
      if (f.text || this.isEffectFrame(f)) return i;
      i += dir;
      guard++;
    }
    return Math.max(0, Math.min(this.frames.length - 1, start));
  }

  private isEffectFrame(f: any): boolean {
    return !!(f.flash || f.shake || f.titleCard || f.reveal || f.state?.curtain || !this.frames[0]);
  }

  step(delta: number) {
    if (!this.frames.length) return;
    this.clearAuto();
    const target = this.firstSpokenIndex(this.position + delta, delta >= 0 ? 1 : -1);
    this.goTo(target, delta >= 0);
  }

  skipToNextText() {
    if (!this.frames.length) return;
    for (let i = this.position + 1; i < this.frames.length; i++) {
      if (this.frames[i].text) { this.goTo(i, true); return; }
    }
    this.goTo(this.frames.length - 1, true);
  }

  private goTo(index: number, playAudio: boolean) {
    const clamped = Math.max(0, Math.min(this.frames.length - 1, index));
    const seq = ++this.renderSeq;
    this.position = clamped;
    const f = this.frames[clamped];
    this.status.textContent = `${clamped + 1} / ${this.frames.length}`;
    try { localStorage.setItem(this.options.positionKey || 'rez-pos', String(clamped)); } catch { /* ignore */ }

    this.applyStage(f.state || {}, seq);
    if (playAudio) {
      this.syncBgm(f.state?.bgm);
      this.syncBgv(f.state?.bgv);
      this.playSe(f.se || []);
      if (f.voice && this.voiceEnabled && f.mode !== 'narration') {
        this.currentVoiceTag = f.voice;
        this.playCurrentVoice(false);
      } else {
        this.voiceSeq++;
        this.voiceAudio.pause();
        this.currentVoiceTag = '';
        this.voiceBadge.hidden = true;
      }
    }

    this.speakerEl.textContent = f.speaker || (f.mode === 'narration' ? '' : '');
    this.speakerEl.hidden = !this.speakerEl.textContent;
    this.textEl.textContent = f.text || (f.titleCard ? `${f.titleCard.main}\n${f.titleCard.sub || ''}` : '');

    if (f.flash) this.triggerFlash(f.flash);
    if (f.shake) this.triggerShake();
    if (f.shakeActors?.length) this.shakeActors(f.shakeActors);
    if (f.reveal) this.triggerReveal(f.reveal);
    if (f.emoticons?.length) this.showEmoticons(f.emoticons, f.state?.actors || []);
    if (f.titleCard) this.showTitleCard(f.titleCard);

    if (this.autoPlay) this.scheduleAuto(!f.voice || !this.voiceEnabled || f.mode === 'narration');
  }

  private getPortraitMeta(group: string): Promise<any> {
    if (!this.portraitPromises.has(group)) {
      this.portraitPromises.set(group, this.resolveMedia('portrait', group).catch(err => {
        this.portraitPromises.delete(group);
        throw err;
      }));
    }
    return this.portraitPromises.get(group)!;
  }

  private applyStage(state: any, seq: number) {
    // Background
    if (state.bg !== this.currentBg) {
      this.currentBg = state.bg || '';
      if (state.bg) {
        this.resolveMedia('bg', state.bg)
          .then(res => {
            if (this.destroyed || this.currentBg !== state.bg) return;
            const img = new Image();
            img.onload = () => {
              if (this.destroyed || this.currentBg !== state.bg) return;
              this.bgImage.src = img.src;
              this.bgImage.hidden = false;
              this.bgImage.classList.remove('rez-fade-in');
              void this.bgImage.offsetWidth;
              this.bgImage.classList.add('rez-fade-in');
            };
            img.src = assetUrl(this.assetRoot, res.file);
          })
          .catch(() => {});
      } else {
        this.bgImage.hidden = true;
      }
    }
    const bgScale = Number(state.bgScale || 1);
    this.bgImage.style.transform = `scale(${bgScale})`;

    // Background color overlay
    if (state.bgColor?.color) {
      this.bgColorLayer.style.background = state.bgColor.color;
      this.bgColorLayer.style.opacity = String(state.bgColor.alpha ?? 0.3);
    } else {
      this.bgColorLayer.style.opacity = '0';
    }

    // Weather & curtain
    this.weatherLayer.dataset.mode = state.weather || '';
    this.curtainLayer.style.background = state.curtain || '#000000';
    this.curtainLayer.style.opacity = state.curtain ? '0.92' : '0';

    // Dynamic CG vs standing portraits
    const dcg = state.dcg;
    if (dcg) {
      this.actorsLayer.classList.add('is-dimmed');
      this.dcgWrap.hidden = false;
      this.syncDcg(dcg, seq);
    } else {
      this.actorsLayer.classList.remove('is-dimmed');
      this.dcgWrap.hidden = true;
      if (this.dcgSpine) { this.dcgSpine = null; this.dcgKey = ''; try { this.app?.stage.removeChildren(); } catch { /* ignore */ } }
      this.renderActors(state.actors || []);
    }
  }

  private renderActors(actors: any[]) {
    const seen = new Set<string>();
    for (const a of actors) {
      if (!a?.group) continue;
      const key = String(a.u || `g-${a.group}`);
      seen.add(key);
      let entry = this.actorEls.get(key);
      if (!entry || entry.group !== String(a.group)) {
        if (entry) { entry.el.remove(); this.actorEls.delete(key); }
        const el = node('div', 'rez-actor');
        const img = node('img', 'rez-actor-img') as HTMLImageElement;
        img.alt = '';
        el.append(img);
        this.actorsLayer.append(el);
        entry = { el, img, group: String(a.group), src: '' };
        this.actorEls.set(key, entry);
      }
      entry.el.style.left = posToLeft(Number(a.pos || 7));
      const flip = a.flip ? -1 : 1;
      const scale = (a.scale || 1) * 1.06;
      entry.el.style.transform = `translateX(-50%) scaleX(${flip}) scale(${scale})`;
      entry.el.style.filter = a.dim ? 'brightness(0.58)' : 'none';
      entry.el.dataset.expr = a.expr || 'face01';
      const wantExpr = a.expr || 'face01';
      this.getPortraitMeta(String(a.group)).then(res => {
        if (this.destroyed || entry!.group !== String(a.group)) return;
        const faces = res.faces || {};
        const f = faces[wantExpr] || faces[res.face] || faces.face01 || faces[Object.keys(faces)[0]];
        if (f?.file && entry!.src !== f.file) {
          entry!.src = f.file;
          entry!.img.src = assetUrl(this.assetRoot, f.file);
        }
      }).catch(() => {});
    }
    for (const [key, entry] of [...this.actorEls.entries()]) {
      if (!seen.has(key)) { entry.el.remove(); this.actorEls.delete(key); }
    }
  }

  private ensureDcgApp() {
    if (this.app) return;
    const app = new PIXI.Application({
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      resizeTo: this.dcgWrap,
    });
    this.app = app;
    const canvas = app.view as HTMLCanvasElement;
    canvas.className = 'rez-dcg-canvas';
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;';
    this.dcgWrap.prepend(canvas);
    this.dcgObserver = new ResizeObserver(() => this.fitDcg());
    this.dcgObserver.observe(this.dcgWrap);
    this.lastTime = performance.now();
    const tick = (now: number) => {
      if (this.destroyed || !this.app) return;
      const dt = Math.min(0.1, Math.max(0, (now - this.lastTime) / 1000));
      this.lastTime = now;
      if (this.dcgSpine) {
        try {
          this.dcgSpine.state.update(dt);
          this.dcgSpine.state.apply(this.dcgSpine.skeleton);
          this.dcgSpine.skeleton.updateWorldTransform(Physics.update);
        } catch { /* ignore */ }
      }
      this.app.render();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private async syncDcg(dcg: any, seq: number) {
    const key = `${dcg.id}:${dcg.action}:${dcg.seq}`;
    if (this.dcgKey === key && this.dcgSpine) return;
    this.dcgKey = key;
    try {
      const res = await this.resolveMedia('spine', String(dcg.id));
      if (this.destroyed || seq !== this.renderSeq) return;
      const skelUrl = assetUrl(this.assetRoot, res.skel);
      const atlasUrl = assetUrl(this.assetRoot, res.atlas);
      const loaded = await loadSpineAsset(`${skelUrl}|${atlasUrl}`, skelUrl, atlasUrl);
      if (this.destroyed || seq !== this.renderSeq) return;
      this.ensureDcgApp();
      const spine = createSpine(loaded.skeletonData);
      this.dcgSpine = spine;
      this.app.stage.removeChildren();
      this.app.stage.addChild(spine);

      const names: string[] = (loaded.skeletonData.animations || []).map((a: any) => a.name);
      let act = String(dcg.action || '');
      if (!names.includes(act)) {
        const fallback = String(dcg.id).length === 4 ? 'fp1' : 'act1';
        act = names.includes(fallback) ? fallback : (names[0] || '');
      }
      if (act) {
        spine.state.timeScale = Math.max(0.1, Number(dcg.speed) || 1);
        spine.state.setAnimation(0, act, dcg.loop !== false);
      }
      this.fitDcg();
    } catch (error) {
      console.warn('[rezoriri] DCG load failed', dcg.id, error);
    }
  }

  private fitDcg() {
    if (!this.dcgSpine || !this.app) return;
    try {
      const w = this.dcgWrap.clientWidth || this.app.screen.width || 800;
      const h = this.dcgWrap.clientHeight || this.app.screen.height || 500;
      this.dcgSpine.scale.set(1, 1);
      this.dcgSpine.position.set(0, 0);
      this.dcgSpine.update(0);
      const b = this.dcgSpine.getBounds();
      const scale = Math.min(w / Math.max(1, b.width), h / Math.max(1, b.height)) * 0.98;
      this.dcgSpine.scale.set(scale, scale);
      this.dcgSpine.position.set(w / 2 - (b.x + b.width / 2) * scale, h / 2 - (b.y + b.height / 2) * scale);
      this.app.render();
    } catch { /* ignore */ }
  }

  private syncBgm(bgm: { tag: string; volume: number } | null) {
    const tag = bgm?.tag || '';
    if (tag === this.currentBgmTag) {
      if (tag) this.bgmAudio.volume = (bgm?.volume ?? 0.8) * 0.5;
      return;
    }
    this.currentBgmTag = tag;
    this.bgmAudio.pause();
    if (tag && this.bgmEnabled) this.playBgm(tag, bgm?.volume ?? 0.8, false);
  }

  private async playBgm(tag: string, vol: number, forceReload: boolean) {
    if (!this.bgmEnabled || this.destroyed || this.currentBgmTag !== tag) return;
    try {
      const res = await this.resolveMedia('bgm', tag);
      if (this.destroyed || !this.bgmEnabled || this.currentBgmTag !== tag) return;
      const src = assetUrl(this.assetRoot, res.file);
      if (forceReload || this.bgmAudio.src !== src) this.bgmAudio.src = src;
      this.bgmAudio.volume = Math.min(1, Math.max(0, vol * 0.5));
      await this.bgmAudio.play().catch(() => {});
    } catch { /* BGM optional */ }
  }

  private syncBgv(bgv: { tag: string; volume: number } | null) {
    const tag = bgv?.tag || '';
    if (tag === this.currentBgvTag) {
      if (tag) this.bgvAudio.volume = (bgv?.volume ?? 0.6) * 0.7;
      return;
    }
    this.currentBgvTag = tag;
    this.bgvAudio.pause();
    if (!tag) return;
    this.resolveMedia('bgv', tag).then(res => {
      if (this.destroyed || this.currentBgvTag !== tag) return;
      this.bgvAudio.src = assetUrl(this.assetRoot, res.file);
      this.bgvAudio.volume = Math.min(1, Math.max(0, (bgv?.volume ?? 0.6) * 0.7));
      this.bgvAudio.play().catch(() => {});
    }).catch(() => {});
  }

  private playSe(list: Array<{ tag: string; volume: number }>) {
    if (!this.voiceEnabled || !list?.length) return;
    for (const item of list.slice(0, 3)) {
      if (!item.tag) continue;
      this.resolveMedia('se', item.tag).then(res => {
        if (this.destroyed) return;
        const a = new Audio(assetUrl(this.assetRoot, res.file));
        a.volume = Math.min(1, Math.max(0, item.volume ?? 0.8));
        a.play().catch(() => {});
      }).catch(() => {});
    }
  }

  private async playCurrentVoice(force: boolean) {
    const tag = this.currentVoiceTag;
    if (!tag || !this.voiceEnabled) return;
    if (!force && this.voiceAudio.src && this.voiceBadge.dataset.tag === tag && !this.voiceAudio.paused) return;
    const seq = ++this.voiceSeq;
    try {
      const res = await this.resolveMedia('voice', tag);
      if (this.destroyed || seq !== this.voiceSeq || tag !== this.currentVoiceTag || !this.voiceEnabled) return;
      this.voiceAudio.src = assetUrl(this.assetRoot, res.file);
      this.voiceBadge.dataset.tag = tag;
      this.voiceBadge.hidden = false;
      await this.voiceAudio.play().catch(() => {});
      this.scheduleAuto(false);
    } catch {
      this.scheduleAuto(true);
    }
  }

  private scheduleAuto(noVoice: boolean) {
    if (!this.autoPlay || this.destroyed) return;
    this.clearAuto();
    const delay = noVoice ? 3200 : 900;
    this.autoTimer = setTimeout(() => {
      if (this.autoPlay && !this.destroyed && this.backlogOverlay.hidden) this.step(1);
    }, delay);
  }

  private clearAuto() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  private toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoButton.textContent = this.autoPlay ? '自动：开' : '自动播放';
    this.autoButton.classList.toggle('active', this.autoPlay);
    if (this.autoPlay) this.scheduleAuto(this.voiceAudio.paused);
    else this.clearAuto();
  }

  private triggerFlash(flash: { color: string; alpha: number; duration: number }) {
    this.flashLayer.style.background = flash.color || '#ffffff';
    this.flashLayer.style.transition = 'none';
    this.flashLayer.style.opacity = String(flash.alpha ?? 0.7);
    requestAnimationFrame(() => {
      this.flashLayer.style.transition = `opacity ${flash.duration || 1}s ease-out`;
      this.flashLayer.style.opacity = '0';
    });
  }

  private triggerShake() {
    this.stage.classList.remove('rez-shake');
    void this.stage.offsetWidth;
    this.stage.classList.add('rez-shake');
  }

  private shakeActors(us: string[]) {
    for (const u of us) {
      const entry = this.actorEls.get(String(u));
      if (!entry) continue;
      entry.el.classList.remove('rez-shake');
      void entry.el.offsetWidth;
      entry.el.classList.add('rez-shake');
    }
  }

  private triggerReveal(color: string) {
    this.revealLayer.style.transition = 'none';
    this.revealLayer.style.background = color;
    this.revealLayer.style.opacity = '1';
    requestAnimationFrame(() => {
      this.revealLayer.style.transition = 'opacity 0.9s ease-out';
      this.revealLayer.style.opacity = '0';
    });
  }

  private showEmoticons(emotes: Array<{ u: string; emoji: string }>, actors: any[]) {
    for (const e of emotes) {
      const a = actors.find((x: any) => String(x.u) === String(e.u));
      const el = node('div', 'rez-emote', e.emoji);
      const left = a ? posToLeft(Number(a.pos || 7)) : '50%';
      el.style.left = left;
      this.stage.append(el);
      setTimeout(() => el.remove(), 2200);
    }
  }

  private showTitleCard(card: { main: string; sub: string }) {
    this.titleCard.replaceChildren(node('strong', '', card.main), node('span', '', card.sub || ''));
    this.titleCard.hidden = false;
    setTimeout(() => { if (!this.destroyed) this.titleCard.hidden = true; }, 3200);
  }

  private showBacklog() {
    if (!this.backlogOverlay.hidden) { this.backlogOverlay.hidden = true; return; }
    this.backlogList.replaceChildren();
    const max = this.position;
    for (let i = Math.max(0, max - 120); i <= max; i++) {
      const f = this.frames[i];
      if (!f?.text) continue;
      const idx = i;
      const item = node('button', 'rez-backlog-item') as HTMLButtonElement;
      item.type = 'button';
      const spk = f.speaker ? `${f.speaker}：` : '';
      item.textContent = `${spk}${f.text.replace(/\n/g, ' ')}`;
      item.addEventListener('click', () => {
        this.backlogOverlay.hidden = true;
        this.goTo(idx, true);
      });
      this.backlogList.append(item);
    }
    this.backlogOverlay.hidden = false;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.clearAuto();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.dcgObserver?.disconnect();
    for (const audio of [this.voiceAudio, this.bgmAudio, this.bgvAudio, this.seAudio]) {
      try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
    }
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    this.dcgSpine = null;
    this.controls.destroy();
    this.host.replaceChildren();
  }
}
