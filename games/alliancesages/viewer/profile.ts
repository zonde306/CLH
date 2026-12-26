import { Player } from './spine-player.ts';
import { AllianceSagesStoryPlayer } from './story-player.ts';

const canonical = (id: unknown) => (typeof id === 'string' && (id === 'main' || /^\d{2,8}$/.test(id)) ? id : null);

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') {
      return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing'
        && (!search || '全剧情 回想 主线 メインストーリー main'.toLowerCase().includes(search));
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name || '', character.cv || '', character.titleText || ''].join(' ').toLowerCase();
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
  if (resolvedId === 'main' && section !== 'presentation') sec = 'stories';
  if (resolvedId === 'main' && !section) sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section !== 'presentation' ? 'stories' : section;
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
  label: 'Alliance Sages R',
  title: 'アライアンスセージス',
  favoriteKey: 'alliancesages-favorites-v1',
  glyph: '✦',
  storyHostId: 'alliancesages-reader',
  storyEngine: () => 'alliancesages',
  Player,
  createStoryPlayer: (host: HTMLElement, options: any, _metadata: any) => new AllianceSagesStoryPlayer(host, options, _metadata),
  description: '鉴赏《アライアンスセージス》（Alliance Sages R）角色 Spine 立绘与表情皮肤、动态 HCG（Spine 3.8 骨骼动画）、回想 CG、角色语音，以及好感、个人支线、小剧场、主线与活动剧情（公开 CDN 免登录直接拉取，含全部未解锁剧情）。',
  roleDescription: 'Spine 骨骼立绘（切换皮肤/表情与动作）、动态 CG 实时渲染、剧情回想 CG 与角色语音（未预下载资源在鉴赏或播放时自动从公开 CDN 拉取解包）',
  note: '全部剧本、立绘、CG 与语音均来自游戏公开 CDN（无地域限制、无需 DMM 登录或 Cookie）。动态立绘与动态 CG 使用 Spine 3.8 骨骼实时渲染，语音与 BGM 按需从 Unity Bundle 解包为 m4a。',
  voiceDescription: '角色触摸与战斗语音、剧情配音（CRI/AAC 音频按需从公开 CDN 解包为 m4a，点击即可试听未解锁语音）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: false,
  storyPositionPrefix: 'asr-pos-',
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
  discoveryHint: '从公开 CDN 重新拉取最新版本号、Bundle 清单、AES 解密主数据表与全量剧情脚本包并编译目录。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '暂无 CG 数据。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    motions: { label: '动态 CG' },
    cg: { label: 'CG' },
    stories: { label: '剧情背景与BGM' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const count = (character.portraits || []).length;
    return count ? 'Spine 立绘实时渲染与高清立绘 PNG 可切换（下方页签切换形态；动态立绘支持皮肤与动作切换）' : '该条目汇总全部主线、活动与公共剧情。';
  },
};
