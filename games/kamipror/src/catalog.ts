import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { localLibraryFile, readJson, writeJson } from './source.ts';
import { flushAssetMaps } from './harem.ts';

export type CategoryKind = 'character' | 'summon' | 'main';

export interface CatalogCharacter {
  id: string;
  kind: 'chara' | 'summon' | 'main';
  refId: number | null;
  name: string;
  description?: string;
  rare?: string;
  elementType?: number;
  storyIds: string[];
}

export interface CatalogStory {
  id: string;
  title: string;
  scenarioId: string;
  kind: 'ks' | 'harem';
  dir6: string;
  character: string;
  characters: string[];
  isR18: boolean;
  category: CategoryKind;
  categoryLabel: string;
  order: number;
  file: string;
}

export interface CatalogData {
  version: 1;
  game: 'kamipror';
  updatedAt: string;
  characters: CatalogCharacter[];
  stories: CatalogStory[];
}

export function catalogPath(root: string): string {
  return path.join(root, 'metadata/catalog.json');
}

export function readCatalog(root: string): CatalogData {
  const c = readJson(catalogPath(root), null);
  if (c && Array.isArray(c.characters) && Array.isArray(c.stories)) return c as CatalogData;
  return { version: 1, game: 'kamipror', updatedAt: '', characters: [], stories: [] };
}

export function saveCatalog(root: string, catalog: CatalogData) {
  writeJson(catalogPath(root), catalog);
}

export function storyIdFor(scenarioId: string, kind: string): string {
  const hex = crypto.createHash('sha256').update(`${kind}:${scenarioId}`).digest('hex').slice(0, 14);
  return `s-${hex}`;
}

export function storyFileRel(storyId: string): string {
  return `stories/${storyId}.json`;
}

export function writeStoryJson(root: string, story: CatalogStory, payload: Record<string, unknown>) {
  writeJson(localLibraryFile(root, story.file), payload);
}

const ELEMENT_NAMES: Record<number, string> = {
  0: '火', 1: '水', 2: '風', 3: '雷', 4: '闇', 5: '光'
};

export function categoryLabelFor(category: CategoryKind, isR18: boolean): string {
  const bases: Record<CategoryKind, string> = { main: '主线剧情', summon: '幻獣剧情', character: '神姫剧情' };
  const base = bases[category] || bases.character;
  return isR18 ? `${base} · R18` : base;
}

export function elementLabel(el?: number): string {
  if (el === undefined || el === null) return '';
  return ELEMENT_NAMES[el] || '';
}

export interface CollectManifestEntry {
  portraitUrls?: string[];
  cgUrls?: string[];
  voiceUrls?: string[];
  voiceFiles?: string[];
}

function collectManifestPath(root: string): string {
  return path.join(root, 'metadata/collect-manifest.json');
}

export function readCollectManifest(root: string): Record<string, CollectManifestEntry> {
  return readJson(collectManifestPath(root), {});
}

export function saveCollectManifest(root: string, m: Record<string, CollectManifestEntry>) {
  writeJson(collectManifestPath(root), m);
}

export function mergeCollectEntry(existing: CollectManifestEntry | undefined, add: CollectManifestEntry): CollectManifestEntry {
  const uniq = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  return {
    portraitUrls: uniq(existing?.portraitUrls, add.portraitUrls),
    cgUrls: uniq(existing?.cgUrls, add.cgUrls),
    voiceUrls: uniq(existing?.voiceUrls, add.voiceUrls),
    voiceFiles: uniq(existing?.voiceFiles, add.voiceFiles)
  };
}

/** Build library/index.json from metadata/catalog.json + downloaded local media (via asset-map). */
export function extractLibrary(root: string, onProgress: (patch: any) => void = () => {}) {
  flushAssetMaps();
  onProgress({ phase: 'indexing' });
  const catalog = readCatalog(root);
  const assetMap: Record<string, string> = readJson(path.join(root, 'metadata/asset-map.json'), {});
  const collectManifest = readCollectManifest(root);

  const characters = [];
  let portraitTotal = 0;
  let cgTotal = 0;

  for (const cc of catalog.characters) {
    const entry = collectManifest[cc.id] || {};
    const portraits: any[] = [];
    const cg: any[] = [];
    const voices: any[] = [];
    const seenFiles = new Set<string>();

    for (const url of entry.portraitUrls || []) {
      const rel = assetMap[url];
      if (!rel || seenFiles.has(rel) || !fs.existsSync(localLibraryFile(root, rel))) continue;
      seenFiles.add(rel);
      const base = decodeURIComponent(url.split('/').pop() || '').replace(/-[a-f0-9]{16,}\.png$/i, '').replace(/_h$/, '');
      portraits.push({ file: rel, label: base || `立绘 ${portraits.length + 1}`, phase: `p-${portraits.length}` });
    }

    const cgFiles = new Set<string>();
    for (const url of entry.cgUrls || []) {
      const rel = assetMap[url];
      if (!rel || cgFiles.has(rel) || !fs.existsSync(localLibraryFile(root, rel))) continue;
      cgFiles.add(rel);
      const isBg = url.includes('/bgimage/');
      cg.push({ file: rel, label: isBg ? `背景 · ${cg.length + 1}` : `${cc.name} · CG ${cg.length + 1}` });
    }

    const voiceFilesSet = new Set<string>();
    const allVoiceRels = [...(entry.voiceUrls || []).map(url => assetMap[url] || ''), ...(entry.voiceFiles || [])];
    for (const rel of allVoiceRels) {
      if (!rel || voiceFilesSet.has(rel) || !fs.existsSync(localLibraryFile(root, rel))) continue;
      voiceFilesSet.add(rel);
      voices.push({ file: rel, label: `${cc.name} · 语音 ${voices.length + 1}` });
    }

    portraitTotal += portraits.length;
    cgTotal += cg.length;

    const kindMap: Record<string, string> = { main: 'main', summon: 'summon', chara: 'chara' };
    characters.push({
      id: cc.id,
      name: cc.name,
      kind: kindMap[cc.kind] || 'chara',
      rare: cc.rare || '',
      rarityLabel: cc.rare || '',
      element: elementLabel(cc.elementType),
      description: cc.description || '',
      icon: portraits.length ? portraits[0].file : '',
      storyIds: cc.storyIds,
      stories: cc.storyIds,
      storyAvailable: cc.storyIds.length > 0,
      storyCount: cc.storyIds.length,
      portraits,
      cg,
      voices,
      collected: portraits.length > 0 || cg.length > 0
    });
  }

  const stories = catalog.stories.map(st => ({
    id: st.id,
    title: st.title,
    file: st.file,
    kind: st.kind,
    dir6: st.dir6,
    scenarioId: st.scenarioId,
    character: st.character,
    characters: st.characters,
    category: st.category,
    categoryLabel: st.categoryLabel,
    adult: st.isR18,
    tags: [st.categoryLabel],
    downloaded: true,
    complete: true
  }));

  const index = {
    version: 1,
    game: 'kamipror',
    updatedAt: new Date().toISOString(),
    characters,
    stories,
    images: [],
    audio: [],
    skeletons: [],
    stats: {
      characters: characters.length,
      stories: stories.length,
      portraits: portraitTotal,
      cg: cgTotal
    }
  };
  writeJson(path.join(root, 'library/index.json'), index);
  return index;
}
