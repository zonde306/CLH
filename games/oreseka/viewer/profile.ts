import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, safeSetAnimation, placeSpine, assetUrl,
  type ResolvedSpine, type BoundsBox,
} from './spine41.ts';

interface ModelInfo {
  id?: string;
  kind?: string;
  file?: string;
  mk?: string;
  u?: string;
  spineKind?: string;
  charId?: number | string;
  defaultAnimation?: string;
  animations?: string[];
}

export function canonical(id: unknown): string | null {
  const s = String(id ?? '').trim().toLowerCase();
  if (s === 'main') return 'main';
  const m = /^c?(\d{1,2})$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 1 || n > 30) return null;
  return `c${String(n).padStart(2, '0')}`;
}

/** Spine 4.1 player used by the shell for portrait previews and R18 motion previews. */
export class OresekaSpinePlayer {
  host: HTMLElement;
  app: any = null;
  sp: any = null;
  container: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  currentAnim = '';
  lastMk = '';
  lastU = '';
  animations: string[] = [];
  loop = true;
  resizeObs: ResizeObserver | null = null;
  rafId: number | null = null;
  lastTime = 0;
  loadToken = 0;
  destroyed = false;
  bounds: BoundsBox = { x: 0, y: 0, width: 1000, height: 1800 };

  constructor(host: HTMLElement) {
    this.host = host;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.style.overflow = 'hidden';
    this.resolveMedia = makeMediaResolver('library/');
    (host as HTMLElement & { __oresekaPlayer?: OresekaSpinePlayer }).__oresekaPlayer = this;
    this.ensureApp();
  }

  ensureApp(): void {
    if (this.app) return;
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || 800));
    const h = Math.max(320, Math.round(rect.height || 600));
    this.app = new PIXI.Application({
      width: w, height: h, backgroundAlpha: 0, antialias: true, autoStart: false,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    this.app.view.style.width = '100%';
    this.app.view.style.height = '100%';
    this.app.view.style.display = 'block';
    this.host.replaceChildren(this.app.view);
    this.container = new PIXI.Container();
    this.app.stage.addChild(this.container);
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(this.host);
    this.startLoop();
  }

  startLoop(): void {
    const tick = (now: number) => {
      if (this.destroyed || !this.app) { this.rafId = null; return; }
      this.rafId = requestAnimationFrame(tick);
      const dt = this.lastTime ? Math.min(0.1, (now - this.lastTime) / 1000) : 1 / 60;
      this.lastTime = now;
      try { this.sp?.update(dt); } catch { /* ignore */ }
      try { this.app.render(); } catch { /* ignore */ }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  layout(): void {
    if (!this.app || !this.sp) return;
    const rect = this.host.getBoundingClientRect();
    const w = rect.width || 800;
    const h = rect.height || 600;
    if (rect.width > 1 && rect.height > 1 && (this.app.renderer.width !== Math.round(w) || this.app.renderer.height !== Math.round(h))) {
      this.app.renderer.resize(Math.round(w), Math.round(h));
    }
    placeSpine(this.sp, this.bounds, 'contain', w / 2, h / 2, w, h, 0.98);
  }

  async load(model: ModelInfo, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);
    const mk = model.mk === 'r18' || model.spineKind === 'cg' ? 'r18' : 'portrait';
    const u = model.u || String(model.charId || '').replace(/^c0*/i, '');
    if (!u) throw new Error('模型缺少角色编号');
    this.lastMk = mk;
    this.lastU = u;
    const res = await this.resolveMedia(mk, u);
    if (this.destroyed || token !== this.loadToken) return;
    if (res.kind !== 'spine') throw new Error('模型响应不是 Spine');
    const assetData = await loadSpineFromMedia(`${this.assetRoot}|${mk}|${u}`, this.assetRoot, res as ResolvedSpine);
    if (this.destroyed || token !== this.loadToken) return;

    this.ensureApp();
    if (this.sp && this.container) {
      this.container.removeChild(this.sp);
      this.sp.destroy();
    }
    this.sp = createSpine41(assetData);
    this.bounds = assetData.bounds;
    this.animations = assetData.animations;
    this.container?.addChild(this.sp);

    const wanted = options.animation || model.defaultAnimation || '';
    const fallback = mk === 'r18' ? ['normal'] : ['idle'];
    this.currentAnim = safeSetAnimation(this.sp, wanted, this.loop, fallback);
    this.syncSelects(mk);
    this.layout();
    try { this.app?.render(); } catch { /* ignore */ }
  }

  private syncSelects(mk: string): void {
    if (mk !== 'r18') return;
    const pairs: Array<[string, string]> = [['inline-motion-stage', 'inline-animation-select'], ['motion-stage', 'animation-select']];
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.getElementById(selId) as HTMLSelectElement | null;
      if (sel) {
        sel.replaceChildren(...this.animations.map(a => new Option(a, a)));
        sel.value = this.currentAnim;
      }
    }
  }

  setAnimation(name: string): void {
    if (!this.sp || !name) return;
    this.currentAnim = safeSetAnimation(this.sp, name, this.loop, this.currentAnim ? [this.currentAnim] : ['idle', 'normal']);
    this.layout();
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
    if ((this.host as HTMLElement & { __oresekaPlayer?: unknown }).__oresekaPlayer === this) {
      delete (this.host as HTMLElement & { __oresekaPlayer?: unknown }).__oresekaPlayer;
    }
  }
}

