import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { fetchFullCatalog, readCatalog, saveCatalog, localLibraryFile } from '../src/collect.ts';
import { extractLibrary } from '../src/extract.ts';
import { downloadFile, mapLimit, writeJson, fileExists } from '../src/source.ts';

const args = process.argv.slice(2);
const getArg = (name: string) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
};
const fromLocal = args.includes('--from-local');
const userId = getArg('--user-id') || process.env.ARTWHIRL_USER_ID || '';
const token = getArg('--token') || process.env.ARTWHIRL_USER_TOKEN || '';

const gameDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(gameDir, '../..');
const dataRoot = getArg('--data-root') || path.join(repoRoot, 'parsed-data');
const root = path.join(dataRoot, 'artwhirl_r');
fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
const gameMeta = JSON.parse(fs.readFileSync(path.join(gameDir, 'game.json'), 'utf8'));
if (!fs.existsSync(path.join(root, 'project.json'))) {
  writeJson(path.join(root, 'project.json'), { version: 1, id: 'artwhirl_r', adapter: 'artwhirl_r', name: gameMeta.name });
}

async function main() {
  const fetchResource = fetchModuleResource as any;
  if (!fromLocal) {
    if (!userId || !token) throw new Error('请通过 --user-id / --token 或环境变量 ARTWHIRL_USER_ID / ARTWHIRL_USER_TOKEN 提供已登录会话参数。');
    const session = { userId, token };
    console.log('[seed] 正在拉取最新剧情目录…');
    const fresh = await fetchFullCatalog(fetchResource, session, patch => {
      if (patch.checked !== undefined) process.stdout.write(`\r[seed] 目录分组进度 ${patch.checked}/${patch.targets}   `);
    });
    console.log(`\n[seed] 角色/集合卡 ${fresh.characters.length} 个，去重后剧本 ${fresh.stories.length} 篇。`);
    if (fresh.warnings.length) console.warn('[seed] 目录警告样例：', fresh.warnings.slice(0, 5));
    const catalog = { version: 1, game: 'artwhirl_r', updatedAt: new Date().toISOString(), characters: fresh.characters, stories: fresh.stories };
    saveCatalog(root, catalog);

    let done = 0, failed = 0;
    console.log('[seed] 开始下载全量剧本 JSON 缓存…');
    await mapLimit(catalog.stories, 12, async (story: any) => {
      const dest = localLibraryFile(root, story.file);
      if (fileExists(dest)) { done++; return; }
      const r = await downloadFile(fetchResource, `script/${story.scriptId}.json`, dest, { expectJson: true, retries: 3 });
      if (r === 'failed') {
        failed++;
        // 补记未下载项，避免索引标成已存在
        console.error(`\n[seed] 剧本下载失败: ${story.scriptId}`);
      } else {
        // 压缩 JSON 体积
        const raw = JSON.parse(fs.readFileSync(dest, 'utf8'));
        writeJson(dest, raw);
      }
      done++;
      if (done % 100 === 0 || done === catalog.stories.length) {
        process.stdout.write(`\r[seed] 剧本下载 ${done}/${catalog.stories.length}（失败 ${failed}）   `);
      }
    });
    console.log('');
  }

  const catalog = readCatalog(root);
  // 在干净临时目录重建种子索引：种子不含立绘/CG/语音二进制，不应把开发机本地的媒体文件引用写进 index
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'artwhirl-seed-'));
  let index: any;
  try {
    saveCatalog(stageRoot, catalog);
    for (const story of catalog.stories) {
      const src = localLibraryFile(root, story.file);
      if (!fileExists(src)) continue;
      const dst = localLibraryFile(stageRoot, story.file);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    console.log('[seed] 生成 library/index.json（干净索引）…');
    index = await extractLibrary(stageRoot);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
  console.log('[seed] 索引统计：', index.stats);

  const files: Record<string, unknown> = {
    'metadata/catalog.json': catalog,
    'library/index.json': index
  };
  let totalBytes = Buffer.byteLength(JSON.stringify(catalog)) + Buffer.byteLength(JSON.stringify(index));
  for (const story of index.stories) {
    const abs = localLibraryFile(root, story.file);
    if (!fileExists(abs)) continue;
    const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const packed = Buffer.byteLength(JSON.stringify(data));
    if (totalBytes + packed > 115 * 1024 ** 2) {
      console.warn('[seed] 达到未压缩体积保护阈值，剩余剧本跳过打入种子（仍保留在本地缓存）。');
      break;
    }
    totalBytes += packed;
    files['library/' + story.file] = data;
  }
  const json = JSON.stringify({ version: 1, game: 'artwhirl_r', files });
  const gz = gzipSync(json, { level: 9 });
  const outFile = path.join(gameDir, 'seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, gz);
  console.log(`[seed] 已生成 ${outFile}：未压缩 ${(Buffer.byteLength(json) / 1048576).toFixed(1)} MB，gzip ${(gz.length / 1048576).toFixed(2)} MB，文件数 ${Object.keys(files).length}`);
}

main().catch(error => {
  console.error('[seed] 失败：', error);
  process.exitCode = 1;
});
