import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { syncCatalog } from '../src/catalog-sync.ts';
import { extract } from '../src/extract.ts';
import { readJson } from '../src/source.ts';

const gameRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-seed-'));
const fetchResource = async (url: string, init: any = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(600000) });

async function main() {
  const t0 = Date.now();
  const catalog = await syncCatalog(scratch, { fetchResource, onProgress: s => console.log('catalog', s.phase, s.message || '') });
  const index = await extract(scratch, s => console.log('extract', JSON.stringify(s)));
  const payload = {
    version: 1,
    game: 'edensgrenzex',
    files: {
      'metadata/catalog.json': catalog,
      'metadata/assets.json': readJson(path.join(scratch, 'metadata/assets.json'), {}),
      'library/index.json': index
    }
  };
  const outDir = path.join(gameRoot, 'seed');
  fs.mkdirSync(outDir, { recursive: true });
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  fs.writeFileSync(path.join(outDir, 'catalog.json.gz'), gz);
  console.log(`seed written ${gz.length} bytes in ${((Date.now() - t0) / 1000).toFixed(1)}s`, JSON.stringify(index.stats));
  fs.rmSync(scratch, { recursive: true, force: true });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
