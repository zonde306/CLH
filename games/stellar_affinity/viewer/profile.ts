import { StellarPlayer } from './player.ts';

export function canonical(id: unknown): string | null {
  const s = String(id || '').trim();
  if (s === 'main' || s === 'other') return s;
  return /^h\d{5}$/i.test(s) ? s.toLowerCase() : null;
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
      if (search) return [ch.id, ch.name, '主线 活动 剧情 合集 main event'].join(' ').toLowerCase().includes(search);
      return true;
    }
    if (tab === 'favorites' && !favorites.has(ch.id)) return false;
    if (availability === 'saved' && !ch.collected) return false;
    if (availability === 'missing' && ch.collected) return false;
    if (!search) return true;
    return [ch.id, ch.name, ch.nameZh || '', ch.description || ''].join(' ').toLowerCase().includes(search);
  });
}

export function roleContent(library: any, character: any) {
  const allStories = Array.isArray(library?.stories) ? library.stories : [];
  const byId = new Map<string, any>(allStories.map((s: any) => [String(s.id), s]));
  let stories: any[];
  if (Array.isArray(character?.storyIds) && character.storyIds.length) {
    stories = character.storyIds.map((id: unknown) => byId.get(String(id))).filter(Boolean);
  } else {
    stories = allStories.filter((s: any) => s.character === character?.id);
  }
  stories = [...stories].sort((a, b) => Number(a.group || 0) - Number(b.group || 0));
  return {
    portraits: character?.portraits || [],
    cg: character?.cg || [],
    stories,
    voices: character?.voices || [],
    motions: (character?.motions || []).map((m: any) => (Array.isArray(m.animations) && m.animations.length ? m : { ...m, animations: ['play'] })),
  };
}

export default {
  label: '星欲コネクト（Stellar Affinity）',
  title: '星欲コネクト',
  favoriteKey: 'stellar-affinity-favorites-v1',
  glyph: '星',
  storyHostId: 'sa-reader',
  storyEngine: () => 'stellar-affinity',
  Player: StellarPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any, _metadata?: any): any => {
    throw new Error('createStoryPlayer 未在入口绑定');
  },
  description: '鉴赏《星欲コネクト（Stellar Affinity）》角色 Live2D/Spine 立绘与表情差分、动态视频 H 场景、静态 CG、角色语音与 809 篇完整内置剧本（主线全章 + 全角色羁绊/成人回想 + 日常好感 + 活动剧情，支持日文原文/繁中对照、分支选项、Spine 立绘演出、动态视频、BGM、语音与音效同步）。',
  roleDescription: 'Spine 立绘（切换 stand01 / touch01 与表情差分）、动态 CG 视频与静态 CG、角色语音及全量内置剧情（媒体首次播放时自动从公开 CDN 拉取并缓存到本地）',
  note: '所有立绘、CG、动态视频、语音与剧本均直接来自公开 EROLABS CDN（patch.erolabs.h2.himefun.com），无需 DMM Cookie 或账号。全部 809 篇剧本已内置（含未解锁主线与羁绊 R18 回想）；立绘与媒体在鉴赏时自动解包缓存到本地 library/。',
  voiceDescription: '角色剧情语音（按剧本分组，点击即可在线解包并缓存到本地）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'stellar-affinity-pos-',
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
  missingCgMessage: '该角色暂无静态 CG（动态 CG 可在下方「动态 CG」中鉴赏）。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: '静态 CG' },
    motions: { label: '动态 CG 视频' },
    stories: { label: '剧情（已内置）', cachedLabel: '剧情已内置' },
    voices: { label: '语音与音效' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const m = (character.motions || []).length;
    const c = (character.cg || []).length;
    const st = (character.storyIds || []).length;
    return `${character.name}（${character.nameZh || ''}） · ${(character.portraits || []).length} 个立绘形态 · ${m} 组动态 CG · ${c} 张静态 CG · ${st} 篇剧情`;
  },
};
