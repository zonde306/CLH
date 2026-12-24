const GROUP_IDS = new Set(['0000', '0001', '0002']);
const canonical = (id: unknown) => {
  const text = String(id ?? '');
  return GROUP_IDS.has(text) || /^[0-9]{4}$/.test(text) ? text : null;
};
const SECTIONS = new Set(['presentation', 'stories', 'voices']);
const defaultSection = (id: string | null, section: unknown) => {
  if (id && GROUP_IDS.has(id)) return 'stories';
  return SECTIONS.has(String(section)) ? String(section) : 'presentation';
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = query.trim().toLowerCase();
  const match = (character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (!search || [character.id, character.name, character.historicalName, character.cv, character.kindLabel, ...(character.nameAliases || [])]
      .filter(Boolean).join(' ').toLowerCase().includes(search));
  const characters = (library.characters || []) as any[];
  // 剧情合集条目固定置顶，角色随后，方便直接找到主线/活动剧情。
  const groups = characters.filter(item => item.kind === 'story-group' && match(item));
  const roles = characters.filter(item => item.kind !== 'story-group' && match(item));
  return [...groups, ...roles];
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    return new Set(Array.isArray(ids) ? ids.map(canonical).filter(Boolean) as string[] : []);
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, rawId, section] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const id = allowed.includes(page) ? canonical(rawId) : null;
  return { tab: allowed.includes(page) ? page : 'characters', id, section: defaultSection(id, section) };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${defaultSection(id, section)}` : ''}`;

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || (story.characters || []).includes(character.id)),
  voices: character.voices || [],
  motions: []
});

export default {
  label: '恋姫†大戦',
  title: '恋姫†大戦（DMM X指定）',
  favoriteKey: 'koihimetaisen-favorites-v1',
  glyph: '恋',
  description: '拉取恋姬角色的立绘、表情差分、CG 与剧情语音，或按章节阅读主线、活动与卡面剧情。',
  roleDescription: '立绘与表情、CG、剧情和语音鉴赏',
  note: '资源来自游戏公开 CDN（无需登录、不锁地区）；立绘表情按原始画布坐标叠加还原，剧情按演出指令逐步还原背景、立绘、动画、BGM 与语音。',
  voiceDescription: '从已下载剧情中收集的角色语音（MP3），点击即可试听。',
  requiresCompleteStories: false,
  hideRoleRarity: true,
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: false,
    dynamicCg: false,
    staticCg: true,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false
  },
  discoveryIds: false,
  discoveryLabel: '更新目录',
  discoveryHint: '从公开 CDN 读取最新角色与剧本目录，不需要登录。',
  emptyCatalogMessage: '目录尚未载入。请先点击「更新目录」同步角色清单。',
  missingStoryMessage: '该分类暂无已保存的剧情。点击「下载剧情」获取文本与语音后可在内置播放器阅读。',
  missingCgMessage: '该分类暂无已保存的 CG。可通过「下载 CG」获取剧情 CG 与背景。',
  rarities: [],
  scopes: {
    all: { label: '全部资源（含剧情语音）', savedFrom: ['all', 'stories'] },
    portraits: { label: '立绘与表情' },
    cg: { label: 'CG与背景' },
    voices: { label: '剧情语音' },
    stories: { label: '剧情（含立绘/CG/语音）' }
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    if (character.kind === 'story-group') return `${character.storyIds?.length ?? 0} 篇剧本 · 下载剧情后可在线阅读`;
    const count = (character.portraits || []).length;
    const emotions = (character.portraits || []).reduce((sum: number, item: any) => sum + Math.max(0, (item.emotions?.length || 1) - 1), 0);
    return count ? `已保存 ${count} 套服装立绘 · ${emotions} 个表情差分` : '暂无已保存的立绘。';
  }
};
