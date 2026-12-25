import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { rebuildLibraryIndex, loadCatalogMeta } from '../src/catalog.ts';

export function writeSeedFromStaging(staging: string): void {
  const meta = loadCatalogMeta(staging)!;
  const idx = rebuildLibraryIndex(staging) as any;
  for (const ch of idx.characters) {
    ch.icon = '';
    ch.cg = [];
    ch.voices = [];
    ch.portraits = (ch.portraits || []).filter((s: any) => s.model);
  }
  for (const sk of idx.skeletons) {
    sk.file = '';
    sk.downloaded = false;
  }
  const files: Record<string, unknown> = {};
  files['metadata/catalog.json'] = {
    version: 1, game: 'siprj', updatedAt: meta.updatedAt,
    characters: meta.characters.map(c => ({ id: c.id, name: c.name, cv: c.cv })),
    stories: meta.stories.map(s => ({ id: s.id, title: s.title, category: s.category, categoryLabel: s.categoryLabel, characters: s.characters })),
  };
  files['metadata/catalog-meta.json'] = meta;
  files['library/index.json'] = idx;

  let rawBytes = 0;
  for (const st of meta.stories) {
    const p = path.join(staging, 'library/stories', `${st.id}.json`);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    rawBytes += Buffer.byteLength(text);
    files[`library/stories/${st.id}.json`] = JSON.parse(text);
  }
  const payload = JSON.stringify({ version: 1, game: 'siprj', files });
  const gz = gzipSync(Buffer.from(payload, 'utf8'), { level: 6 });
  const outDir = path.resolve(import.meta.dirname, '../seed');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'catalog.json.gz');
  fs.writeFileSync(outFile, gz);
  console.log(`Stories ${Object.keys(files).length - 2}, raw ${(rawBytes / 1048576).toFixed(1)} MB`);
  console.log(`Seed written: ${outFile} (${(gz.length / 1048576).toFixed(2)} MB gz)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.dirname, 'repack-seed.ts')) {
  writeSeedFromStaging(process.argv[2] ? path.resolve(process.argv[2]) : path.join(os.tmpdir(), 'siprj-seed-build'));
}
