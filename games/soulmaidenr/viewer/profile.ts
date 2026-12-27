import { SoulMaidenPlayer } from './player.ts';

interface CharacterLike {
  id: string;
  name?: string;
  desc?: string;
  bio?: string;
  character?: string;
  characters?: string[];
  collected?: boolean;
  portraits?: unknown[];
  cg?: unknown[];
  stories?: unknown[];
  voices?: unknown[];
  motions?: unknown[];
  [key: string]: unknown;
}

export function canonical(id: unknown): string | null {
  const s = String(id ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'main' || s === 'extra') return s;
  if (/^\d+$/.test(s)) return String(Number(s));
  return s.replace(/[^a-z0-9_-]/g, '') || null;
}

export function catalogCharacters(
  library: { characters?: CharacterLike[] } | null | undefined,
  opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {},
): CharacterLike[] {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const q = String(query || '').trim().toLowerCase();
  return (library?.characters || []).filter(c => {
    if (tab === 'favorites' && !favorites.has(c.id)) return false;
    if (availability === 'saved' && !c.collected) return false;
    if (availability === 'missing' && c.collected) return false;
    if (!q) return true;
    const hay = `${c.id} ${c.name || ''} ${c.desc || ''} ${c.bio || ''}`.toLowerCase();
    return hay.includes(q);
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

const lazyMediaFile = (kind: 'image' | 'image-h' | 'audio', u: unknown, fallback: string): string =>
  typeof u === 'string' && u
    ? `../api/media/${kind}/${encodeURIComponent(u)}`
    : fallback;

export const roleContent = (library: { stories?: CharacterLike[] } | null | undefined, character: CharacterLike) => {
  interface MediaItem { u?: string; file?: string; model?: unknown; preferH?: boolean; [k: string]: unknown }
  const portraits = ((character.portraits || []) as MediaItem[]).map(p =>
    p && p.u && !p.model ? { ...p, file: lazyMediaFile(p.preferH ? 'image-h' : 'image', p.u, p.file || '') } : p);
  const cg = ((character.cg || []) as MediaItem[]).map(c =>
    c && c.u ? { ...c, file: lazyMediaFile('image', c.u, c.file || '') } : c);
  const voices = ((character.voices || []) as MediaItem[]).map(v =>
    v && v.u ? { ...v, file: lazyMediaFile('audio', v.u, v.file || '') } : v);
  const allStories = library?.stories || [];
  const stories = allStories.filter(s =>
    s.character === character.id || s.id === character.id || (Array.isArray(s.characters) && s.characters.includes(character.id)),
  );
  // Prefer explicit story id order on character if present and non-empty; otherwise category order.
  const orderedIds = (character as { stories?: unknown }).stories;
  if (Array.isArray(orderedIds) && orderedIds.length === stories.length && character.id !== 'main' && character.id !== 'extra') {
    const byId = new Map(stories.map(s => [s.id, s]));
    const inOrder = (orderedIds as string[]).map(id => byId.get(id)).filter((x): x is CharacterLike => Boolean(x));
    if (inOrder.length === stories.length) {
      return { portraits, cg, stories: inOrder, voices, motions: character.motions || [] };
    }
  }
  return {
    portraits,
    cg,
    stories,
    voices,
    motions: character.motions || [],
  };
};

export default {
  label: 'ソウルメイデンR',
  title: 'Soul Maiden R（ソウルメイデンR）',
  favoriteKey: 'soulmaidenr-favorites-v1',
  glyph: '✦',
  storyHostId: 'soulmaidenr-reader',
  storyEngine: () => 'soulmaidenr',
  Player: SoulMaidenPlayer,
  createStoryPlayer: () => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏《ソウルメイデンR》67 组角色动态立绘（Live2D Cubism 4 与 Spine 4.1）、R18 动态模型与多阶段动作、卡面与 R18 静态 CG、角色语音，以及内置 289 篇未解锁日文剧本（羁绊、支线、R18、主线、活动番外，支持 ADV 立绘布局、表情动作、背景、BGM、语音与音效）。',
  roleDescription: '动态立绘与静态立绘切换（立绘形态按钮）、R18 动态 CG（下方动作下拉框切换阶段动作，可放大预览）、静态 CG 画廊、内置剧情与角色语音',
  note: '剧本 100% 内置（22,645 句日文文本、未解锁 R18 全部可直读）；角色头像与静态立绘/CG 自动在后台预热，Live2D/Spine 模型、剧情背景与语音在查看或播放时按需从公开 CDN 拉取并缓存到本地 library/（无需 DMM 登录）。',
  voiceDescription: '角色好感与剧情语音（点击试听后自动解包为本地音频播放）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  discoveryLabel: '同步最新剧本与角色目录',
  discoveryHint: '从公开 CDN 拉取最新 GameBuild / CSV 构建清单并重建角色与全部剧本目录（无需账号或 Cookie）。',
  discoveryIds: false,
  portraitStatus: (character: CharacterLike) => {
    const p = (character.portraits || []).length;
    const m = (character.motions || []).length;
    return `动态立绘 ${p} 形态 · R18 动态模型 ${m} 组`;
  },
  features: {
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
    portraits: { label: '立绘与头像' },
    motions: { label: '动态 CG' },
    cg: { label: '静态 CG' },
    voices: { label: '角色语音' },
    stories: { label: '剧情（已内置）' },
  },
  canonical,
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
};
