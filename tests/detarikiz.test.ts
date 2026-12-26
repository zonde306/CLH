import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

import { assetRel, MORPH_NAMES, RESOLVE_KINDS } from '../games/detarikiz/src/constants.ts';
import { parseCsetText } from '../games/detarikiz/src/source.ts';
import { createService, restoreSeed } from '../games/detarikiz/src/index.ts';
import profile, { roleContent } from '../games/detarikiz/viewer/profile.ts';

test('detarikiz assetRel maps logical paths to CDN bundle names', () => {
  assert.equal(assetRel('Chara/Parts/Body/body538_0_0'), 'chara/parts/body/chara_parts_body_body538_0_0');
  assert.equal(assetRel('/Chara/Parts/Head/head111'), 'chara/parts/head/chara_parts_head_head111');
  assert.equal(assetRel('Room/room17'), 'room/room_room17');
  assert.equal(assetRel('Sound/Bgm/ca_story_main'), 'sound/bgm/sound_bgm_ca_story_main');
  assert.equal(assetRel('Chara/Motion/Human/m_standup_idle_1.anim'), 'chara/motion/human/chara_motion_human_m_standup_idle_1.anim');
  assert.throws(() => assetRel('../../etc/passwd'), /非法/);
});

test('detarikiz parseCsetText parses cset tab-separated specs', () => {
  const spec = parseCsetText('cset\tneck\t1,1,1\tmind\t2\ttall\t1\thair111\t-\tface111\t-\tbody538_0_0\t/Chara/Parts/Body/body538_Texture/body538_a_a_0_1') as any;
  assert.ok(spec);
  assert.equal(spec.body, 'body538_0_0');
  assert.equal(spec.face, '111');
  assert.equal(spec.hair, '111');
  assert.equal(spec.tex, '/Chara/Parts/Body/body538_Texture/body538_a_a_0_1');
  assert.equal(MORPH_NAMES.length, 26);
  assert.ok(RESOLVE_KINDS.includes('voice'));
});

test('detarikiz bundled seed restores complete 3D library and service routes respond', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dtk-seed-test-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

  const seedGz = fs.readFileSync(path.join(process.cwd(), 'games/detarikiz/seed/catalog.json.gz'));
  const seedRaw = gunzipSync(seedGz);
  assert.ok(seedRaw.length < 128 * 1024 ** 2, `host initializeGameData requires seed gunzip < 128MiB, got ${seedRaw.length}`);

  assert.equal(restoreSeed(root), true);
  assert.equal(restoreSeed(root), false, 'second restore should be a no-op');

  const index = JSON.parse(fs.readFileSync(path.join(root, 'library', 'index.json'), 'utf8'));
  assert.equal(index.characters.length, 211, '210 characters + main overview');
  assert.ok(index.stories.length >= 4800, `expected >= 4800 built-in stories, got ${index.stories.length}`);
  assert.ok(index.stories.every((s: any) => s.downloaded === true && s.builtIn === true));
  assert.ok(index.skeletons.length === 210);
  assert.ok(index.skeletons[0].charId > 0 && index.skeletons[0].animations.length > 0);

  const ch1 = index.characters.find((c: any) => c.id === '1');
  assert.ok(ch1.voices.length > 20, 'character voice list populated');
  assert.equal(ch1.voices[0].group, '角色剧情语音', 'non-H story voices come before H voices');
  assert.equal(ch1.portraits.length, 1, 'pure-3D character exposes clean 3D立绘 tab');
  assert.ok(ch1.portraits.some((p: any) => p.phase === 'model3d'));
  const rc = roleContent(index, ch1);
  assert.ok(rc.stories.length > 10 && rc.voices.length === ch1.voices.length);
  assert.equal(typeof profile.Player, 'function');

  // Verify one compiled story JSON document structure
  const sampleMeta = index.stories.find((s: any) => s.scenarioPath === 'CharaStory/Character1/episode1') || index.stories[0];
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', sampleMeta.file), 'utf8'));
  assert.ok(Array.isArray(doc.nodes) && doc.nodes.length >= 2);
  assert.ok(Array.isArray(doc.stages) && doc.stages.length >= 1);
  assert.ok(Array.isArray(doc.voices));

  const service = createService({ root, origin: 'http://127.0.0.1:8799', fetchResource: fetch });
  const badKind = await service.handle(new Request('http://127.0.0.1:8799/api/media-resolve?k=bad&u=x'));
  assert.equal(badKind?.status, 400);
  const badModel = await service.handle(new Request('http://127.0.0.1:8799/api/model3d?k=bad'));
  assert.equal(badModel?.status, 400);
  const metaRes = await service.handle(new Request('http://127.0.0.1:8799/api/char3dmeta?c=1'));
  assert.equal(metaRes?.status, 200);
  const meta = await metaRes!.json();
  assert.ok(meta.facials && Object.keys(meta.facials).length > 20);
  assert.ok(meta.character?.defaultCostumeKey);
});

