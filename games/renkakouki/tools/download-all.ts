import path from 'node:path';
import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { collect, syncCatalogData } from '../src/media.ts';

async function main() {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '../../../parsed-data/renkakouki');
  const scope = process.argv[3] || 'all';
  console.log(`[download-all] root=${root} scope=${scope}`);
  if (scope !== 'existing-only') {
    await syncCatalogData(root, undefined, s => console.log(`[sync] ${s.phase}: ${s.message || ''}`));
  }
  const t0 = Date.now();
  const res = await collect(root, {
    scope: scope === 'existing-only' ? 'all' : scope,
    onProgress: s => {
      if (s.bundleTotal) console.log(`[collect] ${s.phase} bundles ${s.bundleDone}/${s.bundleTotal} failed=${s.failed}`);
      else console.log(`[collect] ${s.phase} checked ${s.checked || 0}/${s.targets} saved=${s.saved} failed=${s.failed}`);
    },
  });
  console.log(`[download-all] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`, JSON.stringify({ ok: res.ok, targets: res.targets, failed: res.failed, images: res.images?.ok, audios: res.audios?.ok }));

  // Pack seed (metadata + library JSON) for fresh installs
  const files: Record<string, unknown> = {};
  const add = (rel: string) => {
    const f = path.join(root, rel);
    if (fs.existsSync(f)) files[rel] = JSON.parse(fs.readFileSync(f, 'utf8'));
  };
  add('metadata/catalog.json');
  add('metadata/asset-map.json');
  add('library/index.json');
  for (const name of fs.readdirSync(path.join(root, 'library', 'stories'))) {
    if (name.endsWith('.json')) add(`library/stories/${name}`);
  }
  const seedFile = path.resolve(__dirname, '../seed/catalog.json.gz');
  fs.mkdirSync(path.dirname(seedFile), { recursive: true });
  fs.writeFileSync(seedFile, gzipSync(Buffer.from(JSON.stringify({ version: 1, game: 'renkakouki', files })), { level: 9 }));
  console.log(`[download-all] wrote seed ${seedFile} (${(fs.statSync(seedFile).size / 1024).toFixed(0)} KiB, ${Object.keys(files).length} files)`);
  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
