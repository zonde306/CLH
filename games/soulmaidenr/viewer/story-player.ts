import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { StoryControls } from '../../../app/viewer/story-controls.ts';
import { Spine } from '@esotericsoftware/spine-pixi/dist/Spine.js';
import {
  loadSpineFromMedia, safeSetAnimation, assetUrl,
  type ResolvedSpine,
} from './spine41.ts';
import { L2DInstance, coreUrlForAssetRoot } from './live2d-player.ts';

interface SlotToken { t: string; a: string }
interface StoryStep {
  speaker?: string;
  text?: string;
  bg?: string;
  bgm?: string;
  voice?: string;
  sfx?: string;
  sfxLoop?: boolean;
  l?: SlotToken | null;
  m?: SlotToken | null;
  r?: SlotToken | null;
  o?: SlotToken | null;
  speakerSlot?: string;
}
interface StoryData {
  id?: string;
  title?: string;
  category?: string;
  steps?: StoryStep[];
}
interface ResolvedModelBody {
  kind: 'l2d' | 'spine' | 'file';
  model3?: string;
  skel?: string;
  atlas?: string;
  pages?: Array<{ name: string; file: string; pma?: boolean }>;
  file?: string;
}
interface SlotRender {
  token: string;
  kind: 'l2d' | 'spine' | 'img';
  holder: PIXI.Container;
  l2d: L2DInstance | null;
  sp: any;
  img: HTMLImageElement | null;
  curAnim: string;
  scene?: boolean;
}

type SlotKey = 'l' | 'm' | 'r' | 'o';
const SLOT_KEYS: SlotKey[] = ['l', 'm', 'r', 'o'];
const SPEAKER_SLOT_MAP: Record<string, SlotKey> = { '1': 'l', '2': 'r', '3': 'm', '4': 'o' };

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
};

export class SoulMaidenStoryPlayer {
  host: HTMLElement;
  options: { assetRoot?: string; asset?: (file: string) => string; onError?: (e: Error) => void };
  root: HTMLDivElement;
  stage: HTMLDivElement;
  bgImg: HTMLImageElement;
  blackOverlay: HTMLDivElement;
  nameEl: HTMLDivElement;
  textEl: HTMLDivElement;
  hudEl: HTMLDivElement;
  controls: StoryControls;
  autoBtn: HTMLButtonElement;
  jumpSelect: HTMLSelectElement;
  app: PIXI.Application | null = null;
  modelLayer: PIXI.Container | null = null;
  slots: Record<SlotKey, SlotRender | null> = { l: null, m: null, r: null, o: null };
  data: StoryData = { steps: [] };
  steps: StoryStep[] = [];
  index = 0;
  assetRoot = 'library/';
  mediaUrl: (kind: string, u: string) => string;
  destroyed = false;
  renderGen = 0;
  autoTimer: number | null = null;
  bgmAudio: HTMLAudioElement | null = null;
  voiceAudio: HTMLAudioElement | null = null;
  sfxLoopAudio: HTMLAudioElement | null = null;
  sfxPool: HTMLAudioElement[] = [];
  currentBgm = '';
  currentBgToken = '';
  audioUrlCache = new Map<string, Promise<string>>();
  imgUrlCache = new Map<string, Promise<string>>();
  modelResolveCache = new Map<string, Promise<ResolvedModelBody>>();
  resizeObs: ResizeObserver | null = null;
  events = new AbortController();

  constructor(host: HTMLElement, options: { assetRoot?: string; asset?: (file: string) => string; onError?: (e: Error) => void } = {}) {
    this.host = host;
    this.options = options || {};
    this.assetRoot = options?.assetRoot || 'library/';
    const base = new URL(this.assetRoot, location.href);
    this.mediaUrl = (kind: string, u: string) => {
      const url = new URL('../api/media-resolve', base);
      url.searchParams.set('k', kind);
      url.searchParams.set('u', u);
      return url.href;
    };

    this.root = el('div', 'soul-adv');
    // SAFETY: Attach player reference on DOM node for shell/E2E inspection.
    (this.root as HTMLDivElement & { __soulStory?: SoulMaidenStoryPlayer }).__soulStory = this;
    this.stage = el('div', 'soul-adv-stage');
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'button');
    this.stage.setAttribute('aria-label', '点击推进剧情');
    this.bgImg = el('img', 'soul-adv-bg');
    this.bgImg.alt = '剧情背景';
    this.blackOverlay = el('div', 'soul-adv-black');
    this.blackOverlay.hidden = true;
    this.hudEl = el('div', 'soul-adv-hud', '准备就绪');
    this.nameEl = el('div', 'soul-adv-speaker');
    this.textEl = el('div', 'soul-adv-text');
    const hint = el('div', 'soul-adv-hint', '点击继续 ▸');

