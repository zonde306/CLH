export interface SpriteEntry { file: string; w: number; h: number; ox: number; oy: number }
export interface ModelPart { file: string; cx: number; cy: number; w: number; h: number; zeroBody?: boolean }
export interface CharaModel { id: string; assetId: string; bodies: ModelPart[]; emotions: (ModelPart | null)[]; preview?: string | null }
export interface StillAnimData { id: string; unitId?: string; wait1: string; wait2: string; fin: string; anim1: (string | null)[]; anim2: (string | null)[] }
export interface StoryManifest {
  bg: Record<string, SpriteEntry>;
  still: Record<string, SpriteEntry>;
  sprite: Record<string, SpriteEntry>;
  chara: Record<string, string>;
  stillAnim: Record<string, string>;
  bgm: Record<string, string>;
  se: Record<string, string>;
  vo: Record<string, string>;
}

interface PartNode { el: HTMLImageElement; meta: ModelPart }

interface CharaSlot {
  index: number;
  assetId: string;
  root: HTMLDivElement;
  parts: PartNode[];
  emotionImgs: (HTMLImageElement | null)[];
  model: CharaModel | null;
  emotion: number;
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  zIndex: number;
  transitionMs: number;
  highlighted: boolean;
  durationTransition: number;
}

export interface StageStats {
  charaCount: number;
  visibleCharaCount: number;
  bgFile: string | null;
  bgColor: string | null;
  stillFile: string | null;
  animId: string | null;
  animMode: string | null;
  bgmPlaying: boolean;
  bgmKey: string | null;
  voicePlaying: boolean;
  currentVoiceId: string | null;
  missing: string[];
}

const ADJUST_SCALE = 0.8;

function make(tag: string, cls = ''): any {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

export function cleanScriptText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\$\{?[a-zA-Z]+\}?/g, m => (/name|hero/i.test(m) ? '剣丞' : m))
    .replace(/\r\n/g, '\n')
    .trim();
}

export class StageRenderer {
  host: HTMLElement;
  options: any;
  viewport!: HTMLDivElement;
  bgColorEl!: HTMLDivElement;
  bgLayer!: HTMLDivElement;
  charaLayer!: HTMLDivElement;
  stillLayer!: HTMLDivElement;
  animLayer!: HTMLDivElement;
  fxLayer!: HTMLDivElement;
  missingBox!: HTMLDivElement;
  bgImg: HTMLImageElement | null = null;
  stillImg: HTMLImageElement | null = null;
  bgmAudio: HTMLAudioElement;
  voiceAudio: HTMLAudioElement;
  seAudios = new Set<HTMLAudioElement>();
  bgmKey: string | null = null;
  currentVoiceId: string | null = null;
  muted = false;
  highlightEnabled = false;
  bgFile: string | null = null;
  bgColor: string | null = '#000000';
  stillFile: string | null = null;
  animId: string | null = null;
  animMode: string | null = null;
  missing = new Set<string>();
  chars = new Map<number, CharaSlot>();
  charaModels = new Map<string, CharaModel>();
  stillAnims = new Map<string, StillAnimData>();
  private imgPromises = new Map<string, Promise<void>>();
  private animTimer: ReturnType<typeof setInterval> | null = null;
  private animFrames: string[] = [];
  private animFrameIdx = 0;

  constructor(host: HTMLElement, options: any) {
    this.host = host;
    this.options = options;
    this.bgmAudio = new Audio();
    this.bgmAudio.loop = true;
    this.bgmAudio.preload = 'auto';
    this.voiceAudio = new Audio();
    this.voiceAudio.preload = 'auto';
    this.buildDom();
  }

  private assetUrl(rel: string): string {
    return this.options.asset(String(rel).split('\\').join('/'));
  }

