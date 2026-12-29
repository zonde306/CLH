import { RenkakoukiMotionPlayer } from './video-player.ts';

const canonical = (id: unknown) => typeof id === 'string' && (/^(main|hero-\d+)$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', rarity = 'all', dynamicOnly = false }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter((c: any) =>
    (tab !== 'favorites' || favorites.has(c.id))
    && (availability !== 'saved' || c.collected)
    && (availability !== 'missing' || !c.collected)
    && (rarity === 'all' || rarity == null || String(c.rarityId || 'unknown') === String(rarity))
    && (!dynamicOnly || c.hasDynamicCg)
    && (!search || [c.id, c.name, c.description].filter(Boolean).join(' ').toLowerCase().includes(search)));
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  let resolvedSection = 'presentation';
  if (section === 'stories') resolvedSection = 'stories';
  else if (section === 'voices') resolvedSection = 'voices';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: resolvedSection };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedId = id || null;
  return `#${tab}${resolvedId ? `/${resolvedId}/${section}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const ids = Array.isArray(character?.storyIds) ? character.storyIds : [];
  let stories = (library?.stories || []).filter((s: any) => ids.includes(s.id));
  if (Array.isArray(character?.stories) && typeof character.stories[0] === 'object') stories = character.stories;
  return {
    portraits: character?.portraits || [],
    cg: character?.cg || [],
    stories,
    voices: character?.voices || [],
    motions: character?.motions || [],
  };
};

export default {
  label: '恋華煌姫（DMM R18）',
  title: 'RENKAKOUKI',
  favoriteKey: 'renkakouki-favorites-v1',
  glyph: '華',
  description: '恋華煌姫：武将娘（神姫）立绘、动态演出、语音、BGM、CG 与势力主线/主线章节/小剧场剧情鉴赏。',
  roleDescription: '立绘、动态演出、语音与剧情',
  note: '资源来自官方公开 CDN（DefaultPackage 与 RawPackage），无需登录即可全量拉取。',
  voiceDescription: '角色语音（N1 问候）、剧情语音与游戏 BGM。',
  requiresCompleteStories: false,
  motionLabel: '动态演出',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: true,
    discovery: true,
    rarity: true,
    artists: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录',
  discoveryHint: '从官方 CDN 重新读取资源版本、数据表、角色、立绘与剧本目录，不需要登录。',
  missingStoryMessage: '该角色暂无收录的剧情。',
  missingCgMessage: '该角色暂无静态 CG，可查看下方动态演出。',
  rarities: [
    { id: 'q5', label: '★5' },
    { id: 'q4', label: '★4' },
    { id: 'q3', label: '★3' },
    { id: 'q2', label: '★2' },
    { id: 'q1', label: '★1' },
  ],
  scopes: {
    all: { label: '获取全部资源' },
    portraits: { label: '立绘与图标' },
    cg: { label: '背景与 CG' },
    motions: { label: '动态演出视频' },
    voices: { label: '语音与音乐' },
    stories: { label: '剧情与背景' },
  },
  Player: RenkakoukiMotionPlayer,
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    if (!count) return '暂无立绘。';
    return `已收录 ${count} 张立绘`;
  },
};
