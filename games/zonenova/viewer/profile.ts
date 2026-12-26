import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, safeSetAnimation, placeSpine,
  type ResolvedSpine,
} from './spine41.ts';

interface ModelInfo {
  id?: string;
  kind?: string;
  file?: string;
  character?: string;
  charId?: number | string;
  cgIndex?: number | string;
  spineKind?: string;
  defaultAnimation?: string;
  animations?: string[];
}

/** Single-model Spine 4.1 viewer used by the shell for portrait and motion previews. */
export class ZonenovaSpinePlayer {
  host: HTMLElement;
  app: any = null;
  sp: any = null;
  container: any = null;
  assetRoot = 'library/';
  resolveMedia: (kind: string, u: string) => Promise<any>;
  currentAnim = '';
  loop = true;
  resizeObs: ResizeObserver | null = null;
  rafId: number | null = null;
  lastTime = 0;
  loadToken = 0;
  destroyed = false;
  boxW = 1280;
  boxH = 720;
  mode: 'contain' | 'bottom' = 'contain';

  constructor(host: HTMLElement) {
    this.host = host;
    // Preserve shell's .portrait-motion{position:absolute;inset:0 0 34px} layout.
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    this.ensureApp();
  }

  ensureApp(): void {
    if (this.app) return;
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || this.host.clientWidth || 800));
    const h = Math.max(320, Math.round(rect.height || this.host.clientHeight || 600));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true, autoStart: false, resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    this.app.view.style.width = '100%';
    this.app.view.style.height = '100%';
    this.app.view.style.display = 'block';
    this.host.replaceChildren(this.app.view);
    this.container = new PIXI.Container();
    this.app.stage.addChild(this.container);
    this.resizeObs = new ResizeObserver(() => this.onResize());
    this.resizeObs.observe(this.host);
    (this.host as HTMLElement & { __znPlayer?: ZonenovaSpinePlayer }).__znPlayer = this;
    this.startLoop();
  }

  onResize(): void {
    if (!this.app || !this.sp) return;
    const rect = this.host.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.app.renderer.resize(Math.round(rect.width), Math.round(rect.height));
    this.layoutModel();
  }

  layoutModel(): void {
    if (!this.app || !this.sp) return;
    this.app.renderer.resize(Math.max(1, this.app.renderer.width), Math.max(1, this.app.renderer.height));
    const w = this.host.getBoundingClientRect().width || this.app.renderer.width;
    const h = this.host.getBoundingClientRect().height || this.app.renderer.height;
    const viewW = w;
    const viewH = h;
    if (this.mode === 'bottom') {
      placeSpine(this.sp, this.spBounds, 'bottom', viewW / 2, viewH * 0.99, viewW, viewH * 0.94, 0.95);
    } else {
      placeSpine(this.sp, this.spBounds, 'contain', viewW / 2, viewH / 2, viewW, viewH, 0.96);
    }
  }

  spBounds = { x: 0, y: 0, width: 1000, height: 2000 };

  startLoop(): void {
    const tick = (now: number) => {
      if (this.destroyed || !this.app) return;
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTime ? Math.min(0.1, (now - this.lastTime) / 1000) : 1 / 60;
      this.lastTime = now;
      if (this.sp) {
        try { this.sp.update(dt); } catch { /* ignore */ }
      }
      try { this.app.render(); } catch { /* ignore */ }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  async load(model: ModelInfo, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    const assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.assetRoot = assetRoot;
    this.resolveMedia = makeMediaResolver(assetRoot);
    const isCg = model.spineKind === 'cg' || model.id?.startsWith('cgmotion-');
    const charId = String(model.charId || model.character || '').replace(/^.*-/, '');
    const kind = isCg ? 'cg' : 'portrait';
    const key = isCg ? `${charId}:${model.cgIndex || 1}` : charId;
    if (!charId || charId === 'undefined') throw new Error('模型缺少角色编号');

    const res = await this.resolveMedia(kind, key) as ResolvedSpine;
    const assetData = await loadSpineFromMedia(`${assetRoot}|${kind}|${key}`, assetRoot, res);
    if (this.destroyed || token !== this.loadToken) return;

    this.ensureApp();
    if (this.sp) {
      this.container.removeChild(this.sp);
      this.sp.destroy();
      this.sp = null;
    }
    this.sp = createSpine41(assetData);
    this.spBounds = assetData.bounds;
    this.mode = isCg ? 'contain' : 'contain';
    this.container.addChild(this.sp);

    // Keep shell's <select> options synchronized with actual skeleton animations.
    const hostSelect = this.findShellSelect();
    if (hostSelect && isCg) {
      const cur = options.animation || model.defaultAnimation || '1';
      if (!Array.from(hostSelect.options).some(o => o.value === cur)) {
        hostSelect.replaceChildren(...assetData.animations.map(a => new Option(a, a)));
      }
      hostSelect.value = assetData.animations.includes(cur) ? cur : (assetData.animations[0] || '1');
    }
    const wanted = (hostSelect && assetData.animations.includes(hostSelect.value)) ? hostSelect.value : (options.animation || model.defaultAnimation || '');
    this.currentAnim = safeSetAnimation(this.sp, wanted, true);
    this.layoutModel();
    this.app.render();
  }

  findShellSelect(): HTMLSelectElement | null {
    // Only touch motion dialog / inline preview select when our canvas belongs to it.
    const inlineStage = document.getElementById('inline-motion-stage');
    const modalDialog = document.getElementById('motion-dialog');
    if (inlineStage && inlineStage.contains(this.host)) return document.getElementById('inline-animation-select') as HTMLSelectElement | null;
    if (modalDialog && modalDialog.contains(this.host)) return document.getElementById('animation-select') as HTMLSelectElement | null;
    return null;
  }

  setAnimation(name: string): void {
    if (!this.sp || !name) return;
    this.currentAnim = safeSetAnimation(this.sp, name, true);
    this.layoutModel();
    try { this.app?.render(); } catch { /* ignore */ }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    try { this.sp?.destroy(); } catch { /* ignore */ }
    this.sp = null;
    try { this.app?.destroy(true, { children: true, texture: false, baseTexture: false }); } catch { /* ignore */ }
    this.app = null;
  }
}

const canonical = (id: unknown): string | null => {
  const s = String(id ?? '').trim();
  if (s === 'main') return s;
  return /^\d{1,5}$/.test(s) ? s : null;
};

export function catalogCharacters(library: any, opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '剧情总览 全部剧本 zonenova'.includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.nameZh || '', character.bio || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) as string[] : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let sec = resolvedId && allowedSections.includes(section) ? section : 'presentation';
  if (resolvedId === 'main' && section === 'presentation') sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id));
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: (character.voices && character.voices.length) ? character.voices : (character.voiceKeys || []).map((k: string) => ({ id: k, label: k, tag: k })),
    motions: character.motions || [],
  };
};

