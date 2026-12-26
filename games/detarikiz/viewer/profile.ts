import { DetarikiModelPlayer } from './model-viewer.ts';
import { CONSOLE_SNIPPET } from './session-snippet.ts';

const canonical = (id: unknown) => {
  if (typeof id !== 'string') return null;
  if (id === 'main' || /^\d{1,4}$/.test(id)) return id;
  return null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) => {
    if (character.id === 'main') {
      const show = tab !== 'favorites' && availability !== 'saved' && availability !== 'missing';
      if (!show) return false;
      return !search || '全部剧情 主线 角色 未解锁 总览 main デタリキ detariki でたりき'.includes(search);
    }
    if (tab === 'favorites' && !favorites.has(character.id)) return false;
    if (availability === 'saved' && !character.collected) return false;
    if (availability === 'missing' && character.collected) return false;
    if (!search) return true;
    const hay = [character.id, character.name, character.rarityLabel || '', character.cv || '', character.bio || ''].join(' ').toLowerCase();
    return hay.includes(search);
  });
}

export function readFavorites(value: unknown) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    if (!Array.isArray(ids)) return new Set<string>();
    const out = new Set<string>();
    for (const v of ids) { const c = canonical(v); if (c) out.add(c); }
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

export default {
  label: 'でたりきZX',
  title: 'DETARIKI Z',
  favoriteKey: 'detarikiz-favorites-v1',
  glyph: '✧',
  storyHostId: 'detarikiz-reader',
  storyEngine: () => 'detarikiz',
  Player: DetarikiModelPlayer,
  createStoryPlayer: (_host: HTMLElement, _options: any) => { throw new Error('entry 覆盖 createStoryPlayer'); },
  description: 'でたりきZX（DETARIKI Z）全 3D 角色立绘、3D 房间与角色动作剧情、角色语音。内置 4,907 篇完整 3D 剧本（含主线、好感、H 场景、惊喜剧情及未解锁章节），模型、贴图、动作、场景与语音从公开 CDN 按需解包即时渲染。',
  roleDescription: '官方游戏为纯 3D 模型立绘（无独立 2D 立绘资产）。3D 立绘支持鼠标拖拽旋转、滚轮缩放，并可切换 3D 服装、动作与表情差分。',
  note: '剧本、模型、动作、场景与音频均来自官方 CDN（detarikiz.cdn.dmmgames.com），查看与播放全部无需 DMM 登录。游戏为 Unity 全 3D 引擎，剧情文本为官方日文原文。部分 H 场景分支线自动取默认分支（分支标记保留在文本中）。',
  voiceDescription: '角色语音与剧情配音（m4a 实时从公开资源包拉取；点击「下载语音」可离线保存到本地）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: true,
  storyPositionPrefix: 'detarikiz-pos-',
  features: {
    presentation: true,
    sections: true,
    voices: true,
    stories: true,
    motions: false,
    dynamicCg: false,
    staticCg: false,
    discovery: true,
    rarity: false,
    artists: false,
    dynamicFilter: false,
  },
  discoveryIds: true,
  discoveryLabel: '拉取新角色 / 更新目录',
  discoveryHint: '通过官方 API 拉取最新角色主表、未解锁新剧本（自动解密并编译为本地 JSON）与新角色语音，公开模型/场景/语音仍走免鉴权 CDN。首次需粘贴会话参数（dmm_id 必填，guid/session_id 建议由下方代码自动提取），本地会自动缓存一份到 state/session.json；之后可在「会话缓存」弹窗里一键复制复用。可填角色 ID（空格分隔）只拉指定角色剧情。',
  discoverySession: {
    buttonLabel: '复制控制台提取代码',
    siteUrl: 'https://play.games.dmm.co.jp/game/detarikiz',
    siteLabel: '打开游戏页 ↗',
    code: CONSOLE_SNIPPET,
    help: [
      '【为什么不用 console.log / alert】Chrome 对非 top 的 iframe（游戏内嵌页）会屏蔽 console.log 输出与 alert/prompt 弹窗，所以本提取代码改为**在游戏画面内部直接绘制一个网页 popup 悬浮框**展示参数并提供「点此复制参数」按钮。',
      '1. 点上方「复制控制台提取代码」复制代码，再点「打开游戏页 ↗」进入官方游戏（可正常登录进入主界面；首次点过登录后，后续 token/session 失效也可只填 dmm_id 自动重新登录）。',
      '2. 在官方游戏页面按 F12 → 切到 Console。Console 顶部的执行上下文下拉框**不用切**（top 或 game_frame 均可；若 top 下没反应就切到 game_frame (osapi.games.dmm.com 所在 iframe)）。粘贴代码回车执行。',
      '3. 代码会立即在游戏画面顶部弹出「DETARIKI Z 会话参数」窗口：如果自动识别到 dmm_id 可直接点「点此复制参数」；若提示未捕获完整参数，在游戏画面随便点一下（切换菜单/角色）即会自动解密捕获游戏发出的网络请求并填入完整 dmm_id / guid / session_id，并自动尝试复制。',
      '4. 也可以不抓 session_id：直接在弹窗里确认/手填数字 dmm_id 后点复制，回 CLH 粘贴后服务端会按官方登录链自动重新登录获取新 session_id 并在本地缓存一份。',
      '5. 回 CLH「拉取新角色」对话框，把刚复制的 JSON 粘贴到「已登录会话参数」文本框，点「开始拉取」即可。进度会显示在页面顶部资源状态条。',
    ].join('\n'),
  },
  missingStoryMessage: '该条目暂无收录剧情。',
  missingCgMessage: '该角色暂无独立 CG 图片（游戏内 CG 为 3D 场景演出，请在剧情中播放查看）。',
  rarities: [],
  scopes: {
    all: { label: '全部语音' },
    voices: { label: '角色语音' },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    if (character.id === 'main') return '全剧本总览条目，可切换到「剧情」页签播放所有内置剧本。';
    const n = (character.portraits || []).length;
    return n ? '3D 立绘实时拉取官方模型与贴图包渲染（支持鼠标拖拽旋转、滚轮缩放，下方可切换服装/动作/表情）。' : '该条目以剧情鉴赏为主。';
  },
};