  private buildDom() {
    const wrap = make('div', 'os-viewport-wrap');
    this.viewport = make('div', 'os-viewport');
    wrap.appendChild(this.viewport);

    this.bgColorEl = make('div', 'os-bgcolor');
    this.bgColorEl.style.zIndex = '0';
    this.bgColorEl.style.backgroundColor = '#000';
    this.bgLayer = make('div', 'os-layer');
    this.bgLayer.style.zIndex = '1';
    this.charaLayer = make('div', 'os-layer');
    this.charaLayer.style.zIndex = '10';
    this.stillLayer = make('div', 'os-layer');
    this.stillLayer.style.zIndex = '25';
    this.animLayer = make('div', 'os-layer');
    this.animLayer.style.zIndex = '30';
    this.fxLayer = make('div', 'os-fx');
    this.missingBox = make('div', 'os-badge-missing');

    this.viewport.append(this.bgColorEl, this.bgLayer, this.charaLayer, this.stillLayer, this.animLayer, this.fxLayer, this.missingBox);
    this.host.appendChild(wrap);
    this.viewport.addEventListener('click', () => {
      // 事件由外层 player 绑定（避免重复触发）
    });
  }

  get viewportEl(): HTMLDivElement { return this.viewport; }

  addMissing(item: string) {
    if (!this.missing.has(item)) {
      this.missing.add(item);
      this.renderMissingBadges();
    }
  }

  private renderMissingBadges() {
    this.missingBox.replaceChildren();
    const arr = [...this.missing];
    const visible = arr.slice(0, 3);
    for (const m of visible) {
      const s = document.createElement('span');
      s.textContent = m.length > 40 ? m.slice(0, 38) + '…' : m;
      this.missingBox.appendChild(s);
    }
    if (arr.length > 3) {
      const more = document.createElement('span');
      more.textContent = `…另有 ${arr.length - 3} 项媒体未下载（角色页点「剧情素材」可补齐）`;
      this.missingBox.appendChild(more);
    }
  }

  preloadImage(rel: string): Promise<void> {
    const cached = this.imgPromises.get(rel);
    if (cached) return cached;
    const p = new Promise<void>(resolve => {
      const img = new Image();
      const done = () => resolve();
      img.onload = done;
      img.onerror = done;
      setTimeout(done, 6000);
      img.src = this.assetUrl(rel);
      if ((img as any).decode) (img as any).decode().then(done).catch(done);
    });
    this.imgPromises.set(rel, p);
    return p;
  }

  async preloadAll(modelsRel: string[], animsRel: string[], sprites: SpriteEntry[]) {
    await Promise.all([
      ...modelsRel.map(async rel => {
        if (this.charaModels.has(rel)) return;
        try {
          const r = await fetch(this.assetUrl(rel));
          if (r.ok) this.charaModels.set(rel, await r.json());
        } catch { return null; }
      }),
      ...animsRel.map(async rel => {
        if (this.stillAnims.has(rel)) return;
        try {
          const r = await fetch(this.assetUrl(rel));
          if (r.ok) this.stillAnims.set(rel, await r.json());
        } catch { void 0; }
      }),
      ...sprites.map(s => this.preloadImage(s.file))
    ]);
  }

  private applyTransition(slot: CharaSlot) {
    const dur = slot.transitionMs > 0 ? `${slot.transitionMs}ms` : '0s';
    const t = `left ${dur} linear, top ${dur} linear, width ${dur} linear, height ${dur} linear, transform ${dur} linear`;
    for (const p of slot.parts) p.el.style.transition = t;
    for (const ei of slot.emotionImgs) if (ei) ei.style.transition = t;
    slot.root.style.transition = slot.transitionMs > 0 ? `opacity ${slot.transitionMs}ms linear, filter .2s linear` : 'opacity .25s linear, filter .2s linear';
  }

