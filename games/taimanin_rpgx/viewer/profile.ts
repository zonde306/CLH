const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^ch\d{1,5}$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', artist = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '全部剧情 main 汇总'.includes(search));
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (artist && artist !== 'all' && !(character.artists || []).includes(artist)) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.cv || '', (character.name || '').replace(/[\s\u3000]+/g, ''), ...(character.artists || [])].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let sec = resolvedId && allowedSections.includes(section) ? section : 'presentation';
  if (resolvedId === 'main' && section !== 'voices') sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id));
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions: [],
  };
};

import { TaimaninStoryPlayer } from './story-player.ts';

class StubPlayer {
  constructor(_host: HTMLElement) {}
  async load() { throw new Error('该游戏使用静态立绘与事件 CG。'); }
  destroy() {}
}

export default {
  label: '对魔忍RPGX',
  title: 'TAIMANIN RPGX',
  favoriteKey: 'taimanin_rpgx-favorites-v1',
  glyph: '⚔️',
  storyHostId: 'taimanin-reader',
  storyEngine: () => 'taimanin-rpgx',
  Player: StubPlayer,
  createStoryPlayer: (host: HTMLElement, options: any, _metadata: any) => new TaimaninStoryPlayer(host, options),
  description: '鉴赏对魔忍RPGX 角色立绘（带差分切换）、卡面、事件 CG 与语音，阅读全量编译好的角色剧情、活动剧情、主线与回想场景（立绘/背景/CG/语音/BGM/SE 实时在线或本地播放）。',
  roleDescription: '立绘差分、卡面与回想 CG、角色剧情与配音鉴赏（未预下载的资源点击后即时从公开 CDN 加载）',
  note: '全部剧本与资源均来自公开 CDN，无需 DMM 登录、Cookie 或已解锁进度。立绘为 Unity 多部件叠加合成，CG/卡面点击即看，语音为 Ogg 直链。',
  voiceDescription: '剧情配音（Ogg，实时按需从公开 CDN 拉取；点击「下载角色语音」可保存到本地）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'taimanin-rpgx-pos-',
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
    artists: true,
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 拉取最新 Addressables 目录、角色卡表与全量剧本（含未解锁剧情），无需登录或 Cookie。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '暂无 CG 数据。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG' },
    stories: { label: '剧情' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    return count ? `共 ${count} 组剧情立绘（下方标签切换立绘，下方差分按钮切换部件组合；未预下载的立绘即时合成加载）` : '该条目以剧情阅读为主。';
  },
};
