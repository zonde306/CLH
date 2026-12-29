import { DokyuseiPlayer } from './player.ts';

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
  sortOrder?: number;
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
    idSet ? idSet.has(String(s.id)) : (Array.isArray(s.characters) && s.characters.includes(character.id)),
  );
  const sortedStories = [...stories].sort((a, b) => {
    const sa = Number(a.sortOrder), sb = Number(b.sortOrder);
    if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) return sa - sb;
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
  label: '同級生 あわい（Dokyusei Awai）',
  title: '同級生 あわい',
  favoriteKey: 'dokyusei-favorites-v1',
  glyph: '❀',
  storyHostId: 'dokyusei-reader',
  storyEngine: () => 'dokyusei',
  Player: DokyuseiPlayer,
  createStoryPlayer: () => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏《同級生 あわい》内置全量角色立绘、H 静态 CG、连续帧动态 H 场景（anime 序列帧动画）、角色语音与全部未解锁日文内置剧本（初见、好感度、H 场景、活动与教学剧情），支持背景、立绘站位、CG 切换、序列帧动画、BGM 与音效同步播放。',
  roleDescription: '多套立绘原图切换、动态序列帧 CG 鉴赏（支持帧率切换）、H CG 静态画廊、内置剧情与角色语音',
  note: '剧本与媒体均已本地化（无需 DMM 登录或账号鉴权）；ADV 支持自动播放、进度跳转、台词记录、静音、全屏与键盘方向键翻页。',
  voiceDescription: '角色展示、触摸等内置日语语音（本地 .m4a 音频直接播放）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  discoveryLabel: '同步资源与重建内置目录',
  discoveryHint: '从公开 CDN 同步 AssetBundle、导出媒体并重建全部未解锁剧本（无需账号或 Cookie；下载经日本代理加速）。',
  discoveryIds: false,
  portraitStatus: (character: CharacterLike) => {
    const slots = (character.portraits || []).length;
    return `立绘 ${slots} 张 · 动态序列帧 ${(character.motions || []).length} 组 · 静态 CG ${(character.cg || []).length} 张`;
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
    dynamicFilter: true,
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
