import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { SCOPES, createDiscoveryService, createService, initializeData, restoreSeed } from '../games/fkwr/src/index.ts';
import { canonical, catalogCharacters, readFavorites, readRoute, roleContent, routeHash } from '../games/fkwr/viewer/profile.ts';

const GAME_ROOT = path.resolve('games/fkwr');
const ORIGIN = 'http://127.0.0.1:8787';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fkwr-test-'));
}

test('fkwr seed archive restores 28 heroines, 20 built-in stories and the dynamic model index', () => {
  const seedFile = path.join(GAME_ROOT, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz must exist');
  assert.ok(fs.statSync(seedFile).size < 4 * 1024 * 1024);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(payload.version, 1);
  assert.equal(payload.game, 'fkwr');
  assert.ok(payload.files['library/index.json']);
  assert.ok(payload.files['metadata/assets.json']);

  const root = tempRoot();
  try {
    assert.equal(restoreSeed(root), true);
    initializeData(root);
    const project = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8'));
    assert.equal(project.adapter, 'fkwr');

    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(lib.characters.length, 28);
    assert.equal(lib.stories.length, 20);
    assert.equal(lib.skeletons.length, 20);
    assert.equal(lib.stories.filter((s: any) => s.downloaded === true && s.builtIn === true && s.adult === true).length, 20);
    assert.equal(lib.stats.cg, 58);
    assert.equal(lib.stats.voices, 361);
    assert.equal(lib.stats.lines, 795);

    let lines = 0;
    let soundLines = 0;
    let figureLines = 0;
    for (const ch of lib.characters) {
      assert.ok(ch.portraits.length >= 1, `${ch.id} should have a portrait`);
      if (Number(ch.id) <= 20) assert.ok(ch.voices.length >= 3, `${ch.id} should expose voice clips`);
      else assert.equal(ch.voices.length, 0, `${ch.id} has no CDN voice clips`);
      const n = Number(ch.id);
      if (n <= 20) {
        assert.equal(ch.storyAvailable, true);
        assert.equal(ch.storyIds.length, 1);
        assert.ok(ch.portraits.some((p: any) => p.model === `db-NPC${n}`), `${ch.id} should have a DragonBones portrait`);
        assert.ok(ch.motions.length === 1 && ch.motions[0].animations.includes('daijibiaoqing'));
        const meta = lib.stories.find((story: any) => story.id === ch.storyIds[0]);
        assert.ok(meta?.file, `${ch.id} story metadata missing`);
        const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', meta.file), 'utf8'));
        assert.ok(doc.lines.length > 20, `${ch.id} story too short`);
        for (const line of doc.lines) {
          lines++;
          assert.equal(typeof line.text, 'string');
          assert.equal(typeof line.speaker, 'string');
          assert.ok(line.bg.startsWith('media/bg/'), 'line must reference a bg');
          if (line.figure) figureLines++;
          if (line.sound) soundLines++;
        }
      } else {
        assert.equal(ch.storyAvailable, false);
        assert.equal(ch.storyIds.length, 0);
        assert.equal(ch.motions.length, 0);
        assert.ok(ch.portraits.every((p: any) => !p.model), `${ch.id} has no DragonBones model`);
      }
    }
    assert.equal(lines, 795);
    assert.ok(soundLines > 250, `expected >250 sound lines, got ${soundLines}`);
    assert.ok(figureLines > 150, `expected >150 figure lines, got ${figureLines}`);

    const first = lib.characters.find((c: any) => c.id === '1');
    assert.equal(first.name, 'ミーレス');
    assert.equal(first.portraits.length, 2);
    assert.equal(first.cg.length, 3);
    assert.equal(first.voices.length, 23);
    const story1 = JSON.parse(fs.readFileSync(path.join(root, 'library/stories/story-1.json'), 'utf8'));
    assert.equal(story1.lines.length, 52);
    assert.equal(story1.lines[0].speaker, 'ミーレス');
    assert.equal(story1.lines[0].bg, 'media/bg/buwu_xi.png');
    assert.equal(story1.lines[0].figure, 'media/cg/A1_03.png');
    assert.equal(story1.lines[0].sound, 'media/sound/scene/a1_01.mp3');
    assert.equal(story1.lines[1].figure, 'media/cg/A1_03.png');
    // front_res empty means no figure on that line (CG scenes must hide the standing portrait).
    assert.equal(story1.lines[13].figure, '');
    const story2 = JSON.parse(fs.readFileSync(path.join(root, 'library/stories/story-2.json'), 'utf8'));
    assert.equal(story2.lines[0].figure, '');
    assert.equal(story2.lines[1].figure, 'media/cg/A2_01.png');
    assert.equal(story2.lines[13].figure, '');
    assert.equal(story2.lines[13].bg, 'media/bg/A2_01.png');

    const assets = JSON.parse(fs.readFileSync(path.join(root, 'metadata/assets.json'), 'utf8'));
    assert.equal(Object.keys(assets.files).length, 607);
    for (const logical of ['avatar/NPC1.png', 'icons/100300.png', 'cg/A1_01.png', 'bg/buwu_xi.png', 'dragonbones/NPC1_ske.json', 'dragonbones/NPC1_tex.json', 'dragonbones/NPC1_tex.png', 'sound/expr/a1_01.mp3', 'sound/scene/a1_01.mp3']) {
      assert.ok(Object.hasOwn(assets.files, logical), `assets manifest missing ${logical}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fkwr viewer profile helpers produce shell-compatible routes and content', () => {
  assert.equal(canonical('1'), '1');
  assert.equal(canonical('28'), '28');
  assert.equal(canonical('0'), null);
  assert.equal(canonical('../../etc'), null);
  assert.deepEqual(readRoute('#characters/1/presentation'), { tab: 'characters', id: '1', section: 'presentation' });
  assert.deepEqual(readRoute('#characters/20/bogus'), { tab: 'characters', id: '20', section: 'presentation' });
  assert.equal(routeHash('characters', '1'), '#characters/1/presentation');
  assert.equal(routeHash('characters', '1', 'stories'), '#characters/1/stories');
  assert.deepEqual([...readFavorites('["1","28","bad"]')], ['1', '28']);

  const root = tempRoot();
  try {
    restoreSeed(root);
    const lib = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    const ch = lib.characters.find((c: any) => c.id === '1');
    const rc = roleContent(lib, ch);
    assert.equal(rc.stories.length, 1);
    assert.equal(rc.portraits.length, 2);
    assert.equal(rc.cg.length, 3);
    assert.equal(rc.motions.length, 1);
    assert.equal(rc.voices.length, 23);
    assert.equal(catalogCharacters(lib, { query: 'ミーレス' }).some((c: any) => c.id === '1'), true);
    assert.equal(catalogCharacters(lib, { tab: 'favorites', favorites: new Set(['1']) }).length, 1);

    const extra = lib.characters.find((c: any) => c.id === '21');
    const extraContent = roleContent(lib, extra);
    assert.equal(extraContent.stories.length, 0);
    assert.equal(extraContent.motions.length, 0);
    assert.equal(extraContent.portraits.length, 1);
    assert.equal(extraContent.voices.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fkwr HTTP service validates scopes and reports asset status', async () => {
  const root = tempRoot();
  try {
    initializeData(root);
    const svc = createService({ root, origin: ORIGIN });

    assert.equal(await svc.handle(new Request('http://other.test/api/status')), null);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ scope: 'bad-scope' }), headers: { 'content-type': 'application/json' } })))?.status, 400);
    for (const scope of ['all', 'portraits', 'cg', 'motions', 'stories', 'voices']) {
      assert.ok((SCOPES as readonly string[]).includes(scope));
      const res = await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ id: '1', scope }), headers: { 'content-type': 'application/json' } }));
      assert.equal(res?.status, 200);
    }

    const before = await (await svc.handle(new Request(`${ORIGIN}/api/status`))).json();
    assert.equal(before.state, 'partial');
    assert.equal(before.targets, 607);
    assert.equal(before.failed, 607);

    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'metadata/assets.json'), 'utf8'));
    for (const logical of Object.keys(manifest.files)) {
      const file = path.join(root, 'library/media', logical);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    }
    const after = await (await svc.handle(new Request(`${ORIGIN}/api/status`))).json();
    assert.equal(after.state, 'ready');
    assert.equal(after.targets, 607);
    assert.equal(after.failed, 0);
    const collect = await (await svc.handle(new Request(`${ORIGIN}/api/collect`, { method: 'POST', body: JSON.stringify({ id: '1', scope: 'all' }), headers: { 'content-type': 'application/json' } }))).json();
    assert.equal(collect.state, 'ready');
    assert.deepEqual(collect.roles, ['1']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fkwr discovery pulls the latest config tables and restores missing characters without network media downloads', async (t) => {
  const realRoot = path.resolve('parsed-data/fkwr');
  const configBin = path.join(realRoot, 'state/source/h5_config_ingame.bin');
  const armatureBin = path.join(realRoot, 'state/source/h5_armature_ingame.bin');
  const realMedia = path.join(realRoot, 'library/media');
  if (!fs.existsSync(configBin) || !fs.existsSync(armatureBin) || !fs.existsSync(realMedia)) {
    t.skip('parsed-data/fkwr source bins or media not present');
    return;
  }
  // Keep the temp copy on the repo volume so hardlinked media works without copying 61 MB.
  const root = fs.mkdtempSync(path.join('parsed-data', 'fkwr-test-'));
  try {
    initializeData(root);
    // Hardlink the already-downloaded media so download_assets finds nothing left to fetch.
    const linkTree = (from: string, to: string) => {
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name), dst = path.join(to, entry.name);
        if (entry.isDirectory()) { fs.mkdirSync(dst, { recursive: true }); linkTree(src, dst); }
        else fs.linkSync(src, dst);
      }
    };
    linkTree(realMedia, path.join(root, 'library/media'));
    // Simulate two newly added characters being absent from the local index before discovery.
    const indexFile = path.join(root, 'library/index.json');
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    index.characters = index.characters.filter((c: any) => !['27', '28'].includes(c.id));
    index.stats.characters = index.characters.length;
    fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
    const bins: Record<string, Buffer> = {
      'https://fkwjp-cdn.ingame.jp/Develop/Config/h5_config_ingame.bin': fs.readFileSync(configBin),
      'https://fkwjp-cdn.ingame.jp/Develop/Config/h5_armature_ingame.bin': fs.readFileSync(armatureBin),
    };
    const fetchResource = async (url: string) => {
      const data = bins[url];
      if (!data) return new Response('not found', { status: 404 });
      return new Response(data, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    };
    const discovery = createDiscoveryService({ root, origin: ORIGIN, fetchResource });
    const svc = createService({ root, origin: ORIGIN, fetchResource });
    assert.equal(await discovery.handle(new Request('http://other.test/api/discover', { method: 'POST' })), null);
    const started = await discovery.handle(new Request(`${ORIGIN}/api/discover`, { method: 'POST', body: JSON.stringify({ ids: '' }), headers: { 'content-type': 'application/json' } }));
    assert.equal(started.status, 202);
    const initial = await started.json();
    assert.equal(initial.type, 'catalog');
    assert.equal(initial.state, 'running');

    const deadline = Date.now() + 60000;
    let state: any;
    while (Date.now() < deadline) {
      state = await (await svc.handle(new Request(`${ORIGIN}/api/status`))).json();
      if (state.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.equal(state.type, 'catalog');
    assert.equal(state.state, 'ready');
    assert.equal(state.failed, 0);
    assert.deepEqual([...state.addedIds].sort(), ['27', '28']);
    assert.equal(state.added, 2);
    assert.equal(state.stats.characters, 28);
    assert.equal(state.targetAssets, 607);
    assert.equal(state.missingAssets, 0);
    const updated = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(updated.characters.length, 28);
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/discover`, { method: 'GET' }))), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
