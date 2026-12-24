import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import {
  CocosIndex, loadIndex, fetchMasterTable, fetchScenarioText, readJson
} from './source.ts';
import type { BgmInfo } from './script.ts';

export interface CatalogStory {
  id: string;
  title: string;
  kind: string;
  kindLabel: string;
  character: string;
  category: string;
  categoryLabel: string;
  order: number;
  fileNm: string;
}

export interface CatalogCharacter {
  id: string;
  name: string;
  historicalName?: string;
  nameAliases: string[];
  cv?: string;
  detail?: string;
  comment?: string;
  kind: string;
  kindLabel: string;
  unitIds: string[];
  assets: string[];
  bodiesByAsset: Record<string, string[]>;
  emotionsByAsset: Record<string, string[]>;
  iconCocosPath: string | null;
  storyIds: string[];
}

export interface GameCatalog {
  version: string;
  updatedAt: string;
  characters: CatalogCharacter[];
  stories: CatalogStory[];
  bgms: { token: string; path: string; title: string }[];
}

export const GROUP_IDS = new Set(['0000', '0001', '0002']);
const EXTRA_NPC_PREFIXES = new Set(['1999', '2999', '3999']);

export function readCatalog(root: string): GameCatalog {
  const file = path.join(root, 'metadata/catalog.json');
  const catalog = readJson<GameCatalog | null>(file, null);
  if (!catalog || !Array.isArray(catalog.characters)) throw new Error('尚未生成游戏目录，请先更新目录。');
  return catalog;
}

export function writeCatalog(root: string, catalog: GameCatalog): void {
  writeAtomicFileSync(path.join(root, 'metadata/catalog.json'), JSON.stringify(catalog));
}

export function readBgmMap(root: string, catalog?: GameCatalog | null): Map<string, BgmInfo> {
  const cat = catalog || readJson<GameCatalog | null>(path.join(root, 'metadata/catalog.json'), null);
  const map = new Map<string, BgmInfo>();
  for (const item of cat?.bgms || []) map.set(item.token, { path: item.path, title: item.title });
  return map;
}

function allScenarioNames(index: CocosIndex): string[] {
  const names = new Set<string>();
  for (const [p, list] of index.byPath) {
    if (!p.startsWith('adv/scenario/')) continue;
    const name = p.slice('adv/scenario/'.length);
    if (!/^[A-Za-z0-9_]+$/.test(name)) continue;
    if (list.some(e => e.type === 'cc.TextAsset')) names.add(name);
  }
  return [...names].sort();
}

function buildAssetTables(index: CocosIndex) {
  const bodies = new Map<string, Set<string>>();
  const emotions = new Map<string, Set<string>>();
  const ensure = (m: Map<string, Set<string>>, k: string) => {
    let s = m.get(k);
    if (!s) { s = new Set(); m.set(k, s); }
    return s;
  };
  for (const p of index.byPath.keys()) {
    const b = p.match(/^adv\/characters\/([^/]+)\/\1\/body(\d+)$/);
    if (b) ensure(bodies, b[1]).add(b[2]);
    const e = p.match(/^adv\/characters\/([^/]+)\/\1\/excludeFolder\/emotion(\d+)$/);
    if (e) ensure(emotions, e[1]).add(e[2]);
  }
  const sortNums = (s?: Set<string>) => [...(s || [])].sort((a, b) => Number(a) - Number(b));
  const toSortedMap = (m: Map<string, Set<string>>) => {
    const out: Record<string, string[]> = {};
    for (const [k, v] of [...m.entries()].sort()) out[k] = sortNums(v);
    return out;
  };
  return { bodies: toSortedMap(bodies), emotions: toSortedMap(emotions) };
}

