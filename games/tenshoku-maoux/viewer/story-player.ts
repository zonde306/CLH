import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Player } from './spine-player.ts';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = text;
  return item;
};

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class TenshokuStoryPlayer {
  host: HTMLElement;
  options: any;
  asset: (file: string) => string;
  assetRoot: string;
  library: any;
  positionKey: string;
  onError: (error: Error) => void;
  events = new AbortController();
  stage = node('div', 'tenshoku-stage');
  bgImage = node('img', 'tenshoku-scene-image');
  spineMount = node('div', 'tenshoku-spine');
  standing = node('img', 'tenshoku-standing');
  dialogue = node('div', 'tenshoku-dialogue');
  speaker = node('strong', 'tenshoku-speaker');
  text = node('p', 'tenshoku-text');
  flashLayer = node('div', 'tenshoku-flash');
  status = node('span', 'tenshoku-position', '正在读取剧情…');
  toolbar!: StoryControls;
  data: any = null;
  index = 0;
  renderToken = 0;
  animPlayId = 0;
  playToken = 0;
  destroyed = false;
  loading = false;
  ended = false;
  mode: 'adv' | 'play' = 'adv';
  waitingPlayClick = false;
  playClickResolve: (() => void) | null = null;
  spinePlayer: Player | null = null;
  currentModelId: string | null = null;
  currentScene: string | null = null;
  currentBgFile: string | null = null;
  currentStanding: string | null = null;
  currentBgm: string | null = null;
  bgmAudio: HTMLAudioElement | null = null;
  voiceAudio: HTMLAudioElement | null = null;
  flashTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    this.asset = options.asset || ((file: string) => file);
    this.assetRoot = options.assetRoot || '';
    this.library = options.library || { skeletons: [] };
    this.positionKey = options.positionKey || 'tenshoku-maoux-position';
    this.onError = options.onError || (() => {});
    host.classList.add('tenshoku-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '転職魔王X 剧情画面，点击或按空格继续');
    this.bgImage.hidden = true;
    this.bgImage.alt = '';
    this.standing.hidden = true;
    this.standing.alt = '';
    this.speaker.hidden = true;
    this.dialogue.append(this.speaker, this.text);
    this.flashLayer.hidden = true;
    this.stage.append(this.bgImage, this.spineMount, this.standing, this.dialogue, this.flashLayer);
    this.toolbar = new StoryControls(host, {
      previous: () => this.previous(),
      next: () => this.advance(),
      restart: () => this.restart()
    }, { className: 'tenshoku-reader-footer', position: this.status, onError: this.onError });
    host.replaceChildren(this.stage, this.toolbar.element);
    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    this.stage.addEventListener('click', event => {
      if ((event.target as HTMLElement)?.closest?.('button,input,select')) return;
      this.advance();
    }, { signal: this.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stopVoice();
        this.bgmAudio?.pause();
      } else if (this.bgmAudio && this.bgmAudio.paused) {
        this.bgmAudio.play().catch(() => {});
      }
    }, { signal: this.events.signal });
    this.updateControls();
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest?.('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) {
      event.preventDefault();
      this.advance();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.previous();
    }
  }

  updateControls() {
    this.toolbar.previous.disabled = !this.data || this.index <= 0;
    this.toolbar.next.disabled = !this.data;
    this.toolbar.restart.disabled = !this.data;
  }

  get lines() {
    return this.data?.lines || [];
  }

  stopVoice() {
    if (!this.voiceAudio) return;
    this.voiceAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.voiceAudio = null;
  }

  playVoiceFile(file: string | null | undefined) {
    this.stopVoice();
    if (!file) return;
    const audio = new Audio(this.asset(file));
    this.voiceAudio = audio;
    audio.play().catch(() => {});
  }

  stopBgm() {
    if (!this.bgmAudio) return;
    this.bgmAudio.pause();
    this.bgmAudio.removeAttribute('src');
    this.bgmAudio = null;
    this.currentBgm = null;
  }

  playBgmFile(file: string | null | undefined) {
    if (!file) return;
    if (this.currentBgm === file && this.bgmAudio) {
      if (this.bgmAudio.paused) this.bgmAudio.play().catch(() => {});
      return;
    }
    this.stopBgm();
    this.currentBgm = file;
    const audio = new Audio(this.asset(file));
    audio.loop = true;
    audio.volume = 0.42;
    this.bgmAudio = audio;
    audio.play().catch(() => {});
  }

  flash() {
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashLayer.hidden = false;
    this.flashLayer.classList.remove('is-active');
    // Force a reflow so the animation restarts for consecutive flashes.
    void this.flashLayer.offsetWidth;
    this.flashLayer.classList.add('is-active');
    this.flashTimer = setTimeout(() => {
      this.flashLayer.hidden = true;
      this.flashLayer.classList.remove('is-active');
      this.flashTimer = null;
    }, 420);
  }

  hideStanding() {
    this.standing.hidden = true;
    this.standing.removeAttribute('src');
    this.currentStanding = null;
  }

  setStanding(standing: any) {
    if (!standing || !standing.id) { this.hideStanding(); return; }
    const files = this.data?.standings?.[standing.id];
    const file = files?.[standing.expr] || files?.[0];
    if (!file) { this.hideStanding(); return; }
    if (this.currentStanding !== file) {
      this.currentStanding = file;
      this.standing.src = this.asset(file);
    }
    this.standing.hidden = false;
  }

  hideScene() {
    this.bgImage.hidden = true;
    this.bgImage.removeAttribute('src');
    this.currentBgFile = null;
    this.clearSpine();
  }

  clearSpine() {
    this.spinePlayer?.destroy();
    this.spinePlayer = null;
    this.currentModelId = null;
    this.spineMount.replaceChildren();
  }

  async setScene(sceneName: string | null, animation: string | null, token: number) {
    this.currentScene = sceneName;
    if (!sceneName) { this.hideScene(); return true; }
    const scene = this.data?.scenes?.[sceneName];
    if (!scene) { this.hideScene(); return true; }
    if (scene.kind === 'image') {
      this.clearSpine();
      if (scene.file) {
        if (this.currentBgFile !== scene.file) {
          this.currentBgFile = scene.file;
          this.bgImage.src = this.asset(scene.file);
        }
        this.bgImage.hidden = false;
      } else {
        this.bgImage.hidden = true;
      }
      return true;
    }
    this.bgImage.hidden = true;
    const model = (this.library.skeletons || []).find((item: any) => item.id === scene.skeleton);
    if (!model) { this.clearSpine(); return true; }
    if (!this.spinePlayer || this.currentModelId !== model.id) {
      this.clearSpine();
      const player = new Player(this.spineMount);
      this.spinePlayer = player;
      this.currentModelId = model.id;
      try {
        await player.load(model, { assetRoot: this.assetRoot });
      } catch (error: any) {
        if (token !== this.renderToken) return false;
        this.onError(error instanceof Error ? error : new Error(error?.message || String(error)));
        this.clearSpine();
        return true;
      }
      if (token !== this.renderToken || this.destroyed) return false;
    }
    this.applyAnimation(animation, model, token);
    return true;
  }

  applyAnimation(animation: string | null, model?: any, _token = 0) {
    const player = this.spinePlayer;
    if (!player) return;
    const modelData = model || (this.library.skeletons || []).find((item: any) => item.id === `spine:${this.currentScene}`);
    const names = (animation || '').split(',').map(name => name.trim()).filter(Boolean);
    if (names.length > 1) player.playSequence(names, true);
    else if (names.length === 1) player.playSequence(names, true);
    else if (modelData?.defaultAnimation) player.playSequence([modelData.defaultAnimation], true);
  }

  deriveState(target: number) {
    let scene: string | null = null;
    let animation: string | null = null;
    let standing: any = undefined;
    let bgm: string | null = this.data?.bgm || null;
    for (let index = 0; index <= target; index++) {
      const line = this.lines[index];
      if (!line) continue;
      if (line.scene) {
        scene = line.scene;
        animation = line.animation || null;
      } else if (line.animation) {
        animation = line.animation;
      }
      if (line.standing !== undefined) standing = line.standing;
      if (line.bgm) bgm = line.bgm;
    }
    return { scene, animation, standing, bgm };
  }

  async show(target: number) {
    if (this.destroyed) return;
    if (!this.data) return;
    if (target >= this.lines.length) { this.finish(); return; }
    this.index = Math.max(0, target);
    this.ended = false;
    this.mode = 'adv';
    this.playToken++;
    this.waitingPlayClick = false;
    this.playClickResolve = null;
    this.dialogue.hidden = false;
    const token = ++this.renderToken;
    this.loading = true;
    this.status.textContent = `第 ${this.index + 1} / ${this.lines.length} 句`;
    this.updateControls();
    this.stopVoice();
    const line = this.lines[this.index];
    const derived = this.deriveState(this.index);
    if (derived.bgm) this.playBgmFile(derived.bgm);
    try {
      const ok = await this.setScene(derived.scene, derived.animation, token);
      if (!ok || token !== this.renderToken || this.destroyed) return;
    } finally {
      if (token === this.renderToken) this.loading = false;
    }
    if (derived.standing === undefined) {
      // Keep whatever standing state was already derived; initial states hide it.
      if (this.currentStanding == null) this.hideStanding();
    } else this.setStanding(derived.standing);
    if (derived.scene && this.data.scenes?.[derived.scene]?.kind === 'image' && !this.currentStanding) {
      // A previously shown standing should persist across scenes; nothing else to do.
    }
    this.speaker.textContent = line.speaker || '';
    this.speaker.hidden = !line.speaker;
    this.text.textContent = line.text || '　';
    if (line.flash) this.flash();
    if (line.voice) this.playVoiceFile(line.voice);
    if (this.index === 0) this.status.textContent = `第 1 / ${this.lines.length} 句`;
    if (line.play) await this.enterPlayMode();
  }

  finish() {
    this.ended = true;
    this.mode = 'adv';
    this.index = this.lines.length;
    this.stopVoice();
    this.speaker.hidden = true;
    this.dialogue.hidden = false;
    this.text.textContent = '― 終 ―';
    this.updateControls();
  }

  async advance() {
    if (!this.data || this.loading || this.destroyed) return;
    if (this.mode === 'play') { this.clickPlay(); return; }
    if (this.ended) return;
    const line = this.lines[this.index];
    if (!line) { this.finish(); return; }
    if (line.play) {
      await this.enterPlayMode();
      return;
    }
    if (line.finish) { this.finish(); return; }
    await this.show(this.index + 1);
  }

  async previous() {
    if (!this.data || this.loading || this.destroyed || this.mode === 'play') return;
    if (this.index <= 0) return;
    await this.show(this.index - 1);
  }

  async restart() {
    if (!this.data || this.destroyed) return;
    this.playToken++;
    this.waitingPlayClick = false;
    this.playClickResolve = null;
    this.stopVoice();
    this.stopBgm();
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = null;
    this.flashLayer.hidden = true;
    this.hideStanding();
    this.hideScene();
    this.dialogue.hidden = false;
    await this.show(0);
  }

  async enterPlayMode() {
    if (this.destroyed) return;
    const sceneName = this.currentScene;
    const items = (sceneName && this.data.playModes?.[sceneName]) || [];
    if (!items.length) { await this.show(this.index + 1); return; }
    this.mode = 'play';
    const token = ++this.playToken;
    this.playClickResolve = null;
    this.waitingPlayClick = false;
    this.stopVoice();
    await this.playItem(token, 0);
  }

  async playItem(token: number, position: number) {
    if (token !== this.playToken || this.destroyed) return;
    const sceneName = this.currentScene;
    const items = (sceneName && this.data.playModes?.[sceneName]) || [];
    if (position >= items.length) {
      this.mode = 'adv';
      this.dialogue.hidden = false;
      this.speaker.hidden = true;
      this.text.textContent = '';
      this.waitingPlayClick = false;
      this.playClickResolve = null;
      await this.show(this.index + 1);
      return;
    }
    const item = items[position];
    this.stopVoice();
    if (item.command === 'flash') this.flash();
    if (item.message || item.voice) {
      this.dialogue.hidden = false;
      this.speaker.hidden = true;
      this.text.textContent = item.message || '　';
      if (item.voice) this.playVoiceFile(item.voice);
    } else {
      this.dialogue.hidden = true;
      this.text.textContent = '';
    }
    const run = this.startPlayAnimation(item, token);
    if (item.message) {
      this.waitingPlayClick = true;
      await new Promise<void>(resolve => { this.playClickResolve = resolve; });
      if (token !== this.playToken || this.destroyed) return;
      this.waitingPlayClick = false;
      this.playClickResolve = null;
      this.playItem(token, position + 1);
    } else {
      if (run) await run;
      else await wait(60);
      if (token !== this.playToken || this.destroyed) return;
      this.playItem(token, position + 1);
    }
  }

  startPlayAnimation(item: any, token: number) {
    const player = this.spinePlayer;
    if (!player || !item.animation) return null;
    const repeats = Math.max(1, Number(item.play) || 1);
    return (async () => {
      for (let count = 0; count < repeats; count++) {
        if (token !== this.playToken || this.destroyed) return;
        await this.playOnce([item.animation], false);
      }
    })();
  }

  playOnce(names: string[], loop: boolean) {
    const player = this.spinePlayer;
    if (!player) return Promise.resolve();
    const seq = ++this.animPlayId;
    return new Promise<void>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (seq === this.animPlayId && player.onAnimationComplete === complete) player.onAnimationComplete = null;
        resolve();
      };
      const complete = () => { if (seq === this.animPlayId) done(); };
      player.onAnimationComplete = complete;
      player.playSequence(names, loop, true);
      const duration = Math.max(...names.map(name => player.animationDuration(player.resolve(name) || name)), 0);
      if (!loop && duration > 0) timer = setTimeout(done, Math.min(30000, duration * 1000 + 300));
      if (!loop && duration <= 0) timer = setTimeout(done, 800);
    });
  }

  clickPlay() {
    if (this.waitingPlayClick && this.playClickResolve) {
      const resolve = this.playClickResolve;
      this.playClickResolve = null;
      this.waitingPlayClick = false;
      resolve();
    }
  }

  updatePosition() {
    try { localStorage.setItem(this.positionKey, String(this.index)); } catch { /* Position persistence is optional. */ }
  }

  async load(data: any) {
    this.data = data || { lines: [] };
    this.index = 0;
    this.ended = false;
    this.currentScene = null;
    this.currentStanding = null;
    this.currentBgFile = null;
    this.currentModelId = null;
    this.stopBgm();
    this.hideStanding();
    this.hideScene();
    this.dialogue.hidden = false;
    this.updateControls();
    await this.show(0);
  }

  fail(error: any) {
    const message = error?.message || String(error);
    this.stopVoice();
    this.stopBgm();
    this.clearSpine();
    const note = node('p', 'note', message);
    note.setAttribute('role', 'alert');
    this.host.replaceChildren(note, this.toolbar.element);
  }

  destroy() {
    this.destroyed = true;
    this.renderToken++;
    this.playToken++;
    this.animPlayId++;
    this.waitingPlayClick = false;
    this.playClickResolve = null;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = null;
    this.stopVoice();
    this.stopBgm();
    this.clearSpine();
    this.toolbar.destroy();
    this.events.abort();
    this.host.replaceChildren();
  }
}
