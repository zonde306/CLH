import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import {
  makeMediaResolver, loadSpineFromMedia, createSpine41, applySpineSkin, safeSetAnimation, placeSpine, assetUrl,
  type ResolvedSpine, type BoundsBox,
} from './spine41.ts';

interface ModelInfo {
  id?: string;
  kind?: string;
  mk?: string;
  u?: string;
  defaultAnimation?: string;
  initialSkinName?: string;
  animations?: string[];
}

interface CharacterItem {
  id: string;
  name?: string;
  bio?: string;
  icon?: string;
  collected?: boolean;
  hasDynamicCg?: boolean;
  portraits?: unknown[];
  cg?: unknown[];
  voices?: unknown[];
  motions?: unknown[];
  stories?: string[];
}

interface GameLibrary {
  characters?: CharacterItem[];
  stories?: Array<{ character?: string; characters?: string[] }>;
  skeletons?: unknown[];
  stats?: Record<string, number>;
}

/** Spine 4.1 player for standing UI portraits and StoryAnimation R18 Spine models. */
export class ConbiniSpinePlayer {
  host: HTMLElement;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sp: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  container: any = null;
  assetRoot = 'library/';
  resolveMedia: ReturnType<typeof makeMediaResolver>;
  currentAnim = '';
  lastMk = '';
  lastU = '';
  animations: string[] = [];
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
    (host as HTMLElement & { __conbiniPlayer?: ConbiniSpinePlayer }).__conbiniPlayer = this;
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
    // SAFETY: PIXI browser renderer view is an HTMLCanvasElement.
    const view = this.app.view as HTMLCanvasElement;
    view.style.width = '100%';
    view.style.height = '100%';
    view.style.display = 'block';
    this.host.replaceChildren(view);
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
    placeSpine(this.sp, this.bounds, 'contain', w / 2, h / 2, w, h, 0.96);
  }

  async load(model: ModelInfo, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    this.resolveMedia = makeMediaResolver(this.assetRoot);
    const kind = model.mk === 'portrait' || model.kind === 'portrait' ? 'portrait' : 'storySpine';
    const u = String(model.u || '').trim();
    if (!u) throw new Error('模型缺少资源路径');
    this.lastMk = kind;
    this.lastU = u;
    const res = await this.resolveMedia(kind, u);
    if (this.destroyed || token !== this.loadToken) return;
    if (res.kind !== 'spine') throw new Error('资源响应不是 Spine 模型');
    const assetData = await loadSpineFromMedia(`${this.assetRoot}|${kind}|${u}`, this.assetRoot, res as ResolvedSpine);
    if (this.destroyed || token !== this.loadToken) return;

    this.ensureApp();
    if (this.sp && this.container) {
      this.container.removeChild(this.sp);
      this.sp.destroy();
    }
    this.sp = createSpine41(assetData);
    if (model.initialSkinName) applySpineSkin(this.sp, model.initialSkinName);
    this.bounds = assetData.bounds;
    this.animations = assetData.animations;
    this.container?.addChild(this.sp);

    const wanted = options.animation || model.defaultAnimation || assetData.defaultAnimation || model.animations?.[0] || 'normal_idle';
    const loop = !/done$/i.test(wanted);
    this.currentAnim = safeSetAnimation(this.sp, wanted, loop, kind === 'portrait' ? ['normal_idle', 'idle'] : ['r18_pose1_normal', 'normal_idle', 'idle']);
    this.syncSelects(kind);
    this.layout();
    try { this.app.render(); } catch { /* ignore */ }
  }

  private syncSelects(mk: string): void {
    if (mk !== 'storySpine') return;
    const pairs: Array<[string, string]> = [['inline-motion-stage', 'inline-animation-select'], ['motion-stage', 'animation-select']];
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.querySelector<HTMLSelectElement>('#' + selId);
      if (sel && this.animations.length) {
        sel.replaceChildren(...this.animations.map(a => new Option(a, a)));
        sel.value = this.currentAnim;
      }
    }
  }

  setAnimation(name: string): void {
    if (!this.sp || !name) return;
    this.currentAnim = safeSetAnimation(this.sp, name, !/done$/i.test(name), [this.currentAnim || 'normal_idle']);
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
    if ((this.host as HTMLElement & { __conbiniPlayer?: unknown }).__conbiniPlayer === this) {
      delete (this.host as HTMLElement & { __conbiniPlayer?: unknown }).__conbiniPlayer;
    }
  }
}

