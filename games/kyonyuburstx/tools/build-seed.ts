import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { rebuildCatalogFiles } from '../src/collect.ts';
import { closeUnityWorkers } from '../src/unity.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';

const SEED_FILES = [
  'metadata/catalog.json',
  'metadata/groups.json',
  'metadata/bundles.json',
  'metadata/spine-models.json',
  'library/index.json',
];

export async function buildSeed(opts: { root?: string; out?: string } = {}) {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const root = opts.root || path.resolve(dir, '../../parsed-data/kyonyuburstx');
  fs.mkdirSync(path.join(root, 'library'), { recursive: true });

  const result = await rebuildCatalogFiles(root, fetchModuleResource as any, {
    progress: msg => console.log(`[seed] ${msg}`),
  });
  const projectFile = path.join(root, 'project.json');
  if (!fs.existsSync(projectFile)) {
    fs.writeFileSync(projectFile, JSON.stringify({ version: 1, id: 'kyonyuburstx', adapter: 'kyonyuburstx', name: '巨乳ファンタジー バーストX' }));
  }

  const files: Record<string, unknown> = {};
  for (const rel of SEED_FILES) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) files[rel] = JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  const storiesDir = path.join(root, 'library/stories');
  for (const name of fs.readdirSync(storiesDir)) {
    if (!name.endsWith('.json')) continue;
    files[`library/stories/${name}`] = JSON.parse(fs.readFileSync(path.join(storiesDir, name), 'utf8'));
  }

  const raw = Buffer.from(JSON.stringify({ version: 1, game: 'kyonyuburstx', files }));
  if (raw.length > 120 * 1024 * 1024) throw new Error(`种子过大（超过 120MiB）：${raw.length}`);
  const out = opts.out || path.join(dir, 'seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, gzipSync(raw, { level: 9 }));
  console.log(`种子已生成：${out}（${(fs.statSync(out).size / 1048576).toFixed(2)} MiB gz / ${(raw.length / 1048576).toFixed(2)} MiB raw）`);
  console.log('统计：', JSON.stringify(result.stats));
  closeUnityWorkers();
  return { stats: result.stats, out };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  buildSeed().then(() => process.exit(0)).catch(err => { console.error(err); closeUnityWorkers(); process.exit(1); });
}
