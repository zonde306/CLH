import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Player } from './spine-player.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

export class MaokarinxStoryPlayer {
  host: HTMLElement;
  options: any;
  events = new AbortController();
  scene: HTMLElement;
  backgroundImage: HTMLImageElement;
  cgImage: HTMLImageElement;
  animeContainer: HTMLElement;
  animePlayer: Player | null = null;
  animeKey = '';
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
  currentBgm: string | null = null;
  currentVoice = '';
  destroyed = false;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    host.classList.add('maokarinx-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '魔王カリンちゃんＲＰＧ 剧情，点击或按空格继续');
    this.scene = el('div', 'mk-scene');
    this.backgroundImage = el('img', 'mk-background');
    this.backgroundImage.alt = '';
    this.backgroundImage.hidden = true;
    this.cgImage = el('img', 'mk-cg');
    this.cgImage.alt = '';
    this.cgImage.hidden = true;
    this.characters = el('div', 'mk-characters');
    this.animeContainer = el('div', 'mk-anime');
    this.animeContainer.hidden = true;
    this.scene.append(this.backgroundImage, this.characters, this.cgImage, this.animeContainer);
    this.dialogue = el('div', 'mk-dialogue');
    this.speaker = el('strong', 'mk-speaker');
    this.speaker.hidden = true;
    this.text = el('p', 'mk-text');
    this.dialogue.append(this.speaker, this.text);
    this.status = el('span', 'mk-position', '正在读取剧情…');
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
    }, { className: 'mk-controls', position: this.status, onError: error => this.fail(error) });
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
    if (!data || !Array.isArray(data.steps)) throw new Error('maokarinx 剧情文件无效。');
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

  backgroundFor(id: string | null) {
    if (!id) return null;
    const library = this.options.library || {};
    return (library.backgrounds || []).find((item: any) => item.id === id || item.label === id) || null;
  }

  animeFor(address: string | null) {
    if (!address) return null;
    const library = this.options.library || {};
    const name = String(address).split('/').pop();
    const models = (library.skeletons || []).filter((item: any) => item && item.kind === 'cg');
    return models.find((item: any) => item.name === name || String(item.file || '').includes(`/${name}/`)) || null;
  }

  updateAnime(step: any, model: any) {
    const anime = step.anime || {};
    const animation = `animation${String(anime.anim || 1).padStart(2, '0')}`;
    const loop = Boolean(anime.loop);
    const key = `${model.file}:${animation}:${loop ? 1 : 0}`;
    this.animeContainer.style.transform = anime.scale && Number(anime.scale) !== 100 ? `scale(${Number(anime.scale) / 100})` : '';
    if (key === this.animeKey && this.animePlayer) return;
    this.animeKey = key;
    this.animeContainer.hidden = false;
    if (!this.animePlayer) this.animePlayer = new Player(this.animeContainer);
    this.animePlayer.load(model, { animation, loop, assetRoot: this.options.assetRoot }).catch(() => {
      if (this.animeKey === key) this.animeContainer.hidden = true;
    });
  }

  stopAnime() {
    this.animeContainer.hidden = true;
    this.animePlayer?.destroy();
    this.animePlayer = null;
    this.animeKey = '';
    this.animeContainer.style.transform = '';
  }

  cgFor(id: string | null) {
    if (!id) return null;
    const library = this.options.library || {};
    return (library.cgs || []).find((item: any) => item.id === id || item.label === id) || null;
  }

  audioFor(label: string | null, group: string) {
    if (!label) return null;
    const library = this.options.library || {};
    return (library.audio || []).find((item: any) => item.group === group && (item.label === label || item.title === label)) || null;
  }

  characterFor(stage: any) {
    const library = this.options.library || {};
    const names = [stage?.chara, stage?.name].filter(Boolean).map(String);
    const normalized = (value: string) => value
      .replace(/[【\[（(][^】\]）)]*[】\]）)]/g, '')
      .replace(/[\s　]+/g, '')
      .toLowerCase();
    for (const name of names) {
      const direct = (library.characters || []).find((character: any) =>
        character.id === name || character.name === name || (character.nameAliases || []).includes(name));
      if (direct) return direct;
    }
    for (const name of names) {
      const target = normalized(name);
      if (!target) continue;
      const found = (library.characters || []).find((character: any) => {
        const candidates = [character.name, ...(character.nameAliases || [])].filter(Boolean).map(String);
        return candidates.some(candidate => {
          const value = normalized(candidate);
          return value.length >= 2 && (target === value || target.includes(value) || value.includes(target));
        });
      });
      if (found) return found;
    }
    return null;
  }

  portraitFile(character: any) {
    const portraits = character?.portraits || [];
    const found = portraits.find((item: any) => item.phase === 'cutin')
      || portraits.find((item: any) => item.phase === 'illust')
      || portraits[0];
    return found?.file || character?.icon || '';
  }

  renderStage(stage: any[], speaker?: string) {
    this.characters.replaceChildren();
    const items = Array.isArray(stage) ? stage : [];
    for (const [index, item] of items.entries()) {
      const character = this.characterFor(item);
      const file = this.portraitFile(character);
      if (!file || !this.options.asset) continue;
      const slot = el('div', 'mk-character');
      const pos = String(item.pos || 'center');
      if (pos.includes('left')) slot.classList.add('is-left');
      else if (pos.includes('right')) slot.classList.add('is-right');
      else slot.classList.add('is-center');
      if (items.length > 1 && pos.includes('center')) {
        slot.style.left = `${50 + (index - (items.length - 1) / 2) * 18}%`;
      }
      const image = el('img', 'mk-character-image');
      image.src = this.options.asset(file);
      image.alt = character?.name || String(item.chara || '');
      image.loading = 'lazy';
      const label = el('span', 'mk-character-name', character?.name || String(item.chara || ''));
      const speakerName = String(speaker || '');
      if (speakerName && (speakerName === character?.name || speakerName === item.chara)) slot.classList.add('is-speaking');
      slot.append(image, label);
      this.characters.append(slot);
    }
  }

  updateBgm(label?: string) {
    const next = label || '';
    if (next === this.currentBgm) return;
    this.currentBgm = next;
    this.bgmAudio.pause();
    if (!next) {
      this.bgmAudio.removeAttribute('src');
      return;
    }
    const item = this.audioFor(next, 'BGM');
    if (!item || !this.options.asset) {
      this.bgmAudio.removeAttribute('src');
      return;
    }
    this.bgmAudio.src = this.options.asset(item.file);
    this.bgmAudio.play().catch(() => { /* autoplay may require a user gesture */ });
  }

  updateVoice(step: any) {
    const file = step.voiceFile || '';
    if (file === this.currentVoice && file) return;
    this.currentVoice = file;
    this.voiceAudio.pause();
    if (!file || !this.options.asset) {
      this.voiceAudio.removeAttribute('src');
      return;
    }
    const item = (this.options.library?.audio || []).find((audio: any) => audio.file === file);
    this.voiceAudio.src = this.options.asset(item?.file || file);
    this.voiceAudio.play().catch(() => { /* ignore autoplay rejection */ });
  }

  render() {
    const step = this.steps[this.position] || {};
    const background = this.backgroundFor(step.background || null);
    if (background && this.options.asset) {
      this.backgroundImage.src = this.options.asset(background.file);
      this.backgroundImage.hidden = false;
    } else {
      this.backgroundImage.hidden = true;
      this.backgroundImage.removeAttribute('src');
    }
    const animeModel = this.animeFor(step.anime?.address || null);
    const cg = this.cgFor(step.cg || null);
    if (animeModel) {
      this.animeContainer.hidden = false;
      this.cgImage.hidden = true;
      this.cgImage.removeAttribute('src');
      this.characters.hidden = true;
      this.updateAnime(step, animeModel);
    } else {
      this.stopAnime();
      if (cg && this.options.asset) {
        this.cgImage.src = this.options.asset(cg.file);
        this.cgImage.hidden = false;
        this.characters.hidden = true;
      } else {
        this.cgImage.hidden = true;
        this.cgImage.removeAttribute('src');
        this.characters.hidden = false;
      }
    }
    this.renderStage(step.stage || [], step.speaker);
    this.speaker.textContent = step.speaker || '';
    this.speaker.hidden = !step.speaker;
    this.text.textContent = String(step.text || '');
    this.updateBgm(step.bgm);
    this.updateVoice(step);
    const total = this.steps.length;
    this.status.textContent = total ? `第 ${this.position + 1} / ${total} 句` : '本章结束';
    this.toolbar.previous.disabled = this.position <= 0;
    this.toolbar.next.disabled = this.position >= total - 1;
    this.toolbar.restart.disabled = this.position === 0;
  }

  destroy() {
    this.destroyed = true;
    this.events.abort();
    this.stopAnime();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.bgmAudio.removeAttribute('src');
    this.toolbar.destroy();
  }
}
