const canonical = (id: unknown) => typeof id === 'string' && (/^main$/.test(id) || /^\d{4,6}$/.test(id)) ? id : null;
export function catalogCharacters(library, { tab = 'characters', favorites = new Set(), query = '', availability = 'all', rarity = 'all' }: any = {}) {
  const search = query.trim().toLowerCase();
  return (library.characters || []).filter(c => (tab !== 'favorites' || favorites.has(c.id))
    && (availability !== 'saved' || c.collected) && (availability !== 'missing' || !c.collected)
    && (rarity === 'all' || (rarity === 'unknown' ? c.rarityId == null : String(c.rarityId) === String(rarity)))
    && (!search || [c.id, c.name, ...(c.nameAliases || [])].join(' ').toLowerCase().includes(search)));
}
export function readFavorites(value) { try { const ids = JSON.parse(value || '[]'); return new Set<string>(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []); } catch { return new Set<string>(); } }
export function readRoute(hash) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  return { tab: allowed.includes(page) ? page : 'characters', id: allowed.includes(page) ? canonical(id) : null,
    section: ['stories', 'voices'].includes(section) ? section : 'presentation' };
}
export const routeHash = (tab, id, section = 'presentation') => '#' + tab + (id ? '/' + id + '/' + section : '');
export const roleContent = (library, character) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter(s => s.character === character.id),
  voices: (library.audio || []).filter(a => a.character === character.id && a.context === 'character'),
  motions: []
});
export default {
  label: 'イヴンタイト', title: 'IV-N-TIGHT', favoriteKey: 'ivn-favorites-v1', glyph: '✧',
  description: '选择角色，鉴赏立绘、CG、剧情和语音。', roleDescription: '立绘、CG、剧情与语音鉴赏',
  note: '每张角色卡独立收藏和下载；刷新完整资源目录可同步新增角色与剧情。',
  discoveryHint: '留空刷新完整资源目录，自动索引新角色、头像与剧情。', voiceDescription: '角色日常语音。剧情配音只在对应章节中播放。',
  requiresCompleteStories: false,
  features: { presentation: true, sections: true, voices: true, stories: true, motions: false, dynamicCg: false, discovery: true, rarity: true, artists: false },
  rarities: [{ id: 3, label: '3★' }, { id: 2, label: '2★' }, { id: 1, label: '1★' }],
  scopes: { all: { label: '角色资源' }, portraits: { label: '立绘' }, cg: { label: 'CG' }, stories: { label: '剧情' }, voices: { label: '角色语音' } },
  catalogCharacters, readFavorites, readRoute, routeHash, roleContent,
  portraitStatus: c => (c.portraits || []).length ? '已保存 ' + c.portraits.length + ' 张立绘' : '暂无已保存的立绘。'
};
