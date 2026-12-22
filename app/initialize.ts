import fs, { renameSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { GameInfo } from './module.ts';

interface Seed { version: 1; game: string; files: Record<string, unknown> }

/** Restore missing seed files. Existing downloads and catalogs always win. */
export function initializeGameData(game: GameInfo, root: string): void {
  const seedFile = path.join(game.root, 'seed/catalog.json.gz');
  if (!fs.existsSync(seedFile)) return;
  const index = path.join(root, 'library/index.json');
  const catalog = path.join(root, 'metadata/catalog.json');
  const markerFile = path.join(root, 'metadata/seed-state.json');
  const stat = fs.statSync(seedFile), stamp = stat.size + ':' + Math.trunc(stat.mtimeMs);
  let marker: any = null;
  try { marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { /* First run or old project. */ }
  if (marker?.stamp === stamp && fs.existsSync(index) && fs.existsSync(catalog)) return;
  const seed: Seed = JSON.parse(gunzipSync(fs.readFileSync(seedFile), { maxOutputLength: 128 * 1024 ** 2 }).toString('utf8'));
  if (seed.version !== 1 || seed.game !== game.id || !seed.files) throw new Error('游戏初始目录无效。');
  const exists = fs.existsSync(index) && fs.existsSync(catalog);
  for (const [relative, data] of Object.entries(seed.files)) {
    if (!/^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/.test(relative)) throw new Error('游戏初始目录包含无效路径。');
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { fs.writeFileSync(target, JSON.stringify(data), { flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  if (exists) mergeSeedStories(index, seed.files['library/index.json']);
  const project = path.join(root, 'project.json');
  try { fs.writeFileSync(project, JSON.stringify({ version: 1, id: game.id, adapter: game.id, name: game.name }), { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  fs.mkdirSync(path.dirname(markerFile), { recursive: true });
  fs.writeFileSync(markerFile + '.tmp', JSON.stringify({ version: 1, stamp }));
  renameSync(markerFile + '.tmp', markerFile);
}

/** Add newly seeded story metadata without replacing existing stories or characters. */
function mergeSeedStories(indexFile: string, seedIndex: any): void {
  if (!seedIndex || !Array.isArray(seedIndex.stories) || !seedIndex.stories.length) return;
  let current: any;
  try { current = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { return; }
  if (!current || !Array.isArray(current.characters)) return;
  current.stories = Array.isArray(current.stories) ? current.stories : [];
  const ids = new Set(current.stories.map((story: any) => story.id));
  let changed = false;
  for (const story of seedIndex.stories) if (story && !ids.has(story.id)) { current.stories.push(story); ids.add(story.id); changed = true; }
  for (const seedCharacter of seedIndex.characters || []) {
    const character = current.characters.find((item: any) => item.id === seedCharacter.id);
    if (!character || !Array.isArray(seedCharacter.stories)) continue;
    character.stories = Array.isArray(character.stories) ? character.stories : [];
    for (const id of seedCharacter.stories) if (ids.has(id) && !character.stories.includes(id)) { character.stories.push(id); changed = true; }
    if (character.stories.length && seedCharacter.storyAvailable) character.storyAvailable = true;
  }
  if (!changed) return;
  if (current.stats) current.stats.stories = current.stories.length;
  fs.writeFileSync(indexFile + '.tmp', JSON.stringify(current));
  renameSync(indexFile + '.tmp', indexFile);
}
