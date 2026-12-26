import * as PIXI from 'pixi.js';
import { PixiFactory, WorldClock } from '@md5crypt/dragonbones-pixi';
import type { AnyMap } from '../src/source.ts';

const factory = PixiFactory.factory;
function tokenStale(a: number, b: number): boolean { return a !== b; }
export function apiBaseFromAssetRoot(assetRoot: string): string { return assetRoot.replace(/library\/?$/, 'api/'); }
export function libraryFileUrl(assetRoot: string, file: string): string {
  const clean = file.startsWith('library/') ? file.slice('library/'.length) : file;
  return assetRoot + clean.split('/').map(encodeURIComponent).join('/');
}

const resolveCache = new Map<string, Promise<AnyMap>>();
export function resolveMediaUrl(assetRoot: string, kind: string, u: string): Promise<AnyMap> {
  const key = `${assetRoot}|${kind}|${u}`;
  let p = resolveCache.get(key);
  if (!p) {
    p = fetch(`${apiBaseFromAssetRoot(assetRoot)}media-resolve?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`)
      .then(async r => {
        const data = await r.json();
        if (!r.ok) throw new Error(data?.error || `资源读取失败（HTTP ${r.status}）`);
        return data as AnyMap;
      });
    p.catch(() => setTimeout(() => resolveCache.delete(key), 5000));
    resolveCache.set(key, p);
  }
  return p;
}

function loadBaseTexture(url: string): Promise<PIXI.BaseTexture> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const bt = new PIXI.BaseTexture(img, { scaleMode: PIXI.SCALE_MODES.LINEAR });
      bt.update();
      resolve(bt);
    };
    img.onerror = () => reject(new Error('模型贴图加载失败。'));
    img.src = url;
  });
}

interface ModelAsset {
  dbKey: string; taKey: string; baseTexture: PIXI.BaseTexture;
  animations: string[]; armature: string; refs: number; lastUsed: number;
}
const modelCache = new Map<string, ModelAsset>();
const MAX_MODEL_CACHE = 6;

function evictModels(): void {
  while (modelCache.size > MAX_MODEL_CACHE) {
    let oldestKey = '', oldestTime = Infinity;
    for (const [k, m] of modelCache) {
      if (m.refs <= 0 && m.lastUsed < oldestTime) { oldestTime = m.lastUsed; oldestKey = k; }
    }
    if (!oldestKey) break;
    const m = modelCache.get(oldestKey)!;
    try { factory.removeTextureAtlasData(m.taKey); } catch { /* ignore */ }
    try { factory.removeDragonBonesData(m.dbKey); } catch { /* ignore */ }
    try { m.baseTexture.destroy(); } catch { /* ignore */ }
    modelCache.delete(oldestKey);
  }
}

async function acquireModelAsset(modelRef: string, assetRoot: string): Promise<ModelAsset> {
  const hit = modelCache.get(modelRef);
  if (hit) { hit.refs++; hit.lastUsed = Date.now(); return hit; }
  const res = await resolveMediaUrl(assetRoot, 'model', modelRef);
  const skeUrl = libraryFileUrl(assetRoot, res.ske || res.file);
  const atlasUrl = libraryFileUrl(assetRoot, res.atlas);
  const pngUrl = libraryFileUrl(assetRoot, (res.pages && res.pages[0]) || '');
  const dbKey = modelRef, taKey = `${modelRef}:tex`;
  const [buf, texJson, baseTexture] = await Promise.all([
    fetch(skeUrl).then(async r => { if (!r.ok) throw new Error(`骨骼文件读取失败（${r.status}）`); return r.arrayBuffer(); }),
    fetch(atlasUrl).then(async r => { if (!r.ok) throw new Error(`贴图集描述读取失败（${r.status}）`); return r.json() as Promise<AnyMap>; }),
    loadBaseTexture(pngUrl),
  ]);
  const bytes = new Uint8Array(buf, 0, 4);
  const isBin = bytes[0] === 0x44 && bytes[1] === 0x42 && bytes[2] === 0x44 && bytes[3] === 0x54;
  const skeRaw: ArrayBuffer | AnyMap = isBin ? buf : (JSON.parse(new TextDecoder().decode(buf)) as AnyMap);
  if (!factory.getDragonBonesData(dbKey)) factory.parseDragonBonesData(skeRaw, dbKey);
  if (!factory.getTextureAtlasData(taKey)) factory.parseTextureAtlasData(texJson, baseTexture, taKey);
  const asset: ModelAsset = {
    dbKey, taKey, baseTexture, animations: (res.animations as string[]) || [],
    armature: String(res.armature || 'armatureName'), refs: 1, lastUsed: Date.now(),
  };
  modelCache.set(modelRef, asset);
  evictModels();
  return asset;
}

