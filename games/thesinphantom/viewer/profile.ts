import { SinPhantomPlayer } from './player.ts';

interface CharacterLike {
  id: string;
  name?: string;
  desc?: string;
  collected?: boolean;
  hasDynamicCg?: boolean;
  portraits?: unknown[];
  cg?: unknown[];
  motions?: unknown[];
  voices?: unknown[];
  storyIds?: string[];
  characters?: string[];
  [key: string]: unknown;
}

export function canonical(id: unknown): string | null {
  const s = String(id ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'main') return 'main';
  if (/^\d+$/.test(s)) return String(Number(s));
  return s.replace(/[^a-z0-9_-]/g, '') || null;
}

export function catalogCharacters(
  library: { characters?: CharacterLike[] } | null | undefined,
  opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string; dynamicOnly?: boolean } = {},
): CharacterLike[] {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', dynamicOnly = false } = opts || {};
  const q = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter(c => {
    if (tab === 'favorites' && !favorites.has(c.id)) return false;
    if (availability === 'saved' && !c.collected) return false;
    if (availability === 'missing' && c.collected) return false;
    if (dynamicOnly && !c.hasDynamicCg) return false;
    if (!q) return true;
    const hay = `${c.id} ${c.name || ''} ${c.desc || ''}`.toLowerCase();
    return hay.includes(q);
  });
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const arr = JSON.parse(String(value || '[]'));
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.map(canonical).filter((v): v is string => Boolean(v)));
  } catch { return new Set(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const tab = page === 'favorites' ? 'favorites' : 'characters';
  const cid = id ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  const sec = allowedSections.includes(section) ? section : 'presentation';
  return { tab, id: cid, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation'): string =>
  `#${tab === 'favorites' ? 'favorites' : 'characters'}${id ? `/${id}/${section || 'presentation'}` : ''}`;

export const roleContent = (library: { stories?: CharacterLike[] } | null | undefined, character: CharacterLike) => {
  const allStories = library?.stories || [];
  const idSet = Array.isArray(character.storyIds) && character.storyIds.length ? new Set(character.storyIds) : null;
  const stories = allStories.filter(s =>
    idSet ? idSet.has(s.id) : (Array.isArray(s.characters) && s.characters.includes(character.id)) || s.id === character.id,
  );
  const sortedStories = [...stories].sort((a, b) => {
    const na = Number(a.id), nb = Number(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a.id).localeCompare(String(b.id));
  });
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories: sortedStories,
    voices: character.voices || [],
    motions: character.motions || [],
  };
};

export default {
  label: '華京夜探',
  title: 'The Sin Phantom（華京夜探）',
  favoriteKey: 'thesinphantom-favorites-v1',
  glyph: '✦',
  storyHostId: 'thesinphantom-reader',
  storyEngine: () => 'thesinphantom',
  Player: SinPhantomPlayer,
  createStoryPlayer: () => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏《華京夜探（The Sin Phantom）》26 个 Spine 4.1 动态立绘、37 组 R18 动态 CG Spine 模型（多阶段动作 1/2/3/4 切换）、30 位角色高清卡面立绘与 R18 卡面原图、455 条角色语音，以及 307 篇 100% 内置未解锁剧本（主线 202、活动 66、角色 H 剧情 39 篇，支持多立绘同框站位、背景、BGM、音效与 1,014 段全日语配音）。',
  roleDescription: '动态立绘（Spine 动作切换）/ 卡面立绘 / R18 立绘标签切换、R18 动态 CG（下方动作下拉框切换阶段，可放大预览）、静态卡面原图画廊、内置剧情与角色语音',
  note: '全部剧本、立绘、动态 CG、图片与音频均已本地化内置（无需 DMM 登录，无需联网拉取）；立绘含卡面与 R18 静态切换，动态 CG 通过动作下拉框切换阶段。',
  voiceDescription: '角色触摸、必杀技、好感等语音（本地音频直接播放）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  discoveryLabel: '同步资源与重建内置目录',
  discoveryHint: '从公开 CDN 增量同步最新 AssetBundle 与剧本目录（无需账号或 Cookie）。',
  discoveryIds: false,
  portraitStatus: (character: CharacterLike) => {
    const slots = (character.portraits || []) as Array<{ model?: string; phase?: string }>;
    const sp = slots.some(p => p.model) ? '动态立绘已内置' : '动态立绘未实装';
    const h = (character.motions || []).length;
    return `${sp} · R18 动态模型 ${h} 组`;
  },
  features: {
    sections: true,
    presentation: true,
    stories: true,
    voices: true,
    portrait: true,
    staticCg: true,
    dynamicCg: true,
    motions: true,
    artists: false,
    rarity: false,
    dynamicFilter: false,
    discovery: true,
  },
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与头像' },
    motions: { label: '动态 CG' },
    cg: { label: '静态卡面' },
    voices: { label: '角色语音' },
    stories: { label: '剧情（已内置）' },
  },
  canonical,
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
};
