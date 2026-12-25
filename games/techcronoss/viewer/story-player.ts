import { StoryControls } from '../../../app/viewer/story-controls.ts';
import * as PIXI from 'pixi.js';
import { decodeStorySteps } from '../src/steps-codec.ts';
import { makeMediaResolver, loadSkeleton42, createSpine, applyFace, resolveSpineKeyForUnit, getSkeletonLocalBounds } from './spine-common.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

interface ActorInfo { unit: string; kind: string; x: number; face: string }
interface StageState {
  bg: string; ev: string; movie: string; bgm: string; blackout: number; uiOn: boolean;
  actors: Map<number, ActorInfo>;
}

function emptyState(): StageState {
  return { bg: '', ev: '', movie: '', bgm: '', blackout: 0, uiOn: true, actors: new Map() };
}

interface ActorEntry {
  xPct: number;
  unitKey: string;
  face: string;
  spine: any;
  holder: any;
  loading: boolean;
}

export class TechCronossStoryPlayer {
  host: HTMLElement;
  options: any;
  metadata: any;
  events = new AbortController();
  stage: HTMLElement;
  bgImage: HTMLImageElement;
  solidLayer: HTMLElement;
  evImage: HTMLImageElement;
  evVideo: HTMLVideoElement;
  movieVideo: HTMLVideoElement;
  blackoutLayer: HTMLElement;
  flashLayer: HTMLElement;
  badge: HTMLElement;
  spineNote: HTMLElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;
  status: HTMLElement;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  seAudio: HTMLAudioElement;

  app: any = null;
  actorLayer: any = null;
  actorEntries = new Map<number, ActorEntry>();
  layoutScale = 1;
  layoutBaseHeights = new Map<number, number>();

  data: any = null;
  steps: any[] = [];
  sayIndices: number[] = [];
  position = 0;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  asset: (file: string) => string;
  assetRoot: string;
  currentVoiceTag = '';
  currentBgmUrl = '';
  renderToken = 0;
  destroyed = false;
  autoTimer: any = null;

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata;
    this.asset = options.asset || ((file: string) => `library/${file}`);
    this.assetRoot = options.assetRoot || (options.asset ? options.asset('') : 'library/');
    this.resolveMedia = makeMediaResolver(this.assetRoot);

