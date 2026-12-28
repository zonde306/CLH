import fs from 'node:fs';
import path from 'node:path';
import { AVGC_BUNDLE, BIG_CG_ASSET, FIGURE_BUNDLE, ICON_ASSET } from './config.ts';
import { compileStories, type StoryDoc, type StoryMeta } from './stories.ts';
import { CodenexiaSource, readJsonFile, writeJsonAtomic } from './source.ts';
import type { TableRow } from './tables.ts';

export interface PortraitSlot {
  phase: string;
  label: string;
  model: string;
  file: string;
}

export interface SkeletonEntry {
  id: string;
  kind: 'portrait';
  u: string;
  file: string;
  label: string;
  animations: string[];
  defaultAnimation: string;
}

export interface MotionEntry {
  u: string;
  label: string;
  file: string;
  animations: string[];
  defaultAnimation: string;
}

export interface CharacterEntry {
  id: string;
  name: string;
  rarityId: number | null;
  rarityLabel: string;
  icon: string;
  desc: string;
  collected: boolean;
  portraits: PortraitSlot[];
  cg: Array<{ u: string; label: string; file: string }>;
  motions: MotionEntry[];
  voices: Array<{ u: string; label: string; group: string; file: string }>;
  stories: string[];
}

export interface LibraryIndex {
  version: number;
  game: string;
  characters: CharacterEntry[];
  stories: StoryMeta[];
  skeletons: SkeletonEntry[];
  stats: Record<string, number>;
}

const VOICE_EVENT_LABELS: Record<string, string> = {
  GET_CHARACTER: '获得角色', TEAM_SELECT: '编队编入', UPGRADE: '强化升级', BREAKTHROUGH: '界限突破',
  BATTLE_START: '战斗开始', SKILL: '技能释放', HIT: '受击', LOW_HP: '低血量',
  BOSS_ENTER: 'Boss 登场', WIN: '战斗胜利', LOSE: '战斗失败', HOME_TOUCH: '主页触摸',
  GIFT: '赠礼反应', HOME_IDLE: '主页待机', REBIRTH: '觉醒/重生',
};
const FIGURE_ANIMS = ['Idle', 'ColseUp'];
const CG_ANIMS = ['Loop_mid', 'Start', 'Loop_slow', 'Loop_fast', 'Finish', 'After_loop', 'Idle'];

export const lazyImageUrl = (u: string) => `../api/media/image/${encodeURIComponent(u)}`;
export const lazyAudioUrl = (u: string) => `../api/media/audio/${encodeURIComponent(u)}`;

function characterVoices(src: CodenexiaSource, charId: string): CharacterEntry['voices'] {
  let rows: TableRow[] = [];
  try { rows = src.table('CharacterVoice'); } catch { return []; }
  const out: CharacterEntry['voices'] = [];
  for (const r of rows) {
    if (String(r.CharacterId || '') !== charId) continue;
    const audio = String(r.AudioPath || '').trim() || String(r.Id || '');
    const u = audio.startsWith('CharacterVoice/') ? audio.slice('CharacterVoice/'.length) : audio;
    if (!u || !/^\d{5,8}$/.test(u)) continue;
    const ev = String(r.EventId || '');
    const evKey = ev && !/^\d+$/.test(ev) ? ev : '';
    const evName = String(r.EventName || '');
    const groupKey = evKey || evName || '';
    const group = VOICE_EVENT_LABELS[groupKey] || groupKey || `事件 ${ev || '其它'}`;
    const text = (r.TextKey && src.i2(r.TextKey, '')) || '';
    const label = text ? `${group}｜${text.slice(0, 36)}${text.length > 36 ? '…' : ''}` : `${group} ${u}`;
    out.push({ u, label, group, file: lazyAudioUrl(u) });
  }
  return out;
}