export default {
  label: 'ZoneNova（ゾーンノヴァ）',
  title: 'ZONENOVA',
  favoriteKey: 'zonenova-favorites-v1',
  glyph: '✦',
  storyHostId: 'zonenova-reader',
  storyEngine: () => 'zonenova',
  Player: ZonenovaSpinePlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏 ZoneNova（ゾーンノヴァ）74 位角色动态立绘（Spine 4.1）、H 动态 CG（Spine）、点击互动 CG（互动反馈与循环配音）、角色语音，以及内置 600+ 篇全量剧本（含全部未解锁主线、好感、活动与 H 剧情，支持背景、BGM、多角色动态立绘/动态 CG、日/中双语切换与语音同步）。',
  roleDescription: '动态立绘（Spine）与动态 CG（Spine 动作切换）、点击互动 CG 弹窗、角色语音（点击后即时从公开 CDN 拉取 m4a）',
  note: '全部资源与剧本来来自游戏公开 CloudFront CDN，无需 DMM 登录或 Cookie。主数据与 AVG 数据表已解密并内置全部剧本；立绘、动态 CG、背景、语音与 BGM 按需实时解包，点击「下载角色资源」可离线缓存。',
  voiceDescription: '角色语音（问候 / 好感 / 战斗 / 互动配音等，点击「下载角色语音」可一次性解出该角色全部语音 m4a）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'zonenova-pos-',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: false,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录与剧本',
  discoveryHint: '从公开 CDN 重新拉取主数据、AVG 剧本表与互动 CG 配置，无需 DMM 登录或 Cookie。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '该角色暂无动态 CG 模型（可尝试上方「互动 CG」按钮）。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与头像' },
    motions: { label: '动态 CG' },
    cg: { label: '动态 CG' },
    stories: { label: '剧情（已内置）' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const icg = character.interactiveCgCount || 0;
    return `${character.name}${character.nameZh && character.nameZh !== character.name ? `（${character.nameZh}）` : ''} · 动态立绘可切换 8 个动作${icg ? ` · 支持 ${icg} 组点击互动 CG` : ''}`;
  },
};
