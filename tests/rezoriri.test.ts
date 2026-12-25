import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { cleanText, compileStory } from '../games/rezoriri/src/story.ts';
import { buildCatalog, canonicalId, collectionScope, storyFileId } from '../games/rezoriri/src/catalog.ts';
import { createService } from '../games/rezoriri/src/index.ts';
import profile, { roleContent, readRoute, catalogCharacters } from '../games/rezoriri/viewer/profile.ts';
import { initializeGameData } from '../app/initialize.ts';
import { createRegistry } from '../app/index.ts';

const HERO_GROUP_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <hero_group id="2002" pic_id="2002" pic_order="FBW" name="シンシナティ" full_name="シンシナティ・セブンス" body_x="0" body_y="-48" face_x="12" face_y="-445" weapon_x="-10" weapon_y="-50" />
  <hero_group id="2041" pic_id="2041" pic_order="BFE" name="ルセリア" full_name="ルセリア" body_x="0" body_y="-48" face_x="0" face_y="-445" />
  <hero_group id="100" pic_id="100" pic_order="B" name="主人公" full_name="主人公" />
</root>`;

const HERO_1_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <hero_1 id="1" group="2002" rare="SSR" name="シンシナティ" />
  <hero_1 id="2" group="2041" rare="SR" name="ルセリア" />
</root>`;

const STORY_HERO_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <story_hero id="2002" dialog_id="202101" title="絆1：初めまして" have_hcg="true" serial_no="1" />
  <story_hero id="2041" dialog_id="202901" title="絆1：魔法少女" have_hcg="true" serial_no="1" />
</root>`;

const STAGE_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <stage_site_1 id="10010101" before_dialog="10001" chapter="【序章】1-S" name="抵抗する意思" />
</root>`;

const STORY_NEW_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <story_new order="1" group_func="章節設定"><param>序章</param><param></param><param></param><param></param><param>10001</param></story_new>
</root>`;

const HCG_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <main_page_hcg id="1" hero_group="2002" name="シンシナティシーン1" ani_path="202101/202101" icon="mainset-HCGicon001/202101" />
</root>`;

const SHOW_XML = `<root>
  <dialog_show id="1" show_type="InsertBackground" parameter1="DialogBackground/bg1000901/bg1000902" />
  <dialog_show id="1" show_type="InsertBGM" parameter1="BGM/bedroom_03" parameter3="0.8" />
  <dialog_show id="1" show_type="InsertHeroTemplate" parameter1="11" parameter3="1" parameter4="2002" parameter5="7" parameter6="face01" parameter15="2002" parameter16="0" parameter17="1" parameter18="90001" parameter20="202101/202101001" />
  <dialog_show id="2" show_type="InsertHeroTemplate" parameter3="1" parameter4="2002" parameter6="face04" parameter7="3" parameter15="2002" parameter16="1" parameter18="90002" parameter21="（心の声）" />
  <dialog_show id="3" show_type="InsertDynamicCG" parameter1="202101" parameter2="act1" parameter3="1.2" parameter4="1" />
  <dialog_show id="3" show_type="InsertDialog" parameter2="3" parameter4="90003" />
  <dialog_show id="4" show_type="RemoveDynamiceCG" />
  <dialog_show id="4" show_type="RemoveAllHero" />
  <dialog_show id="4" show_type="Flash" parameter1="#ffffff" parameter3="1" parameter5="60" />
  <dialog_show id="4" show_type="InsertDialog" parameter2="0" parameter4="90004" parameter8="？？？" />
</root>`;

const TEXT_XML = `<root>
  <dialog_text id="90001" text="こんにちは！[USER]" />
  <dialog_text id="90002" text="ドキドキします…" />
  <dialog_text id="90003" text="動き出した。" />
  <dialog_text id="90004" text="やめて！&amp;逃げなきゃ" />
</root>`;

const GROUPS = { '2002': { name: 'シンシナティ', picId: '2002' }, '2041': { name: 'ルセリア', picId: '2041' } };

test('cleanText strips markup, entities and player placeholder', () => {
  assert.equal(cleanText('<color=#f00>こんにちは</color><br/>[USER]！&amp;♥'), 'こんにちは\n主人公！&♥');
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('2021'), '2021');
  assert.equal(canonicalId('../etc'), null);
  assert.equal(collectionScope('weird'), 'all');
  assert.match(storyFileId('202101'), /^[a-z0-9-]+$/);
});

