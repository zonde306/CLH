import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMaps, resolveMedia } from '../src/media.ts';

const gameDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(gameDir, '../../parsed-data/conbinibishojor');
const maps = loadMaps(root);

const jobs: Array<{ kind: string; u: string }> = [];
for (const u of Object.keys(maps.spineUi || {})) jobs.push({ kind: 'portrait', u });
for (const u of Object.keys(maps.storySpine || {})) jobs.push({ kind: 'storySpine', u });

console.log(`[prewarm] total jobs=${jobs.length} portrait=${Object.keys(maps.spineUi || {}).length} storySpine=${Object.keys(maps.storySpine || {}).length}`);
let done = 0, ok = 0, fail = 0;
const errs = new Map<string, number>();
const total = jobs.length;
async function worker(): Promise<void> {
  while (jobs.length) {
    const j = jobs.shift()!;
    try {
      await resolveMedia(root, j.kind, j.u);
      ok++;
    } catch (e) {
      fail++;
      const msg = String((e as Error)?.message || e).slice(0, 120);
      errs.set(msg, (errs.get(msg) || 0) + 1);
    }
    done++;
    if (done % 10 === 0 || done === total) console.log(`[prewarm] progress ${done}/${total} ok=${ok} fail=${fail}`);
  }
}
await Promise.all(Array.from({ length: 6 }, () => worker()));
console.log('[prewarm] FINISHED ok=', ok, 'fail=', fail, 'errors=', JSON.stringify([...errs.entries()]));
