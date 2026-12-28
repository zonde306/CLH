import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { fetchSource } from '../src/source.ts';
import { compileCatalog } from '../src/catalog.ts';
import { buildSeedFiles, writeCompiledCatalog } from '../src/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GAME_DIR = path.resolve(HERE, '..');
const REPO = path.resolve(GAME_DIR, '../..');
const rootArg = process.argv[2];
const ROOT = rootArg ? path.resolve(rootArg) : path.join(REPO, 'parsed-data', 'sakuranokoix');

async function main() {
  console.log('[sakura] fetching public tables + i18n…');
  const source = await fetchSource(fetchModuleResource, {
    onProgress: patch => { if (patch.detail) console.log(`[sakura] ${patch.phase || ''} ${patch.detail} (${patch.done || 0}/${patch.total || 0})`); },
  });
  console.log(`[sakura] tables ok: hero=${source.tables.hero.length} skin=${source.tables.skin.length} story=${source.tables.story.length} storyMsg=${source.tables.storyMsg.length} i18nKeys=${Object.keys(source.i18n).length}`);
  const result = compileCatalog(source);
  fs.mkdirSync(ROOT, { recursive: true });
  writeCompiledCatalog(ROOT, result, false);
  const seed = buildSeedFiles(ROOT);
  const seedPath = path.join(GAME_DIR, 'seed', 'catalog.json.gz');
  fs.mkdirSync(path.dirname(seedPath), { recursive: true });
  fs.writeFileSync(seedPath, gzipSync(Buffer.from(JSON.stringify(seed))));
  console.log(`[sakura] wrote ${ROOT} (stories=${Object.keys(result.stories).length}, seed=${(fs.statSync(seedPath).size / 1024).toFixed(0)} KB)`);
  console.log('[sakura] stats', JSON.stringify(result.library.stats));
}

main().catch(error => { console.error(error); process.exit(1); });
