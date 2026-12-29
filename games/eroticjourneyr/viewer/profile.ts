import { Spine } from '@pixi-spine/runtime-3.8';
import {
  SpineCanvasStage, acquireSpine, releaseSpine, playSpineAnim, pickSkin,
  type SpineAsset, type SpineModelFiles,
} from './spine38.ts';

interface PlayerModelInfo {
  kind?: string;
  file?: string;
  model?: string;
  files?: SpineModelFiles;
  defaultAnimation?: string;
  initialSkinName?: string;
  animations?: string[];
}

interface CharacterItem {
  id: string;
  name?: string;
  jpName?: string;
  bio?: string;
  icon?: string;
  collected?: boolean;
  portraits?: Array<{ phase?: string; model?: string }>;
  cg?: unknown[];
  voices?: unknown[];
  motions?: unknown[];
  stories?: string[];
}

interface GameLibrary {
  characters?: CharacterItem[];
  stories?: Array<{ character?: string; characters?: string[] }>;
  skeletons?: Array<{ id?: string; kind?: string }>;
}

/** Spine 3.8 binary player used for standing portraits and R18 dynamic motions. */
export class EjrSpinePlayer {
  host: HTMLElement;
  stage: SpineCanvasStage | null = null;
  sp: Spine | null = null;
  entry: SpineAsset | null = null;
  assetRoot = 'library/';
  currentAnim = '';
  animations: string[] = [];
  loadToken = 0;
  destroyed = false;
  fitMode: 'portrait' | 'motion' = 'portrait';
  private refitTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    (host as HTMLElement & { __ejrPlayer?: EjrSpinePlayer }).__ejrPlayer = this;
  }

  private ensureStage(): SpineCanvasStage {
    if (!this.stage || this.stage.destroyed) {
      this.stage = new SpineCanvasStage(this.host, 900, 720);
      this.stage.onTick = dt => { try { this.sp?.update(dt); } catch { /* ignore */ } };
    }
    return this.stage;
  }

  async load(model: PlayerModelInfo, options: { animation?: string; assetRoot?: string } = {}): Promise<void> {
    const token = ++this.loadToken;
    this.assetRoot = options.assetRoot || this.assetRoot || 'library/';
    const mid = String(model.model || model.file || '');
    this.fitMode = model.kind === 'motion' || /^m?\d{7}/.test(mid) ? 'motion' : 'portrait';
    const files = model.files;
    if (!files || !files.skel || !files.atlas) throw new Error('模型缺少本地 Spine 文件路径');
    const entry = await acquireSpine(this.assetRoot, files);
    if (this.destroyed || token !== this.loadToken) { releaseSpine(entry); return; }

    const stage = this.ensureStage();
    stage.resize();
    if (this.sp) {
      stage.holder.removeChild(this.sp);
      try { this.sp.destroy(); } catch { /* ignore */ }
      this.sp = null;
    }
    if (this.entry) releaseSpine(this.entry);
    this.entry = entry;
    this.sp = new Spine(entry.skeletonData);
    stage.holder.addChild(this.sp);
    if (model.initialSkinName) pickSkin(this.sp, entry, model.initialSkinName);

    this.animations = entry.animations;
    const wanted = options.animation || model.defaultAnimation || entry.defaultAnimation;
    this.currentAnim = playSpineAnim(this.sp, entry, wanted);
    this.syncSelects();
    this.layout();
    stage.renderNow();
    if (this.refitTimer) clearTimeout(this.refitTimer);
    this.refitTimer = setTimeout(() => { this.refitTimer = null; this.layout(); this.stage?.renderNow(); }, 300);
  }

  private syncSelects(): void {
    const pairs: Array<[string, string]> = [['inline-motion-stage', 'inline-animation-select'], ['motion-stage', 'animation-select']];
    for (const [stageId, selId] of pairs) {
      const stage = document.getElementById(stageId);
      if (!stage || !stage.contains(this.host)) continue;
      const sel = document.querySelector<HTMLSelectElement>(`#${selId}`);
      if (sel && this.animations.length) sel.value = this.currentAnim;
    }
  }

  layout(): void {
    if (!this.stage || !this.sp || this.stage.destroyed) return;
    this.stage.resize();
    const W = this.stage.screenW, H = this.stage.screenH;
    const sp = this.sp;
    try { sp.update(0); } catch { /* ignore */ }
    sp.skeleton.updateWorldTransform();
    const b = sp.getLocalBounds();
    const bw = Math.max(1, b.width || 1), bh = Math.max(1, b.height || 1);
    const isPortrait = this.fitMode === 'portrait';
    const availW = W * (isPortrait ? 0.90 : 0.95);
    const availH = H * (isPortrait ? 0.94 : 0.95);
    const s = Math.min(availW / bw, availH / bh);
    sp.scale.set(s, s);
    sp.position.set(W * 0.5 - (b.x + bw * 0.5) * s, H * 0.5 - (b.y + bh * 0.5) * s);
  }

  setAnimation(name: string): void {
    if (!this.sp || !this.entry || !name) return;
    this.currentAnim = playSpineAnim(this.sp, this.entry, name);
    this.syncSelects();
    this.layout();
    this.stage?.renderNow();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken++;
    if (this.refitTimer) { clearTimeout(this.refitTimer); this.refitTimer = null; }
    if (this.sp && this.stage) {
      try { this.stage.holder.removeChild(this.sp); this.sp.destroy(); } catch { /* ignore */ }
    }
    this.sp = null;
    if (this.entry) releaseSpine(this.entry);
    this.entry = null;
    this.stage?.destroy();
    this.stage = null;
    if ((this.host as HTMLElement & { __ejrPlayer?: EjrSpinePlayer }).__ejrPlayer === this) {
      delete (this.host as HTMLElement & { __ejrPlayer?: EjrSpinePlayer }).__ejrPlayer;
    }
  }
}