test('detarikiz session parser, candidate rels and local session/discover endpoints', async t => {
  const { parseSessionInput } = await import('../games/detarikiz/src/session.ts');
  const { scriptRelCandidates } = await import('../games/detarikiz/src/update.ts');
  const { createDiscoveryService } = await import('../games/detarikiz/src/index.ts');
  const { CONSOLE_SNIPPET } = await import('../games/detarikiz/viewer/session-snippet.ts');

  assert.deepEqual(parseSessionInput('{"dmm_id":"56183396","guid":"8395257b7ceb40a29449e766934865bb"}'), {
    dmmId: '56183396', guid: '8395257b7ceb40a29449e766934865bb',
  });
  assert.equal(parseSessionInput('56183396')?.dmmId, '56183396');
  assert.equal(parseSessionInput('https://res.detarikiz.com/?viewer_id=56183396&x=1')?.dmmId, '56183396');
  assert.equal(parseSessionInput('垃圾文本没有账号')?.dmmId, undefined);
  assert.ok(scriptRelCandidates('CharaStory/Character1/episode1').includes('csl/script/charastory/csl_script_charastory_character1'));
  assert.ok(scriptRelCandidates('Event/Foo/episode1').includes('csl/script/event/csl_script_event_foo'));
  assert.ok(CONSOLE_SNIPPET.includes('__dtk_session_popup'));
  assert.ok(!CONSOLE_SNIPPET.includes('alert(') && !CONSOLE_SNIPPET.includes('prompt('));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dtk-disc-test-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  restoreSeed(root);
  const origin = 'http://127.0.0.1:8798';
  const svc = createService({ root, origin, fetchResource: fetch });
  const disc = createDiscoveryService({ root, origin, fetchResource: fetch });

  const s0 = await (await svc.handle(new Request(`${origin}/api/session`))!).json();
  assert.equal(s0.cached, false);
  const badSave = await svc.handle(new Request(`${origin}/api/session`, { method: 'POST', body: JSON.stringify({ sessionJson: 'no id here' }), headers: { 'content-type': 'application/json' } }));
  assert.equal(badSave?.status, 400);

  const badDisc = await disc.handle(new Request(`${origin}/api/discover`, { method: 'POST', body: JSON.stringify({ sessionJson: 'bad' }), headers: { 'content-type': 'application/json' } }));
  assert.equal(badDisc?.status, 400);
  const emptyDisc = await disc.handle(new Request(`${origin}/api/discover`, { method: 'POST', body: JSON.stringify({}), headers: { 'content-type': 'application/json' } }));
  assert.equal(emptyDisc?.status, 400, 'no session and no cached session should return 400 asking for token');
});

test('detarikiz new-character profile discovery metadata is configured for manual token + web popup', () => {
  assert.equal(typeof profile.discoverySession, 'object');
  assert.equal(profile.discoverySession.siteUrl, 'https://play.games.dmm.co.jp/game/detarikiz');
  assert.ok(profile.discoverySession.help.includes('popup'));
  assert.equal(profile.discoveryIds, true);
});

