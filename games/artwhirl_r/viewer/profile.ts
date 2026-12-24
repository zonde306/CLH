import { CONSOLE_SNIPPET } from '../src/session.ts';

const canonical = (id: unknown): string | null => {
  const text = String(id || '');
  return /^(?:[A-Z0-9_]{2,64}|group-[a-z0-9-]{2,40})$/.test(text) ? text : null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (!search || [character.id, character.name, ...(character.outfits || []).map((o: any) => o.label)].join(' ').toLowerCase().includes(search))
  );
}

export function readFavorites(value: unknown, library?: any) {
  try {
    const ids = JSON.parse(String(value || '[]'));
    const valid = Array.isArray(ids) ? ids.map(canonical).filter(Boolean) as string[] : [];
    const known = library?.characters ? new Set<string>(library.characters.map((c: any) => String(c.id))) : null;
    return new Set(known ? valid.filter(id => known.has(id)) : valid);
  } catch {
    return new Set<string>();
  }
}

export function readRoute(hash: unknown) {
  const [page, rawId, rawSection] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const id = allowed.includes(page) ? canonical(rawId) : null;
  const section = rawSection === 'stories' || id?.startsWith('group-') ? 'stories' : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || (story.characters || []).includes(character.id)),
  voices: character.voices || [],
  motions: []
});

export default {
  label: 'アートワール魔法学園の乙女たち R',
  title: 'ARTWHIRL R',
  favoriteKey: 'artwhirl_r-favorites-v1',
  glyph: '🌸',
  description: '鉴赏角色立绘（含表情差分与服装合集）、战斗立绘、剧情 CG 与 H 场景演出，播放角色配音与 BGM。',
  roleDescription: '立绘差分、CG、剧情（带立绘/背景/语音/BGM）与语音鉴赏',
  note: '剧本 JSON 缓存随内置种子提供；目录更新与拉取新角色需在拉取对话框提供已登录会话参数。立绘、CG、语音等媒体资源 CDN 匿名公开，按需下载即可离线播放。',
  voiceDescription: '剧情语音（MP3），随已下载剧本语音包收录；点击即可试听。',
  requiresCompleteStories: false,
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
    artists: false
  },
  discoveryIds: true,
  discoveryLabel: '拉取新角色 / 更新目录',
  discoveryHint: '从服务器同步最新角色、主线、活动与 H 场景目录，并缓存新剧本 JSON。需已登录会话参数：点击「打开游戏页 ↗」打开 https://play.games.dmm.co.jp/game/artwhirl_r 并登录进入游戏，再点击「复制控制台提取代码」，到该游戏页的 Console（上下文切到 game_frame (ifr)，即标有 osapi.games.dmm.com 的那一项）执行获取。也可选填角色 ID 或剧本 ID 限定预缓存范围。',
  missingStoryMessage: '该角色暂无已缓存的剧本，点击「更新目录」拉取。',
  missingCgMessage: '该角色暂无已下载的 CG。点击「CG」或「全部资源」下载剧本引用的背景与静态 CG。',
  rarities: [],
  scopes: {
    all: { label: '全部资源', savedFrom: ['portraits', 'cg', 'stories'] },
    portraits: { label: '立绘', savedFrom: ['portraits'] },
    cg: { label: 'CG', savedFrom: ['cg'] },
    stories: { label: '剧情素材', savedFrom: ['stories'] }
  },
  discoverySession: {
    buttonLabel: '复制控制台提取代码',
    siteUrl: 'https://play.games.dmm.co.jp/game/artwhirl_r',
    siteLabel: '打开游戏页 ↗',
    code: CONSOLE_SNIPPET,
    help: [
      '【在哪个页面执行代码】https://play.games.dmm.co.jp/game/artwhirl_r —— 一定要在这个游戏页面上执行（不要在本 CLH 页面或 DMM 首页执行）。',
      '1. 点击上方「复制控制台提取代码」复制代码（旁边「打开游戏页 ↗」可直接打开游戏网址）。',
      '2. 在打开的 https://play.games.dmm.co.jp/game/artwhirl_r 页面登录并进入游戏主界面（能看到角色、菜单等画面的状态）。',
      '3. 在该游戏页面按 F12 打开开发者工具 → 切到 Console（控制台）标签。',
      '4. 把 Console 顶部的上下文下拉框（默认显示 top）切换到 game_frame (ifr)（标有 osapi.games.dmm.com 的那一项），再粘贴代码并按回车执行（正常 1 秒内生效）。',
      '5. 结果展示方式：因为 Chrome 会拦截跨源 iframe 的弹窗，代码会在游戏画面上方弹出一条绿色边框提示框并显示参数文本框，同时自动尝试复制到剪贴板。直接点提示框里的「点此复制参数」按钮复制最稳妥，然后回到本对话框 Ctrl+V 粘贴并点「开始拉取」。',
      '6. 若偶尔未直接命中内存（例如停在标题加载页）：在游戏画面点一下任意菜单触发一次请求即可自动捕获并出现同样的提示条。结果同时会打印一行 [artwhirl_r] 前缀的日志到 Console（若被上下文过滤隐藏不影响使用）。'
    ].join('\n')
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const parts = [`立绘 ${character.portraits?.length || 0} 张`, `CG ${character.cg?.length || 0} 张`];
    if (character.kind === 'chara') parts.push(`语音 ${character.voices?.length || 0} 条`);
    return parts.join(' · ');
  }
};