    const dlg = el('div', 'soul-adv-dialogue');
    dlg.append(this.nameEl, this.textEl, hint);
    this.stage.append(this.bgImg, this.blackOverlay, this.hudEl, dlg);

    const bar = el('div', 'soul-adv-toolbar');
    this.autoBtn = el('button', 'secondary-button', '自动播放：关');
    this.autoBtn.type = 'button';
    this.jumpSelect = el('select', 'soul-adv-jump');
    this.jumpSelect.setAttribute('aria-label', '跳转到剧情段落');
    bar.append(this.autoBtn, this.jumpSelect);

    this.root.append(this.stage, bar);
    this.host.replaceChildren(this.root);

    this.controls = new StoryControls(this.root, {
      previous: () => this.previous(),
      next: () => this.next(),
      restart: () => this.restart(),
    }, { onError: e => this.handleError(e) });
    this.root.append(this.controls.element);
    this.controls.previous.disabled = false;
    this.controls.next.disabled = false;
    this.controls.restart.disabled = false;

    this.stage.addEventListener('click', e => {
      e.stopPropagation();
      void this.next();
    }, { signal: this.events.signal });
    this.autoBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.toggleAuto();
    }, { signal: this.events.signal });
    this.jumpSelect.addEventListener('change', e => {
      e.stopPropagation();
      const v = Number(this.jumpSelect.value);
      if (Number.isInteger(v) && v >= 0 && v < this.steps.length) this.showStep(v);
    }, { signal: this.events.signal });
    document.addEventListener('keydown', e => {
      if (this.destroyed || !this.root.isConnected) return;
      const active = document.activeElement;
      if (active && (active.tagName === 'SELECT' || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
      const dlgEl = this.host.closest('dialog');
      if (dlgEl && !dlgEl.open) return;
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); void this.next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.previous(); }
    }, { signal: this.events.signal });

    this.ensureApp();
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(this.stage);
  }

  private ensureApp(): void {
    if (this.app) return;
    this.app = new PIXI.Application({
      width: 1920, height: 1080, backgroundAlpha: 0, antialias: true,
      resolution: 1, autoDensity: false, autoStart: true,
    });
    const view = this.app.view as HTMLCanvasElement;
    view.className = 'soul-adv-canvas';
    Object.assign(view.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '2' });
    this.blackOverlay.after(view);
    this.modelLayer = new PIXI.Container();
    this.app.stage.addChild(this.modelLayer);
  }

  async load(data: StoryData): Promise<void> {
    this.data = data || { steps: [] };
    this.steps = Array.isArray(this.data.steps) ? this.data.steps : [];
    this.jumpSelect.replaceChildren();
    this.steps.forEach((st, i) => {
      const spkPart = st.speaker ? `${st.speaker}：` : '';
      const label = `${String(i + 1).padStart(3, '0')} ${spkPart}${(st.text || '').replace(/\n/g, ' ').slice(0, 18)}`;
      this.jumpSelect.append(new Option(label, String(i)));
    });
    if (!this.steps.length) {
      this.nameEl.textContent = this.data.title || '剧情';
      this.textEl.textContent = '该剧本暂无内容。';
      return;
    }
    this.showStep(0);
    // Preload models for the first few steps in background.
    void this.preloadWindow(0, 8);
  }

  fail(error: unknown): void {
    this.nameEl.textContent = '加载失败';
    this.textEl.textContent = error instanceof Error ? error.message : String(error);
  }

  private handleError(error: Error): void {
    this.options.onError?.(error);
  }

  private async preloadWindow(from: number, count: number): Promise<void> {
    const tokens = new Set<string>();
    const bgs = new Set<string>();
    for (let i = from; i < Math.min(this.steps.length, from + count); i++) {
      const s = this.steps[i];
      if (s.bg) bgs.add(s.bg);
      for (const k of SLOT_KEYS) { const sl = s[k]; if (sl?.t) tokens.add(sl.t); }
    }
    for (const t of bgs) this.imageUrl(t).catch(() => '');
    for (const t of tokens) this.resolveModel(t).catch(() => null);
  }

  private resolveModel(u: string): Promise<ResolvedModelBody> {
    const key = u.trim();
    let p = this.modelResolveCache.get(key);
    if (!p) {
      p = fetch(this.mediaUrl('model', key)).then(async r => {
        const body = await r.json();
        if (!r.ok) throw new Error(body?.error || `模型解析失败 (${r.status})`);
        return body as ResolvedModelBody;
      });
      this.modelResolveCache.set(key, p);
      p.catch(() => this.modelResolveCache.delete(key));
    }
    return p;
  }

  private audioUrl(token: string): Promise<string> {
    let p = this.audioUrlCache.get(token);
    if (!p) {
      p = fetch(this.mediaUrl('audio', token)).then(async r => {
        const body = await r.json();
        if (!r.ok || !body.file) throw new Error(body?.error || `音频解析失败 (${r.status})`);
        return assetUrl(this.assetRoot, body.file as string);
      });
      this.audioUrlCache.set(token, p);
      p.catch(() => this.audioUrlCache.delete(token));
    }
    return p;
  }

  private imageUrl(token: string): Promise<string> {
    let p = this.imgUrlCache.get(token);
    if (!p) {
      p = fetch(this.mediaUrl('image', token)).then(async r => {
        const body = await r.json();
        if (!r.ok || !body.file) throw new Error(body?.error || `背景解析失败 (${r.status})`);
        return assetUrl(this.assetRoot, body.file as string);
      });
      this.imgUrlCache.set(token, p);
      p.catch(() => this.imgUrlCache.delete(token));
    }
    return p;
  }

  private showStep(i: number): void {
    if (this.destroyed || i < 0 || i >= this.steps.length) return;
    this.index = i;
    const s = this.steps[i];
    this.nameEl.textContent = s.speaker || '';
    this.nameEl.hidden = !s.speaker;
    this.textEl.textContent = s.text || '';
    this.jumpSelect.value = String(i);
    this.controls.element.dataset.stepIndex = String(i);
    this.stage.dataset.stepIndex = String(i);
    this.hudEl.textContent = `${this.data.title || '剧情'} · ${i + 1}/${this.steps.length}`;

    // Background
    const bg = (s.bg || '').trim();
    this.stage.dataset.bg = bg;
    if (bg.toLowerCase() === 'heiping') {
      this.blackOverlay.hidden = false;
      this.bgImg.style.opacity = '0';
    } else if (bg) {
      this.blackOverlay.hidden = true;
      this.bgImg.style.opacity = '1';
      if (bg !== this.currentBgToken) {
        this.currentBgToken = bg;
        this.imageUrl(bg).then(url => {
          if (!this.destroyed && this.currentBgToken === bg) this.bgImg.src = url;
        }).catch(() => { /* leave previous bg */ });
      }
    }

    // BGM
    const bgm = (s.bgm || '').trim();
    this.stage.dataset.bgm = bgm;
    if (bgm.toLowerCase() === 'stop') this.stopBgm();
    else if (bgm && bgm !== this.currentBgm) this.playBgm(bgm);

    // Voice
    const voice = (s.voice || '').trim();
    this.stage.dataset.voice = voice;
    this.playVoice(voice);

    // SFX (supports stop and |-separated tokens)
    if (s.sfx) this.playSfx(s.sfx, Boolean(s.sfxLoop));

    // Portraits / models in slots
    void this.updateSlots(s);
    this.layout();
  }

  private async updateSlots(s: StoryStep): Promise<void> {
    const gen = ++this.renderGen;
    await Promise.all(SLOT_KEYS.map(k => this.syncSlot(k, s[k] || null, gen)));
    if (this.destroyed || gen !== this.renderGen) return;
    // Speaker highlighting
    const activeSlots = new Set<SlotKey>();
    for (const part of String(s.speakerSlot || '').split('|').map(x => x.trim())) {
      const mapped = SPEAKER_SLOT_MAP[part];
      if (mapped) activeSlots.add(mapped);
    }
    for (const k of SLOT_KEYS) {
      const r = this.slots[k];
      if (!r) continue;
      if (r.scene) { r.holder.alpha = 1; continue; }
      let alpha = 1;
      if (activeSlots.size > 0 && !activeSlots.has(k)) alpha = 0.55;
      r.holder.alpha = alpha;
    }
    this.layout();
  }

  private async syncSlot(key: SlotKey, tok: SlotToken | null, gen: number): Promise<void> {
    const u = (tok?.t || '').trim();
    const anim = (tok?.a || '').trim();
    if (!u || u.toLowerCase() === 'heiping') {
      this.destroySlot(key);
      return;
    }
    const existing = this.slots[key];
    if (existing && existing.token === u) {
      if (anim && anim !== existing.curAnim) {
        existing.curAnim = anim;
        if (existing.l2d) await existing.l2d.playMotion(anim, true, 2);
        else if (existing.sp) safeSetAnimation(existing.sp, anim, true, ['idle']);
      }
      return;
    }
    this.destroySlot(key);
    try {
      const resolved = await this.resolveModel(u);
      if (this.destroyed || gen !== this.renderGen || this.slots[key]) return;
      const holder = new PIXI.Container();
      this.modelLayer?.addChild(holder);
      const isScene = (key === 'o' && !/_Dialog/i.test(u)) || /^L2D_H_/i.test(u) || /^SP_H_/i.test(u);
      const render: SlotRender = { token: u, kind: 'l2d', holder, l2d: null, sp: null, img: null, curAnim: anim, scene: isScene };
      if (resolved.kind === 'l2d' && resolved.model3) {
        const l2d = new L2DInstance(holder);
        await l2d.init({ model3Url: assetUrl(this.assetRoot, resolved.model3), coreUrl: coreUrlForAssetRoot(this.assetRoot) });
        if (this.destroyed || gen !== this.renderGen) { l2d.destroy(); holder.destroy({ children: true }); return; }
        render.kind = 'l2d';
        render.l2d = l2d;
        let pick = anim && l2d.animations.includes(anim) ? anim : '';
        if (!pick) pick = l2d.animations.includes('idle') ? 'idle' : l2d.animations[0];
        render.curAnim = pick;
        if (pick) void l2d.playMotion(pick, true, 2);
      } else if (resolved.kind === 'spine' && resolved.skel && resolved.atlas) {
        const media: ResolvedSpine = { kind: 'spine', skel: resolved.skel, atlas: resolved.atlas, pages: resolved.pages || [] };
        const assetData = await loadSpineFromMedia(`${this.assetRoot}|story|${u}`, this.assetRoot, media);
        if (this.destroyed || gen !== this.renderGen) return;
        const sp = new Spine(assetData.skeletonData);
        holder.addChild(sp);
        render.kind = 'spine';
        render.sp = sp;
        const pick = safeSetAnimation(sp, anim || 'idle', true, ['idle', 'normal']);
        render.curAnim = pick;
      } else {
        holder.destroy({ children: true });
        return;
      }
      this.slots[key] = render;
    } catch (err) {
      console.debug('[soulmaidenr] slot model load skipped:', u, err instanceof Error ? err.message : err);
    }
  }

  private destroySlot(key: SlotKey): void {
    const r = this.slots[key];
    if (!r) return;
    this.slots[key] = null;
    try { r.l2d?.destroy(); } catch { /* ignore */ }
    try { r.sp?.destroy(); } catch { /* ignore */ }
    try { r.holder.destroy({ children: true }); } catch { /* ignore */ }
  }

  layout(): void {
    if (!this.app || !this.modelLayer || this.destroyed) return;
    const rect = this.stage.getBoundingClientRect();
    const w = rect.width || 960;
    const h = rect.height || 540;
    if (w < 2 || h < 2) return;
    if (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h)) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    const xMap: Record<SlotKey, number> = { l: 0.24, m: 0.5, r: 0.76, o: 0.5 };
    for (const k of SLOT_KEYS) {
      const r = this.slots[k];
      if (!r) continue;
      const obj = r.l2d?.display || r.sp;
      if (!obj) continue;
      if (r.scene) {
        try {
          obj.scale.set(1, 1);
          obj.position.set(0, 0);
          const b = obj.getLocalBounds();
          if (b && b.width > 1 && b.height > 1) {
            const s = Math.max(w / b.width, h / b.height);
            obj.scale.set(s, s);
            obj.position.set(w / 2 - (b.x + b.width / 2) * s, h / 2 - (b.y + b.height / 2) * s);
            r.holder.alpha = 1;
          }
        } catch { /* ignore */ }
        continue;
      }
      const cx = w * xMap[k], bottomY = h * 0.96;
      const boxW = w * 0.42, boxH = h * 0.9;
      if (r.l2d?.display) {
        const b = r.l2d.display.getLocalBounds();
        if (b && b.width > 1 && b.height > 1) {
          const s = Math.min(boxW / b.width, boxH / b.height);
          r.l2d.display.scale.set(s);
          r.l2d.display.position.set(cx - (b.x + b.width / 2) * s, bottomY - (b.y + b.height) * s);
        }
      } else if (r.sp) {
        try {
          r.sp.skeleton.updateWorldTransform();
          const b = r.sp.skeleton.getBoundsRect();
          if (b && b.width > 1 && b.height > 1) {
            const s = Math.min(boxW / b.width, boxH / b.height);
            r.sp.scale.set(s, s);
            r.sp.position.set(cx - (b.x + b.width / 2) * s, bottomY - (b.y + b.height) * s);
          }
        } catch { /* ignore */ }
      }
    }
  }

  private stopBgm(): void {
    this.currentBgm = '';
    if (this.bgmAudio) { try { this.bgmAudio.pause(); } catch { /* ignore */ } this.bgmAudio = null; }
  }

  private playBgm(token: string): void {
    this.stopBgm();
    this.currentBgm = token;
    void this.audioUrl(token).then(url => {
      if (this.destroyed || this.currentBgm !== token) return;
      const a = new Audio(url);
      a.loop = true;
      a.volume = 0.32;
      this.bgmAudio = a;
      a.play().catch(() => { /* autoplay policy: starts on next user click */ });
    }).catch(() => { /* missing BGM */ });
  }

  private playVoice(token: string): void {
    if (this.voiceAudio) { try { this.voiceAudio.pause(); } catch { /* ignore */ } this.voiceAudio = null; }
    if (!token) return;
    void this.audioUrl(token).then(url => {
      if (this.destroyed) return;
      const a = new Audio(url);
      a.volume = 0.95;
      this.voiceAudio = a;
      a.play().catch(() => {});
    }).catch(() => {});
  }

  private playSfx(raw: string, loop: boolean): void {
    const parts = raw.split('|').map(s => s.trim()).filter(Boolean);
    for (const p of parts) {
      if (p.toLowerCase() === 'stop') {
        if (this.sfxLoopAudio) { try { this.sfxLoopAudio.pause(); } catch { /* ignore */ } this.sfxLoopAudio = null; }
        continue;
      }
      void this.audioUrl(p).then(url => {
        if (this.destroyed) return;
        const a = new Audio(url);
        a.loop = loop;
        a.volume = 0.6;
        if (loop) {
          if (this.sfxLoopAudio) { try { this.sfxLoopAudio.pause(); } catch { /* ignore */ } }
          this.sfxLoopAudio = a;
        }
        this.sfxPool.push(a);
        if (this.sfxPool.length > 24) this.sfxPool.splice(0, this.sfxPool.length - 24);
        a.play().catch(() => {});
      }).catch(() => {});
    }
  }

  private async stopAllAudio(): Promise<void> {
    this.stopBgm();
    if (this.voiceAudio) { try { this.voiceAudio.pause(); } catch { /* ignore */ } this.voiceAudio = null; }
    if (this.sfxLoopAudio) { try { this.sfxLoopAudio.pause(); } catch { /* ignore */ } this.sfxLoopAudio = null; }
    for (const a of this.sfxPool) { try { a.pause(); } catch { /* ignore */ } }
    this.sfxPool = [];
  }

  async next(): Promise<void> {
    if (this.index + 1 < this.steps.length) this.showStep(this.index + 1);
    else this.stopAuto();
    // Ensure audio starts after gesture if blocked earlier
    if (this.bgmAudio && this.bgmAudio.paused) this.bgmAudio.play().catch(() => {});
  }

  previous(): void {
    if (this.index > 0) this.showStep(this.index - 1);
  }

  restart(): void {
    this.stopAuto();
    this.stopAllAudio();
    this.showStep(0);
  }

  toggleAuto(): void {
    if (this.autoTimer !== null) {
      this.stopAuto();
      return;
    }
    this.autoBtn.textContent = '自动播放：开';
    this.autoTimer = window.setInterval(() => {
      if (this.index + 1 < this.steps.length) this.showStep(this.index + 1);
      else this.stopAuto();
    }, 4200);
  }

  stopAuto(): void {
    if (this.autoTimer !== null) { clearInterval(this.autoTimer); this.autoTimer = null; }
    this.autoBtn.textContent = '自动播放：关';
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopAuto();
    void this.stopAllAudio();
    this.events.abort();
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    for (const k of SLOT_KEYS) this.destroySlot(k);
    this.controls.destroy();
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
    delete (this.root as HTMLDivElement & { __soulStory?: SoulMaidenStoryPlayer }).__soulStory;
    this.root.remove();
  }
}
