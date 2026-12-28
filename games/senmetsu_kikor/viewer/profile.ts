import { SenmetsuPlayer } from './player.ts';

export function canonical(id: unknown): string | null {
  const s = String(id || '').trim();
  if (s === 'main') return s;
  return /^\d{4,8}$/.test(s) ? s : null;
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
  const sec = id && allowed.includes(section) ? section : 'presentation';
  return { tab, id, section: sec };
}

export function routeHash(tab: string, id?: string | null, section = 'presentation') {
  return `#${tab}${id ? `/${id}/${section}` : ''}`;
}

export function catalogCharacters(library: any, opts: any = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', dynamicOnly = false } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter((ch: any) => {
    if (ch.id === 'main') {
      if (tab === 'favorites' || availability === 'saved' || availability === 'missing') return false;
      if (dynamicOnly && !ch.hasDynamicCg) return false;
      if (search) return [ch.id, ch.name, ch.nameZh || '', ch.subtitle || '', '剧情 画廊 合集 main gallery story'].join(' ').toLowerCase().includes(search);
      return true;
    }
    if (tab === 'favorites' && !favorites.has(ch.id)) return false;
    if (availability === 'saved' && !ch.collected) return false;
    if (availability === 'missing' && ch.collected) return false;
    if (dynamicOnly && !ch.hasDynamicCg) return false;
    if (!search) return true;
    return [ch.id, ch.name, ch.nameZh || '', ch.subtitle || '', ch.description || ''].join(' ').toLowerCase().includes(search);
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
    motions: (character?.motions || []).map((m: any) => (Array.isArray(m.animations) && m.animations.length ? m : { ...m, animations: ['播放'] })),
  };
}

export default {
  label: '殲滅の機甲姫R：フロンティア',
  title: '殲滅の機甲姫R',
  favoriteKey: 'senmetsu-kikor-favorites-v1',
  glyph: '機',
  storyHostId: 'sen-story-reader',
  storyEngine: () => 'senmetsu-kikor',
  Player: SenmetsuPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any, _metadata?: any): any => {
    throw new Error('createStoryPlayer 未在入口绑定');
  },
  description: '鉴赏《殲滅の機甲姫R：フロンティア》13 位机甲姫的角色 Live2D 回想立绘、全身立绘、回想画面 CG、9 段动态影像、77 段剧情语音，以及全部 13 篇完整内置剧本（含未解锁回想，支持日文原文/中文对照、Live2D 演出、背景、BGM、语音同步）。',
  roleDescription: 'Live2D 回想立绘与全身立绘、回想画面 CG、Live2D 动态回想、角色剧情语音与完整内置剧本（全部资源已下载到本地 library/）。',
  note: '所有剧本、Live2D、CG、语音、BGM 与动态影像均来自公开 CDN 静态资源（h.cgg4game.com），无需 DMM Cookie 或账号；全部 13 篇剧本（含未解锁）与 404 项演出资源已下载到本地。采用 Nutaku/R18 无修正变体（_R），缺失的 3 张背景自动回退到 DMM 版本。',
  voiceDescription: '角色剧情语音（按回想分组，点击即可播放本地语音）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'senmetsu-kikor-pos-',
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
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '该角色暂无静态 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与 Live2D' },
    cg: { label: '静态 CG' },
    motions: { label: '动态影像' },
    stories: { label: '剧情（已内置）', cachedLabel: '剧情已内置' },
    voices: { label: '语音与 BGM' },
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
    const v = (character.voices || []).length;
    if (character.id === 'main') return `${character.name} · ${c} 张静态 CG · ${m} 段动态影像 · ${st} 篇剧情`;
    return `${character.name}（${character.nameZh || ''}） · ${(character.portraits || []).length} 种立绘形态 · ${m} 组动态 · ${c} 张 CG · ${st} 篇剧情 · ${v} 段语音`;
  },
};
