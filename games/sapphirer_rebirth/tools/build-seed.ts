import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { CocosIndex, extractStoryAssets } from '../src/cocos.ts';
import { assembleLibrary, parseHeroes, parseLikedialog, writeLibraryToDisk } from '../src/catalog.ts';
import { getSource, readJsonFile, writeJsonFile, type FetchFn } from '../src/source.ts';

const SEED_REL_RE = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

export async function buildSeed(opts: { projectRoot?: string; rawDir?: string } = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const gameDir = path.resolve(here, '..');
  const repoRoot = path.resolve(gameDir, '../..');
  const projectRoot = path.resolve(opts.projectRoot || process.env.SAPP_PROJECT_ROOT || path.join(repoRoot, 'parsed-data/sapphirer_rebirth'));
  const rawDir = opts.rawDir || process.env.SAPP_RAW_DIR || '';
  fs.mkdirSync(path.join(projectRoot, 'library/stories'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'metadata'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'cache/raw-stories'), { recursive: true });

  const fetcher: FetchFn = (url, init) => fetch(url, { ...init, signal: init?.signal || AbortSignal.timeout(120000) });
  const source = getSource(projectRoot, fetcher);

  const index: CocosIndex = await source.getIndex(false);
  const mainJs = await source.getMainJs(false);
  const dict = await source.getDictionary(false);

  const heroes = parseHeroes(mainJs, dict, index);
  const likes = parseLikedialog(mainJs, dict);
  if (!heroes.length) throw new Error('未能解析角色数据。');

  const names: string[] = [];
  for (const p of index.byPath.keys()) if (p.startsWith('data/lang/1/story/')) names.push(p.slice('data/lang/1/story/'.length));
  const uniqueNames = Array.from(new Set(names.filter(n => /^[a-z0-9_]{1,64}$/.test(n)))).sort();

  const rawStories: Record<string, unknown> = {};
  let done = 0, fromLocal = 0, fetched = 0, failed = 0;
  const queue = [...uniqueNames];
  async function worker() {
    for (;;) {
      const name = queue.shift();
      if (!name) return;
      const outFile = path.join(projectRoot, 'cache/raw-stories', `${name}.json`);
      const cached = readJsonFile<{ Conversations?: unknown } | null>(outFile, null);
      if (cached?.Conversations) {
        rawStories[name] = cached;
        fromLocal++;
      } else {
        let rawJson: unknown = null;
        if (rawDir) {
          const candidate = path.join(rawDir, `${name}.json`);
          if (fs.existsSync(candidate)) {
            try { rawJson = JSON.parse(fs.readFileSync(candidate, 'utf8')); } catch { rawJson = null; }
          }
        }
        try {
          const assets = rawJson ? extractStoryAssets(rawJson) : await source.getRawStoryAssets(name, false);
          if (!assets?.Conversations) throw new Error('empty assets');
          writeJsonFile(outFile, assets);
          rawStories[name] = assets;
          fetched++;
        } catch {
          failed++;
        }
      }
      done++;
      if (done % 100 === 0 || done === uniqueNames.length) {
        console.log(`[sapp seed] stories ${done}/${uniqueNames.length} (cache ${fromLocal}, localdir/new ${fetched}, failed ${failed})`);
      }
    }
  }
  await Promise.all(Array.from({ length: 14 }, () => worker()));

  const built = assembleLibrary({ heroes, likes, rawStories, index });
  writeLibraryToDisk(projectRoot, built, { overwriteStories: true });

  // project.json for local default data project
  const projectJsonFile = path.join(projectRoot, 'project.json');
  if (!fs.existsSync(projectJsonFile)) {
    writeAtomicFileSync(projectJsonFile, JSON.stringify({ version: 1, id: 'sapphirer_rebirth', adapter: 'sapphirer_rebirth', name: 'サファイアスフィアR', createdAt: new Date().toISOString() }, null, 2));
  }

  const files: Record<string, unknown> = {
    'metadata/catalog.json': built.catalogJson,
    'library/index.json': built.indexJson,
  };
  for (const [rel, data] of Object.entries(built.storyFiles)) {
    const target = `library/${rel}`;
    if (!SEED_REL_RE.test(target)) throw new Error(`Invalid seed story path: ${target}`);
    files[target] = data;
  }

  const seedPayload = { version: 1 as const, game: 'sapphirer_rebirth', files };
  const raw = Buffer.from(JSON.stringify(seedPayload), 'utf8');
  const gz = gzipSync(raw, { level: 9 });
  fs.mkdirSync(path.join(gameDir, 'seed'), { recursive: true });
  const outFile = path.join(gameDir, 'seed/catalog.json.gz');
  writeAtomicFileSync(outFile, gz);

  console.log(`[sapp seed] wrote ${outFile}: gz ${(gz.length / 1024 / 1024).toFixed(2)} MB, raw ${(raw.length / 1024 / 1024).toFixed(2)} MB`);
  console.log(`[sapp seed] stats:`, JSON.stringify((built.indexJson as { stats: unknown }).stats), `failedRaw=${failed}`);
  return { outFile, stats: (built.indexJson as { stats: unknown }).stats, failed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildSeed().catch(err => { console.error(err); process.exit(1); });
}
