import { StoryControls } from '../../../app/viewer/story-controls.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

const mediaPromises = new Map<string, Promise<any>>();

export function makeMediaResolver(assetRoot: string) {
  const apiBase = assetRoot.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string, variant = ''): Promise<any> => {
    const key = `${kind}|${u}|${variant}`;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const suffix = variant ? `&v=${encodeURIComponent(variant)}` : '';
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}${suffix}`;
    const p = fetch(url, { cache: 'default' })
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

interface ActorSlot {
  root: HTMLElement;
  img: HTMLImageElement;
  video: HTMLVideoElement;
  key: string;
}

export class LlpStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  asset: (file: string) => string;
  resolveMedia: ReturnType<typeof makeMediaResolver>;

  stage: HTMLElement;
  bgImage: HTMLImageElement;
  actorsLayer: HTMLElement;
  slots: ActorSlot[];
  topbar: HTMLElement;
  counter: HTMLElement;
  titleBadge: HTMLElement;
  videoButton: HTMLButtonElement;
  backlogButton: HTMLButtonElement;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  bgSelect: HTMLSelectElement;
  voiceBadge: HTMLButtonElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  hint: HTMLElement;

  backlogOverlay: HTMLElement;
  backlogList: HTMLElement;
  videoOverlay: HTMLElement;
  cutsceneVideo: HTMLVideoElement;

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  controls: StoryControls;

  data: any = null;
  steps: any[] = [];
  sayIndices: number[] = [];
  pos = 0;
  currentRaw = -1;
  currentBg = '';
  currentBgm = '';
  autoPlay = false;
  voiceEnabled = true;
  bgmEnabled = true;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  renderToken = 0;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options || {};
    this.asset = options.asset || (file => `library/${file}`);
    this.resolveMedia = makeMediaResolver(options.assetRoot || this.asset('').replace(/[^/]+$/, '') || 'library/');

    host.classList.add('llp-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'ラスト・ロストパラダイス 剧情，点击画面或按空格继续');

    this.stage = node('div', 'llp-stage');
    this.bgImage = node('img', 'llp-bg');
    this.bgImage.alt = '';
    this.bgImage.hidden = true;
    this.actorsLayer = node('div', 'llp-actors');
    this.slots = [0, 1].map(i => {
      const root = node('div', `llp-actor-slot llp-slot-${i}`);
      root.dataset.slot = String(i);
      root.hidden = true;
      const img = node('img', 'llp-actor-img');
      img.alt = '';
      img.hidden = true;
      const video = node('video', 'llp-actor-video');
      video.muted = true; video.loop = true; video.playsInline = true; video.autoplay = true;
      video.hidden = true;
      root.append(img, video);
      this.actorsLayer.append(root);
      return { root, img, video, key: '' };
    });

    this.topbar = node('div', 'llp-topbar');
    this.counter = node('span', 'llp-counter', '0 / 0');
    this.titleBadge = node('span', 'llp-title-badge', '');
    const mkBtn = (cls: string, label: string, fn: (e: MouseEvent) => void) => {
      const b = node('button', `llp-tool-btn ${cls}`, label);
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); fn(e); }, { signal: this.events.signal });
      return b;
    };
    this.videoButton = mkBtn('llp-open-video', '▶ 剧情动画', () => { this.openCutscene(); });
    this.backlogButton = mkBtn('llp-open-backlog', '记录', () => { this.toggleBacklog(); });
    this.autoButton = mkBtn('llp-toggle-auto', '自动', () => { this.toggleAuto(); });
    this.autoButton.setAttribute('aria-pressed', 'false');
    this.voiceButton = mkBtn('llp-toggle-voice', '语音:开', () => { this.toggleVoice(); });
    this.voiceButton.setAttribute('aria-pressed', 'true');
    this.bgmButton = mkBtn('llp-toggle-bgm', 'BGM:开', () => { this.toggleBgm(); });
    this.bgmButton.setAttribute('aria-pressed', 'true');

    const bgWrap = node('label', 'llp-bg-picker');
    bgWrap.textContent = '背景 ';
    this.bgSelect = document.createElement('select');
    for (const [value, label] of [['FateBg', 'FateBg'], ['Common', 'Common']]) {
      const opt = document.createElement('option');
      opt.value = value; opt.textContent = label;
      this.bgSelect.append(opt);
    }
    this.bgSelect.addEventListener('change', e => {
      e.stopPropagation();
      this.setBackground(this.bgSelect.value);
    }, { signal: this.events.signal });
    bgWrap.append(this.bgSelect);

    this.topbar.append(this.counter, this.titleBadge, this.videoButton, bgWrap, this.backlogButton, this.autoButton, this.voiceButton, this.bgmButton);

    this.voiceBadge = mkBtn('llp-voice-badge', '🔊 重播语音', () => { this.replayVoice(); });
    this.voiceBadge.hidden = true;

    this.dialogue = node('div', 'llp-dialogue');
    this.speaker = node('strong', 'llp-speaker');
    this.text = node('p', 'llp-text');
    this.hint = node('span', 'llp-hint', '▼');
    this.dialogue.append(this.speaker, this.text, this.hint);
    this.stage.append(this.bgImage, this.actorsLayer, this.topbar, this.voiceBadge, this.dialogue);

    this.stage.addEventListener('click', e => {
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('button') || target.closest('label') || target.closest('select')) return;
      this.next().catch(() => {});
    }, { signal: this.events.signal });

    // Backlog overlay
    this.backlogOverlay = node('div', 'llp-backlog');
    this.backlogOverlay.hidden = true;
    const blHead = node('div', 'llp-backlog-head');
    blHead.append(node('strong', '', '剧情记录'));
    const blClose = node('button', 'secondary-button', '关闭');
    blClose.type = 'button';
    blClose.addEventListener('click', e => { e.stopPropagation(); this.toggleBacklog(false); }, { signal: this.events.signal });
    blHead.append(blClose);
    this.backlogList = node('div', 'llp-backlog-list');
    this.backlogOverlay.append(blHead, this.backlogList);
    this.backlogOverlay.addEventListener('click', e => {
      if ((e.target as HTMLElement) === this.backlogOverlay) this.toggleBacklog(false);
    }, { signal: this.events.signal });

    // Cutscene video overlay
    this.videoOverlay = node('div', 'llp-video-overlay');
    this.videoOverlay.hidden = true;
    const vBox = node('div', 'llp-video-box');
    const vHead = node('div', 'llp-video-head');
    const vClose = node('button', 'secondary-button', '关闭视频');
    vClose.type = 'button';
    vClose.addEventListener('click', e => { e.stopPropagation(); this.closeCutscene(); }, { signal: this.events.signal });
    vHead.append(node('span', '', '剧情过场动画'), vClose);
    this.cutsceneVideo = node('video', 'llp-cutscene-video');
    this.cutsceneVideo.controls = true; this.cutsceneVideo.playsInline = true;
    vBox.append(vHead, this.cutsceneVideo);
    this.videoOverlay.append(vBox);

    host.append(this.stage, this.backlogOverlay, this.videoOverlay);

    const position = node('span', 'llp-position');
    this.controls = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { className: 'llp-controls', position, onError: err => this.options.onError?.(err) });
    host.append(this.controls.element);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.28;

    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.host.isConnected) return;
      if (this.host.closest('dialog')?.open === false) return;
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

  async load(data: any) {
    this.data = data;
    this.steps = Array.isArray(data?.steps) ? data.steps : [];
    this.sayIndices = [];
    this.steps.forEach((s, i) => { if (s?.k === 'say') this.sayIndices.push(i); });
    this.titleBadge.textContent = String(data?.title || data?.name || '').slice(0, 26);
    this.videoButton.hidden = !Array.isArray(data?.videos) || data.videos.length === 0;
    this.controls.previous.disabled = this.controls.next.disabled = this.controls.restart.disabled = false;

    let startPos = 0;
    try {
      const saved = Number(localStorage.getItem(this.options.positionKey || ''));
      if (Number.isInteger(saved) && saved >= 0 && saved < this.sayIndices.length) startPos = saved;
    } catch { /* ignore */ }
    await this.seekToSay(startPos, true);
  }

  async setBackground(name: string) {
    if (!name) return;
    this.currentBg = name;
    if (this.bgSelect.value !== name && [...this.bgSelect.options].some(o => o.value === name)) this.bgSelect.value = name;
    try {
      const res = await this.resolveMedia('bg', name);
      this.bgImage.src = this.asset(res.file);
      this.bgImage.hidden = false;
      this.bgImage.dataset.bg = name;
    } catch { /* keep previous background */ }
  }

  async setBgm(name: string, force = false) {
    if (!name) return;
    const changed = this.currentBgm !== name;
    this.currentBgm = name;
    if (!changed && !force) {
      if (this.bgmEnabled && !this.bgmAudio.src) await this.reloadBgmSrc(name);
      return;
    }
    if (this.bgmEnabled) await this.reloadBgmSrc(name);
  }

  private async reloadBgmSrc(name: string) {
    try {
      const res = await this.resolveMedia('bgm', name);
      if (this.currentBgm !== name || !this.bgmEnabled || this.destroyed) return;
      this.bgmAudio.src = this.asset(res.file);
      this.bgmAudio.play().catch(() => {});
    } catch { /* missing BGM is non-fatal */ }
  }

  private async applyNonSay(step: any, token: number) {
    if (step.k === 'bg') {
      if (step.v !== this.currentBg) await this.setBackground(step.v);
    } else if (step.k === 'bgm') {
      await this.setBgm(step.v);
    } else if (step.k === 'actor') {
      await this.showActor(step.slot === 1 ? 1 : 0, String(step.u || ''), token);
    } else if (step.k === 'out') {
      this.hideActor(step.slot === 1 ? 1 : 0);
    }
  }

  async showActor(slotIndex: number, u: string, token: number) {
    if (!u) return;
    const slot = this.slots[slotIndex];
    slot.key = u;
    try {
      const res = await this.resolveMedia('actor', u);
      if (this.destroyed || token !== this.renderToken || slot.key !== u) return;
      if (res.video) {
        slot.img.hidden = true;
        if (slot.video.dataset.rel !== res.video) {
          slot.video.dataset.rel = res.video;
          slot.video.src = this.asset(res.video);
          slot.video.poster = this.asset(res.file);
        }
        slot.video.hidden = false;
        slot.video.play().catch(() => {});
        slot.root.classList.add('is-video');
      } else {
        slot.video.hidden = true;
        slot.video.pause();
        slot.img.src = this.asset(res.file);
        slot.img.hidden = false;
        slot.root.classList.remove('is-video');
      }
      slot.root.dataset.actorU = u;
      slot.root.hidden = false;
    } catch { /* ignore missing standee */ }
  }

  hideActor(slotIndex: number) {
    const slot = this.slots[slotIndex];
    slot.root.hidden = true;
    slot.key = '';
    try { slot.video.pause(); } catch { /* ignore */ }
  }

  private resetActors() {
    this.hideActor(0);
    this.hideActor(1);
  }

  async seekToSay(targetPos: number, initial = false) {
    const token = ++this.renderToken;
    this.clearAutoTimer();
    this.voiceAudio.pause();
    this.pos = Math.max(0, Math.min(targetPos, Math.max(0, this.sayIndices.length - 1)));

    const targetRaw = this.sayIndices.length ? this.sayIndices[this.pos] : this.steps.length;

    if (initial) {
      this.currentBg = '';
      this.currentBgm = '';
      this.resetActors();
      for (let i = 0; i < targetRaw; i++) {
        if (this.destroyed || token !== this.renderToken) return;
        if (this.steps[i]?.k !== 'say') await this.applyNonSay(this.steps[i], token);
      }
    } else if (this.currentRaw >= 0 && this.currentRaw < targetRaw) {
      // Forward: apply only non-say steps between old and new position
      for (let i = this.currentRaw + 1; i < targetRaw; i++) {
        if (this.destroyed || token !== this.renderToken) return;
        if (this.steps[i]?.k !== 'say') await this.applyNonSay(this.steps[i], token);
      }
    } else {
      // Backward or restart: replay non-say steps from beginning
      this.currentBg = '';
      this.resetActors();
      for (let i = 0; i < targetRaw; i++) {
        if (this.destroyed || token !== this.renderToken) return;
        if (this.steps[i]?.k !== 'say') await this.applyNonSay(this.steps[i], token);
      }
    }
    this.renderAtSay(targetRaw, token);
  }

  private renderAtSay(rawIndex: number, token: number) {
    if (this.destroyed || token !== this.renderToken) return;
    const step = this.steps[rawIndex] || { speaker: '', text: '（剧本结束）', voice: '' };
    this.currentRaw = rawIndex;
    this.speaker.textContent = step.speaker || '';
    this.speaker.hidden = !step.speaker;
    this.text.textContent = step.text || '';
    this.counter.textContent = this.sayIndices.length ? `${this.pos + 1} / ${this.sayIndices.length}` : `0 / 0`;
    const posEl = this.controls.element.querySelector('.story-controls-position');
    if (posEl) posEl.textContent = `${this.data?.title || this.data?.name || ''} · ${this.counter.textContent}`;
    try { localStorage.setItem(this.options.positionKey || '', String(this.pos)); } catch { /* ignore */ }

    this.renderBacklog(rawIndex);
    this.renderVoice(step);
    if (this.autoPlay) this.scheduleAuto();
  }

  private renderVoice(step: any) {
    const token = this.renderToken;
    if (step.voice && this.voiceEnabled) {
      this.voiceBadge.hidden = false;
      this.voiceBadge.dataset.voice = step.voice;
      this.resolveMedia('voice', step.voice).then(res => {
        if (this.destroyed || token !== this.renderToken || !this.voiceEnabled) return;
        this.voiceAudio.src = this.asset(res.file);
        this.voiceAudio.currentTime = 0;
        this.voiceAudio.play().catch(() => {});
      }).catch(() => { /* voice optional */ });
    } else {
      this.voiceBadge.hidden = true;
      this.voiceBadge.dataset.voice = '';
    }
  }

  private replayVoice() {
    const step = this.steps[this.currentRaw];
    if (!step?.voice) return;
    if (this.voiceAudio.src) {
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => {});
    } else {
      this.renderVoice(step);
    }
  }

  private renderBacklog(upToRaw: number) {
    this.backlogList.replaceChildren();
    for (let i = 0; i <= upToRaw && i < this.steps.length; i++) {
      const s = this.steps[i];
      if (s?.k !== 'say') continue;
      const row = node('div', 'llp-backlog-row');
      row.append(node('strong', '', s.speaker || '旁白'), node('p', '', s.text || ''));
      this.backlogList.append(row);
    }
    this.backlogList.scrollTop = this.backlogList.scrollHeight;
  }

  toggleBacklog(force?: boolean) {
    const open = force !== undefined ? force : this.backlogOverlay.hidden;
    this.backlogOverlay.hidden = !open;
  }

  private clearAutoTimer() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
  }

  toggleAuto(force?: boolean) {
    this.autoPlay = force !== undefined ? force : !this.autoPlay;
    this.autoButton.setAttribute('aria-pressed', String(this.autoPlay));
    this.autoButton.textContent = this.autoPlay ? '自动:开' : '自动';
    if (this.autoPlay) this.scheduleAuto();
    else this.clearAutoTimer();
  }

  private scheduleAuto() {
    this.clearAutoTimer();
    const delay = !this.voiceAudio.paused ? 8000 : 3600;
    this.autoTimer = setTimeout(() => {
      if (!this.destroyed && this.autoPlay && this.backlogOverlay.hidden && this.videoOverlay.hidden) {
        this.next().catch(() => {});
      }
    }, delay);
  }

  toggleVoice() {
    this.voiceEnabled = !this.voiceEnabled;
    this.voiceButton.textContent = this.voiceEnabled ? '语音:开' : '语音:关';
    this.voiceButton.setAttribute('aria-pressed', String(this.voiceEnabled));
    if (!this.voiceEnabled) this.voiceAudio.pause();
    else this.renderVoice(this.steps[this.currentRaw] || {});
  }

  toggleBgm() {
    this.bgmEnabled = !this.bgmEnabled;
    this.bgmButton.textContent = this.bgmEnabled ? 'BGM:开' : 'BGM:关';
    this.bgmButton.setAttribute('aria-pressed', String(this.bgmEnabled));
    if (this.bgmEnabled) this.setBgm(this.currentBgm || 'FortBGM', true).catch(() => {});
    else this.bgmAudio.pause();
  }

  async openCutscene() {
    const names = this.data?.videos || [];
    if (!names.length) return;
    const name = names[0];
    try {
      const res = await this.resolveMedia('video', name);
      this.voiceAudio.pause();
      if (!this.cutsceneVideo.src || this.cutsceneVideo.dataset.file !== res.file) {
        this.cutsceneVideo.dataset.file = res.file;
        this.cutsceneVideo.src = this.asset(res.file);
      }
      this.videoOverlay.hidden = false;
      await this.cutsceneVideo.play().catch(() => {});
    } catch (err: any) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  closeCutscene() {
    this.cutsceneVideo.pause();
    this.videoOverlay.hidden = true;
  }

  async next() {
    if (this.destroyed || !this.sayIndices.length) return;
    if (!this.backlogOverlay.hidden) { this.toggleBacklog(false); return; }
    if (!this.videoOverlay.hidden) return;
    if (this.pos < this.sayIndices.length - 1) await this.seekToSay(this.pos + 1);
    else { this.toggleAuto(false); this.hint.textContent = '終'; }
  }

  async previous() {
    if (this.destroyed || !this.sayIndices.length) return;
    if (this.pos > 0) await this.seekToSay(this.pos - 1);
  }

  async restart() {
    if (this.destroyed) return;
    this.currentBgm = '';
    this.bgmAudio.pause();
    this.toggleBacklog(false);
    this.closeCutscene();
    this.hint.textContent = '▼';
    await this.seekToSay(0, true);
  }

  fail(error: Error) {
    const p = node('p', 'note', error.message);
    p.setAttribute('role', 'alert');
    this.stage.append(p);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.renderToken++;
    this.clearAutoTimer();
    this.events.abort();
    this.controls.destroy();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.cutsceneVideo.pause();
    for (const s of this.slots) s.video.pause();
    this.host.replaceChildren();
  }
}
