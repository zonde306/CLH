import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { fetchFullCatalog, readCatalog, saveCatalog, localLibraryFile, scriptLocalFile } from '../src/collect.ts';
import { buildCatalog } from '../src/catalog.ts';
import { extractLibrary } from '../src/extract.ts';
import { downloadFile, fileExists, readJson, writeJson } from '../src/source.ts';

const args = process.argv.slice(2);
const getArg = (name: string) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
};
const fromLocal = args.includes('--from-local');
const localDir = getArg('--local-dir') || path.join(os.tmpdir(), 'jyogakuen');
const userId = getArg('--user-id') || process.env.JYOGAKUEN_USER_ID || '';
const token = getArg('--token') || process.env.JYOGAKUEN_USER_TOKEN || '';

const gameDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(gameDir, '../..');
const dataRoot = getArg('--data-root') || path.join(repoRoot, 'parsed-data');
const root = path.join(dataRoot, 'jyogakuen');
fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
const gameMeta = JSON.parse(fs.readFileSync(path.join(gameDir, 'game.json'), 'utf8'));
if (!fs.existsSync(path.join(root, 'project.json'))) {
  writeJson(path.join(root, 'project.json'), { version: 1, id: 'jyogakuen', adapter: 'jyogakuen', name: gameMeta.name });
}

function writeCompressedScript(dest: string, data: unknown) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  writeJson(dest, data);
}

async function main() {
  const fetchResource = fetchModuleResource as any;
  if (fromLocal) {
    console.log(`[seed] 从本地数据构建目录：${localDir}`);
    const cards = readJson(path.join(localDir, 'all_cards.json'), []);
    const cardDetails = readJson(path.join(localDir, 'card_details.json'), {});
    const lewd = readJson(path.join(localDir, 'all_lewd.json'), []);
    const foundRaw = readJson(path.join(localDir, 'stories_found.json'), []);
    const found: string[] = Array.isArray(foundRaw) ? foundRaw.map(String) : [];
    const scriptPaths = found.map(item => item.replace(/^story\/p\//, '').replace(/\.json$/i, ''));
    let copied = 0, missing = 0;
    const selectScripts: Record<string, unknown> = {};
    for (const scriptId of scriptPaths) {
      const src = path.join(localDir, 'stories', 'story', 'p', scriptId + '.json');
      if (!fs.existsSync(src)) { missing++; continue; }
      const data = JSON.parse(fs.readFileSync(src, 'utf8'));
      writeCompressedScript(scriptLocalFile(root, scriptId), data);
      if (/^nampa\/nampa_select_/.test(scriptId)) selectScripts[scriptId] = data;
      copied++;
    }
    console.log(`[seed] 剧本复制 ${copied}/${scriptPaths.length}（缺失 ${missing}）`);
    const movieMeta = readJson(path.join(localDir, 'html5_img_p_movie_movie.json'), null);
    if (Array.isArray(movieMeta)) writeJson(localLibraryFile(root, 'res/movie/movie.json'), movieMeta);
    const built = buildCatalog({ cards, cardDetails, lewd, scriptPaths, selectScripts });
    const catalog = { version: 1, game: 'jyogakuen', updatedAt: new Date().toISOString(), characters: built.characters, stories: built.stories };
    saveCatalog(root, catalog);
    console.log(`[seed] 角色/合集 ${catalog.characters.length} 个，去重后剧本 ${catalog.stories.length} 篇。`);
  } else {
    if (!userId || !token) throw new Error('请通过 --user-id / --token 或环境变量 JYOGAKUEN_USER_ID / JYOGAKUEN_USER_TOKEN 提供已登录会话参数，或使用 --from-local。');
    const session = { userId, token };
    console.log('[seed] 正在拉取最新目录与剧本…');
    const fresh = await fetchFullCatalog(fetchResource, session, {
      root,
      knownCatalog: readCatalog(root),
      onProgress: patch => {
        if (patch.checked !== undefined) process.stdout.write(`\r[seed] 目录进度 ${patch.checked}/${patch.targets}   `);
      }
    });
    console.log(`\n[seed] 角色/合集 ${fresh.catalog.characters.length} 个，剧本 ${fresh.catalog.stories.length} 篇。`);
    if (fresh.warnings.length) console.warn('[seed] 目录警告样例：', fresh.warnings.slice(0, 5));
    saveCatalog(root, fresh.catalog);
    const movieDest = localLibraryFile(root, 'res/movie/movie.json');
    const movieResult = await downloadFile(fetchResource, 'movie/movie.json', movieDest, { expectJson: true, retries: 2 });
    console.log(`[seed] 动态 CG 元数据：${movieResult}`);
  }

  const catalog = readCatalog(root);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jyogakuen-seed-'));
  let index: any;
  try {
    saveCatalog(stageRoot, catalog);
    for (const story of catalog.stories) {
      for (const scriptId of story.scripts || [story.scriptId]) {
        const src = scriptLocalFile(root, scriptId);
        if (!fileExists(src)) continue;
        const dst = scriptLocalFile(stageRoot, scriptId);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
    const movieSrc = localLibraryFile(root, 'res/movie/movie.json');
    if (fileExists(movieSrc)) {
      const movieDst = localLibraryFile(stageRoot, 'res/movie/movie.json');
      fs.mkdirSync(path.dirname(movieDst), { recursive: true });
      fs.copyFileSync(movieSrc, movieDst);
    }
    console.log('[seed] 生成 library/index.json（干净索引）…');
    index = await extractLibrary(stageRoot);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
  console.log('[seed] 索引统计：', index.stats, '动态 CG 元数据', Object.keys(index.movies || {}).length);

  const files: Record<string, unknown> = {
    'metadata/catalog.json': catalog,
    'library/index.json': index
  };
  let totalBytes = Buffer.byteLength(JSON.stringify(catalog)) + Buffer.byteLength(JSON.stringify(index));
  const seen = new Set<string>();
  for (const story of catalog.stories) {
    for (const scriptId of story.scripts || [story.scriptId]) {
      const abs = scriptLocalFile(root, scriptId);
      if (!fileExists(abs)) continue;
      const rel = path.relative(path.join(root, 'library'), abs).split(path.sep).join('/');
      if (seen.has(rel)) continue;
      seen.add(rel);
      const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
      const packed = Buffer.byteLength(JSON.stringify(data));
      if (totalBytes + packed > 115 * 1024 ** 2) {
        console.warn('[seed] 达到未压缩体积保护阈值，剩余剧本跳过打入种子（仍保留在本地缓存）。');
        break;
      }
      totalBytes += packed;
      files['library/' + rel] = data;
    }
  }
  const json = JSON.stringify({ version: 1, game: 'jyogakuen', files });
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
