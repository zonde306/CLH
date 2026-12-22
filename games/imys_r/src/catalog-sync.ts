import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { buildCatalog, readNames, readStoryMeta, tryReadCatalog, writeCatalog } from './catalog.ts';
import { catalogUrl, resolveAssetVersion } from './source.ts';
import { runPython } from './unity.ts';

export async function syncCatalog(root: string, { fetchResource, onProgress = (_patch: any) => {}, version: knownVersion }: any = {}) {
  const progress = (patch: any) => onProgress(patch);
  const old = tryReadCatalog(root);
  progress({ phase: 'version' });
  const version = knownVersion || await resolveAssetVersion(fetchResource, old?.version || '');
  progress({ phase: 'catalog', version });
  const url = catalogUrl(version);
  const response = await fetchResource(url, { signal: AbortSignal.timeout(120000) });
  if (response.status !== 200) throw new Error(`imys_r 资源目录下载失败（HTTP ${response.status}）。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error('imys_r 资源目录格式无效。');
  const cacheFile = path.join(root, 'cache/decrypted', `catalog-${version.replace(/[^0-9A-Za-z_.-]/g, '_')}.unity3d`);
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeAtomicFileSync(cacheFile, bytes);

  progress({ phase: 'catalog', message: '正在解析资源清单…' });
  const result = await runPython('unity_export.py', { command: 'catalog', source: cacheFile });
  const bundles = result?.bundles;
  if (!bundles || typeof bundles !== 'object') throw new Error('imys_r 资源清单解析失败。');

  const names = readNames(root);
  const storyMeta = readStoryMeta(root);
  // Older catalogs already contain display names/titles; keep them if metadata files are absent.
  for (const role of old?.characters || []) {
    if (role.id === 'main' || !role.base) continue;
    if (!names.base[role.base]) {
      const match = /^(.*) \[[^\]]+\]$/.exec(role.name || '');
      if (match) names.base[role.base] = match[1];
      if (names.base[role.base]) names.code[role.id] = names.base[role.base];
    }
  }
  const oldMain = old?.characters?.find((role: any) => role.id === 'main');
  for (const story of oldMain?.stories || []) {
    if (!storyMeta[story.id]) storyMeta[story.id] = { title: story.storyTitle || '', chapter: story.chapter || '' };
  }
  const catalog = buildCatalog(version, bundles, { names, storyMeta });
  writeCatalog(root, catalog);
  progress({ phase: 'indexing', version, bundles: Object.keys(bundles).length });
  return {
    version,
    bundles: Object.keys(bundles).length,
    characters: catalog.characters.length,
    stories: catalog.characters[0]?.stories?.length || 0,
    catalog
  };
}
