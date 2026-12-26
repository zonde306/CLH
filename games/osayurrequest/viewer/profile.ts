import { Player } from './player.ts';

const canonical = (id: unknown) => {
  if (typeof id !== 'string') return null;
  if (id === 'main' || /^\d{1,7}$/.test(id)) return id;
  return null;
};

export function voiceRelPath(key: string): string {
  return `media/voice/${String(key).replace(/\.mp3$/i, '')}.mp3`;
}

export function cgThumbRelPath(c: { key?: string; kind?: string }): string {
  const k = String(c.key || '');
  if (c.kind === 'bg') return `media/bg/${k.replace(/\.jpg$/i, '')}.jpg`;
  return `media/cg/thumb/${k}`;
}

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', rarity = 'all', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((c: any) => {
    if (c.id === 'main') {
      if (tab === 'favorites' || availability === 'saved' || availability === 'missing') return false;
      return !search || '全部剧情 总览 主线 背景 动态cg main おさわり'.includes(search);
    }
    if (tab === 'favorites' && !favorites.has(String(c.id))) return false;
    if (availability === 'saved' && !c.collected) return false;
    if (availability === 'missing' && c.collected) return false;
    if (rarity && rarity !== 'all' && String(c.rarityId) !== String(rarity)) return false;
    if (!search) return true;
    const hay = [c.id, c.name, c.rarityLabel || '', c.bio || '', c.description || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    if (!Array.isArray(ids)) return new Set<string>();
    const out = new Set<string>();
    for (const v of ids) {
      const c = canonical(v);
      if (c) out.add(c);
    }
    return out;
  } catch { return new Set<string>(); }
}

export function readRoute(hash: unknown) {
  const [page, rawId, rawSection] = String(hash || '').replace(/^#/, '').split('/');
  const allowedTabs = ['characters', 'favorites'];
  const tab = allowedTabs.includes(page) ? page : 'characters';
  const id = allowedTabs.includes(page) ? canonical(rawId) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let section = id && allowedSections.includes(rawSection) ? rawSection : 'presentation';
  if (id === 'main' && section === 'presentation') section = 'stories';
  return { tab, id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const sec = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${sec}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  let stories = character.id === 'main'
    ? allStories
    : allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(String(character.id)));
  if (character.id !== 'main' && stories.length === 0) {
    // Most heroines do not have a standalone role chapter on disk yet; surface main chapters
    // instead of leaving the story tab at 0.
    stories = allStories.filter((s: any) => s.category === 'main' || s.category === 'adult-main');
  }
  const cg = (character.cg || []).map((c: any, idx: number) => ({
    ...c,
    file: c.hdAvatar ? `media/figure/${c.hdAvatar}.png` : cgThumbRelPath(c),
    label: c.label || `CG ${idx + 1}`,
  }));
  const voices = (character.voices || []).map((v: any, idx: number) => ({
    ...v,
    file: voiceRelPath(v.voiceKey || v.tag || ''),
    label: v.label || `语音 ${idx + 1}`,
  }));
  return {
    portraits: character.portraits || [],
    cg,
    stories,
    voices,
    motions: character.motions || [],
  };
};

export function prepareLibrary(library: any) {
  const rarities = [5, 4, 3, 2];
  for (const c of library?.characters || []) {
    const r = Number(c.rarity) || 0;
    if (r > 0) c.rarityId = r;
    else {
      const m = String(c.rarityLabel || '').match(/(\d+)/);
      c.rarityId = m ? Number(m[1]) : rarities[3];
    }
    if (c.iconKey && !c.icon) c.icon = `media/icon/${c.iconKey}.png`;
    c.cgAvailable = c.cgAvailable !== false;
    c.voiceAvailable = c.voiceAvailable !== false;
    c.storyAvailable = c.storyAvailable !== false;
    if (c.id === 'main') c.rarityId = 5;
  }
  if (Array.isArray(library?.skeletons)) {
    for (const s of library.skeletons) {
      if (s.kind === 'portrait' && !s.defaultAnimation) s.defaultAnimation = 'idle';
    }
  }
  return library;
}

export default {
  label: 'おさわり勇者さまR',
  title: 'おさわり勇者さまR Re:Quest',
  favoriteKey: 'osayurrequest-favorites-v1',
  glyph: '勇',
  storyHostId: 'game-story-reader',
  storyEngine: () => 'osayu',
  storyPositionPrefix: 'osayu-pos-',
  Player,
  createStoryPlayer: (_host: HTMLElement, _options: any): any => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: 'おさわり勇者さまR Re:Quest（おさわり勇者さまR）战姬 Spine 立绘、AIChat 触摸互动模型、剧情动态 CG、相册原图/动态视频、角色语音与主线/角色/R18 剧本。立绘与互动模型支持即时按需拉取，无需预先下载。',
  roleDescription: 'Spine 立绘 · AIChat 触摸互动 · 剧情动态 CG · 相册与动态视频 · 语音 · 剧情',
  note: '全部资源来自官方公开游戏源站与 CDN（无需 DMM 登录、Cookie 或游戏 ticket），静态资源未加密（Spine 3.8 skel + 明文 atlas/PNG + MP3/MP4）。下载优先走官方 CDN，CDN 报错/限流自动回退源站域名；媒体首次访问按需拉取并本地缓存。R18 标签含成人内容。',
  voiceDescription: '日常、战斗、触摸（头/胸/下身）及 R18 语音（MP3，点击即自动按需拉取并缓存到本地）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: false,
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    staticCg: true,
    discovery: true,
    rarity: true,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录与剧本',
  discoveryHint: '从官方公开源站拉取最新战姬/皮肤/相册/语音配置与主线、角色、R18 剧本（无需登录 Cookie）。',
  missingStoryMessage: '该角色暂未收录个人剧情，可在「全剧情与背景总览」中查看全部主线与剧本。',
  missingCgMessage: '该角色暂无相册 CG 收录。',
  rarities: [
    { id: 5, label: '★5' },
    { id: 4, label: '★4' },
    { id: 3, label: '★3' },
    { id: 2, label: '★2' },
  ],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    motions: { label: '互动与动态CG' },
    cg: { label: '相册CG' },
    stories: { label: '剧情资源' },
    voices: { label: '语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  prepareLibrary,
  portraitStatus: (character: any) => {
    const n = (character.portraits || []).length;
    return n ? `共 ${n} 套 Spine 立绘（实时渲染，可切换页签；首次自动拉取骨骼与高清贴图）` : '该条目以剧情与背景鉴赏为主。';
  },
};
