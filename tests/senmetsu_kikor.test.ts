import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { SCOPES, createService, initializeData, restoreSeed } from '../games/senmetsu_kikor/src/index.ts';
import { canonical, catalogCharacters, readFavorites, readRoute, roleContent, routeHash } from '../games/senmetsu_kikor/viewer/profile.ts';

const GAME_ROOT = path.resolve('games/senmetsu_kikor');
const ORIGIN = 'http://127.0.0.1:8787';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'senmetsu-kikor-test-'));
}

test('senmetsu_kikor seed archive restores all 13 built-in stories and voices', () => {
  const seedFile = path.join(GAME_ROOT, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz must exist');
  assert.ok(fs.statSync(seedFile).size < 4 * 1024 * 1024);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(payload.version, 1);
  assert.equal(payload.game, 'senmetsu_kikor');
  assert.ok(payload.files['library/index.json']);
  assert.ok(payload.files['metadata/assets.json']);

  const root = tempRoot();
  try {
    assert.equal(restoreSeed(root), true);
    initializeData(root);
    const project = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8'));
    assert.equal(project.adapter, 'senmetsu_kikor');

    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(lib.characters.length, 14);
    assert.equal(lib.stories.length, 13);
    assert.equal(lib.skeletons.length, 13);
    assert.ok(lib.stories.every((s: any) => s.downloaded === true && s.builtIn === true && s.adult === true));

    const main = lib.characters.find((c: any) => c.id === 'main');
    assert.equal(main.storyIds.length, 13);
    assert.equal(main.cg.length, 7);
    assert.equal(main.motions.length, 9);

    let lines = 0;
    let voices = 0;
    let totalVoices = 0;
    let live2dLines = 0;
    for (const ch of lib.characters.filter((c: any) => c.id !== 'main')) {
      assert.ok(ch.portraits.some((p: any) => p.model), `${ch.id} should have a Live2D portrait`);
      assert.ok(ch.cg.length >= 2, `${ch.id} should have 2 CGs`);
      assert.ok(Array.isArray(ch.voices), `${ch.id} should expose a voice list`);
      const meta = lib.stories.find((story: any) => story.id === ch.storyIds[0]);
      assert.ok(meta?.file, `${ch.id} story metadata missing`);
      const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', meta.file), 'utf8'));
      assert.ok(doc.lines.length > 100, `${ch.id} story too short`);
      for (const line of doc.lines) {
        lines++;
        if (line.voice) voices++;
        if (line.live2d) live2dLines++;
        assert.equal(typeof line.text, 'string');
        assert.equal(typeof line.speaker, 'string');
      }
    }
    for (const ch of lib.characters) totalVoices += (ch.voices || []).length;
    assert.ok(lines > 2000, `expected >2000 lines, got ${lines}`);
    assert.ok(voices > 60, `expected >60 voiced lines, got ${voices}`);
    assert.ok(totalVoices >= 70, `expected >=70 voice clips, got ${totalVoices}`);
    assert.ok(live2dLines > 50, `expected >50 Live2D lines, got ${live2dLines}`);

    const assets = JSON.parse(fs.readFileSync(path.join(root, 'metadata/assets.json'), 'utf8'));
    assert.equal(Object.keys(assets.files).length, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('senmetsu_kikor viewer profile helpers produce shell-compatible routes and content', () => {
  assert.equal(canonical('110001'), '110001');
  assert.equal(canonical('main'), 'main');
  assert.equal(canonical('../../etc'), null);
  assert.deepEqual(readRoute('#characters/110001/presentation'), { tab: 'characters', id: '110001', section: 'presentation' });
  assert.deepEqual(readRoute('#characters/110001/bogus'), { tab: 'characters', id: '110001', section: 'presentation' });
  assert.equal(readRoute('#characters/main/presentation').section, 'presentation');
  assert.equal(routeHash('characters', 'main'), '#characters/main/presentation');
  assert.equal(routeHash('characters', '110001', 'stories'), '#characters/110001/stories');
  assert.deepEqual([...readFavorites('["110001","bad","main"]')], ['110001', 'main']);

  const root = tempRoot();
  try {
    restoreSeed(root);
    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    const ch = lib.characters.find((c: any) => c.id === '110001');
    const rc = roleContent(lib, ch);
    assert.equal(rc.stories.length, 1);
    assert.ok(rc.portraits.length === 2 && rc.cg.length === 2 && rc.motions.length === 1);
    assert.ok(rc.voices.length > 0);
    assert.equal(catalogCharacters(lib, { query: 'ダリア' }).some((c: any) => c.id === '110001'), true);
    assert.equal(catalogCharacters(lib, { tab: 'favorites', favorites: new Set(['110001']) }).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('senmetsu_kikor HTTP service validates scopes and reports asset status', async () => {
  const root = tempRoot();
  try {
    initializeData(root);
    const svc = createService({ root, origin: ORIGIN });

    assert.equal(await svc.handle(new Request('http://other.test/api/status')), null);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ scope: 'bad-scope' }), headers: { 'content-type': 'application/json' } })))?.status, 400);
    for (const scope of ['all', 'portraits', 'cg', 'motions', 'stories', 'voices']) {
      assert.ok((SCOPES as readonly string[]).includes(scope));
      const res = await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ id: '110001', scope }), headers: { 'content-type': 'application/json' } }));
      assert.equal(res?.status, 200);
    }

    const st = await svc.handle(new Request(`${ORIGIN}/api/status`));
    assert.equal(st?.status, 200);
    const json = await st!.json();
    // Temp root has seeded metadata/stories but no downloaded media files.
    assert.equal(json.state, 'partial');
    assert.equal(json.targets, 404);
    assert.equal(json.failed, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
