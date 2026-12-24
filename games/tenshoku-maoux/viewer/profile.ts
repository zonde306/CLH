const canonical = (id: unknown) => typeof id === 'string' && /^\d{1,6}$/.test(id) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', rarity = 'all' }: any = {}) {
  const search = query.trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (rarity === 'all' || (rarity === 'unknown' ? character.rarityId == null : String(character.rarityId) === String(rarity)))
    && (!search || [character.id, character.name, ...(character.nameAliases || [])].join(' ').toLowerCase().includes(search)));
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []);
  } catch { return new Set(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  return {
    tab: allowed.includes(page) ? page : 'characters',
    id: allowed.includes(page) ? canonical(id) : null,
    section: ['stories', 'voices'].includes(section) ? section : 'presentation'
  };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => {
  const skeletons = library.skeletons || [];
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories: (library.stories || []).filter((story: any) => story.character === character.id),
    voices: character.voices || [],
    motions: (character.motions || []).map((id: string) => skeletons.find((skeleton: any) => skeleton.id === id)).filter(Boolean)
  };
};

export default {
  label: '転職魔王X',
  title: 'TENSHOKU MAOU X',
  favoriteKey: 'tenshoku-maoux-favorites-v1',
  glyph: '♛',
  description: '选择角色，鉴赏立绘、CG、动态 CG、语音与剧情。',
  roleDescription: '角色立绘、CG、动态 CG、语音与剧情鉴赏',
  note: '角色、立绘、CG、动态 CG、语音与剧情均来自游戏公开资源；首次下载后保存在本地，可离线鉴赏。',
  voiceDescription: '角色对白与动态演出语音；剧情配音在剧情中播放。',
  requiresCompleteStories: false,
  features: {
    presentation: true, sections: true, voices: true, stories: true, motions: true,
    dynamicCg: true, staticCg: true, discovery: true, rarity: true, artists: false
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '匿名读取公开的游戏配置与主数据，更新角色、剧情与资源目录。',
  missingStoryMessage: '该角色暂无已保存的剧情。',
  missingCgMessage: '该角色暂无已保存的 CG。',
  rarities: [
    { id: 1, label: 'R' }, { id: 2, label: 'SR' }, { id: 3, label: 'LR' }, { id: 4, label: 'SP' }
  ],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与图标' },
    cg: { label: 'CG' },
    motions: { label: '动态 CG' },
    voices: { label: '角色语音' },
    stories: { label: '剧情' }
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    return count ? `已保存 ${count} 张表情立绘` : '暂无已保存的立绘。';
  }
};