export function buildCatalog(source: CodenexiaSource): { library: LibraryIndex; storyDocs: Map<string, StoryDoc>; catalogMeta: Record<string, unknown> } {
  const maps = source.exportMapsSync();
  const bundles = maps?.bundles || {};
  const assets = maps?.assetBundle || {};
  const hasBundle = (stem: string) => Boolean(bundles[stem]);
  const hasAsset = (p: string) => Boolean(assets[p]);

  const { metas, docs, charStoryIds } = compileStories({
    table: n => source.table(n),
    i2: (k, fb) => source.i2(k, fb),
    hasAsset,
    hasBundle,
  });

  const skins = source.table('CharacterSkin');
  const skinLabelByFigure = new Map<string, string>();
  for (const s of skins) {
    const f = String(s.Figure || '');
    const label = source.i2(String(s.Name || ''), '');
    if (f && label) skinLabelByFigure.set(f, label);
  }

  const figureRows = source.table('FigureAsset');
  const figuresByChar = new Map<string, TableRow[]>();
  for (const f of figureRows) {
    const ckey = String(f.Name || '').replace(/^CharacterName/, '');
    if (!figuresByChar.has(ckey)) figuresByChar.set(ckey, []);
    figuresByChar.get(ckey)!.push(f);
  }

  const friendshipCg = source.table('FriendshipCG');
  const friendshipAnim = source.table('FriendshipAnimation');

  const skeletons: SkeletonEntry[] = [];
  const characters: CharacterEntry[] = [];

  const addCharacter = (id: string, name: string, defaultFig: string, rarity: number | null, desc: string) => {
    const figRows = (figuresByChar.get(id) || []).filter(f => hasBundle(FIGURE_BUNDLE(String(f.Id))));
    const portraits: PortraitSlot[] = [];
    for (const f of figRows) {
      const fid = String(f.Id);
      const label = skinLabelByFigure.get(fid) || (fid === defaultFig ? '標準戦闘服' : `立绘 ${fid}`);
      const modelId = `skel-figure-${fid}`;
      portraits.push({ phase: `p${fid}`, label, model: modelId, file: modelId });
      skeletons.push({
        id: modelId, kind: 'portrait', u: `figure:${fid}`, file: modelId, label,
        animations: [...FIGURE_ANIMS], defaultAnimation: 'Idle',
      });
    }

    const cg = friendshipCg
      .filter(r => String(r.Character) === id && hasAsset(BIG_CG_ASSET(String(r.CG))))
      .map(r => {
        const u = `bigcg:${String(r.CG)}`;
        return { u, label: `好感 CG ${String(r.CG)}`, file: lazyImageUrl(u) };
      });

    const motions: MotionEntry[] = [];
    for (const a of friendshipAnim) {
      const animId = String(a.Animation || '');
      const owner = String(a.Character || '');
      const belongs = owner === id || (owner === '0' && animId.startsWith(id));
      if (!belongs || !hasBundle(AVGC_BUNDLE(animId))) continue;
      motions.push({
        u: `avgcg:${animId}`,
        label: `动态 CG ${animId}`,
        file: `motion-avgcg-${animId}`,
        animations: [...CG_ANIMS],
        defaultAnimation: 'Loop_mid',
      });
    }

    const iconId = defaultFig || String(figRows[0]?.Id || `${id}1`);
    const npcHead = `Assets/GameMain/UIAtlas/Hero/FriendShip/Preview/FriendShipChapter/Texture/Chapter_Head/${iconId}.png`;
    let iconToken = 'icon:other';
    if (hasAsset(ICON_ASSET(iconId))) iconToken = `icon:${iconId}`;
    else if (hasAsset(npcHead)) iconToken = npcHead;
    characters.push({
      id, name, rarityId: rarity, rarityLabel: rarity ? String(rarity) : '',
      icon: lazyImageUrl(iconToken),
      desc, collected: true,
      portraits, cg, motions,
      voices: characterVoices(source, id),
      stories: charStoryIds[id] ? [...charStoryIds[id]] : [],
    });
  };

  for (const c of source.table('Character')) {
    if (String(c.Enabled || '1') !== '1') continue;
    const id = String(c.Id);
    addCharacter(id, source.i2(String(c.Name || ''), '角色 ' + id), String(c.ProtoSkin || id + '1'), Number(c.Rarity) || null, '动态立绘 · 好感/R18 动态 CG · 专属语音与好感剧情');
  }

  // 3 名主要剧情 NPC（藤野七奈華、黑瀬怜、白峰理緒）也有立绘与专属动态模型/头像
  for (const id of ['2001', '2002', '2003']) {
    const defFig = `${id}1`;
    addCharacter(id, source.i2(`CharacterName${id}`, `角色 ${id}`), defFig, null, '剧情角色立绘与相关动态资源');
  }

  const library: LibraryIndex = {
    version: 1,
    game: 'codenexiax',
    characters,
    stories: metas,
    skeletons,
    stats: {
      characters: characters.length,
      stories: metas.length,
      skeletons: skeletons.length,
      cg: characters.reduce((n, c) => n + c.cg.length, 0),
      motions: characters.reduce((n, c) => n + c.motions.length, 0),
      voices: characters.reduce((n, c) => n + c.voices.length, 0),
    },
  };

  const catalogMeta = {
    game: 'codenexiax',
    version: 1,
    characters: characters.map(c => ({ id: c.id, name: c.name, rarity: c.rarityId })),
    storyCount: metas.length,
    stats: library.stats,
  };
  return { library, storyDocs: docs, catalogMeta };
}

export async function syncCatalogToDisk(root: string, progress?: (message: string, done?: number, total?: number) => void): Promise<LibraryIndex> {
  const source = new CodenexiaSource({ root });
  progress?.('正在读取资源清单…', 0, 100);
  await source.loadManifest(false);
  progress?.('正在拉取数据表与日文翻译…', 20, 100);
  await source.ensureTables();
  progress?.('正在编译全部 ADV 剧本与角色目录…', 50, 100);
  const { library, storyDocs, catalogMeta } = buildCatalog(source);

  const storiesDir = path.join(root, 'library', 'stories');
  fs.mkdirSync(storiesDir, { recursive: true });
  const keep = new Set<string>();
  for (const [id, doc] of storyDocs) {
    const fname = `${id}.json`;
    keep.add(fname);
    writeJsonAtomic(path.join(storiesDir, fname), doc);
  }
  // 清理旧的多余剧本文件
  for (const f of fs.readdirSync(storiesDir)) {
    if (f.endsWith('.json') && !keep.has(f)) {
      try { fs.unlinkSync(path.join(storiesDir, f)); } catch { /* ignore */ }
    }
  }

  writeJsonAtomic(path.join(root, 'library', 'index.json'), library);
  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), catalogMeta);
  progress?.(`目录与 ${storyDocs.size} 篇内置剧本已就绪`, 100, 100);
  return library;
}

export function readLibrary(root: string): LibraryIndex | null {
  return readJsonFile<LibraryIndex>(path.join(root, 'library', 'index.json'));
}
