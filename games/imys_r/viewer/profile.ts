const canonical = (id: unknown) => typeof id === 'string' && (/^main$/.test(id) || /^[0-9]{3}[0-9a-z]{2}$/.test(id)) ? id : null;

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
  return {
    tab: allowed.includes(page) ? page : 'characters',
    id: resolvedId,
    section: resolvedId === 'main' ? 'stories' : section === 'stories' ? 'stories' : 'presentation'
  };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || (story.characters || []).includes(character.id)),
  voices: character.voices || [],
  motions: []
});

export default {
  label: 'あいりすミスティリア！R',
  title: 'IRIS MYSTERIA! R',
  favoriteKey: 'imys-r-favorites-v1',
  glyph: '✿',
  description: '鉴赏角色立绘、表情差分与 CG，阅读带背景、立绘与语音的主线与親愛度剧情。',
  roleDescription: '立绘、CG、剧情与语音鉴赏',
  note: '从公开资源目录读取角色、CG、背景与剧情；剧情下载后解包为可阅读文本，并还原选项、立绘表情与语音。',
  voiceDescription: '剧情语音（AAC / M4A），来自已下载的親愛度与主线剧情。',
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
    artists: false
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 读取最新资源版本与角色清单，不需要登录。',
  missingStoryMessage: '该角色暂无已保存的剧情。',
  missingCgMessage: '该角色暂无已保存的 CG。',
  rarities: [],
  scopes: {
    all: { label: '获取资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG' },
    stories: { label: '剧情' }
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => (character.portraits || []).length ? `已保存 ${character.portraits.length} 张立绘` : '暂无已保存的立绘。'
};
