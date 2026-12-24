const canonical = (id: unknown) => {
  const text = String(id ?? '').trim();
  if (/^(main|event|other|op|tutorial)$/.test(text)) return text;
  return /^\d+$/.test(text) && Number(text) > 0 ? String(Number(text)) : null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = query.trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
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
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  const resolvedSection = section === 'stories' || section === 'voices' || section === 'presentation' ? section : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: resolvedSection };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => ({
  portraits: (character.portraits || []).map((item: any, index: number) => ({
    ...item,
    phase: /^portrait-/.test(String(item.phase || '')) ? item.phase : `portrait-${index}`
  })),
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || story.role === character.id),
  voices: character.voices || [],
  motions: []
});

export default {
  label: 'Escalation Heroines',
  title: 'ESCALATION HEROINES',
  favoriteKey: 'escalationheroines-favorites-v1',
  glyph: '⚔️',
  description: '鉴赏角色立绘、CG、语音与剧情。',
  roleDescription: '立绘、CG、语音与剧情鉴赏',
  note: '从公开 CDN 读取角色、CG、背景、语音与剧情资源；无需登录即可下载。',
  voiceDescription: '剧情语音、BGM 与效果音。',
  requiresCompleteStories: false,
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: false,
    dynamicCg: false,
    staticCg: true,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false
  },
  groupedCharacters: false,
  hideRoleRarity: true,
  requireCgAvailability: true,
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 读取最新资源清单、角色、CG、语音与剧情目录，不需要登录。',
  missingStoryMessage: '该角色暂无已保存的剧情。',
  missingCgMessage: '该角色暂无已保存的 CG。',
  scopes: {
    all: { label: '获取全部资源' },
    portraits: { label: '立绘与图标' },
    cg: { label: 'CG' },
    voices: { label: '语音与音乐' },
    stories: { label: '剧情' }
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    if (!count) return '暂无已保存的立绘。';
    return `已保存 ${count} 张立绘`;
  }
};
