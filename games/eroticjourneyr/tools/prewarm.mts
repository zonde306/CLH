import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { runCollectNow } from '../src/collect.ts';

const root = path.resolve(process.cwd(), 'parsed-data/eroticjourneyr');
fs.mkdirSync(root, { recursive: true });

let lastLog = Date.now();
const res = await runCollectNow(root, 'all', p => {
  const now = Date.now();
  if (now - lastLog > 2000 || (p.total > 0 && p.done === p.total)) {
    lastLog = now;
    console.log(`[prewarm] ${p.phase} ${p.done}/${p.total} ${p.message}`);
  }
});
console.log('[prewarm] result:', JSON.stringify(res));
if (res.state !== 'ready') process.exit(1);

// Build seed archive from generated JSON metadata/stories
const libDir = path.join(root, 'library');
const indexData = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8'));
const catalogData = JSON.parse(fs.readFileSync(path.join(root, 'metadata/catalog.json'), 'utf8'));
const files: Record<string, unknown> = {
  'metadata/catalog.json': catalogData,
  'library/index.json': indexData,
};
for (const story of indexData.stories) {
  const rel = String(story.file).replace(/\//g, '/');
  const abs = path.join(libDir, rel);
  if (fs.existsSync(abs)) files[`library/${rel}`] = JSON.parse(fs.readFileSync(abs, 'utf8'));
}
const seedDir = path.resolve(process.cwd(), 'games/eroticjourneyr/seed');
fs.mkdirSync(seedDir, { recursive: true });
const gz = gzipSync(Buffer.from(JSON.stringify({ version: 1, game: 'eroticjourneyr', files })), { level: 9 });
fs.writeFileSync(path.join(seedDir, 'catalog.json.gz'), gz);
console.log(`[prewarm] seed written: ${(gz.length / 1024 / 1024).toFixed(2)} MiB, stories=${Object.keys(files).length - 2}`);
