import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { parseCsv } from '../games/soulmaidenr/src/csv.ts';
import {
  cleanText, rowsToSteps, buildCatalog, buildRuntimeIndexFromManifests, type CsvRow,
} from '../games/soulmaidenr/src/catalog.ts';
import { canonicalId, collectionScope } from '../games/soulmaidenr/src/collect.ts';
import { createService, closeUnityWorkers } from '../games/soulmaidenr/src/index.ts';
import { imageRelativePath, audioRelativePath } from '../games/soulmaidenr/src/media.ts';
import { AssetIndex } from '../games/soulmaidenr/src/asset-index.ts';
import { initializeGameData } from '../app/initialize.ts';

test.after(() => closeUnityWorkers());

test('parseCsv handles quoted commas, newlines, escaped quotes and CRLF', () => {
  const csv = 'key,lang_jp,extra\r\n"k1","こんにちは、世界\n2行目","a""b"\r\nk2,foo,bar\r\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lang_jp, 'こんにちは、世界\n2行目');
  assert.equal(rows[0].extra, 'a"b');
  assert.equal(rows[1].key, 'k2');
});

test('cleanText strips tags, expands literal newlines and [NAME]', () => {
  assert.equal(cleanText('[ff0000]あいう[-][NAME]さん\\n次の行'), 'あいう監督者さん\n次の行');
  assert.equal(cleanText('a\r\n\r\n\r\nb   '), 'a\n\nb');
});

test('rowsToSteps maps Japanese localization and slot fields', () => {
  const rows: CsvRow[] = [{
    DialogID: 'D1', CharacterLeft: 'L2D_A', AnimLeft: 'idle', CharacterMiddle: 'heiping',
    CharacterRight: 'SP_B', AnimRight: 'talk', Name: 'name_k', 对话内容: 'text_k',
    Voice: 'v_1', Background: 'bg1', Background_dmm: 'bg1_dmm#H', BGM: 'Story_BG_1',
    Sfx: 'SEXsound_D_01', SfxLoop: '1', Speaker: '1', is_dmm: '1',
  }];
  const steps = rowsToSteps(rows, { name_k: 'ミカ', text_k: 'こんばんは' });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].speaker, 'ミカ');
  assert.equal(steps[0].text, 'こんばんは');
  assert.equal(steps[0].bg, 'bg1_dmm#H');
  assert.deepEqual(steps[0].l, { t: 'L2D_A', a: 'idle' });
  assert.equal(steps[0].m, null);
  assert.deepEqual(steps[0].r, { t: 'SP_B', a: 'talk' });
  assert.equal(steps[0].voice, 'v_1');
  assert.equal(steps[0].sfxLoop, true);
});

