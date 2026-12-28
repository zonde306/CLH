import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createService, initializeData, restoreSeed } from '../games/interx/src/index.ts';
import { compileCatalog, cleanStoryText } from '../games/interx/src/catalog.ts';
import { createRemoteSource } from '../games/interx/src/source.ts';
import { unzipEntry } from '../games/interx/src/zip.ts';
import { collectionScope, GAME_ID } from '../games/interx/src/constants.ts';
import { profile, catalogCharacters, readRoute, routeHash, roleContent } from '../games/interx/viewer/profile.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'interx-test-'));
}

test('interx seed bundle is well-formed and complete', () => {
  const seedFile = path.resolve('games/interx/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz exists');
  const seed = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(seed.version, 1);
  assert.equal(seed.game, GAME_ID);
  const index = seed.files['library/index.json'] as { characters: any[]; stories: any[]; skeletons: any[] };
  assert.equal(index.characters.length, 68);
  assert.equal(index.characters.filter(c => String(c.id).startsWith('hero-')).length, 64);
  assert.equal(index.characters.filter(c => String(c.id).startsWith('lord-')).length, 3);
  assert.equal(index.stories.length, 118);
  assert.equal(index.skeletons.length, 103);
  const main = index.characters.find(c => c.id === 'main');
  assert.equal(main.storyIds.length, 99);
  assert.equal(main.voices.length, 113);
  const attacked = index.characters.find(c => c.id === 'hero-1001');
  assert.ok(attacked.motions.some((m: any) => m.kind === 'video' && String(m.video).startsWith('hls:')));
  assert.ok(attacked.motions.some((m: any) => m.kind === 'scene' && m.lines?.length === 3));
  assert.equal(attacked.cg.length, 4);
  assert.equal(index.stories.filter(s => s.category === 'encounter').length, 19);
  assert.equal(index.characters.filter(c => c.id.startsWith('hero-') && c.storyIds?.length).length, 12);
  const assetMap = seed.files['metadata/asset-map.json'] as any;
  assert.equal(Object.keys(assetMap.videos).length, 144);
  assert.ok(assetMap.models.dongzhuo_l && assetMap.models.dongzhuo_l.animations.includes('daiji'));
  assert.ok(assetMap.images['0img/203/203_1_bg200.jpg']);
  for (const s of index.stories) {
    const st = seed.files[`library/${s.file}`] as { dialogList: any[]; title: string; bg: string };
    assert.ok(st && Array.isArray(st.dialogList) && st.dialogList.length > 0, `story ${s.id} bundled`);
    assert.ok(st.bg.startsWith('0img/203/'), `story ${s.id} bg`);
    for (const r of st.dialogList) {
      assert.equal(typeof r.text, 'string');
      assert.ok(!/\[[a-z_]+:[^\]]*\]/.test(r.text), 'rich tags cleaned');
    }
  }
  for (const c of index.characters) {
    const phases = (c.portraits || []).map((p: any) => p.phase);
    assert.equal(new Set(phases).size, phases.length, `unique phases for ${c.id}`);
  }
});

