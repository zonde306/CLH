import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import adapter, { initializeData } from '../games/renkakouki/src/index.ts';
import { parseDefaultPackageManifest, parseRawPackageManifest } from '../games/renkakouki/src/source.ts';
import { decodeLang, decodeTables, parseIntList } from '../games/renkakouki/src/tables.ts';

const GAME_ROOT = path.resolve('games/renkakouki');
const ORIGIN = 'http://127.0.0.1:8787';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'renkakouki-test-'));
}

test('renkakouki adapter and constants expose expected contract', () => {
  assert.equal(typeof adapter.createService, 'function');
  assert.equal(typeof adapter.initializeData, 'function');
  const meta = JSON.parse(fs.readFileSync(path.join(GAME_ROOT, 'game.json'), 'utf8'));
  assert.equal(meta.id, 'renkakouki');
});

test('renkakouki seed archive restores full built-in catalog and 478 story scripts', () => {
  const seedFile = path.join(GAME_ROOT, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz must exist');
  assert.ok(fs.statSync(seedFile).size < 16 * 1024 * 1024);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(payload.game, 'renkakouki');
  assert.ok(payload.files['library/index.json']);

  const root = tempRoot();
  try {
    initializeData(root);
    assert.ok(fs.existsSync(path.join(root, 'library/index.json')), 'index.json restored');
    assert.ok(!fs.existsSync(path.join(root, 'library/index.json.bak')), 'no stray files');

    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(lib.characters.length, 202);
    assert.equal(lib.stories.length, 478);
    assert.equal(lib.stories.filter((s: any) => s.category === 'faction').length, 6);
    assert.equal(lib.stories.filter((s: any) => s.category === 'chapter').length, 13);

    for (const c of lib.characters) {
      assert.ok(c.name, 'character has name');
      const phases = new Set(c.portraits.map((p: any) => p.phase));
      assert.equal(phases.size, c.portraits.length, `duplicate phase on ${c.id}`);
      assert.ok(c.motions.every((m: any) => m.kind === 'video'));
      assert.ok(Array.isArray(c.voices));
    }

    assert.ok(lib.characters.filter((c: any) => c.voices.length > 0).length >= 110);
    const main = lib.characters.find((c: any) => c.id === 'main');
    assert.ok(main.cg.length >= 40);
    assert.equal(main.motions.length, 3);

    let voicedRows = 0;
    let titleCards = 0;
    let jaRows = 0;
    for (const s of lib.stories) {
      const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', s.file), 'utf8'));
      assert.ok(Array.isArray(doc.dialogList) && doc.dialogList.length > 0, `${s.id} has dialogList`);
      assert.ok(doc.media?.images && doc.media?.audio, `${s.id} media map present`);
      for (const r of doc.dialogList) {
        if (r.bg) assert.ok(doc.media.images[r.bg], `bg mapped in ${s.id}`);
        if (r.left) assert.ok(doc.media.images[r.left], `left mapped in ${s.id}`);
        if (r.right) assert.ok(doc.media.images[r.right], `right mapped in ${s.id}`);
        if (r.voice) { assert.ok(doc.media.audio[r.voice], `voice mapped in ${s.id}`); voicedRows++; }
        if (r.titleCard) titleCards++;
        if (/[぀-ヿ]/.test(r.text || '')) jaRows++;
      }
    }
    assert.ok(jaRows >= 1300, `expected >=1300 Japanese lines, got ${jaRows}`);
    assert.ok(titleCards >= 19, `expected faction name cards, got ${titleCards}`);
    assert.ok(voicedRows >= 380, `expected voiced story lines, got ${voicedRows}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renkakouki viewer profile helpers produce shell-compatible routes and content', async () => {
  const mod = await import('../games/renkakouki/viewer/profile.ts');
  assert.deepEqual(mod.readRoute('#characters/hero-12/voices'), { tab: 'characters', id: 'hero-12', section: 'voices' });
  assert.deepEqual(mod.readRoute('#characters/../../etc'), { tab: 'characters', id: null, section: 'presentation' });
  assert.equal(mod.routeHash('characters', 'hero-3', 'stories'), '#characters/hero-3/stories');

  const root = tempRoot();
  try {
    initializeData(root);
    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    const searched = mod.catalogCharacters(lib, { query: '曹操' });
    assert.ok(searched.some((c: any) => c.name.includes('曹操')));
    assert.deepEqual(mod.catalogCharacters(lib, { tab: 'favorites', favorites: new Set(['hero-1']) }).map((c: any) => c.id), ['hero-1']);

    const c1 = lib.characters.find((c: any) => c.id === 'hero-1');
    const content = mod.roleContent(lib, c1);
    assert.equal(content.portraits, c1.portraits);
    assert.ok(content.stories.length >= 5 && content.stories.length === c1.storyIds.length);
    assert.equal(mod.readFavorites('["main","bad"]' as any).has('main'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renkakouki API handlers validate inputs without hitting network', async () => {
  const root = tempRoot();
  try {
    initializeData(root);
    const svc = adapter.createService({ root, origin: ORIGIN, dataRoot: path.dirname(root), config: {} } as any);
    const statusRes = await svc.handle(new Request(`${ORIGIN}/api/status`));
    assert.equal(statusRes.status, 200);

    const badKind = await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=exe&u=x`));
    assert.equal(badKind.status, 400);

    const badAudio = await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=audio&u=__not_a_real_clip__`));
    assert.equal(badAudio.status, 404);

    const badScope = await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ scope: 'nope' }) }));
    assert.equal(badScope.status, 400);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('table wire helpers and parseIntList work on synthetic protobuf', () => {
  // Build tiny protobuf: field 1 key string, field 2 value string
  const key = Buffer.from('SDialog1Content', 'utf8');
  const val = Buffer.from('こんにちは', 'utf8');
  const tag = (fn: number, wt: number) => (fn << 3) | wt;
  const vi = (n: number) => { const a: number[] = []; do { let b = n & 127; n >>>= 7; if (n) b |= 128; a.push(b); } while (n); return Buffer.from(a); };
  const buf = Buffer.concat([
    Buffer.from([tag(1, 2)]), vi(val.length), val,
    Buffer.from([tag(2, 2)]), vi(key.length), key,
  ]);
  assert.deepEqual(decodeLang(buf), { SDialog1Content: 'こんにちは' });
  assert.deepEqual(parseIntList('[1, 2, 3]'), [1, 2, 3]);
  assert.deepEqual(parseIntList([1, 2]), [1, 2]);
  assert.deepEqual(parseIntList(''), []);
  assert.ok(decodeTables(Buffer.alloc(0), new Set(['SysHeroData'])));

  assert.throws(() => parseDefaultPackageManifest(Buffer.from('NOPE')));
  assert.throws(() => parseRawPackageManifest(Buffer.from('NOPE')));
});
