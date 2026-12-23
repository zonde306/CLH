import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Player } from './spine-player.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag);
  item.className = className;
  if (text) item.textContent = text;
  return item;
};


export class RlyehStoryPlayer {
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
  seAudio: HTMLAudioElement;
  data: any = null;
  steps: any[] = [];
  position = 0;
  stageKey = '';
  stagePlayers = new Map<string, Player>();
  currentBgm: string | null = null;
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    host.classList.add('rlyeh-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '邪神戦記ルルイエ少女隊 X 剧情，点击或按空格继续');
    this.scene = node('div', 'rlyeh-scene');
    this.backgroundImage = node('img', 'rlyeh-background');
    this.backgroundImage.alt = '';
    this.backgroundImage.hidden = true;
    this.cgImage = node('img', 'rlyeh-cg');
    this.cgImage.alt = '';
    this.cgImage.hidden = true;
    this.characters = node('div', 'rlyeh-characters');
    this.scene.append(this.backgroundImage, this.cgImage, this.characters);
    this.dialogue = node('div', 'rlyeh-dialogue');
    this.speaker = node('strong', 'rlyeh-speaker');
    this.text = node('p', 'rlyeh-text');
    this.dialogue.append(this.speaker, this.text);
    this.status = node('span', 'rlyeh-position', '正在读取剧情…');
    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;
    this.seAudio = new Audio();
    this.seAudio.preload = 'auto';
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'rlyeh-controls', position: this.status, onError: error => this.fail(error) });
    host.replaceChildren(this.scene, this.dialogue, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.scene.addEventListener('click', event => {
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

  fail(error: Error) {
    this.status.textContent = error.message || '播放失败。';
    this.options.onError?.(error);
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.steps)) throw new Error('rlyeh 剧情文件无效。');
    this.data = data;
    this.steps = data.steps.filter((step: any) => step && typeof step.text === 'string' && step.text.trim());
    this.position = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.steps.length) this.position = saved.line;
    } catch { /* ignore unavailable storage */ }
    this.render();
    this.host.focus({ preventScroll: true });
  }

  save() {
    if (!this.data) return;
    try { localStorage.setItem(this.options.positionKey, JSON.stringify({ id: this.data.id, line: this.position })); }
    catch { /* ignore */ }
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

  backgroundFor(label: string | null) {
    if (!label) return null;
    const library = this.options.library || {};
    return (library.backgrounds || []).find((item: any) => item.label === label) || null;
  }

  cgFor(label: string | null) {
    if (!label) return null;
    const library = this.options.library || {};
    return (library.cgs || []).find((item: any) => item.label === label || item.id === label) || null;
  }

  audioFor(label: string | null, group?: string) {
    if (!label) return null;
    const library = this.options.library || {};
    return (library.audio || []).find((item: any) => (item.label === label || item.title === label) && (!group || item.group === group)) || null;
  }

  skeletonFor(id: string | null) {
    if (!id) return null;
    const library = this.options.library || {};
    return (library.skeletons || []).find((item: any) => item.id === id) || null;
  }

  updateStage(stage: any[]) {
    const items = (stage || []).filter((item: any) => item?.name || item?.speakerId).map((item: any) => ({
      ...item,
      model: item.model || (item.speakerId ? `talk_${item.speakerId}_0` : null)
    }));
    const key = JSON.stringify(items.map((item: any) => [item.speakerId, item.name, item.slot, item.expression, item.model]));
    if (key === this.stageKey) {
      for (const item of items) {
        const player = this.stagePlayers.get(item.slot || item.name);
        if (player && item.expression) player.setAnimation(item.expression, true);
      }
      return;
    }
    this.stageKey = key;
    for (const player of this.stagePlayers.values()) player.destroy();
    this.stagePlayers.clear();
    this.characters.replaceChildren();
    for (const item of items) {
      const slotName = String(item.slot || '');
      let side = 'center';
      if (slotName.includes('左')) side = 'left';
      else if (slotName.includes('右')) side = 'right';
      const fullScene = slotName.includes('R18') || String(item.model || '').startsWith('r18_');
      const holder = node('div', `rlyeh-character ${side}${fullScene ? ' r18' : ''}`);
      const model = item.model ? this.skeletonFor(item.model) : null;
      if (model) {
        const player = new Player(holder);
        this.stagePlayers.set(item.slot || item.name, player);
        player.load(model, { assetRoot: this.options.assetRoot, animation: item.expression || '' }).catch(() => {
          holder.replaceChildren(node('div', 'rlyeh-character-fallback', item.name || ''));
        });
      } else {
        holder.append(node('div', 'rlyeh-character-fallback', item.name || ''));
      }
      this.characters.append(holder);
    }
  }

  render() {
    const step = this.steps[this.position];
    if (!step) return;
    const library = this.options.library || {};
    const background = this.backgroundFor(step.background);
    if (background && this.options.asset) {
      this.backgroundImage.src = this.options.asset(background.file);
      this.backgroundImage.hidden = false;
    } else {
      this.backgroundImage.removeAttribute('src');
      this.backgroundImage.hidden = true;
    }
    const cg = this.cgFor(step.cg);
    if (cg && this.options.asset) {
      this.cgImage.src = this.options.asset(cg.file);
      this.cgImage.hidden = false;
    } else {
      this.cgImage.removeAttribute('src');
      this.cgImage.hidden = true;
    }
    this.updateStage(step.stage || []);
    const speakerId = step.speakerId;
    const character = speakerId ? (library.characters || []).find((item: any) => item.id === speakerId) : null;
    this.speaker.textContent = step.speaker || character?.name || '';
    this.speaker.hidden = !this.speaker.textContent;
    this.text.textContent = step.text || '';
    this.status.textContent = `${this.position + 1} / ${this.steps.length}`;
    this.toolbar.previous.disabled = this.position <= 0;
    this.toolbar.next.disabled = this.position >= this.steps.length - 1;
    this.toolbar.restart.disabled = !this.steps.length;

    if (step.voiceFile && this.options.asset) {
      this.voiceAudio.pause();
      this.voiceAudio.src = this.options.asset(step.voiceFile);
      this.voiceAudio.play().catch(() => {});
    } else {
      this.voiceAudio.pause();
      this.voiceAudio.removeAttribute('src');
    }
    if (step.bgm !== this.currentBgm) {
      this.currentBgm = step.bgm || null;
      const bgm = this.audioFor(this.currentBgm, 'BGM');
      if (bgm && this.options.asset) {
        this.bgmAudio.src = this.options.asset(bgm.file);
        this.bgmAudio.play().catch(() => {});
      } else {
        this.bgmAudio.pause();
        this.bgmAudio.removeAttribute('src');
      }
    }
    if (step.se) {
      const se = this.audioFor(step.se, 'SE');
      if (se && this.options.asset) {
        this.seAudio.src = this.options.asset(se.file);
        this.seAudio.currentTime = 0;
        this.seAudio.play().catch(() => {});
      }
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.abort();
    this.toolbar.destroy();
    for (const player of this.stagePlayers.values()) player.destroy();
    this.stagePlayers.clear();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.seAudio.pause();
    this.host.replaceChildren();
  }
}
