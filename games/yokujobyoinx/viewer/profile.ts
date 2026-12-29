import { YokujoPlayer } from './player.ts';

interface CharacterLike {
  id: string;
  name?: string;
  cv?: string;
  portraits?: Array<{ phase: string; label?: string; model?: string }>;
  cg?: Array<{ file: string }>;
  stories?: string[];
  voices?: Array<{ file: string; label?: string; group?: string }>;
  motions?: Array<{ file: string }>;
}

export function canonical(id: unknown): string | null {
  const s = String(id ?? '').trim();
  if (!s) return null;
  if (s === 'main') return 'main';
  if (/^\d+$/.test(s)) return s;
  return null;
}

export function catalogCharacters(
  library: { characters?: CharacterLike[] } | null | undefined,
  opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {},
): CharacterLike[] {
  const { tab = 'characters', favorites = new Set<string>(), query = '' } = opts || {};
  const q = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter(c => {
    if (tab === 'favorites' && !favorites.has(c.id)) return false;
    if (!q) return true;
    return `${c.id} ${c.name || ''} ${c.cv || ''}`.toLowerCase().includes(q);
  });
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const arr = JSON.parse(String(value || '[]'));
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.map(canonical).filter((v): v is string => Boolean(v)));
  } catch { return new Set(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const tab = page === 'favorites' ? 'favorites' : 'characters';
  const cid = id ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  const sec = allowedSections.includes(section) ? section : 'presentation';
  return { tab, id: cid, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation'): string =>
  `#${tab === 'favorites' ? 'favorites' : 'characters'}${id ? `/${id}/${section || 'presentation'}` : ''}`;

export const roleContent = (
  library: { stories?: Array<{ id: string; character?: string; characters?: string[] }> } | null | undefined,
  character: CharacterLike,
) => {
  const portraits = (character.portraits || []).filter(p => p && (p.model || (p as { file?: string }).file));
  const cg = (character.cg || []).filter(c => c && c.file);
  const voices = (character.voices || []).filter(v => v && v.file);
  const allStories = library?.stories || [];
  const byId = new Map(allStories.map(s => [s.id, s]));
  let stories = Array.isArray(character.stories)
    ? character.stories.map(id => byId.get(id)).filter((s): s is NonNullable<typeof s> => Boolean(s))
    : [];
  if (!stories.length) {
    stories = allStories.filter(s => s.character === character.id || (Array.isArray(s.characters) && s.characters.includes(character.id)));
  }
  return { portraits, cg, stories, voices, motions: character.motions || [] };
};

export default {
  label: '欲情病院X',
  title: '欲情病院X（欲情病院ー入れ替わり伝記X）',
  glyph: '✚',
  favoriteKey: 'yokujobyoinx-favorites-v1',
  storyHostId: 'yokujobyoinx-reader',
  storyEngine: () => 'yokujobyoinx',
  storyPositionPrefix: 'yokujobyoinx-position-',
  Player: YokujoPlayer,
  createStoryPlayer: () => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏《欲情病院ー入れ替わり伝記X》58 位角色/主线合集（含未实装 3 人）的 Spine 4.2 动态立绘、换装皮肤、297 张静态 CG、54 组 H 动态场景 Spine 模型、1424 条角色语音，以及全部 171 篇未解锁日文剧本（主线、角色好感、成人场景；含立绘站位与表情切换、H 动态 CG 阶段动画、背景、多通道 BGM、音效与语音播放）。',
  roleDescription: 'Spine 立绘切换与表情动画、静态 CG 图库、动态 H 场景模型与动作下拉切换、角色语音试听与内置日文剧情',
  note: '角色目录与 171 篇未解锁剧本已内置（无需 DMM 账号、Cookie 或 Token）；模型、CG、背景、语音与 BGM 可从公开 CDN 直接下载到本地 library/ 离线播放。',
  voiceDescription: '角色好感、主页与自我介绍语音（附日文原文字幕）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  discoveryLabel: '同步最新角色与剧情目录',
  discoveryHint: '从公开配置表与 CDN 拉取最新角色、皮肤与剧本并重建本地目录（无需登录或 Cookie）。',
  discoveryIds: false,
  portraitStatus: (character: CharacterLike) => {
    const p = (character.portraits || []).length;
    const c = (character.cg || []).length;
    const m = (character.motions || []).length;
    return `立绘 ${p} 形态 · 静态 CG ${c} 张 · 动态 H 模型 ${m} 组`;
  },
  features: {
    discovery: true,
    sections: true,
    presentation: true,
    stories: true,
    voices: true,
    portrait: true,
    staticCg: true,
    dynamicCg: true,
    motions: true,
    artists: false,
    rarity: false,
    dynamicFilter: false,
  },
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与头像', savedFrom: ['portraits'] },
    cg: { label: '静态 CG', savedFrom: ['cg'] },
    motions: { label: '动态 H 场景', savedFrom: ['motions'] },
    stories: { label: '剧情媒体', savedFrom: ['stories'] },
    voices: { label: '角色语音', savedFrom: ['voices'] },
  },
  canonical,
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
};
