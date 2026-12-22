import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { chapterParts, parseStoryAsset, readJson, storySortKey } from './source.ts';

export const VALID_SCOPES = ['all', 'portraits', 'stories', 'cg'];

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && (/^main$/.test(value) || /^[0-9]{3}[0-9a-z]{2}$/.test(value)) ? value : null;
}

export function collectionScope(scope: unknown = 'all') {
  if (!VALID_SCOPES.includes(scope as string)) throw new Error('imys_r 支持立绘、CG 或剧情下载。');
  return scope as string;
}

export function scopeForRole(role: any, scope: string) {
  if (role.id === 'main') {
    if (scope === 'portraits' || scope === 'cg') throw new Error('主线剧情角色仅支持剧情下载。');
    return 'stories';
  }
  if (scope === 'stories') {
    if (!(role.stories || []).length) throw new Error('该角色暂无可用剧情。');
    return 'stories';
  }
  if (scope === 'cg') {
    if (!(role.cg || []).length) throw new Error('该角色暂无可用 CG。');
    return 'cg';
  }
  return scope === 'portraits' ? 'portraits' : 'all';
}

export function catalogFile(root: string) { return path.join(root, 'metadata/catalog.json'); }
export function namesFile(root: string) { return path.join(root, 'metadata/names.json'); }
export function storyMetaFile(root: string) { return path.join(root, 'metadata/story-meta.json'); }

export function readCatalog(root: string): any {
  const file = catalogFile(root);
  if (!fs.existsSync(file)) throw new Error('imys_r 角色目录尚未初始化。');
  const catalog = readJson(file, null);
  if (!catalog || !Array.isArray(catalog.characters)) throw new Error('imys_r 角色目录无效。');
  return catalog;
}

export function tryReadCatalog(root: string): any {
  try { return readCatalog(root); } catch { return null; }
}

export function writeCatalog(root: string, catalog: any) { writeJson(catalogFile(root), catalog); }

export function readNames(root: string): { base: Record<string, string>; code: Record<string, string> } {
  const data = readJson(namesFile(root), {});
  return {
    base: data?.base && typeof data.base === 'object' ? data.base : {},
    code: data?.code && typeof data.code === 'object' ? data.code : {}
  };
}
export function writeNames(root: string, names: any) { writeJson(namesFile(root), names); }

