const canonical = (id: unknown) => typeof id === 'string' && (/^(main|event|gallery|audio)$/.test(id) || /^[0-9]{5}$/.test(id)) ? id : null;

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
  const resolvedSection = resolvedId === 'main' || resolvedId === 'event' ? 'stories' : resolvedId === 'gallery' ? 'presentation' : section === 'stories' ? 'stories' : section === 'voices' ? 'voices' : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: resolvedSection };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = (id === 'main' || id === 'event') && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || story.role === character.id),
  voices: character.voices || [],
  motions: character.motions || []
});

export default {
  label: '邪神戦記ルルイエ少女隊 X',
  title: "R'LYEH SHOUJO-TAI X",
  favoriteKey: 'rlyeh-favorites-v1',
  glyph: '🐙',
  description: '鉴赏角色动态立绘、CG、语音与剧情。',
  roleDescription: '立绘、CG、剧情与语音鉴赏',
  note: '从公开 CDN 读取角色、CG、背景与剧情；剧情解包为可阅读文本，并还原背景、立绘、语音与音乐。',
  voiceDescription: '角色语音、剧情语音、BGM 与效果音（M4A）。',
  requiresCompleteStories: false,
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: false,
    staticCg: true,
    discovery: true,
    rarity: true,
    artists: false
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 读取最新资源版本、角色、CG 与剧情目录，不需要登录。',
  missingStoryMessage: '该角色暂无已保存的剧情。',
  missingCgMessage: '该角色暂无已保存的 CG。',
  rarities: [
    { id: 5460818, label: '４★' },
    { id: 21330, label: '３★' },
    { id: 18514, label: '２★' },
    { id: 82, label: '１★' }
  ],
  scopes: {
    all: { label: '获取全部资源' },
    portraits: { label: '立绘与图标' },
    cg: { label: 'CG / 动态' },
    motions: { label: '动态模型' },
    voices: { label: '语音 / 音乐' },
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
    return (character.portraits || []).some((portrait: any) => portrait.model)
      ? `已保存 ${count} 个动态立绘` : `已保存 ${count} 张立绘`;
  }
};
