import fs from 'node:fs';
import path from 'node:path';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { collectResources, localLibraryFile, readCatalog } from '../src/collect.ts';
import { extractLibrary } from '../src/extract.ts';
import { downloadFile } from '../src/source.ts';
import { initializeData } from '../src/index.ts';

const gameDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(gameDir, '../..');
const dataRoot = process.argv[2] || path.join(repoRoot, 'parsed-data');
const root = path.join(dataRoot, 'jyogakuen');
const fetchResource = fetchModuleResource as any;

export const TEST_CHAR = '1001';
export const TEST_CARDS = ['22130041', '22131191'];
export const TEST_STORIES = ['jy-2975a98e35bc25', 'jy-7b12c1121eb33b'];
export const TEST_SCENES = ['scene/s/400002.jpg'];

async function main() {
  initializeData(root);
  const catalog = readCatalog(root);
  const progress = (patch: any) => { if (patch.message) console.log('[prepare]', patch.message); };
  console.log('[prepare] 立绘…');
  const portraits = await collectResources({ root, catalog, fetchResource, charaIds: [TEST_CHAR], scope: 'portraits', onProgress: progress });
  console.log('[prepare] 剧情素材…');
  const stories = await collectResources({ root, catalog, fetchResource, ids: TEST_STORIES.join(' '), scope: 'stories', onProgress: progress });
  console.log('[prepare] 场景 CG…');
  const cg = await collectResources({ root, catalog, fetchResource, ids: TEST_STORIES.join(' '), scope: 'cg', onProgress: progress });
  console.log('[prepare] 卡牌 CG / 卡牌语音…');
  for (const cardId of TEST_CARDS) {
    await downloadFile(fetchResource, `card/${cardId}.jpg`, localLibraryFile(root, `res/card/${cardId}.jpg`), {});
    await downloadFile(fetchResource, `voice/card/1_${cardId}.mp3`, localLibraryFile(root, `res/voice/card/1_${cardId}.mp3`), {});
  }
  console.log('[prepare] 统计：', { portraits, stories, cg });
  const index = await extractLibrary(root);
  console.log('[prepare] 索引统计：', index.stats);
  const storySummary = index.stories.filter((s: any) => TEST_STORIES.includes(s.id)).map((s: any) => ({ id: s.id, title: s.title, complete: s.complete, missing: s.missingAssets, dialogue: s.dialogue, voiceSaved: s.voiceSaved, movieCount: s.movieCount }));
  console.log('[prepare] 测试剧本：', storySummary);
  fs.writeFileSync(path.join(root, 'e2e-ready.json'), JSON.stringify({ preparedAt: new Date().toISOString(), stats: index.stats }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
