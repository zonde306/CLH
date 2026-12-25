import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncFullCatalog } from '../src/sync.ts';
import { writeSeedFromStaging } from './repack-seed.ts';

async function main() {
  const staging = path.join(os.tmpdir(), 'siprj-seed-build');
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  console.log('Staging dir:', staging);
  await syncFullCatalog(staging, fetch, { force: true });
  writeSeedFromStaging(staging);
}

main().catch(err => { console.error(err); process.exit(1); });
