import path from 'node:path';
import { writeJson, readJson } from './cocos.ts';
import type { AdvConfig } from './script.ts';
import { characterGroupForCast } from './script.ts';

export const MAIN_CHARACTER_ID = 'main';

export interface VariantInfo {
  symbol: string;
  label: string;
  modelPath: string;
  isDefault?: boolean;
}

export interface CatalogCharacter {
  id: string;
  name: string;
  nameAliases: string[];
  castSymbols: string[];
  variants: VariantInfo[];
  sort: number;
}

export interface CatalogStoryMeta {
  id: string;
  title: string;
  rel: string;
  category: string;
  categoryLabel: string;
  characterIds: string[];
  dialogue: number;
  voiceTotal: number;
}

export interface GameCatalog {
  version: number;
  buildBase: string;
  updatedAt: string;
  characters: CatalogCharacter[];
  scripts: CatalogStoryMeta[];
}

export const CATEGORY_LABELS: Record<string, string> = {
  Main: '主线',
  Card: '卡牌剧情',
  Event: '活动剧情',
  Ordinary: '日常',
  Battle: '战斗'
};

export function canonicalId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (v === MAIN_CHARACTER_ID) return v;
  return /^[a-z][a-z0-9_-]{0,48}$/.test(v) ? v : null;
}

export function collectionScope(value: unknown): string {
  const s = String(value || 'all');
  const allowed = ['all', 'portraits', 'cg', 'stories', 'voices'];
  if (!allowed.includes(s)) throw new Error(`不支持的下载范围：${s}`);
  return s;
}

export function storyIdFromRel(rel: string): string {
  return String(rel || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

function pickCharacterName(aliasLists: string[][], group: string): string {
  const base = (aliasLists[0] || []).filter(a => a && !a.endsWith('SD'));
  const second = base[1] || '';
  if (second.length >= 2 && second.length <= 5 && /^[ぁ-ゖァ-ヺー]+$/.test(second)) return second;
  const cand = aliasLists.flat().filter(a => a && !a.endsWith('SD') && !/[A-Z]$/.test(a));
  const shortKanji = cand.find(a => /^[一-龯]{1,4}$/.test(a));
  return shortKanji || base[0] || cand[0] || group;
}

function variantLabel(entryAlias: string[], symbol: string, indexInGroup: number): string {
  if (indexInGroup === 0) return '通常';
  const a = entryAlias[0] || symbol;
  return a;
}

export function buildCatalogCharacters(advConfig: AdvConfig): CatalogCharacter[] {
  const groups = new Map<string, Array<{ entry: any; index: number }>>();
  (advConfig.castTable || []).forEach((entry: any, index: number) => {
    if (!entry?.symbol || !entry.spineFile) return;
    const group = characterGroupForCast(entry, entry.symbol.toLowerCase());
    const list = groups.get(group) || [];
    list.push({ entry, index });
    groups.set(group, list);
  });
  const out: CatalogCharacter[] = [];
  let sort = 0;
  for (const [group, list] of groups) {
    const aliases = new Set<string>([group]);
    const variants: VariantInfo[] = [];
    const castSymbols: string[] = [];
    list.forEach(({ entry }, i) => {
      for (const a of entry.alias || []) aliases.add(a);
      aliases.add(entry.symbol);
      castSymbols.push(entry.symbol);
      variants.push({
        symbol: entry.symbol,
        label: variantLabel(entry.alias || [], entry.symbol, i),
        modelPath: `Adv/Cast/${entry.spineFile}`,
        isDefault: i === 0
      });
    });
    out.push({
      id: group,
      name: pickCharacterName(list.map(({ entry }) => (entry.alias || []) as string[]), group),
      nameAliases: [...aliases],
      castSymbols,
      variants,
      sort: sort++
    });
  }
  return out;
}

export function readCatalog(root: string): GameCatalog {
  return readJson<GameCatalog>(path.join(root, 'metadata/catalog.json'), {
    version: 0, buildBase: '', updatedAt: '', characters: [], scripts: []
  });
}

export function writeCatalog(root: string, catalog: GameCatalog): void {
  writeJson(path.join(root, 'metadata/catalog.json'), catalog);
}

export function storyIndexEntry(meta: CatalogStoryMeta) {
  return {
    id: meta.id,
    title: meta.title,
    character: meta.characterIds[0] || MAIN_CHARACTER_ID,
    characters: meta.characterIds,
    category: meta.category,
    categoryLabel: CATEGORY_LABELS[meta.category] || meta.category,
    tags: [CATEGORY_LABELS[meta.category] || meta.category],
    file: `stories/${meta.id}.json`,
    dialogue: meta.dialogue,
    voiceTotal: meta.voiceTotal,
    downloaded: true,
    complete: true
  };
}
