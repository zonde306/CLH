import { DemoinnPlayer } from './player.ts';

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
    idSet ? idSet.has(s.id) : (Array.isArray(s.characters) && s.characters.includes(character.id)),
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
  label: 'Demon Inspector（デモインスペクター）',
  title: 'Demon Inspector（魔姫狩人）',
  favoriteKey: 'demoinn-favorites-v1',
  glyph: '✦',
  storyHostId: 'demoinn-reader',
  storyEngine: () => 'demoinn',
  Player: DemoinnPlayer,
  createStoryPlayer: () => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏 Demon Inspector（魔姫狩人）69 位角色（含 68 个 Spine 4.0 动态立绘与立绘原图）、130 个 Spine 动态 CG / 卡面模型、高清 HCG 静态场景插画、约百段 MP4 H 动画、1,160 条角色语音，以及全量内置未解锁日文剧本（主线、角色羁绊、H 场景与活动剧情，支持站位立绘、动态 CG、背景、BGM、音效与视频同步播放）。',
  roleDescription: '动态立绘（Spine 4.0 动作切换）与立绘原图切换、多阶段动态场景（下方动作下拉框切换）、MP4 H 动画预览、HCG 静态原图画廊、内置剧情与角色语音',
  note: '剧本与全部媒体均已本地化内置（无需 DMM 登录，无需联网）；ADV 支持自动播放、跳转进度与全屏观看。',
  voiceDescription: '角色触摸、技能、战斗等内置日语语音（本地 .m4a 音频直接播放）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  discoveryLabel: '同步资源与重建内置目录',
  discoveryHint: '从公开 CDN 同步最新 AssetBundle、导出媒体并重建内置剧本与角色目录（无需账号或 Cookie）。',
  discoveryIds: false,
  portraitStatus: (character: CharacterLike) => {
    const slots = (character.portraits || []) as Array<{ phase?: string }>;
    const sp = slots.some(p => p.phase === 'spine') ? '动态立绘已内置' : '静态立绘已内置';
    return `${sp} · 动态模型/视频 ${(character.motions || []).length} 项`;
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
  },
  canonical,
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
};
