import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { CATALOG_NAMES, MASTER_LIVE_URL, MASTER_OFFLINE_URL, catalogUrl } from '../src/config.ts';
import { decodeMasterRows } from '../src/msgpack-lz4.ts';
import { buildLibraryData } from '../src/catalog.ts';
import { loadExtraScenesSeed } from './pack-extra-scenes.ts';
import { CHARACTER_CV } from '../src/cv-table.ts';

async function fetchCached(url: string, file: string, force = false): Promise<Buffer> {
  if (!force && fs.existsSync(file) && fs.statSync(file).size > 1024) {
    return fs.readFileSync(file);
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return buf;
}

export async function buildSeed(options: { out?: string; force?: boolean } = {}) {
  const cacheDir = path.join(os.tmpdir(), 'tenkeiprdx-seed-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  console.log(`正在获取 master 与 Addressables JSON 目录（缓存目录：${cacheDir}）…`);
  const [liveBuf, offBuf] = await Promise.all([
    fetchCached(MASTER_LIVE_URL, path.join(cacheDir, 'master_reg.bin'), options.force),
    fetchCached(MASTER_OFFLINE_URL, path.join(cacheDir, 'master_o.bin'), options.force),
  ]);
  const catalogs = await Promise.all(CATALOG_NAMES.map(async name => {
    const buf = await fetchCached(catalogUrl(name), path.join(cacheDir, `${name}_catalog.json`), options.force);
    return JSON.parse(buf.toString('utf8'));
  }));

  const t0 = Date.now();
  const liveRows = decodeMasterRows(liveBuf);
  const offlineRows = decodeMasterRows(offBuf);
  console.log(`解码 master 完成：live ${liveRows.length} 行，offline ${offlineRows.length} 行（${Date.now() - t0}ms）`);

  const allExtra = loadExtraScenesSeed();
  const built = buildLibraryData(liveRows, offlineRows, catalogs, CHARACTER_CV, allExtra);
  // 官方离线剧本已在 offline-scenes.json 中，builtin-scenes.json 只保留增量部分，供老项目按 'wx' 规则补齐。
  const extraDelta: Record<string, any[]> = {};
  for (const [sid, sc] of Object.entries(allExtra)) {
    if (!(sid in built.officialOfflineScenes)) extraDelta[sid] = sc;
  }
  console.log('构建索引完成：', JSON.stringify(built.index.stats), `增量补充场景 ${Object.keys(extraDelta).length} 个`);

  // 种子只存紧凑场景文本（远低于 128 MiB 解压上限）；library/stories/*.json 在首次请求由 initializeData 瞬间编译。
  const files: Record<string, unknown> = {
    'library/index.json': built.index,
    'metadata/catalog.json': built.catalogMeta,
    'metadata/offline-scenes.json': built.officialOfflineScenes,
    'metadata/builtin-scenes.json': extraDelta,
  };

  const outFile = options.out || path.resolve(__dirname, '../seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const raw = JSON.stringify({ version: 1, game: 'tenkeiprdx', files });
  if (Buffer.byteLength(raw) > 110 * 1024 * 1024) throw new Error(`种子解压后超过 110 MiB 安全线：${Buffer.byteLength(raw)}`);
  fs.writeFileSync(outFile, gzipSync(Buffer.from(raw), { level: 9 }));
  console.log(`种子已写出：${outFile}（gz ${(fs.statSync(outFile).size / 1048576).toFixed(2)} MiB，raw ${(Buffer.byteLength(raw) / 1048576).toFixed(2)} MiB）`);
  return { outFile, stats: built.index.stats };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  buildSeed({ force: process.argv.includes('--force') }).catch(err => { console.error(err); process.exit(1); });
}
