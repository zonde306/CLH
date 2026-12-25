import { Player } from './spine-player.ts';
import { RezoririStoryPlayer } from './story-player.ts';

const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^\d{2,8}$/.test(id)) ? id : null;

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
    const hay = [character.id, character.name || '', (character.name || '').replace(/[\s　]+/g, '')].join(' ').toLowerCase();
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
    motions: character.id === 'main' ? [] : (character.motions || []),
  };
};

export default {
  label: 'Resonance Lilium',
  title: 'レゾナンスリリウム',
  favoriteKey: 'rezoriri-favorites-v1',
  glyph: '✦',
  storyHostId: 'rezoriri-reader',
  storyEngine: () => 'rezoriri',
  Player,
  createStoryPlayer: (host: HTMLElement, options: any, _metadata: any) => new RezoririStoryPlayer(host, options, _metadata),
  description: '鉴赏《レゾナンスリリウム》（Resonance Lilium）角色立绘与表情差分、Spine 4.2 动态 HCG、剧情 CG、全语音台词，以及主线、羁绊与互动剧情（公开 CDN 免登录直接拉取，含未解锁剧情）。',
  roleDescription: '立绘合成与表情差分、动态 HCG 骨骼动画、剧情 CG 与角色语音（未预下载资源在播放时自动从公开 CDN 拉取转换）',
  note: '全部剧本、立绘、CG 与语音均来自 FunYour 公开 CDN（无地域限制、无需 DMM 登录或 Cookie）。动态 HCG 为 Spine 4.2 骨骼实时渲染，语音与 BGM 按需从 ACB/AWB 解包转为 m4a。',
  voiceDescription: '剧情与角色语音（CRI ADX 语音包按需实时解包为 m4a，点击即可试听未解锁语音）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: false,
  storyPositionPrefix: 'rezoriri-pos-',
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
  discoveryHint: '从公开 CDN 重新拉取最新 AssetBundle 清单、表格与全量剧情脚本，并更新动态 CG Spine 动作列表。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '暂无 CG 数据。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    motions: { label: '动态 CG' },
    cg: { label: 'CG' },
    stories: { label: '剧情关联资源' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    return count ? '分层合成 PNG 立绘（切换下方表情差分按钮查看表情变化；点击立绘表情按钮或剧本可查看对话效果）' : '该条目汇总全部主线、羁绊与互动剧情。';
  },
};
