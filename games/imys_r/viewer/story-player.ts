import { StoryControls } from '../../../app/viewer/story-controls.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag);
  item.className = className;
  if (text) item.textContent = text;
  return item;
};

const cleanText = (value: unknown) => String(value || '').replace(/<br\s*\/?>/gi, '\n').trim();

export class ImysStoryPlayer {
  host: HTMLElement;
  options: any;
  onError: (error: Error) => void;
  events = new AbortController();
  stage: HTMLElement;
  scene: HTMLElement;
  backgroundImage: HTMLImageElement;
  backgroundLabel: HTMLElement;
  characters: HTMLElement;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  choices: HTMLElement;
  voice: HTMLButtonElement;
  audio: HTMLAudioElement;
  status: HTMLElement;
  toolbar: StoryControls;
  data: any = null;
  steps: any[] = [];
  position = 0;
  branch: any[] = [];
  branchIndex = -1;
  stageKey = '';
  backgroundKey = '';
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    this.onError = options.onError || (() => {});
    host.classList.add('imys-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', 'あいりすミスティリア！R 剧情，点击或按空格继续');
    this.scene = node('div', 'imys-scene');
    this.backgroundImage = node('img', 'imys-background');
    this.backgroundImage.alt = '';
    this.backgroundImage.hidden = true;
    this.backgroundLabel = node('span', 'imys-background-label', '背景未收录');
    this.characters = node('div', 'imys-characters');
    this.voice = node('button', 'imys-voice-label');
    this.voice.type = 'button';
    this.voice.hidden = true;
    this.voice.addEventListener('click', () => this.playVoice(true), { signal: this.events.signal });
    this.scene.append(this.backgroundImage, this.backgroundLabel, this.characters, this.voice);
    this.dialogue = node('div', 'imys-dialogue');
    this.speaker = node('strong', 'imys-speaker');
    this.text = node('p', 'imys-text');
    this.choices = node('div', 'imys-choices');
    this.choices.hidden = true;
    this.dialogue.append(this.speaker, this.text, this.choices);
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.stage = node('div', 'imys-stage');
    this.stage.append(this.scene, this.dialogue);
    this.status = node('span', 'imys-position', '正在读取剧情…');
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'imys-controls', position: this.status, onError: error => this.fail(error) });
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
    if (!data || !Array.isArray(data.steps)) throw new Error('imys_r 剧情文件无效。');
    this.data = data;
    this.steps = data.steps.filter((step: any) => step && (step.kind === 'choice' || (typeof step.text === 'string' && step.text.trim())));
    this.position = 0;
    this.branch = [];
    this.branchIndex = -1;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.steps.length) {
        this.position = saved.line;
        if (this.steps[this.position]?.kind === 'choice') this.position = Math.max(0, this.position - 1);
      }
    } catch { /* Ignore unavailable or malformed local storage. */ }
    this.render();
    this.host.focus({ preventScroll: true });
  }

  save() {
    if (!this.data) return;
    try { localStorage.setItem(this.options.positionKey, JSON.stringify({ id: this.data.id, line: this.position })); }
    catch { /* Ignore unavailable storage. */ }
  }

  currentStep() {
    if (this.branchIndex >= 0 && this.branchIndex < this.branch.length) return this.branch[this.branchIndex];
    return this.steps[this.position] || null;
  }

  step(delta: number) {
    if (!this.steps.length) return;
    if (delta > 0) {
      if (this.branchIndex >= 0) {
        if (this.branchIndex + 1 < this.branch.length) {
          this.branchIndex += 1;
          this.render();
          return;
        }
        this.branch = [];
        this.branchIndex = -1;
        if (this.position < this.steps.length - 1) {
          this.position += 1;
          this.render();
          this.save();
        } else {
          this.render();
        }
        return;
      }
      if (this.steps[this.position]?.kind === 'choice') return;
      if (this.position < this.steps.length - 1) {
        this.position += 1;
        this.render();
        this.save();
      }
      return;
    }
    if (delta < 0) {
      if (this.branchIndex > 0) {
        this.branchIndex -= 1;
        this.render();
        return;
      }
      if (this.branchIndex === 0) {
        this.branch = [];
        this.branchIndex = -1;
        this.render();
        return;
      }
      if (this.position > 0) {
        this.position -= 1;
        if (this.steps[this.position]?.kind === 'choice') this.position = Math.max(0, this.position - 1);
        this.render();
        this.save();
      }
    }
  }

  choose(choice: any) {
    this.audio.pause();
    const steps = Array.isArray(choice?.steps) ? choice.steps : [];
    if (steps.length) {
      this.branch = steps;
      this.branchIndex = 0;
    } else {
      this.branch = [];
      this.branchIndex = -1;
      if (this.position < this.steps.length - 1) {
        this.position += 1;
        this.save();
      }
    }
    this.render();
  }

  restart() {
    if (!this.steps.length) return;
    this.branch = [];
    this.branchIndex = -1;
    this.position = 0;
    this.render();
    this.save();
  }

  portraitFor(code: string, face: string) {
    const characters = this.options.library?.characters || [];
    const pick = (character: any) => {
      const portraits = character?.portraits || [];
      return portraits.find((item: any) => face && item.face === face)
        || portraits.find((item: any) => item.face === 'default')
        || portraits.find((item: any) => item.phase === 'sprite-stand')
        || portraits[0] || null;
    };
    const exact = pick(characters.find((item: any) => item.id === code));
    if (exact) return exact;
    if (!/^[0-9]{3}/.test(code)) return null;
    const base = code.slice(0, 3);
    return characters
      .filter((item: any) => item.id !== code && String(item.id).startsWith(base) && (item.portraits || []).length)
      .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)))
      .map(pick)
      .find(Boolean) || null;
  }

  backgroundFor(name: string) {
    return (this.options.library?.backgrounds || []).find((item: any) => item.id === name || String(item.id).toLowerCase() === name.toLowerCase()) || null;
  }

  renderBackground(step: any) {
    const name = String(step?.background || '');
    const entry = name ? this.backgroundFor(name) : null;
    const key = entry?.file || name || '';
    if (key !== this.backgroundKey) {
      this.backgroundKey = key;
      if (entry?.file) {
        this.backgroundImage.hidden = false;
        this.backgroundImage.onerror = () => { this.backgroundImage.hidden = true; this.backgroundLabel.hidden = false; };
        this.backgroundImage.src = this.options.asset(entry.file);
        this.backgroundLabel.hidden = true;
      } else {
        this.backgroundImage.hidden = true;
        this.backgroundImage.removeAttribute('src');
        this.backgroundLabel.hidden = false;
      }
    }
    if (!entry?.file) {
      this.backgroundLabel.textContent = name ? `背景：${name}（未下载）` : '背景未收录';
    }
  }

  renderStage(step: any) {
    const slots = Array.isArray(step?.stage) ? step.stage : [];
    const key = JSON.stringify(slots);
    if (key === this.stageKey) return;
    this.stageKey = key;
    this.characters.replaceChildren();
    for (const slot of slots) {
      const portrait = this.portraitFor(String(slot.code || ''), String(slot.face || 'default'));
      if (!portrait?.file) continue;
      const holder = node('div', 'imys-character');
      holder.dataset.slot = String(slot.slot || '');
      holder.dataset.code = String(slot.code || '');
      holder.dataset.face = String(slot.face || '');
      const left = 50 + (Number(slot.position) || 0) * 13;
      holder.style.left = `${left}%`;
      holder.style.zIndex = String(Number(slot.slot) || 1);
      const image = node('img', 'imys-character-image');
      image.alt = '';
      image.src = this.options.asset(portrait.file);
      image.onerror = () => holder.remove();
      holder.append(image);
      this.characters.append(holder);
    }
  }

  playVoice(manual = false) {
    const step = this.currentStep();
    if (!step?.voiceFile) return;
    if (!manual && this.audio.dataset.src === step.voiceFile && !this.audio.paused) return;
    this.audio.dataset.src = step.voiceFile;
    this.audio.src = this.options.asset(step.voiceFile);
    this.audio.play().catch(() => { /* Autoplay may require another click. */ });
  }

  render() {
    this.choices.replaceChildren();
    if (!this.steps.length) {
      this.speaker.hidden = true;
      this.text.textContent = '剧情中没有可播放的文本。';
      this.backgroundLabel.textContent = '背景未收录';
      this.backgroundLabel.hidden = false;
      this.backgroundImage.hidden = true;
      this.characters.replaceChildren();
      this.voice.hidden = true;
      this.choices.hidden = true;
      this.status.textContent = '暂无可读文本';
      this.toolbar.previous.disabled = true;
      this.toolbar.next.disabled = true;
      this.toolbar.restart.disabled = true;
      this.audio.pause();
      return;
    }
    const step = this.currentStep();
    if (!step) return;
    this.toolbar.restart.disabled = false;
    if (step.kind === 'choice') {
      this.renderBackground(step);
      this.renderStage(step);
      this.speaker.hidden = true;
      this.text.textContent = '请选择：';
      this.dialogue.classList.add('narration');
      this.voice.hidden = true;
      this.audio.pause();
      this.choices.hidden = false;
      for (const [index, choice] of (step.choices || []).entries()) {
        const button = node('button', 'imys-choice', cleanText(choice?.text) || `选项 ${index + 1}`);
        button.type = 'button';
        button.addEventListener('click', () => this.choose(choice), { signal: this.events.signal });
        this.choices.append(button);
      }
      this.status.textContent = `第 ${this.position + 1} / ${this.steps.length} 句 · 请选择`;
      this.toolbar.previous.disabled = this.position <= 0;
      this.toolbar.next.disabled = true;
      return;
    }
    const speaker = step.speaker ? cleanText(step.speaker) : '';
    this.renderBackground(step);
    this.renderStage(step);
    this.choices.hidden = true;
    this.speaker.textContent = speaker;
    this.speaker.hidden = !speaker;
    this.dialogue.classList.toggle('narration', !speaker);
    this.text.textContent = cleanText(step.text);
    const hasVoice = Boolean(step.voiceFile);
    this.voice.hidden = !hasVoice;
    this.voice.textContent = hasVoice ? '♪ 重播语音' : '';
    if (hasVoice) this.playVoice();
    else this.audio.pause();
    const inBranch = this.branchIndex >= 0;
    const atEnd = inBranch ? this.branchIndex >= this.branch.length : this.position >= this.steps.length - 1;
    this.status.textContent = inBranch
      ? `第 ${this.position + 1} / ${this.steps.length} 句 · 分支 ${this.branchIndex + 1}/${this.branch.length}`
      : `第 ${this.position + 1} / ${this.steps.length} 句`;
    this.toolbar.previous.disabled = this.position <= 0 && this.branchIndex <= 0;
    this.toolbar.next.disabled = atEnd;
  }

  fail(error: any) {
    const message = error?.message || String(error);
    this.destroy();
    const note = node('p', 'imys-error', message);
    note.setAttribute('role', 'alert');
    this.host.replaceChildren(note);
    this.onError(error instanceof Error ? error : new Error(message));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.audio.pause();
    this.toolbar.destroy();
    this.host.classList.remove('imys-reader');
    this.host.removeAttribute('aria-label');
    this.host.replaceChildren();
  }
}