export function catalogCharacters(library: any, opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '主线 剧情总览 main story'.includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.bio || ''].join(' ').toLowerCase();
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
    voices: character.voices || [],
    motions: character.motions || [],
  };
};

export default {
  label: '俺が世界で唯一の鍛冶師になった？（オレ鍛冶）',
  title: '俺鍛冶（OreSeka）',
  favoriteKey: 'oreseka-favorites-v1',
  glyph: '⚒',
  storyHostId: 'oreseka-reader',
  storyEngine: () => 'oreseka',
  Player: OresekaSpinePlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏《俺が世界で唯一の鍛冶師になった？》30 位角色动态立绘（Spine 4.1）、28 组 R18 动态 CG（多阶段动作切换）、静态卡面与情景 CG、角色语音，以及内置 72 篇全量日文剧本（44 主线 + 28 H 剧情，支持动态立绘/R18 Spine、BGM、语音与喘息循环配音同步）。',
  roleDescription: 'Spine 4.1 动态立绘、R18 动态 CG（normal / harder / dash / done 等多动作切换，点击「动态 CG」标签页鉴赏）、角色语音与 7 篇内置剧情',
  note: '全部资源与剧本来自游戏公开 CDN（oreseka-resources.banzai-soft.net），无需 DMM 登录或 Cookie。剧本已内置 72 篇；立绘与动态 CG 的 Spine 模型、背景与剧情配音按需实时解包并缓存到本地 library/。',
  voiceDescription: '角色语音（キャラクターボイス 1–5 / 切り込み / 好感礼物语音，已解包为本地 m4a）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'oreseka-pos-',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: true,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录与剧本',
  discoveryHint: '从公开 CDN 重新拉取 Luban 配置表、日文剧情 Timeline 与本地化表，无需 DMM 登录或 Cookie。',
  missingStoryMessage: '该角色暂无收录剧情（主线可在「メインストーリー」总览中阅读）。',
  missingCgMessage: '该角色暂无额外静态 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与卡面' },
    motions: { label: 'R18 动态 CG' },
    cg: { label: '情景 CG' },
    stories: { label: '剧情（已内置）' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const r18Count = (character.motions || []).filter((m: { mk?: string }) => m.mk === 'r18').length;
    return `${character.name} · Spine 4.1 动态立绘${r18Count ? ` · ${r18Count} 组 R18 动态模型` : ''}`;
  },
};

export { assetUrl };
