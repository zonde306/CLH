import { matchesArtist } from '../../../app/viewer/artists.ts';

const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^\d{4,8}$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', artist = 'all' }: any = {}) {
  const search = query.trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && matchesArtist(character, artist)
    && (!search || [character.id, character.name, character.cv || '', ...(character.nameAliases || []), ...(character.artists || [])].join(' ').toLowerCase().includes(search)));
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
    section: resolvedId === 'main' || section === 'stories' ? 'stories' : 'presentation'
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
  label: 'エデンズリッター グレンツェ',
  title: "EDEN'S RITTER GRENZE",
  favoriteKey: 'edensgrenzex-favorites-v1',
  glyph: '⚔',
  description: '鉴赏角色立绘与表情差分、CG 画廊，阅读带立绘、背景与语音的角色剧情及主线活动剧情。',
  roleDescription: '立绘、CG、剧情与语音鉴赏',
  note: '从公开资源 CDN 获取资源与剧情；剧情链在本地还原立绘位置、表情、特效、语音与 BGM，全程无需登录。',
  voiceDescription: '角色语音（M4A / AAC），来自已下载的角色回忆、皮肤与主线剧情语音包。',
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
    artists: true
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 读取最新资源版本清单与角色/剧情目录，不需要登录或 Cookie。',
  missingStoryMessage: '该角色暂无已保存的剧情，点击「剧情」或「获取资源」下载。',
  missingCgMessage: '该角色暂无已保存的 CG，点击「CG」或「获取资源」下载。',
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
