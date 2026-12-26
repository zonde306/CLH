import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildSeedFiles, syncCatalogData } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const gameDir = path.resolve(here, '..');
const repoRoot = path.resolve(gameDir, '../..');

async function main() {
  const projectRoot = path.resolve(process.env.OSAYU_PROJECT_ROOT || path.join(repoRoot, 'parsed-data/osayurrequest'));
  fs.mkdirSync(path.join(projectRoot, 'library/stories'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'metadata'), { recursive: true });

  console.log('Syncing catalog and stories into', projectRoot);
  const { indexJson } = await syncCatalogData(projectRoot, undefined, s => {
    if (s.phase === 'metadata') console.log(s.message);
    else console.log(`[${s.phase}] ${s.checked}/${s.targets} ${s.message || ''}`);
  });
  const seed = buildSeedFiles(projectRoot);
  const out = path.join(gameDir, 'seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, gzipSync(Buffer.from(JSON.stringify(seed), 'utf8'), { level: 9 }));
  const sizeMb = (fs.statSync(out).size / 1024 / 1024).toFixed(2);
  console.log('Wrote', out, `${sizeMb} MB`);
  console.log('Stats:', JSON.stringify((indexJson as { stats?: unknown }).stats || {}));
}

main().catch(err => { console.error(err); process.exit(1); });
