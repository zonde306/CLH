import { AgentXPlayer } from './player.ts';

const canonical = (id: unknown): string | null => {
  const s = String(id ?? '').trim();
  if (s === 'main') return s;
  return /^\d{1,5}$/.test(s) ? s : null;
};

export function catalogCharacters(library: { characters?: Array<Record<string, any>> }, opts: { tab?: string; favorites?: Set<string>; query?: string; availability?: string } = {}) {
  const { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' } = opts || {};
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: Record<string, any>) => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '剧情总览 全剧本 agentx'.includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.nameZh || '', character.bio || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown): Set<string> {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) as string[] : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, id, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const resolvedId = allowed.includes(page) ? canonical(id) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let sec = resolvedId && allowedSections.includes(section) ? section : 'presentation';
  if (resolvedId === 'main' && section === 'presentation') sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: { stories?: Array<Record<string, any>> }, character: Record<string, any>) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter(s => s.character === character.id || (s.characters || []).includes(character.id));
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions: character.motions || [],
  };
};

export default {
  label: 'エージェントX（AgentX）',
  title: 'AGENT X',
  favoriteKey: 'agentx-favorites-v1',
  glyph: '✦',
  storyHostId: 'agentx-reader',
  storyEngine: () => 'agentx',
  Player: AgentXPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: unknown, _metadata?: unknown): unknown => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏 AgentX（エージェントX）41 位角色的 Spine 4.1 动态立绘（可切换全部骨骼动作）、动态 HCG 循环视频、静态 HCG 画廊与角色语音，并内置全部未解锁剧情：320 篇 ADV 剧本（107 主线、138 羁绊、22 支线、51 篇 HCG 成人剧情、序章）与 40 篇分支私密聊天（含结局 CG）。',
  roleDescription: '动态立绘（右上角切换 Spine 动作）与动态 CG 视频（HCG 循环 / 收尾 / Cut-in）· 静态 CG 画廊 · 角色语音（点击实时从公开 CDN 拉取 AAC 音频）',
  note: '资源来自游戏公开 CloudFront CDN，无需 DMM 登录或 Cookie。剧情文本与日/简双语已离线编译内置；立绘、视频、CG 与语音在首次播放时实时解包缓存到本地，也可点击「下载资源」提前批量缓存。',
  voiceDescription: '角色语音按问候招募 / 日常触摸 / 情绪 / 战斗 / 好感 / 亲密等分组，点击即从公开 CDN 按需解包播放（m4a）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'agentx-pos-',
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
  discoveryLabel: '同步最新目录与剧本',
  discoveryHint: '从公开 CloudFront CDN 重新拉取资源清单、主数据与 AVG/Lang 表，无需 DMM 登录或 Cookie。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '该角色暂无静态 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘与头像' },
    motions: { label: '动态 CG 视频' },
    cg: { label: '静态 CG' },
    voices: { label: '角色语音' },
    stories: { label: '剧情背景与音乐' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: Record<string, any>) => {
    const nm = `${character.name || ''}${character.nameZh && character.nameZh !== character.name ? `（${character.nameZh}）` : ''}`;
    return `${nm} · Spine 动态立绘 + ${character.motions?.length || 0} 段动态视频`;
  },
};
