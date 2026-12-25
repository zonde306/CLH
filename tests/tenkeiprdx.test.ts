import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { decodeSceneBin, encodeSceneBin } from '../games/tenkeiprdx/src/msgpack-lz4.ts';
import { collectorTimelineToCompact, importScenesFromInput } from '../games/tenkeiprdx/src/import-scenes.ts';
import { compileScenesToFrames, expandCompactScene } from '../games/tenkeiprdx/src/scene-codec.ts';
import { compileStoryPayload } from '../games/tenkeiprdx/src/catalog.ts';
import { MediaSource } from '../games/tenkeiprdx/src/source.ts';
import profile, { catalogCharacters, readRoute, roleContent } from '../games/tenkeiprdx/viewer/profile.ts';

const gameRoot = path.resolve(import.meta.dirname, '../games/tenkeiprdx');

function loadSeed(): any {
  const buf = fs.readFileSync(path.join(gameRoot, 'seed/catalog.json.gz'));
  return JSON.parse(gunzipSync(buf, { maxOutputLength: 128 * 1024 ** 2 }).toString('utf8'));
}

test('tenkeiprdx scene bin encode/decode roundtrip and file import', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tkp-test-'));
  try {
    const fakeCompact = ['300101', null, [{ o: 1, t: 'こんにちは\n世界', speaker: 'テスト', cast: [], voice: 'm_300100_001' }], [300101]];
    const expanded = expandCompactScene(fakeCompact);
    const encoded = encodeSceneBin(expanded);
    const decoded = decodeSceneBin(encoded);
    assert.ok(Array.isArray(decoded));

    // Build a minimal root with index/catalog/offlineScenes for ensureStoryFiles
    fs.mkdirSync(path.join(tmp, 'library/stories'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'metadata'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'metadata/catalog.json'),
      JSON.stringify({ builtAt: 1, sceneAssets: {}, itemIndex: {}, voiceAdventure: {}, spineById: {} }),
    );
    fs.writeFileSync(path.join(tmp, 'metadata/offline-scenes.json'), JSON.stringify({}));
    const story = {
      id: 'x1', slug: 's-x1', title: '测试剧情', category: 'event', categoryLabel: '活动',
      character: '', characters: [], cat: 'event', binIds: [String(expanded[0] ?? '300101')],
      downloaded: false, file: '',
    };
    // Find what sid expanded produces so binIds matches
    const sidStr = String((expanded as any)?.[0] || '300101');
    story.binIds = [sidStr];
    fs.writeFileSync(
      path.join(tmp, 'library/index.json'),
      JSON.stringify({ characters: [{ id: 'main', stories: [] }, { id: 'events', stories: [] }], stories: [story], skeletons: [], stats: {} }),
    );

    fs.writeFileSync(path.join(tmp, 'scene_300101.bin'), Buffer.from(encoded));
    const res = importScenesFromInput(tmp, path.join(tmp, 'scene_300101.bin'), false);
    assert.equal(res.scannedFiles, 1);
    assert.equal(res.errors.length, 0);
    assert.equal(res.totalImported, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tenkeiprdx seed catalog integrity and built-in stories', () => {
  const seed = loadSeed();
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'tenkeiprdx');
  const files = seed.files;
  const index = files['library/index.json'];
  const meta = files['metadata/catalog.json'];

  assert.ok(index.characters.length >= 460, `characters=${index.characters.length}`);
  assert.ok(index.stories.length >= 4000, `stories=${index.stories.length}`);
  assert.ok(Object.keys(meta.voiceAdventure).length >= 4000);
  assert.ok(Object.keys(meta.spineById).length >= 1000);
  assert.ok(Object.keys(meta.sceneAssets).length >= 6000);

  const playable = index.stories.filter((s: any) => s.downloaded);
  assert.equal(playable.length, 2963, `playable=${playable.length}`);
  const byCat = (c: string) => index.stories.filter((s: any) => s.downloaded && s.cat === c).length;
  assert.equal(byCat('main'), 1091);
  assert.equal(byCat('event'), 944);
  assert.equal(byCat('char'), 891);
  assert.equal(byCat('special'), 37);

  const builtinScenes = files['metadata/builtin-scenes.json'];
  const officialScenes = files['metadata/offline-scenes.json'];
  assert.ok(builtinScenes && Object.keys(builtinScenes).length === 2370);
  assert.ok(officialScenes && Object.keys(officialScenes).length === 1103);

  // Verify a built-in character story (outside official offline master) compiles frames from builtin-scenes.json.
  const charPlayable = playable.find((s: any) => s.cat === 'char');
  assert.ok(charPlayable && Array.isArray(charPlayable.chain) && charPlayable.chain.length > 0);
  const getScene = (sid: string) => officialScenes[sid] || builtinScenes[sid] || null;
  const payload = compileStoryPayload(
    { id: charPlayable.id, slug: charPlayable.slug, title: charPlayable.title, categoryLabel: charPlayable.categoryLabel, character: charPlayable.character || '', characters: charPlayable.characters || [], binIds: charPlayable.binIds },
    getScene,
    {
      sceneAssets: meta.sceneAssets,
      itemIndex: meta.itemIndex,
      voiceAdventure: meta.voiceAdventure,
      castSpine: (id: number) => (meta.spineById && meta.spineById[String(id)]) || null,
    },
  );
  assert.ok(payload.frames.length > 5);
  assert.ok(payload.frames.some(f => f.voice && f.voiceRel), 'expected built-in voice bundle mapping');

  for (const ch of index.characters) {
    if (ch.portraits?.length) {
      const phases = ch.portraits.map((p: any) => p.phase);
      assert.equal(new Set(phases).size, phases.length, `duplicate portrait phases on ${ch.id}`);
      for (const p of ch.portraits) {
        assert.ok(index.skeletons.some((sk: any) => sk.id === p.model && sk.kind === 'portrait'));
      }
    }
  }
});

