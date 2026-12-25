import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseAttrs, extractMacros, extractTweens, compileStory, cleanText } from '../games/techcronoss/src/story.ts';
import { encodeStep, decodeStep, decodeStorySteps } from '../games/techcronoss/src/steps-codec.ts';
import { canonicalId, collectionScope, storyIdFor, buildCatalogFiles } from '../games/techcronoss/src/catalog.ts';
import { filterRuntimeKeys } from '../games/techcronoss/src/addressables.ts';
import { createService } from '../games/techcronoss/src/index.ts';

const MACRO_SUBSCRIPT = `
[Macro Label=セリフ]
  [+TextUI]
  [MaxroText Name=$V1 Voice=$V3 Face=$V2]
[/Macro]
[Tween Label=CX1 X=450 Y=0 Z=-1000]
[Tween Label=A1 Type=A A=1]
`;

const SAMPLE_STORY = `
{Initialize}
  [Character Label=aera Name=アエラ Nickname=星を巡る少女 Path=amaterasu_aya_2025_01_mc Type=Character /]
  [Item Label=bg1 Type=Image2D Path=Novel/Background/bg_rojiura/bg_rojiura_hiru_kumori /]
  [Item Label=ev1 Type=Image2D Path=Novel/Still/ev_test01/ev_test01_01 /]
{/Initialize}
[Title TitleText=第1話 ChapterText=テスト]
[+Unit Label=bg1 /]
[+Sound Path=bgm_adv_0005 /]
[+Maxro Label=セリフ V1=アエラ V2=warau V3=cs_aera_01_01]こんにちは！[/+Maxro]
[+Maxro Label=セリフ2 V1=ライア V3=chc_raia_ori_2025_01_mc_12]もう、何なのよ……[/+Maxro]
[+Maxro Label=セリフのみ V1=（ナレーション） V3=]空気が震えた。[/+Maxro]
[+Unit Label=aera Layer=1 /]
[+Emote Unit=aera Name=warau /]
[+Unit Label=ev1 Layer=2 /]
[+Movie]
  [MoviePath Path=CRIAssets/Novel/Episode/Heroine/movie_test01 /]
[/+Movie]
[+Sound Path=se_scene_0060 /]
[-Unit Label=aera /]
[-Movie /]
`;

test('techcronoss script compiler handles Maxro variants, sprites, stills, movies and sounds', () => {
  const macros = extractMacros(MACRO_SUBSCRIPT);
  const tweens = extractTweens(MACRO_SUBSCRIPT);
  assert.ok(macros['セリフ']);
  assert.equal(tweens['CX1'].X, '450');

  const c = compileStory(SAMPLE_STORY, {
    macros, tweens,
    sounds: { bgm_adv_0005: { type: 'BGM' }, se_scene_0060: { type: 'SE' } },
  });
  const steps = decodeStorySteps(c.steps as any[]);
  const says = steps.filter(s => s.k === 'say');
  assert.equal(says.length, 3);
  assert.equal(says[0].speaker, 'アエラ');
  assert.equal(says[0].voice, 'cs_aera_01_01');
  assert.equal(says[1].voice, 'chc_raia_ori_2025_01_mc_12');
  assert.equal(says[2].speaker, '');
  assert.ok(steps.some(s => s.k === 'bg' && s.v.includes('bg_rojiura_hiru_kumori')));
  assert.ok(steps.some(s => s.k === 'bgm' && s.v === 'bgm_adv_0005'));
  assert.ok(steps.some(s => s.k === 'actor' && s.face === 'em_warau'));
  assert.ok(steps.some(s => s.k === 'out'));
  assert.ok(steps.some(s => s.k === 'ev' && s.v.includes('ev_test01_01')));
  assert.ok(steps.some(s => s.k === 'movie' && s.v.endsWith('movie_test01')));
  assert.ok(c.refs.stills.length >= 1);
  assert.ok(steps.some(s => s.k === 'se' && s.v === 'se_scene_0060'));
  assert.ok(c.refs.voices.includes('cs_aera_01_01'));
  assert.ok(c.refs.stills.length >= 1);
});