function guessMainChapter(fileNm: string, advRow: any, commentTitle: string) {
  const title = commentTitle || advRow?.title || '';
  const m = title.match(/第([0-9０-９]+)章/);
  let ch = m ? Number(m[1].replace(/[０-９]/g, d => String(d.charCodeAt(0) - 0xFF10))) : 0;
  let ep = 0;
  const code = fileNm.slice(5);
  const numbered = /^11\d{4}$/.test(code) ? { ch: Number(code.slice(2, 4)), ep: Number(code.slice(4, 6)) } : null;
  if (numbered && numbered.ch > 0) { ch = numbered.ch; ep = numbered.ep; }
  else if (numbered) ep = numbered.ep; else if (advRow?.no) ep = Number(advRow.no);
  else ep = Number(code) || 0;
  if (!ch && /^10\d$/.test(code)) ep = Number(code.slice(1));
  const category = ch > 0 ? `ch-${ch}` : 'ch-0';
  const categoryLabel = ch > 0 ? `第${ch}章` : '序章·番外';
  // Canonical numbered chapters use fileNm numbering (script comment headers contain writer typos,
  // e.g. main_110109 says 第10話 and main_111405 says 第13章). Non-numbered specials keep official title.
  const finalTitle = numbered && numbered.ch > 0
    ? `第${numbered.ch}章 第${ep}話`
    : advRow?.title || (ch > 0 ? `第${ch}章${ep ? ` 第${ep}話` : ''}` : ep ? `序章・チュートリアル 第${ep}話` : fileNm);
  return { title: finalTitle, category, categoryLabel, order: ch * 1000 + ep };
}

function topSpeakerFromScript(text: string): string {
  const counts: Record<string, number> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('@')) continue;
    const m = t.match(/^([^\s「『<>]{1,10})\s+[「『]/);
    if (m) counts[m[1]] = (counts[m[1]] || 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return sorted[0]?.[0] || '';
}