    host.classList.add('tcx-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'TechCronoss X 剧情，点击画面或按空格继续');

    this.stage = node('div', 'tcx-stage');
    this.bgImage = node('img', 'tcx-layer tcx-bg');
    this.bgImage.alt = ''; this.bgImage.hidden = true;
    this.solidLayer = node('div', 'tcx-layer tcx-solid');
    this.solidLayer.hidden = true;
    this.evImage = node('img', 'tcx-layer tcx-ev');
    this.evImage.alt = ''; this.evImage.hidden = true;
    this.evVideo = node('video', 'tcx-layer tcx-ev-video') as HTMLVideoElement;
    this.evVideo.loop = true; this.evVideo.muted = true; this.evVideo.playsInline = true; this.evVideo.hidden = true;
    this.movieVideo = node('video', 'tcx-layer tcx-movie') as HTMLVideoElement;
    this.movieVideo.loop = true; this.movieVideo.muted = true; this.movieVideo.playsInline = true; this.movieVideo.hidden = true;
    this.blackoutLayer = node('div', 'tcx-layer tcx-blackout');
    this.flashLayer = node('div', 'tcx-layer tcx-flash');
    this.flashLayer.hidden = true;
    this.badge = node('span', 'tcx-badge');
    this.spineNote = node('span', 'tcx-spine-note');
    this.spineNote.hidden = true;
    this.voiceBadge = node('button', 'tcx-voice-badge') as HTMLButtonElement;
    this.voiceBadge.type = 'button'; this.voiceBadge.title = '重播当前语音'; this.voiceBadge.hidden = true;
    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.playCurrentVoice(true); }, { signal: this.events.signal });

    this.dialogue = node('div', 'tcx-dialogue');
    this.speaker = node('strong', 'tcx-speaker');
    this.text = node('p', 'tcx-text');
    const hint = node('span', 'tcx-hint', '▼');
    this.dialogue.append(this.speaker, this.text, hint);

    this.backlogOverlay = node('div', 'tcx-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'tcx-backlog-head');
    const blTitle = node('strong', '', '台词回溯');
    const blClose = node('button', 'secondary-button', '关闭');
    blClose.type = 'button';
    blClose.addEventListener('click', () => { this.backlogOverlay.hidden = true; }, { signal: this.events.signal });
    blHead.append(blTitle, blClose);
    this.backlogList = node('div', 'tcx-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);

    this.stage.append(this.bgImage, this.solidLayer, this.evImage, this.evVideo, this.movieVideo, this.blackoutLayer, this.flashLayer, this.badge, this.spineNote, this.voiceBadge, this.dialogue, this.backlogOverlay);

    this.voiceAudio = new Audio(); this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio(); this.bgmAudio.loop = true; this.bgmAudio.volume = 0.4;
    this.seAudio = new Audio(); this.seAudio.preload = 'auto';
    this.voiceAudio.addEventListener('ended', () => {
      if (this.autoPlay && !this.destroyed && this.backlogOverlay.hidden) this.step(1);
    }, { signal: this.events.signal });

    this.status = node('span', 'tcx-position', '正在读取剧情…');
    this.controls = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart(),
    }, { className: 'tcx-controls', position: this.status, onError: (e: Error) => this.fail(e) });

    this.autoButton = this.toolBtn('自动播放', () => this.toggleAuto());
    this.voiceButton = this.toolBtn('语音：开', () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.voiceButton.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`;
      if (!this.voiceEnabled) this.voiceAudio.pause(); else this.playCurrentVoice(true);
    });
    this.bgmButton = this.toolBtn('BGM：开', () => {
      this.bgmEnabled = !this.bgmEnabled;
      this.bgmButton.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`;
      this.syncBgm(this.lastBgm);
    });
    const vol = node('input', 'tcx-bgm-vol') as HTMLInputElement;
    vol.type = 'range'; vol.min = '0'; vol.max = '100'; vol.value = '40'; vol.title = '背景音乐音量';
    vol.addEventListener('input', () => { this.bgmAudio.volume = Number(vol.value) / 100; }, { signal: this.events.signal });
    const blBtn = this.toolBtn('台词回溯', () => this.showBacklog());
    const wrap = node('div', 'tcx-extra-controls');
    wrap.append(this.autoButton, this.voiceButton, this.bgmButton, vol, blBtn);
    this.controls.element.append(wrap);
    for (const b of [this.controls.previous, this.controls.next, this.controls.restart]) b.disabled = false;

    const audioSink = node('div');
    audioSink.hidden = true;
    audioSink.append(this.voiceAudio, this.bgmAudio, this.seAudio);
    host.replaceChildren(this.stage, this.controls.element, audioSink);

    host.addEventListener('keydown', e => this.onKey(e), { signal: this.events.signal });
    this.stage.addEventListener('click', e => {
      if ((e.target as HTMLElement)?.closest('button,input,.tcx-backlog,video')) return;
      this.step(1);
    }, { signal: this.events.signal });
  }

  lastBgm = '';

  private toolBtn(label: string, action: () => void): HTMLButtonElement {
    const b = node('button', 'secondary-button tcx-tool-btn', label);
    b.type = 'button';
    b.addEventListener('click', e => { e.stopPropagation(); action(); }, { signal: this.events.signal });
    return b;
  }

  private ensureStageCanvas() {
    if (this.app || this.destroyed) return;
    const app = new PIXI.Application({ backgroundAlpha: 0, antialias: true, autoDensity: true, resizeTo: this.stage });
    this.app = app;
    const c = app.view as HTMLCanvasElement;
    c.className = 'tcx-layer tcx-actors-canvas';
    // Insert above video layers, below blackout/UI layers
    this.movieVideo.after(c);
    this.actorLayer = new PIXI.Container();
    app.stage.addChild(this.actorLayer);
  }

  onKey(e: KeyboardEvent) {
    if ((e.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if (e.key === 'Escape' && !this.backlogOverlay.hidden) { this.backlogOverlay.hidden = true; return; }
    if ([' ', 'ArrowRight', 'Enter'].includes(e.key)) { e.preventDefault(); this.step(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
    else if (e.key === 'Home') { e.preventDefault(); this.restart(); }
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.steps)) throw new Error('TechCronoss 剧情文件无效。');
    this.data = data;
    this.steps = decodeStorySteps(data.steps);
    this.sayIndices = [];
    this.steps.forEach((s, i) => { if (s.k === 'say') this.sayIndices.push(i); });
    if (!this.sayIndices.length) this.sayIndices = [-1];
    this.position = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.sayIndices.length) this.position = saved.line;
    } catch { /* ignore */ }
    this.ensureStageCanvas();
    this.render(false, true);
    this.host.focus({ preventScroll: true });
  }

  save() {
    if (!this.data || this.sayIndices[0] === -1) return;
    try { localStorage.setItem(this.options.positionKey, JSON.stringify({ id: this.data.id, line: this.position })); } catch { /* ignore */ }
  }

  currentSay() {
    const idx = this.sayIndices[this.position];
    return idx >= 0 ? this.steps[idx] : { speaker: '', text: '', voice: '' };
  }

  step(delta: number) {
    if (!this.data || !this.steps.length) return;
    if (!this.backlogOverlay.hidden && delta > 0) this.backlogOverlay.hidden = true;
    const nextPos = this.position + delta;
    if (nextPos < 0 || nextPos >= this.sayIndices.length) {
      if (this.autoPlay && nextPos >= this.sayIndices.length) this.toggleAuto(false);
      this.updateButtons();
      return;
    }
    this.position = nextPos;
    this.save();
    this.render(delta > 0, false);
  }

  restart() {
    if (!this.data) return;
    this.toggleAuto(false);
    this.position = 0;
    this.save();
    this.render(false, true);
  }

  toggleAuto(force?: boolean) {
    this.autoPlay = force == null ? !this.autoPlay : Boolean(force);
    this.autoButton.textContent = this.autoPlay ? '停止自动' : '自动播放';
    this.autoButton.classList.toggle('primary-button', this.autoPlay);
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.autoPlay) {
      if (this.voiceAudio.paused) this.playCurrentVoice(false);
    } else this.voiceAudio.pause();
  }

  updateButtons() {
    const total = this.sayIndices.length;
    this.controls.previous.disabled = this.position <= 0;
    this.controls.next.disabled = this.position >= total - 1;
    this.controls.restart.disabled = total === 0;
    this.status.textContent = `${Math.min(this.position + 1, total)} / ${total} 句`;
  }

  computeState(targetRaw: number) {
    const state = emptyState();
    const segStart = this.position > 0 ? (this.sayIndices[this.position - 1] + 1) : 0;
    const segSe: string[] = [];
    const segFx: any[] = [];
    for (let i = 0; i <= targetRaw && i < this.steps.length; i++) {
      const s = this.steps[i];
      switch (s.k) {
        case 'bg': state.bg = s.v || ''; break;
        case 'ev': state.ev = s.v || ''; break;
        case 'movie': state.movie = s.v || ''; break;
        case 'actor': state.actors.set(s.slot, { unit: s.unit, kind: s.kind, x: s.x, face: s.face }); break;
        case 'out': state.actors.delete(s.slot); break;
        case 'bgm': state.bgm = s.v || ''; break;
        case 'blackout': state.blackout = Math.max(0, Math.min(1, s.v || 0)); break;
        case 'ui': state.uiOn = !!s.on; break;
        case 'se': if (i >= segStart && s.v) segSe.push(s.v); break;
        case 'fx': if (i >= segStart) segFx.push(s); break;
      }
    }
    return { state, segSe, segFx };
  }

  render(advance: boolean, forceAudio: boolean) {
    if (this.destroyed || !this.data) return;
    const token = ++this.renderToken;
    this.updateButtons();
    const say = this.currentSay();
    const rawIndex = this.sayIndices[this.position];
    const { state, segSe, segFx } = this.computeState(rawIndex);

    this.speaker.textContent = say.speaker || '';
    this.speaker.hidden = !say.speaker;
    this.text.textContent = say.text || '';
    this.dialogue.classList.toggle('narration', !say.speaker);
    this.dialogue.hidden = !state.uiOn && !say.text;

    this.renderBackground(state.bg, token);
    this.renderEv(state.ev, state.movie, token);
    this.renderActors(state.actors);
    this.blackoutLayer.style.opacity = String(state.blackout);
    this.lastBgm = state.bgm;
    this.syncBgm(state.bgm);

    const parts: string[] = [];
    if (state.movie) parts.push(`動画 ${state.movie.split('/').pop()}`);
    else if (state.ev) parts.push(`EV ${state.ev.split('/').pop()}`);
    if (state.bgm) parts.push(`BGM ${state.bgm}`);
    this.badge.textContent = parts.join(' · ');
    this.badge.hidden = parts.length === 0;

    this.currentVoiceTag = say.voice || '';
    this.voiceBadge.textContent = say.voice ? '🔊 重播语音' : '';
    this.voiceBadge.hidden = !say.voice;

    if (say.voice && (forceAudio || advance || (this.autoPlay && this.voiceAudio.paused))) {
      this.playCurrentVoice(false);
    } else {
      if (advance) this.voiceAudio.pause();
      if (this.autoPlay && (!say.voice || !this.voiceEnabled)) {
        const ms = Math.min(6500, 1800 + String(say.text || '').length * 65);
        this.autoTimer = setTimeout(() => {
          if (!this.destroyed && this.autoPlay && token === this.renderToken) this.step(1);
        }, ms);
      }
    }

    if (advance) {
      for (const se of segSe) this.playSe(se);
      for (const fx of segFx) this.playFx(fx);
    }
  }

  async renderBackground(bg: string, token: number) {
    const lower = bg.toLowerCase().replace(/^#/, '');
    if (lower === 'white' || lower === 'black' || lower === 'ffffff' || lower === '000000') {
      this.bgImage.hidden = true;
      this.solidLayer.hidden = false;
      this.solidLayer.style.background = (lower === 'white' || lower === 'ffffff') ? '#ffffff' : '#000000';
      return;
    }
    this.solidLayer.hidden = true;
    if (!bg) { this.bgImage.hidden = true; this.bgImage.removeAttribute('src'); return; }
    try {
      const r = await this.resolveMedia('bg', bg);
      if (token !== this.renderToken || this.destroyed) return;
      this.bgImage.src = this.asset(r.file);
      this.bgImage.hidden = false;
    } catch { if (token === this.renderToken && !this.destroyed) this.bgImage.hidden = true; }
  }

  renderEv(ev: string, movie: string, _token: number) {
    if (!ev) {
      if (this.evImage.dataset.key) { this.evImage.removeAttribute('src'); this.evImage.dataset.key = ''; }
      this.evImage.hidden = true;
    } else if (this.evImage.dataset.key !== ev) {
      this.evImage.dataset.key = ev;
      this.evImage.hidden = true;
      this.resolveMedia('ev', ev).then(r => {
        if (this.destroyed || this.evImage.dataset.key !== ev) return;
        this.evImage.src = this.asset(r.file);
        this.evImage.hidden = false;
      }).catch(() => { if (this.evImage.dataset.key === ev) this.evImage.hidden = true; });
    }

    if (!movie) {
      if (!this.movieVideo.hidden || this.movieVideo.src) {
        try { this.movieVideo.pause(); this.movieVideo.removeAttribute('src'); this.movieVideo.load(); } catch { /* ignore */ }
        this.movieVideo.dataset.key = '';
      }
      this.movieVideo.hidden = true;
      return;
    }
    if (this.movieVideo.dataset.key === movie && !this.movieVideo.hidden) return;
    this.movieVideo.dataset.key = movie;
    this.resolveMedia('movie', movie).then(r => {
      if (this.destroyed || this.movieVideo.dataset.key !== movie) return;
      this.movieVideo.src = this.asset(r.file);
      this.movieVideo.hidden = false;
      this.movieVideo.play().catch(() => {});
    }).catch(() => { if (this.movieVideo.dataset.key === movie) this.movieVideo.hidden = true; });
  }

  renderActors(actors: Map<number, ActorInfo>) {
    if (!this.actorLayer) return;
    for (const [slot, entry] of [...this.actorEntries]) {
      if (!actors.has(slot)) {
        try { entry.holder?.destroy({ children: true }); } catch { /* ignore */ }
        this.actorEntries.delete(slot);
      }
    }
    for (const [slot, info] of actors) {
      const skelKey = resolveSpineKeyForUnit(info.unit, info.kind);
      if (!skelKey) continue;
      let entry = this.actorEntries.get(slot);
      if (entry && entry.unitKey === skelKey) {
        if (entry.spine && entry.face !== info.face) {
          entry.face = info.face;
          applyFace(entry.spine, info.face || 'em_default');
          this.layoutActors();
          this.renderStage();
        }
        continue;
      }
      if (entry) { try { entry.holder?.destroy({ children: true }); } catch { /* ignore */ } }
      const holder = new PIXI.Container();
      this.actorLayer.addChild(holder);
      const slotX = info.x;
      entry = { xPct: slotX, unitKey: skelKey, face: info.face || 'em_default', spine: null, holder, loading: true };
      this.actorEntries.set(slot, entry);
      const myEntry = entry;
      loadSkeleton42(skelKey, this.assetRoot, this.resolveMedia)
        .then(loaded => {
          if (this.destroyed || !this.actorEntries || this.actorEntries.get(slot) !== myEntry) return;
          try {
            const sp = createSpine(loaded.skeletonData);
            myEntry.spine = sp;
            applyFace(sp, myEntry.face || 'em_default');
            holder.addChild(sp);
            myEntry.xPct = slotX;
            myEntry.loading = false;
            this.updateSpineNote();
            this.layoutActors();
            this.renderStage();
          } catch { myEntry.loading = false; this.updateSpineNote(); }
        })
        .catch(() => { myEntry.loading = false; this.updateSpineNote(); });
    }
    this.updateSpineNote();
    this.layoutActors();
  }

  renderStage() {
    try { this.app?.render?.(); } catch { /* ignore */ }
  }

  updateSpineNote() {
    if (this.destroyed || !this.spineNote) return;
    const loading = [...this.actorEntries.values()].some(e => e.loading);
    this.spineNote.textContent = loading ? 'Spine 立绘加载中…' : '';
    this.spineNote.hidden = !loading;
  }

  layoutActors() {
    if (!this.app || !this.actorLayer) return;
    const w = this.app.screen.width || this.stage.clientWidth || 1280;
    const h = this.app.screen.height || this.stage.clientHeight || 720;
    const loaded: Array<{ slot: number; entry: ActorEntry; b: any }> = [];
    for (const [slot, entry] of this.actorEntries) {
      if (!entry.spine) continue;
      entry.spine.position.set(0, 0);
      entry.spine.scale.set(1, 1);
      const b = getSkeletonLocalBounds(entry.spine);
      if (!Number.isFinite(b?.height) || !(b.height > 10) || !(b.width > 10)) continue;
      // Find current x% from actors state — stored in holder.userData? use entry X
      loaded.push({ slot, entry, b });
    }
    if (!loaded.length) return;
    const maxH = Math.max(...loaded.map(x => x.b.height));
    const commonScale = (h * 0.86) / maxH;
    this.layoutScale = commonScale;
    for (const item of loaded) {
      const e = item.entry;
      const xPct = e.xPct;
      e.holder.scale.set(commonScale);
      e.holder.position.set(
        (xPct / 100) * w - (item.b.x + item.b.width / 2) * commonScale,
        h * 0.97 - (item.b.y + item.b.height) * commonScale,
      );
      e.holder.zIndex = item.slot;
    }
  }

  async syncBgm(bgm: string) {
    if (!bgm || !this.bgmEnabled) {
      this.bgmAudio.pause();
      if (!bgm) { this.bgmAudio.removeAttribute('src'); this.currentBgmUrl = ''; this.bgmAudio.dataset.key = ''; }
      return;
    }
    const desiredKey = `bgm:${bgm}`;
    if (this.bgmAudio.dataset.key === desiredKey && !this.bgmAudio.paused) return;
    try {
      const r = await this.resolveMedia('bgm', bgm);
      if (this.destroyed || this.lastBgm !== bgm) return;
      if (this.currentBgmUrl !== r.file || this.bgmAudio.dataset.key !== desiredKey) {
        this.currentBgmUrl = r.file;
        this.bgmAudio.dataset.key = desiredKey;
        this.bgmAudio.src = this.asset(r.file);
      }
      if (this.bgmEnabled) await this.bgmAudio.play().catch(() => {});
    } catch { /* BGM missing */ }
  }

  playSe(name: string) {
    this.resolveMedia('se', name).then(r => {
      if (!this.destroyed) { this.seAudio.src = this.asset(r.file); this.seAudio.play().catch(() => {}); }
    }).catch(() => {});
  }

  playFx(fx: any) {
    if (fx.type === 'flash' || /flash|inaho|白/i.test(fx.type)) {
      this.flashLayer.hidden = false;
      this.flashLayer.style.background = '#fff';
      this.flashLayer.classList.remove('active');
      void this.flashLayer.offsetWidth;
      this.flashLayer.classList.add('active');
      setTimeout(() => { if (!this.destroyed) this.flashLayer.hidden = true; }, 650);
    } else if (/quake|shake|yure/i.test(fx.type)) {
      this.stage.classList.remove('tcx-quake');
      void this.stage.offsetWidth;
      this.stage.classList.add('tcx-quake');
      setTimeout(() => { if (!this.destroyed) this.stage.classList.remove('tcx-quake'); }, 600);
    }
  }

  async playCurrentVoice(manual: boolean) {
    const tag = this.currentVoiceTag;
    if (!tag || (!this.voiceEnabled && !manual)) return;
    try {
      const r = await this.resolveMedia('voice', tag);
      if (this.destroyed || tag !== this.currentVoiceTag) return;
      this.voiceAudio.src = this.asset(r.file);
      this.voiceBadge.dataset.tag = tag;
      this.voiceAudio.currentTime = 0;
      await this.voiceAudio.play().catch(() => {
        if (this.autoPlay) {
          const ms = Math.min(6500, 2200 + this.currentSay().text.length * 60);
          if (this.autoTimer) clearTimeout(this.autoTimer);
          this.autoTimer = setTimeout(() => { if (!this.destroyed && this.autoPlay) this.step(1); }, ms);
        }
      });
    } catch (err) { console.warn('[tcx] voice error', tag, err); }
  }

  showBacklog() {
    this.voiceAudio.pause();
    this.toggleAuto(false);
    this.backlogList.replaceChildren();
    for (let i = Math.max(0, this.position - 60); i <= this.position; i++) {
      const s = this.steps[this.sayIndices[i]];
      if (!s) continue;
      const row = node('div', `tcx-backlog-row${i === this.position ? ' current' : ''}`);
      if (s.speaker) row.append(node('strong', '', s.speaker));
      row.append(node('span', '', s.text));
      row.style.cursor = 'pointer';
      row.addEventListener('click', () => {
        this.position = i;
        this.backlogOverlay.hidden = true;
        this.save();
        this.render(false, false);
      });
      this.backlogList.append(row);
    }
    this.backlogOverlay.hidden = false;
  }

  fail(error: Error) {
    if (this.destroyed) return;
    this.controls.next.disabled = true;
    this.controls.previous.disabled = true;
    this.status.textContent = `剧情加载失败：${error?.message || String(error)}`;
    if (!this.text.textContent) this.text.textContent = this.status.textContent;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    if (this.autoTimer) clearTimeout(this.autoTimer);
    for (const audio of [this.voiceAudio, this.bgmAudio, this.seAudio]) {
      try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
    }
    for (const v of [this.evVideo, this.movieVideo]) {
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
    }
    this.actorEntries.clear();
    if (this.app) {
      try { this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    this.controls.destroy();
    this.host.replaceChildren();
  }
}
