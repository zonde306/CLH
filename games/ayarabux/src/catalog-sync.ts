import { buildCatalog, CATALOG_FORMAT_VERSION, tryReadCatalog, writeCatalog } from './catalog.ts';
import { ensureMasterTables, fetchManifest, masterVersions, sha256Hex } from './source.ts';

const NEEDED_TABLES = [1, 13, 14, 15, 18, 21, 58, 71, 78, 128, 252, 253, 254, 314];

export async function syncCatalog(root: string, { fetchResource, onProgress = (_patch: any) => {}, force = false }: any = {}) {
  const progress = (patch: any) => onProgress(patch);
  const old = tryReadCatalog(root);
  progress({ phase: 'version', message: '读取游戏主数据版本…' });
  const versions = await masterVersions(fetchResource);
  const version = sha256Hex(JSON.stringify(versions.map(item => [item.masterDataType, item.version]))).slice(0, 16);
  const upgrade = old?.formatVersion !== CATALOG_FORMAT_VERSION;
  if (!force && !upgrade && old?.version === version && old?.stories?.length && old?.stats?.characters) {
    progress({ phase: 'indexing', version, message: '目录已是最新。' });
    return {
      version,
      characters: old.stats?.characters || 0,
      stories: old.stories.length,
      catalog: old
    };
  }

  progress({ phase: 'manifest', version, message: '读取资源清单…' });
  const changed = force || upgrade || !old || old.version !== version;
  const manifest = await fetchManifest(root, fetchResource, changed);
  progress({ phase: 'master', version, message: `下载主数据（${NEEDED_TABLES.length} 张表）…` });
  await ensureMasterTables(root, fetchResource, NEEDED_TABLES, changed);
  progress({ phase: 'catalog', version, message: '建立角色与剧情目录…' });
  const catalog = buildCatalog(version, root, manifest);
  writeCatalog(root, catalog);
  progress({ phase: 'indexing', version, characters: catalog.stats.characters, stories: catalog.stories.length });
  return {
    version,
    characters: catalog.stats.characters,
    stories: catalog.stories.length,
    catalog
  };
}