const BGM_CHOICES = [
  { id: '', label: '关闭 BGM' },
  { id: 'bgm_zc', label: '通常 BGM（bgm_zc）' },
  { id: 'bgm01', label: '剧情 BGM（bgm01）' },
  { id: 'bgm_gj', label: '戦闘 BGM（bgm_gj）' },
  { id: 'bgm_battle', label: 'Boss BGM（bgm_battle）' },
  { id: 'bgm_zhaocha', label: '召喚 BGM（bgm_zhaocha）' },
];

export class Player {
  host: HTMLElement;
  rootEl: HTMLDivElement;
  bgEl: HTMLImageElement;
  canvasBox: HTMLDivElement;
  uiEl: HTMLDivElement;
  subtitleEl: HTMLDivElement;
  speakerEl: HTMLDivElement;
  controlsEl: HTMLDivElement;
  app: PIXI.Application | null = null;
  clock: WorldClock;
  disp: AnyMap = null;
  model: AnyMap = {};
  options: AnyMap = {};
  assetRoot = '';
  allAnims: string[] = [];
  rafId = 0;
  lastTick = 0;
  resizeObs: ResizeObserver | null = null;
  destroyed = false;
  cleaned = false;
  voiceAudio: HTMLAudioElement;
  bgmAudio: HTMLAudioElement;
  voiceEnabled = true;
  autoAdvance = true;
  manualAnim = false;
  lineIdx = 0;
  effectInGroup = 1;
  watchdog = 0;
  completeHandler: AnyMap = null;
  bgmSelect: HTMLSelectElement | null = null;
  bgToken = 0;
  videoEl: HTMLVideoElement | null = null;
  videoCover: HTMLDivElement | null = null;
  videoStatusEl: HTMLElement | null = null;
  videoPlayBtn: HTMLButtonElement | null = null;
  wantAutoPlay = false;
  playBtn: HTMLButtonElement | null = null;
  voiceBtn: HTMLButtonElement | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.clock = new WorldClock();
    this.voiceAudio = new Audio();
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.25;
    this.rootEl = document.createElement('div');
    this.rootEl.className = 'sc-player-root';
    this.bgEl = document.createElement('img');
    this.bgEl.className = 'sc-bg';
    this.bgEl.alt = '';
    this.bgEl.style.display = 'none';
    const shade = document.createElement('div');
    shade.className = 'sc-shade';
    this.canvasBox = document.createElement('div');
    this.canvasBox.className = 'sc-canvas-box';
    this.uiEl = document.createElement('div');
    this.uiEl.className = 'sc-stage-ui';
    this.uiEl.hidden = true;
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'sc-speaker';
    this.subtitleEl = document.createElement('div');
    this.subtitleEl.className = 'sc-subtitle';
    const subBox = document.createElement('div');
    subBox.className = 'sc-sub-box';
    subBox.append(this.speakerEl, this.subtitleEl);
    this.controlsEl = document.createElement('div');
    this.controlsEl.className = 'sc-controls';
    this.uiEl.append(subBox, this.controlsEl);
    this.rootEl.append(this.bgEl, shade, this.canvasBox, this.uiEl);
    host.replaceChildren(this.rootEl);
    this.rootEl.addEventListener('click', e => {
      if (this.videoEl) return;
      if ((e.target as HTMLElement).closest('.sc-controls, .sc-sub-box')) return;
      if (this.disp) this.touchNext();
    });
  }

  ensureApp(): void {
    if (this.app) return;
    const w = Math.max(320, this.canvasBox.clientWidth || this.host.clientWidth || 800);
    const h = Math.max(240, this.canvasBox.clientHeight || this.host.clientHeight || 500);
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, autoStart: false, sharedTicker: false, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true, powerPreference: 'high-performance',
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'sc-canvas';
    this.canvasBox.append(view);
    this.lastTick = performance.now();
    const loop = (now: number) => {
      if (this.destroyed || !this.app) return;
      const dt = Math.min(0.08, Math.max(0.001, (now - this.lastTick) / 1000));
      this.lastTick = now;
      this.clock.advanceTime(dt);
      this.app.render();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.canvasBox);
  }

  resize(): void {
    if (!this.app || this.destroyed) return;
    const w = Math.max(240, this.canvasBox.clientWidth || this.host.clientWidth || 800);
    const h = Math.max(180, this.canvasBox.clientHeight || this.host.clientHeight || 500);
    this.app.renderer.resize(w, h);
    this.fitDisplay();
  }

  fitDisplay(): void {
    if (!this.disp || !this.app) return;
    const w = this.app.screen.width || this.canvasBox.clientWidth || 800;
    const h = this.app.screen.height || this.canvasBox.clientHeight || 500;
    try {
      let b = this.disp.getLocalBounds();
      if (!isFinite(b.width) || !isFinite(b.height) || b.width < 1 || b.height < 1) b = this.disp.getBounds();
      if (!isFinite(b.width) || b.width < 1) return;
      const isScene = this.uiEl && !this.uiEl.hidden;
      const availH = isScene ? h * 0.86 : h * 0.94;
      const s = Math.min((w * 0.94) / b.width, availH / b.height);
      this.disp.scale.set(s, s);
      this.disp.position.set(w / 2 - (b.x + b.width / 2) * s, (isScene ? h * 0.46 : h / 2) - (b.y + b.height / 2) * s);
    } catch { /* bounds unavailable */ }
  }

  loadVideoMode(model: AnyMap): void {
    this.uiEl.hidden = true;
    this.canvasBox.style.display = 'none';
    this.bgEl.style.display = 'none';
    this.model = model;
    const video = document.createElement('video');
    video.className = 'sc-video';
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    this.videoEl = video;
    const cover = document.createElement('div');
    cover.className = 'sc-video-cover';
    const box = document.createElement('div');
    box.className = 'sc-video-cover-box';
    const title = document.createElement('div');
    title.className = 'sc-video-title';
    title.textContent = String(model.label || 'MP4 视频鉴赏');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-video-play-btn';
    btn.dataset.testid = 'sc-video-play';
    btn.textContent = '▶ 播放视频';
    const status = document.createElement('div');
    status.className = 'sc-video-status';
    status.textContent = '正在准备视频资源…';
    box.append(title, btn, status);
    cover.append(box);
    this.rootEl.append(video, cover);
    this.videoCover = cover;
    this.videoStatusEl = status;
    this.videoPlayBtn = btn;
    video.addEventListener('play', () => { if (this.videoCover) this.videoCover.style.display = 'none'; });
    video.addEventListener('pause', () => {
      if (!this.destroyed && video.readyState >= 1 && this.videoCover) {
        this.videoCover.style.display = '';
        btn.textContent = video.ended ? '↻ 重新播放' : '▶ 继续播放';
      }
    });
    video.addEventListener('error', () => { if (!this.destroyed && status) status.textContent = '视频解码失败或文件尚未就绪。'; });
    cover.addEventListener('click', e => {
      e.stopPropagation();
      this.wantAutoPlay = true;
      if (this.videoStatusEl) this.videoStatusEl.textContent = '正在准备视频，完成后自动播放…';
      void this.ensureVideoLoaded(true);
    });
    const posterKey = model.poster || model.bg || '';
    if (posterKey) {
      resolveMediaUrl(this.assetRoot, 'image', String(posterKey)).then(res => {
        if (!this.destroyed && this.videoEl === video) video.poster = libraryFileUrl(this.assetRoot, res.file);
      }).catch(() => {});
    }
    void this.ensureVideoLoaded(false);
  }

  async ensureVideoLoaded(autoplay: boolean): Promise<void> {
    const video = this.videoEl;
    if (!video) return;
    const key = String(this.model.video || '');
    if (autoplay) this.wantAutoPlay = true;
    try {
      if (video.dataset.scReady !== '1') {
        if (this.videoStatusEl) this.videoStatusEl.textContent = '正在从 CDN 拉取 MP4（点击画面可在完成后自动播放）…';
        const res = await resolveMediaUrl(this.assetRoot, 'video', key);
        if (this.destroyed || this.videoEl !== video) return;
        video.src = libraryFileUrl(this.assetRoot, res.file);
        video.dataset.scReady = '1';
        video.load();
      }
      if (this.videoStatusEl) this.videoStatusEl.textContent = this.wantAutoPlay ? '正在播放…' : '视频已就绪（点击按钮或画面播放）';
      if (this.videoPlayBtn) this.videoPlayBtn.disabled = false;
      if (this.wantAutoPlay || autoplay) {
        this.wantAutoPlay = false;
        if (video.ended) video.currentTime = 0;
        await video.play().catch(() => {
          if (this.videoStatusEl) this.videoStatusEl.textContent = '点击上方「▶ 播放视频」按钮以带声音播放';
        });
      }
    } catch (err) {
      if (this.destroyed || this.videoEl !== video) return;
      if (this.videoPlayBtn) this.videoPlayBtn.disabled = false;
      if (this.videoStatusEl) this.videoStatusEl.textContent = `视频拉取失败：${err instanceof Error ? err.message : String(err)}（点击按钮重试）`;
    }
  }

  async load(model: AnyMap, options: AnyMap = {}): Promise<void> {
    this.destroy();
    this.destroyed = false;
    this.cleaned = false;
    this.videoEl = null;
    this.videoCover = null;
    this.videoStatusEl = null;
    this.videoPlayBtn = null;
    this.wantAutoPlay = false;
    this.canvasBox.style.display = '';
    if (!this.rootEl.isConnected) this.host.replaceChildren(this.rootEl);
    this.model = model || {};
    this.options = options || {};
    this.assetRoot = String(options.assetRoot || '').replace(/\/?$/, '/');
    if (model.kind === 'video' || (model.video && !model.modelRef)) { this.loadVideoMode(model); return; }

    const modelRef = String(model.modelRef || (typeof model.model === 'string' ? model.model : '') || '');
    if (!modelRef) throw new Error('该条目缺少骨骼模型标识。');
    const asset = await acquireModelAsset(modelRef, this.assetRoot);
    if (this.destroyed) return;
    this.ensureApp();
    const preferredArmature = asset.armature || model.armature || 'armatureName';
    let disp = factory.buildArmatureDisplay(preferredArmature, {
      dragonBonesName: asset.dbKey, textureAtlasName: asset.taKey, clock: this.clock, throwOnError: false,
    });
    if (!disp) {
      const dbData = factory.getDragonBonesData(asset.dbKey) as { armatures?: { [key: string]: { name?: string } } } | undefined;
      const armMap = dbData?.armatures || {};
      const fallbackName = Array.isArray(armMap) ? (armMap[0]?.name || 'armatureName') : (Object.keys(armMap)[0] || 'armatureName');
      disp = factory.buildArmatureDisplay(fallbackName, {
        dragonBonesName: asset.dbKey, textureAtlasName: asset.taKey, clock: this.clock, throwOnError: true,
      });
    }
    this.disp = disp;
    disp.name = modelRef;
    this.app!.stage.addChild(disp);
    const runtimeAnims: string[] = Array.isArray(disp.animation?.animationNames) ? disp.animation.animationNames.slice() : [];
    const modelAnims: string[] = Array.isArray(model.animations) && model.animations.length ? model.animations : asset.animations;
    this.allAnims = (modelAnims.length ? modelAnims : runtimeAnims).filter((n: string) => runtimeAnims.includes(n));
    if (!this.allAnims.length) this.allAnims = runtimeAnims;

    const bgLocal = model.bg || model.bgFile || model.portraitBg || '';
    const bgToken = ++this.bgToken;
    if (bgLocal) {
      resolveMediaUrl(this.assetRoot, 'image', String(bgLocal)).then(res => {
        if (this.destroyed || tokenStale(bgToken, this.bgToken)) return;
        this.bgEl.src = libraryFileUrl(this.assetRoot, res.file);
        this.bgEl.style.display = '';
      }).catch(() => { this.bgEl.style.display = 'none'; });
    } else { this.bgEl.style.display = 'none'; }

    const lines = Array.isArray(model.lines) ? model.lines : [];
    if (model.kind === 'portrait' || model.kind === 'motion') {
      this.uiEl.hidden = true; this.manualAnim = true;
      this.playLoop(options.animation || model.defaultAnimation || this.allAnims[0] || '');
    } else if (lines.length || model.effectCnt) {
      this.uiEl.hidden = false; this.buildControls();
      this.lineIdx = 0; this.effectInGroup = 1; this.autoAdvance = true; this.manualAnim = false;
      this.startScene();
    } else {
      this.uiEl.hidden = false; this.buildControls(false); this.manualAnim = true;
      this.playLoop(options.animation || model.defaultAnimation || this.allAnims[0] || '');
    }
    this.clock.advanceTime(0.03);
    this.app.render();
    setTimeout(() => { if (!this.destroyed) { this.fitDisplay(); this.app?.render(); } }, 120);
  }

  playLoop(name: string): void {
    if (!this.disp) return;
    const target = this.allAnims.includes(name) ? name : (this.allAnims[0] || name);
    if (!target) return;
    try { this.disp.animation.play(target, 0); this.clock.advanceTime(0.016); this.app?.render(); } catch { /* ignore */ }
  }
  playOnce(name: string): void {
    if (!this.disp) return;
    const target = this.allAnims.includes(name) ? name : (this.allAnims[0] || name);
    if (!target) return;
    try { this.disp.animation.play(target, 1); this.clock.advanceTime(0.016); this.app?.render(); } catch { /* ignore */ }
  }

  buildControls(full = true): void {
    this.controlsEl.replaceChildren();
    const btn = (label: string, title: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'sc-ctrl-btn'; b.textContent = label; b.title = title;
      b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
      this.controlsEl.append(b);
      return b;
    };
    if (full) {
      btn('⏮ 上句', '上一句台词', () => this.stepLine(-1));
      btn('⏭ 下句', '下一句台词', () => this.stepLine(1));
      btn('🖱 触摸', '触发下一个触摸动作', () => this.touchNext());
      this.playBtn = btn(this.autoAdvance ? '⏸ 暂停连播' : '▶ 剧情连播', '切换自动剧情连播', () => {
        this.autoAdvance = !this.autoAdvance;
        this.manualAnim = !this.autoAdvance;
        if (this.playBtn) this.playBtn.textContent = this.autoAdvance ? '⏸ 暂停连播' : '▶ 剧情连播';
        if (this.autoAdvance) this.startScene();
      });
      this.voiceBtn = btn(this.voiceEnabled ? '🔊 语音开' : '🔇 语音关', '开关语音', () => {
        this.voiceEnabled = !this.voiceEnabled;
        if (!this.voiceEnabled) this.voiceAudio.pause();
        if (this.voiceBtn) this.voiceBtn.textContent = this.voiceEnabled ? '🔊 语音开' : '🔇 语音关';
      });
    }
    const bgmLabel = document.createElement('span');
    bgmLabel.className = 'sc-bgm-label'; bgmLabel.textContent = 'BGM';
    this.bgmSelect = document.createElement('select');
    this.bgmSelect.className = 'sc-bgm-select';
    for (const b of BGM_CHOICES) {
      const opt = document.createElement('option');
      opt.value = b.id; opt.textContent = b.label;
      this.bgmSelect.append(opt);
    }
    this.bgmSelect.addEventListener('change', e => { e.stopPropagation(); this.setBgm(this.bgmSelect?.value || ''); });
    bgmLabel.append(this.bgmSelect);
    this.controlsEl.append(bgmLabel);
  }

  async setBgm(trackId: string): Promise<void> {
    if (!trackId) { this.bgmAudio.pause(); return; }
    try {
      const res = await resolveMediaUrl(this.assetRoot, 'audio', trackId);
      if (this.destroyed || this.bgmSelect?.value !== trackId) return;
      this.bgmAudio.src = libraryFileUrl(this.assetRoot, res.file);
      await this.bgmAudio.play().catch(() => {});
    } catch { /* ignore */ }
  }

  lines(): AnyMap[] { return Array.isArray(this.model.lines) ? this.model.lines : []; }

  computeSceneAnimation(): string {
    const lines = this.lines();
    const effectCnt = Number(this.model.effectCnt) || 0;
    const anims = this.allAnims;
    const offset = effectCnt >= lines.length && lines.length > 0 ? Math.floor(effectCnt / lines.length) : 0;
    let cand = effectCnt <= 1 ? 'effect' : `effect${this.effectInGroup + offset * this.lineIdx}`;
    if (anims.includes(cand)) return cand;
    const effectAnims = anims.filter(a => /^effect\d+$/i.test(a));
    if (effectAnims.length) {
      const idx = ((this.effectInGroup + offset * this.lineIdx - 1) % effectAnims.length + effectAnims.length) % effectAnims.length;
      return effectAnims[idx];
    }
    return anims.includes('stand') ? 'stand' : (anims[0] || 'stand');
  }

  clearSceneTimers(): void {
    clearTimeout(this.watchdog);
    this.watchdog = 0;
    if (this.disp && this.completeHandler) {
      try { this.disp.removeDBEventListener('complete', this.completeHandler, this); } catch { /* ignore */ }
    }
    this.completeHandler = null;
  }

  renderLineText(): void {
    const cur = this.lines()[this.lineIdx];
    this.speakerEl.textContent = String(this.model.heroName || this.model.title || this.model.label || '');
    this.subtitleEl.textContent = cur?.text ? String(cur.text) : String(this.model.label || '');
  }

  playCurrentVoice(): void {
    const cur = this.lines()[this.lineIdx];
    this.voiceAudio.pause();
    if (!this.voiceEnabled || !cur?.voice) return;
    resolveMediaUrl(this.assetRoot, 'audio', String(cur.voice)).then(res => {
      if (this.destroyed || !this.voiceEnabled) return;
      this.voiceAudio.src = libraryFileUrl(this.assetRoot, res.file);
      this.voiceAudio.currentTime = 0;
      this.voiceAudio.play().catch(() => {});
    }).catch(() => {});
  }

  startScene(): void {
    if (this.destroyed || !this.disp) return;
    this.clearSceneTimers();
    this.renderLineText();
    const animName = this.computeSceneAnimation();
    const effectAnims = this.allAnims.filter(a => /^effect\d+$/i.test(a));
    const isLoopOnly = !/^effect/i.test(animName) || (effectAnims.length === 0 && animName !== 'effect');
    if (isLoopOnly) this.playLoop(animName); else this.playOnce(animName);
    this.completeHandler = () => {
      if (this.destroyed || !this.autoAdvance || this.manualAnim) return;
      this.advanceEffect();
    };
    try { this.disp.addDBEventListener('complete', this.completeHandler, this); } catch { this.completeHandler = null; }
    this.playCurrentVoice();
    this.watchdog = window.setTimeout(() => {
      if (!this.destroyed && this.autoAdvance && !this.manualAnim) this.advanceEffect();
    }, isLoopOnly ? 8000 : 7500);
  }

  advanceEffect(): void {
    this.clearSceneTimers();
    const lines = this.lines();
    const effectCnt = Number(this.model.effectCnt) || 1;
    const offset = lines.length > 0 && effectCnt >= lines.length ? Math.floor(effectCnt / lines.length) : 1;
    this.effectInGroup += 1;
    if (this.effectInGroup > Math.max(1, offset)) {
      this.effectInGroup = 1;
      if (lines.length) this.lineIdx = (this.lineIdx + 1) % lines.length;
    }
    this.startScene();
  }

  touchNext(): void {
    if (this.manualAnim || this.uiEl.hidden) {
      if (!this.allAnims.length) return;
      const cur = String(this.disp?.animation?.lastPlayedAnimatable?.name || '');
      const idx = this.allAnims.indexOf(cur);
      this.setAnimation(this.allAnims[(idx + 1) % this.allAnims.length]);
      return;
    }
    this.advanceEffect();
  }

  stepLine(delta: number): void {
    const lines = this.lines();
    this.clearSceneTimers();
    if (!lines.length) {
      if (this.allAnims.length) {
        const cur = String(this.disp?.animation?.lastPlayedAnimatable?.name || '');
        const idx = this.allAnims.indexOf(cur);
        this.setAnimation(this.allAnims[(Math.max(0, idx) + delta + this.allAnims.length) % this.allAnims.length]);
      }
      return;
    }
    this.lineIdx = (this.lineIdx + delta + lines.length) % lines.length;
    this.effectInGroup = 1; this.autoAdvance = true; this.manualAnim = false;
    if (this.playBtn) this.playBtn.textContent = '⏸ 暂停连播';
    this.startScene();
  }

  setAnimation(name: string): void {
    if (!name || this.destroyed || !this.disp) return;
    this.clearSceneTimers();
    this.manualAnim = true; this.autoAdvance = false;
    if (this.playBtn) this.playBtn.textContent = '▶ 剧情连播';
    this.voiceAudio.pause();
    this.playLoop(name);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.cleaned) return;
    this.cleaned = true;
    cancelAnimationFrame(this.rafId);
    this.clearSceneTimers();
    try { this.voiceAudio.pause(); this.voiceAudio.removeAttribute('src'); } catch { /* ignore */ }
    try { this.bgmAudio.pause(); this.bgmAudio.removeAttribute('src'); } catch { /* ignore */ }
    if (this.videoEl) {
      try { this.videoEl.pause(); this.videoEl.removeAttribute('src'); this.videoEl.load(); } catch { /* ignore */ }
      this.videoEl.remove();
    }
    this.videoCover?.remove();
    this.videoCover = null; this.videoStatusEl = null; this.videoPlayBtn = null;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    if (this.disp) {
      try { this.disp.removeFromParent?.(); } catch { /* ignore */ }
      try { this.disp.dispose?.(); } catch { /* ignore */ }
      this.disp = null;
    }
    if (this.app) {
      try { this.app.stage.removeChildren(); this.app.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
      this.app = null;
    }
    this.rootEl.remove();
  }
}
