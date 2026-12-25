import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { decodeSteps } from '../src/steps-codec.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

/** Shared in-page media resolver cache (one fetch per logical asset per session). */
const mediaPromises = new Map<string, Promise<any>>();

export function makeMediaResolver(assetRoot: string) {
  const apiBase = assetRoot.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string, variant = ''): Promise<any> => {
    const key = `${kind}|${u}|${variant}`;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const suffix = variant ? `&v=${encodeURIComponent(variant)}` : '';
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}${suffix}`;
    const p = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = await res.json();
        if (!res.ok || !body.file) throw new Error(body.error || `HTTP ${res.status}`);
        return body;
      })
      .catch(err => { mediaPromises.delete(key); throw err; });
    mediaPromises.set(key, p);
    return p;
  };
}

interface StageActor { name: string; pos: string; key: string }

interface StageState {
  bg: string;
  ev: string;
  actors: Map<number, StageActor>;
  bgm: string;
  uiOn: boolean;
}

function emptyState(): StageState {
  return { bg: '', ev: '', actors: new Map(), bgm: '', uiOn: true };
}

export class TaimaninStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  stage: HTMLElement;
  bgImage: HTMLImageElement;
  solidLayer: HTMLElement;
  evImage: HTMLImageElement;
  actorsLayer: HTMLElement;
  flashLayer: HTMLElement;
  sceneBadge: HTMLElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  hint: HTMLElement;
  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  controls: StoryControls;
  status: HTMLElement;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  bgmVolume: HTMLInputElement;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  seAudio: HTMLAudioElement;

  data: any = null;
  steps: any[] = [];
  sayIndices: number[] = [];
  position = 0;
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  asset: (file: string) => string;
  actorElements = new Map<number, { holder: HTMLElement; img: HTMLImageElement; key: string }>();
  currentVoiceTag = '';
  currentBgmUrl = '';
  renderToken = 0;
  destroyed = false;
  sayStepToRaw: number[] = [];

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    this.asset = options.asset || (file => `library/${file}`);
    this.resolveMedia = makeMediaResolver(options.assetRoot || this.asset('').replace(/[^/]+$/, '') || 'library/');

    host.classList.add('taimanin-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '对魔忍RPGX 剧情，点击画面或按空格继续');

    this.currentBgmName = '';
    this.stage = node('div', 'tm-stage');
    this.bgImage = node('img', 'tm-layer tm-bg');
    this.bgImage.alt = '';
    this.bgImage.hidden = true;
    this.solidLayer = node('div', 'tm-solid');
    this.solidLayer.hidden = true;
    this.evImage = node('img', 'tm-layer tm-ev');
    this.evImage.alt = '';
    this.evImage.hidden = true;
    this.actorsLayer = node('div', 'tm-actors');
    this.flashLayer = node('div', 'tm-flash');
    this.flashLayer.hidden = true;
    this.sceneBadge = node('span', 'tm-scene-badge');
    this.voiceBadge = node('button', 'tm-voice-badge', '');
    this.voiceBadge.type = 'button';
    this.voiceBadge.title = '重播当前语音';
    this.voiceBadge.hidden = true;
    this.voiceBadge.addEventListener('click', e => { e.stopPropagation(); this.playCurrentVoice(true); }, { signal: this.events.signal });

    this.dialogue = node('div', 'tm-dialogue');
    this.speaker = node('strong', 'tm-speaker');
    this.text = node('p', 'tm-text');
    this.hint = node('span', 'tm-hint', '▼');
    this.dialogue.append(this.speaker, this.text, this.hint);
    this.stage.append(this.bgImage, this.solidLayer, this.evImage, this.actorsLayer, this.flashLayer, this.sceneBadge, this.voiceBadge, this.dialogue);

    // Backlog overlay
    this.backlogOverlay = node('div', 'tm-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'tm-backlog-head');
    const blTitle = node('strong', '', '台词回溯');
    const blClose = node('button', 'secondary-button', '关闭');
    blClose.type = 'button';
    blClose.addEventListener('click', () => { this.backlogOverlay.hidden = true; }, { signal: this.events.signal });
    blHead.append(blTitle, blClose);
    this.backlogList = node('div', 'tm-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);
    this.stage.append(this.backlogOverlay);

    this.voiceAudio = new Audio(); this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio(); this.bgmAudio.loop = true; this.bgmAudio.volume = 0.38;
    this.seAudio = new Audio(); this.seAudio.preload = 'auto';
    this.voiceAudio.dataset.kind = 'voice';
    this.bgmAudio.dataset.kind = 'bgm';
    this.seAudio.dataset.kind = 'se';
    this.voiceAudio.addEventListener('ended', () => {
      if (this.autoPlay && !this.destroyed && this.backlogOverlay.hidden) this.step(1);
    }, { signal: this.events.signal });

    this.status = node('span', 'tm-position', '正在读取剧情…');
    this.controls = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart(),
    }, { className: 'tm-controls', position: this.status, onError: error => this.fail(error) });

    this.autoButton = this.toolBtn('自动播放', () => this.toggleAuto());
    this.voiceButton = this.toolBtn('语音：开', () => { this.voiceEnabled = !this.voiceEnabled; this.voiceButton.textContent = `语音：${this.voiceEnabled ? '开' : '关'}`; if (!this.voiceEnabled) this.voiceAudio.pause(); else this.playCurrentVoice(true); });
    this.bgmButton = this.toolBtn('BGM：开', () => { this.bgmEnabled = !this.bgmEnabled; this.bgmButton.textContent = `BGM：${this.bgmEnabled ? '开' : '关'}`; this.syncBgm(this.currentBgmName); });
    this.bgmVolume = node('input', 'tm-bgm-volume') as HTMLInputElement;
    this.bgmVolume.type = 'range'; this.bgmVolume.min = '0'; this.bgmVolume.max = '100'; this.bgmVolume.value = '38';
    this.bgmVolume.title = '背景音乐音量';
    this.bgmVolume.addEventListener('input', () => { this.bgmAudio.volume = Number(this.bgmVolume.value) / 100; }, { signal: this.events.signal });
    const backlogBtn = this.toolBtn('台词回溯', () => this.showBacklog());
    const wrap = node('div', 'tm-extra-controls');
    wrap.append(this.autoButton, this.voiceButton, this.bgmButton, this.bgmVolume, backlogBtn);
    this.controls.element.append(wrap);
    for (const b of [this.controls.previous, this.controls.next, this.controls.restart]) b.disabled = false;

    const audioSink = node('div', 'tm-audio-sink');
    audioSink.hidden = true;
    audioSink.append(this.voiceAudio, this.bgmAudio, this.seAudio);
    host.replaceChildren(this.stage, this.controls.element, audioSink);
    (host as any).__taimaninPlayer = this;
    host.addEventListener('keydown', e => this.onKey(e), { signal: this.events.signal });
    this.stage.addEventListener('click', e => {
      if ((e.target as HTMLElement)?.closest('button,input,.tm-backlog')) return;
      this.step(1);
    }, { signal: this.events.signal });
  }

  // Declared as class field via interface merge (avoid TS private ordering lint).
  currentBgmName = '';

  private toolBtn(label: string, action: () => void): HTMLButtonElement {
    const b = node('button', 'secondary-button tm-tool-btn', label);
    b.type = 'button';
    b.addEventListener('click', e => { e.stopPropagation(); action(); }, { signal: this.events.signal });
    return b;
  }

  onKey(e: KeyboardEvent) {
    if ((e.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if (e.key === 'Escape' && !this.backlogOverlay.hidden) { this.backlogOverlay.hidden = true; return; }
    if ([' ', 'ArrowRight', 'Enter'].includes(e.key)) { e.preventDefault(); this.step(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
    else if (e.key === 'Home') { e.preventDefault(); this.restart(); }
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.steps)) throw new Error('对魔忍剧情文件无效。');
    this.data = data;
    this.steps = decodeSteps(data.steps);
    this.sayIndices = [];
    this.sayStepToRaw = [];
    this.steps.forEach((s, i) => { if (s.k === 'say') { this.sayIndices.push(i); this.sayStepToRaw.push(i); } });
    if (!this.sayIndices.length) this.sayIndices = [-1];
    this.position = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.sayIndices.length) {
        this.position = saved.line;
      }
    } catch { /* ignore storage errors */ }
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
    if (this.autoPlay) {
      if (!this.voiceAudio.paused) return;
      this.playCurrentVoice(false);
    } else {
      this.voiceAudio.pause();
    }
  }

  updateButtons() {
    const total = this.sayIndices.length;
    this.controls.previous.disabled = this.position <= 0;
    this.controls.next.disabled = this.position >= total - 1;
    this.controls.restart.disabled = total === 0;
    this.status.textContent = `${Math.min(this.position + 1, total)} / ${total} 句`;
  }

  computeState(targetRaw: number): { state: StageState; segSe: string[]; segFx: any[] } {
    const state = emptyState();
    const segStart = this.position > 0 ? (this.sayIndices[this.position - 1] + 1) : 0;
    const segSe: string[] = [];
    const segFx: any[] = [];
    for (let i = 0; i <= targetRaw && i < this.steps.length; i++) {
      const s = this.steps[i];
      switch (s.k) {
        case 'bg': state.bg = s.v || ''; break;
        case 'ev': state.ev = s.v || ''; break;
        case 'actor': state.actors.set(s.slot, { name: s.name, pos: s.pos || 'CENTER', key: s.name }); break;
        case 'out': state.actors.delete(s.slot); break;
        case 'bgm': state.bgm = s.v || ''; break;
        case 'ui': state.uiOn = !!s.on; break;
        case 'se': if (i >= segStart) segSe.push(s.v); break;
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

    // Speaker & text
    this.speaker.textContent = say.speaker || '';
    this.speaker.hidden = !say.speaker;
    this.dialogue.classList.toggle('narration', !say.speaker);
    this.text.textContent = say.text || '';
    this.dialogue.hidden = !(state.uiOn || say.text);

    // Background / solid / EV
    this.renderBackground(state.bg, token);
    this.renderEv(state.ev, token);
    this.renderActors(state.actors, token);
    this.renderSceneBadge(state, say);
    this.currentBgmName = state.bgm;
    this.syncBgm(state.bgm);

    if (say.voice && (forceAudio || advance)) this.playCurrentVoice(false);
    else if (advance) this.voiceAudio.pause();
    else if (this.autoPlay && (!say.voice || !this.voiceEnabled)) {
      const voice = say.voice;
      setTimeout(() => {
        if (!this.destroyed && this.autoPlay && token === this.renderToken) {
          if (voice && this.voiceEnabled) return;
          this.step(1);
        }
      }, 2200);
    }

    if (advance) {
      for (const se of segSe) this.playSe(se);
      for (const fx of segFx) this.playFx(fx);
    }
  }

  async renderBackground(bg: string, token: number) {
    const key = bg.toLowerCase();
    if (key === 'white' || key === 'black' || key === 'white_screen' || key === 'black_screen') {
      this.bgImage.hidden = true;
      this.solidLayer.hidden = false;
      this.solidLayer.style.background = key.startsWith('white') ? '#fff' : '#000';
      return;
    }
    this.solidLayer.hidden = true;
    if (!bg) { this.bgImage.hidden = true; this.bgImage.removeAttribute('src'); return; }
    try {
      const r = await this.resolveMedia('bg', bg);
      if (token !== this.renderToken || this.destroyed) return;
      this.bgImage.src = this.asset(r.file);
      this.bgImage.hidden = false;
    } catch { if (token === this.renderToken) this.bgImage.hidden = true; }
  }

  async renderEv(ev: string, token: number) {
    if (!ev) { this.evImage.hidden = true; this.evImage.removeAttribute('src'); return; }
    try {
      const r = await this.resolveMedia('ev', ev);
      if (token !== this.renderToken || this.destroyed) return;
      this.evImage.src = this.asset(r.file);
      this.evImage.hidden = false;
    } catch { if (token === this.renderToken) this.evImage.hidden = true; }
  }

  actorPosition(slot: number, pos: string, slots: Array<[number, StageActor]>): number {
    // Group actors sharing the same horizontal position so multiple standees don't overlap perfectly.
    const same = slots.filter(([, a]) => (a.pos || 'CENTER') === pos).map(([s]) => s);
    const groupIndex = same.indexOf(slot);
    const base = pos === 'LEFT' ? 24 : pos === 'RIGHT' ? 76 : 50;
    if (same.length <= 1) {
      // Slightly spread far-apart slots when two actors occupy LEFT or RIGHT edge slots.
      return base;
    }
    const spread = same.length === 2 ? 20 : 15;
    return base + (groupIndex - (same.length - 1) / 2) * spread;
  }

  renderActors(actors: Map<number, StageActor>, token: number) {
    for (const [slot, entry] of this.actorElements) {
      if (!actors.has(slot)) { entry.holder.remove(); this.actorElements.delete(slot); }
    }
    const slots = [...actors.entries()].sort((a, b) => a[0] - b[0]);
    for (const [slot, info] of slots) {
      let entry = this.actorElements.get(slot);
      const stateKey = `${info.name}|${info.key}`;
      if (!entry) {
        const holder = node('div', 'tm-actor');
        const img = node('img', 'tm-actor-img');
        img.alt = info.name;
        holder.append(img);
        this.actorsLayer.append(holder);
        entry = { holder, img, key: '' };
        this.actorElements.set(slot, entry);
      }
      entry.holder.style.left = `${this.actorPosition(slot, info.pos, slots)}%`;
      entry.holder.style.zIndex = String(10 + slot);
      if (entry.key !== stateKey) {
        entry.key = stateKey;
        const name = info.name;
        this.resolveMedia('actor', name)
          .then(r => {
            if (this.destroyed || entry!.key !== stateKey) return;
            entry!.img.src = this.asset(r.file);
          })
          .catch(() => { if (token === this.renderToken && entry) entry.holder.remove(); });
      }
    }
  }

  renderSceneBadge(state: StageState, say: any) {
    const parts: string[] = [];
    if (state.ev) parts.push(`EV ${state.ev}`);
    else if (state.bg) parts.push(`BG ${state.bg}`);
    if (state.bgm) parts.push(`BGM ${state.bgm}`);
    this.sceneBadge.textContent = parts.join(' · ');
    this.sceneBadge.hidden = parts.length === 0;
    this.currentVoiceTag = say.voice || '';
    this.voiceBadge.textContent = say.voice ? `🔊 ${say.voice}` : '';
    this.voiceBadge.hidden = !say.voice;
  }

  async syncBgm(bgm: string) {
    if (!bgm || !this.bgmEnabled) {
      this.bgmAudio.pause();
      if (!bgm) { this.bgmAudio.removeAttribute('src'); this.currentBgmUrl = ''; }
      return;
    }
    const desiredKey = `bgm:${bgm}`;
    if (this.bgmAudio.dataset.key === desiredKey && !this.bgmAudio.paused) return;
    try {
      const r = await this.resolveMedia('bgm', bgm);
      if (this.destroyed) return;
      if (this.currentBgmUrl !== r.file || this.bgmAudio.dataset.key !== desiredKey) {
        this.currentBgmUrl = r.file;
        this.bgmAudio.dataset.key = desiredKey;
        this.bgmAudio.src = this.asset(r.file);
      }
      if (this.bgmEnabled) await this.bgmAudio.play().catch(() => {});
    } catch { /* BGM missing — keep playing story */ }
  }

  playSe(name: string) {
    this.resolveMedia('se', name)
      .then(r => { if (!this.destroyed) { this.seAudio.src = this.asset(r.file); this.seAudio.play().catch(() => {}); } })
      .catch(() => {});
  }

  playFx(fx: any) {
    if (fx.type === 'flash') {
      this.flashLayer.hidden = false;
      this.flashLayer.style.background = '#fff';
      this.flashLayer.classList.remove('active');
      void this.flashLayer.offsetWidth;
      this.flashLayer.classList.add('active');
      setTimeout(() => { this.flashLayer.hidden = true; }, 650);
    } else if (fx.type === 'quake') {
      this.stage.classList.remove('tm-quake');
      void this.stage.offsetWidth;
      this.stage.classList.add('tm-quake');
      setTimeout(() => this.stage.classList.remove('tm-quake'), 600);
    } else if (fx.type === 'fade') {
      this.flashLayer.hidden = false;
      this.flashLayer.style.background = '#000';
      this.flashLayer.classList.remove('active');
      void this.flashLayer.offsetWidth;
      this.flashLayer.classList.add('fade-in');
      setTimeout(() => { this.flashLayer.hidden = true; this.flashLayer.classList.remove('fade-in'); }, 750);
    }
  }

  async playCurrentVoice(manual: boolean) {
    const tag = this.currentVoiceTag;
    if (!tag || (!this.voiceEnabled && !manual)) return;
    try {
      const r = await this.resolveMedia('voice', tag);
      if (this.destroyed || tag !== this.currentVoiceTag) return;
      this.voiceAudio.src = this.asset(r.file);
      this.voiceAudio.currentTime = 0;
      await this.voiceAudio.play().catch(() => {
        if (manual || !this.autoPlay) return;
        // Autoplay policy: retry on next user gesture.
        const resume = () => {
          document.removeEventListener('click', resume);
          if (!this.destroyed && this.autoPlay) this.voiceAudio.play().catch(() => {});
        };
        document.addEventListener('click', resume);
      });
    } catch (err) { console.warn('[taimanin] voice error', tag, err); }
  }

  showBacklog() {
    this.voiceAudio.pause();
    this.toggleAuto(false);
    this.backlogList.replaceChildren();
    for (let i = Math.max(0, this.position - 60); i <= this.position; i++) {
      const s = this.steps[this.sayIndices[i]];
      if (!s) continue;
      const row = node('div', `tm-backlog-row${i === this.position ? ' current' : ''}`);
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
    if ((this.host as any).__taimaninPlayer === this) delete (this.host as any).__taimaninPlayer;
    this.destroyed = true;
    this.events.abort();
    for (const audio of [this.voiceAudio, this.bgmAudio, this.seAudio]) {
      try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch { /* ignore */ }
    }
    this.controls.destroy();
    this.host.replaceChildren();
  }
}
