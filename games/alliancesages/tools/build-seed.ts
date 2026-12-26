import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { syncCatalog } from '../src/catalog.ts';
import { getSource, writeJsonAtomic } from '../src/source.ts';
import { closeUnityWorkers } from '../src/unity.ts';

export async function buildSeed(opts: { root?: string; out?: string; skipSync?: boolean } = {}) {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = path.resolve(dir, '../..');
  const root = opts.root || path.join(repoRoot, 'parsed-data', 'alliancesages');
  fs.mkdirSync(path.join(root, 'library', 'stories'), { recursive: true });
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });

  const source = getSource(root, globalThis.fetch.bind(globalThis));
  let summary: Record<string, unknown>;
  if (opts.skipSync) {
    const index = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'metadata/catalog.json'), 'utf8'));
    summary = { characters: index.stats.characters, stories: index.stats.stories, scripts: index.stats.scripts, coveredScripts: index.stats.coveredScripts, version: meta.version };
  } else {
    const result = await syncCatalog(root, source, {
      force: false,
      progress: patch => console.log('[asr seed]', patch.phase || patch),
    });
    summary = result.summary;
  }

  const projectFile = path.join(root, 'project.json');
  if (!fs.existsSync(projectFile)) {
    writeJsonAtomic(projectFile, { version: 1, id: 'alliancesages', adapter: 'alliancesages', name: 'アライアンスセージス R' });
  }

  const files: Record<string, unknown> = {};
  for (const rel of ['metadata/catalog.json', 'metadata/bundles.json', 'library/index.json']) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) files[rel] = JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  const storiesDir = path.join(root, 'library/stories');
  for (const name of fs.readdirSync(storiesDir)) {
    if (!name.endsWith('.json')) continue;
    files[`library/stories/${name}`] = JSON.parse(fs.readFileSync(path.join(storiesDir, name), 'utf8'));
  }

  const raw = Buffer.from(JSON.stringify({ version: 1, game: 'alliancesages', files }));
  if (raw.length > 110 * 1024 * 1024) throw new Error(`种子过大：${raw.length}`);
  const out = opts.out || path.join(dir, 'seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, gzipSync(raw, { level: 9 }));
  console.log(`种子已生成：${out}（${(fs.statSync(out).size / 1048576).toFixed(2)} MiB gz / ${(raw.length / 1048576).toFixed(2)} MiB raw）`);
  console.log('统计：', JSON.stringify(summary));
  return { summary, out };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  buildSeed().then(() => { closeUnityWorkers(); process.exit(0); })
    .catch(err => { console.error(err); closeUnityWorkers(); process.exit(1); });
}
