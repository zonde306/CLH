import { StoryControls } from '../../../app/viewer/story-controls.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag);
  item.className = className;
  if (text) item.textContent = text;
  return item;
};

const cleanText = (value: unknown) => String(value || '').replace(/<br\s*\/?>/gi, '\n').trim();

export class EdensgrenzeStoryPlayer {
  host: HTMLElement;
  options: any;
  onError: (error: Error) => void;
  events = new AbortController();
  stage: HTMLElement;
  scene: HTMLElement;
  backgroundImage: HTMLImageElement;
  backgroundLabel: HTMLElement;
  characters: HTMLElement;
  overlay: HTMLElement;
  effectBadge: HTMLElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  voice: HTMLButtonElement;
  audio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  bgmSrc = '';
  status: HTMLElement;
  toolbar: StoryControls;
  data: any = null;
  steps: any[] = [];
  position = 0;
  backgroundKey = '';
  stageKey = '';
  grayscale = false;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    this.onError = options.onError || (() => {});
    host.classList.add('eg-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'エデンズリッター グレンツェ 剧情，点击或按空格继续');

    this.scene = node('div', 'eg-scene');
    this.backgroundImage = node('img', 'eg-background');
    this.backgroundImage.alt = '';
    this.backgroundImage.hidden = true;
    this.backgroundLabel = node('span', 'eg-background-label', '背景未收录');
    this.effectBadge = node('span', 'eg-bgm-label');
    this.effectBadge.hidden = true;
    this.characters = node('div', 'eg-characters');
    this.overlay = node('div', 'eg-overlay');
    this.voice = node('button', 'eg-voice-label');
    this.voice.type = 'button';
    this.voice.hidden = true;
    this.voice.addEventListener('click', () => this.playVoice(true), { signal: this.events.signal });
    this.scene.append(this.backgroundImage, this.characters, this.backgroundLabel, this.effectBadge, this.voice);

    this.dialogue = node('div', 'eg-dialogue');
    this.speaker = node('strong', 'eg-speaker');
    this.text = node('p', 'eg-text');
    this.dialogue.append(this.speaker, this.text);
    this.stage = node('div', 'eg-stage');
    this.stage.append(this.scene, this.overlay, this.dialogue);

    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.4;

    this.status = node('span', 'eg-position', '正在读取剧情…');
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'eg-controls', position: this.status, onError: error => this.fail(error) });
    this.toolbar.previous.textContent = '上一句';
    this.toolbar.next.textContent = '下一句';
    this.toolbar.restart.textContent = '从头播放';
    for (const button of [this.toolbar.previous, this.toolbar.next, this.toolbar.restart]) {
      button.setAttribute('aria-label', button.textContent || '');
    }
    host.replaceChildren(this.stage, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest('button,input,select,textarea,a')) return;
      this.step(1);
    }, { signal: this.events.signal });
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.step(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1); }
    else if (event.key === 'Home') { event.preventDefault(); this.restart(); }
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.steps)) throw new Error('edensgrenzex 剧情文件无效。');
    this.data = data;
    this.steps = data.steps.filter((step: any) => step && typeof step.text === 'string' && step.text.trim());
    this.position = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.steps.length) {
        this.position = saved.line;
      }
    } catch { /* Ignore unavailable storage. */ }
    this.render();
    this.host.focus({ preventScroll: true });
  }

  save() {
    if (!this.data) return;
    try { localStorage.setItem(this.options.positionKey, JSON.stringify({ id: this.data.id, line: this.position })); }
    catch { /* Ignore unavailable storage. */ }
  }

  step(delta: number) {
    if (!this.steps.length) return;
    if (delta > 0) {
      if (this.position < this.steps.length - 1) {
        this.position += 1;
        this.render();
        this.save();
      }
    } else if (this.position > 0) {
      this.position -= 1;
      this.render();
      this.save();
    }
  }

  restart() {
    if (!this.steps.length) return;
    this.position = 0;
    this.render();
    this.save();
  }

  portraitFor(code: string, face: string) {
    const library = this.options.library || {};
    const pick = (portraits: any[]) => portraits.find(item => String(item.face) === String(face))
      || portraits.find(item => String(item.face) === '1')
      || portraits[0] || null;
    const stageList = (library.stagePortraits || []).filter((item: any) => String(item.code) === String(code));
    if (stageList.length) return pick(stageList);
    const character = (library.characters || []).find((item: any) => item.id === code);
    if (character?.portraits?.length) return pick(character.portraits);
    return null;
  }

  backgroundFor(name: string) {
    const lower = name.toLowerCase();
    return (this.options.library?.backgrounds || []).find((item: any) =>
      item.id === name || String(item.id).toLowerCase() === lower) || null;
  }

  renderBackground(step: any) {
    const name = String(step?.background || '');
    const entry = name ? this.backgroundFor(name) : null;
    const key = entry?.file || name || '';
    if (key !== this.backgroundKey) {
      this.backgroundKey = key;
      if (entry?.file) {
        this.backgroundImage.hidden = false;
        this.backgroundImage.onerror = () => { this.backgroundImage.hidden = true; };
        this.backgroundImage.src = this.options.asset(entry.file);
      } else {
        this.backgroundImage.hidden = true;
        this.backgroundImage.removeAttribute('src');
      }
    }
    if (entry?.file) {
      this.backgroundLabel.hidden = true;
    } else {
      this.backgroundLabel.textContent = name ? `背景：${name}（未下载）` : '';
      this.backgroundLabel.hidden = !name;
    }
  }

  renderStage(step: any) {
    const slots = Array.isArray(step?.stage) ? step.stage.slice(0, 4) : [];
    const portraitPaths = slots.map(slot => {
      const p = this.portraitFor(String(slot.code || ''), String(slot.face || '1'));
      return p?.file || '';
    });
    const key = JSON.stringify([slots, portraitPaths]);
    if (key === this.stageKey) return;
    this.stageKey = key;
    this.characters.replaceChildren();
    slots.forEach((slot: any, index: number) => {
      const file = portraitPaths[index];
      if (!file) return;
      const pos = Number(slot.pos) || 0;
      const samePosBefore = slots.slice(0, index).filter((s: any) => (Number(s.pos) || 0) === pos).length;
      const holder = node('div', 'eg-character');
      holder.dataset.code = String(slot.code || '');
      holder.dataset.face = String(slot.face || '');
      let left = 50;
      if (pos < 0) left = 27;
      else if (pos > 0) left = 73;
      holder.style.left = `${left + (samePosBefore ? samePosBefore * 9 : 0)}%`;
      holder.style.zIndex = String(index + 1);
      const image = node('img', 'eg-character-image');
      image.alt = '';
      image.src = this.options.asset(file);
      image.onerror = () => holder.remove();
      holder.append(image);
      this.characters.append(holder);
    });
  }

  renderEffect(step: any) {
    const effect = String(step?.effect || '');
    if (effect === 'グレースケールON' || effect === '12') this.grayscale = true;
    else if (effect === 'グレースケールOFF' || effect === '13') this.grayscale = false;
    this.scene.classList.toggle('grayscale', this.grayscale);

    if (!effect) return;
    const trigger = (cls: string, ms: number) => {
      this.overlay.classList.remove(cls);
      this.scene.classList.remove(cls);
      void this.overlay.offsetWidth;
      (cls === 'eg-shake' ? this.scene : this.overlay).classList.add(cls);
      setTimeout(() => {
        if (this.destroyed) return;
        this.overlay.classList.remove(cls);
        this.scene.classList.remove(cls);
      }, ms);
    };
    if (effect.includes('フラッシュ') || effect === '5' || effect === '6') trigger('eg-flash', 650);
    else if (effect.includes('シェイク') || effect.includes('揺れ') || effect === '7' || effect === '8') trigger('eg-shake', 500);
    else if (effect.includes('溶') || effect === '3' || effect === '4') trigger('eg-fade', 700);
  }

  renderBgm(step: any) {
    this.effectBadge.hidden = !step.bgm;
    if (step.bgm) this.effectBadge.textContent = `♫ BGM：${step.bgm}`;
    const target = step.bgmFile ? this.options.asset(step.bgmFile) : '';
    if (target) {
      if (this.bgmSrc !== target) {
        this.bgmAudio.pause();
        this.bgmSrc = target;
        this.bgmAudio.src = target;
      }
      this.bgmAudio.play().catch(() => { /* Autoplay can wait for next user click. */ });
    } else if (this.bgmSrc) {
      this.bgmAudio.pause();
    }
  }

  playVoice(manual = false) {
    const step = this.steps[this.position];
    if (!step?.voiceFile) return;
    if (!manual && this.audio.dataset.src === step.voiceFile && !this.audio.paused) return;
    this.audio.dataset.src = step.voiceFile;
    this.audio.src = this.options.asset(step.voiceFile);
    this.audio.play().catch(() => { /* Autoplay may require another click. */ });
  }

  render() {
    if (!this.steps.length) {
      this.speaker.hidden = true;
      this.text.textContent = '剧情中没有可播放的文本。';
      this.characters.replaceChildren();
      this.voice.hidden = true;
      this.status.textContent = '暂无可读文本';
      this.toolbar.previous.disabled = true;
      this.toolbar.next.disabled = true;
      this.toolbar.restart.disabled = true;
      this.audio.pause();
      this.bgmAudio.pause();
      return;
    }
    const step = this.steps[this.position];
    this.toolbar.restart.disabled = false;
    const speaker = step.speaker ? cleanText(step.speaker) : '';
    this.renderBackground(step);
    this.renderStage(step);
    this.renderEffect(step);
    this.renderBgm(step);
    this.speaker.textContent = speaker;
    this.speaker.hidden = !speaker;
    this.dialogue.classList.toggle('narration', !speaker);
    this.text.textContent = cleanText(step.text);

    if (step.voiceFile) {
      this.voice.hidden = false;
      this.voice.disabled = false;
      this.voice.textContent = '♪ 重播语音';
      this.playVoice();
    } else {
      this.audio.pause();
      this.voice.hidden = !step.voice;
      this.voice.disabled = true;
      this.voice.textContent = step.voice ? '语音未下载（使用「获取资源」下载）' : '';
    }
    this.status.textContent = `第 ${this.position + 1} / ${this.steps.length} 句`;
    this.toolbar.previous.disabled = this.position <= 0;
    this.toolbar.next.disabled = this.position >= this.steps.length - 1;
  }

  fail(error: any) {
    const message = error?.message || String(error);
    this.destroy();
    const note = node('p', 'eg-error', message);
    note.setAttribute('role', 'alert');
    this.host.replaceChildren(note);
    this.onError(error instanceof Error ? error : new Error(message));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.audio.pause();
    this.bgmAudio.pause();
    this.bgmAudio.removeAttribute('src');
    this.toolbar.destroy();
    this.host.classList.remove('eg-reader');
    this.host.removeAttribute('aria-label');
    this.host.replaceChildren();
  }
}
