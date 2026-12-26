import { SapphirerSpinePlayer } from './spine-player.ts';

const canonical = (id: unknown) => {
  if (typeof id !== 'string') return null;
  if (id === 'main' || /^\d{1,4}$/.test(id)) return id;
  return null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') {
      const show = tab !== 'favorites' && availability !== 'saved' && availability !== 'missing';
      if (!show) return false;
      return !search || '全部剧情 主线 支线 好感 main サファイアスフィア sapphire sphere'.includes(search);
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.rarityLabel || '', character.cv || '', character.bio || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    if (!Array.isArray(ids)) return new Set<string>();
    const out = new Set<string>();
    for (const v of ids) {
      const c = canonical(v);
      if (c) out.add(c);
    }
    return out;
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, rawId, rawSection] = String(hash || '').replace(/^#/, '').split('/');
  const allowedTabs = ['characters', 'favorites'];
  const tab = allowedTabs.includes(page) ? page : 'characters';
  const id = allowedTabs.includes(page) ? canonical(rawId) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let section = id && allowedSections.includes(rawSection) ? rawSection : 'presentation';
  if (id === 'main' && section === 'presentation') section = 'stories';
  return { tab, id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const sec = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${sec}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id));
  const portraits = character.portraits || [];
  const skeletons = (library.skeletons || []) as any[];
  const motions = portraits
    .filter((p: any) => p.model)
    .map((p: any) => skeletons.find((m: any) => m.id === p.model && m.kind === 'portrait'))
    .filter(Boolean);
  return {
    portraits,
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions,
  };
};

export function prepareLibrary(library: any) {
  for (const m of library?.skeletons || []) {
    if (m.kind !== 'portrait') continue;
    if (!Array.isArray(m.animations) || !m.animations.length) m.animations = ['effect1', 'effect2'];
    if (!m.defaultAnimation) m.defaultAnimation = 'effect1';
  }
  return library;
}

export default {
  label: 'サファイアスフィアR',
  title: 'SAPPHIRE SPHERE ~RE:BIRTH~',
  favoriteKey: 'sapphirer-rebirth-favorites-v1',
  glyph: '✧',
  storyHostId: 'sapphirer-reader',
  storyEngine: () => 'sapphirer_rebirth',
  Player: SapphirerSpinePlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: 'サファイアスフィアR〜RE:BIRTH〜（蓝宝石球 R 重生）角色立绘与动态卡面、角色语音、好感故事以及内置全量剧情（1,066 篇游戏脚本 + 486 篇好感文本，共 1,552 篇）。支持背景、BGM、5 槽位立绘与表情差分叠加、配音同步播放。',
  roleDescription: '静态立绘 / 动态立绘切换，角色横幅与语音可在线即时拉取',
  note: '全部剧本与媒体均来自官方公开 CDN（canlancdn.15combo.com），无需 DMM 登录、Cookie 或游戏 API 鉴权。好感故事来自客户端公开好感数据表。部分支线脚本官方未翻译为日文，已按原始文本标注「中文未译」。',
  voiceDescription: '角色语音与剧情配音（MP3 实时从公开资源包拉取；点击「下载语音」可离线保存）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: false,
  storyPositionPrefix: 'sapphirer-rebirth-pos-',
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
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录与剧本',
  discoveryHint: '从公开 CDN 拉取最新 Cocos 资源清单、字典与全部剧本，无需登录或 Cookie。',
  missingStoryMessage: '该条目暂无收录剧情。',
  missingCgMessage: '该角色暂无横幅素材。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG与背景' },
    stories: { label: '剧情媒体' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  prepareLibrary,
  portraitStatus: (character: any) => {
    const n = (character.portraits || []).length;
    return n ? `共 ${n} 种立绘形式（静态立绘为原画，动态立绘为 Spine 呼吸卡面）` : '该条目以剧情鉴赏为主。';
  },
};