  private layoutSlot(slot: CharaSlot) {
    const s = ADJUST_SCALE * slot.scale;
    this.applyTransition(slot);
    const place = (el: HTMLImageElement, m: ModelPart) => {
      el.style.left = `${((640 + slot.x + m.cx * s) / 12.8).toFixed(4)}%`;
      el.style.top = `${((360 - slot.y - m.cy * s) / 7.2).toFixed(4)}%`;
      el.style.width = `${((m.w * s) / 12.8).toFixed(4)}%`;
      el.style.height = `${((m.h * s) / 7.2).toFixed(4)}%`;
      el.style.transform = `translate(-50%,-50%) rotate(${slot.rotation}deg)`;
    };
    for (const p of slot.parts) place(p.el, p.meta);
    slot.emotionImgs.forEach((img, i) => {
      if (!img) return;
      const m = slot.model?.emotions?.[i];
      if (!m) return;
      if (i === slot.emotion) { img.style.display = 'block'; place(img, m); }
      else img.style.display = 'none';
    });
    slot.root.style.opacity = String(Math.max(0, Math.min(1, slot.opacity)));
    slot.root.style.zIndex = String(slot.zIndex);
    slot.root.style.filter = (this.highlightEnabled && !slot.highlighted) ? 'brightness(0.52)' : 'brightness(1)';
    slot.root.style.display = (slot.opacity <= 0.001 && slot.transitionMs === 0) ? 'none' : 'block';
  }

  setCharaModel(index: number, assetId: string): CharaSlot | null {
    let slot = this.chars.get(index);
    const rel = (this as any).manifest?.chara?.[assetId] as string | undefined;
    if (slot && slot.assetId !== assetId) {
      slot.root.remove();
      this.chars.delete(index);
      slot = undefined;
    }
    if (!rel) { this.addMissing(`立绘 ${assetId}`); return null; }
    const model = this.charaModels.get(rel);
    if (!model) { this.addMissing(`立绘模型 ${assetId}`); return null; }
    if (!slot) {
      const root = make('div');
      root.style.position = 'absolute';
      root.style.inset = '0';
      root.style.pointerEvents = 'none';
      root.style.zIndex = '10';
      root.dataset.slot = String(index);
      root.dataset.asset = assetId;
      this.charaLayer.appendChild(root);
      slot = {
        index, assetId, root, parts: [], emotionImgs: [], model,
        emotion: 0, x: 0, y: 0, scale: 1, rotation: 0, opacity: 1,
        zIndex: 10 + index, transitionMs: 0, highlighted: true, durationTransition: 0
      };
      for (const b of model.bodies || []) {
        const img = make('img') as HTMLImageElement;
        img.src = this.assetUrl(b.file);
        img.draggable = false;
        root.appendChild(img);
        slot.parts.push({ el: img, meta: b });
      }
      slot.emotionImgs = (model.emotions || []).map((em, i) => {
        if (!em) return null;
        const img = make('img') as HTMLImageElement;
        img.src = this.assetUrl(em.file);
        img.dataset.emotion = String(i);
        img.draggable = false;
        img.style.display = 'none';
        root.appendChild(img);
        return img;
      });
      this.chars.set(index, slot);
    }
    return slot;
  }

  private clearSlotEl(slot: CharaSlot) { slot.root.style.display = 'block'; }

