import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { collectionScope, RESOLVE_KINDS, spineBundlePath, iconBundlePath } from '../games/stellar_affinity/src/constants.ts';
import { createService, initializeData, restoreSeed } from '../games/stellar_affinity/src/index.ts';

const GAME_ROOT = path.resolve('games/stellar_affinity');
const ORIGIN = 'http://127.0.0.1:8787';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-affinity-test-'));
}

test('stellar_affinity constants and scope validation behave cleanly', () => {
  assert.equal(collectionScope('all'), 'all');
  assert.equal(collectionScope(''), 'all');
  assert.equal(collectionScope('motions'), 'motions');
  assert.throws(() => collectionScope('bogus'));
  assert.equal(spineBundlePath('h00001'), 'data/h00001_skeletondata.ab');
  assert.equal(iconBundlePath('i80001'), 'ui/icon_item_i80.ab');
  for (const k of ['spine', 'npc', 'cg', 'bg', 'icon', 'thumb', 'voice', 'se', 'bgm', 'video']) {
    assert.ok((RESOLVE_KINDS as readonly string[]).includes(k));
  }
});

test('stellar_affinity seed archive and restoreSeed restore full built-in library', () => {
  const seedFile = path.join(GAME_ROOT, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz must exist');
  assert.ok(fs.statSync(seedFile).size < 16 * 1024 * 1024);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(payload.version, 1);
  assert.equal(payload.game, 'stellar_affinity');
  assert.ok(payload.files['library/index.json']);

  const root = tempRoot();
  try {
    assert.equal(restoreSeed(root), true);
    initializeData(root);
    const project = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8'));
    assert.equal(project.adapter, 'stellar_affinity');

    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(lib.characters.length, 28);
    const spineChars = lib.characters.filter((c: any) => c.id !== 'main' && c.id !== 'other' && (c.portraits || []).some((p: any) => p.model));
    assert.ok(spineChars.length >= 20, `expected many spine characters, got ${spineChars.length}`);
    assert.ok(lib.stories.length >= 800, `expected >=800 stories, got ${lib.stories.length}`);
    assert.ok(lib.stories.every((s: any) => s.downloaded === true && s.builtIn === true));

    for (const ch of lib.characters) {
      const phases = new Set((ch.portraits || []).map((p: any) => p.phase));
      assert.equal(phases.size, (ch.portraits || []).length, `duplicate portrait phase on ${ch.id}`);
    }

    // Check built-in stories contain Japanese text, Chinese translation, voice, bg, and R18 adult tags.
    let adultCount = 0;
    let voiceTotal = 0;
    let zhCount = 0;
    for (const s of lib.stories) {
      if (s.adult) adultCount++;
      const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', s.file), 'utf8'));
      assert.ok(Array.isArray(doc.lines) && doc.lines.length > 0);
      for (const l of doc.lines) {
        if (l.voice) voiceTotal++;
        if (l.zh) zhCount++;
      }
    }
    assert.ok(adultCount >= 50, `expected R18 adult stories, got ${adultCount}`);
    assert.ok(voiceTotal > 10000, `expected voiced lines, got ${voiceTotal}`);
    assert.ok(zhCount > 20000, `expected bilingual lines, got ${zhCount}`);

    const cgMap = JSON.parse(fs.readFileSync(path.join(root, 'metadata/cg-map.json'), 'utf8'));
    assert.ok(Object.keys(cgMap).length > 200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stellar_affinity viewer profile helpers produce shell-compatible routes and content', async () => {
  const mod = await import('../games/stellar_affinity/viewer/profile.ts');
  const { canonical, readRoute, routeHash, roleContent, catalogCharacters, readFavorites } = mod.default
    ? { canonical: mod.canonical, readRoute: mod.readRoute, routeHash: mod.routeHash, roleContent: mod.roleContent, catalogCharacters: mod.catalogCharacters, readFavorites: mod.readFavorites }
    : mod;
  assert.equal(canonical('h00001'), 'h00001');
  assert.equal(canonical('main'), 'main');
  assert.equal(canonical('../../etc'), null);
  assert.deepEqual(readRoute('#characters/h00101/presentation'), { tab: 'characters', id: 'h00101', section: 'presentation' });
  assert.deepEqual(readRoute('#characters/h00101/bogus'), { tab: 'characters', id: 'h00101', section: 'presentation' });
  assert.equal(readRoute('#characters/main/presentation').section, 'stories');
  assert.equal(routeHash('characters', 'main'), '#characters/main/stories');
  assert.deepEqual([...readFavorites('["h00001","bad"]')], ['h00001']);

  const root = tempRoot();
  try {
    restoreSeed(root);
    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    const ch = lib.characters.find((c: any) => c.id === 'h00001');
    const rc = roleContent(lib, ch);
    assert.ok(rc.stories.length === ch.storyIds.length);
    assert.ok(rc.stories.length > 10);
    assert.ok(rc.portraits.length > 0 && rc.cg.length > 0 && rc.motions.length > 0);
    assert.ok(Array.isArray(rc.voices) && rc.voices.length > 0);
    assert.equal(catalogCharacters(lib, { query: 'セレア' }).some((c: any) => c.id === 'h00001'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stellar_affinity HTTP service validates origin, kind, collect scopes and serves status/icons', async () => {
  const root = tempRoot();
  try {
    initializeData(root);
    const svc = createService({ root, origin: ORIGIN, fetchResource: async () => new Response('not found', { status: 404 }) });

    assert.equal(await svc.handle(new Request('http://other.test/api/status')), null);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=invalid&u=h00001`)))?.status, 400);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=spine`)))?.status, 500);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ scope: 'bad-scope' }), headers: { 'content-type': 'application/json' } })))?.status, 400);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ ids: ['nonexistent'], scope: 'portraits' }), headers: { 'content-type': 'application/json' } })))?.status, 404);

    const st = await svc.handle(new Request(`${ORIGIN}/api/status`));
    assert.equal(st?.status, 200);
    const stJson = await st!.json();
    assert.ok(stJson.state === 'idle' || stJson.scopes);

    const ic = await svc.handle(new Request(`${ORIGIN}/api/icons`));
    assert.equal(ic?.status, 200);
    const icJson = await ic!.json();
    assert.ok(Object.keys(icJson.icons || icJson.files || {}).length >= 20);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
