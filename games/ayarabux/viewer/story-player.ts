import { StoryControls } from '../../../app/viewer/story-controls.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

export class AyarabuxStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  scene: HTMLElement;
  backgroundImage: HTMLImageElement;
  cgImage: HTMLImageElement;
  movie: HTMLVideoElement;
  characters: HTMLElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  status: HTMLElement;
  toolbar: StoryControls;
  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  data: any = null;
  steps: any[] = [];
  position = 0;
  currentBgm = '';
  currentVoice = '';
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    host.classList.add('ayarabux-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'あやかしランブル！X指定 剧情，点击或按空格继续');
    this.scene = el('div', 'ab-scene');
    this.backgroundImage = el('img', 'ab-background');
    this.backgroundImage.alt = '';
    this.backgroundImage.hidden = true;
    this.cgImage = el('img', 'ab-cg');
    this.cgImage.alt = '';
    this.cgImage.hidden = true;
    this.characters = el('div', 'ab-characters');
    this.movie = document.createElement('video');
    this.movie.className = 'ab-movie';
    this.movie.playsInline = true;
    this.movie.loop = true;
    this.movie.preload = 'auto';
    this.movie.hidden = true;
    this.scene.append(this.backgroundImage, this.characters, this.cgImage, this.movie);
    this.dialogue = el('div', 'ab-dialogue');
    this.speaker = el('strong', 'ab-speaker');
    this.speaker.hidden = true;
    this.text = el('p', 'ab-text');
    this.dialogue.append(this.speaker, this.text);
    this.status = el('span', 'ab-position', '正在读取剧情…');
    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.35;
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'ab-controls', position: this.status, onError: error => this.fail(error) });
    host.replaceChildren(this.scene, this.dialogue, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.scene.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest('button,input,select,textarea,a')) return;
      this.step(1);
    }, { signal: this.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.voiceAudio.pause();
        this.bgmAudio.pause();
      }
    }, { signal: this.events.signal });
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.step(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1); }
    else if (event.key === 'Home') { event.preventDefault(); this.restart(); }
  }

  fail(error: Error) {
    this.status.textContent = error.message || '播放失败。';
    this.options.onError?.(error);
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.steps)) throw new Error('ayarabux 剧情文件无效。');
    this.data = data;
    this.steps = data.steps.filter((step: any) => step && typeof step.text === 'string' && step.text.trim());
    this.position = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.steps.length) {
        this.position = saved.line;
      }
    } catch { /* ignore unavailable storage */ }
    this.render();
    this.host.focus({ preventScroll: true });
  }

  save() {
    if (!this.data) return;
    try {
      localStorage.setItem(this.options.positionKey, JSON.stringify({ id: this.data.id, line: this.position }));
    } catch { /* ignore */ }
  }

  step(delta: number) {
    if (!this.steps.length) return;
    const next = Math.max(0, Math.min(this.steps.length - 1, this.position + delta));
    if (next === this.position) return;
    this.position = next;
    this.render();
    this.save();
  }

  restart() {
    this.position = 0;
    this.render();
    this.save();
  }

  setImage(node: HTMLImageElement, file?: string) {
    if (file && this.options.asset) {
      node.src = this.options.asset(file);
      node.hidden = false;
    } else {
      node.hidden = true;
      node.removeAttribute('src');
    }
  }

  characterFor(slot: any, speaker?: string) {
    const characters = this.options.library?.characters || [];
    const direct = characters.find((character: any) => character.resourceId && character.resourceId === slot.resourceId);
    if (direct) return direct;
    return speaker ? characters.find((character: any) => character.name === speaker) || null : null;
  }

  renderStage(stage: any[] | undefined, speaker: string | undefined, cgActive: boolean) {
    this.characters.replaceChildren();
    if (cgActive) { this.characters.hidden = true; return; }
    this.characters.hidden = false;
    for (const slot of Array.isArray(stage) ? stage : []) {
      if (!slot) continue;
      const character = this.characterFor(slot, speaker);
      const portraits = character?.portraits || [];
      const base = portraits.find((item: any) => item.phase === 'base') || portraits[0];
      const baseFile = base?.file || character?.icon || '';
      if (!baseFile || !this.options.asset) continue;
      const wrap = el('div', 'ab-character');
      const position = Number(slot.position);
      wrap.classList.add(position === 0 ? 'is-left' : position === 2 ? 'is-right' : 'is-center');
      wrap.style.zIndex = String(Number(slot.layer) || 1);
      if (speaker && character?.name === speaker) wrap.classList.add('is-speaking');
      const art = el('div', 'ab-character-art');
      const img = el('img', 'ab-character-base');
      img.src = this.options.asset(baseFile);
      img.alt = character?.name || '';
      img.loading = 'lazy';
      art.append(img);
      const face = (character?.faces || []).find((item: any) => Number(item.id) === Number(slot.face));
      const layout = character?.faceLayout;
      if (face && layout) {
        const overlay = el('img', 'ab-character-face');
        overlay.src = this.options.asset(face.file);
        overlay.alt = '';
        overlay.style.left = `${(layout.x / layout.width) * 100}%`;
        overlay.style.top = `${(layout.y / layout.height) * 100}%`;
        overlay.style.width = `${(layout.w / layout.width) * 100}%`;
        overlay.style.height = `${(layout.h / layout.height) * 100}%`;
        art.append(overlay);
      }
      wrap.append(art);
      this.characters.append(wrap);
    }
  }

  renderMovie(file: string | undefined) {
    const asset = this.options.asset;
    if (!file || !asset) {
      this.movie.hidden = true;
      this.movie.pause();
      this.movie.removeAttribute('src');
      delete this.movie.dataset.file;
      return;
    }
    if (this.movie.dataset.file !== file) {
      this.movie.src = asset(file);
      this.movie.dataset.file = file;
      this.movie.currentTime = 0;
    }
    this.movie.hidden = false;
    this.movie.play().catch(() => {
      this.movie.muted = true;
      this.movie.play().catch(() => {});
    });
  }

  render() {
    const step = this.steps[this.position] || {};
    this.setImage(this.backgroundImage, step.backgroundFile);
    this.setImage(this.cgImage, step.cgFile);
    const movieActive = !!step.movieFile;
    this.renderMovie(step.movieFile);
    this.renderStage(step.stage, step.speaker, !!step.cgFile || movieActive);
    this.speaker.textContent = step.speaker || '';
    this.speaker.hidden = !step.speaker;
    this.text.textContent = String(step.text || '');
    if ((step.bgmFile || '') !== this.currentBgm) {
      this.currentBgm = step.bgmFile || '';
      this.bgmAudio.pause();
      if (this.currentBgm && this.options.asset) {
        this.bgmAudio.src = this.options.asset(this.currentBgm);
        this.bgmAudio.play().catch(() => { /* autoplay may require a user gesture */ });
      } else {
        this.bgmAudio.removeAttribute('src');
      }
    }
    if ((step.voiceFile || '') !== this.currentVoice) {
      this.currentVoice = step.voiceFile || '';
      this.voiceAudio.pause();
      if (this.currentVoice && this.options.asset) {
        this.voiceAudio.src = this.options.asset(this.currentVoice);
        this.voiceAudio.play().catch(() => { /* ignore autoplay rejection */ });
      } else {
        this.voiceAudio.removeAttribute('src');
      }
    }
    const total = this.steps.length;
    this.status.textContent = total ? `第 ${this.position + 1} / ${total} 句` : '本章结束';
    this.toolbar.previous.disabled = this.position <= 0;
    this.toolbar.next.disabled = this.position >= total - 1;
    this.toolbar.restart.disabled = this.position === 0;
  }

  destroy() {
    this.destroyed = true;
    this.events.abort();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.bgmAudio.removeAttribute('src');
    this.toolbar.destroy();
  }
}
