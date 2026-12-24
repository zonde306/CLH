import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { syncCatalog } from '../src/catalog.ts';
import { extractLibrary } from '../src/extract.ts';

const gameRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'koihimetaisen-seed-'));
const warmCache = process.env.KOIHIME_SEED_CACHE || path.join(os.tmpdir(), 'kh_test', 'metadata');
if (fs.existsSync(warmCache)) {
  fs.mkdirSync(path.join(scratch, 'metadata'), { recursive: true });
  for (const entry of ['cocos-config.json', 'master', 'scripts']) {
    const from = path.join(warmCache, entry);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(scratch, 'metadata', entry), { recursive: true });
  }
}
const fetchResource = async (url: string, init: any = {}) => {
  let lastError: any;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    } catch (error) { lastError = error; }
  }
  throw lastError;
};

async function main() {
  const catalog = await syncCatalog(scratch, fetchResource, state => {
    console.log('catalog', state.phase, state.message || '');
  }, { force: false });
  extractLibrary(scratch, () => {});
  const indexFile = JSON.parse(fs.readFileSync(path.join(scratch, 'library/index.json'), 'utf8'));
  const payload = {
    version: 1,
    game: 'koihimetaisen',
    files: {
      'metadata/catalog.json': catalog,
      'library/index.json': indexFile
    }
  };
  const outDir = path.join(gameRoot, 'seed');
  fs.mkdirSync(outDir, { recursive: true });
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  fs.writeFileSync(path.join(outDir, 'catalog.json.gz'), gz);
  console.log('seed written', gz.length, 'bytes;', catalog.characters.length, 'characters,', catalog.stories.length, 'stories');
  console.log('npc characters:', catalog.characters.filter((c: any) => c.kind === 'npc').map((c: any) => `${c.id}:${c.name}`).join(', '));
  fs.rmSync(scratch, { recursive: true, force: true });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
