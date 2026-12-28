import { FkwrPlayer } from './player.ts';

export function canonical(id: unknown): string | null {
  const s = String(id || '').trim();
  return /^\d{1,3}$/.test(s) && Number(s) >= 1 ? s : null;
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
  label: '騎士と翼のフロンティアR',
  title: '騎士と翼のフロンティアR',
  favoriteKey: 'fkwr-favorites-v1',
  glyph: '騎',
  storyHostId: 'fkwr-story-reader',
  storyEngine: () => 'fkwr',
  Player: FkwrPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any, _metadata?: any): any => {
    throw new Error('createStoryPlayer 未在入口绑定');
  },
  description: '鉴赏《騎士と翼のフロンティアR》28 位女主角的角色 DragonBones 动态立绘、头像立绘、R18 回想 CG、表情音效与 20 篇完整内置回想剧本（含全部未解锁回想，支持背景、立绘、音轨同步演出）。',
  roleDescription: 'DragonBones 动态立绘与头像立绘、回想 CG、表情音效与完整内置剧本（全部资源已下载到本地 library/）。',
  note: '所有剧本、DragonBones 模型、CG、背景与音频均来自公开 CDN 静态资源（fkwjp-cdn.ingame.jp），无需 DMM Cookie 或账号；全部 20 篇 R18 回想剧本（含未解锁）与资源已下载到本地。',
  voiceDescription: '角色表情音效与回想音轨（点击即可播放本地音频）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'fkwr-pos-',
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
  discoveryLabel: '拉取角色列表',
  discoveryHint: '从公开 CDN 重新拉取最新角色表（h5_config_ingame.bin / h5_armature_ingame.bin），并补充新角色、回想剧情与缺失资源；无需账号、Cookie 或代理。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '该角色暂无 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与 DragonBones' },
    cg: { label: '回想 CG' },
    motions: { label: '动态立绘' },
    stories: { label: '剧情（已内置）', cachedLabel: '剧情已内置' },
    voices: { label: '语音与音轨' },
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
    return `${character.name} · ${(character.portraits || []).length} 种立绘形态 · ${m} 组动态 · ${c} 张 CG · ${st} 篇剧情 · ${v} 段语音`;
  },
};
