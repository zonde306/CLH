const canonical = (id: unknown) => typeof id === 'string' && /^\d{1,6}$/.test(id) ? id : null;

export function catalogCharacters(library, { tab = 'characters', favorites = new Set(), query = '', availability = 'all', rarity = 'all' }: any = {}) {
  const search = query.trim().toLowerCase();
  return (library.characters || []).filter(c => (tab !== 'favorites' || favorites.has(c.id))
    && (availability !== 'saved' || c.collected) && (availability !== 'missing' || !c.collected)
    && (rarity === 'all' || (rarity === 'unknown' ? c.rarityId == null : String(c.rarityId) === String(rarity)))
    && (!search || [c.id, c.name, ...(c.nameAliases || [])].join(' ').toLowerCase().includes(search)));
}

export function readFavorites(value) {
  try {
    const ids = JSON.parse(value || '[]');
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []);
  } catch { return new Set(); }
}

export function readRoute(hash) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  return {
    tab: allowed.includes(page) ? page : 'characters',
    id: allowed.includes(page) ? canonical(id) : null,
    section: ['stories', 'voices'].includes(section) ? section : 'presentation'
  };
}

export const routeHash = (tab, id, section = 'presentation') => '#' + tab + (id ? '/' + id + '/' + section : '');

export const roleContent = (library, character) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter(s => s.character === character.id),
  voices: (library.audio || []).filter(a => a.character === character.id && a.context === 'character'),
  motions: (library.skeletons || []).filter(model => model.kind === 'cg'
    && (model.character === character.id || (model.characters || []).includes(character.id)))
});

export default {
  label: '魔物娘TDX', title: 'MONSTER MUSUME TDX', favoriteKey: 'monmusutdx-favorites-v1', glyph: '♞',
  description: '选择角色，鉴赏立绘、CG、角色语音与剧情。',
  roleDescription: '角色立绘、CG、语音与剧情鉴赏',
  note: '角色立绘、动态 CG、语音、背景与剧情均来自游戏公开资源包；首次下载后保存在本地，可离线鉴赏。',
  voiceDescription: '角色自我介绍、日常与战斗语音；剧情配音在剧情中播放。',
  requiresCompleteStories: false,
  features: { presentation: true, sections: true, voices: true, stories: true, motions: true, dynamicCg: true, discovery: true, rarity: true, artists: false },
  missingStoryMessage: '暂无已保存的角色剧情。',
  missingCgMessage: '当前角色暂无已保存的 CG。',
  rarities: [
    { id: 5460818, label: 'SSR' }, { id: 21330, label: 'SR' }, { id: 18514, label: 'HR' },
    { id: 82, label: 'R' }, { id: 1853849455, label: '未知' }
  ],
  scopes: {
    all: { label: '角色资源' },
    portraits: { label: '立绘与头像' },
    cg: { label: 'CG' },
    motions: { label: '动态 CG' },
    voices: { label: '角色语音' },
    stories: { label: '剧情' }
  },
  catalogCharacters, readFavorites, readRoute, routeHash, roleContent,
  portraitStatus: c => (c.portraits || []).length ? '已保存 ' + c.portraits.length + ' 项立绘' : '暂无已保存的立绘。'
};