test('buildCatalog groups card skins and assigns stories to characters and pseudo groups', () => {
  const idx = new AssetIndex();
  const texts: Record<string, string> = {
    'card_data.csv': [
      'guid,card_name,live2d,live2d_DMM,half_body,card_icon,desc',
      '1018,CD_nm_A,L2D_CaoCao,L2D_H_LuNi#H,CardHalfBody/halfbody_role_caocao,HaDiSi,d1',
      '1092,CD_nm_A,,SP_KaMiLa_SiFu,CardHalfBody/halfbody_role_kamila_urs,kaMiLa_XueSheng,d2',
      '2001,CD_nm_B,,, ,OtherIcon,',
      '3001,,L2D_X,,,,',
    ].join('\n'),
    'DialogEditor.csv': [
      'DialogID,CharacterLeft,AnimLeft,CharacterRight,AnimRight,CharacterMiddle,AnimMiddle,CharacterOthers,AnimOthers,Name,对话内容,Background,BGM,Voice,Sfx,is_dmm',
      'DialogC1,L2D_CaoCao,idle,,,,,,n1,t1,bg1,Story_BG_2,,,1',
      'DialogC2,L2D_CaoCao,idle,,,,,,n1,t2,bg1,Story_BG_2,v1,,1',
      'DialogMain1,,,,,,,,n1,tm,bg2,Story_BG_2,,,1',
      'DialogMain1,,,,,,,,n1,tm2,bg2,Story_BG_2,,,1',
      'DialogBad,,,,,,,,n1,tb,bg2,Story_BG_2,,2',
    ].join('\n'),
    'card_story_config.csv': [
      'card_sid,story_type,dialog_id,title',
      '1018,1,DialogC1#DialogC2,Story1',
    ].join('\n'),
    'DialogSimpleInfo.csv': [
      'DialogID,Title,Name',
      'DialogMain1,TitleMain,',
    ].join('\n'),
    'HeroSoundMap.csv': [],
  };
  // Replace HeroSoundMap with valid header row
  texts['HeroSoundMap.csv'] = 'Key,ResName,Sound,Text\nk1,1018,v_hero1,tv1';
  const lang: Record<string, string> = {
    CD_nm_A: 'テストA', CD_nm_B: 'テストB', n1: '名', t1: '台詞一', t2: '台詞二', tm: '本編台詞',
    d1: 'd1', d2: 'd2', tv1: 'ボイス本文', TitleMain: '第一話',
  };
  const built = buildCatalog(texts, lang, idx);
  const charA = built.library.characters.find(c => c.name === 'テストA');
  assert.ok(charA, 'テストA exists');
  assert.equal(charA.id, '1018');
  assert.ok(charA.motions.length >= 1, 'R18 model collected into motions');
  assert.ok(charA.stories.some(id => id.startsWith('story-1018-1')), 'bond story linked');
  assert.equal(built.library.characters.some(c => c.id === '3001'), false, 'empty card_name skipped');
  const main = built.library.characters.find(c => c.id === 'main');
  assert.ok(main && main.stories.length >= 1, 'main pseudo-character has main story');
  const storyMetas = built.library.stories;
  assert.ok(storyMetas.every(s => s.downloaded && s.complete));
  for (const rel of Object.keys(built.storyFiles)) {
    assert.match(`library/${rel}`, /^library\/stories\/[a-z0-9-]+\.json$/);
  }
});

test('buildRuntimeIndexFromManifests classifies bundles and strips shaders deps', () => {
  const gb = {
    dirs: ['a'],
    bundles: [
      { id: 0, name: 'shaders.ab', size: 10, hash: 'h0', deps: [] },
      { id: 1, name: 'l2dmodel_l2d_test.ab', size: 100, hash: 'h1', deps: [0, 2] },
      { id: 2, name: 'sp_model_a.ab', size: 200, hash: 'h2', deps: [] },
      { id: 3, name: 'audio_story_bgm_01.ab', size: 300, hash: 'h3', deps: [] },
    ],
    assets: [
      { id: 10, dir: 0, name: 'l2d_test.prefab', bundle: 1 },
      { id: 11, dir: 0, name: 'x.skel.bytes', bundle: 2 },
      { id: 12, dir: 0, name: 'x.atlas.txt', bundle: 2 },
      { id: 13, dir: 0, name: 'bg_test.jpg', bundle: 1 },
    ],
  };
  const raw = buildRuntimeIndexFromManifests(gb as never);
  const rows = new Map(raw.bundles.map(b => [b[0], b]));
  assert.equal(rows.get('l2dmodel_l2d_test')?.[3], 'l2d');
  assert.equal(rows.get('sp_model_a')?.[3], 'spine');
  assert.equal(rows.get('audio_story_bgm_01')?.[3], 'audio');
  assert.deepEqual(rows.get('l2dmodel_l2d_test')?.[4], ['sp_model_a']);
  assert.equal(rows.get('l2dmodel_l2d_test')?.[1], 'l2dmodel_l2d_test_h1.ab');
  assert.ok(raw.assets['bg_test.jpg']?.includes('l2dmodel_l2d_test'));
});

test('canonicalId, collectionScope and path helpers behave deterministically', () => {
  assert.equal(canonicalId('all'), 'all');
  assert.equal(canonicalId('1018'), '1018');
  assert.equal(canonicalId('../etc'), null);
  assert.equal(canonicalId(''), null);
  assert.equal(collectionScope('ui'), 'all');
  assert.equal(collectionScope('story-ui'), 'stories');
  assert.equal(collectionScope('unknown-scope'), 'all');

  const imgPath = imageRelativePath({ token: 'x', bundleStem: 'alltexture_x', assetName: 'x.png', ext: '.png' }, 'x');
  assert.ok(imgPath.startsWith('media/cg/') && imgPath.endsWith('.png'));
  assert.ok(audioRelativePath('Dialog_1').startsWith('media/audio/'));
});

