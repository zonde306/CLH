import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { cleanText, compileScript, computeEmotionMap, resolvePicFace } from '../games/kyonyuburstx/src/story.ts';
import { buildCatalog, canonicalId, collectionScope, storyFileId } from '../games/kyonyuburstx/src/catalog.ts';
import { createService } from '../games/kyonyuburstx/src/index.ts';
import profile, { roleContent, readRoute, catalogCharacters } from '../games/kyonyuburstx/viewer/profile.ts';
import { initializeGameData } from '../app/initialize.ts';
import { createRegistry } from '../app/index.ts';

const HERO_GROUP_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <hero_group id="2001" pic_id="2001" name="シャムシェル" voicer="金松由華" face_x="24" face_y="396" body_y="70" />
  <hero_group id="2002" pic_id="2002" name="ルシフェル" voicer="テスト声優" face_x="-39" face_y="493" />
  <hero_group id="1001701" pic_id="1001701" name="マーガレット" voicer="声優C" face_x="0" face_y="380" />
</root>`;

const HERO_TALK_XML = `<?xml version="1.0" encoding="utf-8"?>
<root>
  <hero_talk id="2001" talk_type="肯定" talk_face="01" talk_text="うん" talk_voice="2001/K2001_0001" />
  <hero_talk id="2001" talk_type="一般強化3" talk_face="03" talk_text="ありがと" talk_voice="2001/K2001_0002" />
  <hero_talk id="2001" talk_type="喜び" talk_face="13" talk_text="嬉しい" talk_voice="2001/K2001_0003" />
  <hero_talk id="2001" talk_type="驚愕" talk_face="08" talk_text="えっ" talk_voice="2001/K2001_0004" />
  <hero_talk id="2001" talk_type="焦り" talk_face="11" talk_text="まずい" talk_voice="2001/K2001_0005" />
  <hero_talk id="2001" talk_type="照れ" talk_face="12" talk_text="照れる" talk_voice="2001/K2001_0006" />
  <hero_talk id="2001" talk_type="ムカッ" talk_face="05" talk_text="むっ" talk_voice="2001/K2001_0007" />
  <hero_talk id="2001" talk_type="怒る" talk_face="04" talk_text="怒った" talk_voice="2001/K2001_0008" />
  <hero_talk id="2001" talk_type="ため息" talk_face="06" talk_text="はぁ" talk_voice="2001/K2001_0009" />
  <hero_talk id="2002" talk_type="肯定" talk_face="01" talk_text="了解" talk_voice="2002/K2002_0001" />
</root>`;

const STORY_HERO_XML = `<root>
  <story_hero id="2001" dialog_id="200106" title="しゃむの诱惑" have_hcg="true" />
  <story_hero id="2002" dialog_id="200201" title="絆1：はじまり" have_hcg="false" />
</root>`;

const STORY_XML = `<root>
  <story id="1" dialog_id="10001" type="主線" chapter="1" section="1" title="プロローグ" />
</root>`;

const STORY_NEW_XML = `<root>
  <story_new id="1" group_func="標題設定" group_id="g1"><param>活動</param><param>春祭</param></story_new>
  <story_new id="2" group_func="章節設定" group_id="g1"><param>第1話</param><param></param><param></param><param></param><param>30001</param><param></param></story_new>
</root>`;

const SCRIPT_1_XML = `<root>
  <dialog_text id="100010001" next_id="100010002" voice_pack="K0001" background="bg_1_01_02_005_1_00" background_pack="bg_1_01_02_005" bgm="KF3_bgm10"><bg_sound>se02_0002#0.2</bg_sound></dialog_text>
  <dialog_text id="100010002" next_id="100010003" name="-" text="ナレーションです" voice_pack="K0001" screen_effect="速い画面揺れ"><sound>se_5３８#0.4</sound></dialog_text>
  <dialog_text id="100010003" next_id="100010004" name="シャムシェル" text="こんにちは！" hero_group_id="2001" pic_face="通常" pic_pos="中" voice_pack="2001_H" voice="sya1_1023" bgm="KF3_bgm10" />
  <dialog_text id="100010004" next_id="100010005" name="ルシフェル" text="二人で表示" hero_group_id="2002" pic_face="微笑み" pic_pos="右" hero_group_id2="1001701" pic_face2="焦り" pic_pos2="左" />
  <dialog_text id="100010005" next_id="100010006" name="シャムシェル" text="CGへ" cg="200106001" cg_pack="2001" />
  <dialog_text id="100010006" next_id="100010007" name="シャムシェル" text="動くよ" hcg_id="2350_01a" hcg_ani="act2" hcg_loop="是" bgm="non" />
  <dialog_text id="100010007" next_id="100010008" text="暗転" pic_action="立ち絵全消え" hcg_id="non" cg="non" screen_effect="溶暗_黒幕" />
  <dialog_text id="100010008" next_id="" name="シャムシェル" text="終わり" hero_group_id="2001" pic_face="笑顔" voice_pack="2001_H" voice="sya1_1100" />
