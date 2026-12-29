import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { createService } from '../games/conbinibishojor/src/index.ts';
import { SCOPES } from '../games/conbinibishojor/src/config.ts';
import { canonical, catalogCharacters, readFavorites, readRoute, roleContent, routeHash } from '../games/conbinibishojor/viewer/profile.ts';

const GAME_ROOT = path.resolve('games/conbinibishojor');
const ORIGIN = 'http://127.0.0.1:8787';

function loadSeedFiles(): Record<string, any> {
  const file = path.join(GAME_ROOT, 'seed', 'catalog.json.gz');
  assert.ok(fs.existsSync(file), 'seed/catalog.json.gz must exist');
  assert.ok(fs.statSync(file).size < 4 * 1024 * 1024);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(file)).toString('utf8'));
  assert.equal(payload.version, 1);
  assert.equal(payload.game, 'conbinibishojor');
  return payload.files;
}

test('conbinibishojor seed contains complete maps, 52 heroines + overview, and 196 built-in JP stories', () => {
  const files = loadSeedFiles();
  const maps = files['metadata/conbinibishojor-maps.json'];
  const lib = files['library/index.json'];
  assert.ok(maps && lib, 'seed must include maps and library index');

  assert.ok(maps.cabMap && Object.keys(maps.cabMap).length >= 674, 'all bundle CAB names mapped');
  assert.equal(Object.keys(maps.spineUi).length, 202);
  assert.equal(Object.keys(maps.storySpine).length, 122);
  assert.ok(!maps.storySpine['Event260514/Event260514_04.prefab'], 'non-Spine UI Image prefabs excluded');

  assert.equal(lib.characters.length, 53);
  assert.equal(lib.stories.length, 196);
  assert.equal(lib.stories.filter((s: any) => s.adult).length, 77);
  assert.equal(lib.stories.filter((s: any) => !s.adult).length, 119);
  assert.ok(lib.skeletons.length >= 200);

  const storyFiles = Object.keys(files).filter(k => k.startsWith('library/stories/') && k.endsWith('.json'));
  assert.equal(storyFiles.length, 196);

  const stepCount = storyFiles.reduce((acc, rel) => acc + files[rel].steps.length, 0);
  assert.ok(stepCount > 14000, `expected >14000 timeline steps, got ${stepCount}`);

  // All H seKey audio tracks referenced by steps have a local media path.
  const seFiles = new Set<string>();
  for (const rel of storyFiles) {
    for (const st of files[rel].steps) {
      if (st.seFile) seFiles.add(st.seFile);
      assert.ok(typeof st.text === 'string');
      for (const sp of st.spines || []) {
        assert.ok(typeof sp.u === 'string' && sp.u.endsWith('.prefab'));
      }
    }
  }
  assert.equal(seFiles.size, 28);

  // No empty-animation motion cards should remain exposed.
  for (const ch of lib.characters) {
    for (const m of ch.motions || []) {
      assert.ok(Array.isArray(m.animations) && m.animations.length > 0, `${ch.id} motion ${m.label} must list animations`);
    }
  }
});

test('conbinibishojor viewer routing, catalog filtering and roleContent behave', () => {
  const files = loadSeedFiles();
  const lib = files['library/index.json'];

  assert.equal(canonical('c01'), 'c01');
  assert.equal(readFavorites('["c01","bad id!","c01"]').size, 1);

  const all = catalogCharacters(lib, { tab: 'characters', query: 'ルーシー' });
  assert.ok(all.some((c: any) => c.name === 'ルーシー'));
  const favs = catalogCharacters(lib, { tab: 'favorites', favorites: new Set(['c01']) });
  assert.equal(favs.length, 1);
  assert.equal(favs[0].id, 'c01');

  assert.deepEqual(readRoute(routeHash('characters', 'c01', 'stories')), { tab: 'characters', id: 'c01', section: 'stories' });
  assert.equal(readRoute(routeHash('characters', 'main', 'presentation')).section, 'stories');

  const lucy = lib.characters.find((c: any) => c.id === 'c01');
  const content = roleContent(lib, lucy);
  assert.ok(content.portraits.length >= 3, 'Lucy has multiple portrait skins');
  assert.ok(content.voices.length >= 1);
  assert.ok(content.motions.length >= 1);
  assert.ok(content.stories.length >= 1);

  const main = lib.characters.find((c: any) => c.id === 'main');
  const mainContent = roleContent(lib, main);
  assert.equal(mainContent.stories.length, 196);
});

test('conbinibishojor service validates media kinds, scopes and origin without network', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conbini-test-'));
  try {
    const svc = createService({ root, origin: ORIGIN });
    assert.equal(await svc.handle(new Request(`http://localhost/api/status`)), null);

    const badKind = await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=evil&u=x`));
    assert.equal(badKind?.status, 400);

    const badScope = await svc.handle(new Request(`${ORIGIN}/api/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'unknown-scope' }),
    }));
    assert.equal(badScope?.status, 400);

    for (const key of Object.keys(SCOPES)) assert.ok(typeof SCOPES[key as keyof typeof SCOPES] === 'object' || SCOPES[key as keyof typeof SCOPES]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
