import { Player } from './spine-player.ts';
import { TechCronossStoryPlayer } from './story-player.ts';

const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^ch\d{1,5}$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', artist = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '全部剧情 回想 main 汇总'.includes(search));
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (artist && artist !== 'all' && !(character.artists || []).includes(artist)) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.nickname || '', character.cv || '', (character.name || '').replace(/[\s\u3000]+/g, '')].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices', 'motions'];
  let sec = resolvedId && allowedSections.includes(section) ? section : 'presentation';
  if (resolvedId === 'main' && section !== 'stories') sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section !== 'stories' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id));
  return {
    portraits: character.portraits || [],
    cg: (character.cg || []).map((i: any) => ({ ...i, file: i.file || '' })),
    stories,
    voices: (character.voices || []).map((v: any) => ({ ...v, file: v.file || '' })),
    motions: character.id === 'main' ? [] : (library.skeletons || []).filter((m: any) => m.character === character.id && m.kind === 'cg'),
  };
};

export default {
  label: 'TechCronoss X',
  title: 'TECHCRONOS X',
  favoriteKey: 'techcronoss-favorites-v1',
  glyph: '⚡',
  storyHostId: 'techcronoss-reader',
  storyEngine: () => 'techcronoss',
  Player,
  createStoryPlayer: (host: HTMLElement, options: any, _metadata: any) => new TechCronossStoryPlayer(host, options),
  description: '鉴赏 TechCronoss X（テクロノス）Spine 4.2 立绘（表情/服装差分）、Assist2D 与 H 动态骨骼动画、事件 CG、USM 剧情动画与全量配音剧情（含未解锁主线、角色剧情与 Legekuro 回想）。',
  roleDescription: 'Spine 立绘与表情差分、动态骨骼演出、事件 CG、剧情动画与角色配音鉴赏（未预下载的资源点击后即时从公开 CDN 拉取转换）',
  note: '全部剧本、立绘、CG、语音与 USM 动画均来自公开 CDN（无地域限制、无需 DMM 登录或 Cookie）。立绘与动态 CG 为 Spine 4.2 骨骼实时渲染，语音为 CRI ACB 即时解包转 m4a，视频为 USM 即时转 MP4。',
  voiceDescription: '剧情与角色语音（CRI ACB 按需实时解码，首次拉取银行包后同组秒播；点击「下载角色语音」可预存本地）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'techcronoss-pos-',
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
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 拉取最新 Addressables 目录、Sound CSV 与全量剧本（含未解锁剧情），无需登录或 Cookie。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '暂无 CG 数据。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    motions: { label: '动态骨骼' },
    cg: { label: 'CG 与动画' },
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
    return count ? 'Spine 4.2 实时立绘（下方按钮切换表情差分；动态骨骼标签可欣赏 Assist2D / H 骨骼动作）' : '该条目汇总全部剧情与回想。';
  },
};
