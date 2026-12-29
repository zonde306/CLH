import { CONSOLE_SNIPPET } from '../src/session.ts';

const canonical = (id: unknown): string | null => {
  const text = String(id || '');
  return /^[A-Za-z0-9_-]{1,48}$/.test(text) ? text : null;
};

export function catalogCharacters(library: any, { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all' }: any = {}) {
  const search = String(query || '').trim().toLowerCase();
  return (library.characters || []).filter((character: any) =>
    (tab !== 'favorites' || favorites.has(character.id))
    && (availability !== 'saved' || character.collected)
    && (availability !== 'missing' || !character.collected)
    && (!search || [character.id, character.name, character.nameJp || '', character.unitId || ''].join(' ').toLowerCase().includes(search))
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
  const allowedSections = ['presentation', 'stories', 'voices'];
  const section = allowedSections.includes(rawSection) ? rawSection : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => {
  const seen = new Set<string>();
  const stories = (library.stories || []).filter((story: any) => {
    const match = story.character === character.id || (story.characters || []).includes(character.id);
    if (!match || seen.has(story.id)) return false;
    seen.add(story.id);
    return true;
  });
  return {
    portraits: character.portraits || [],
    cg: character.cg || [],
    stories,
    voices: character.voices || [],
    motions: []
  };
};

export default {
  label: '戦国恋姫オンライン 奥宴新史',
  title: '戦恋・奥宴新史',
  favoriteKey: 'oenshinshix-favorites-v1',
  glyph: '⚔️',
  description: '鉴赏武将立绘、主线与活动剧情、未解锁 H 场景（立绘、背景、CG、H 动画、语音、BGM 全套演出）。',
  roleDescription: '武将立绘、CG 背景、剧情（ADV 立绘演出 + H 动态帧演出 + 语音与 BGM）与语音试听',
  note: '剧本与资源 CDN 均公开匿名访问。剧本 JSON 会在「更新目录」时全量缓存（含未解锁剧情）；角色立绘、CG、语音等媒体按需下载后即可完整离线播放。',
  voiceDescription: '剧情配音（来自已拉取剧情素材的语音文件），点击即可试听。',
  requiresCompleteStories: true,
  hideRoleRarity: true,
  storyPositionPrefix: 'oenshinshix-position-v1-',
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
  scopes: {
    all: { label: '全部资源', savedFrom: ['portraits', 'cg'] },
    portraits: { label: '立绘与头像', savedFrom: ['portraits'] },
    cg: { label: 'CG 与背景', savedFrom: ['cg'] },
    stories: { label: '剧情素材与语音', savedFrom: ['stories'] }
  },
  discoveryIds: false,
  discoveryLabel: '拉取新角色 / 更新目录',
  discoveryHint: '粘贴游戏会话参数（accessToken 与 gameToken 的 JSON）即可同步角色卡目录与全部未解锁剧本索引（含主线、活动与 H 剧情）并缓存剧本。剧本与媒体 CDN 无需鉴权，token 仅用于同步角色/章节清单。点击「复制提取代码」到游戏页 Console 执行后，脚本会自动主动提取并向官方接口实测验证（HTTP 200 / code 1000），通过页面内悬浮弹窗提供一键复制。',
  missingStoryMessage: '该角色暂无已缓存剧本，点击上方「拉取新角色 / 更新目录」同步目录并缓存剧本（含未解锁）。',
  discoverySession: {
    buttonLabel: '复制提取代码',
    siteUrl: 'https://play.games.dmm.co.jp/game/oenshinshix',
    siteLabel: '打开游戏页 ↗',
    code: CONSOLE_SNIPPET,
    help: [
      '1. 点击「复制提取代码」并「打开游戏页」，登录后点「ゲームを始める」进入游戏主界面。',
      '2. 按 F12 打开 Console（控制台）。直接执行（若 Console 拦截粘贴提示 allow pasting，先手动输入一次）。脚本无需精确切换 iframe：在 game_frame (ifr) 或内层 index.html 上下文均可。',
      '3. 执行后游戏画面上会立即弹出悬浮窗，脚本主动读取 ApiClient / iframe 地址中的参数并向官方接口发请求实测验证（不会再把无关 token 拼错）。',
      '4. 弹窗变绿显示「✓ 已验证 Token / code 1000」后，点「点此复制参数」按钮复制（若未变绿但有警告色参数，也可复制回 CLH 让服务端再校验）。',
      '5. 回到本对话框把 JSON 粘贴到下方输入框，点「开始拉取」。全程结果都在弹窗里看，不需要看 Console 输出。'
    ].join('\n')
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    const parts = [`剧情 ${character.storyCount || character.stories?.length || 0} 篇`];
    if (character.kind === 'unit') parts.push(`立绘 ${character.portraits?.length || 0} 张`);
    parts.push(`背景/CG ${character.cg?.length || 0} 张`, `语音 ${character.voices?.length || 0} 条`);
    return parts.join(' · ');
  }
};