export function canonical(id: unknown): string | null {
  const s = String(id ?? '').trim().toLowerCase();
  if (s === 'main') return 'main';
  const m = /^c?(\d{1,2})$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 1 || n > 52) return null;
  return `c${String(n).padStart(2, '0')}`;
}

export function catalogCharacters(library: GameLibrary, opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter(character => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '动态事件 cg 总览 活动 event main story'.includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name || '', character.bio || ''].join(' ').toLowerCase();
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

export const roleContent = (library: GameLibrary, character: CharacterItem) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter(s => s.character === character.id || (s.characters || []).includes(character.id));
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions: character.motions || [],
  };
};

const profile = {
  label: 'コンビニ少女R（conbinibishojor）',
  title: '便利店少女R（コンビニ少女R）',
  favoriteKey: 'conbinibishojor-favorites-v1',
  glyph: '🏪',
  storyHostId: 'conbini-reader',
  storyEngine: () => 'conbinibishojor',
  Player: ConbiniSpinePlayer,
  createStoryPlayer: (_host: HTMLElement, _options: unknown, _metadata?: unknown) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '收录《コンビニ少女R》52 名角色的 Spine 4.1.24 动态立绘（含多皮肤服装切换）、角色专属 R18 动态 Spine 剧情动画与活动事件动态 CG（normal / harder / dash / done 等动作可切换）、角色写真 CG 与缩略立绘、302 条角色日文语音与台词文本，以及内置 196 篇全量无和谐日文剧本（119 篇剧情 + 77 篇 R18 Spine H 场景，含背景、立绘动作与表情切换、BGM 和 Audio18 语音/音效同步播放）。',
  roleDescription: 'Spine 4.1 动态立绘（多皮肤）、R18 动态 Spine（点击「动态 CG」标签切换动作）、角色写真、角色语音与内置日文剧情',
  note: '剧本与立绘/语音来自游戏公开资源 CDN（mcs18.client-resource.astra-futura.com），无需 DMM 登录、Cookie 或账号解锁，未加密。剧本 196 篇已完整内置；头像、静态 CG、语音与 BGM 已预解包在本地 library/media/，Spine 模型按需实时解包并缓存。',
  voiceDescription: '角色语音（问候、触摸、抽卡等语音 m4a，附日文台词文本）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'conbini-pos-',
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
  discoveryLabel: '检查线上资源目录并刷新本地媒体',
  discoveryHint: '检查公开 CDN catalog 是否可达，并补齐本地头像、CG、语音与 BGM 解包。无需 DMM 登录。',
  missingStoryMessage: '该角色暂无关联的收录剧情（完整 196 篇可在「动态事件 / 剧情总览」或目录中阅读）。',
  missingCgMessage: '该角色暂无收录静态写真 CG（动态 R18 动画请见动态 CG 标签页）。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '动态立绘（Spine）' },
    motions: { label: 'R18 动态 CG（Spine）' },
    cg: { label: '角色写真与背景图' },
    stories: { label: '剧情（已内置 196 篇）' },
    voices: { label: '角色语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: CharacterItem) => {
    const skinCount = (character.portraits || []).length;
    const motionCount = (character.motions || []).length;
    return `${character.name || character.id} · Spine 4.1 动态立绘${skinCount > 1 ? `（${skinCount} 套皮肤）` : ''}${motionCount ? ` · ${motionCount} 组动态 CG` : ''}`;
  },
};

export default profile;
export { assetUrl };
