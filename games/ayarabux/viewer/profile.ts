import { AyarabuxMotionPlayer } from './video-player.ts';

const canonical = (id: unknown) => typeof id === 'string' && (/^(main|event|gallery)$/.test(id) || /^[0-9]{4,7}$/.test(id)) ? id : null;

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
  const defaultSection = resolvedId === 'main' || resolvedId === 'event' ? 'stories'
    : resolvedId === 'gallery' ? 'presentation' : 'presentation';
  const resolvedSection = section === 'stories' ? 'stories'
    : section === 'voices' ? 'voices'
    : section === 'presentation' ? 'presentation' : defaultSection;
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: resolvedSection };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedId = id || null;
  const fallback = resolvedId === 'main' || resolvedId === 'event' ? 'stories'
    : resolvedId === 'gallery' ? 'presentation' : 'presentation';
  const resolvedSection = section === 'presentation' && fallback !== 'presentation' ? fallback : section;
  return `#${tab}${resolvedId ? `/${resolvedId}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || story.role === character.id),
  voices: character.voices || [],
  motions: (library.skeletons || []).filter((model: any) => model.kind === 'video' && model.character === character.id)
});

export default {
  label: 'あやかしランブル！X指定',
  title: 'AYARABUX',
  favoriteKey: 'ayarabux-favorites-v1',
  glyph: '🦊',
  description: '鉴赏角色立绘、CG、语音与剧情。',
  roleDescription: '立绘、CG、剧情与语音鉴赏',
  note: '从公开 CDN 读取角色、CG、背景、语音与剧情资源；无需登录即可下载。',
  voiceDescription: '角色语音、剧情语音、BGM 与效果音。',
  requiresCompleteStories: false,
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
    artists: false
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 读取最新资源版本、角色、CG 与剧情目录，不需要登录。',
  missingStoryMessage: '该角色暂无已保存的剧情。',
  missingCgMessage: '该角色暂无已保存的 CG。',
  rarities: [
    { id: '5', label: '★5' },
    { id: '4', label: '★4' },
    { id: '3', label: '★3' }
  ],
  scopes: {
    all: { label: '获取全部资源' },
    portraits: { label: '立绘与图标' },
    cg: { label: 'CG' },
    motions: { label: '动态 CG' },
    voices: { label: '语音与音乐' },
    stories: { label: '剧情' }
  },
  Player: AyarabuxMotionPlayer,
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
