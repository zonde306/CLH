import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildSeedFiles, syncCatalogData } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const gameDir = path.resolve(here, '..');
const repoRoot = path.resolve(gameDir, '../..');

async function main() {
  const projectRoot = path.resolve(process.env.INTERX_PROJECT_ROOT || path.join(repoRoot, 'parsed-data/interx'));
  fs.mkdirSync(path.join(projectRoot, 'library/stories'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'metadata'), { recursive: true });

  console.log('Syncing catalog and stories into', projectRoot);
  const force = process.argv.includes('--force');
  const { stats, version } = await syncCatalogData(projectRoot, undefined, s => {
    if (s.message) console.log(`[${s.phase}] ${s.message}`);
  }, { forceRefresh: force });
  console.log('Catalog version:', version, 'stats:', JSON.stringify(stats));

  const seed = buildSeedFiles(projectRoot);
  const out = path.join(gameDir, 'seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, gzipSync(Buffer.from(JSON.stringify(seed), 'utf8'), { level: 9 }));
  const sizeMb = (fs.statSync(out).size / 1024 / 1024).toFixed(2);
  console.log('Wrote', out, `${sizeMb} MB`, `files=${Object.keys(seed.files).length}`);
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
