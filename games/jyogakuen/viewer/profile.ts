import { CONSOLE_SNIPPET } from '../src/session.ts';
import { JyogakuenMotionPlayer } from './motion-player.ts';

const canonical = (id: unknown): string | null => {
  const text = String(id || '');
  return /^(?:[A-Za-z0-9_]{1,64}|group-[a-z0-9-]{2,40})$/.test(text) ? text : null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (!search || [character.id, character.name, ...(character.cards || []).map((c: any) => c.name)].join(' ').toLowerCase().includes(search))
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
  const section = rawSection === 'stories' || rawSection === 'cg' || id?.startsWith('group-') ? 'stories' : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter((story: any) => story.character === character.id || (story.characters || []).includes(character.id)),
  voices: character.voices || [],
  motions: character.motions || []
});

export default {
  label: '巨乳学園〜おっぱい狩り〜',
  title: 'JYOGAKUEN',
  favoriteKey: 'jyogakuen-favorites-v1',
  glyph: '🎀',
  Player: JyogakuenMotionPlayer,
  description: '鉴赏角色立绘（默认表情）、图鉴卡牌 CG、场景预览与动态 CG 序列帧鉴赏，播放卡牌语音，阅读主线、逆ナン与 H 回想剧情（含立绘表情、背景、动态 CG 序列帧、语音与 BGM）。',
  roleDescription: '立绘、卡牌 CG、场景预览、动态 CG 鉴赏、剧情（带立绘表情/背景/动态 CG/语音/BGM）与语音鉴赏',
  note: '剧本 JSON 随内置种子提供；目录更新与拉取新内容需在拉取对话框提供已登录会话参数。立绘、卡牌 CG、语音与 BGM 等媒体资源 CDN 匿名公开，按需下载即可离线播放。',
  voiceDescription: '卡牌语音与剧情语音（MP3），随已下载资源收录；点击即可试听。',
  requiresCompleteStories: false,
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
    artists: false
  },
  discoveryIds: true,
  discoveryLabel: '更新目录 / 拉取新内容',
  discoveryHint: '从服务器同步最新角色卡牌、主线、活动、逆ナン与 H 场景目录，并缓存新剧本 JSON。需已登录会话参数：点击「打开游戏页 ↗」打开 https://play.games.dmm.co.jp/game/jyogakuen 并登录进入游戏，再点击「复制控制台提取代码」，到该游戏页的 Console（上下文切到 game_frame (ifr)，即标有 osapi.games.dmm.com 的那一项）执行获取。',
  missingStoryMessage: '该角色暂无已缓存的剧本，点击「更新目录」拉取。',
  missingCgMessage: '该角色暂无已下载的 CG。点击「CG」或「全部资源」下载卡牌 CG 与场景预览。',
  rarities: [],
  scopes: {
    all: { label: '全部资源', savedFrom: ['portraits', 'cg', 'motions', 'voices', 'stories'] },
    portraits: { label: '立绘', savedFrom: ['portraits'] },
    cg: { label: '卡牌与 CG', savedFrom: ['cg'] },
    motions: { label: '动态 CG', savedFrom: ['motions'] },
    voices: { label: '语音', savedFrom: ['voices'] },
    stories: { label: '剧情素材', savedFrom: ['stories'] }
  },
  discoverySession: {
    buttonLabel: '复制控制台提取代码',
    siteUrl: 'https://play.games.dmm.co.jp/game/jyogakuen',
    siteLabel: '打开游戏页 ↗',
    code: CONSOLE_SNIPPET,
    help: [
      '【在哪个页面执行代码】https://play.games.dmm.co.jp/game/jyogakuen —— 一定要在这个游戏页面上执行（不要在本 CLH 页面或 DMM 首页执行）。',
      '1. 点击上方「复制控制台提取代码」复制代码（旁边「打开游戏页 ↗」可直接打开游戏网址）。',
      '2. 在打开的 https://play.games.dmm.co.jp/game/jyogakuen 页面登录并进入游戏主界面（能看到角色、菜单等画面的状态）。',
      '3. 在该游戏页面按 F12 打开开发者工具 → 切到 Console（控制台）标签。',
      '4. 把 Console 顶部的上下文下拉框（默认显示 top）切换到 game_frame (ifr)（标有 osapi.games.dmm.com 的那一项），再粘贴代码并按回车执行（正常 1 秒内生效）。',
      '5. 结果展示方式：因为 Chrome 会拦截跨源 iframe 的弹窗，代码会在游戏画面上方弹出一条绿色边框提示框并显示参数文本框，同时自动尝试复制到剪贴板。直接点提示框里的「点此复制参数」按钮复制最稳妥，然后回到本对话框 Ctrl+V 粘贴并点「开始拉取」。',
      '6. 若偶尔未直接命中内存（例如停在标题加载页）：在游戏画面点一下任意菜单触发一次请求即可自动捕获并出现同样的提示条。结果同时会打印一行 [jyogakuen] 前缀的日志到 Console（若被上下文过滤隐藏不影响使用）。'
    ].join('\n')
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const parts = [`CG ${character.cg?.length || 0} 张`];
    if (character.portraits?.length) parts.unshift(`立绘 ${character.portraits.length} 张`);
    if (character.motions?.length) parts.push(`动态 CG ${character.motions.length} 段`);
    if (character.voices?.length) parts.push(`语音 ${character.voices.length} 条`);
    return parts.join(' · ');
  }
};
