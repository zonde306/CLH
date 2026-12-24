import { StoryControls } from '../../../app/viewer/story-controls.ts';

const W = 1600;
const H = 900;
const CHAR_SCALE = 0.44;
const ORIGIN_X = 999;
const ORIGIN_Y = 655;

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text) item.textContent = text;
  return item;
};
const el = (tag: string, className = '', text = '') => {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text) item.textContent = text;
  return item;
};

interface AnimState {
  root: HTMLElement;
  key: string;
  imgs: HTMLImageElement[];
  frame: number;
  timer: ReturnType<typeof setInterval> | null;
  motionSeq: number;
  playing: boolean;
  loop: boolean;
}

export class KoihimeStoryPlayer {
  host: HTMLElement;
  options: any;
  onError: (error: Error) => void;
  events = new AbortController();
  viewport: HTMLElement;
  stage: HTMLElement;
  world: HTMLElement;
  bgBox: HTMLElement;
  animBox: HTMLElement;
  standBox: HTMLElement;
  faceBox: HTMLElement;
  fadeBox: HTMLElement;
  captionBadge: HTMLElement;
  titleCardEl: HTMLElement;
  cineTop: HTMLElement;
  cineBottom: HTMLElement;
  lastShakeId = 0;
  private titleTimer = 0;
  dialogue: HTMLElement;
  speaker: HTMLElement;
  text: HTMLElement;
  statusEl: HTMLElement;
  scrubber: HTMLInputElement;
  autoButton: HTMLButtonElement;
  voiceButton: HTMLButtonElement;
  bgmButton: HTMLButtonElement;
  bgmLabel: HTMLElement;
  toolbar: StoryControls;
  resizeObserver: ResizeObserver;

  bgNodes = new Map<string, { root: HTMLElement; img: HTMLImageElement; src: string }>();
  animNodes = new Map<string, AnimState>();
  standNodes = new Map<string, { root: HTMLElement; inner: HTMLElement; body: HTMLImageElement; emotion: HTMLImageElement; bodySrc: string; emotionSrc: string; slot: string }>();

  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  bgmUnlocked = false;
  currentBgm = '';
  desiredBgm = '';
  bgmMuted = false;
  auto = false;
  autoTimer: ReturnType<typeof setTimeout> | null = null;
  destroyed = false;
  lastMediaIndex = -1;
  data: any = null;
  lines: any[] = [];
  positionIndex = 0;