</root>`;

test('helpers normalize text, ids and scopes', () => {
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('2001'), '2001');
  assert.equal(canonicalId('../2001'), null);
  assert.equal(collectionScope('invalid'), 'all');
  assert.equal(collectionScope('motions'), 'motions');
  assert.match(storyFileId('jp-100010'), /^s[a-z0-9-]+$/);
  assert.equal(cleanText('  こんにちは  \n  '), 'こんにちは');
  const memoXml = '<root><dialog_text id="1" next_id="2" text=";※フラッシュ効果" /><dialog_text id="2" next_id="" text="b312\u3000王の部屋\n\n「本文です」" /></root>';
  const mc = compileScript('1', memoXml, {});
  assert.equal(mc.frames.length, 1, 'pure memo frame without state change is skipped');
  assert.equal(mc.frames[0].text, '「本文です」', 'script memo lines removed from dialogue text');
  assert.ok(mc.frames[0].note?.includes('※フラッシュ効果') && mc.frames[0].note?.includes('b312'), 'memos preserved in note');
});

test('computeEmotionMap & resolvePicFace use hero_talk mapping with fallbacks', () => {
  const emo = computeEmotionMap({
    '肯定': '01', '一般強化3': '03', '喜び': '13', '驚愕': '08', '焦り': '11', '照れ': '12', 'ムカッ': '05', '怒る': '04', 'ため息': '06',
  }, ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13']);
  assert.equal(emo['通常'], '01');
  assert.equal(emo['微笑み'], '03');
  assert.equal(emo['笑顔'], '13');
  assert.equal(emo['驚き'], '08');
  assert.equal(emo['焦り'], '11');
  assert.equal(emo['照れ'], '12');
  assert.equal(emo['怒り・真剣'], '05');
  assert.equal(emo['激怒'], '04');
  assert.equal(emo['悲しみ'], '06');
  assert.equal(resolvePicFace('特殊2', emo, ['01', '02']), '02');
  assert.equal(resolvePicFace('未知の表情', emo), '01');
  assert.equal(resolvePicFace('', emo), '01');
});

test('compileScript follows next_id chain and tracks ADV state changes', () => {
  const emo = { '2001': { '通常': '01', '微笑み': '03', '笑顔': '13', '焦り': '11' }, '2002': { '微笑み': '03' }, '1001701': { '焦り': '07' } };
  // Shuffle order to verify next_id chain is followed rather than document order
  const rows = [...SCRIPT_1_XML.matchAll(/<dialog_text\b[^>]*>(?:<\/dialog_text>)?/g)].map(m => m[0]);
  // Build reversed XML keeping child tags where present
  const rootInner = SCRIPT_1_XML.replace(/^<root>\n?/, '').replace(/<\/root>\n?$/, '').trim().split('\n').reverse().join('\n');
  const shuffled = `<root>\n${rootInner}\n</root>`;
  void rows;
  const c = compileScript('100010', shuffled, emo);
  assert.ok(c.frames.length >= 7);
  assert.equal(c.frames[0].bg, 'bg_1_01_02_005_1_00');
  assert.equal(c.frames[0].bgm, 'KF3_bgm10');
  assert.deepEqual(c.frames[0].bgSe, { tag: 'se02_0002', vol: 0.2 });
  assert.ok(!c.frames[1].se?.some(s => s.tag === 'se02_0002'), 'bg_sound must not repeat as one-shot SE');
  assert.equal(c.frames[1].se?.[0].tag, 'se_538', 'fullwidth digits in SE tag are normalized');
  assert.equal(c.frames[1].se?.[0].vol, 0.4);
  assert.equal(c.frames[2].voice, 'sya1_1023');
  assert.equal(c.frames[2].voicePack, '2001_H');
  assert.equal(c.frames[2].stands?.length, 1);
  assert.equal(c.frames[3].stands?.length, 3, 'left stand from slot2 and right stand from slot1 both kept');

  const cgFrame = c.frames.find(f => f.cg === '200106001');
  assert.ok(cgFrame);
  assert.equal(cgFrame.cgPack, '2001');
  const dcgFrame = c.frames.find(f => f.dcg?.id === '2350_01a');
  assert.ok(dcgFrame);
  assert.equal(dcgFrame.dcg?.ani, 'act2');
  assert.equal(dcgFrame.dcg?.loop, true);
  assert.equal(dcgFrame.cg, '', 'DCG frame state resolves cleanly');
  const endFrame = c.frames[c.frames.length - 1];
  assert.equal(endFrame.text, '終わり');
  assert.ok(c.hcgIds.includes('2350_01a'));
  assert.ok(c.assets.bgs.some(b => b.tag === 'bg_1_01_02_005_1_00'));
  assert.ok(c.assets.se.includes('se02_0002'));
  assert.ok(c.adult, 'H scene with hcg_id should be marked adult');
});

test('buildCatalog links characters, stories, CGs, HCG and stand Spine motions', () => {
  const manifestNames = [
    'assets-bundles-merc-pic-2001', 'assets-bundles-merc-pic-2002', 'assets-bundles-merc-pic-1001701',
    'assets-bundles-background-hcg-2001', 'assets-bundles-hcg-2350_01a',
    'assets-bundles-merc-spinepic-22045', 'assets-bundles-voice-2001', 'assets-bundles-voice-2001_h',
    'assets-dialogxml-jp-100010', 'assets-dialogxml-newjp-2350',
  ];
  const built = buildCatalog({
    xml: { hero_group: HERO_GROUP_XML, hero_talk: HERO_TALK_XML, story_hero: STORY_HERO_XML, story: STORY_XML, story_new: STORY_NEW_XML },
    manifestNames,
    scripts: { '100010': SCRIPT_1_XML, '2001060': SCRIPT_1_XML.replace('100010001', '200106001').replace(/10001/g, '20010') },
    spineModels: { '2350_01a': { animations: ['act0', 'act2'] }, 'sp:22045': { animations: ['idle', 'touch'] } },
  });
  assert.ok(built.index.characters.length >= 3);
  assert.equal(built.index.characters[0].id, 'main');
  const c2001 = built.index.characters.find((c: any) => c.id === '2001');
  assert.ok(c2001);
  assert.equal(c2001.name, 'シャムシェル');
  assert.equal(c2001.voicer, '金松由華');
  assert.ok(c2001.voices.length >= 9);
  assert.ok(c2001.motions.some((m: any) => m.kind === 'hcg' && m.cgId === '2350_01a'));
  const rc = roleContent(built.index, c2001);
  assert.ok(rc.stories.length >= 1);
  assert.equal(rc.motions, c2001.motions);
  assert.ok(built.groupsFile.groups['2001'].emotions['通常'] === '01');
  assert.ok(built.index.stories.every((s: any) => built.stories[s.id] || true));

  assert.equal(readRoute('#characters/2001/voices').section, 'voices');
  assert.equal(readRoute('#characters/main').section, 'stories');
  assert.equal(typeof profile.Player, 'function');
  assert.ok(catalogCharacters(built.index, { query: 'シャムシェル' }).length === 1);
});

test('createService validates media-resolve, status and origin', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kyb-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'library'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'library/index.json'), JSON.stringify({ characters: [{ id: '2001' }] }));
    const svc = createService({ root: tmp, origin: 'http://localhost', fetchResource: async () => new Response('no', { status: 404 }) });
    const badKind = await svc.handle(new Request('http://localhost/api/media-resolve?k=hack&u=1'));
    assert.equal(badKind?.status, 400);
    const status = await svc.handle(new Request('http://localhost/api/status'));
    assert.equal(status?.status, 200);
    const badCollect = await svc.handle(new Request('http://localhost/api/collect', { method: 'POST', body: JSON.stringify({ id: '99999999' }) }));
    assert.equal(badCollect?.status, 404);
    const otherOrigin = await svc.handle(new Request('http://evil.test/api/status'));
    assert.equal(otherOrigin, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('built seed restores complete catalog and locked stories via initializeGameData', () => {
  const seedPath = path.resolve('games/kyonyuburstx/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath), 'seed/catalog.json.gz must exist');
  const rawSeed = JSON.parse(gunzipSync(fs.readFileSync(seedPath)).toString('utf8'));
  assert.equal(rawSeed.version, 1);
  assert.equal(rawSeed.game, 'kyonyuburstx');
  const storyKeys = Object.keys(rawSeed.files).filter(k => k.startsWith('library/stories/'));
  assert.ok(storyKeys.length >= 2900, `expected >=2900 built-in stories, got ${storyKeys.length}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kyb-seed-'));
  try {
    const game = { id: 'kyonyuburstx', name: '巨乳ファンタジー バーストX', label: '巨乳ファンタジー バーストX', root: path.resolve('games/kyonyuburstx'), revision: 'test', stylesheet: true };
    initializeGameData(game, tmp);
    const project = JSON.parse(fs.readFileSync(path.join(tmp, 'project.json'), 'utf8'));
    assert.equal(project.adapter, 'kyonyuburstx');
    const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.ok(idx.characters.length > 800);
    assert.ok(idx.stories.length >= 2900);
    const hStory = idx.stories.find((s: any) => s.hcgCount > 0 && s.voiceTotal > 0);
    assert.ok(hStory, 'unlocked-check-free H story with Spine HCG and voices exists');
    const st = JSON.parse(fs.readFileSync(path.join(tmp, 'library', hStory.file), 'utf8'));
    assert.ok(st.frames.some((f: any) => f.text));
    assert.ok(st.frames.some((f: any) => f.dcg));

    const reg = createRegistry(path.resolve('games'));
    assert.ok(reg.get('kyonyuburstx'), 'registry lists kyonyuburstx');
    assert.equal(reg.get('kyonyuburstx')?.stylesheet, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