test('HTTP service basic endpoints and media-resolve validation', async () => {
  const root = path.resolve(__dirname, '../games/soulmaidenr');
  const svc = createService({ root, origin: 'http://127.0.0.1:8787', fetchResource: fetch });
  const st = await svc.handle(new Request('http://127.0.0.1:8787/api/status'));
  assert.ok(st && st.status === 200);
  const bad = await svc.handle(new Request('http://127.0.0.1:8787/api/media-resolve?k=bad&u=x'));
  assert.ok(bad && bad.status === 400);
  const otherOrigin = await svc.handle(new Request('http://127.0.0.1:9999/api/status'));
  assert.equal(otherOrigin, null);
});

test('seed archive restores cleanly into fresh project root via host initializeGameData', () => {
  const gameRootDir = path.resolve(__dirname, '../games/soulmaidenr');
  const seedBuf = fs.readFileSync(path.join(gameRootDir, 'seed/catalog.json.gz'));
  const seed = JSON.parse(zlib.gunzipSync(seedBuf).toString('utf8')) as { version: number; game: string; files: Record<string, unknown> };
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'soulmaidenr');
  const re = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;
  for (const k of Object.keys(seed.files)) assert.match(k, re);

  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || 'C:/Temp', 'soulr-seed-test-'));
  try {
    initializeGameData({ id: 'soulmaidenr', name: 'SoulMaiden R', label: 's', root: gameRootDir, revision: '1', stylesheet: true }, tmp);
    const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.ok(idx.characters.length >= 60);
    assert.ok(idx.stories.length >= 280);
    assert.ok(fs.existsSync(path.join(tmp, 'metadata/catalog.json')));
    const first = idx.stories[0];
    const sf = JSON.parse(fs.readFileSync(path.join(tmp, 'library', first.file), 'utf8'));
    assert.ok(Array.isArray(sf.steps) && sf.steps.some((s: { text?: string }) => Boolean(s.text)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildRuntimeIndexFromManifests namespaces colliding bundle ids across GameBuild and HGameBuild', () => {
  const gb = {
    dirs: [], assets: [
      { id: 0, dir: 0, name: 'assets/tgameresources/audio/battleaudio/role_kalin_13.ogg', bundle: 0 },
      { id: 1, dir: 0, name: 'assets/tgameresources/l2dmodel/test.prefab', bundle: 1 },
    ],
    bundles: [
      { id: 0, name: 'audio_role_kalin_13.ab', size: 10200, hash: 'aud1', deps: [] },
      { id: 1, name: 'l2dmodel_test.ab', size: 700000, hash: 'l2d1', deps: [0] },
    ],
  };
  const hgb = {
    dirs: [], assets: [
      { id: 0, dir: 0, name: 'assets/tgameresources/h_l2dmodel/l2d_zhao.prefab', bundle: 1 },
    ],
    bundles: [
      { id: 0, name: 'shaders.ab', size: 5000, hash: 'sh0', deps: [] },
      { id: 1, name: 'h_l2dmodel_l2d_zhao.ab', size: 787435, hash: 'hz1', deps: [0] },
    ],
  };
  const idx = buildRuntimeIndexFromManifests(gb as never, hgb as never);
  const rows = new Map(idx.bundles.map(r => [r[0], r]));
  assert.equal(rows.get('l2dmodel_test')?.[1], 'l2dmodel_test_l2d1.ab');
  assert.equal(rows.get('h_l2dmodel_l2d_zhao')?.[1], 'h_l2dmodel_l2d_zhao_hz1.ab');
  assert.deepEqual(rows.get('l2dmodel_test')?.[4], ['audio_role_kalin_13']);
  assert.ok(idx.assets['role_kalin_13.ogg']?.includes('audio_role_kalin_13'));
});
