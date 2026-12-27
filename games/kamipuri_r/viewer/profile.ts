import { KamipuriMotionPlayer } from './player.ts';

export function canonical(id: unknown): string | null {
  const s = String(id || '').trim().toLowerCase();
  if (s === 'main' || s === 'other') return s;
  if (/^(?:c|npc)-[a-z0-9-]+$/.test(s)) return s;
  return null;
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(parsed) ? parsed.map(canonical).filter(Boolean) as string[] : []);
  } catch { return new Set(); }
}

export function readRoute(hash: unknown) {
  const [page, rawId, section] = String(hash || '').replace(/^#/, '').split('/');
  const tab = page === 'favorites' ? 'favorites' : 'characters';
  const id = canonical(rawId);
  const allowed = ['presentation', 'stories', 'voices'];
  let sec = id && allowed.includes(section) ? section : 'presentation';
  if (id === 'main' || id === 'other') sec = 'stories';
  return { tab, id, section: sec };
}

export function routeHash(tab: string, id?: string | null, section = 'presentation') {
  const sec = id === 'main' || id === 'other' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${sec}` : ''}`;
}

export function catalogCharacters(library: any, opts: any = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter((ch: any) => {
    if (ch.id === 'main' || ch.id === 'other') {
      if (tab === 'favorites' || availability === 'saved' || availability === 'missing') return false;
      if (search) return [ch.id, ch.name, '主线 剧情 合集 活动 回忆 main event'].join(' ').toLowerCase().includes(search);
      return true;
    }
    if (tab === 'favorites' && !favorites.has(ch.id)) return false;
    if (availability === 'saved' && !ch.collected) return false;
    if (availability === 'missing' && ch.collected) return false;
    if (!search) return true;
    return [ch.id, ch.name, ch.label || ''].join(' ').toLowerCase().includes(search);
  });
}

export function roleContent(library: any, character: any) {
  const allStories = Array.isArray(library?.stories) ? library.stories : [];
  let stories: any[];
  if (Array.isArray(character?.storyIds)) {
    const byId = new Map<string, any>(allStories.map((s: any) => [String(s.id), s]));
    stories = (character.storyIds as unknown[]).map(id => byId.get(String(id))).filter(Boolean);
  } else {
    stories = allStories.filter((s: any) => s.character === character?.id);
  }
  return {
    portraits: character?.portraits || [],
    cg: character?.cg || [],
    stories,
    voices: character?.voices || [],
    motions: character?.motions || [],
  };
}

export default {
  label: '神刀戦姫R（カミプリ）',
  title: '神刀戦姫R',
  favoriteKey: 'kamipuri-r-favorites-v1',
  glyph: '刀',
  storyHostId: 'kamipuri-reader',
  storyEngine: () => 'kamipuri-r',
  Player: KamipuriMotionPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any, _metadata?: any): any => {
    throw new Error('createStoryPlayer 未在入口绑定');
  },
  description: '鉴赏《神刀戦姫R（神刀戦姫R）》36 位角色立绘差分与 R18 立绘、动态视频 H 场景（多阶段动作切换）、静态 CG、角色语音，以及内置 425 篇未解锁全量日文剧本（主线第1–8章含未公开 R18 章节与分歧结局、全角色 H1/H2 R18 剧情、活动、回忆与特别剧情，支持立绘演出、动态视频、BGM、语音与循环音效同步）。',
  roleDescription: '立绘差分（含 R18 差分）、动态 CG 视频（可切换各阶段动作）、静态 CG、角色语音与内置剧情',
  note: '所有立绘、CG、动态视频、语音与剧本均直接来自公开 CDN（tcd3-master-front.tencross.site），无需 DMM Cookie。剧本已 100% 内置；立绘差分与媒体文件在鉴赏或点击下载时自动缓存到本地 library/。',
  voiceDescription: '角色剧情语音（按章节分组，点击即可播放并自动缓存本地）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'kamipuri-r-pos-',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: true,
    discovery: false,
    rarity: false,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: false,
  missingStoryMessage: '该角色暂无收录剧情（主线可在「主线剧情合集」中阅读）。',
  missingCgMessage: '该角色暂无额外静态 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: '静态 CG' },
    motions: { label: '动态 CG 视频' },
    stories: { label: '剧情（已内置）', cachedLabel: '剧情已内置' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const m = (character.motions || []).length;
    const c = (character.cg || []).length;
    return `${character.name} · ${(character.portraits || []).length} 个立绘差分${m ? ` · ${m} 组动态 CG` : ''}${c ? ` · ${c} 张静态 CG` : ''}`;
  },
};
