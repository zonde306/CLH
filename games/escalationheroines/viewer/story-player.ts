import { StoryControls } from '../../../app/viewer/story-controls.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

export class EscalationHeroinesStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  scene: HTMLElement;
  backgroundImage: HTMLImageElement;
  cgImage: HTMLImageElement;
  characters: HTMLElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  status: HTMLElement;
  toolbar: StoryControls;
  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  data: any = null;
  lines: any[] = [];
  position = 0;
  currentBgm = '';
  currentVoice = '';
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    host.classList.add('eh-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'Escalation Heroines 剧情，点击或按空格继续');
    this.scene = el('div', 'eh-scene');
    this.backgroundImage = el('img', 'eh-background');
    this.backgroundImage.alt = '';
    this.backgroundImage.hidden = true;
    this.cgImage = el('img', 'eh-cg');
    this.cgImage.alt = '';
    this.cgImage.hidden = true;
    this.characters = el('div', 'eh-characters');
    this.scene.append(this.backgroundImage, this.characters, this.cgImage);
    this.dialogue = el('div', 'eh-dialogue');
    this.speaker = el('strong', 'eh-speaker');
    this.speaker.hidden = true;
    this.text = el('p', 'eh-text');
    this.dialogue.append(this.speaker, this.text);
    this.status = el('span', 'eh-position', '正在读取剧情…');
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
    }, { className: 'eh-controls', position: this.status, onError: error => this.fail(error) });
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
    if (!data || !Array.isArray(data.lines)) throw new Error('escalationheroines 剧情文件无效。');
    this.data = data;
    this.lines = data.lines.filter((line: any) => line && typeof line.text === 'string');
    this.position = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.lines.length) {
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
    if (!this.lines.length) return;
    const next = Math.max(0, Math.min(this.lines.length - 1, this.position + delta));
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
      const src = this.options.asset(file);
      if (node.getAttribute('src') !== src) node.src = src;
      node.hidden = false;
    } else {
      node.hidden = true;
      node.removeAttribute('src');
    }
  }

  renderStands(stands: any[] | undefined, cgActive: boolean) {
    this.characters.replaceChildren();
    if (cgActive) { this.characters.hidden = true; return; }
    this.characters.hidden = false;
    const ns = 'http://www.w3.org/2000/svg';
    for (const stand of Array.isArray(stands) ? stands : []) {
      if (!stand?.baseFile || !this.options.asset) continue;
      const wrap = el('div', 'eh-character');
      const position = String(stand.position || 'center');
      wrap.classList.add(`is-${position === 'left' || position === 'right' ? position : 'center'}`);
      wrap.style.zIndex = String((stand.z === 'front' && 3) || (stand.z === 'back' && 1) || 2);
      const width = Number(stand.baseWidth) || 460;
      const height = Number(stand.baseHeight) || 665;
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'eh-character-art');
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.setAttribute('preserveAspectRatio', 'xMidYMax meet');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', stand.name || '');
      const base = document.createElementNS(ns, 'image');
      base.setAttribute('href', this.options.asset(stand.baseFile));
      base.setAttribute('width', String(width));
      base.setAttribute('height', String(height));
      svg.append(base);
      if (stand.faceFile && stand.layout) {
        const face = document.createElementNS(ns, 'image');
        face.setAttribute('href', this.options.asset(stand.faceFile));
        face.setAttribute('x', String(stand.layout.x));
        face.setAttribute('y', String(stand.layout.y));
        face.setAttribute('width', String(stand.layout.w));
        face.setAttribute('height', String(stand.layout.h));
        face.setAttribute('preserveAspectRatio', 'none');
        svg.append(face);
      }
      wrap.append(svg);
      this.characters.append(wrap);
    }
  }

  render() {
    const line = this.lines[this.position] || {};
    this.setImage(this.backgroundImage, line.bgFile);
    this.setImage(this.cgImage, line.cgFile);
    this.renderStands(line.stands, !!line.cgFile);
    this.speaker.textContent = line.name || '';
    this.speaker.hidden = !line.name;
    this.text.textContent = String(line.text || '');
    if ((line.bgmFile || '') !== this.currentBgm) {
      this.currentBgm = line.bgmFile || '';
      this.bgmAudio.pause();
      if (this.currentBgm && this.options.asset) {
        this.bgmAudio.src = this.options.asset(this.currentBgm);
        this.bgmAudio.play().catch(() => { /* autoplay may require a user gesture */ });
      } else {
        this.bgmAudio.removeAttribute('src');
      }
    }
    if ((line.voiceFile || '') !== this.currentVoice) {
      this.currentVoice = line.voiceFile || '';
      this.voiceAudio.pause();
      if (this.currentVoice && this.options.asset) {
        this.voiceAudio.src = this.options.asset(this.currentVoice);
        this.voiceAudio.play().catch(() => { /* ignore autoplay rejection */ });
      } else {
        this.voiceAudio.removeAttribute('src');
      }
    }
    for (const file of Array.isArray(line.sounds) ? line.sounds : []) {
      if (!file || !this.options.asset) continue;
      const sound = new Audio(this.options.asset(file));
      sound.play().catch(() => { /* ignore autoplay rejection */ });
    }
    const total = this.lines.length;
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
