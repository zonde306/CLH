import { Player } from './spine-player.ts';
import { KyonyuStoryPlayer } from './story-player.ts';

const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^\d{4,9}$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing'
        && (!search || '全部剧情 回想 main 汇总'.includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name || '', (character.nameJp || ''), (character.voicer || ''), character.kindLabel || ''].join(' ').toLowerCase();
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
  const allowedSections = ['presentation', 'stories', 'voices'];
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
    motions: character.id === 'main' ? [] : (character.motions || []),
  };
};

export default {
  label: '巨乳ファンタジー バーストX',
  title: '巨乳ファンタジー バーストX',
  favoriteKey: 'kyonyuburstx-favorites-v1',
  glyph: '⚜',
  storyHostId: 'kyonyuburstx-reader',
  storyEngine: () => 'kyonyuburstx',
  Player,
  createStoryPlayer: (host: HTMLElement, options: any, metadata: any) => new KyonyuStoryPlayer(host, options, metadata),
  description: '鉴赏《巨乳ファンタジー バーストX》角色立绘与表情差分、Spine 4.1 动态立绘与动态 HCG、剧情静态 CG、角色语音、BGM 与 SE，以及主线、活动、羁绊与全部 H 剧情（公开 CDN 免登录直接拉取，全部未解锁剧本内置可读）。',
  roleDescription: '立绘 body+表情片实时合成与表情差分切换、Spine 4.1 动态 HCG / 动态立绘、静态 HCG 画廊与角色语音（按需从公开 CDN 拉取转换）',
  note: '全部剧本、立绘、CG、语音、BGM 均来自 FunYour 公开 CDN（大陆 IP 直连、无 Cookie 鉴权、标准 UnityFS 无加密）。剧情语音为原版已有配音（台词级 voice tag），无语音旁白行属官方原版设定。',
  voiceDescription: '角色语音来自 hero_talk 静态台词表与立绘语音包（m4a），点击即可在线试听未解锁语音。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'kyonyuburstx-pos-',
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
  discoveryHint: '从公开 CDN 重新拉取最新 AssetBundle 清单、表格与全量 jp/newjp 剧情脚本，并更新 Spine 动作列表。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '暂无静态 CG 数据，可在动态立绘 / HCG 页签查看 Spine 模型。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    motions: { label: '动态 HCG / Spine' },
    cg: { label: '静态 CG' },
    stories: { label: '剧情关联资源' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    if (character.id === 'main') return '点击任意剧情即可进入 ADV 播放器（支持立绘表情、静态 CG、Spine 动态 HCG、背景、语音、BGM 与 SE）。';
    const count = (character.portraits || []).length;
    return count ? 'body + 表情脸部补丁实时合成（点击下方表情按钮或表情下拉框切换差分；立绘/动态模型均为官方原版资源）' : '暂无立绘资源。';
  },
};
