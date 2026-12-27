import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { canonicalId, collectionScope, buildStoryJson, buildSpeakerMap } from '../games/oreseka/src/catalog.ts';
import { resolveVoiceTarget, findBgmBundle, SUPPORTED_MEDIA_KINDS } from '../games/oreseka/src/media.ts';
import { createService, closeUnityWorkers } from '../games/oreseka/src/index.ts';

function readSeed(): { version: number; game: string; files: Record<string, any> } {
  const seedPath = path.resolve(__dirname, '../games/oreseka/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath), 'seed/catalog.json.gz must exist');
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(seedPath)).toString('utf8'));
}

test.after(() => closeUnityWorkers());

test('oreseka id/scope validation and voice/bgm bundle mapping', () => {
  assert.equal(canonicalId('c01'), 'c01');
  assert.equal(canonicalId('C08'), 'c08');
  assert.equal(canonicalId('8'), 'c08');
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('c31'), null);
  assert.equal(canonicalId('../etc'), null);
  assert.equal(collectionScope('motions'), 'motions');
  assert.equal(collectionScope('ui'), 'all');
  assert.equal(collectionScope('story-ui'), 'stories');
  assert.throws(() => collectionScope('drop_table'));

  for (const k of ['portrait', 'r18', 'bg', 'bgm', 'voice']) assert.ok(SUPPORTED_MEDIA_KINDS.includes(k));

  const maps = {
    characters: [
      { cnum: 1, charId: 202001, storyVoiceBundle: 'sv_c01.bundle', charVoiceBundle: 'cv_c01.bundle' },
      { cnum: 8, charId: 204008, storyVoiceBundle: 'sv_c08.bundle', charVoiceBundle: 'cv_c08.bundle' },
      { cnum: 9, charId: 201009, storyVoiceBundle: 'sv_c09.bundle', charVoiceBundle: 'cv_c09.bundle' },
    ],
    mainVoiceAllIds: { '101': 'main_ch1_assets_all_abc.bundle' },
    bgmBundleByKey: {} as Record<string, string>,
    bundleNames: [
      'main_ch2_assets_audio-storyvoice_jp_main_201_001.mp3_0123456789abcdef0123456789abcdef.bundle',
      "audio_assets_audio-bgm_bgm_thenorth'ssecretwaltz.mp3_cbf77a8c3336216315b579f57e159dee.bundle",
    ],
  };

  assert.deepEqual(resolveVoiceTarget('Audio-StoryVoice/JP/Character/2010090221/001.mp3', maps), { bundle: 'sv_c09.bundle', container: 'Assets/Arts/Audio/StoryVoice/JP/Character/2010090221/001.mp3' });
  assert.deepEqual(resolveVoiceTarget('Audio-StoryVoice/JP/Main/101/001.mp3', maps), { bundle: 'main_ch1_assets_all_abc.bundle', container: 'Assets/Arts/Audio/StoryVoice/JP/Main/101/001.mp3' });
  assert.equal(resolveVoiceTarget('Audio-StoryVoice/JP/Main/201/001.mp3', maps)?.bundle, maps.bundleNames[0]);
  assert.equal(resolveVoiceTarget('Audio-StoryVoice/JP/Main/201/001.mp3', maps) === null, false);
  assert.equal(resolveVoiceTarget('Assets/Arts/Audio/CharacterVoice/C08/VOICE-CUTIN.mp3', maps)?.bundle, 'cv_c08.bundle');
  assert.equal(resolveVoiceTarget('../../etc/passwd.mp3', maps), null);

  const bgmName = "Audio-BGM/BGM/THE NORTH'S SECRET WALTZ.mp3";
  assert.equal(findBgmBundle(bgmName, maps), maps.bundleNames[1]);
});

test('oreseka story builder maps speakers, R18 main model keys and hero metadata', () => {
  const maps = {
    characters: [
      { charId: 201001, cnum: 1, name: 'レオナ' },
      { charId: 201009, cnum: 9, name: 'ナディア・スターコード' },
      { charId: 201027, cnum: 8, name: '白虎鈴' },
    ],
    bgNames: ['SceneBack_1', 'SceneBack_2'],
    speakerCnum: buildSpeakerMap(
      [{ cnum: 1, name: 'レオナ' }, { cnum: 9, name: 'ナディア・スターコード' }, { cnum: 8, name: '白虎鈴' }],
      { 'リオナ': 10 },
    ),
  };
  assert.equal(maps.speakerCnum['ナディア'], 9);
  assert.equal(maps.speakerCnum['白虎リン'], 8);
  assert.equal(maps.speakerCnum['リオナ'], 1);

  const sj = buildStoryJson({
    storyId: 2010090221,
    category: 'r18',
    title: '遺跡の校正射撃',
    startIndex: 1,
    steps: [
      { name: 'ナディア', text: 'テスト', bgm: 'Audio-BGM/BGM/SUNNY DAYS.mp3', voice: '', moan: '', moanLoop: true, r18: [], hintCnum: 0 },
      { name: 'オレ', text: '行こう', bgm: '', voice: 'Audio-StoryVoice/JP/Character/2010090221/001.mp3', moan: '', moanLoop: true, r18: [{ cnum: 9, pose: 2, variant: 2, anim: 'normal', loop: true }], hintCnum: 0 },
    ],
  }, maps, ['SceneBack_1'], { 9: 'media/cg/thumbnail_c09_01.png' });

  assert.equal(sj.character, 'c09');
  assert.equal(sj.charCnum, 9);
  assert.equal(sj.defaultCg, 'media/cg/thumbnail_c09_01.png');
  assert.equal(sj.steps[0].char, 9);
  assert.equal(sj.steps[1].char, 0);
  assert.equal(sj.steps[1].r18[0].u, '9:2');
});

test('oreseka seed bundles 30 characters, 72 unlocked JP stories and unique portrait phases', () => {
  const seed = readSeed();
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'oreseka');
  for (const key of Object.keys(seed.files)) {
    assert.match(key, /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/);
  }
  const index = seed.files['library/index.json'];
  const chars = index.characters.filter((c: { id: string }) => c.id !== 'main');
  assert.equal(chars.length, 30);
  assert.equal(index.stories.length, 72);
  assert.equal(index.stories.filter((s: { category: string }) => s.category === 'main').length, 44);
  assert.equal(index.stories.filter((s: { category: string }) => s.category === 'r18').length, 28);

  for (const st of index.stories) {
    assert.equal(st.downloaded, true);
    assert.ok(st.file === `stories/${st.id}.json`);
    const body = seed.files[`library/${st.file}`];
    assert.ok(body && Array.isArray(body.steps) && body.steps.length > 5);
  }
  for (const c of chars) {
    const phases = c.portraits.map((p: { phase: string }) => p.phase);
    assert.equal(new Set(phases).size, phases.length);
    assert.equal(c.voices.length, 7);
    assert.ok(seed.files['metadata/oreseka-maps.json']);
  }
});

test('oreseka HTTP service validates media kinds and collect requests', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oreseka-test-'));
  try {
    const svc = createService({ root: tmp, origin: 'http://oreseka.test' } as Parameters<typeof createService>[0]);
    const st = await svc.handle(new Request('http://oreseka.test/api/status'));
    assert.equal(st?.status, 200);
    const badKind = await svc.handle(new Request('http://oreseka.test/api/media-resolve?k=evil&u=1'));
    assert.equal(badKind?.status, 400);
    const badCollect = await svc.handle(new Request('http://oreseka.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '../../bad' }),
    }));
    assert.equal(badCollect?.status, 400);
    assert.equal(await svc.handle(new Request('http://other.test/api/status')), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