test('tenkeiprdx imports collector scene_<id>.json timeline and prefers .bin', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tkp-tl-'));
  try {
    fs.mkdirSync(path.join(tmp, 'library/stories'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'metadata'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'metadata/catalog.json'),
      JSON.stringify({ builtAt: 1, sceneAssets: { bg_adv_01: 'stills_assets_stills/bg1.bundle' }, itemIndex: {}, voiceAdventure: {}, spineById: {} }),
    );
    fs.writeFileSync(path.join(tmp, 'metadata/offline-scenes.json'), JSON.stringify({}));

    const timeline = {
      sceneId: '11000240101',
      count: 2,
      lines: [
        { i: 1, speaker: 'テスト', text: '最初のセリフ', voice: 'm_1', bg: 'bg_adv_01', cast: [31001001], face: 3 },
        { i: 2, speaker: 'ナディラ', text: '2行目', voice: 'm_2', bg: 'bg_adv_01', cast: [31001001, 10002401] },
      ],
      castIds: [31001001, 10002401],
    };
    fs.writeFileSync(path.join(tmp, 'scene_11000240101.json'), JSON.stringify(timeline));

    const storyStub = {
      id: 's11000240101', slug: 's11000240101', title: 'テスト', category: 'event', categoryLabel: '活动剧情',
      character: '', characters: [], cat: 'event', binIds: ['11000240101'], downloaded: false, file: '',
    };
    fs.writeFileSync(
      path.join(tmp, 'library/index.json'),
      JSON.stringify({ characters: [{ id: 'main', stories: [] }], stories: [storyStub], skeletons: [], stats: {} }),
    );

    const cc = collectorTimelineToCompact(timeline);
    assert.equal(cc[0], '11000240101');
    const frames = compileScenesToFrames([{ sid: '11000240101', data: [expandCompactScene(cc)] }], {
      sceneAssets: { bg_adv_01: 'stills_assets_stills/bg1.bundle' },
      itemIndex: {},
      castSpine: id => `spines/${id}.bundle`,
    });
    assert.equal(frames.frames.length, 2);
    assert.equal(frames.frames[0].speaker, 'テスト');
    assert.equal(frames.frames[0].bg.rel, 'stills_assets_stills/bg1.bundle');
    assert.equal(frames.frames[0].cast.length, 1);
    assert.equal(frames.frames[1].cast.length, 2);

    const res = importScenesFromInput(tmp, tmp, false);
    assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
    assert.equal(res.totalImported, 1);
    const hydrated = JSON.parse(fs.readFileSync(path.join(tmp, 'library/stories/s11000240101.json'), 'utf8'));
    assert.equal(hydrated.frames.length, 2);
    assert.equal(hydrated.frames[1].text, '2行目');

    // HAR / log file with SAS links is ignored cleanly by scene tuple importer
    fs.writeFileSync(path.join(tmp, 'trace.har'), JSON.stringify({ log: {} }));
    const res2 = importScenesFromInput(tmp, path.join(tmp, 'trace.har'), false);
    assert.equal(res2.errors.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tenkeiprdx profile roleContent and catalog filters', () => {
  const seed = loadSeed();
  const index = seed.files['library/index.json'];
  const chars = catalogCharacters(index, { tab: 'characters', favorites: new Set(), query: '', availability: 'all' });
  assert.equal(chars.length, index.characters.length);
  const mainOnly = catalogCharacters(index, { tab: 'characters', favorites: new Set(), query: '', availability: 'saved' });
  assert.ok(!mainOnly.some((c: any) => c.id === 'main' || c.id === 'events'));

  const withModels = index.characters.find((c: any) => c.motions?.length && c.portraits?.length);
  assert.ok(withModels, 'expected at least one character with portraits and motions');
  const content = roleContent(index, withModels);
  assert.ok(content.motions.length > 0);
  assert.ok(content.motions.every((m: any) => m.file && m.rel));
  assert.equal(new Set(content.motions.map((m: any) => m.file)).size, content.motions.length);

  const r = readRoute('#characters/10001401/stories');
  assert.deepEqual(r, { tab: 'characters', id: '10001401', section: 'stories' });
  assert.equal(profile.storyEngine(), 'tenkeiprdx');
});

test('tenkeiprdx media-resolve rejects unsafe paths without network calls', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tkp-src-'));
  try {
    let networkCalls = 0;
    const src = new MediaSource(tmp, async () => {
      networkCalls++;
      throw new Error('unexpected network');
    });
    const bad = await src.resolveRequest(new URLSearchParams({ k: 'spine', u: '../../outside.bundle' }));
    assert.equal(bad.status, 404);
    const unknown = await src.resolveRequest(new URLSearchParams({ k: 'evil', u: 'x' }));
    assert.equal(unknown.status, 400);
    assert.equal(networkCalls, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
