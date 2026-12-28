import { AUDIO_TRACKS, GAME_ID, GAME_NAME, type AudioTrack } from './constants.ts';
import type { TableKey } from './source.ts';

export type Row = Record<string, unknown>;

export interface StoryMeta {
  id: string;
  slug: string;
  title: string;
  character: string;
  category: 'h' | 'main' | 'short';
  categoryLabel: string;
  adult: boolean;
  r18: boolean;
  showType: string;
  dialogue: number;
  voiceTotal: number;
  voiceSaved: number;
  complete: boolean;
  downloaded: boolean;
  tags: string[];
  file: string;
  images: string[];
  models: string[];
}

export interface StoryFigure {
  kind: 'skin' | 'cg';
  key: string;
  anim: string;
  loop: boolean;
}

export interface StoryLine {
  id: string;
  step: string;
  type: number;
  speaker: string;
  text: string;
  bg: string | null;
  figure: StoryFigure | null;
  next: number[];
}

export interface StoryDoc {
  id: string;
  title: string;
  character: string;
  category: 'h' | 'main' | 'short';
  adult: boolean;
  showType: string;
  bgm: string;
  complete: boolean;
  missingText: number;
  lines: StoryLine[];
}

export interface PortraitSlot {
  phase: string;
  label: string;
  file?: string;
  model?: string;
  downloaded?: boolean;
}

export interface VoiceItem {
  id: string;
  label: string;
  group: string;
  file: string;
  audioKey: string;
  downloaded: boolean;
}

export interface MotionItem {
  file: string;
  kind: 'spine';
  label: string;
  modelRef: string;
  u: string;
  animations: string[];
  defaultAnimation: string;
  downloaded: boolean;
}

export interface CharacterItem {
  id: string;
  name: string;
  description: string;
  icon: string;
  sort: number;
  collected: boolean;
  hasDynamicCg: boolean;
  storyAvailable: boolean;
  portraits: PortraitSlot[];
  voices: VoiceItem[];
  motions: MotionItem[];
  cg: unknown[];
  stories: StoryMeta[];
}

export interface SkeletonItem {
  id: string;
  kind: 'portrait';
  file: string;
  modelRef: string;
  label: string;
  animations: string[];
  defaultAnimation: string;
  downloaded: boolean;
}

export interface ImageAsset {
  file: string;
}

export interface ModelAsset {
  dir: string;
  kind: 'skin' | 'cg';
  animations: string[];
  defaultAnimation: string;
}

export interface AudioAsset {
  file: string;
  url: string;
  label: string;
}

export interface AssetMap {
  images: Record<string, ImageAsset>;
  models: Record<string, ModelAsset>;
  audios: Record<string, AudioAsset>;
}

export interface CatalogInput {
  tables: Record<TableKey, Row[]>;
  i18n: Record<string, string>;
  tableVersions?: Record<string, string>;
  tableBase?: string;
  fetchedAt?: string;
}

export interface LibraryIndex {
  version: number;
  game: string;
  name: string;
  generatedAt: string;
  characters: CharacterItem[];
  skeletons: SkeletonItem[];
  storyUi: { builtIn: boolean };
  stats: { characters: number; stories: number; lines: number; hStories: number; images: number; models: number; audios: number };
}

export interface CatalogSourceMeta {
  game: string;
  generatedAt: string;
  tableVersions: Record<string, string>;
  tableBase: string;
  fetchedAt: string;
  stats: LibraryIndex['stats'];
}

export interface CatalogResult {
  library: LibraryIndex;
  stories: Record<string, StoryDoc>;
  assetMap: AssetMap;
  source: CatalogSourceMeta;
}

const BG_RE = /^img_(?:story_bg\d+|H_\d+|black|white)\.jpg$/;
const CATEGORY_LABEL: Record<StoryMeta['category'], string> = {
  h: 'H 剧情（R18）',
  main: '主线剧情',
  short: '短篇对话',
};

function str(row: Row | undefined | null, key: string): string {
  if (!row) return '';
  const value = row[key];
  if (value == null) return '';
  return String(value).trim();
}

function num(row: Row | undefined | null, key: string, fallback = 0): number {
  const n = Number(str(row, key));
  return Number.isFinite(n) ? n : fallback;
}

