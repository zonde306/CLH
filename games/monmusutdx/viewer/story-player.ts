import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Player } from './spine-player.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = text;
  return item;
};

export class MonmusuStoryPlayer {
  host: HTMLElement;
  asset: (file: string) => string;
  assetRoot: string;
  library: any;
  positionKey: string;
  onError: (error: Error) => void;
  events = new AbortController();
  stage = node('div', 'monmusu-stage');
  background = node('img', 'monmusu-bg');
  spriteLayer = node('div', 'monmusu-sprites');
  characterLayer = node('div', 'monmusu-character');
  dialogue = node('div', 'monmusu-dialogue');
  speaker = node('strong', 'monmusu-speaker');
  text = node('p', 'monmusu-text');
  status = node('span', 'monmusu-position', '正在读取剧情…');
  toolbar: StoryControls;
  data: any = null;
  media: any = {};
  index = 0;
  textIndexes: number[] = [];
  history: number[] = [];
  bgmAudio: HTMLAudioElement | null = null;
  voiceAudio: HTMLAudioElement | null = null;
  seAudio: HTMLAudioElement | null = null;
  bgmLabel: string | null = null;
  destroyed = false;
  characterLayers = new Map<string, { slot: HTMLElement; player: Player | null; modelId: string; token: number; scale: number; x: number; y: number }>();
  characterTransforms = new Map<string, { scale: number; x: number; y: number }>();
  spriteEls = new Map<string, HTMLImageElement>();

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.asset = options.asset || ((file: string) => file);
    this.assetRoot = options.assetRoot || '';
    this.library = options.library || { skeletons: [] };
    this.positionKey = options.positionKey || 'monmusutdx-story-position';
    this.onError = options.onError || (() => {});
    host.classList.add('monmusu-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '魔物娘TDX 剧情画面，点击或按空格继续');
    this.speaker.hidden = true;
    this.background.hidden = true;
    this.background.alt = '';
    this.dialogue.append(this.speaker, this.text);
    this.stage.append(this.background, this.spriteLayer, this.characterLayer, this.dialogue);
    this.toolbar = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.advance(),
      restart: () => this.restart()
    }, { className: 'monmusu-reader-footer', position: this.status, onError: this.onError });
    host.replaceChildren(this.stage, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest?.('button,input,select')) return;
      this.advance();
    }, { signal: this.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { this.stopVoice(); this.stopSe(); this.bgmAudio?.pause(); }
      else if (this.bgmAudio && this.bgmAudio.paused) this.bgmAudio.play().catch(() => {});
    }, { signal: this.events.signal });
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest?.('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.advance(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.previous(); }
  }

  mediaFile(bucket: string, key: string | undefined) {
    if (!key) return null;
    const file = this.media?.[bucket]?.[key];
    return typeof file === 'string' ? file : null;
  }

  setBackground(file: string | null) {
    if (!file) { this.background.hidden = true; this.background.removeAttribute('src'); return; }
    this.background.src = this.asset(file);
    this.background.hidden = false;
  }

  addSprite(name: string, file: string | null) {
    if (!name || !file) return;
    let image = this.spriteEls.get(name);
    if (!image) {
      image = node('img', 'monmusu-sprite');
      image.alt = '';
      this.spriteEls.set(name, image);
      this.spriteLayer.append(image);
    }
    image.src = this.asset(file);
    image.hidden = false;
  }

  removeSprite(name: string) {
    const image = this.spriteEls.get(name);
    if (!image) return;
    image.remove();
    this.spriteEls.delete(name);
  }

  clearSprites() {
    for (const image of this.spriteEls.values()) image.remove();
    this.spriteEls.clear();
  }

  stopBgm() {
    if (!this.bgmAudio) return;
    this.bgmAudio.pause();
    this.bgmAudio.removeAttribute('src');
    this.bgmAudio = null;
    this.bgmLabel = null;
  }

  playBgm(label: string) {
    if (this.bgmLabel === label && this.bgmAudio) {
      if (this.bgmAudio.paused) this.bgmAudio.play().catch(() => {});
      return;
    }
    const file = this.mediaFile('bgm', label);
    this.stopBgm();
    this.bgmLabel = label;
    if (!file) return;
    const audio = new Audio(this.asset(file));
    audio.loop = true; audio.volume = 0.4;
    this.bgmAudio = audio;
    audio.play().catch(() => {});
  }

  stopVoice() {
    if (!this.voiceAudio) return;
    this.voiceAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.voiceAudio = null;
  }

  playVoice(step: any) {
    this.stopVoice();
    const file = this.mediaFile('voices', step.voice);
    if (!file) return;
    const audio = new Audio(this.asset(file));
    this.voiceAudio = audio;
    audio.play().catch(() => {});
  }

  stopSe() {
    if (!this.seAudio) return;
    this.seAudio.pause();
    this.seAudio.removeAttribute('src');
    this.seAudio = null;
  }

  playSe(step: any) {
    const file = this.mediaFile('se', step.label);
    if (!file) return;
    this.stopSe();
    const audio = new Audio(this.asset(file));
    this.seAudio = audio;
    audio.play().catch(() => {});
  }

  stopAllAudio() {
    this.stopBgm();
    this.stopVoice();
    this.stopSe();
  }

  characterEntry(label: string) {
    let entry = this.characterLayers.get(label);
    if (!entry) {
      const slot = node('div', 'monmusu-character-slot');
      this.characterLayer.append(slot);
      const transform = this.characterTransforms.get(label) || { scale: 1, x: 0, y: 0 };
      entry = { slot, player: null, modelId: '', token: 0, ...transform };
      this.characterLayers.set(label, entry);
    }
    return entry;
  }

  applyCharacterTransform(entry: { player: Player | null; scale: number; x: number; y: number }) {
    entry.player?.setViewTransform(entry.scale, entry.x, entry.y);
  }

  tweenCharacter(step: any) {
    const label = String(step.label || '');
    if (!label) return;
    const existing = this.characterLayers.get(label);
    if (existing) {
      const model = (this.library?.skeletons || []).find((item: any) => item.id === existing.modelId);
      if (model?.kind === 'cg') return;
    }
    const transform = this.characterTransforms.get(label) || { scale: 1, x: 0, y: 0 };
    const values: Record<string, number> = {};
    for (const match of String(step.params || '').matchAll(/([a-zA-Z]+)=(-?[0-9.]+)/g)) {
      values[match[1]] = Number(match[2]);
    }
    if (step.action === 'ScaleTo') {
      const x = Number(values.x);
      const y = Number(values.y);
      if (x > 0) transform.scale = x;
      if (y > 0 && !Number.isFinite(x)) transform.scale = y;
    } else if (step.action === 'MoveTo') {
      if (Number.isFinite(values.x)) transform.x = values.x;
      if (Number.isFinite(values.y)) transform.y = values.y;
    }
    this.characterTransforms.set(label, transform);
    const entry = this.characterLayers.get(label);
    if (entry) {
      entry.scale = transform.scale; entry.x = transform.x; entry.y = transform.y;
      this.applyCharacterTransform(entry);
    }
  }

  async showCharacter(step: any) {
    const label = String(step.characterLabel || step.label || step.pose || '');
    if (!label) return;
    const expression = String(step.expression || '');
    if (expression === '<Off>') { this.hideCharacter(label); return; }
    if (!step.pose) return;
    const modelId = this.media?.poses?.[step.pose];
    const model = (this.library?.skeletons || []).find((item: any) => item.id === modelId);
    if (!model) { this.hideCharacter(label); return; }
    const entry = this.characterEntry(label);
    const token = ++entry.token;
    entry.slot.classList.toggle('cg', model.kind === 'cg');
    const loop = !['Finish', 'After'].includes(expression);
    if (entry.modelId === modelId && entry.player) {
      entry.player.setAnimation(expression || model.defaultAnimation, loop);
      return;
    }
    entry.player?.destroy();
    entry.player = null;
    entry.modelId = modelId;
    const player = new Player(entry.slot);
    entry.player = player;
    if (model.kind !== 'cg') player.setViewTransform(entry.scale, entry.x, entry.y);
    try {
      await player.load(model, { animation: expression || model.defaultAnimation, loop, assetRoot: this.assetRoot });
      if (token !== entry.token) {
        if (this.characterLayers.get(label) === entry) {
          player.destroy();
          entry.slot.remove();
          this.characterLayers.delete(label);
        }
        return;
      }
      if (entry.player === player) entry.player.setAnimation(expression || model.defaultAnimation, loop);
    } catch (error) {
      if (token !== entry.token) return;
      this.hideCharacter(label);
      this.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  hideCharacter(label?: string) {
    const hideOne = (key: string, entry: { slot: HTMLElement; player: Player | null; modelId: string; token: number; scale: number; x: number; y: number }) => {
      entry.token++;
      entry.player?.destroy();
      entry.player = null;
      entry.slot.remove();
      this.characterLayers.delete(key);
    };
    if (label) {
      const entry = this.characterLayers.get(label);
      if (entry) hideOne(label, entry);
      return;
    }
    for (const [key, entry] of [...this.characterLayers]) hideOne(key, entry);
    this.characterLayer.replaceChildren();
  }

  resetVisuals() {
    this.setBackground(null);
    this.clearSprites();
    this.characterTransforms.clear();
    this.hideCharacter();
    this.stopAllAudio();
  }

  applyStateStep(step: any, playSounds: boolean) {
    if (step.op === 'bg') this.setBackground(this.mediaFile('bg', step.label));
    else if (step.op === 'bgClear') this.setBackground(null);
    else if (step.op === 'sprite') this.addSprite(step.name, this.mediaFile('sprites', step.label));
    else if (step.op === 'spriteOff') this.removeSprite(step.name);
    else if (step.op === 'character') this.showCharacter(step);
    else if (step.op === 'characterTween') this.tweenCharacter(step);
    else if (step.op === 'characterOff') this.hideCharacter(step.label);
    else if (step.op === 'bgm') this.playBgm(step.name);
    else if (step.op === 'stopBgm') this.stopBgm();
    else if (step.op === 'se') { if (playSounds) this.playSe(step); }
    else if (step.op === 'stopSound') {
      if (step.target === 'Bgm') this.stopBgm();
      else this.stopSe();
    }
  }

  replayTo(target: number) {
    this.resetVisuals();
    const steps = this.data.steps;
    for (let i = 0; i < target; i++) {
      if (steps[i].op !== 'text') this.applyStateStep(steps[i], false);
    }
  }

  forwardTo(target: number) {
    const steps = this.data.steps;
    for (let i = this.index + 1; i < target; i++) {
      if (steps[i].op !== 'text') this.applyStateStep(steps[i], true);
    }
    const step = steps[target];
    if (step && step.op !== 'text') this.applyStateStep(step, true);
  }

  showText(step: any, playVoice = true) {
    const speaker = String(step.speaker || '').replace(/R18_\d+$/, '');
    this.speaker.textContent = speaker;
    this.speaker.hidden = !speaker;
    this.text.textContent = String(step.text || '').replace(/<[^>]*>/g, '');
    if (playVoice) {
      if (step.voice) this.playVoice(step);
      else this.stopVoice();
    }
    if (step.characterLabel || step.pose) this.showCharacter(step);
    this.setTextPosition();
    this.save();
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.steps)) throw new Error('魔物娘TDX 剧情文件无效。');
    this.data = data;
    this.media = data.media || {};
    this.textIndexes = data.steps.map((step: any, i: number) => step.op === 'text' ? i : -1).filter((i: number) => i >= 0);
    this.history = [];
    this.index = 0;
    let saved = -1;
    try {
      const raw = JSON.parse(localStorage.getItem(this.positionKey) || 'null');
      if (raw && Number.isInteger(raw.index)) saved = raw.index;
    } catch { /* stale or unavailable storage */ }
    const start = saved >= 0 ? saved : (this.textIndexes[0] ?? 0);
    this.index = start;
    if (start < this.data.steps.length) {
      this.replayTo(start);
      const step = this.data.steps[start];
      if (step?.op === 'text') this.showText(step, false);
      else this.showStep(start);
    } else this.finish();
  }

  save() {
    try { localStorage.setItem(this.positionKey, JSON.stringify({ index: this.index })); } catch { /* ignore */ }
  }

  showStep(index: number) {
    if (!this.data) return;
    const steps = this.data.steps;
    let i = index;
    while (i < steps.length) {
      const step = steps[i];
      if (step.op === 'text') {
        this.index = i;
        this.showText(step, true);
        return;
      }
      this.applyStateStep(step, true);
      i++;
    }
    this.index = steps.length;
    this.finish();
  }

  setTextPosition() {
    const pos = this.textIndexes.indexOf(this.index);
    this.status.textContent = pos >= 0 ? `第 ${pos + 1} / ${this.textIndexes.length} 句` : '剧情';
    this.toolbar.previous.disabled = !this.data || pos <= 0;
    this.toolbar.next.disabled = !this.data;
    this.toolbar.restart.disabled = !this.data;
  }

  advance() {
    if (!this.data) return;
    const pos = this.textIndexes.indexOf(this.index);
    if (pos < 0 || pos + 1 >= this.textIndexes.length) { this.finish(); return; }
    this.history.push(this.index);
    const next = this.textIndexes[pos + 1];
    this.forwardTo(next);
    this.index = next;
    this.showText(this.data.steps[next], true);
  }

  previous() {
    if (!this.data) return;
    const prev = this.history.pop();
    if (prev === undefined) return;
    this.index = prev;
    this.replayTo(prev);
    this.showText(this.data.steps[prev], false);
  }

  restart() {
    if (!this.data) return;
    this.history = [];
    const start = this.textIndexes[0] ?? 0;
    this.index = start;
    this.replayTo(start);
    if (this.data.steps[start]?.op === 'text') this.showText(this.data.steps[start], false);
    else this.showStep(start);
  }

  finish() {
    if (!this.data) return;
    this.text.textContent = '本章结束。';
    this.speaker.hidden = true;
    this.status.textContent = '本章结束';
    this.toolbar.previous.disabled = true;
    this.toolbar.next.disabled = true;
    this.toolbar.restart.disabled = false;
  }

  destroy() {
    this.destroyed = true;
    this.stopAllAudio();
    this.hideCharacter();
    this.events.abort();
    this.toolbar.destroy();
    this.host.replaceChildren();
  }
}
