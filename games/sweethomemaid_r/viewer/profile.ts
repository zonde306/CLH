import { Player } from './spine-player.ts';

const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^[a-z][a-z0-9_-]{0,48}$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (!search || [character.id, character.name, character.cv || '', ...(character.nameAliases || [])].join(' ').toLowerCase().includes(search)));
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

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories.filter((s: any) => s.category === 'Main')
    : allStories.filter((s: any) => s.category !== 'Main' && (s.character === character.id || (s.characters || []).includes(character.id)));
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions: []
  };
};

export default {
  label: 'スウィートホームメイドR',
  title: 'SWEET HOME MAID R',
  favoriteKey: 'sweethomemaid_r-favorites-v1',
  glyph: '🎀',
  storyHostId: 'shm-reader',
  storyEngine: () => 'shm-story',
  Player,
  description: '鉴赏 Sweet Home Maid 全角色 Spine 动态立绘（点击服装差分即时加载），浏览已下载到本地的 CG 画廊，阅读带背景、动态立绘、BGM、音效与配音的主线、活动、日常和卡牌剧情。',
  roleDescription: '动态立绘、CG、剧情与语音鉴赏',
  note: '资源来自公开资源 CDN，无需 DMM 登录或 Cookie；支持按需在线加载立绘、CG 与语音，也可按角色预下载到本地。',
  voiceDescription: '剧情内角色配音（MP3），在线点击或下载角色语音后收听。',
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
  discoveryHint: '从公开 CDN 检查最新构建版本与剧本目录，无需登录或 Cookie。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '该角色暂无已保存的 CG。点击「下载CG」将本角色剧情 CG 下载到本地画廊，或直接进入剧情在线浏览。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG' },
    stories: { label: '剧情与语音' },
    voices: { label: '语音' }
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    return count ? `共 ${count} 套 Spine 动态立绘（点击服装标签切换，未下载的服装会即时从 CDN 加载）` : '暂无立绘。';
  }
};