test('fresh dataRoot restores from seed and profile contract works', () => {
  const tmp = tmpDir();
  try {
    assert.equal(restoreSeed(tmp), true);
    initializeData(tmp);
    assert.ok(fs.existsSync(path.join(tmp, 'project.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'library/index.json')));

    const library = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    profile.prepareLibrary(library);
    assert.equal(profile.id, 'interx');
    assert.equal(profile.features.presentation, true);
    assert.equal(profile.rarities.length, 5);
    const all = catalogCharacters(library, {});
    assert.equal(all.length, 68);
    const cai = catalogCharacters(library, { rarity: 'cai' });
    assert.ok(cai.length >= 4 && cai.every((c: any) => c.rarityId === 'cai'));
    const searched = catalogCharacters(library, { query: 'アテナ' });
    assert.ok(searched.some((c: any) => c.id === 'hero-1001'));
    const dyn = catalogCharacters(library, { dynamicOnly: true });
    assert.ok(dyn.length >= 21);
    const lan = catalogCharacters(library, { rarity: 'lan' });
    assert.ok(lan.length > 0, 'lowest rarity mapped');

    const hash = routeHash('characters', 'hero-1001', 'stories');
    assert.deepEqual(readRoute(hash), { tab: 'characters', id: 'hero-1001', section: 'stories' });
    assert.deepEqual(readRoute('#characters/main/presentation'), { tab: 'characters', id: 'main', section: 'stories' });

    const hero = library.characters.find((c: any) => c.id === 'hero-1001');
    const content = roleContent(library, hero);
    assert.ok(content.portraits.length >= 4);
    assert.ok(content.motions.some((m: any) => m.kind === 'scene' && m.lines?.length));
    assert.ok(content.motions.some((m: any) => m.kind === 'video' && m.video));
    assert.ok(content.cg.length === 4);
    assert.equal(content.stories.length, 0);
    const mainContent = roleContent(library, library.characters.find((c: any) => c.id === 'main'));
    assert.ok(mainContent.stories.length === 99);
    assert.ok(mainContent.voices.length === 113);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compileCatalog maps tiny tables, cleans text, and attributes encounter stories', () => {
  const resources = [
    'assets/0img/203/203_1_bg200.jpg', 'assets/0img/203/203_1_bg25.jpg', 'assets/0img/203/203_1_bg7.jpg',
    'assets/0img/role4/test_4.png', 'assets/0img/role5/test_5.png',
    'assets/1bones/role1/test_l_ske.json', 'assets/1bones/role1/test_l_tex.json', 'assets/1bones/role1/test_l_tex.png',
    'assets/1bones/role1/luqie_l_ske.json', 'assets/1bones/role1/luqie_l_tex.json', 'assets/1bones/role1/luqie_l_tex.png',
    'assets/3sound/eft/cv/TUT_1.mp3', 'assets/3sound/bg/snd0.mp3',
  ].map(url => ({ url, type: 'x', name: url }));
  const tables: Record<string, any[]> = {
    hero_list: [{ id: '1', name: 'テスト', pic: 'test', quality: '5', intro: '紹介', intro2: '詳細' }],
    hero_skin: [{ id: '10', hero_id: '1', pic: 'test', initial: '1', background: '203_1_bg200' }],
    story: [
      { id: '1', story_id: '101', npc_name: 'ガイド', npc_pic: 'guider_npc', content: 'タップして{0}を始めましょう[br]二行目', txt_colour: '旅', voice: '' },
      { id: '2', story_id: '10001', npc_name: '', npc_pic: '', content: '目を覚まして', txt_colour: '', voice: 'TUT_1' },
      { id: '3', story_id: '1001', npc_name: 'テスト', npc_pic: 'test_l', content: '侵入者！', txt_colour: '', voice: '' },
    ],
    assassins_role: [{ id: '1', flowers_talk: 'A|B', interaction_talk: 'C', scene_id: '1' }],
    assassins_video: [{ id: '1', role_id: '1', video: '1', sdk: 'mp4_#testcg01', sdk2: 'mp4_#testcg0102', pic: 'test_hyv1', need_intimate: '10' }],
    assassins_scene: [{ id: '1', pic: '203_1_bg7' }],
    lord_skin: [{ id: '1', name: 'ルーチェ', pic: 'test', txt1: '台詞1', voice1: 'TUT_1', txt2: '台詞2', voice2: '' }],
    lord_chapter: [{ id: '1', lord_id: '1', chapter: '1', pic: 'x', sdk: 'mp4_#lordcg01', sdk2: 'mp4_#lordcg0102' }],
  };
  const r = compileCatalog({ tables, defaultRes: { resources }, version: 'test' });
  assert.equal(cleanStoryText('{0}と{1}[br]次', ['甲', '乙']), '甲と乙\n次');
  const hero = r.indexJson.characters.find((c: any) => c.id === 'hero-1');
  assert.ok(hero);
  assert.equal(hero.rarityId, 'hong');
  assert.equal(hero.portraits.length, 2);
  assert.equal(hero.motions.length, 3);
  assert.equal(hero.storyIds.length, 1);
  const main = r.indexJson.characters.find((c: any) => c.id === 'main');
  assert.equal(main.storyIds.length, 2);
  assert.equal(r.stories.s101.dialogList[0].text, 'タップして旅を始めましょう\n二行目');
  assert.equal(r.stories.s101.dialogList[0].model, 'luqie_l');
  assert.equal(r.stories.s10001.dialogList[0].voice, 'TUT_1');
  assert.equal(r.assetMap.videos['hls:testcg0102'].fallbackName, 'testcg01');
  assert.equal(r.indexJson.skeletons.length, 1);
});

test('service API validation and seed restore', async () => {
  const tmp = tmpDir();
  try {
    initializeData(tmp);
    const svc = createService({ root: tmp, origin: 'http://t.test' } as any);
    const badKind = await svc.handle(new Request('http://t.test/api/media-resolve?k=exe&u=x'));
    assert.equal(badKind?.status, 400);
    const missingImg = await svc.handle(new Request('http://t.test/api/media-resolve?k=image&u=no-such-key'));
    assert.equal(missingImg?.status, 404);
    const badScope = await svc.handle(new Request('http://t.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'hero-1001', scope: 'nope' }),
    }));
    assert.equal(badScope?.status, 400);
    assert.throws(() => collectionScope('bogus'));
    assert.equal(collectionScope('ui'), 'all');
    assert.equal(collectionScope('motions'), 'motions');
    const status = await svc.handle(new Request('http://t.test/api/status'));
    assert.equal((await status?.json()).state, 'idle');
    const unknownId = await svc.handle(new Request('http://t.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'hero-999999', scope: 'stories' }),
    }));
    assert.equal(unknownId?.status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZIP parser extracts stored XML entries', () => {
  const xml = '<table name="hero_list"><row><id>1</id></row></table>';
  const name = Buffer.from('data.xml', 'utf8');
  const data = Buffer.from(xml, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
  const localFull = Buffer.concat([local, name, data]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 6); central.writeUInt16LE(20, 4);
  central.writeUInt16LE(0, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralFull = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralFull.length, 12); end.writeUInt32LE(localFull.length, 16);
  const zip = Buffer.concat([localFull, centralFull, end]);
  const entry = unzipEntry(zip);
  assert.equal(entry.data.toString('utf8'), xml);
});

test('live CDN anonymous fetch of default.res.json and data tables works without auth', { timeout: 120_000 }, async () => {
  const remote = createRemoteSource();
  const data = await remote.loadTables(true);
  assert.ok(Array.isArray(data.tables.hero_list) && data.tables.hero_list.length === 64);
  assert.equal(data.tables.story.length, 291);
  assert.equal(data.tables.hero_skin.length, 100);
});
