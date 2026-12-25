import fs from 'node:fs';
import path from 'node:path';
import { CATALOG_NAMES, MASTER_LIVE_URL, MASTER_OFFLINE_URL, catalogUrl } from './config.ts';
import { decodeMasterRows } from './msgpack-lz4.ts';
import { buildLibraryData } from './catalog.ts';
import { CHARACTER_CV } from './cv-table.ts';
import { ensureStoryFiles, readJson, writeJsonAtomic } from './stories.ts';
import type { FetchResource } from './source.ts';

async function fetchBuffer(fetchResource: FetchResource, url: string, label: string): Promise<Buffer> {
  const res = await fetchResource(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`${label} 下载失败 HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Re-fetch public catalogs + master data from CDN and rebuild local index/story JSONs. */
export async function refreshCatalogFromCdn(
  root: string,
  fetchResource: FetchResource,
  onProgress?: (msg: string) => void,
) {
  const cacheDir = path.join(root, 'cache', 'sync');
  fs.mkdirSync(cacheDir, { recursive: true });
  onProgress?.('正在下载 master 数据…');

  let liveRows: any[][] = [];
  try {
    const buf = await fetchBuffer(fetchResource, MASTER_LIVE_URL, 'live master');
    fs.writeFileSync(path.join(cacheDir, 'master_reg.bin'), buf);
    liveRows = decodeMasterRows(buf);
  } catch {
    liveRows = [];
  }
  let offlineRows: any[][] = [];
  try {
    const buf = await fetchBuffer(fetchResource, MASTER_OFFLINE_URL, 'offline master');
    fs.writeFileSync(path.join(cacheDir, 'master_o.bin'), buf);
    offlineRows = decodeMasterRows(buf);
  } catch {
    offlineRows = [];
  }
  if (!liveRows.length && offlineRows.length) liveRows = offlineRows;
  if (liveRows.length < 1000) throw new Error('master 数据获取失败或已过期（SAS 链接可能失效）');

  onProgress?.(`master 解码完成（${liveRows.length} 行），正在下载 9 个 Addressables 目录…`);
  const catalogs = await Promise.all(
    CATALOG_NAMES.map(async name => {
      const buf = await fetchBuffer(fetchResource, catalogUrl(name), `目录 ${name}`);
      fs.writeFileSync(path.join(cacheDir, `${name}_catalog.json`), buf);
      return JSON.parse(buf.toString('utf8'));
    }),
  );

  onProgress?.('正在构建角色与剧本索引…');
  const built = buildLibraryData(liveRows, offlineRows, catalogs, CHARACTER_CV);
  const indexFile = path.join(root, 'library', 'index.json');
  const prev = readJson<any>(indexFile, null);
  if (prev) {
    // Preserve already-downloaded asset flags and file pointers across syncs.
    const prevChars = new Map<string, any>((prev.characters || []).map((c: any) => [String(c.id), c]));
    for (const ch of built.index.characters) {
      const old = prevChars.get(String(ch.id));
      if (!old) continue;
      for (const field of ['portraits', 'cg', 'voices']) {
        const oldItems = Array.isArray(old[field]) ? old[field] : [];
        const byKey = new Map<string, any>(oldItems.map((x: any) => [String(x.id || x.phase || x.key || x.tag), x]));
        for (const item of ch[field] || []) {
          const hit = byKey.get(String(item.id || item.phase || item.key || item.tag));
          if (hit && hit.downloaded && hit.file) {
            item.downloaded = true;
            item.file = hit.file;
          }
        }
      }
      if (old.collected) ch.collected = old.collected;
    }
  }

  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), built.catalogMeta);
  writeJsonAtomic(path.join(root, 'metadata', 'offline-scenes.json'), built.offlineScenes);
  writeJsonAtomic(indexFile, built.index);
  const syncRes = ensureStoryFiles(root, { force: true });

  return {
    stats: { ...built.index.stats, writtenStories: syncRes.written },
    addedStories: built.index.stories.length,
    playableStories: syncRes.playable,
  };
}