  constructor(host: HTMLElement, options: any = {}) {
    this.host = host;
    this.options = options;
    this.onError = options.onError || (() => {});
    host.classList.add('kh-reader');
    host.tabIndex = 0;
    host.setAttribute('aria-label', '恋姫†大戦 剧情播放器，点击舞台或按空格继续');

    this.viewport = node('div', 'kh-viewport');
    this.stage = node('div', 'kh-stage');
    this.world = node('div', 'kh-world');
    this.bgBox = node('div', 'kh-layer kh-bg-layers');
    this.animBox = node('div', 'kh-layer kh-anim-layers');
    this.standBox = node('div', 'kh-layer kh-stand-layers');
    this.faceBox = node('div', 'kh-stand kh-fv-stand');
    this.faceBox.hidden = true;
    this.standBox.append(this.faceBox);
    this.world.append(this.bgBox, this.animBox, this.standBox);
    this.fadeBox = node('div', 'kh-fade-overlay');
    this.captionBadge = node('div', 'kh-chapter-caption');
    this.titleCardEl = node('div', 'kh-title-card');
    this.cineTop = node('div', 'kh-cine-bar top');
    this.cineBottom = node('div', 'kh-cine-bar bottom');
    this.stage.append(this.world, this.cineTop, this.cineBottom, this.captionBadge, this.fadeBox, this.titleCardEl);
    this.viewport.append(this.stage);

    this.dialogue = node('div', 'kh-dialogue');
    const head = node('div', 'kh-dialogue-head');
    this.speaker = node('strong', 'kh-speaker');
    this.bgmLabel = node('span', 'kh-bgm-label');
    head.append(this.speaker, this.bgmLabel);
    this.text = node('p', 'kh-text', '正在读取剧情…');
    this.dialogue.append(head, this.text);

    const extra = node('div', 'kh-extra-bar');
    this.autoButton = node('button', 'secondary-button kh-auto-button', '自动播放：关');
    this.autoButton.type = 'button';
    this.autoButton.setAttribute('aria-pressed', 'false');
    this.voiceButton = node('button', 'secondary-button kh-voice-button', '重播语音');
    this.voiceButton.type = 'button';
    this.bgmButton = node('button', 'secondary-button kh-bgm-button', 'BGM：开');
    this.bgmButton.type = 'button';
    this.bgmButton.setAttribute('aria-pressed', 'true');
    this.scrubber = node('input', 'kh-scrubber') as HTMLInputElement;
    this.scrubber.type = 'range';
    this.scrubber.min = '0';
    this.scrubber.max = '0';
    this.scrubber.value = '0';
    this.scrubber.setAttribute('aria-label', '跳转到剧情进度');
    extra.append(this.autoButton, this.voiceButton, this.bgmButton, this.scrubber);

    this.statusEl = node('span', 'kh-position', '正在读取剧情…');
    this.toolbar = new StoryControls(host, {
      previous: () => this.step(-1),
      next: () => this.step(1),
      restart: () => this.restart()
    }, { className: 'kh-controls', position: this.statusEl, onError: error => this.fail(error) });
    for (const [button, label] of [[this.toolbar.previous, '上一句'], [this.toolbar.next, '下一句'], [this.toolbar.restart, '从头播放']] as const) {
      button.textContent = label;
      button.setAttribute('aria-label', label);
    }

    host.replaceChildren(this.viewport, this.dialogue, extra, this.toolbar.element);

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.voiceAudio.volume = 0.95;
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.volume = 0.32;

    this.resizeObserver = new ResizeObserver(() => this.fitStage());
    this.resizeObserver.observe(this.viewport);
    this.fitStage();

    const unlockAudio = () => this.unlockAudio();
    this.viewport.addEventListener('click', event => {
      unlockAudio();
      const target = event.target as HTMLElement | null;
      if (target?.closest('button,input,select,textarea,a')) return;
      this.step(1);
    }, { signal: this.events.signal });
    this.dialogue.addEventListener('click', () => { unlockAudio(); this.step(1); }, { signal: this.events.signal });

    this.autoButton.addEventListener('click', event => { event.stopPropagation(); unlockAudio(); this.toggleAuto(); }, { signal: this.events.signal });
    this.voiceButton.addEventListener('click', event => { event.stopPropagation(); unlockAudio(); this.replayVoice(); }, { signal: this.events.signal });
    this.bgmButton.addEventListener('click', event => { event.stopPropagation(); unlockAudio(); this.toggleBgm(); }, { signal: this.events.signal });
    this.scrubber.addEventListener('input', event => {
      event.stopPropagation();
      const value = Number(this.scrubber.value);
      if (Number.isFinite(value) && value !== this.positionIndex) { this.positionIndex = value; this.lastMediaIndex = -1; this.render(true); }
    }, { signal: this.events.signal });

    host.addEventListener('keydown', event => this.onKey(event), { signal: this.events.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.voiceAudio.pause();
        this.bgmAudio.pause();
      } else if (!this.destroyed && !this.bgmMuted) {
        this.bgmAudio.play().catch(() => {});
      }
    }, { signal: this.events.signal });
    this.voiceAudio.addEventListener('ended', () => {
      if (this.auto && !this.destroyed && this.positionIndex < this.lines.length - 1) {
        this.autoTimer = setTimeout(() => { if (this.auto && !this.destroyed) this.step(1); }, 550);
      }
    }, { signal: this.events.signal });
  }

  fitStage() {
    const width = this.viewport.clientWidth || W;
    const height = this.viewport.clientHeight || H;
    const scale = Math.min(width / W, height / H);
    const offsetX = (width - W * scale) / 2;
    const offsetY = (height - H * scale) / 2;
    this.stage.style.transform = `translate(${offsetX.toFixed(2)}px, ${offsetY.toFixed(2)}px) scale(${scale.toFixed(5)})`;
  }

  assetUrl(file: string) {
    if (!file) return '';
    if (/^(https?:|data:|blob:)/.test(file)) return file;
    return typeof this.options.asset === 'function' ? this.options.asset(file) : file;
  }

  onKey(event: KeyboardEvent) {
    if ((event.target as HTMLElement)?.closest('button,input,select,textarea')) return;
    if ([' ', 'ArrowRight', 'Enter'].includes(event.key)) { event.preventDefault(); this.step(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); this.step(-1); }
    else if (event.key === 'Home') { event.preventDefault(); this.restart(); }
  }

  async load(data: any) {
    if (!data || !Array.isArray(data.lines)) throw new Error('恋姫†大戦 剧情文件无效或尚未生成。');
    this.data = data;
    this.lines = data.lines.filter((line: any) => line && typeof line.text === 'string');
    this.positionIndex = 0;
    try {
      const saved = JSON.parse(localStorage.getItem(this.options.positionKey) || 'null');
      if (saved && saved.id === data.id && Number.isInteger(saved.line) && saved.line >= 0 && saved.line < this.lines.length) {
        this.positionIndex = saved.line;
      }
    } catch { /* Ignore storage errors. */ }
    this.scrubber.max = String(Math.max(0, this.lines.length - 1));
    this.lastMediaIndex = -1;
    this.render(true);
    this.host.focus({ preventScroll: true });
  }

  save() {
    if (!this.data) return;
    try { localStorage.setItem(this.options.positionKey, JSON.stringify({ id: this.data.id, line: this.positionIndex })); } catch { /* Ignore. */ }
  }

  step(delta: number) {
    if (!this.lines.length) return;
    this.clearAutoTimer();
    const next = Math.max(0, Math.min(this.lines.length - 1, this.positionIndex + delta));
    if (next === this.positionIndex) {
      if (delta > 0 && this.auto) this.setAuto(false);
      return;
    }
    this.positionIndex = next;
    this.render(true);
  }

  restart() {
    this.clearAutoTimer();
    for (const state of this.animNodes.values()) if (state.timer) clearInterval(state.timer);
    this.animNodes.clear();
    this.animBox.replaceChildren();
    this.positionIndex = 0;
    this.lastMediaIndex = -1;
    this.render(true);
  }

  replayVoice() {
    const line = this.lines[this.positionIndex];
    if (!line?.voice) return;
    this.clearAutoTimer();
    this.playVoice(line.voice);
  }

  toggleAuto() { this.setAuto(!this.auto); }
  setAuto(value: boolean) {
    this.auto = value;
    this.autoButton.textContent = value ? '自动播放：开' : '自动播放：关';
    this.autoButton.setAttribute('aria-pressed', String(value));
    this.clearAutoTimer();
    if (value) this.scheduleAuto();
  }

  private scheduleAuto() {
    if (!this.auto || this.destroyed) return;
    this.clearAutoTimer();
    const line = this.lines[this.positionIndex];
    if (!line) { this.setAuto(false); return; }
    // 若语音正在播放，结束回调会自动推进；无语音或语音未加载时按时长估算推进。
    const base = line.voice && !this.voiceAudio.paused ? 18000 : Math.min(9000, Math.max(1800, String(line.text || '').length * 130));
    this.autoTimer = setTimeout(() => {
      if (!this.auto || this.destroyed) return;
      if (line.voice && !this.voiceAudio.paused && this.voiceAudio.currentTime > 0) { this.scheduleAuto(); return; }
      if (this.positionIndex >= this.lines.length - 1) { this.setAuto(false); return; }
      this.step(1);
      this.scheduleAuto();
    }, base);
  }

  private clearAutoTimer() {
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = null;
  }

  toggleBgm() {
    this.bgmMuted = !this.bgmMuted;
    this.bgmButton.textContent = this.bgmMuted ? 'BGM：关' : 'BGM：开';
    this.bgmButton.setAttribute('aria-pressed', String(!this.bgmMuted));
    if (this.bgmMuted) this.bgmAudio.pause();
    else this.syncBgm(this.desiredBgm);
  }

  unlockAudio() {
    if (!this.bgmUnlocked) this.bgmUnlocked = true;
    if (this.desiredBgm && !this.bgmMuted) this.syncBgm(this.desiredBgm);
  }

  private playVoice(file: string) {
    this.voiceAudio.pause();
    if (!file) return;
    this.voiceAudio.src = this.assetUrl(file);
    this.voiceAudio.currentTime = 0;
    this.voiceAudio.play().catch(() => {});
  }

  private syncBgm(file: string) {
    if (file !== this.currentBgm) {
      this.currentBgm = file;
      this.bgmAudio.pause();
      if (!file) { this.bgmLabel.textContent = ''; return; }
      this.bgmAudio.src = this.assetUrl(file);
      this.bgmAudio.load();
    }
    if (!file) return;
    this.bgmLabel.textContent = '';
    if (!this.bgmMuted && !document.hidden) {
      this.bgmAudio.play().catch(() => {
        this.bgmLabel.textContent = '点击舞台开启 BGM';
      });
    }
  }

  render(allowAudio = false) {
    const line = this.lines[this.positionIndex];
    if (!line) {
      this.text.textContent = '本篇剧情没有可播放的对白。';
      this.statusEl.textContent = '0 / 0';
      return;
    }
    this.speaker.textContent = line.speaker || '旁白';
    this.speaker.classList.toggle('is-narrator', !line.speaker);
    this.text.textContent = line.text || '';
    this.captionBadge.textContent = '';
    this.captionBadge.hidden = true;
    const cardText = String(line.caption || '');
    this.titleCardEl.textContent = cardText;
    window.clearTimeout(this.titleTimer);
    this.titleCardEl.hidden = !line.titleCard;
    if (line.titleCard && line.titleCardTransient) {
      this.titleTimer = window.setTimeout(() => { this.titleCardEl.hidden = true; }, 3000);
    }
    this.cineTop.style.opacity = line.cine ? '1' : '0';
    this.cineBottom.style.opacity = line.cine ? '1' : '0';
    this.positionIndex = Math.max(0, Math.min(this.positionIndex, this.lines.length - 1));
    this.scrubber.value = String(this.positionIndex);
    this.statusEl.textContent = `${this.positionIndex + 1} / ${this.lines.length}`;
    const hasVoice = Boolean(line.voice);
    this.voiceButton.disabled = !hasVoice;
    this.voiceButton.title = hasVoice ? '重新播放本句语音' : '本句无语音';

    this.toolbar.previous.disabled = this.positionIndex <= 0;
    this.toolbar.next.disabled = this.positionIndex >= this.lines.length - 1;

    this.renderBgs(line);
    this.renderAnims(line);
    this.renderStands(line);
    this.renderFace(line);

    // 镜头与转场遮罩
    const zoom = Math.min(3, Math.max(0.3, Number(line.camZoom || 1)));
    const camX = -Number(line.camX || 0) * 0.45;
    const camY = Number(line.camY || 0) * 0.45;
    this.world.style.transform = `translate(${camX.toFixed(1)}px, ${camY.toFixed(1)}px) scale(${Math.max(0.2, zoom)})`;

    this.fadeBox.style.backgroundColor = line.fadeColor || '#000000';
    this.fadeBox.style.opacity = String(Number(line.fade || 0));

    if (allowAudio && Number(line.shakeId || 0) !== this.lastShakeId) {
      this.lastShakeId = Number(line.shakeId || 0);
      if (this.lastShakeId > 0) {
        this.stage.classList.remove('kh-shake-active');
        void this.stage.offsetWidth;
        this.stage.classList.add('kh-shake-active');
      }
    } else {
      this.lastShakeId = Number(line.shakeId || 0);
    }

    // 音频：换曲或停止跟随快照状态；语音/音效仅在真实换行时播放一次。
    this.desiredBgm = line.bgm || '';
    if (this.bgmLabel.textContent !== '点击舞台开启 BGM') this.syncBgm(this.desiredBgm);
    if (allowAudio && this.lastMediaIndex !== this.positionIndex) {
      this.lastMediaIndex = this.positionIndex;
      this.playVoice(line.voice || '');
      for (const sound of line.sounds || []) {
        try { const se = new Audio(this.assetUrl(sound)); se.volume = 0.8; se.play().catch(() => {}); } catch { /* Ignore SE errors. */ }
      }
      if (this.auto) this.scheduleAuto();
    }
    this.save();
  }

  private renderBgs(line: any) {
    const rank = (kind: string) => kind === 'bg' || !kind ? 0 : kind === 'backSprite' ? 1 : 2;
    const layers = [...(line.bgs || [])].sort((a, b) => rank(a.kind) - rank(b.kind));
    const keep = new Set(layers.map(item => item.key));
    for (const [key, entry] of this.bgNodes) {
      if (!keep.has(key)) { entry.root.remove(); this.bgNodes.delete(key); }
    }
    layers.forEach((item: any, index: number) => {
      const src = this.assetUrl(item.file);
      const isSprite = item.kind === 'backSprite' || item.kind === 'sprite';
      let entry = this.bgNodes.get(item.key);
      if (!entry) {
        const root = el('div', 'kh-bg-layer');
        const img = node('img', 'kh-bg-img');
        img.alt = '';
        root.append(img);
        entry = { root, img, src: '' };
        this.bgNodes.set(item.key, entry);
      }
      if (entry.src !== src) { entry.img.src = src; entry.src = src; }
      entry.img.classList.toggle('is-sprite', isSprite);
      entry.root.style.zIndex = String(index);
      entry.root.style.opacity = String(Number(item.alpha ?? 255) / 255);
      const ox = Number(item.x || 0) * 0.45, oy = -Number(item.y || 0) * 0.45;
      entry.root.style.transform = ox || oy ? `translate(${ox.toFixed(1)}px, ${oy.toFixed(1)}px)` : '';
      if (entry.root.parentElement !== this.bgBox) this.bgBox.append(entry.root);
      this.bgBox.insertBefore(entry.root, this.bgBox.children[index] || null);
    });
  }

  private renderAnims(line: any) {
    const list = line.anims || [];
    const keep = new Set(list.map((item: any) => item.slot));
    for (const [slot, state] of this.animNodes) {
      if (!keep.has(slot)) {
        if (state.timer) clearInterval(state.timer);
        state.root.remove();
        this.animNodes.delete(slot);
      }
    }
    list.forEach((item: any, index: number) => {
      const key = (item.frames || []).join('|');
      const shouldPlay = Boolean(item.playing) && (item.frames?.length || 0) > 1;
      const loop = item.loop !== false;
      const startOffset = Math.max(0, Number(item.startOffset) || 0);
      const motionSeq = Number(item.motionSeq || 0);
      let state = this.animNodes.get(item.slot);
      const created = !state || state.key !== key;
      if (created) {
        if (state) { if (state.timer) clearInterval(state.timer); state.root.remove(); }
        const root = el('div', 'kh-anim-layer');
        const imgs = (item.frames as string[]).map((file: string) => {
          const img = node('img', 'kh-anim-frame');
          img.alt = '';
          img.src = this.assetUrl(file);
          img.style.visibility = 'hidden';
          root.append(img);
          return img;
        });
        state = { root, key, imgs, frame: 0, timer: null, motionSeq: -1, playing: false, loop };
        this.animNodes.set(item.slot, state);
        this.animBox.append(root);
      }
      state.root.style.opacity = String(Number(item.alpha ?? 255) / 255);
      state.root.style.zIndex = String(index);
      // 同一动画且未收到新的 @setMotion 指令时保持连续循环播放，不随换行重头播放。
      const restart = created || state.motionSeq !== motionSeq || (shouldPlay && !state.playing);
      state.loop = loop;
      state.playing = shouldPlay;
      if (restart) {
        state.motionSeq = motionSeq;
        if (state.timer) { clearInterval(state.timer); state.timer = null; }
        state.frame = state.imgs.length ? (startOffset % state.imgs.length) : 0;
        if (shouldPlay) state.timer = setInterval(() => this.tickAnim(state!, loop), 1000 / 30);
      } else if (!shouldPlay && state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
      state.imgs.forEach((img, i) => { img.style.visibility = i === state!.frame ? 'visible' : 'hidden'; });
    });
  }

  private tickAnim(state: AnimState, loop: boolean) {
    if (this.destroyed || !state.imgs.length) {
      if (state.timer) clearInterval(state.timer);
      state.timer = null;
      return;
    }
    let next = state.frame + 1;
    if (next >= state.imgs.length) {
      if (!loop) {
        if (state.timer) clearInterval(state.timer);
        state.timer = null;
        return;
      }
      next = 0;
    }
    state.frame = next;
    state.imgs.forEach((img, i) => { img.style.visibility = i === next ? 'visible' : 'hidden'; });
  }

  private renderStands(line: any) {
    const stands = [...(line.stands || [])].sort((a, b) => a.order - b.order);
    const keep = new Set(stands.map((item: any) => item.slot));
    for (const [slot, nodeRef] of this.standNodes) {
      if (!keep.has(slot)) { nodeRef.root.remove(); this.standNodes.delete(slot); }
    }
    stands.forEach((stand: any) => {
      let ref = this.standNodes.get(stand.slot);
      const bodySrc = this.assetUrl(stand.body);
      const emotionSrc = this.assetUrl(stand.emotion);
      if (!ref || ref.bodySrc !== bodySrc || ref.emotionSrc !== emotionSrc) {
        const root = ref?.root || el('div', 'kh-stand');
        root.replaceChildren();
        const inner = el('div', 'kh-stand-canvas');
        const body = node('img', 'kh-stand-body');
        body.alt = '';
        body.src = bodySrc;
        const emotion = node('img', 'kh-stand-emotion');
        emotion.alt = '';
        if (emotionSrc) emotion.src = emotionSrc;
        emotion.hidden = !emotionSrc;
        inner.append(body, emotion);
        inner.style.left = `${-ORIGIN_X}px`;
        inner.style.top = `${-ORIGIN_Y}px`;
        root.append(inner);
        ref = { root, inner, body, emotion, bodySrc, emotionSrc, slot: stand.slot };
        this.standNodes.set(stand.slot, ref);
      }
      const r = stand.rect || { x: 940, y: 400, w: 120, h: 120 };
      ref.emotion.style.left = `${r.x}px`;
      ref.emotion.style.top = `${r.y}px`;
      ref.emotion.style.width = `${r.w}px`;
      ref.emotion.style.height = `${r.h}px`;
      ref.root.style.left = `${W / 2 + Number(stand.x || 0)}px`;
      ref.root.style.top = `${H / 2 - Number(stand.y || 0)}px`;
      ref.root.style.opacity = String(Number(stand.alpha ?? 1));
      ref.root.style.zIndex = String(10 + Number(stand.order || 0));
      ref.root.style.filter = `brightness(${Number(stand.dim ?? 1)})`;
      ref.inner.style.transform = `scale(${(Number(stand.scaleX ?? 1) * CHAR_SCALE).toFixed(4)}, ${(Number(stand.scaleY ?? 1) * CHAR_SCALE).toFixed(4)})`;
      if (ref.root.parentElement !== this.standBox) this.standBox.append(ref.root);
    });
  }

  private renderFace(line: any) {
    // 官方 @fv 使用 AdvCharacterSprite 在舞台 (x+160, y) 以 scale（默认0.7）显示完整立绘，而非小头像。
    const face = line.speakerFace;
    if (!face || !face.body) { this.faceBox.hidden = true; return; }
    const bodySrc = this.assetUrl(face.body);
    const emotionSrc = face.emotion ? this.assetUrl(face.emotion) : '';
    const key = `${bodySrc}|${emotionSrc}`;
    if (this.faceBox.dataset.key !== key || !this.faceBox.firstElementChild) {
      this.faceBox.dataset.key = key;
      const inner = el('div', 'kh-stand-canvas');
      const body = node('img', 'kh-stand-body');
      body.alt = '';
      body.src = bodySrc;
      inner.append(body);
      if (emotionSrc) {
        const emo = node('img', 'kh-stand-emotion');
        emo.alt = '';
        emo.src = emotionSrc;
        const r = face.rect || { x: 940, y: 400, w: 120, h: 120 };
        emo.style.left = `${r.x}px`; emo.style.top = `${r.y}px`; emo.style.width = `${r.w}px`; emo.style.height = `${r.h}px`;
        inner.append(emo);
      }
      inner.style.left = `${-ORIGIN_X}px`;
      inner.style.top = `${-ORIGIN_Y}px`;
      this.faceBox.replaceChildren(inner);
    }
    const inner = this.faceBox.firstElementChild as HTMLElement | null;
    if (inner) inner.style.transform = `scale(${((Number(face.scale ?? 0.7) || 0.7) * CHAR_SCALE).toFixed(4)})`;
    this.faceBox.style.left = `${W / 2 + Number(face.x || 0) + 160}px`;
    this.faceBox.style.top = `${H / 2 - Number(face.y || 0)}px`;
    this.faceBox.hidden = false;
  }

  fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error || '未知错误');
    this.text.textContent = `剧情加载或播放失败：${message}`;
    this.host.classList.add('kh-has-error');
    try { this.onError(error instanceof Error ? error : new Error(message)); } catch { /* Ignore. */ }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearAutoTimer();
    window.clearTimeout(this.titleTimer);
    for (const state of this.animNodes.values()) if (state.timer) clearInterval(state.timer);
    this.animNodes.clear();
    this.voiceAudio.pause();
    this.bgmAudio.pause();
    this.voiceAudio.removeAttribute('src');
    this.bgmAudio.removeAttribute('src');
    this.resizeObserver.disconnect();
    this.events.abort();
    this.toolbar.destroy();
    this.host.replaceChildren();
  }
}
