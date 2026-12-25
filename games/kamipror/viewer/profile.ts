import { CONSOLE_SNIPPET } from '../src/session.ts';

const canonical = (id: unknown): string | null => {
  const text = String(id || '');
  return /^(?:c\d+|u\d+|main)$/.test(text) ? text : null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (!search || [character.id, character.name, character.rare, character.element, character.description].join(' ').toLowerCase().includes(search))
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
  const section = ['stories', 'cg', 'voices', 'presentation'].includes(rawSection) ? rawSection : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || [])
    .filter((story: any) => story.character === character.id || (story.characters || []).includes(character.id))
    .sort((a: any, b: any) => {
      if (a.kind !== b.kind) return a.kind === 'ks' ? -1 : 1;
      return String(a.scenarioId).localeCompare(String(b.scenarioId), undefined, { numeric: true });
    }),
  voices: character.voices || [],
  motions: []
});

export default {
  label: '神姫PROJECT R',
  title: '神姫PROJECT R',
  favoriteKey: 'kamipror-favorites-v1',
  glyph: '✨',
  description: '阅读神姫主线、神姫/幻獣角色剧情与 H 场景（含动态 Spine CG 与经典胶片动态 CG、立绘、背景、语音和 BGM）。',
  roleDescription: '立绘差分、背景/CG、主线与角色剧情（带立绘/背景/语音/BGM）及 H 场景动态演出鉴赏',
  note: '内置目录包含主线与全角色剧集入口。点击任意剧本即可实时从公开 CDN 拉取并本地缓存（包括未解锁剧情）；也可点击「更新目录」用已登录会话参数同步最新角色列表与剧集。立绘/CG/语音等静态资源 CDN 匿名公开，无需鉴权。',
  voiceDescription: '已下载剧情中收录的语音（MP3 / OGG），点击即可试听。',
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
  discoveryHint: '从服务器同步最新神姫、幻獣角色列表与主线/角色/幻獣剧集目录，并编译缓存 .ks 剧本到本地。需要已登录会话参数（X-KH-Session）：点击「打开游戏页 ↗」登录进入神姫PROJECT R，再按对话框说明提取会话参数。也可在框内输入角色 ID（如 1 或 c1）或留空由目录自动覆盖。',
  missingStoryMessage: '该角色暂无收录的剧本。可点击「拉取新角色 / 更新目录」提供会话参数同步目录，或在输入框输入角色编号刷新。',
  missingCgMessage: '该角色暂无已下载的静态 CG 或背景。点击「CG」下载其剧情引用的背景/CG，或点击「剧情素材 / 全部资源」下载完整故事资源。',
  rarities: [],
  scopes: {
    all: { label: '全部资源', savedFrom: ['portraits', 'cg', 'stories'] },
    portraits: { label: '立绘', savedFrom: ['portraits'] },
    cg: { label: 'CG / 背景', savedFrom: ['cg'] },
    stories: { label: '剧情素材', savedFrom: ['stories'] },
    voices: { label: '语音', savedFrom: ['voices'] }
  },
  discoverySession: {
    buttonLabel: '复制控制台提取代码',
    siteUrl: 'https://play.games.dmm.co.jp/game/kamipror',
    siteLabel: '打开游戏页 ↗',
    code: CONSOLE_SNIPPET,
    help: [
      '【在哪个页面执行代码】https://play.games.dmm.co.jp/game/kamipror —— 一定要在这个游戏页面上执行（不要在本 CLH 页面执行）。',
      '1. 点击「复制控制台提取代码」，再点「打开游戏页 ↗」并在新页面登录 DMM、进入神姫PROJECT R 游戏画面。',
      '2. 在游戏页面按 F12 打开开发者工具，切到 Console（控制台）标签。',
      '3. 关键一步：点 Console 左上角的上下文下拉框（默认显示 top），选择下面嵌套的 game_frame（osapi.games.dmm.com）或 app.html（r.kamihimeproject.net）——这两项任选其一都可以，只有默认的 top（play.games.dmm.co.jp）不行。',
      '4. 在切换后的上下文里粘贴代码并回车：画面顶部会立即弹出悬浮框；读到会话时显示绿色 Token 框并自动复制到剪贴板（不会弹 alert/prompt，也不往控制台打印日志）。',
      '5. 若悬浮框提示「当前 Console 在顶层网页」，按框内说明把上下文切到 game_frame 或 app.html 后，重新粘贴代码执行一次即可（脚本也会在后台监听 X-KH-Session 请求头 90 秒）。',
      '6. 拿到绿色框后点「点此复制 Token」（或框内已自动复制），回到本对话框 Ctrl+V 粘贴到会话框并点「开始拉取」。'
    ].join('\n')
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const parts = [`立绘 ${character.portraits?.length || 0} 张`, `CG/背景 ${character.cg?.length || 0} 张`, `语音 ${character.voices?.length || 0} 条`];
    return parts.join(' · ');
  }
};
