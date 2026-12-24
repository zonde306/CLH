import path from 'node:path';
import { readJson, writeJson } from './source.ts';

const VALID_SCOPES = new Set(['all', 'portraits', 'cg', 'stories']);

export function canonicalId(value: unknown): string | null {
  return typeof value === 'string' && (value === 'main' || /^\d{4,8}$/.test(value)) ? value : null;
}

export function collectionScope(value: unknown): string {
  const scope = String(value || 'all');
  if (!VALID_SCOPES.has(scope)) throw new Error('不支持的获取范围。');
  return scope;
}

export function readCatalog(root: string) {
  return readJson(path.join(root, 'metadata/catalog.json'), { version: '', settingVer: '', characters: [] });
}

export function writeCatalog(root: string, catalog: any) {
  writeJson(path.join(root, 'metadata/catalog.json'), catalog);
}

export function readChainsSummary(root: string) {
  return readJson(path.join(root, 'cache/tables/chains-summary.json'), { roles: {}, review: [] });
}

export function readChainsForRole(root: string, roleId: string) {
  if (roleId === 'main') {
    const all: any[] = [];
    for (let i = 0; i < 8; i++) {
      const part = readJson(path.join(root, `cache/tables/chains/review_${i}.json`), { chains: [] });
      if (Array.isArray(part.chains)) all.push(...part.chains);
    }
    return all;
  }
  const safe = roleId.replace(/[^0-9A-Za-z-]/g, '');
  const file = readJson(path.join(root, `cache/tables/chains/role_${safe}.json`), { chains: [] });
  return Array.isArray(file.chains) ? file.chains : [];
}

export function storyCategory(item: any) {
  if (item?.category === 'review') return item.categoryLabel || 'review';
  return item?.category || 'story';
}

export function storyMetaFromSummary(role: any, item: any, downloaded: boolean) {
  return {
    id: item.key || item.id,
    character: role.id,
    characters: [role.id],
    title: item.title || item.key || item.id,
    category: storyCategory(item),
    categoryLabel: item.categoryLabel || '剧情',
    tags: Array.isArray(item.tags) ? item.tags : [item.categoryLabel || '剧情'],
    file: `stories/${item.key || item.id}.json`,
    format: 'eg-story',
    dialogue: Number(item.dialogue) || 0,
    complete: item.complete !== false,
    downloaded: Boolean(downloaded),
    adult: item.category === 'memory' || item.category === 'skin-h'
  };
}
