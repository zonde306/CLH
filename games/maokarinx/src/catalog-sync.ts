import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { buildCatalog, tryReadCatalog, writeCatalog } from './catalog.ts';
import { bundleUrl, catalogUrl, fetchBundleBytes, parseAddressablesCatalog, resolveVersion, safeName } from './source.ts';
import { runPython } from './unity.ts';

export async function syncCatalog(root: string, { fetchResource, onProgress = (_patch: any) => {}, force = false, version: knownVersion }: any = {}) {
  const progress = (patch: any) => onProgress(patch);
  const old = tryReadCatalog(root);
  progress({ phase: 'version', message: '读取游戏资源版本…' });
  const version = knownVersion || await resolveVersion(fetchResource, old?.version || '');
  if (!force && old?.version === version && old?.stories?.length && old?.stats?.characters) {
    progress({ phase: 'indexing', version, message: '目录已是最新。' });
    return {
      version,
      characters: old.stats?.characters || old.characters.filter((role: any) => role.kind === 'character').length,
      stories: old.stories.length,
      catalog: old
    };
  }

  progress({ phase: 'catalog', version, message: '下载资源目录…' });
  const url = catalogUrl(version);
  const response = await fetchResource(url, { signal: AbortSignal.timeout(180000) });
  if (response.status !== 200) throw new Error(`maokarinx 资源目录下载失败（HTTP ${response.status}）。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const cacheFile = path.join(root, 'cache/catalog', `${safeName(version)}.json`);
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeAtomicFileSync(cacheFile, bytes);
  progress({ phase: 'catalog', version, message: '解析资源清单…' });
  const catalogJson = JSON.parse(bytes.toString('utf8'));
  const keys = parseAddressablesCatalog(catalogJson);
  if (!keys.size) throw new Error('maokarinx 资源清单解析失败。');

  progress({ phase: 'master', version, message: '下载并解析主数据…' });
  const masterKey = [...keys.keys()].find(key => key.endsWith('/m_character_graphics.csv'));
  if (!masterKey) throw new Error('maokarinx 资源清单缺少主数据。');
  const masterRef = keys.get(masterKey)!;
  const masterUrl = bundleUrl(version, masterRef.bundle);
  const fetched = await fetchBundleBytes(root, masterUrl, fetchResource);
  const masterData = await runPython('unity_export.py', { command: 'master', source: fetched.file }, { timeoutMs: 120000 });
  const files = masterData?.files;
  if (!files || typeof files !== 'object') throw new Error('maokarinx 主数据解析失败。');

  const catalog = buildCatalog(version, keys, files);
  writeCatalog(root, catalog);
  progress({ phase: 'indexing', version, bundles: keys.size });
  return {
    version,
    bundles: keys.size,
    characters: catalog.stats.characters,
    stories: catalog.stories.length,
    catalog
  };
}
