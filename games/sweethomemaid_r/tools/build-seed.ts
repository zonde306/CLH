import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { syncCatalogFromCdn } from '../src/index.ts';
import { buildLibraryIndex } from '../src/library.ts';
import { readJson } from '../src/cocos.ts';

async function main() {
  const root = path.resolve('parsed-data/sweethomemaid_r');
  fs.mkdirSync(root, { recursive: true });
  const localScripts = 'C:/Users/zonre/AppData/Local/Temp/shm/scripts';
  const reuse = fs.existsSync(localScripts) ? localScripts : undefined;
  const catalog = await syncCatalogFromCdn(root, fetch, {
    reuseLocalScriptsDir: reuse,
    progress: msg => console.log('[seed]', msg)
  });
  const index = buildLibraryIndex(root, catalog);
  console.log('stats:', JSON.stringify(index.stats));
  console.log('characters:', catalog.characters.map(c => `${c.id}(${c.name})`).join(', '));

  const files: Record<string, unknown> = {};
  const metaFiles = ['catalog.json', 'advconfig.json', 'source.json', 'master-bundles.json'];
  for (const f of metaFiles) {
    const p = path.join(root, 'metadata', f);
    if (fs.existsSync(p)) files[`metadata/${f}`] = readJson(p, null);
  }
  files['library/index.json'] = index;
  let totalChars = 0;
  for (const name of fs.readdirSync(path.join(root, 'library/stories'))) {
    if (!name.endsWith('.json')) continue;
    const text = fs.readFileSync(path.join(root, 'library/stories', name), 'utf8');
    totalChars += text.length;
    files[`library/stories/${name}`] = JSON.parse(text);
  }
  const seed = { version: 1, game: 'sweethomemaid_r', files };
  const json = JSON.stringify(seed);
  console.log(`story count=${catalog.scripts.length}, uncompressed=${(json.length / 1048576).toFixed(1)}MB (stories raw ${(totalChars / 1048576).toFixed(1)}MB)`);
  if (json.length > 115 * 1024 ** 2) throw new Error('Seed exceeds 115MB safety budget for initializeGameData maxOutputLength.');
  const outFile = path.resolve('games/sweethomemaid_r/seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, gzipSync(Buffer.from(json, 'utf8'), { level: 6 }));
  console.log(`wrote ${outFile} (${(fs.statSync(outFile).size / 1048576).toFixed(2)}MB gz)`);
}

main().catch(err => { console.error(err); process.exit(1); });
