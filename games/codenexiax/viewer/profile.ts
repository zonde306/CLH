import { CodenexiaPlayer } from './player.ts';

interface MediaItem {
  u?: string;
  file?: string;
  model?: string;
  preferH?: boolean;
  [key: string]: unknown;
}

interface CharacterLike {
  id: string;
  name?: string;
  desc?: string;
  bio?: string;
  character?: string;
  characters?: string[];
  collected?: boolean;
  portraits?: MediaItem[];
  cg?: MediaItem[];
  stories?: string[];
  voices?: MediaItem[];
  motions?: MediaItem[];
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
  typeof u === 'string' && u ? `../api/media/${kind}/${encodeURIComponent(u)}` : fallback;

export const roleContent = (library: { stories?: Array<{ id: string; character?: string; characters?: string[]; [k: string]: unknown }> } | null | undefined, character: CharacterLike) => {
  const portraits = (character.portraits || []).map(p =>
    p && p.u && !p.model ? { ...p, file: lazyMediaFile(p.preferH ? 'image-h' : 'image', p.u, p.file || '') } : p);
  const cg = (character.cg || []).map(c =>
    c && c.u ? { ...c, file: lazyMediaFile('image', c.u, c.file || '') } : c);
  const voices = (character.voices || []).map(v =>
    v && v.u ? { ...v, file: lazyMediaFile('audio', v.u, v.file || '') } : v);
  const allStories = library?.stories || [];
  const stories = allStories.filter(s =>
    s.character === character.id || s.id === character.id || (Array.isArray(s.characters) && s.characters.includes(character.id)),
  );
  const orderedIds = character.stories;
  if (Array.isArray(orderedIds) && orderedIds.length === stories.length) {
    const byId = new Map(stories.map(s => [s.id, s]));
    const inOrder = orderedIds.map(id => byId.get(id)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    if (inOrder.length === stories.length) {
      return { portraits, cg, stories: inOrder, voices, motions: character.motions || [] };
    }
  }
  return { portraits, cg, stories, voices, motions: character.motions || [] };
};

export default {
  label: 'コードネクシアX',
  title: 'Codenexia X（コードネクシアX）',
  glyph: '✧',
  favoriteKey: 'codenexiax-favorites-v1',
  storyHostId: 'codenexiax-reader',
  storyEngine: () => 'codenexiax',
  Player: CodenexiaPlayer,
  createStoryPlayer: () => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏《コードネクシアX》角色 Spine 立绘、好感 R18 静态大图 CG 与动态场景模型、202 条角色语音，以及从公开 CDN 直接解析的内置 77 篇未解锁日文剧情（主线、好感 R18、活动剧情，支持立绘站位、动态 CG 阶段动画、背景、BGM、环境音与音效）。',
  roleDescription: 'Spine 立绘切换（Idle / ColseUp 动作下拉框，可放大预览）、好感静态大图 CG、动态 R18 CG、内置剧情与角色语音',
  note: '剧本与图鉴 100% 内置（无需 DMM 登录、无需解锁）；Spine 模型、CG、剧情背景与音频在首次查看或播放时按需从官方 Yostar/公开 AssetBundle CDN 拉取并缓存到本地 library/，后续离线可用。',
  voiceDescription: '角色好感与事件语音（点击试听后自动从 AssetBundle 解包为 AAC 音频播放）',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  discoveryLabel: '同步最新剧本与角色目录',
  discoveryHint: '从公开 CDN 拉取最新 GameBuild / CSV 构建清单并重建角色与全部剧本目录（无需账号或 Cookie）。',
  discoveryIds: false,
  portraitStatus: (character: CharacterLike) => {
    const p = (character.portraits || []).length;
    const c = (character.cg || []).length;
    const m = (character.motions || []).length;
    return `立绘 ${p} 形态 · 静态 CG ${c} 张 · 动态 CG ${m} 组`;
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