test('detarikiz rebuilt seed stories preserve macro-driven room/costume/BlueMan/motion state', () => {
  const seed = JSON.parse(gunzipSync(fs.readFileSync(path.join(process.cwd(), 'games/detarikiz/seed/catalog.json.gz'))).toString('utf8'));
  const files = seed.files;
  const index = files['library/index.json'];
  assert.ok(index.stories.length >= 6000, `expected >= 6000 stories, got ${index.stories.length}`);
  assert.ok(!index.stories.some((s: any) => s.title.includes('{0}')), 'no unresolved {0} placeholder in story titles');

  const h1 = files['library/stories/charastory-character1-h-scene1.json'];
  assert.ok(h1, 'H_scene1 present');
  assert.equal(h1.stages[h1.nodes[0][4]].room, 'room/room_room17');
  assert.ok(Array.isArray(h1.stages[h1.nodes[0][4]].bgp), 'room offset bgp recorded');
  const stBench = h1.stages[h1.nodes.find((n: any) => h1.voices[n[3]]?.endsWith('1_h1_5'))[4]];
  assert.equal(stBench.slots['0'].m, 'bench1', '@MotionReset must not overwrite bench1 motion to idle');
  const stH = h1.stages[h1.nodes.find((n: any) => h1.voices[n[3]]?.endsWith('1_h1_10'))[4]];
  assert.equal(stH.slots['0'].m, 'h_06_03_00');
  assert.equal(stH.male?.v, true);
  assert.ok(Math.abs(stH.male.p[0] - stH.slots['0'].p[0]) < 0.2, 'BlueMan aligned next to girl in H pose');
});

test('detarikiz story_compiler expands official macros and separates uniq male from ch slots', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtk-sc-test-'));
  try {
    const wmPath = path.join(tmp, 'wm.json');
    fs.writeFileSync(wmPath, JSON.stringify({
      'common/testcostume': 'ch $arg0\nvisible false\ncostume 410750 $arg1\n',
      'common/motionwait': 'mo Human/$arg0 mWait\n',
      'common/motionreset': '- tran 0\n- skip\nreset\n',
    }), 'utf8');
    const py = `
import sys, os, json
sys.path.insert(0, r'${path.resolve(process.cwd(), 'games/detarikiz/python').replace(/\\/g, '\\\\')}')
import story_compiler as sc
sc._WEB_MACROS = None
sc._WEB_MACROS_LOADED = False
csl = chr(10).join([
    "camera 0", "pos -0.27,1.43,2.47", "euler 0,180,0", "fov 30",
    "bg 0", "set 17", "pos 0.64,-0.02,1.93",
    "@TestCostume 0 1",
    "@MotionWait bench1",
    "@MotionReset",
    "uniq 0", "mo Human/BlueMan/chikan1_hip2_b_",
    "set 3 - 3",
    "visible false",
    "ch 2",
    "cset i 999 neck 1,1,1 mind 2 tall 4 headBlueMan30/hairBlueMan30 - faceBlueMan30/faceBlueMan30 - bodyblue30_0_0/bodyblue22_0_0 -",
    "camera 0", "pos 0.1,1.5,2.2", "euler 0,180,0", "fov 25",
    "vo H_scene/1/test_1", "台词テスト",
])
sc.script_bundles['csl/script/charastory/csl_script_charastory_character1'] = {'main': csl}
nodes, stages, ucos, umot, uvoice, final_st = sc.compile_script('csl/script/charastory/csl_script_charastory_character1', 'main', {'kind': 'chara', 'cid': 1}, 1)
print(json.dumps({'nodes': nodes, 'stages': stages, 'final_st': final_st}, ensure_ascii=False))
`;
    const pyFile = path.join(tmp, 'run_test.py');
    fs.writeFileSync(pyFile, py, 'utf8');
    const r = spawnSync('python', [pyFile], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, DTK_WEB_MACROS: wmPath, PYTHONIOENCODING: 'utf-8' },
    });
    assert.equal(r.status, 0, `python stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    const byStage = (i: number) => out.stages[out.nodes[i].st];
    assert.equal(byStage(0).slots['0'].cos, '410750_1', '@TestCostume -> costume $arg2 $arg1 sets cos cid_suf without forcing visibility');
    assert.equal(byStage(0).slots['0'].v, false, 'costume must not override explicit visible false');
    assert.equal(byStage(0).slots['0'].m, 'bench1', '@MotionReset keeps current motion');
    assert.equal(byStage(0).room, 'room/room_room17');
    assert.deepEqual(byStage(0).bgp, [0.64, -0.02, 1.93]);
    assert.notEqual(byStage(0).male?.v, true, 'uniq mo must NOT make BlueMan visible before set/visible');
    assert.equal(out.final_st.male.v, false, 'visible false on uniq hides male');
    assert.equal(byStage(0).slots['2'].cos, 'blue:22:bodyblue30_0_0:bodyblue22_0_0', 'BlueMan cset on ch slot encodes tex/bundle/prefab');
    assert.equal(byStage(0).slots['2'].v, false, 'BlueMan cset on ch slot must stay hidden until visible true');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
