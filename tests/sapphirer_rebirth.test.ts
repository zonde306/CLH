import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { CocosIndex, decodeUuid, extractSkeletonData, extractStoryAssets, parseAtlasPages } from '../games/sapphirer_rebirth/src/cocos.ts';
import { compileLikeStory, compileStory, storyFileId } from '../games/sapphirer_rebirth/src/story.ts';
import { restoreSeed } from '../games/sapphirer_rebirth/src/index.ts';
import { catalogCharacters, readRoute } from '../games/sapphirer_rebirth/viewer/profile.ts';

test('sapphirer_rebirth cocos uuid & index helpers', () => {
  assert.equal(decodeUuid('0bdgids0FFVoedispUxTQd@6c48a'), '0b76089d-b341-4556-879d-8aca54c5341d');
  const cfg = {
    uuids: ['0bdgids0FFVoedispUxTQd'],
    types: ['cc.JsonAsset', 'cc.AudioClip'],
    paths: { '0': ['data/lang/1/story/c1s5e2l0', 0] },
    versions: { import: [0, 'a1b2c'], native: [0, 'd3e4f'] },
  };
  const index = new CocosIndex(cfg);
  const entry = index.find('data/lang/1/story/c1s5e2l0', 'cc.JsonAsset');
  assert.ok(entry);
  assert.equal(index.importUrl(entry!), 'https://canlancdn.15combo.com/h5_v1/assets/resources/import/0b/0b76089d-b341-4556-879d-8aca54c5341d.a1b2c.json');
  assert.equal(index.nativeUrl(entry!, '.mp3'), 'https://canlancdn.15combo.com/h5_v1/assets/resources/native/0b/0b76089d-b341-4556-879d-8aca54c5341d.d3e4f.mp3');

  const innerAssets = { Conversations: [{ DialogNodes: [] }] };
  assert.deepEqual(extractStoryAssets({ json: JSON.stringify({ data: { Assets: innerAssets } }) }), innerAssets);

  const atlasText = 'Lihui_011.png\nsize: 2048,1024\nformat: RGBA8888\n\n\nLihui_011_2.png\nsize: 1024,1024\n';
  assert.deepEqual(parseAtlasPages(atlasText), ['Lihui_011.png', 'Lihui_011_2.png']);
});

test('sapphirer_rebirth extractSkeletonData decodes cocos serialized SkeletonData', () => {
  // classes[0] = ['sp.SkeletonData', ['_name', '_skeletonJson', '_atlasText', 'textures', 'textureNames']]
  // masks[0] = [0, 1, 2, 3, 4, 5] (class index 0, then field indices 1..5)
  const packed = [
    1,
    ['0bdgids0FFVoedispUxTQd@6c48a'],
    null,
    [['sp.SkeletonData', ['_name', '_skeletonJson', '_atlasText', 'textures', 'textureNames']]],
    [[0, 0, 1, 2, 3, 4]],
    [[0, 'Lihui_011', '{"skeleton":{"spine":"3.3.07"}}', 'Lihui_011.png\n', [0], ['Lihui_011.png']]],
  ];
  const cfg = {
    uuids: ['0bdgids0FFVoedispUxTQd'],
    types: ['cc.Texture2D'],
    paths: { '0': ['hd/armatures/lihuispine/Lihui_011', 0] },
    versions: { import: [], native: [0, '99ab'] },
  };
  const res = extractSkeletonData(packed, new CocosIndex(cfg));
  assert.equal(res.name, 'Lihui_011');
  assert.equal(res.skeleton.skeleton.spine, '3.3.07');
  assert.deepEqual(res.textureNames, ['Lihui_011.png']);
  assert.deepEqual(res.textureUrls, ['https://canlancdn.15combo.com/h5_v1/assets/resources/native/0b/0b76089d-b341-4556-879d-8aca54c5341d.99ab.png']);
});

