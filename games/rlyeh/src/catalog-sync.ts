import path from 'node:path';
import { fetchVersion, fetchAblist, resolveBundle, downloadBundles, runPython, writeJson } from './source.ts';
import { filterCatalog } from './catalog.ts';
import { extract } from './extract.ts';

async function syncCatalog(root: string, { fetchResource, onProgress = () => {} }: any) {
  onProgress({ phase: 'version', message: '读取游戏资源版本…' });
  const version = await fetchVersion(fetchResource);
  onProgress({ phase: 'ablist', message: `读取资源清单（${version.version}）…` });
  const ablist = await fetchAblist(root, fetchResource, version);
  const baseVersion = String(ablist.baseVersion || '1');
  const logicals = ['MasterData/Data', 'MasterData/Unit', 'AdvScene/ScenarioChapter/config.chapter'];
  const bundles = logicals.map(logical => ({
    logical,
    entry: resolveBundle(ablist, logical, version, baseVersion)
  }));
  const missing = bundles.filter(item => !item.entry);
  if (missing.length) throw new Error(`缺少基础资源：${missing.map(item => item.logical).join(', ')}`);
  onProgress({ phase: 'download', message: '下载基础数据…', targets: bundles.length, checked: 0 });
  const files = await downloadBundles(root, fetchResource, bundles, state => {
    onProgress({ phase: 'download', message: '下载基础数据…', targets: state.total, checked: state.done, failed: state.failed });
  });
  const paths: Record<string, string> = {};
  for (const item of bundles) {
    const file = files.get(item.logical);
    if (!file) throw new Error(`基础资源下载失败：${item.logical}`);
    paths[item.logical] = file;
  }
  onProgress({ phase: 'catalog', message: '解析角色与剧本目录…' });
  const catalog = await runPython(root, 'catalog', {
    masterData: paths['MasterData/Data'],
    masterUnit: paths['MasterData/Unit'],
    configChapter: paths['AdvScene/ScenarioChapter/config.chapter']
  });
  const filtered = filterCatalog(catalog, ablist, version, baseVersion);
  const result = {
    ...filtered,
    ds: version.ds,
    version: version.version,
    baseVersion,
    generated: new Date().toISOString()
  };
  writeJson(path.join(root, 'metadata/catalog.json'), result);
  onProgress({ phase: 'index', message: '更新内容库索引…' });
  await extract(root, onProgress);
  return { catalog: result, version, baseVersion };
}

export { syncCatalog };