export function canonical(id: unknown): string | null {
  const s = String(id ?? '').trim().toLowerCase();
  if (s === 'main') return 'main';
  const m = /^([ch])(\d{1,10})$/.exec(s);
  if (!m) return null;
  return `${m[1]}${m[2]}`;
}

export function catalogCharacters(library: GameLibrary, opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter(character => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '剧情 总览 全部 h r18 story main'.includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name || '', character.jpName || '', character.bio || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const ids = JSON.parse(String(value || '[]')) as unknown[];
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
  label: '桃色西遊R（eroticjourneyr）',
  title: '桃色西遊R（eroticjourneyr）',
  favoriteKey: 'eroticjourneyr-favorites-v1',
  glyph: '🍑',
  storyHostId: 'ejr-reader',
  storyEngine: () => 'eroticjourneyr',
  Player: EjrSpinePlayer,
  createStoryPlayer: (_host: HTMLElement, _options: unknown, _metadata?: unknown) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '收录《桃色西遊R》92 名普通妖姬的动态 Spine 立绘与静态立绘写真、11 位女主角（共 31 组）R18 动态 Spine 模型（可切换 animation1 等全部动作）、31 张剧情 CG 封面，以及内置 48 篇完整未加密日文剧本（31 篇带语音/背景/镜头演出的 R18 Spine H 场景、2 篇序章与 15 篇角色短篇/日常物语）。',
  roleDescription: 'Spine 3.8 动态立绘 / R18 动态模型（可在预览上方下拉框切换全部动作）、静态立绘写真、剧情配音与内置日文剧本',
  note: '全部剧本、Spine 模型、CG 与语音均来自游戏公开资源 CDN，无需 DMM 登录或解锁；剧本原本即加密混淆，本地已解密并完整内置。模型与媒体文件已缓存于本地 library/ 目录。',
  voiceDescription: 'H 场景角色配音（按剧情分组，附日文台词）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'ejr-pos-',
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
  discoveryLabel: '检查线上资源并同步媒体',
  discoveryHint: '检查公开资源 CDN 可达性，并在后台补齐本地模型、图片与语音。',
  missingStoryMessage: '该角色暂无直接关联的收录剧情（可在「总览」或剧情分类筛选中浏览全部 48 篇）。',
  missingCgMessage: '该角色暂无收录静态 CG（动态资源请见动态 CG 标签页）。',
  rarities: [],
  scopes: {
    all: { label: '全部资源（模型 / 立绘 / CG / 语音 / 剧本）' },
    portraits: { label: '普通角色动态立绘与头像' },
    motions: { label: 'R18 动态模型（31 组）' },
    cg: { label: '静态 CG、立绘写真、头像与背景' },
    stories: { label: '剧情（48 篇已内置）与背景' },
    voices: { label: '剧情角色配音（mp3）' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: CharacterItem) => {
    const slotCount = (character.portraits || []).length;
    const motionCount = (character.motions || []).length;
    return `${character.name || character.id} · Spine 3.8${slotCount > 1 ? ` · ${slotCount} 组模型` : ''}${motionCount ? ` · ${motionCount} 项动态预览` : ''}`;
  },
};

export default profile;
