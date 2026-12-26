import * as PIXI from 'pixi.js';
import { PixiFactory, WorldClock } from '@md5crypt/dragonbones-pixi';
import type { AnyMap } from '../src/source.ts';

const factory = PixiFactory.factory;

function tokenStale(a: number, b: number): boolean { return a !== b; }

export function apiBaseFromAssetRoot(assetRoot: string): string {
  return assetRoot.replace(/library\/?$/, 'api/');
}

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
    // Cache failures briefly then allow retry on next click.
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
  dbKey: string;
  taKey: string;
  baseTexture: PIXI.BaseTexture;
  animations: string[];
  armature: string;
  refs: number;
  lastUsed: number;
}

const modelCache = new Map<string, ModelAsset>();
const MAX_MODEL_CACHE = 6;

function evictModels(): void {
  while (modelCache.size > MAX_MODEL_CACHE) {
    let oldestKey = '';
    let oldestTime = Infinity;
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
  const dbKey = modelRef;
  const taKey = `${modelRef}:tex`;

  const [buf, texJson, baseTexture] = await Promise.all([
    fetch(skeUrl).then(async r => {
      if (!r.ok) throw new Error(`骨骼文件读取失败（${r.status}）`);
      return r.arrayBuffer();
    }),
    fetch(atlasUrl).then(async r => {
      if (!r.ok) throw new Error(`贴图集描述读取失败（${r.status}）`);
      return r.json() as Promise<AnyMap>;
    }),
    loadBaseTexture(pngUrl),
  ]);

  const bytes = new Uint8Array(buf, 0, 4);
  const isBin = bytes[0] === 0x44 && bytes[1] === 0x42 && bytes[2] === 0x44 && bytes[3] === 0x54;
  let skeRaw: ArrayBuffer | AnyMap = buf;
  if (!isBin) skeRaw = JSON.parse(new TextDecoder().decode(buf)) as AnyMap;

  if (!factory.getDragonBonesData(dbKey)) {
    factory.parseDragonBonesData(skeRaw, dbKey);
  }
  if (!factory.getTextureAtlasData(taKey)) {
    factory.parseTextureAtlasData(texJson, baseTexture, taKey);
  }

  const asset: ModelAsset = {
    dbKey, taKey, baseTexture,
    animations: (res.animations as string[]) || [],
    armature: String(res.armature || 'armatureName'),
    refs: 1,
    lastUsed: Date.now(),
  };
  modelCache.set(modelRef, asset);
  evictModels();
  return asset;
}

const BGM_CHOICES = [
  { id: '', label: '关闭 BGM' },
  { id: 'bgm_zc', label: '通常 BGM' },
  { id: 'bgm01', label: '剧情 BGM' },
  { id: 'bgm_gj', label: '战斗 BGM' },
  { id: 'bgm_battle', label: 'Boss BGM' },
  { id: 'bgm_zhaocha', label: '召唤 BGM' },
];

/** DragonBones stage used by portrait tabs, motion tabs, and story overlay models. */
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
  voiceBtn: HTMLButtonElement | null = null;
  playBtn: HTMLButtonElement | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.clock = new WorldClock();
    this.voiceAudio = new Audio();
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = 0.28;

    this.rootEl = document.createElement('div');
    this.rootEl.className = 'yx-player-root';
    this.bgEl = document.createElement('img');
    this.bgEl.className = 'yx-bg';
    this.bgEl.alt = '';
    this.bgEl.style.display = 'none';
    const shade = document.createElement('div');
    shade.className = 'yx-shade';
    this.canvasBox = document.createElement('div');
    this.canvasBox.className = 'yx-canvas-box';
    this.uiEl = document.createElement('div');
    this.uiEl.className = 'yx-stage-ui';
    this.uiEl.hidden = true;
    this.speakerEl = document.createElement('div');
    this.speakerEl.className = 'yx-speaker';
    this.subtitleEl = document.createElement('div');
    this.subtitleEl.className = 'yx-subtitle';
    const subBox = document.createElement('div');
    subBox.className = 'yx-sub-box';
    subBox.append(this.speakerEl, this.subtitleEl);
    this.controlsEl = document.createElement('div');
    this.controlsEl.className = 'yx-controls';
    this.uiEl.append(subBox, this.controlsEl);
    this.rootEl.append(this.bgEl, shade, this.canvasBox, this.uiEl);
    host.replaceChildren(this.rootEl);

    this.rootEl.addEventListener('click', e => {
      if ((e.target as HTMLElement).closest('.yx-controls, .yx-sub-box')) return;
      if (this.disp) this.touchNext();
    });
  }

  ensureApp(): void {
    if (this.app) return;
    const w = Math.max(320, this.canvasBox.clientWidth || this.host.clientWidth || 800);
    const h = Math.max(240, this.canvasBox.clientHeight || this.host.clientHeight || 500);
    this.app = new PIXI.Application({
      width: w, height: h,
      backgroundAlpha: 0,
      autoStart: false,
      sharedTicker: false,
      antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      powerPreference: 'high-performance',
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'yx-canvas';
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
      if (!isFinite(b.width) || !isFinite(b.height) || b.width < 1 || b.height < 1) {
        b = this.disp.getBounds();
      }
      if (!isFinite(b.width) || b.width < 1) return;
      const isScene = this.uiEl && !this.uiEl.hidden;
      const availH = isScene ? h * 0.86 : h * 0.94;
      const s = Math.min((w * 0.94) / b.width, availH / b.height);
      this.disp.scale.set(s, s);
      const cx = w / 2 - (b.x + b.width / 2) * s;
      const cy = (isScene ? h * 0.46 : h / 2) - (b.y + b.height / 2) * s;
      this.disp.position.set(cx, cy);
    } catch { /* bounds unavailable during first frame */ }
  }

  async load(model: AnyMap, options: AnyMap = {}): Promise<void> {
    this.destroy();
    this.destroyed = false;
    this.cleaned = false;
    if (!this.rootEl.isConnected) this.host.replaceChildren(this.rootEl);
    this.model = model || {};
    this.options = options || {};
    this.assetRoot = String(options.assetRoot || '').replace(/\/?$/, '/');
    const modelRef = String(model.modelRef || (typeof model.model === 'string' ? model.model : '') || '');
    if (!modelRef) throw new Error('该条目缺少骨骼模型标识。');

    const asset = await acquireModelAsset(modelRef, this.assetRoot);
    if (this.destroyed) return;

    this.ensureApp();
    const preferredArmature = asset.armature || model.armature || 'armatureName';
    let disp = factory.buildArmatureDisplay(preferredArmature, {
      dragonBonesName: asset.dbKey,
      textureAtlasName: asset.taKey,
      clock: this.clock,
      throwOnError: false,
    });
    if (!disp) {
      // Fallback to first armature inside skeleton data.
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

    // Background image (local cached library path).
    const bgLocal = model.bg || model.bgFile || model.portraitBg || '';
    const bgToken = ++this.bgToken;
    if (bgLocal) {
      resolveMediaUrl(this.assetRoot, 'image', String(bgLocal)).then(res => {
        if (this.destroyed || tokenStale(bgToken, this.bgToken)) return;
        this.bgEl.src = libraryFileUrl(this.assetRoot, res.file);
        this.bgEl.style.display = '';
      }).catch(() => { this.bgEl.style.display = 'none'; });
    } else {
      this.bgEl.style.display = 'none';
    }

    const lines = Array.isArray(model.lines) ? model.lines : [];
    if (model.kind === 'portrait') {
      this.uiEl.hidden = true;
      this.manualAnim = true;
      this.playLoop(options.animation || model.defaultAnimation || this.allAnims[0] || '');
    } else if (lines.length || model.effectCnt) {
      this.uiEl.hidden = false;
      this.buildControls();
      this.lineIdx = 0;
      this.effectInGroup = 1;
      this.autoAdvance = true;
      this.manualAnim = false;
      this.startScene();
    } else {
      this.uiEl.hidden = false;
      this.buildControls(false);
      this.manualAnim = true;
      this.playLoop(options.animation || model.defaultAnimation || this.allAnims[0] || '');
    }

    this.clock.advanceTime(0.03);
    this.app.render();
    // Refit once more after mesh slots initialize on second tick.
    setTimeout(() => { if (!this.destroyed) { this.fitDisplay(); this.app?.render(); } }, 120);
  }

  playLoop(name: string): void {
    if (!this.disp) return;
    const target = this.allAnims.includes(name) ? name : (this.allAnims[0] || name);
    if (!target) return;
    try {
      this.disp.animation.play(target, 0);
      this.clock.advanceTime(0.016);
      this.app?.render();
    } catch { /* ignore invalid animation */ }
  }

  playOnce(name: string): void {
    if (!this.disp) return;
    const target = this.allAnims.includes(name) ? name : (this.allAnims[0] || name);
    if (!target) return;
    try {
      this.disp.animation.play(target, 1);
      this.clock.advanceTime(0.016);
      this.app?.render();
    } catch { /* ignore */ }
  }

  buildControls(full = true): void {
    this.controlsEl.replaceChildren();
    const btn = (label: string, title: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'yx-ctrl-btn';
      b.textContent = label;
      b.title = title;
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
    bgmLabel.className = 'yx-bgm-label';
    bgmLabel.textContent = 'BGM';
    this.bgmSelect = document.createElement('select');
    this.bgmSelect.className = 'yx-bgm-select';
    for (const b of BGM_CHOICES) {
      const opt = document.createElement('option');
      opt.value = b.id; opt.textContent = b.label;
      this.bgmSelect.append(opt);
    }
    this.bgmSelect.addEventListener('change', e => {
      e.stopPropagation();
      this.setBgm(this.bgmSelect?.value || '');
    });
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
    } catch { /* ignore bgm errors */ }
  }

  lines(): AnyMap[] {
    return Array.isArray(this.model.lines) ? this.model.lines : [];
  }

  computeSceneAnimation(): string {
    const lines = this.lines();
    const effectCnt = Number(this.model.effectCnt) || 0;
    const anims = this.allAnims;
    const offset = effectCnt >= lines.length && lines.length > 0 ? Math.floor(effectCnt / lines.length) : 0;
    const groupSize = Math.max(1, offset || (effectCnt > 0 && !lines.length ? effectCnt : 1));
    let cand = '';
    if (effectCnt <= 1) cand = 'effect';
    else cand = `effect${this.effectInGroup + offset * this.lineIdx}`;
    if (anims.includes(cand)) return cand;
    // Fallback: cycle among effect animations or first animation.
    const effectAnims = anims.filter(a => /^effect\d+$/i.test(a));
    if (effectAnims.length) {
      const totalWithin = effectAnims.length;
      const idx = ((this.effectInGroup + offset * this.lineIdx - 1) % totalWithin + totalWithin) % totalWithin;
      void groupSize;
      return effectAnims[idx];
    }
    if (anims.includes('stand')) return 'stand';
    return anims[0] || 'stand';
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
    const lines = this.lines();
    const cur = lines[this.lineIdx];
    this.speakerEl.textContent = String(this.model.heroName || this.model.title || this.model.label || '').split(' · ')[0] || '';
    this.subtitleEl.textContent = cur?.text ? String(cur.text) : String(this.model.label || '');
  }

  playCurrentVoice(): void {
    const cur = this.lines()[this.lineIdx];
    this.voiceAudio.pause();
    if (!this.voiceEnabled || !cur?.voice) return;
    const key = String(cur.voice);
    resolveMediaUrl(this.assetRoot, 'audio', key).then(res => {
      if (this.destroyed || !this.autoAdvance || !this.voiceEnabled) return;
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
    const isLoopOnly = !/^effect/i.test(animName) || this.model.effectCnt === 1 && animName !== 'effect' && !this.allAnims.some(a => /^effect\d+$/i.test(a));

    if (isLoopOnly) {
      this.playLoop(animName);
    } else {
      this.playOnce(animName);
    }

    this.completeHandler = () => {
      if (this.destroyed || !this.autoAdvance || this.manualAnim) return;
      this.advanceEffect();
    };
    try { this.disp.addDBEventListener('complete', this.completeHandler, this); } catch { this.completeHandler = null; }

    this.playCurrentVoice();

    // Watchdog advances sequence even in throttled/background tabs or non-effect loops.
    const fallbackMs = isLoopOnly ? 8000 : 7500;
    this.watchdog = window.setTimeout(() => {
      if (!this.destroyed && this.autoAdvance && !this.manualAnim) this.advanceEffect();
    }, fallbackMs);
  }

  advanceEffect(): void {
    this.clearSceneTimers();
    const lines = this.lines();
    const effectCnt = Number(this.model.effectCnt) || 1;
    const offset = lines.length > 0 && effectCnt >= lines.length ? Math.floor(effectCnt / lines.length) : 1;
    const groupSize = Math.max(1, offset);
    this.effectInGroup += 1;
    if (this.effectInGroup > groupSize) {
      this.effectInGroup = 1;
      if (lines.length) this.lineIdx = (this.lineIdx + 1) % lines.length;
    }
    this.startScene();
  }

  touchNext(): void {
    if (this.manualAnim || this.uiEl.hidden) {
      // Manual mode: cycle through animations on tap.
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
    this.effectInGroup = 1;
    this.autoAdvance = true;
    this.manualAnim = false;
    if (this.playBtn) this.playBtn.textContent = '⏸ 暂停连播';
    this.startScene();
  }

  setAnimation(name: string): void {
    if (!name || this.destroyed || !this.disp) return;
    this.clearSceneTimers();
    this.manualAnim = true;
    this.autoAdvance = false;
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