  charaCmd(kind: string, p: any[], instant: boolean) {
    const index = Number(p[1] || 0);
    const durMs = p[2] !== undefined && !instant ? Number(p[2]) || 0 : 0;
    if (kind === 'set') {
      const assetId = String(p[3] ?? '');
      const slot = this.setCharaModel(index, assetId);
      if (!slot) return;
      const hadPrevOpacity = slot.opacity;
      slot.opacity = hadPrevOpacity;
      if (instant) slot.transitionMs = 0; else slot.transitionMs = Math.min(durMs || 300, 1500);
      this.layoutSlot(slot);
      return;
    }
    const slot = this.chars.get(index);
    if (!slot) return;
    if (kind === 'display') {
      slot.transitionMs = instant ? 0 : 0;
      if (p.length > 3) slot.x = Number(p[3]) || 0;
      if (p.length > 4 && p[4] !== null && p[4] !== undefined) slot.y = Number(p[4]) || 0;
      slot.opacity = Number(p[2]) ? 1 : 0;
      this.clearSlotEl(slot);
      this.layoutSlot(slot);
    } else if (kind === 'pos') {
      slot.transitionMs = 0;
      slot.x = Number(p[2]) || 0;
      if (p[3] !== null && p[3] !== undefined) slot.y = Number(p[3]) || 0;
      this.layoutSlot(slot);
    } else if (kind === 'move') {
      slot.transitionMs = instant ? 0 : Math.min(Number(p[4]) || 300, 1500);
      slot.x = Number(p[2]) || 0;
      slot.y = Number(p[3]) || 0;
      this.layoutSlot(slot);
    } else if (kind === 'scale') {
      slot.transitionMs = instant ? 0 : 0;
      slot.scale = 0.001 * (Number(p[2]) || 1000);
      this.layoutSlot(slot);
    } else if (kind === 'scale_anim') {
      slot.transitionMs = instant ? 0 : Math.min(Number(p[4]) || 300, 1500);
      slot.scale = 0.001 * (Number(p[2]) || 1000);
      this.layoutSlot(slot);
    } else if (kind === 'fade_in') {
      slot.transitionMs = instant ? 0 : Math.min(Number(p[2]) || 300, 1500);
      slot.opacity = 1;
      this.layoutSlot(slot);
    } else if (kind === 'fade_out') {
      slot.transitionMs = instant ? 0 : Math.min(Number(p[2]) || 300, 1500);
      slot.opacity = 0;
      this.layoutSlot(slot);
    } else if (kind === 'emotion') {
      slot.transitionMs = instant ? 0 : 120;
      slot.emotion = Math.max(0, Number(p[2]) || 0);
      this.layoutSlot(slot);
    } else if (kind === 'z') {
      slot.zIndex = Number(p[2]) || slot.zIndex;
      slot.root.style.zIndex = String(slot.zIndex);
    } else if (kind === 'rotation') {
      slot.rotation = Number(p[2]) || 0;
      this.layoutSlot(slot);
    }
  }

  highlight(p: any[]) {
    this.highlightEnabled = true;
    const list = (Array.isArray(p) ? p : []).map(Number);
    for (const slot of this.chars.values()) {
      slot.highlighted = list.includes(slot.index);
      slot.root.style.filter = slot.highlighted ? 'brightness(1)' : 'brightness(0.52)';
    }
  }

  setBg(assetId: string) {
    const e = (this as any).manifest?.bg?.[assetId] as SpriteEntry | undefined;
    if (!e) { this.addMissing(`背景 ${assetId}`); return; }
    if (this.bgImg && this.bgImg.dataset.file === e.file) return;
    const img = make('img', 'os-sprite') as HTMLImageElement;
    img.src = this.assetUrl(e.file);
    img.dataset.file = e.file;
    img.style.left = `${((640 + (e.ox || 0)) / 12.8).toFixed(4)}%`;
    img.style.top = `${((360 - (e.oy || 0)) / 7.2).toFixed(4)}%`;
    img.style.width = `${(e.w / 12.8).toFixed(4)}%`;
    img.style.height = `${(e.h / 7.2).toFixed(4)}%`;
    this.bgLayer.replaceChildren(img);
    this.bgImg = img;
    this.bgFile = e.file;
    this.bgColor = null;
    this.bgColorEl.style.backgroundColor = 'transparent';
    // 切换主背景时清掉普通 CG 覆盖层（H 动画层保持独立）
    if (!this.animId) this.clearStill();
  }

  setBgColor(color: string) {
    this.bgColor = color;
    this.bgFile = null;
    this.bgColorEl.style.backgroundColor = color;
    if (this.bgImg) { this.bgLayer.replaceChildren(); this.bgImg = null; }
  }

