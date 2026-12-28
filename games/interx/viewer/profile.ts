import { Player } from './dragonbones.ts';
import { StoryPlayer } from './story-player.ts';
import { motionMetaByFile } from './motion-labels.ts';
import type { AnyMap } from '../src/source.ts';

const RARITIES = [
  { id: 'cai', label: '彩' },
  { id: 'hong', label: '红' },
  { id: 'cheng', label: '橙' },
  { id: 'zi', label: '紫' },
  { id: 'lan', label: '蓝' },
];
const RARITY_ORDER = new Map(RARITIES.map((r, i) => [r.id, i]));

function readFavorites(value: unknown): Set<string> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (Array.isArray(parsed)) return new Set(parsed.map(String));
  } catch { /* ignore */ }
  return new Set();
}

const isStoryFirstOverview = (id: unknown) => id === 'main';

function readRoute(hash: unknown) {
  const [page, rawId, rawSection] = String(hash || '').replace(/^#/, '').split('/');
  const allowedTabs = ['characters', 'favorites'];
  const tab = allowedTabs.includes(page) ? page : 'characters';
  const id = allowedTabs.includes(page) && rawId ? decodeURIComponent(rawId) : null;
  const allowedSections = ['presentation', 'stories', 'voices'];
  let section = id && allowedSections.includes(rawSection) ? rawSection : 'presentation';
  if (id && isStoryFirstOverview(id) && section === 'presentation') section = 'stories';
  return { tab, id, section };
}

const routeHash = (tab: string, id?: string | null, section = 'presentation') => {
  const sec = id && isStoryFirstOverview(id) && section === 'presentation' ? 'stories' : section;
  return `#${tab}${id ? `/${encodeURIComponent(id)}/${sec}` : ''}`;
};

function catalogCharacters(library: AnyMap, filter: AnyMap = {}) {
  let list: AnyMap[] = Array.isArray(library?.characters) ? library.characters.slice() : [];
  const origIdx = new Map(list.map((c, i) => [c, i]));
  list.sort((a, b) => {
    const aOver = a.rarityId ? 1 : 0;
    const bOver = b.rarityId ? 1 : 0;
    if (aOver !== bOver) return aOver - bOver;
    const ra = RARITY_ORDER.get(a.rarityId) ?? 9;
    const rb = RARITY_ORDER.get(b.rarityId) ?? 9;
    if (ra !== rb) return ra - rb;
    return (origIdx.get(a) ?? 0) - (origIdx.get(b) ?? 0);
  });
  if (filter.tab === 'favorites') {
    const favs: Set<string> = filter.favorites instanceof Set ? filter.favorites : new Set();
    list = list.filter(c => favs.has(String(c.id)));
  }
  if (filter.query) {
    const q = String(filter.query).toLowerCase().trim();
    if (q) {
      list = list.filter(c => [c.name, c.id, c.label, c.description, c.heroId, ...(c.aliases || [])]
        .some(v => v !== undefined && v !== null && String(v).toLowerCase().includes(q)));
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
  if (filter.dynamicOnly) list = list.filter(c => Boolean(c.hasDynamicCg));
  return list;
}

function roleContent(library: AnyMap, character: AnyMap) {
  const storyIds = new Set<string>(character.storyIds || []);
  const stories = (library?.stories || [])
    .filter((s: AnyMap) => storyIds.has(s.id))
    .map((s: AnyMap) => ({ ...s, downloaded: undefined, tags: s.tags || ['内置', '完整'] }));

  const portraits = (character.portraits || []).map((p: AnyMap, i: number) => ({
    ...p, phase: p.phase || `p-${i}`, label: p.label || `立绘 ${i + 1}`,
  }));
  const cg = (character.cg || []).map((c: AnyMap, i: number) => ({
    file: c.file, label: c.label || `CG ${i + 1}`, downloaded: c.downloaded,
  }));
  const voices = (character.voices || []).map((v: AnyMap, i: number) => ({
    file: v.file || `audio/${i}`, audioKey: v.audioKey,
    label: v.label || `语音 ${i + 1}`, group: v.group || '角色语音', downloaded: v.downloaded,
  }));
  const usedMotionFiles = new Set<string>();
  const motions = (character.motions || []).map((m: AnyMap, i: number) => {
    let file = String(m.file || `motion-${character.id}-${i}`);
    while (usedMotionFiles.has(file)) file = `${file}-${i}`;
    usedMotionFiles.add(file);
    const model = { ...m, file, label: m.label || `动态 ${i + 1}` };
    motionMetaByFile.set(file, model);
    return model;
  });
  return { portraits, cg, stories, voices, motions };
}

function prepareLibrary(library: AnyMap) {
  if (!library) return library;
  library.characters = (library.characters || []).map((c: AnyMap) => ({
    ...c, cgAvailable: true, voiceAvailable: true, storyAvailable: true,
  }));
  for (const c of library.characters) {
    for (const m of (c.motions || [])) if (m.file) motionMetaByFile.set(String(m.file), m);
  }
  return library;
}

export const profile: AnyMap = {
  id: 'interx',
  label: '丞相开战了',
  title: '丞相开战了（DMM / インターフェレクタ）',
  favoriteKey: 'interx-favorites',
  glyph: '丞',
  storyHostId: 'interx-story-host',
  storyPositionPrefix: 'interx-position-',
  storyEngine: () => 'dragonbones',
  Player,
  createStoryPlayer: (host: HTMLElement, options: AnyMap, storyMeta?: AnyMap) => new StoryPlayer(host, options, storyMeta),
  description: '内置 64 位英雄 + 3 位领主 + 主剧情总览（共 68 项）、118 篇日文完整剧本与 291 行台词。数据表、立绘模型、CG、语音与夜伽 MP4 视频均无需登录、无加密，按需自动拉取。',
  roleDescription: '立绘页签切换 DragonBones 动态立绘（daiji 待机）与静态立绘；「动态 CG」包含夜伽回想 MP4 视频与夜伽互动（赠礼/触摸台词）；英雄 CG 为视频封面，领主 CG 为章节封面。',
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
    dynamicFilter: true,
    rarity: true,
    discovery: true,
  },
  rarities: RARITIES,
  rarityValues: (c: AnyMap) => (c.rarityId ? [c.rarityId] : []),
  scopes: {
    all: { label: '全部资源', savedFrom: ['portraits', 'motions', 'cg', 'stories', 'voices'] },
    portraits: { label: '立绘与图片', savedFrom: ['portraits'] },
    motions: { label: '动态场景与视频', savedFrom: ['motions'] },
    cg: { label: 'CG 图片', savedFrom: ['cg'] },
    stories: { label: '剧情与音频', savedFrom: ['stories'] },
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
    return `共 ${n} 个立绘页签 · ${m} 个动态场景/视频 · 首次查看自动从 CDN 拉取`;
  },
};

export { catalogCharacters, readFavorites, readRoute, routeHash, roleContent, prepareLibrary };
export default profile;
