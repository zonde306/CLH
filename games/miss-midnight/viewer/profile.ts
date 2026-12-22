const canonical = (id: unknown) => typeof id === 'string' && (/^main$/.test(id) || /^\d{1,6}$/.test(id) || /^fairy-\d{1,6}$/.test(id)) ? id : null;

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
  stories: (library.stories || []).filter(s => s.character === character.id || (s.characters || []).includes(character.id)),
  voices: (library.audio || []).filter(a => a.character === character.id && a.context === 'character'),
  motions: []
});

const PROFILE_FIELDS = [
  ['serif', '台词'], ['flavor', '角色介绍'], ['race', '种族'], ['birthplace', '出身'],
  ['favorite_things', '喜欢的事物'], ['appearance_scenario', '外貌特征'], ['profile_height', '身高'],
  ['breast_size', '身材'], ['hobby', '兴趣'], ['related_characters', '相关角色']
];

function renderRole(character) {
  const desc = document.getElementById('role-description');
  if (!desc) return;
  const profile = character?.profile && typeof character.profile === 'object' ? character.profile : {};
  const rows = PROFILE_FIELDS.flatMap(([key, label]) => {
    const value = profile[key];
    if (typeof value !== 'string' || !value.trim() || value.trim() === '-') return [];
    return [{ label, value: value.trim() }];
  });
  let box = document.getElementById('miss-role-profile');
  if (!rows.length) { box?.remove(); return; }
  if (!box) {
    box = document.createElement('dl');
    box.id = 'miss-role-profile';
    box.className = 'miss-profile';
    desc.insertAdjacentElement('afterend', box);
  }
  box.replaceChildren(...rows.flatMap(row => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = row.label; dd.textContent = row.value;
    return [dt, dd];
  }));
}

export default {
  label: '午夜少女R', title: 'MIDNIGHT GIRLS R', favoriteKey: 'miss-midnight-favorites-v1', glyph: '☾',
  description: '选择角色，鉴赏立绘、CG、剧情简介和语音。',
  roleDescription: '立绘、CG、剧情简介与语音鉴赏',
  note: '收录角色、阿尔卡纳卡牌、立绘、CG 与语音；主线与活动剧情提供全篇简介索引，不含正文脚本。',
  voiceDescription: '角色日常与亲密语音；按角色下载后可在语音页播放。',
  requiresCompleteStories: false,
  features: { presentation: true, sections: true, voices: true, stories: true, motions: false, dynamicCg: false, discovery: false, rarity: true, artists: false },
  missingStoryMessage: 'WIP 未收录角色剧情正文；主线与活动剧情简介请切换到「主线与活动剧情」。',
  missingCgMessage: '暂未获取该角色的 CG。',
  rarities: [{ id: 5, label: '5★' }, { id: 4, label: '4★' }, { id: 3, label: '3★' }, { id: 2, label: '2★' }, { id: 1, label: '1★' }],
  scopes: {
    all: { label: '角色资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG' },
    voices: { label: '角色语音' }
  },
  renderRole, catalogCharacters, readFavorites, readRoute, routeHash, roleContent,
  portraitStatus: c => (c.portraits || []).length ? '已保存 ' + c.portraits.length + ' 张立绘' : '暂无已保存的立绘。'
};
