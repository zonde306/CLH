import { Player } from './dragonbones.ts';
import { StoryPlayer } from './story-player.ts';
import type { AnyMap } from '../src/source.ts';

const RARITIES = [
  { id: 'cai', label: '彩' },
  { id: 'hong', label: '红' },
  { id: 'jin', label: '金' },
  { id: 'cheng', label: '橙' },
  { id: 'zi', label: '紫' },
];
const RARITY_ORDER = new Map(RARITIES.map((r, i) => [r.id, i]));

function readFavorites(value: unknown): Set<string> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (Array.isArray(parsed)) return new Set(parsed.map(String));
  } catch { /* ignore */ }
  return new Set();
}

function readRoute(hash: unknown) {
  const [page, rawId, rawSection] = String(hash || '').replace(/^#/, '').split('/');
  const allowedTabs = ['characters', 'favorites'];
  const tab = allowedTabs.includes(page) ? page : 'characters';
  const id = allowedTabs.includes(page) && rawId ? decodeURIComponent(rawId) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let section = id && allowedSections.includes(rawSection) ? rawSection : 'presentation';
  if (id === 'main' && section === 'presentation') section = 'stories';
  return { tab, id, section };
}

const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const sec = id === 'main' && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${encodeURIComponent(id)}/${sec}` : ''}`;
};

function catalogCharacters(library: AnyMap, filter: AnyMap = {}) {
  let list: AnyMap[] = Array.isArray(library?.characters) ? library.characters.slice() : [];
  if (filter.tab === 'favorites') {
    const favs: Set<string> = filter.favorites instanceof Set ? filter.favorites : new Set();
    list = list.filter(c => favs.has(String(c.id)));
  }
  if (filter.query) {
    const q = String(filter.query).toLowerCase().trim();
    if (q) {
      list = list.filter(c => [c.name, c.id, c.label, c.description, ...(c.aliases || [])]
        .some(v => v && String(v).toLowerCase().includes(q)));
    }
  }
  if (filter.rarity && filter.rarity !== 'all') {
    if (filter.rarity === 'unknown') list = list.filter(c => !c.rarityId);
    else list = list.filter(c => c.rarityId === filter.rarity);
  }
  if (filter.availability && filter.availability !== 'all') {
    const want = filter.availability === 'saved' || filter.availability === 'collected';
    list = list.filter(c => Boolean(c.collected) === want);
  }
  if (filter.dynamicOnly) {
    list = list.filter(c => Boolean(c.hasDynamicCg));
  }
  return list;
}

function roleContent(library: AnyMap, character: AnyMap) {
  const allStories: AnyMap[] = library?.stories || [];
  const storyIds = new Set<string>(character.storyIds || []);
  let stories = allStories.filter(s => storyIds.has(s.id));
  // Overviews without explicit storyIds (e.g. university/dating) surface matching categories.
  if (!stories.length && (character.id === 'university' || character.id === 'dating')) {
    stories = allStories.filter(s => s.category === 'voice-story');
  }
  stories = stories.map(s => ({
    ...s,
    downloaded: undefined, // never mark built-in scripts unavailable (bundled in seed)
    tags: s.tags || ['内置', '完整'],
  }));

  const portraits = (character.portraits || []).map((p: AnyMap, i: number) => ({
    ...p,
    phase: p.phase || `p-${i}`,
    label: p.label || `立绘 ${i + 1}`,
  }));

  const cg = (character.cg || []).map((c: AnyMap, i: number) => ({
    file: c.file,
    label: c.label || `CG ${i + 1}`,
    downloaded: c.downloaded,
  }));

  const voices = (character.voices || []).map((v: AnyMap, i: number) => ({
    file: v.file || `audio/${i}`,
    audioKey: v.audioKey,
    label: v.label || `语音 ${i + 1}`,
    group: v.group || '角色语音',
    downloaded: v.downloaded,
  }));

  const motions = (character.motions || []).map((m: AnyMap, i: number) => ({
    ...m,
    file: m.file || `motion-${character.id}-${i}`,
    label: m.label || `动态 ${i + 1}`,
  }));

  return { portraits, cg, stories, voices, motions };
}

function prepareLibrary(library: AnyMap) {
  if (!library) return library;
  library.characters = (library.characters || []).map((c: AnyMap) => ({
    ...c,
    cgAvailable: true,
    voiceAvailable: true,
    storyAvailable: true,
  }));
  return library;
}

export const profile: AnyMap = {
  id: 'yuushax',
  label: '勇者なんてお断り！',
  title: '勇者なんてお断り！',
  favoriteKey: 'yuushax-favorites',
  glyph: '勇',
  storyHostId: 'yuushax-story-host',
  storyPositionPrefix: 'yuushax-position-',
  storyEngine: () => 'dragonbones',
  Player,
  createStoryPlayer: (host: HTMLElement, options: AnyMap, storyMeta?: AnyMap) => new StoryPlayer(host, options, storyMeta),
  description: '内置 85 个条目、209 篇完整剧本与文本。立绘、动态 CG、R18 场景、相册背景与语音按需自动拉取（无需登录，无鉴权加密）。点击立绘/舞台可切换动作与触摸互动。',
  roleDescription: '动态立绘与高清立绘可切换鉴赏；下方「动态 CG」包含学园/约会/R18 场景模型（内置原台词字幕、语音与触摸/动作切换）；静态 CG 与头像点击或切换页签时自动按需下载。',
  note: '',
  voiceDescription: '点击分组语音即可在线播放（首次播放自动从 CDN 拉取并缓存到本地库）。',
  requiresCompleteStories: false,
  groupedCharacters: false,
  hideRoleRarity: false,
  discoveryIds: false,
  discovery: true,
  requireCgAvailability: false,
  features: {
    presentation: true,
    portraits: true,
    cg: true,
    staticCg: true,
    voices: true,
    stories: true,
    motions: true,
    dynamicCg: true,
    rarity: true,
    discovery: true,
  },
  rarities: RARITIES,
  rarityValues: (c: AnyMap) => (c.rarityId ? [c.rarityId] : []),
  scopes: {
    all: { label: '全部资源', savedFrom: ['portraits', 'motions', 'cg', 'stories', 'voices'] },
    portraits: { label: '立绘与图片', savedFrom: ['portraits'] },
    motions: { label: '动态 CG 与模型', savedFrom: ['motions'] },
    cg: { label: 'CG 图片', savedFrom: ['cg'] },
    stories: { label: '剧情与文本', savedFrom: ['stories'] },
    voices: { label: '语音与音频', savedFrom: ['voices'] },
  },
  catalogCharacters,
  readFavorites,
  readRoute,
  routeHash,
  roleContent,
  prepareLibrary,
  portraitStatus: (character: AnyMap) => {
    const n = (character.portraits || []).length;
    const m = (character.motions || []).length;
    return `共 ${n} 个立绘页签 · ${m} 个动态场景/模型 · 静态图首次查看自动下载`;
  },
};

export function sortCharactersFallback(characters: AnyMap[]): AnyMap[] {
  return characters.slice().sort((a, b) => (RARITY_ORDER.get(a.rarityId) ?? 9) - (RARITY_ORDER.get(b.rarityId) ?? 9));
}

export { catalogCharacters, readFavorites, readRoute, routeHash, roleContent, prepareLibrary };
export default profile;