export function parseEff(raw: string, skinRows: Map<string, Row>): { figure: StoryFigure | null; unchanged: boolean } {
  const text = String(raw || '').trim();
  if (!text || text === '0') return { figure: null, unchanged: true };
  const parts = text.split('|');
  if (parts.length >= 2 && parts[0] === '1') {
    const skinId = parts[1].trim();
    const skin = skinRows.get(skinId);
    if (!skin) return { figure: null, unchanged: true };
    const skinName = str(skin, 'skin') || `skin_${skinId}`;
    return {
      figure: { kind: 'skin', key: `role_spine/${skinName}`, anim: (parts[2] || str(skin, 'default_action') || 'idle').trim(), loop: parts[3] !== '2' },
      unchanged: false,
    };
  }
  if (parts.length >= 2 && parts[0] === '2') {
    const cg = parts[1].trim();
    if (!cg) return { figure: null, unchanged: true };
    return {
      figure: { kind: 'cg', key: `story_line/eff/${cg}`, anim: (parts[2] || 'idle01').trim(), loop: parts[3] !== '2' },
      unchanged: false,
    };
  }
  // Plain numeric effects and other event types do not change the visible figure.
  return { figure: null, unchanged: true };
}

function backgroundKey(raw: string): string | null {
  const name = String(raw || '').trim();
  if (!name || name === '0' || name === '1') return null;
  if (!BG_RE.test(name)) return null;
  return `story_line/bg/${name}`;
}

