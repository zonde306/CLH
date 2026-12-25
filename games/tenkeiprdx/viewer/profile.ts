import { Player } from './player.ts';
import { TenkeiStoryPlayer } from './story-player.ts';

const canonical = (id: unknown): string | null => {
  const s = String(id || '');
  if (s === 'main' || s === 'events') return s;
  return /^[a-zA-Z0-9_-]{1,32}$/.test(s) ? s : null;
};

export function catalogCharacters(library: any, opts: any = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((c: any) => {
    const isAggregate = c.id === 'main' || c.id === 'events';
    if (tab === 'favorites' && !favorites.has(c.id)) return false;
    if (isAggregate && (tab === 'favorites' || availability === 'saved' || availability === 'missing')) return false;
    if (availability === 'saved' && !c.collected) return false;
    if (availability === 'missing' && c.collected) return false;
    if (!search) return true;
    const hay = [c.id, c.name, c.title || '', c.cv || '', c.intro || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []);
  } catch {
    return new Set<string>();
  }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let sec = resolvedId && allowedSections.includes(section) ? section : 'presentation';
  if (resolvedId && (resolvedId === 'main' || resolvedId === 'events') && section === 'voices') sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  return `#${tab}${id ? `/${id}/${section}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = Array.isArray(library.stories) ? library.stories : [];
  let stories: any[];
  if (Array.isArray(character.stories) && character.stories.length && typeof character.stories[0] === 'string') {
    const byId = new Map(allStories.map((s: any) => [s.id, s]));
    stories = character.stories.map((id: string) => byId.get(id)).filter(Boolean);
  } else {
    stories = allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id));
  }
  const skMap = new Map((library.skeletons || []).map((s: any) => [s.id, s]));
  const motions = (character.motions || []).map((m: any) => {
    const sk: any = skMap.get(m.model);
    if (sk) {
      return { ...m, ...sk, id: m.id, label: m.label, kind: 'cg', file: m.id };
    }
    return { ...m, kind: 'cg' };
  });
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions,
  };
};

export default {
  label: '天啟悖論',
  title: 'Tenkei Paradox',
  favoriteKey: 'tenkeiprdx-favorites-v1',
  glyph: '⚔',
  storyHostId: 'tenkeiprdx-reader',
  storyEngine: () => 'tenkeiprdx',
  Player,
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new TenkeiStoryPlayer(host, options, metadata),
  description: '天啟悖論（Tenkei Paradox / 天啟パラドクス）角色立绘（Spine 3.8 多表情切换）、动态 CG、静态 CG、角色语音与全量剧情鉴赏。原游戏已关服，1,200+ 篇内置离线剧情开箱即看，其余剧本可从公开 CDN 目录或本地导入播放。',
  roleDescription: 'Spine 立绘与表情差分、动态/静态 CG、角色语音与剧情鉴赏',
  note: '立绘、动态 CG、静态 CG 与语音均在点击或滚动到对应位置时按需从公开 CDN 下载 bundle 并在本地解包缓存，首次加载需数秒至数十秒（跨境外网速度决定）。角色头像与立绘无需手动下载即可直接查看。',
  voiceDescription: '角色语音与语音台词文本（首次点击时自动导出整包本地 m4a，之后秒播）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: false,
  storyPositionPrefix: 'tenkeiprdx-pos-',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: true,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录',
  discoveryHint: '重新拉取公开 CDN 上的 9 个 Addressables 目录与 SAS master 数据，重建角色与剧情索引（SAS 签名有效期至 2027 年）。',
  missingStoryMessage: '该角色剧情尚未收录，或可尝试点击页面上方「导入剧本」导入 collector 导出的 scene_*.bin。',
  missingCgMessage: '该角色暂无静态 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG' },
    motions: { label: '动态CG' },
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
    return count ? `共 ${count} 个 Spine 立绘模型，下方可切换表情差分与 Skin` : '该条目以剧情与 CG 阅读为主';
  },
};