  setStill(kind: 'still' | 'sprite', assetId: string) {
    const e = (this as any).manifest?.[kind]?.[assetId] as SpriteEntry | undefined;
    if (!e) { this.addMissing(`${kind === 'still' ? 'CG' : '精灵图'} ${assetId}`); return; }
    const img = make('img', 'os-sprite') as HTMLImageElement;
    img.src = this.assetUrl(e.file);
    img.dataset.file = e.file;
    img.style.left = `${((640 + (e.ox || 0)) / 12.8).toFixed(4)}%`;
    img.style.top = `${((360 - (e.oy || 0)) / 7.2).toFixed(4)}%`;
    img.style.width = `${(e.w / 12.8).toFixed(4)}%`;
    img.style.height = `${(e.h / 7.2).toFixed(4)}%`;
    this.stillLayer.replaceChildren(img);
    this.stillImg = img;
    this.stillFile = e.file;
  }

  clearStill() {
    if (this.stillImg || this.stillLayer.childNodes.length) {
      this.stillLayer.replaceChildren();
      this.stillImg = null;
      this.stillFile = null;
    }
  }

  clearChars() {
    for (const slot of this.chars.values()) { slot.opacity = 0; slot.transitionMs = 0; this.layoutSlot(slot); }
  }

  setStillAnimMode(assetId: string, mode: string) {
    const rel = (this as any).manifest?.stillAnim?.[assetId] as string | undefined;
    if (!rel) { this.addMissing(`H动画 ${assetId}`); return; }
    if (mode === 'flash1' || mode === 'flash2') {
      this.flash('#ffffff', mode === 'flash2' ? 0.95 : 0.75, 360);
      return;
    }
    const data = this.stillAnims.get(rel);
    if (!data) { this.addMissing(`H动画模型 ${assetId}`); return; }
    this.stopAnimTimer();
    this.animId = String(assetId);
    this.animMode = mode;
    this.animLayer.dataset.animId = String(assetId);
    this.animLayer.dataset.mode = mode;

    if (mode === 'anim1' || mode === 'anim2') {
      const list = (mode === 'anim1' ? data.anim1 : data.anim2) || [];
      this.animFrames = list.filter(Boolean) as string[];
      if (!this.animFrames.length) return;
      for (const f of this.animFrames) this.preloadImage(f);
      this.animFrameIdx = 0;
      const imgA = make('img', 'os-sprite') as HTMLImageElement;
      imgA.dataset.animFrame = '0';
      imgA.classList.add('os-anim-frame');
      imgA.src = this.assetUrl(this.animFrames[0]);
      this.animLayer.replaceChildren(imgA);
        this.animTimer = setInterval(() => {
        if (!this.animFrames.length) return;
        this.animFrameIdx = (this.animFrameIdx + 1) % this.animFrames.length;
        imgA.src = this.assetUrl(this.animFrames[this.animFrameIdx]);
        imgA.dataset.animFrame = String(this.animFrameIdx);
      }, 45);
    } else {
      const file = mode === 'wait2' ? (data.wait2 || data.wait1) : mode === 'fin' ? (data.fin || data.wait1) : data.wait1;
      const img = make('img', 'os-sprite') as HTMLImageElement;
      img.classList.add('os-anim-frame');
      img.style.opacity = '1';
      img.src = this.assetUrl(file);
      img.dataset.stillMode = mode;
      this.animLayer.replaceChildren(img);
    }
  }

  private stopAnimTimer() {
    if (this.animTimer !== null) { clearInterval(this.animTimer); this.animTimer = null; }
  }

  flash(color = '#ffffff', peak = 0.85, durationMs = 260) {
    this.fxLayer.style.transition = 'opacity .06s linear';
    this.fxLayer.style.background = color;
    this.fxLayer.style.opacity = String(peak);
    setTimeout(() => {
      this.fxLayer.style.transition = `opacity ${durationMs}ms ease-out`;
      this.fxLayer.style.opacity = '0';
    }, 70);
  }

  shake(ms = 450) {
    this.viewport.classList.remove('os-shake');
    void this.viewport.offsetWidth;
    this.viewport.classList.add('os-shake');
    setTimeout(() => this.viewport.classList.remove('os-shake'), Math.min(ms, 1500));
  }

