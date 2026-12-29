import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildLibraryPlan, runCollect } from '../src/pipeline.ts';
import { GAME_ID } from '../src/config.ts';

export function writeSeed(root: string): void {
  const indexPath = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexPath)) throw new Error('缺少 library/index.json，无法生成 seed。');
  const files: Record<string, unknown> = {};
  files['library/index.json'] = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const catPath = path.join(root, 'metadata', 'catalog.json');
  if (fs.existsSync(catPath)) files['metadata/catalog.json'] = JSON.parse(fs.readFileSync(catPath, 'utf8'));
  const storiesDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const f of fs.readdirSync(storiesDir)) {
      if (f.endsWith('.json')) files[`library/stories/${f}`] = JSON.parse(fs.readFileSync(path.join(storiesDir, f), 'utf8'));
    }
  }
  const payload = { version: 1, game: GAME_ID, files };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  const out = path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, gz);
  console.log(`seed written: ${out} (${(gz.length / 1048576).toFixed(2)} MB)`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const root = path.resolve(process.cwd(), 'parsed-data', GAME_ID);
  fs.mkdirSync(path.join(root, 'library'), { recursive: true });
  if (!args.includes('--no-seed-reset')) {
    const seedState = path.join(root, 'metadata', 'seed-state.json');
    if (fs.existsSync(seedState)) fs.rmSync(seedState);
  }
  if (args.includes('--seed-only')) { writeSeed(root); return; }
  const fresh = args.includes('--fresh');
  const plan = await buildLibraryPlan(root, { fresh });
  console.log(`index built: characters=${plan.index.characters.length} stories=${plan.index.stories.length} skeletons=${plan.index.skeletons.length}`);
  if (!args.includes('--build-only')) {
    const r = await runCollect(root, {
      id: 'all', scope: 'all',
      onStatus: s => {
        if (s.state === 'running' && Number(s.targets) > 0 && Number(s.completedTargets) % 50 === 0) {
          console.log(`[collect] ${s.completedTargets}/${s.totalTargets} failed=${s.failed} phase=${s.phase}`);
        }
      },
    });
    console.log(`collect done: state=${r.state} failed=${r.failed} message=${r.message}`);
  }
  writeSeed(root);
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()) {
  main().catch(err => { console.error(err); process.exit(1); });
}