export function compileCatalog(input: CatalogInput): CatalogResult {
  const { tables, i18n } = input;
  const tr = (key: string, fallback = '') => {
    const value = i18n[key];
    return typeof value === 'string' && value.trim() ? value : fallback;
  };

  const skinRows = new Map<string, Row>();
  for (const row of tables.skin || []) {
    const id = str(row, 'id');
    if (id) skinRows.set(id, row);
  }
  const msgById = new Map<string, Row>();
  for (const row of tables.storyMsg || []) {
    const id = str(row, 'id');
    if (id) msgById.set(id, row);
  }
  const collectByStory = new Map<string, Row>();
  for (const row of tables.storyCollect || []) {
    const storyId = str(row, 'story');
    if (storyId) collectByStory.set(storyId, row);
  }

  // --- heroes & their skins ---
  const heroRows = [...(tables.hero || [])].filter(row => str(row, 'id')).sort((a, b) => num(a, 'sort') - num(b, 'sort') || str(a, 'id').localeCompare(str(b, 'id')));
  const heroSkinIds = new Map<string, string[]>();
  const heroById = new Map<string, Row>();
  for (const hero of heroRows) {
    const id = str(hero, 'id');
    heroById.set(id, hero);
    const ids = new Set(str(hero, 'skin_id').split(',').map(part => part.trim()).filter(idPart => skinRows.has(idPart)));
    const icons = new Set([...ids].map(skinId => str(skinRows.get(skinId), 'icon')).filter(Boolean));
    for (const [skinId, skin] of skinRows) {
      if (str(skin, 'type') === '2' && icons.has(str(skin, 'icon'))) ids.add(skinId);
    }
    heroSkinIds.set(id, [...ids]);
  }

  const storiesByCharacter = new Map<string, StoryMeta[]>();
  const stories: Record<string, StoryDoc> = {};
  const usedSkinAnims = new Map<string, Set<string>>();
  const usedCgAnims = new Map<string, Set<string>>();
  const images = new Map<string, ImageAsset>();
  const models = new Map<string, ModelAsset>();

  const addImage = (key: string) => {
    if (!images.has(key)) images.set(key, { file: `media/${key}` });
  };
  const addModel = (key: string, kind: 'skin' | 'cg', animations: string[], defaultAnimation: string) => {
    let model = models.get(key);
    if (!model) {
      model = { dir: `media/${key}`, kind, animations: [...animations], defaultAnimation };
      models.set(key, model);
    } else {
      for (const anim of animations) if (!model.animations.includes(anim)) model.animations.push(anim);
    }
    return model;
  };

  // register all hero skins / icons / half images upfront
  const skinOwner = new Map<string, string>();
  for (const hero of heroRows) {
    const heroId = str(hero, 'id');
    const skinIds = heroSkinIds.get(heroId) || [];
    const firstSkin = skinRows.get(skinIds[0] || str(hero, 'skin_id').split(',')[0] || '');
    const iconName = str(firstSkin, 'icon');
    if (iconName) addImage(`head/role/${iconName}.png`);
    for (const skinId of skinIds) {
      const skin = skinRows.get(skinId);
      if (!skin) continue;
      skinOwner.set(skinId, heroId);
      const imageName = str(skin, 'image');
      if (imageName) addImage(`role_half/${imageName}.png`);
      const skinName = str(skin, 'skin') || `skin_${skinId}`;
      const key = `role_spine/${skinName}`;
      const anim = str(skin, 'default_action') || 'idle';
      addModel(key, 'skin', [anim], anim);
      if (!usedSkinAnims.has(key)) usedSkinAnims.set(key, new Set([anim]));
      else usedSkinAnims.get(key)!.add(anim);
    }
  }

  // --- stories ---
  const storyRows = [...(tables.story || [])].filter(row => str(row, 'id')).sort((a, b) => num(a, 'id') - num(b, 'id'));
  for (const storyRow of storyRows) {
    const storyId = str(storyRow, 'id');
    const hid = str(storyRow, 'hid');
    if (!heroById.has(hid)) continue;
    const heroRow = heroById.get(hid)!;
    const heroName = tr(str(heroRow, 'name'), `角色 ${hid}`);
    const r18 = str(storyRow, 'r18') === '1';
    const showType = str(storyRow, 'show_type');
    const category: StoryMeta['category'] = r18 ? 'h' : showType === '2' ? 'short' : 'main';
    const collect = collectByStory.get(storyId);
    let title: string;
    if (category === 'short') title = tr(str(collect, 'story_name'), `短篇 ${storyId}`);
    else title = tr(str(storyRow, 'title'), `章节 ${storyId}`);

    // Traverse reachable nodes from star_id, propagating bg/figure state along the first path reaching each node.
    const startId = str(storyRow, 'star_id');
    interface NodeState { bg: string | null; figure: StoryFigure | null }
    const states = new Map<string, NodeState>();
    const order: string[] = [];
    const queue: Array<{ id: string; bg: string | null; figure: StoryFigure | null }> = [{ id: startId, bg: null, figure: null }];
    const nextIdsOf = (row: Row): string[] => str(row, 'next_step').split('_').map(x => x.trim()).filter(x => x && x !== '0');
    while (queue.length) {
      const item = queue.shift()!;
      if (!item.id || states.has(item.id)) continue;
      const row = msgById.get(item.id);
      if (!row) { states.set(item.id, { bg: item.bg, figure: item.figure }); order.push(item.id); continue; }
      const bgFromRow = backgroundKey(str(row, 'step_bg'));
      const eff = parseEff(str(row, 'play_eff'), skinRows);
      const state: NodeState = {
        bg: bgFromRow || item.bg,
        figure: eff.unchanged ? item.figure : eff.figure,
      };
      states.set(item.id, state);
      order.push(item.id);
      for (const nextId of nextIdsOf(row)) queue.push({ id: nextId, bg: state.bg, figure: state.figure });
    }

    let missingText = 0;
    const keptIndex = new Map<string, number>();
    const lines: StoryLine[] = [];
    const storyImages = new Set<string>();
    const storyModels = new Set<string>();
    for (const id of order) {
      const row = msgById.get(id);
      if (!row) continue;
      const text = tr(str(row, 'step'), '');
      if (!text) { missingText++; continue; }
      const state = states.get(id)!;
      const type = num(row, 'type');
      const say = str(row, 'say_name');
      let speaker = '';
      if (say === 'Story_Name_Player') speaker = tr(say, '主人公');
      else if (say && say !== '0') speaker = tr(say, type === 2 ? heroName : type === 1 ? '主人公' : '');
      else if (type === 1) speaker = '主人公';
      else if (type === 2) speaker = heroName;
      keptIndex.set(id, lines.length);
      lines.push({ id, step: str(row, 'step'), type, speaker, text, bg: state.bg, figure: state.figure, next: [] });
      if (state.bg) storyImages.add(state.bg);
      if (state.figure) {
        storyModels.add(state.figure.key);
        if (state.figure.kind === 'cg') {
          if (!usedCgAnims.has(state.figure.key)) usedCgAnims.set(state.figure.key, new Set());
          usedCgAnims.get(state.figure.key)!.add(state.figure.anim);
        } else {
          if (!usedSkinAnims.has(state.figure.key)) usedSkinAnims.set(state.figure.key, new Set());
          usedSkinAnims.get(state.figure.key)!.add(state.figure.anim);
        }
      }
    }

    // Remap next pointers, bridging through text-less nodes.
    const resolveNext = (fromId: string, guard: Set<string>): number[] => {
      if (keptIndex.has(fromId)) return [keptIndex.get(fromId)!];
      if (guard.has(fromId)) return [];
      guard.add(fromId);
      const row = msgById.get(fromId);
      if (!row) return [];
      const out: number[] = [];
      for (const nx of nextIdsOf(row)) out.push(...resolveNext(nx, guard));
      return out;
    };
    const keptIds = [...keptIndex.keys()];
    for (let i = 0; i < lines.length; i++) {
      const row = msgById.get(lines[i].id);
      if (!row) continue;
      const out: number[] = [];
      for (const nx of nextIdsOf(row)) {
        for (const idx of resolveNext(nx, new Set())) if (!out.includes(idx)) out.push(idx);
      }
      lines[i].next = out;
    }
    void keptIds;

    if (!lines.length) {
      lines.push({
        id: '', step: '', type: 0, speaker: '',
        text: `（i18n/ja.json 尚未收录本篇章的日文文本，共缺 ${missingText || order.length} 句台词；请稍后重新拉取角色列表更新文案）`,
        bg: null, figure: null, next: [],
      });
    }

    const complete = missingText === 0;
    const tags: string[] = [];
    if (category === 'h') tags.push('成人');
    tags.push(complete ? '完整' : `缺 ${missingText} 句`);
    if (category === 'h') tags.push(`共 ${lines.length} 句`);

    const meta: StoryMeta = {
      id: storyId,
      slug: `story-${storyId}`,
      title,
      character: hid,
      category,
      categoryLabel: CATEGORY_LABEL[category],
      adult: category === 'h',
      r18,
      showType,
      dialogue: lines.length,
      voiceTotal: 0,
      voiceSaved: 0,
      complete,
      downloaded: true,
      tags,
      file: `stories/story-${storyId}.json`,
      images: [...storyImages],
      models: [...storyModels],
    };
    stories[storyId] = {
      id: storyId,
      title,
      character: hid,
      category,
      adult: meta.adult,
      showType,
      bgm: 'bgm_story',
      complete,
      missingText,
      lines,
    };
    if (!storiesByCharacter.has(hid)) storiesByCharacter.set(hid, []);
    storiesByCharacter.get(hid)!.push(meta);
    for (const key of storyImages) addImage(key);
  }

  // finalize models from used animations (eg. cg idle04)
  for (const [key, animSet] of usedCgAnims) {
    const animations = ['idle01', ...[...animSet].filter(a => a !== 'idle01').sort()];
    addModel(key, 'cg', animations, 'idle01');
  }
  for (const [key, animSet] of usedSkinAnims) {
    const existing = models.get(key);
    const animations = [existing?.defaultAnimation || 'idle', ...[...animSet].filter(a => a !== (existing?.defaultAnimation || 'idle'))];
    addModel(key, 'skin', animations, existing?.defaultAnimation || 'idle');
  }

  const audios: Record<string, AudioAsset> = {};
  for (const [key, track] of Object.entries(AUDIO_TRACKS as Record<string, AudioTrack>)) {
    audios[key] = { file: `media/audio/${track.file}`, url: track.url, label: track.label };
  }

  // --- characters ---
  const characters: CharacterItem[] = [];
  const skeletons: SkeletonItem[] = [];
  const seenSkeleton = new Set<string>();
  const voiceItems = (): VoiceItem[] => Object.entries(AUDIO_TRACKS as Record<string, AudioTrack>).map(([key, track]) => ({
    id: key,
    label: track.label,
    group: '剧情 BGM',
    file: `media/audio/${track.file}`,
    audioKey: key,
    downloaded: false,
  }));

  for (const hero of heroRows) {
    const id = str(hero, 'id');
    const name = tr(str(hero, 'name'), `角色 ${id}`);
    const description = tr(str(hero, 'description'), '');
    const skinIds = heroSkinIds.get(id) || [];
    const firstSkin = skinRows.get(skinIds[0] || str(hero, 'skin_id').split(',')[0] || '');
    const iconName = str(firstSkin, 'icon');
    const icon = iconName ? `media/head/role/${iconName}.png` : '';
    const portraits: PortraitSlot[] = [];
    for (const skinId of skinIds) {
      const skin = skinRows.get(skinId);
      if (!skin) continue;
      const skinName = str(skin, 'skin') || `skin_${skinId}`;
      const modelRef = `role_spine/${skinName}`;
      const defaultAnim = str(skin, 'default_action') || 'idle';
      const label = tr(str(skin, 'name'), name);
      const modelId = `spine-role-${skinId}`;
      // skip duplicate model ids in case of odd data
      if (seenSkeleton.has(modelId)) continue;
      seenSkeleton.add(modelId);
      skeletons.push({
        id: modelId,
        kind: 'portrait',
        file: `media/${modelRef}/skeleton.json`,
        modelRef,
        label,
        animations: [defaultAnim],
        defaultAnimation: defaultAnim,
        downloaded: false,
      });
      portraits.push({ phase: `spine-${skinId}`, label: label === name ? `Spine 立绘（${skinId}）` : label, model: modelId, downloaded: false });
    }
    const halfImage = str(firstSkin, 'image');
    if (halfImage) portraits.push({ phase: 'half', label: '全身立绘（图片）', file: `media/role_half/${halfImage}.png`, downloaded: false });

    const motions: MotionItem[] = [];
    // H CG models are keyed by hero's R18 story; add a motion entry for each cg model attached to this hero's stories.
    const heroStories = (storiesByCharacter.get(id) || []).sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
    const heroCg = new Set<string>();
    for (const meta of heroStories) {
      const doc = stories[meta.id];
      for (const line of doc?.lines || []) if (line.figure?.kind === 'cg') heroCg.add(line.figure.key);
    }
    let motionIndex = 0;
    for (const key of heroCg) {
      const model = models.get(key);
      const cgName = key.split('/').pop() || key;
      const entry = motionIndex++;
      motions.push({
        file: `motion-${cgName}`,
        kind: 'spine',
        label: `动态 CG（Spine） ${entry + 1}：${cgName}`,
        modelRef: key,
        u: cgName,
        animations: model?.animations || ['idle01'],
        defaultAnimation: model?.defaultAnimation || 'idle01',
        downloaded: false,
      });
    }

    const voices = voiceItems();

    characters.push({
      id,
      name,
      description,
      icon,
      sort: num(hero, 'sort') || num(hero, 'id'),
      collected: false,
      hasDynamicCg: motions.length > 0,
      storyAvailable: heroStories.length > 0,
      portraits,
      voices,
      motions,
      cg: [],
      stories: heroStories,
    });
  }

  let totalLines = 0;
  let hStories = 0;
  for (const doc of Object.values(stories)) {
    totalLines += doc.lines.length;
    if (doc.adult) hStories++;
  }
  const stats = {
    characters: characters.length,
    stories: Object.keys(stories).length,
    lines: totalLines,
    hStories,
    images: images.size,
    models: models.size,
    audios: Object.keys(audios).length,
  };
  const generatedAt = new Date().toISOString();
  const library: LibraryIndex = {
    version: 1,
    game: GAME_ID,
    name: GAME_NAME,
    generatedAt,
    characters,
    skeletons,
    storyUi: { builtIn: true },
    stats,
  };
  const assetMap: AssetMap = {
    images: Object.fromEntries(images),
    models: Object.fromEntries(models),
    audios,
  };
  const source: CatalogSourceMeta = {
    game: GAME_ID,
    generatedAt,
    tableVersions: input.tableVersions || {},
    tableBase: input.tableBase || '',
    fetchedAt: input.fetchedAt || generatedAt,
    stats,
  };
  return { library, stories, assetMap, source };
}