test('sapphirer_rebirth compileStory handles slots, faces, bg, bgm, voice and branches', () => {
  const heroes = [{ id: '13', heroId: 13, name: 'アルフィン', portraitFile: 'jq_r_013.png' }];
  const voiceCpath = 'voice/jp1/c1s5/c1s5e2l0j002';
  const assets = {
    Actors: [
      { ID: 13, Fields: { Name: 'アルフィン', Pictures: ['jq_r_013.png'], FaceFiles: ['face_013_0.png', 'face_013_2.png'], FacePosX: 519, FacePosY: 110 } },
      { ID: 62, Fields: { Name: 'リファ', Pictures: ['jq_r_062.png'], FaceFiles: ['face_062_1.png'], FacePosX: 500, FacePosY: 115 } },
    ],
    Locations: [{ ID: 4, Fields: { Pictures: ['sc_pt_senlin.jpg'] } }],
    Conversations: [{
      Fields: { Title: 'Act 1 chapter 5', Act: '1', Chapter: '5' },
      DialogNodes: [
        {
          ID: 1, IsRoot: true, OutgoingLinks: [2],
          Fields: { Actor: 0, Dialogue_Text: '舞台の説明テキストです', Left: 13, Right: 62 },
          UserScript: 'DialogLayer:ChangeBg(4,0,0)\nDialogLayer:ChangeBgMusic(3,0)\n',
        },
        {
          ID: 2, IsRoot: false, OutgoingLinks: [4, 5],
          Fields: { Actor: 13, Dialogue_Text: '帝国軍の攻撃が止まったぞ、勝利だ！', Left: 13, Right: 62 },
          UserScript: 'DialogLayer:UseFace(1,13,1,0)\nDialogLayer:ActorFlipMode(3,1)\n',
        },
        {
          ID: 4, IsRoot: false, OutgoingLinks: [],
          Fields: { Actor: 62, Dialogue_Text: '選択A本文のセリフです', Left: 13, Right: 62 },
          UserScript: '',
        },
        {
          ID: 5, IsRoot: false, OutgoingLinks: [],
          Fields: { Actor: 0, Dialogue_Text: '選択B本文の地の文です', Left: 13, Right: 62 },
          UserScript: 'DialogLayer:StopBgMusic()\n',
        },
      ],
    }],
  };
  const res = compileStory('c1s5e2l0', assets, { heroes, voiceSet: new Set([voiceCpath]) })!;
  assert.ok(res);
  const doc = res.doc;
  assert.equal(doc.category, 'main');
  assert.equal(doc.language, 'ja');
  assert.deepEqual(doc.bgs, ['sc_pt_senlin.jpg']);
  assert.deepEqual(doc.voices, [voiceCpath]);
  assert.deepEqual(doc.characters, ['13']);
  assert.equal(doc.character, '13');

  assert.equal(doc.nodes.length, 4);
  const firstSpoken = doc.nodes[1];
  assert.equal(firstSpoken.t, '帝国軍の攻撃が止まったぞ、勝利だ！');
  assert.equal(firstSpoken.s, 'アルフィン');
  assert.equal(firstSpoken.bg, 0);
  assert.equal(firstSpoken.bgm, 3);
  assert.equal(firstSpoken.v, 0);
  // Left slot index 1 has actor 0 (アルフィン), face index 1, and Right slot 3 is flipped
  assert.deepEqual(firstSpoken.slots[1], [0, 1, 0]);
  assert.deepEqual(firstSpoken.slots[3], [1, -1, 1]);
  assert.equal(firstSpoken.sp, 1);
  assert.deepEqual(firstSpoken.next, [2, 3]);
  assert.deepEqual(firstSpoken.c, ['選択A本文のセリフです', '選択B本文の地の文です']);
  assert.equal(doc.nodes[3].bgm, -1, 'StopBgMusic clears persistent BGM');
  assert.ok(doc.nodes[0].slots[1] !== null, 'pure direction line still contributes to ordered doc');
  assert.equal(storyFileId('hero_h011'), 'hero-h011');
});

test('sapphirer_rebirth compileLikeStory chunks long prose with portrait', () => {
  const text = ('彼女は冒険を夢見ていた。\n\n次の段落です。'.repeat(80));
  const res = compileLikeStory({ id: '11', heroId: 11, name: 'ジェミニ', portraitFile: 'jq_r_011.png' }, 'パン職人の物語', text, 50)!;
  assert.ok(res);
  assert.equal(res.doc.nodes[0].s, '');
  assert.ok(res.doc.nodes.length >= 2);
  assert.ok(res.doc.nodes.some(n => n.slots[2]?.[0] === 0));
  assert.equal(res.meta.character, '11');
});

test('sapphirer_rebirth seed and viewer profile helpers are consistent', () => {
  const seedFile = path.resolve('games/sapphirer_rebirth/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed catalog built');
  const seed = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(seed.game, 'sapphirer_rebirth');
  for (const key of Object.keys(seed.files)) {
    assert.match(key, /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/);
  }
  const lib = seed.files['library/index.json'];
  assert.equal(lib.characters.length, 163);
  assert.ok(lib.stories.length >= 1552);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sapp-seed-test-'));
  try {
    const restored = restoreSeed(tmp);
    assert.equal(restored, true);
    assert.ok(fs.existsSync(path.join(tmp, 'library/index.json')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const characters = catalogCharacters(lib);
  assert.equal(characters.length, 163);
  const route = readRoute('#characters/13/stories');
  assert.equal(route.id, '13');
  assert.equal(route.section, 'stories');
});
