import { CONSOLE_SNIPPET } from '../src/session.ts';

function canonical(id: unknown): string | null {
  const t = String(id || '').trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(t) ? t : null;
}

export function catalogCharacters(
  library: any,
  { tab = 'characters', favorites = new Set<string>(), query = '', availability = 'all', rarity = 'all' }: any = {}
) {
  const search = String(query || '').trim().toLowerCase();
  const out: any[] = [];
  for (const c of library.characters || []) {
    if (tab === 'favorites' && !favorites.has(c.id)) continue;
    if (availability === 'saved' && !c.collected) continue;
    if (availability === 'missing' && c.collected) continue;
    if (rarity && rarity !== 'all' && String(c.rarityId == null || c.rarityId === '' ? 'unknown' : c.rarityId) !== String(rarity)) continue;
    if (search) {
      const hay = [c.id, c.name, c.modulstr, c.rarityLabel].join(' ').toLowerCase();
      if (!hay.includes(search)) continue;
    }
    out.push(c);
  }
  return out;
}

export function readFavorites(value: unknown, library?: any): Set<string> {
  try {
    const ids = JSON.parse(String(value || '[]'));
    const list: string[] = Array.isArray(ids) ? ids.map(canonical).filter(Boolean) as string[] : [];
    const known = library?.characters ? new Set<string>(library.characters.map((c: any) => String(c.id))) : null;
    return new Set(known ? list.filter(id => known.has(id)) : list);
  } catch {
    return new Set<string>();
  }
}

export function readRoute(hash: unknown) {
  const [page, rawId, rawSection] = String(hash || '').replace(/^#/, '').split('/');
  const allowed = ['characters', 'favorites'];
  const id = allowed.includes(page) ? canonical(rawId) : null;
  const section = rawSection === 'stories' ? 'stories' : 'presentation';
  return { tab: allowed.includes(page) ? page : 'characters', id, section };
}

export const routeHash = (tab: string, id?: string | null, section = 'presentation') =>
  `#${tab}${id ? `/${id}/${section}` : ''}`;

export const roleContent = (library: any, character: any) => ({
  portraits: character.portraits || [],
  cg: character.cg || [],
  stories: (library.stories || []).filter(
    (story: any) => story.character === character.id
      || (story.characters || []).includes(character.id)
      || (character.storyIds || []).includes(story.id)
  ),
  voices: character.voices || [],
  motions: []
});

export default {
  label: '神妖伝 XH2',
  title: '神妖伝 XH2（khe）',
  favoriteKey: 'khe-favorites-v1',
  glyph: '⛩',
  description: '浏览 884 个式神与守护灵，查看动态骨骼立绘、拉取未解锁 H 场景完整时间轴（CG/动态片段/语音/BGM/台词），以及 206 篇聊天剧情。',
  roleDescription: '动态骨骼立绘、已缓存 CG 与语音、H 场景时间轴演出与聊天剧情',
  note: '内置种子含全部 884 个角色、86 个 H 场景剧本（含未解锁，isUnlock 不影响拉取）与 206 篇聊天剧情。立绘骨骼与头像在公开匿名 CDN；H 场景的加密图片/语音/HLS 视频需配置一次小游戏会话 Token（在「拉取新角色 / 更新会话」粘贴控制台提取代码结果即可，会话自动缓存，后续观看与下载免重复粘贴）。加密资源服务器绑定美区出口，请保持本地 socks5 代理（默认 socks5://127.0.0.1:1080）可用。',
  voiceDescription: '已下载到本地的 H 场景角色语音、喘息音效与 BGM（点击角色下载按钮或在本页会话中播放过 H 场景后自动落盘）。',
  requiresCompleteStories: false,
  features: {
    presentation: true,
    sections: true,
    stories: true,
    staticCg: true,
    dynamicCg: false,
    motions: false,
    voices: true,
    rarity: true,
    artists: false,
    discovery: true
  },
  discoveryIds: false,
  discoveryLabel: '拉取新角色 / 更新会话',
  discoveryHint: '粘贴控制台提取代码输出的会话参数，可同步最新的未解锁 H 场景目录与剧本，并将会话缓存到本地供观看与下载加密素材使用。会话有效期约 2~3 小时，过期后观看时页面会提示更新。请在本 CLH 服务所在机器保持美区 socks5 代理可用。',
  missingStoryMessage: '该角色暂无 H 场景剧本，可在「H シーン合集」查看全部内置剧情。',
  missingCgMessage: '尚未下载该角色的静态 CG。可在上方点击「CG」或「全部资源」下载，或直接在剧情页播放自动加载并缓存。',
  rarities: [
    { id: '5', label: '品質 5' },
    { id: '6', label: '品質 6' },
    { id: '7', label: '品質 7' },
    { id: '8', label: '品質 8' },
    { id: '9', label: '品質 9' },
    { id: '10', label: '品質 10' },
    { id: '11', label: '品質 11' }
  ],
  scopes: {
    all: { label: '立绘/CG/语音/剧本', savedFrom: ['portraits', 'cg', 'stories', 'voices'] },
    portraits: { label: '动态骨骼立绘', savedFrom: ['portraits'] },
    cg: { label: '静态 CG 与图', savedFrom: ['cg'] },
    voices: { label: '语音与 BGM', savedFrom: ['voices'] },
    stories: { label: '剧情脚本缓存', savedFrom: ['stories'] },
    videos: { label: 'H 动态视频(MP4)', savedFrom: ['videos'] }
  },
  discoverySession: {
    buttonLabel: '复制控制台提取代码',
    siteUrl: 'https://play.games.dmm.co.jp/game/kke_832756',
    siteLabel: '打开游戏页 ↗',
    code: CONSOLE_SNIPPET,
    help: [
      '【在哪个页面执行代码】打开 https://play.games.dmm.co.jp/game/kke_832756 并登录进入游戏。',
      '1. 点击上方「复制控制台提取代码」。',
      '2. 在游戏页按 F12 → Console（控制台）。注意 Chrome 限制：在非 top 的 iframe 上下文中 console.log / alert 会被拦截，因此提取代码使用页面内悬浮提示框 + 文本框展示结果，不依赖弹窗或控制台日志。',
      '3. 关于 Console 执行上下文：本游戏的平台 token（plat_jwt）位于顶层 DMM 页面或 game_frame iframe 的内存/请求中，提取代码会自动尝试两者；若默认 top 上下文未捕获到结果，请把上下文切到 game_frame（标有 osapi.games.dmm.com 的 iframe）再执行一次，或在游戏画面点一下菜单触发请求后观察悬浮框。',
      '4. 执行后游戏画面上方会出现绿色边框悬浮框，点击框内「点此复制参数」按钮复制完整 JSON，回到本对话框 Ctrl+V 粘贴并点「开始拉取」。',
      '5. 完成后会话会缓存在服务器本地，直接打开任意 H 场景即可在线解密观看图片、语音、BGM 与动态视频，也可以点角色的「下载」按钮批量落盘。'
    ].join('\n')
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  portraitStatus: (character: any) => {
    if (character.kind === 'group') {
      return `收录剧情 ${character.storyIds?.length || 0} 篇 · 立绘/CG 按需在线拉取`;
    }
    return `动态骨骼立绘 · CG ${character.cg?.length || 0} · 语音 ${character.voices?.length || 0} · H 剧情 ${character.storyIds?.length || 0} 篇`;
  }
};
