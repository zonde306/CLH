// Build games/kamipror/seed/catalog.json.gz (catalog metadata + bundled .ks stories within budget + pointers for the rest).
// Usage: node --import tsx games/kamipror/tools/build-seed.mjs [sessionToken]

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fetchFullCatalog } from '../src/discovery.ts';
import { saveCatalog, extractLibrary } from '../src/catalog.ts';

const gameDir = path.resolve(process.cwd(), 'games/kamipror');
const workRoot = process.env.KH_SEED_WORK || path.join(os.tmpdir(), 'kamipror-seed-work');
fs.mkdirSync(workRoot, { recursive: true });

let sessionId = process.env.KH_SESSION || process.argv[2] || '';
if (!sessionId) {
  const sidFile = path.join(os.tmpdir(), 'kamipror/sid.json');
  if (fs.existsSync(sidFile)) sessionId = JSON.parse(fs.readFileSync(sidFile, 'utf8')).sid || '';
}
if (!sessionId || sessionId.length < 40) throw new Error('未找到有效的会话参数（设置 KH_SESSION 或传第一个参数）。');

const fetchResource = (url, opts) => fetch(url, opts);

const t0 = Date.now();
const catalog = await fetchFullCatalog(fetchResource, { sessionId }, workRoot, patch => {
  if (patch.checked !== undefined || patch.message) {
    console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, patch.phase || '', patch.checked ?? '', '/', patch.targets ?? '', patch.message || '');
  }
}, { writeStories: true });

saveCatalog(workRoot, catalog);
const index = extractLibrary(workRoot);

const BUDGET_BYTES = 64 * 1024 * 1024;
let usedBytes = 0;
let fullCount = 0;
let pointerCount = 0;
const files = {};
const keyRegex = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

files['metadata/catalog.json'] = catalog;
files['library/index.json'] = index;

const sorted = [...catalog.stories].sort((a, b) => {
  const am = a.category === 'main' ? 0 : 1;
  const bm = b.category === 'main' ? 0 : 1;
  return am - bm || a.order - b.order;
});

for (const st of sorted) {
  const key = `library/${st.file}`;
  if (!keyRegex.test(key)) throw new Error(`无效种子路径：${key}`);

  let payload = null;
  if (st.kind === 'ks') {
    const p = path.join(workRoot, 'library', st.file);
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (data?.kind === 'ks' && Array.isArray(data.frames) && data.frames.length) {
        const approx = Buffer.byteLength(JSON.stringify(data));
        if (usedBytes + approx < BUDGET_BYTES) {
          payload = data;
          usedBytes += approx;
          fullCount++;
        }
      }
    }
    if (!payload) {
      payload = {
        version: 1, kind: 'ksref', id: st.id, title: st.title, scenarioId: st.scenarioId, dir6: st.dir6,
        character: st.character, characters: st.characters, isR18: st.isR18,
        category: st.category, categoryLabel: st.categoryLabel
      };
      pointerCount++;
    }
  } else {
    payload = {
      version: 1, kind: 'harem', id: st.id, title: st.title, scenarioId: st.scenarioId, dir6: st.dir6,
      character: st.character, characters: st.characters, isR18: st.isR18
    };
    pointerCount++;
  }
  files[key] = payload;
}

const seed = { version: 1, game: 'kamipror', files };
const rawBuf = Buffer.from(JSON.stringify(seed), 'utf8');
if (rawBuf.length > 115 * 1024 * 1024) throw new Error(`种子解压后体积超限：${rawBuf.length}`);
const gz = zlib.gzipSync(rawBuf, { level: 9 });

fs.mkdirSync(path.join(gameDir, 'seed'), { recursive: true });
const outFile = path.join(gameDir, 'seed/catalog.json.gz');
fs.writeFileSync(outFile + '.tmp', gz);
fs.renameSync(outFile + '.tmp', outFile);

console.log(JSON.stringify({
  elapsedSec: Math.round((Date.now() - t0) / 1000),
  characters: catalog.characters.length,
  stories: catalog.stories.length,
  fullKsIncluded: fullCount,
  pointerCount,
  uncompressedMB: (rawBuf.length / 1024 / 1024).toFixed(2),
  gzMB: (gz.length / 1024 / 1024).toFixed(2),
  warnings: catalog.warnings?.slice(0, 5)
}, null, 2));
