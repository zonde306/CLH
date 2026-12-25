const canonical = (id: unknown) => typeof id === 'string' && (id === 'main' || /^ch\d{1,4}$/.test(id)) ? id : null;

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') return tab !== 'favorites' && availability !== 'saved' && availability !== 'missing' && (!search || '全部剧情 CG 汇总 main ラスト・ロストパラダイス'.includes(search));
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.rarityLabel || '', character.iconKey || '', character.bio || ''].join(' ').toLowerCase();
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
  if (resolvedId === 'main' && section === 'presentation') sec = 'stories';
  return { tab: allowed.includes(page) ? page : 'characters', id: resolvedId, section: sec };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const resolvedSection = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${id}/${resolvedSection}` : ''}`;
};

export const roleContent = (library: any, character: any) => {
  const allStories = library.stories || [];
  const stories = character.id === 'main'
    ? allStories
    : allStories.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id));
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions: [],
  };
};

/** Fallback video preview player for model previews (portraits are rendered by LlpCatalogView). */
export class LlpVideoPlayer {
  host: HTMLElement;
  video: HTMLVideoElement;
  constructor(host: HTMLElement) {
    this.host = host;
    host.style.position = 'relative';
    this.video = document.createElement('video');
    this.video.autoplay = true; this.video.loop = true; this.video.muted = true; this.video.playsInline = true;
    this.video.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;';
    host.replaceChildren(this.video);
  }
  async load(model: any, options: { assetRoot?: string } = {}) {
    const base = options.assetRoot || '';
    const file = model.video || model.file || '';
    if (!file) throw new Error('该资源没有可播放的视频。');
    this.video.src = base ? `${base.replace(/\/$/, '')}/${file.split('/').map(encodeURIComponent).join('/')}` : file;
    await this.video.play().catch(() => {});
  }
  setAnimation() {}
  destroy() { this.video.pause(); this.video.remove(); }
}

export default {
  label: 'ラスト・ロストパラダイス',
  title: 'LAST LOST PARADISE',
  favoriteKey: 'llp-favorites-v1',
  glyph: '✦',
  storyHostId: 'llp-reader',
  storyEngine: () => 'llp',
  Player: LlpVideoPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: '鉴赏 Last Lost Paradise（ラスト・ロストパラダイス）角色动态立绘（WebM 带透明通道）、静态立绘、角色羁绊 CG、角色语音，以及内置全量剧本（羁绊剧情、世界观剧情、引导、探索与基地对话，支持背景、BGM、多立绘与语音同步播放）。',
  roleDescription: '动态立绘与静态立绘切换、シップミート CG 与角色语音（未下载的素材点击后即时从公开 CDN 拉取）',
  note: '全部资源来自游戏公开 CDN，无需 DMM 登录或 Cookie。动态立绘由游戏 MP4 提取透明通道并转为 WebM；语音提取自 CRI ACB/AWB（m4a）。',
  voiceDescription: '角色语音（派遣 / 行军 / 展示 / 战斗 / 羁绊，m4a 实时提取播放；点击「下载角色语音」可离线保存）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'llp-pos-',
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
    dynamicFilter: false,
  },
  discoveryIds: false,
  discoveryLabel: '同步最新目录',
  discoveryHint: '从公开 CDN 拉取最新资源版本清单与剧本数据表，无需登录或 Cookie（大陆网络需配置代理环境变量）。',
  missingStoryMessage: '该角色暂无收录剧情。',
  missingCgMessage: '该角色暂无シップミート CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源' },
    portraits: { label: '立绘' },
    cg: { label: 'CG' },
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
    return count ? `共 ${count} 种立绘（切换上方标签查看动态立绘或静态立绘）` : '该条目以剧情与 CG 鉴赏为主。';
  },
};
