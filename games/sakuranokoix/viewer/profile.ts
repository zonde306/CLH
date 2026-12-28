import { SakuraPlayer } from './player.ts';

export function canonical(id: unknown): string | null {
  const s = String(id || '').trim();
  return /^\d{3,8}$/.test(s) ? s : null;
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
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter((character: any) => {
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    return [character.id, character.name, character.description || ''].join(' ').toLowerCase().includes(search);
  });
}

export function roleContent(library: any, character: any) {
  const stories = [...(character?.stories || [])].sort((a: any, b: any) => Number(a.id) - Number(b.id) || String(a.id).localeCompare(String(b.id)));
  return {
    portraits: character?.portraits || [],
    cg: character?.cg || [],
    stories,
    voices: character?.voices || [],
    motions: (character?.motions || []).map((motion: any) => (Array.isArray(motion.animations) && motion.animations.length ? motion : { ...motion, animations: ['idle01'] })),
  };
}

export default {
  label: '桜の恋：学院物語X（Sakura no Koi）',
  title: '桜の恋：学院物語X',
  favoriteKey: 'sakura-favorites-v1',
  glyph: '桜',
  storyHostId: 'sa-reader',
  storyEngine: () => 'sakuranokoix',
  Player: SakuraPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any, _metadata?: any): any => {
    throw new Error('createStoryPlayer 未在入口绑定');
  },
  description: '鉴赏《桜の恋：学院物語X》115 位角色的 Spine 立绘（多皮肤与动作切换）与全身立绘、动态 H CG（Spine 动画）、剧情背景与 651 篇完整内置剧本（主线 195 篇 + 短篇 391 篇 + R18 65 篇，含分支选项、Spine 立绘与动态 CG 演出、背景与 BGM 同步播放）。',
  roleDescription: 'Spine 立绘（多皮肤与 idle 动作切换）、全身立绘、动态 H CG（Spine 动画）、角色剧情与 BGM（媒体首次播放时自动从公开 CDN 拉取并缓存到本地）。',
  note: '所有表、剧本文本（story_msg + i18n/ja.json）与资源均直接来自公开匿名 CDN（sakura-pro-r18-oss / sakura-pro-client-oss），无需 DMM 登录或 Cookie。651 篇剧本已内置（含未解锁线与 R18 篇章）；立绘、动态 CG、背景与 BGM 在鉴赏或阅读时自动下载到本地 library/。',
  voiceDescription: '剧情 BGM（点击即可在线拉取并缓存到本地播放）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'sakura-position-',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: false,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '拉取角色列表',
  discoveryHint: '重新读取公开表与日文文本（hero / skin / story / story_msg + i18n/ja.json），合并新角色、新章节并下载新增角色资产。',
  missingStoryMessage: '该角色暂无收录剧情（主线与 H 篇章仅部分角色实装）。',
  missingCgMessage: '该角色暂无静态 CG（动态 H CG 可在下方「动态 CG」中鉴赏）。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与头像' },
    motions: { label: '动态 CG' },
    stories: { label: '剧情素材', cachedLabel: '剧情已内置' },
    voices: { label: 'BGM 与语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const motions = (character.motions || []).length;
    const stories = (character.stories || []).length;
    const voices = (character.voices || []).length;
    const portraits = (character.portraits || []).length;
    return `${character.name} · ${portraits} 个立绘形态 · ${motions} 组动态 CG · ${stories} 篇剧情 · ${voices} 首 BGM`;
  },
};
