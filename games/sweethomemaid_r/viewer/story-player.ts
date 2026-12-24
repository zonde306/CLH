import { SpineModelRuntime, createRuntimeFromDescriptor, fetchModelDescriptor } from './spine-player.ts';

interface CastVisual {
  key: string;
  modelPath: string;
  runtime: SpineModelRuntime | null;
  loading: boolean;
  tracksSig: string;
  lastSeen: number;
  bornAt: number;
  gray: boolean;
  pos: number[];
  basePos: number[];
  scale: number;
  tracks: string[];
}

interface SequenceManifest {
  type: string;
  frames: string[];
  animations: Record<string, { keys: Array<{ idx: number; time?: number }> }>;
  defaultAnim?: string;
}

function makeEl<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export class SweetHomeMaidStoryPlayer {
  private host: HTMLElement;
  private options: any;
  private metadata: any;
  private root: HTMLDivElement;
  private stage: HTMLDivElement;
  private bgImg: HTMLImageElement;
  private lastExplicitBg = '';
  private bgToken = 0;
  private stillImg: HTMLImageElement;
  private stillCanvas: HTMLCanvasElement;
  private castsCanvas: HTMLCanvasElement;
  private overlay: HTMLDivElement;
  private flashEl: HTMLDivElement;
  private nameEl: HTMLDivElement;
  private textEl: HTMLDivElement;
  private voiceBtn: HTMLButtonElement;
  private badgeEl: HTMLDivElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private autoBtn: HTMLButtonElement;
  private range: HTMLInputElement;
  private counterEl: HTMLSpanElement;
  private statusLine: HTMLDivElement;

  private frames: any[] = [];
  private index = 0;
  private destroyed = false;
  private raf = 0;
  private lastTick = 0;
  private autoTimer = 0;
  private autoPlay = false;
  private muted = false;
  private bgmPath = '';
  private bgVoiceKey = '';
  private currentStillSig = '';
  private stillAnim = '';
  private currentStillManifest: SequenceManifest | null = null;
  private stillStart = 0;
  private stillImages: HTMLImageElement[] = [];

  private bgmAudio: HTMLAudioElement | null = null;
  private voiceAudio: HTMLAudioElement | null = null;
  private bgVoiceAudios: HTMLAudioElement[] = [];
  private mediaCache = new Map<string, Promise<string>>();
  private casts = new Map<string, CastVisual>();

  constructor(host: HTMLElement, options: any = {}, metadata: any = {}) {
    this.host = host;
    this.options = options;
    this.metadata = metadata || {};
    host.replaceChildren();

    this.root = makeEl('div', 'shm-reader');
    this.root.tabIndex = 0;
    this.stage = makeEl('div', 'shm-stage');

    this.bgImg = makeEl('img', 'shm-bg');
    this.bgImg.alt = '';
    this.bgImg.draggable = false;

    this.stillImg = makeEl('img', 'shm-still');
    this.stillImg.alt = '';
    this.stillImg.draggable = false;
    this.stillImg.hidden = true;

    this.stillCanvas = makeEl('canvas', 'shm-still-canvas');
    this.stillCanvas.hidden = true;

    this.castsCanvas = makeEl('canvas', 'shm-casts');
    this.badgeEl = makeEl('div', 'shm-badge', this.metadata.categoryLabel || '');
    this.overlay = makeEl('div', 'shm-curtain');
    this.flashEl = makeEl('div', 'shm-flash');

    const dialogue = makeEl('div', 'shm-dialogue');
    const nameRow = makeEl('div', 'shm-name-row');
    this.nameEl = makeEl('div', 'shm-name', '　');
    this.voiceBtn = makeEl('button', 'shm-voice-btn', '🔊 重播语音');
    this.voiceBtn.type = 'button';
    this.voiceBtn.title = '重播当前句语音';
    this.voiceBtn.addEventListener('click', e => { e.stopPropagation(); this.playVoice(); });
    nameRow.append(this.nameEl, this.voiceBtn);
    this.textEl = makeEl('div', 'shm-text');
    const hintEl = makeEl('span', 'shm-hint', '点击继续 ▾');
    dialogue.append(nameRow, this.textEl, hintEl);

    this.stage.append(this.bgImg, this.stillImg, this.stillCanvas, this.castsCanvas, this.overlay, this.flashEl, this.badgeEl, dialogue);
    this.stage.addEventListener('click', () => this.next());

    const bar = makeEl('div', 'shm-toolbar');
    this.prevBtn = makeEl('button', 'shm-btn', '上一句');
    this.nextBtn = makeEl('button', 'shm-btn shm-primary', '下一句');
    const restartBtn = makeEl('button', 'shm-btn', '从头');
    const replayBtn = makeEl('button', 'shm-btn', '重播语音');
    this.autoBtn = makeEl('button', 'shm-btn', '自动播放');
    const muteBtn = makeEl('button', 'shm-btn', '声音开');
    const hideCastsBtn = makeEl('button', 'shm-btn', '立绘开');
    const toEndBtn = makeEl('button', 'shm-btn', '跳至末尾');

    for (const btn of [this.prevBtn, this.nextBtn, restartBtn, replayBtn, this.autoBtn, muteBtn, hideCastsBtn, toEndBtn]) btn.type = 'button';
    this.prevBtn.addEventListener('click', () => this.prev());
    this.nextBtn.addEventListener('click', () => this.next());
    restartBtn.addEventListener('click', () => { this.stopAuto(); this.goTo(0, true); });
    replayBtn.addEventListener('click', () => this.playVoice());
    toEndBtn.addEventListener('click', () => { this.stopAuto(); this.goTo(Math.max(0, this.frames.length - 1)); });
    this.autoBtn.addEventListener('click', () => this.toggleAuto());
    muteBtn.addEventListener('click', () => {
      this.muted = !this.muted;
      muteBtn.textContent = this.muted ? '声音关' : '声音开';
      muteBtn.classList.toggle('shm-active', this.muted);
      if (this.muted) { this.stopVoice(); this.stopBgm(); }
      else { this.playVoice(); this.syncBgm(this.currentFrame()?.bgm || '', true); this.syncBgVoices(this.currentFrame()?.bgVoice || [], true); }
    });
    hideCastsBtn.addEventListener('click', () => {
      const hidden = this.castsCanvas.style.opacity === '0';
      this.castsCanvas.style.opacity = hidden ? '1' : '0';
      hideCastsBtn.textContent = hidden ? '立绘开' : '立绘关';
    });

    this.range = makeEl('input', 'shm-range');
    this.range.type = 'range';
    this.range.min = '0';
    this.range.value = '0';
    this.counterEl = makeEl('span', 'shm-counter', '0 / 0');
    this.range.addEventListener('input', () => {
      this.stopAuto();
      this.goTo(Number(this.range.value) || 0, true);
    });

    bar.append(this.prevBtn, this.nextBtn, restartBtn, replayBtn, this.autoBtn, muteBtn, hideCastsBtn, toEndBtn);
    const sliderRow = makeEl('div', 'shm-slider-row');
    sliderRow.append(this.range, this.counterEl);
    this.statusLine = makeEl('div', 'shm-status', '点击画面或按方向键推进剧情 · 空格/→ 下一句 · ← 上一句');

    this.root.append(this.stage, sliderRow, bar, this.statusLine);
    host.appendChild(this.root);

    this.root.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); this.next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.prev(); }
    });
    this.root.focus({ preventScroll: true });

    this.resizeCanvases();
    window.addEventListener('resize', this.onResize);
    this.lastTick = performance.now();
    this.raf = requestAnimationFrame(this.tick);
  }

  private onResize = () => this.resizeCanvases();

  private resizeCanvases() {
    const rect = this.stage.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(640, Math.min(1800, Math.round((rect.width || 1100) * dpr)));
    const h = Math.round(w * 9 / 16);
    if (this.castsCanvas.width !== w || this.castsCanvas.height !== h) {
      this.castsCanvas.width = w; this.castsCanvas.height = h;
      this.stillCanvas.width = w; this.stillCanvas.height = h;
    }
  }

  async load(data: any) {
    this.lastExplicitBg = '';
    this.frames = Array.isArray(data?.frames) ? data.frames : [];
    this.range.max = String(Math.max(0, this.frames.length - 1));
    if (!this.frames.length) {
      this.textEl.textContent = '该剧本暂无可显示的台词帧。';
      this.prevBtn.disabled = this.nextBtn.disabled = true;
      return;
    }
    await this.goTo(0, true);
  }

  fail(error: any) {
    this.textEl.textContent = error?.message || String(error || '剧情加载失败');
  }

  private currentFrame(): any { return this.frames[this.index]; }

  private urlForRel(rel: string): string {
    const clean = String(rel || '').replace(/^\/+/, '');
    if (typeof this.options.asset === 'function') return this.options.asset(clean);
    const root = (this.options.assetRoot || './').replace(/\/?$/, '/');
    return root + clean.split('/').map(encodeURIComponent).join('/');
  }

  private apiBase(): string {
    const root: string = this.options.assetRoot || '';
    return root.replace(/library\/$/, 'api/media-resolve');
  }

  private resolveMedia(kind: 'image' | 'audio' | 'model' | 'still', u: string, t?: string): Promise<string> {
    if (!u) return Promise.resolve('');
    const key = `${kind}:${u}:${t || ''}`;
    let p = this.mediaCache.get(key);
    if (!p) {
      const params = new URLSearchParams({ k: kind, u });
      if (t) params.set('t', t);
      p = fetch(`${this.apiBase()}?${params.toString()}`)
        .then(async res => {
          const json: any = await res.json().catch(() => ({}));
          if (!res.ok || !json.file) throw new Error(json.error || `资源不存在：${u}`);
          return json.file as string;
        });
      if (this.mediaCache.size > 4000) {
        const first = this.mediaCache.keys().next().value;
        if (first) this.mediaCache.delete(first);
      }
      this.mediaCache.set(key, p);
      p.catch(() => this.mediaCache.delete(key));
    }
    return p;
  }

  private loadBgImage(logical: string): Promise<HTMLImageElement> {
    return this.resolveMedia('image', logical).then(rel => new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('背景图加载失败'));
      img.src = this.urlForRel(rel);
    }));
  }

  async goTo(nextIndex: number, skipVoice = false) {
    if (this.destroyed || !this.frames.length) return;
    const target = Math.max(0, Math.min(this.frames.length - 1, nextIndex));
    const forward = target >= this.index;
    const jumped = Math.abs(target - this.index) > 1;
    this.index = target;
    const frame = this.currentFrame();

    this.nameEl.textContent = frame.name || '　';
    this.textEl.textContent = frame.text || '';
    this.range.value = String(this.index);
    this.counterEl.textContent = `${this.index + 1} / ${this.frames.length}`;
    this.prevBtn.disabled = this.index <= 0;
    this.nextBtn.disabled = this.index >= this.frames.length - 1;
    this.voiceBtn.hidden = !frame.voice;

    if (frame.bg) this.lastExplicitBg = frame.bg;
    const bgPath = frame.bg || this.lastExplicitBg || 'Adv/Bg/Bg_9999_01';
    const tok = ++this.bgToken;
    this.bgImg.style.visibility = 'visible';
    this.bgImg.style.opacity = frame.bg ? '1' : '0.72';
    this.loadBgImage(bgPath).then(img => {
      if (!this.destroyed && tok === this.bgToken) this.bgImg.src = img.src;
    }).catch(() => {});
    this.prefetchNext(target);

    this.syncStill(frame.still);

    this.overlay.style.opacity = (frame.screenBlack || frame.screenHidden) ? '1' : '0';
    if (frame.flash && forward) {
      this.flashEl.classList.remove('shm-flash-run');
      void this.flashEl.offsetWidth;
      this.flashEl.classList.add('shm-flash-run');
    }

    this.syncBgm(frame.bgm || '', false);
    this.syncBgVoices(frame.bgVoice || [], false);
    let seList: string[] = [];
    if (Array.isArray(frame.se)) seList = frame.se;
    else if (frame.se) seList = [frame.se];
    if (seList.length && forward && !jumped && !this.muted) {
      for (const se of seList) {
        this.resolveMedia('audio', se).then(rel => {
          if (this.destroyed || this.muted) return;
          const a = new Audio(this.urlForRel(rel));
          a.volume = 0.5;
          a.play().catch(() => {});
        }).catch(() => {});
      }
    }
    if (skipVoice) this.stopVoice();
    else this.playVoice();

    if (this.autoPlay) this.scheduleAutoAdvance();
  }

  private prefetchNext(fromIndex: number) {
    for (let i = fromIndex + 1; i <= Math.min(this.frames.length - 1, fromIndex + 3); i++) {
      const f = this.frames[i];
      if (f.bg) this.loadBgImage(f.bg).catch(() => {});
    }
  }

  private ensureCastVisual(c: any): CastVisual {
    const key = String(c.key || c.modelPath);
    let vis = this.casts.get(key);
    if (!vis || vis.modelPath !== c.modelPath) {
      if (vis) this.casts.delete(key);
      vis = { key, modelPath: c.modelPath, runtime: null, loading: false, tracksSig: '', lastSeen: performance.now(), bornAt: performance.now(), gray: false, pos: [0, 0], basePos: [0, -190], scale: 0.9, tracks: [] };
      this.casts.set(key, vis);
      this.loadCastRuntime(vis, c.modelPath);
    }
    vis.lastSeen = performance.now();
    vis.gray = Boolean(c.gray);
    vis.pos = c.pos || [0, 0];
    vis.basePos = c.basePos || [0, -190];
    vis.scale = c.scale || 0.9;
    vis.tracks = c.tracks || [];
    // Keep memory bounded (max 24 distinct slot models cached per reader).
    if (this.casts.size > 24) {
      let oldestKey = '';
      let oldestTime = Infinity;
      for (const [k, v] of this.casts) if (v.lastSeen < oldestTime) { oldestTime = v.lastSeen; oldestKey = k; }
      if (oldestKey && oldestKey !== key) this.casts.delete(oldestKey);
    }
    return vis;
  }

  private async loadCastRuntime(vis: CastVisual, modelPath: string) {
    if (vis.runtime || vis.loading) return;
    vis.loading = true;
    try {
      const { descriptor, assetRoot } = await fetchModelDescriptor({ modelPath, logicalPath: modelPath, file: '' }, this.options.assetRoot || './');
      const runtime = await createRuntimeFromDescriptor(descriptor, rel => `${assetRoot}${rel.split('/').map(encodeURIComponent).join('/')}`);
      if (this.destroyed) return;
      vis.runtime = runtime;
      vis.tracksSig = '';
      this.applyTracks(vis);
    } catch (err: any) {
      this.statusLine.textContent = `立绘加载失败：${err?.message || modelPath}`;
    } finally {
      vis.loading = false;
    }
  }

  private applyTracks(vis: CastVisual) {
    if (!vis.runtime) return;
    const sig = vis.tracks.join('\u0000');
    if (sig === vis.tracksSig) return;
    vis.tracksSig = sig;
    vis.runtime.setTracks(vis.tracks.map(t => t || ''), true);
  }

  private syncBgm(path: string, forceReload: boolean) {
    if (!forceReload && path === this.bgmPath) return;
    this.bgmPath = path;
    this.stopBgm();
    if (!path || this.muted) return;
    this.resolveMedia('audio', path).then(rel => {
      if (this.destroyed || this.bgmPath !== path || this.muted) return;
      const a = new Audio(this.urlForRel(rel));
      a.loop = true;
      a.volume = 0.32;
      this.bgmAudio = a;
      a.play().catch(() => {});
    }).catch(() => {});
  }

  private stopBgm() {
    if (this.bgmAudio) { this.bgmAudio.pause(); this.bgmAudio = null; }
  }

  private syncBgVoices(paths: string[], forceReload: boolean) {
    const key = paths.slice().sort().join('|');
    if (!forceReload && key === this.bgVoiceKey) return;
    this.bgVoiceKey = key;
    for (const a of this.bgVoiceAudios) a.pause();
    this.bgVoiceAudios = [];
    if (!paths.length || this.muted) return;
    for (const p of paths) {
      this.resolveMedia('audio', p).then(rel => {
        if (this.destroyed || this.muted || this.bgVoiceKey !== key) return;
        const a = new Audio(this.urlForRel(rel));
        a.loop = true;
        a.volume = 0.22;
        this.bgVoiceAudios.push(a);
        a.play().catch(() => {});
      }).catch(() => {});
    }
  }

  private stopVoice() {
    if (this.voiceAudio) { this.voiceAudio.pause(); this.voiceAudio = null; }
  }

  private playVoice() {
    const frame = this.currentFrame();
    if (!frame?.voice || this.muted) { if (!frame?.voice) this.stopVoice(); return; }
    const path = frame.voice;
    this.stopVoice();
    this.resolveMedia('audio', path).then(rel => {
      if (this.destroyed || this.muted) return;
      if (this.currentFrame()?.voice !== path) return;
      const a = new Audio(this.urlForRel(rel));
      a.volume = 1;
      this.voiceAudio = a;
      a.addEventListener('ended', () => {
        if (this.autoPlay && this.voiceAudio === a && !this.destroyed) this.scheduleAutoAdvance(450);
      });
      a.play().catch(() => { if (this.autoPlay) this.scheduleAutoAdvance(); });
    }).catch(() => {});
  }

  private toggleAuto() {
    this.autoPlay = !this.autoPlay;
    this.autoBtn.classList.toggle('shm-active', this.autoPlay);
    this.autoBtn.textContent = this.autoPlay ? '停止自动' : '自动播放';
    if (this.autoPlay) this.scheduleAutoAdvance();
    else this.clearAutoTimer();
  }

  private stopAuto() {
    if (!this.autoPlay) return;
    this.autoPlay = false;
    this.autoBtn.classList.remove('shm-active');
    this.autoBtn.textContent = '自动播放';
    this.clearAutoTimer();
  }

  private clearAutoTimer() { if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = 0; } }

  private scheduleAutoAdvance(delayMs?: number) {
    this.clearAutoTimer();
    if (!this.autoPlay || this.destroyed) return;
    const frame = this.currentFrame();
    if (!frame || this.index >= this.frames.length - 1) { this.stopAuto(); return; }
    let wait = delayMs;
    if (wait === undefined) {
      const hasVoice = Boolean(frame.voice && !this.muted);
      wait = hasVoice ? 9000 : Math.max(1800, 900 + String(frame.text || '').length * 95);
    }
    this.autoTimer = window.setTimeout(() => {
      if (!this.destroyed && this.autoPlay) this.next();
    }, wait);
  }

  next() {
    this.clearAutoTimer();
    if (this.index < this.frames.length - 1) this.goTo(this.index + 1);
    else this.stopAuto();
  }

  prev() {
    this.clearAutoTimer();
    if (this.index > 0) this.goTo(this.index - 1, true);
  }

  private syncStill(still: any) {
    const sig = still ? `${still.path}|${still.type}|${still.anim || ''}` : '';
    this.stillAnim = still?.anim || '';
    if (sig === this.currentStillSig) return;
    this.currentStillSig = sig;
    this.currentStillManifest = null;
    this.stillImages = [];

    if (!still?.path) {
      this.stillImg.hidden = true;
      this.stillCanvas.hidden = true;
      return;
    }

    this.resolveMedia('still', still.path, still.type || 'Image').then(async rel => {
      if (this.destroyed || this.currentStillSig !== sig) return;
      const cleanRoot = (this.options.assetRoot || './').replace(/\/?$/, '/');
      const manifestUrl = `${cleanRoot}${rel.split('/').map(encodeURIComponent).join('/')}`;
      const res = await fetch(manifestUrl);
      if (!res.ok) throw new Error('Still 清单读取失败');
      const manifest: SequenceManifest = await res.json();
      if (this.destroyed || this.currentStillSig !== sig) return;
      if (manifest.type === 'image') {
        const frameRel = manifest.frames?.[0];
        if (!frameRel) return;
        this.stillImg.src = `${cleanRoot}${frameRel.split('/').map(encodeURIComponent).join('/')}`;
        this.stillImg.hidden = false;
        this.stillCanvas.hidden = true;
        return;
      }
      this.currentStillManifest = manifest;
      this.stillStart = performance.now();
      const urls = (manifest.frames || []).map(fr => `${cleanRoot}${fr.split('/').map(encodeURIComponent).join('/')}`);
      const loaded = await Promise.all(urls.map(u => new Promise<HTMLImageElement | null>(resolve => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => resolve(null);
        im.src = u;
      })));
      if (this.destroyed || this.currentStillSig !== sig) return;
      this.stillImages = loaded.filter(Boolean) as HTMLImageElement[];
      this.stillCanvas.hidden = false;
      this.stillImg.hidden = true;
    }).catch((err: any) => {
      if (this.currentStillSig === sig) this.statusLine.textContent = `CG 加载失败：${err?.message || ''}`;
    });
  }

  private currentStillFrameIndex(): number {
    const m = this.currentStillManifest;
    if (!m || !m.animations) return 0;
    const anim = m.animations[this.stillAnim] || m.animations[m.defaultAnim || ''] || m.animations[Object.keys(m.animations)[0]];
    const keys = anim?.keys || [];
    if (!keys.length) return 0;
    if (keys.length === 1) return keys[0].idx || 0;
    const elapsed = (performance.now() - this.stillStart) / 1000;
    let prev = -1;
    const times = keys.map((k, i) => {
      const raw = typeof k.time === 'number' ? k.time : i * 0.03;
      const t = raw > prev ? raw : prev + 0.025;
      prev = t;
      return t;
    });
    const cycle = Math.max(times[times.length - 1] + 0.033, 0.1);
    const pos = elapsed % cycle;
    let idx = keys[0].idx || 0;
    for (let i = 0; i < keys.length; i++) if (times[i] <= pos) idx = keys[i].idx || 0;
    return idx;
  }

  private drawStillFrame() {
    const canvas = this.stillCanvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const idx = this.currentStillFrameIndex();
    const img = this.stillImages[idx] || this.stillImages[0];
    if (!img) return;
    const scale = Math.min(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
    ctx.drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  }

  private tick = (now: number) => {
    if (this.destroyed) return;
    const dt = Math.min(0.1, Math.max(0, (now - this.lastTick) / 1000));
    this.lastTick = now;
    this.resizeCanvases();

    if (!this.stillCanvas.hidden && this.currentStillManifest) this.drawStillFrame();

    const ctx = this.castsCanvas.getContext('2d');
    if (ctx) {
      const w = this.castsCanvas.width, h = this.castsCanvas.height;
      ctx.clearRect(0, 0, w, h);
      const list = (this.currentFrame()?.casts || []) as any[];
      const ordered = list.map(c => this.ensureCastVisual(c));
      for (const vis of ordered) {
        if (!vis.runtime) continue;
        this.applyTracks(vis);
        vis.runtime.advance(dt);
        // Spine root bone scale is 0.5 and vis.scale already includes official horizontalCastScale (0.9).
        // Positions are Cocos Y-up offsets from screen centre; pixi runtime worldY is Y-down.
        const k = 0.5 * Math.max(0.2, Math.min(3, vis.scale || 0.9)) * (h / 750);
        const pos = vis.pos || [0, 0];
        const bp = vis.basePos || [0, 0];
        const ox = (667 + pos[0] + (bp[0] || 0)) * (w / 1334);
        const oy = (375 - (pos[1] + (bp[1] || 0))) * (h / 750);
        const fadeIn = vis.bornAt ? Math.min(1, (now - vis.bornAt) / 220) : 1;
        vis.bornAt = vis.bornAt || 0;
        const grayFilter = vis.gray ? 'grayscale(0.82) brightness(0.88)' : 'none';
        ctx.save();
        ctx.globalAlpha = fadeIn;
        vis.runtime.draw(ctx, ox, oy, k, grayFilter);
        ctx.restore();
      }
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  destroy() {
    this.destroyed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.clearAutoTimer();
    window.removeEventListener('resize', this.onResize);
    this.stopVoice();
    this.stopBgm();
    for (const a of this.bgVoiceAudios) a.pause();
    this.casts.clear();
    this.host.replaceChildren();
  }
}