test('techcronoss attributes, cleanText and steps codec roundtrip', () => {
  const a = parseAttrs('Label=セリフ V1="名 前" V2=default');
  assert.equal(a.Label, 'セリフ');
  assert.equal(a.V1, '名 前');
  assert.equal(cleanText('　こんにちは世界　'), 'こんにちは世界');

  const steps = [
    { k: 'say', speaker: 'アエラ', text: 'テスト', voice: 'cs_aera_01_01' },
    { k: 'bg', v: 'Novel/Background/bg_x/bg_x' },
    { k: 'actor', slot: 0, unit: 'aera_2025_01_mc', kind: 'st', x: 50, face: 'em_default' },
    { k: 'out', slot: 0 },
    { k: 'bgm', v: 'bgm_adv_0005' },
    { k: 'se', v: 'se_scene_0060' },
    { k: 'ev', v: 'Novel/Still/ev_x/ev_x' },
    { k: 'movie', v: 'CRIAssets/x' },
    { k: 'mspeed', v: 1.5 },
    { k: 'blackout', v: 0.5 },
    { k: 'ui', on: false },
    { k: 'fx', type: 'flash' },
  ];
  const packed = (steps as any[]).map(encodeStep);
  const unpacked = packed.map(decodeStep);
  assert.equal(unpacked.length, steps.length);
  assert.deepEqual(unpacked[0], steps[0]);
  assert.deepEqual(unpacked[2], steps[2]);
  assert.deepEqual(decodeStorySteps(packed as any[]), unpacked);
});

test('techcronoss ids, scopes, runtime key filtering and catalog builder', () => {
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('ch001'), 'ch001');
  assert.equal(canonicalId('../etc'), null);
  assert.equal(collectionScope('cg'), 'cg');
  assert.throws(() => collectionScope('invalid'));
  assert.equal(storyIdFor('Novel/Script/Quest/quest_01_01'), storyIdFor('Novel/Script/Quest/quest_01_01'));

  const runtime = filterRuntimeKeys({
    'Novel/Script/Quest/quest_01_01': ['https://a/ServerData/WebGL/aa/1/quest_01_01.bundle'],
    'ServerApp/StreamingAssets/aa/WebGL/Novel/Script/Quest/quest_01_01.bundle': ['https://a/ServerApp/StreamingAssets/aa/WebGL/x.bundle'],
  });
  assert.ok(runtime['Novel/Script/Quest/quest_01_01']);
  assert.equal(Object.keys(runtime).length, 1);

  const built = buildCatalogFiles({
    keysMap: {
      'Novel/Script/Quest/quest_01_01': ['https://a/ServerData/WebGL/aa/1/q.bundle'],
      'Character/st/st_aera_2025_01_mc/st_aera_2025_01_mc.skel': ['https://a/ServerData/WebGL/aa/1/st.bundle'],
      'Character/ac/ac_aera_2025_01_mc/ac_aera_2025_01_mc.skel': ['https://a/ServerData/WebGL/aa/1/ac.bundle'],
      'CRIAssets/Sound/BGM/bgm_adv_0005': ['https://a/ServerData/WebGL/aa/1/bgm_acb.bundle'],
    },
    scripts: {
      'Novel/script.txt': MACRO_SUBSCRIPT,
      'Novel/Script/Quest/quest_01_01': SAMPLE_STORY,
    },
    soundRows: {
      bgm_adv_0005: { type: 'BGM', sheet: 'BGM', cue: 'bgm_adv_0005', path: 'Sound/BGM/bgm_adv_0005', comment: '' },
    },
  });
  assert.ok(built.stats.stories >= 1);
  const storyFileKey = Object.keys(built.files).find(k => k.startsWith('library/stories/'));
  assert.ok(storyFileKey);
});

test('techcronoss bundled seed unpacks and serves catalog via host API', async () => {
  const seedPath = path.join(__dirname, '../games/techcronoss/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath));
  const raw = gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 128 * 1024 ** 2 });
  assert.ok(raw.length < 128 * 1024 ** 2);
  const seed = JSON.parse(raw.toString('utf8'));
  assert.equal(seed.game, 'techcronoss');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tcx-seed-'));
  try {
    const game = { id: 'techcronoss', name: 'TechCronoss X', label: 'テクロノス', root: path.resolve(__dirname, '../games/techcronoss'), revision: 'test', stylesheet: true };
    const { initializeGameData } = await import('../app/initialize.ts');
    initializeGameData(game as any, root);
    const index = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(index.characters[0].id, 'main');
    assert.ok(index.characters.length >= 90);

    const service = createService({ root, origin: 'http://127.0.0.1:1', fetchResource: async () => new Response('nf', { status: 404 }) });
    const res = await service.handle(new Request('http://127.0.0.1:1/api/status'));
    assert.equal(res?.status, 200);
    const badKind = await service.handle(new Request('http://127.0.0.1:1/api/media-resolve?k=unknown&u=x'));
    assert.equal(badKind?.status, 400);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