  playBgm(id: string, volume = 0.55) {
    const rel = (this as any).manifest?.bgm?.[id];
    if (!rel) { this.addMissing(`BGM ${id}`); return; }
    if (this.bgmKey === id && !this.bgmAudio.paused) return;
    this.bgmKey = id;
    this.bgmAudio.src = this.assetUrl(rel);
    this.bgmAudio.load();
    this.bgmAudio.loop = true;
    this.bgmAudio.volume = Math.max(0, Math.min(1, volume));
    this.bgmAudio.muted = this.muted;
    this.bgmAudio.play().catch(() => {});
  }

  stopBgm() {
    this.bgmKey = null;
    try { this.bgmAudio.pause(); } catch { return; }
  }

  playVo(id: string) {
    const rel = (this as any).manifest?.vo?.[id];
    if (!rel) { this.addMissing(`语音 ${id}`); return; }
    try { this.voiceAudio.pause(); } catch { void 0; }
    this.currentVoiceId = id;
    this.voiceAudio.src = this.assetUrl(rel);
    this.voiceAudio.load();
    this.voiceAudio.muted = this.muted;
    this.voiceAudio.play().catch(() => {});
  }

  stopVo() {
    try { this.voiceAudio.pause(); } catch { void 0; }
    this.currentVoiceId = null;
  }

  playSe(id: string) {
    const rel = (this as any).manifest?.se?.[id];
    if (!rel) { this.addMissing(`音效 ${id}`); return; }
    const a = new Audio(this.assetUrl(rel));
    a.volume = 0.6;
    a.muted = this.muted;
    this.seAudios.add(a);
    a.onended = () => this.seAudios.delete(a);
    a.onerror = () => this.seAudios.delete(a);
    a.play().catch(() => {});
  }

  stopSe() {
    for (const a of this.seAudios) { try { a.pause(); } catch { void 0; } }
    this.seAudios.clear();
  }

  voiceBusy(): boolean {
    return !this.voiceAudio.paused && !this.voiceAudio.ended && this.voiceAudio.readyState > 1;
  }

  setMuted(m: boolean) {
    this.muted = m;
    this.bgmAudio.muted = m;
    this.voiceAudio.muted = m;
    for (const a of this.seAudios) a.muted = m;
  }

  setManifest(m: StoryManifest) {
    (this as any).manifest = m;
  }

  stats(): StageStats {
    let visible = 0;
    for (const s of this.chars.values()) if (s.opacity > 0.05) visible++;
    return {
      charaCount: this.chars.size,
      visibleCharaCount: visible,
      bgFile: this.bgFile,
      bgColor: this.bgColor,
      stillFile: this.stillFile,
      animId: this.animId,
      animMode: this.animMode,
      bgmPlaying: !this.bgmAudio.paused,
      bgmKey: this.bgmKey,
      voicePlaying: this.voiceBusy(),
      currentVoiceId: this.currentVoiceId,
      missing: [...this.missing]
    };
  }

  resetStage() {
    this.stopAnimTimer();
    this.animFrames = [];
    this.animLayer.replaceChildren();
    this.animLayer.dataset.animId = '';
    this.animLayer.dataset.mode = '';
    this.animId = null;
    this.animMode = null;
    this.clearStill();
    for (const s of this.chars.values()) s.root.remove();
    this.chars.clear();
    this.bgLayer.replaceChildren();
    this.bgImg = null;
    this.bgFile = null;
    this.bgColor = '#000000';
    this.bgColorEl.style.backgroundColor = '#000000';
    this.highlightEnabled = false;
    this.missing.clear();
    this.missingBox.replaceChildren();
    this.stopVo();
    this.stopBgm();
    this.stopSe();
    this.fxLayer.style.opacity = '0';
  }

  destroy() {
    this.resetStage();
    this.charaModels.clear();
    this.stillAnims.clear();
    this.imgPromises.clear();
    try { this.bgmAudio.src = ''; this.voiceAudio.src = ''; } catch { void 0; }
  }
}