export function readStoryMeta(root: string): Record<string, { title?: string; chapter?: string }> {
  const data = readJson(storyMetaFile(root), {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}
export function writeStoryMeta(root: string, meta: any) { writeJson(storyMetaFile(root), meta); }

export function displayName(names: any, code: string) {
  const base = code.slice(0, 3);
  return names?.base?.[base] || names?.code?.[code] || '';
}

/** Story scripts use `R18/...`, while the bundle manifest stores `r18/...`. */
export function backgroundKey(id: string) {
  return String(id || '').replace(/^r18\//i, 'R18/');
}

export function backgroundAsset(catalog: any, id: string) {
  const key = backgroundKey(id);
  const map = catalog?.backgrounds || {};
  return map[key] || map[id] || map[String(id).toLowerCase()] || null;
}

export function storyDisplayTitle(id: string, meta: any) {
  if (meta && (meta.title || meta.chapter)) {
    return [meta.chapter, meta.title].filter(Boolean).join(' ');
  }
  return id;
}

export function applyNamesToCatalog(catalog: any, names: any) {
  for (const role of catalog.characters || []) {
    if (role.id === 'main' || !role.base) continue;
    const baseName = displayName(names, role.id);
    if (!baseName) continue;
    role.name = `${baseName} [${role.outfit || role.id.slice(3)}]`;
    role.nameAliases = [...new Set([role.id, role.base, baseName, ...(role.nameAliases || [])])];
  }
}

export function buildCatalog(version: string, bundles: Record<string, string>, { names = {}, storyMeta = {} }: any = {}) {
  const has = (name: string) => typeof bundles[name] === 'string';
  const characters: any[] = [];
  const quests = Object.keys(bundles).filter(name => /^scenarios\/quest\/.*\.jp$/.test(name));
  const stories = quests.map(asset => {
    const parsed = parseStoryAsset(asset);
    const meta = storyMeta[parsed.id] || {};
    const parts = chapterParts(meta.chapter || '');
    const chapter = meta.chapter || '';
    return {
      id: parsed.id,
      asset,
      hash: bundles[asset],
      title: storyDisplayTitle(parsed.id, meta),
      chapter,
      storyTitle: meta.title || '',
      chapterNumber: parts.chapterNumber,
      episode: parts.episode,
      part: parsed.part,
      order: storySortKey(asset, chapter)
    };
  }).sort((a, b) => a.order.localeCompare(b.order));
  characters.push({
    id: 'main',
    name: '主线剧情',
    kind: 'story',
    base: null,
    outfit: null,
    nameAliases: ['main', '主线', '剧情', '主线剧情'],
    storyAvailable: true,
    stories
  });
  const codes = Object.keys(bundles)
    .filter(name => name.startsWith('characters/tati/'))
    .map(name => name.slice('characters/tati/'.length))
    .filter(code => canonicalId(code) && !code.startsWith('000'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const favoriteByBase = new Map<string, any[]>();
  for (const asset of Object.keys(bundles).filter(name => /^scenarios\/favorite\/sin_\d{3}\d{2}b?\.jp$/.test(name))) {
    const match = /^scenarios\/favorite\/sin_(\d{3})(\d{2}b?)\.jp$/.exec(asset)!;
    const base = match[1];
    const suffix = match[2];
    const baseName = names?.base?.[base] || '';
    const list = favoriteByBase.get(base) || [];
    list.push({
      id: `sin_${base}${suffix}`, asset, hash: bundles[asset],
      title: `親愛度ストーリー ${baseName || base} ${suffix}`,
      chapter: '親愛度ストーリー',
      storyTitle: `${baseName || base} ${suffix}`,
      order: `favorite-${base}-${suffix}`
    });
    favoriteByBase.set(base, list);
  }
  for (const code of codes) {
    const tatiName = `characters/tati/${code}`;
    const iconName = `characters/icon/${code}`;
    const base = code.slice(0, 3);
    const outfit = code.slice(3);
    const baseName = displayName(names, code);
    const role: any = {
      id: code,
      name: baseName ? `${baseName} [${outfit}]` : `角色 ${code}`,
      kind: 'character',
      base,
      outfit,
      nameAliases: [...new Set([code, base, baseName].filter(Boolean))],
      tati: { name: tatiName, hash: bundles[tatiName] },
      stories: (favoriteByBase.get(base) || []).slice().sort((a, b) => a.order.localeCompare(b.order)),
      cg: Object.keys(bundles)
        .filter(name => name.startsWith(`backgrounds/r18/hcg_${code}`) && /^\d{2}\.jp$/.test(name.slice(`backgrounds/r18/hcg_${code}`.length)))
        .sort()
        .map(name => ({ name, hash: bundles[name] })),
      storyAvailable: (favoriteByBase.get(base) || []).length > 0
    };
    if (has(iconName)) role.icon = { name: iconName, hash: bundles[iconName] };
    characters.push(role);
  }
  const backgrounds: Record<string, { name: string; hash: string }> = {};
  for (const [name, hash] of Object.entries(bundles)) {
    const match = /^backgrounds\/(.+)\.jp$/.exec(name);
    if (match && typeof hash === 'string') backgrounds[backgroundKey(match[1])] = { name, hash };
  }
  return {
    version,
    baseUrl: 'https://rkyfxfex.cdn.aimia.dmmgames.com',
    generated: new Date().toISOString(),
    source: 'public assetbundle manifest',
    backgrounds,
    characters
  };
}