test('compileStory handles portraits, faces, voices, DCG, BGM and speaker overrides', () => {
  const c = compileStory('202101', SHOW_XML, TEXT_XML, GROUPS);
  assert.ok(c.frames.length >= 4);
  const f0 = c.frames[0];
  assert.equal(f0.text, 'こんにちは！主人公');
  assert.equal(f0.speaker, 'シンシナティ');
  assert.equal(f0.voice, '202101/202101001');
  assert.equal(f0.state.bg, 'DialogBackground/bg1000901/bg1000902');
  assert.equal(f0.state.bgm?.tag, 'BGM/bedroom_03');
  assert.equal(f0.state.actors.length, 1);
  assert.equal(f0.state.actors[0].group, '2002');

  // face-only shorthand p5='face04' and speakerType=1 aside
  const aside = c.frames.find(f => f.mode === 'aside');
  assert.ok(aside);
  assert.equal(aside.state.actors[0].expr, 'face04');
  assert.equal(aside.speaker, '（心の声）');

  // Dynamic CG
  const dcgFrame = c.frames.find(f => f.state.dcg);
  assert.ok(dcgFrame);
  assert.equal(dcgFrame.state.dcg!.id, '202101');
  assert.equal(dcgFrame.mode, 'narration');

  const last = c.frames[c.frames.length - 1];
  assert.equal(last.state.dcg, null);
  assert.equal(last.state.actors.length, 0);
  assert.equal(last.speaker, '？？？');
  assert.deepEqual(c.cgIds, ['202101']);
  assert.ok(c.refs.bg.includes('DialogBackground/bg1000901/bg1000902'));
  assert.ok(c.refs.voice.includes('202101/202101001'));
});

test('buildCatalog links characters, stories, HCG motions and voices', () => {
  const manifestNames = [
    'assets-dialogxml-jp-10001', 'assets-dialogxml-jp-202101', 'assets-dialogxml-jp-202901',
    'assets-bundles-hero-pic-2002', 'assets-bundles-hero-pic-2041',
    'assets-bundles-hcg-202101', 'assets-bundles-hcg-202901',
  ];
  const scripts = {
    '10001': { show: SHOW_XML.replace(/202101\/202101001/g, '10001/10001001'), text: TEXT_XML },
    '202101': { show: SHOW_XML, text: TEXT_XML },
    '202901': { show: SHOW_XML.replace(/202101/g, '202101'), text: TEXT_XML },
  };
  const built = buildCatalog({
    xml: { hero_group: HERO_GROUP_XML, hero_1: HERO_1_XML, story_hero: STORY_HERO_XML, stage_site_1: STAGE_XML, story_new: STORY_NEW_XML, main_page_hcg: HCG_XML },
    manifestNames,
    manifestHashes: {},
    manifestDeps: {},
    scripts,
    spineModels: { '202101': { skel: 'media/spine/202101/a.skel', atlas: 'media/spine/202101/a.atlas', animations: ['act1', 'act2'] } },
  });
  assert.ok(built.index.stories.length >= 3);
  const c2002 = built.index.characters.find((c: any) => c.id === '2002');
  assert.ok(c2002, 'シンシナティ character should be indexed');
  assert.equal(c2002.name, 'シンシナティ');
  assert.ok(c2002.stories.length >= 1);
  assert.ok(c2002.voices.length >= 1);
  assert.ok(c2002.motions.some((m: any) => m.cgId === '202101' && m.animations.includes('act2')));

  const rc = roleContent(built.index, c2002);
  assert.equal(rc.motions.length, c2002.motions.length);
  assert.ok(rc.stories.length >= 1);
  assert.equal(rc.voices.length, c2002.voices.length);
  assert.equal(readRoute('#characters/2002/stories').id, '2002');
  assert.equal(readRoute('#characters/2002/stories').section, 'stories');
  assert.equal(typeof profile.Player, 'function');
  const filtered = catalogCharacters(built.index, { query: 'シンシナティ' });
  assert.equal(filtered.length, 1);
});

test('seed catalog restores 264 stories via initializeGameData and serves media-resolve', async () => {
  const dir = path.resolve('games/rezoriri/seed/catalog.json.gz');
  assert.ok(fs.existsSync(dir), 'seed/catalog.json.gz must be built');
  const rawSeed = JSON.parse(gunzipSync(fs.readFileSync(dir)).toString('utf8'));
  assert.equal(rawSeed.game, 'rezoriri');
  assert.equal(Object.keys(rawSeed.files).filter(k => k.startsWith('library/stories/')).length, 264);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rezoriri-test-'));
  try {
    const game = { id: 'rezoriri', name: 'Resonance Lilium', label: 'レゾナンスリリウム', root: path.resolve('games/rezoriri'), revision: 'test', stylesheet: true };
    initializeGameData(game, tmp);
    const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.equal(idx.stories.length, 264);
    assert.ok(idx.characters.length > 100);
    const sample = idx.stories.find((s: any) => s.voiceTotal > 0) || idx.stories[0];
    const story = JSON.parse(fs.readFileSync(path.join(tmp, 'library', sample.file), 'utf8'));
    assert.ok(story.frames.length > 5);
    assert.ok(story.frames.some((f: any) => f.text));

    const reg = createRegistry(path.resolve('games'));
    const info = reg.get('rezoriri');
    assert.ok(info, 'game registry lists rezoriri');
    const svc = createService({ root: tmp, origin: 'http://localhost', fetchResource: async () => new Response('no', { status: 404 }) });
    const badKind = await svc.handle(new Request('http://localhost/api/media-resolve?k=hack&u=x'));
    assert.equal(badKind?.status, 400);
    const status = await svc.handle(new Request('http://localhost/api/status'));
    assert.equal(status?.status, 200);
    const other = await svc.handle(new Request('http://other.test/api/status'));
    assert.equal(other, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