export async function syncCatalog(
  root: string,
  fetchResource: any,
  onProgress: (state: any) => void = () => {},
  { force = false }: { force?: boolean } = {}
): Promise<GameCatalog> {
  onProgress({ phase: 'version', state: 'running', targets: 1, checked: 0 });
  const index = await loadIndex(root, fetchResource, { force });
  onProgress({ phase: 'catalog', state: 'running', targets: 1, checked: 0 });

  const tableNames = ['Unit_m_characters', 'Unit_m_units', 'Adv_m_advs', 'Card_m_scene_cards', 'Sound_m_bgms'];
  const tables: Record<string, any[]> = {};
  for (const name of tableNames) {
    if (force) {
      try { fs.unlinkSync(path.join(root, 'metadata/master', `${name}.json`)); } catch { fs.mkdirSync(path.dirname(path.join(root, 'metadata/master')), { recursive: true }); }
    }
    tables[name] = await fetchMasterTable(root, fetchResource, index, name);
  }

  const bgms = (tables.Sound_m_bgms || [])
    .filter(r => r?.m_id && r?.m_path)
    .map(r => ({ token: String(r.m_id), path: String(r.m_path), title: String(r.m_title || r.m_id) }));

  const advByFile = new Map<string, any>();
  for (const r of tables.Adv_m_advs || []) if (r?.file_nm) advByFile.set(String(r.file_nm), r);
  const unitById = new Map<string, any>();
  for (const r of tables.Unit_m_units || []) if (r?.m_unit_id) unitById.set(String(r.m_unit_id), r);
  const cardById = new Map<string, any>();
  for (const r of tables.Card_m_scene_cards || []) if (r?.m_scene_card_id) cardById.set(String(r.m_scene_card_id), r);

  const { bodies, emotions } = buildAssetTables(index);
  const scenarioNames = allScenarioNames(index);

  // Gather all known unitIds per character (from unit table, char stories and assets).
  const unitIdsByChar = new Map<string, Set<string>>();
  const addUnit = (charId: string, unitId: string) => {
    if (!unitIdsByChar.has(charId)) unitIdsByChar.set(charId, new Set());
    unitIdsByChar.get(charId)!.add(unitId);
  };
  for (const r of tables.Unit_m_units || []) {
    if (r?.m_character_id && r?.m_unit_id) addUnit(String(r.m_character_id), String(r.m_unit_id));
  }

  // Build stories metadata.
  const stories: CatalogStory[] = [];
  const charPrefixesWithStories = new Set<string>();
  for (const name of scenarioNames) {
    const advRow = advByFile.get(name);
    if (name.startsWith('main_')) {
      const scriptCache = path.join(root, 'metadata/scripts', `${name}.txt`);
      let commentTitle = '';
      if (fs.existsSync(scriptCache)) {
        const m = fs.readFileSync(scriptCache, 'utf8').match(/\/\/【([^】]+章)】\s*([^\r\n]+)/);
        if (m) {
          const hw = (t: string) => t.replace(/[０-９]/g, d => String(d.charCodeAt(0) - 0xFF10));
          commentTitle = `第${hw(m[1]).replace(/章$/, '')}章 ${hw(m[2])}`.trim();
        }
      }
      const g = guessMainChapter(name, advRow, commentTitle);
      stories.push({ id: name, fileNm: name, title: g.title, kind: 'main', kindLabel: '主线', character: '0000', category: g.category, categoryLabel: g.categoryLabel, order: g.order });
    } else if (name.startsWith('char_')) {
      const digits = name.slice(5);
      if (!/^\d{9}$/.test(digits)) continue;
      const unitId = digits.slice(0, 7), cid = digits.slice(0, 4), seq = digits.slice(7, 9);
      charPrefixesWithStories.add(cid);
      addUnit(cid, unitId);
      const baseTitle = advRow?.title || (seq === '01' ? '恋姫ストーリー' : seq === '02' ? '秘話ストーリー' : `剧情 ${Number(seq)}`);
      const uRow = unitById.get(unitId);
      const unitTitle = uRow ? `${uRow.initial_name || ''}${uRow.unit_name || ''}`.trim() : '';
      const unitExtra = unitId !== `${cid}001` && unitTitle ? ` · ${unitTitle}` : '';
      const kindLabel = seq === '01' ? '恋姬' : seq === '02' ? '秘话' : '角色';
      stories.push({
        id: name, fileNm: name,
        title: `${baseTitle}${unitExtra}`,
        kind: 'char', kindLabel,
        character: cid,
        category: `char-${seq === '01' ? 'love' : seq === '02' ? 'secret' : 'other'}`,
        categoryLabel: kindLabel,
        order: Number(unitId) * 100 + Number(seq)
      });
    } else if (name.startsWith('eve_')) {
      const digits = name.slice(4);
      const actId = digits.slice(0, 5), ep = digits.slice(5);
      const epNum = Number(ep) || 0;
      const title = advRow?.title || `活动 ${actId} · 第${epNum || ep}话`;
      stories.push({
        id: name, fileNm: name, title,
        kind: 'event', kindLabel: '活动', character: '0001',
        category: `ev-${actId}`, categoryLabel: `活动 ${actId}`,
        order: Number(digits) || 0
      });
    } else if (name.startsWith('card_')) {
      const digits = name.slice(5);
      const cardId = digits.slice(0, 6), seq = digits.slice(6) || '01';
      const card = cardById.get(cardId) || cardById.get(digits.slice(0, -2));
      const cardName = card?.name || `卡面 ${cardId}`;
      const title = advRow?.title && advRow.title !== '恋姫ストーリー' && advRow.title !== '秘話ストーリー'
        ? `${cardName} · ${advRow.title}`
        : `${cardName}${seq === '02' ? ' · 秘话' : ''}`;
      stories.push({
        id: name, fileNm: name, title,
        kind: 'card', kindLabel: '卡面', character: '0002',
        category: `card-${cardId}`, categoryLabel: cardName,
        order: Number(digits) || 0
      });
    } else {
      stories.push({
        id: name, fileNm: name, title: advRow?.title || name,
        kind: 'other', kindLabel: '其他', character: '0002',
        category: 'other', categoryLabel: '其他剧情', order: 900000 + stories.length
      });
    }
  }
  stories.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  // Map assets to 4-digit character prefixes.
  const assetsByPrefix = new Map<string, string[]>();
  for (const asset of Object.keys(bodies)) {
    const prefix = asset.slice(0, 4);
    if (!/^\d{4}$/.test(prefix)) continue;
    addUnit(prefix, asset.split('_')[0]);
    if (!assetsByPrefix.has(prefix)) assetsByPrefix.set(prefix, []);
    assetsByPrefix.get(prefix)!.push(asset);
  }

  const iconForUnits = (unitIds: string[]): string | null => {
    for (const uid of [...unitIds].sort()) {
      const p = `characters/ch_${uid}/images/character_thumb`;
      if (index.has(p, 'cc.ImageAsset')) return p;
    }
    return null;
  };

  const characters: CatalogCharacter[] = [];
  // 1) Story groups first.
  for (const [id, name, kindLabel] of [['0000', '主线剧情', '剧情合集'], ['0001', '活动剧情', '剧情合集'], ['0002', '卡面·其他剧情', '剧情合集']] as const) {
    characters.push({
      id, name, kindLabel, nameAliases: [], kind: 'story-group',
      unitIds: [], assets: [], bodiesByAsset: {}, emotionsByAsset: {},
      iconCocosPath: null, storyIds: stories.filter(s => s.character === id).map(s => s.id)
    });
  }

  // 2) All Unit_m_characters.
  const unitChars = (tables.Unit_m_characters || [])
    .slice()
    .sort((a, b) => (Number(a.sort_type) || Number(a.id)) - (Number(b.sort_type) || Number(b.id)));
  for (const row of unitChars) {
    const id = String(row.id);
    const name = String(row.s_name || row.name || id);
    const historicalName = String(row.name || '');
    const unitIds = [...(unitIdsByChar.get(id) || new Set<string>())].sort();
    const assets = (assetsByPrefix.get(id) || []).slice().sort();
    const bodiesByAsset: Record<string, string[]> = {}, emotionsByAsset: Record<string, string[]> = {};
    for (const asset of assets) {
      bodiesByAsset[asset] = bodies[asset] || ['1'];
      emotionsByAsset[asset] = emotions[asset] || [];
    }
    characters.push({
      id, name, historicalName,
      nameAliases: [name, historicalName, row.short_name_text, row.read_name_text, id].filter(Boolean).map(String),
      cv: row.cv ? String(row.cv) : '',
      detail: row.detail ? String(row.detail).replace(/\r?\n/g, ' ') : '',
      comment: row.cv ? `CV：${row.cv}${historicalName && historicalName !== name ? ` · ${historicalName}` : ''}` : '',
      kind: 'character', kindLabel: '恋姬',
      unitIds, assets, bodiesByAsset, emotionsByAsset,
      iconCocosPath: iconForUnits(unitIds),
      storyIds: stories.filter(s => s.character === id).map(s => s.id)
    });
  }

  // 3) Protagonists & story NPCs not in Unit_m_characters.
  const specialPrefixes = new Set<string>([...EXTRA_NPC_PREFIXES, ...charPrefixesWithStories]);
  const extraIds = [...specialPrefixes].filter(cid => /^\d{4}$/.test(cid) && (assetsByPrefix.get(cid) || []).length > 0 && !(tables.Unit_m_characters || []).some((r: any) => String(r.id) === cid)).sort();
  for (const cid of extraIds) {
    const sampleStory = stories.find(s => s.character === cid);
    let name = '';
    if (sampleStory) {
      try {
        const text = await fetchScenarioText(root, fetchResource, index, sampleStory.id);
        const unitId = sampleStory.id.startsWith('char_') ? sampleStory.id.slice(5, 12) : '';
        const defMatch = unitId ? text.match(new RegExp(`^@def\\s+(\\S+)\\s+${unitId}_?\\s*$`, 'm')) : null;
        name = defMatch?.[1] || topSpeakerFromScript(text);
      } catch { name = ''; }
    }
    if (!name) name = cid === '1999' ? '一刀' : cid === '2999' ? '剣丞' : cid === '3999' ? 'カズト' : `角色 ${cid}`;
    const unitIds = [...(unitIdsByChar.get(cid) || new Set<string>())].sort();
    const assets = (assetsByPrefix.get(cid) || []).slice().sort();
    const bodiesByAsset: Record<string, string[]> = {}, emotionsByAsset: Record<string, string[]> = {};
    for (const asset of assets) {
      bodiesByAsset[asset] = bodies[asset] || ['1'];
      emotionsByAsset[asset] = emotions[asset] || [];
    }
    characters.push({
      id: cid, name, nameAliases: [name, cid],
      kind: 'npc', kindLabel: EXTRA_NPC_PREFIXES.has(cid) && !charPrefixesWithStories.has(cid) ? '主人公·同伴' : '角色（支线）',
      detail: '', comment: '', unitIds, assets, bodiesByAsset, emotionsByAsset,
      iconCocosPath: iconForUnits(unitIds),
      storyIds: stories.filter(s => s.character === cid).map(s => s.id)
    });
  }

  const catalog: GameCatalog = {
    version: index.version || '',
    updatedAt: new Date().toISOString(),
    characters,
    stories,
    bgms
  };
  writeCatalog(root, catalog);
  onProgress({ phase: 'catalog', state: 'running', targets: characters.length, checked: characters.length });
  return catalog;
}
