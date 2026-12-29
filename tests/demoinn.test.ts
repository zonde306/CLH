import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { compileStoryGroup, classifyGroup, resolveSpeaker, type AvgRow, type CompilerContext } from '../games/demoinn/src/story-compiler.ts';
import { pickModelAnimation } from '../games/demoinn/src/spine-meta.ts';
import { createService, initializeData } from '../games/demoinn/src/index.ts';

function makeCtx(): CompilerContext {
  return {
    lang: {
      avgname_4001: 'ルナ',
      avgname_14: 'リヴィア',
      train_avg_group_name_400101: 'テストHシーン',
      d_1: 'こんにちは',
      d_2: '次のセリフ',
      d_3: '終わりです',
    },
    models: {
      p_4001: {
        kind: 'portrait', skel: 'spine/p_4001/model.skel', atlas: 'spine/p_4001/model.atlas',
        pages: [{ name: '4001.png', file: 'spine/p_4001/page_0.png' }],
        animations: ['1_idle', '1_hurt', '2_idle', '2_hurt'], defaultAnimation: '1_idle',
      },
      s_cg1: {
        kind: 'cg', skel: 'spine/s_cg1/model.skel', atlas: 'spine/s_cg1/model.atlas',
        pages: [{ name: 'cg1.png', file: 'spine/s_cg1/page_0.png' }],
        animations: ['01', '02', '03'], defaultAnimation: '01',
      },
    },
    modelCharIds: { p_4001: '4001', s_cg1: '4001' },
    modelKinds: { p_4001: 'portrait', s_cg1: 'cg' },
    keyToModelId: { '4001_1': 'p_4001', '4001_2': 'p_4001', '4001_CG_1': 's_cg1' },
    stillFallback: { '4035_CG_2': '4035_HCG2_001' },
    bgFiles: { 'bg_room': 'bgs/bg_room.png', '4035_HCG2_001': 'bgs/4035_HCG2_001.png' },
    cutinFiles: { '4048': 'cutins/4048.png' },
    bgmKeyToClip: { AVGNormal: 'avgnormal', battlebgm: 'battlebgm' },
    bgmFiles: { avgnormal: 'audio/bgm/AVGNormal.m4a', battlebgm: 'audio/bgm/battle.m4a' },
    sfxKeyToClip: { kick1: 'kick1' },
    sfxClipFiles: { kick1: 'audio/sfx/kick1.m4a' },
    videoFiles: { '4001_video_1': 'videos/4001_video_1.mp4' },
    defaultBg: 'bgs/bg_room.png',
  };
}

function row(partial: Partial<AvgRow>): AvgRow {
  return { ID: 1, AvgGroupID: 400101, Transitions: [], SFX: [], ...partial };
}

test('speaker resolution handles username placeholder and narration', () => {
  const lang = { avg_username: '{0}', avgname_1: 'ナレーション' };
  assert.equal(resolveSpeaker('AVG_USERNAME', lang), 'あなた');
  assert.equal(resolveSpeaker('AvgName_1', lang), '');
  assert.equal(resolveSpeaker('AvgName_14', { avgname_14: 'リヴィア' }), 'リヴィア');
  assert.equal(resolveSpeaker('', lang), '');
});

test('group classification categories and fallback titles', () => {
  const main = classifyGroup(12, {}, [row({ Dialogue: 'd_1' })]);
  assert.equal(main.category, 'main');
  assert.match(main.title, /主线 #12/);
  assert.equal(classifyGroup(400101, {}, [row({})]).category, 'h');
  assert.equal(classifyGroup(400101, {}, [row({})]).adult, true);
  assert.equal(classifyGroup(400101, {}, [row({})]).characterId, '4001');
  assert.equal(classifyGroup(300105, {}, [row({})]).category, 'bond');
  assert.equal(classifyGroup(500123, {}, [row({})]).category, 'event');
});

test('pickModelAnimation maps numeric stage indices and costume suffix', () => {
  assert.equal(pickModelAnimation(['01', '02', '03'], '2', '01', 'cg', '4001_CG_1'), '02');
  assert.equal(pickModelAnimation(['1_idle', '2_idle'], '', '1_idle', 'portrait', '4056_2'), '2_idle');
  assert.equal(pickModelAnimation(['1_idle', '1_hurt'], '1', '1_idle', 'portrait', '4001_1'), '1_idle');
});

test('compileStoryGroup tracks slots, offscreen exits, still fallbacks, bgm/video/sfx deltas', () => {
  const rows = [
    row({ ID: 1, CharName: 'AvgName_4001', Dialogue: 'd_1', BgmKey: 'AVGNormal', SFX: [['kick1', 0]], Transitions: [[0, 0, [0, 1000], [0, 0], 1, 1.2, 0, 0, 0, 1, 0, '', 0, '', '', 0, 12, '4001_1']] }),
    row({ ID: 2, CharName: 'AVG_USERNAME', Dialogue: 'd_2', Transitions: [[1, 0, [300, 0], [300, 0], 1, 1.2, 0, 0, 0, 1, 0, '', 0, '', '', 0, 12, '4001_CG_1']] }),
    row({ ID: 3, Dialogue: 'd_3', VideoKey: '4001_video_1', IsVideoLoop: true, Transitions: [[0, 0, [0, 0], [0, 0], 1, 1, 0, 0, 0, 1, 0, '', 0, '', '', 0, 12, '4058_CG_2']] }),
  ];
  rows[2].Transitions = [[0, 0, [0, 0], [0, 0], 1, 1, 0, 0, 0, 1, 0, '', 0, '', '', 0, 12, '4035_CG_2']];
  const story = compileStoryGroup(400101, rows, makeCtx());
  assert.equal(story.title, 'テストHシーン');
  assert.equal(story.category, 'h');
  assert.equal(story.steps.length, 3);
  assert.equal(story.steps[0].speaker, 'ルナ');
  assert.equal(story.steps[0].bg, 'bgs/bg_room.png');
  assert.equal(story.steps[0].bgm, 'audio/bgm/AVGNormal.m4a');
  assert.deepEqual(story.steps[0].sfx, [{ file: 'audio/sfx/kick1.m4a', delay: 0 }]);
  assert.equal(story.steps[0].models.length, 1);
  assert.equal(story.steps[0].models[0].anim, '1_idle');

  // second step adds slot 1 CG (01 default), keeps slot 0 portrait, BGM delta absent
  assert.equal(story.steps[1].models.length, 2);
  assert.equal(story.steps[1].bgm, undefined);
  assert.equal(story.steps[1].speaker, 'あなた');

  // third step replaces slot 0 with still fallback and starts video loop
  assert.equal(story.steps[2].models[0].kind, 'still');
  assert.equal(story.steps[2].models[0].image, 'bgs/4035_HCG2_001.png');
  assert.equal(story.steps[2].video, 'videos/4001_video_1.mp4');
  assert.equal(story.steps[2].videoLoop, true);
  assert.ok(story.charIds.includes('4001'));

  // offscreen transition removes slot
  const offRows = [
    row({ ID: 1, Transitions: [[0, 0, [0, 0], [0, 0], 1, 1, 0, 0, 0, 1, 0, '', 0, '', '', 0, 12, '4001_1']] }),
    row({ ID: 2, Dialogue: 'd_2', Transitions: [[0, 0, [0, 0], [1500, 0], 1, 1, 0, 0, 0, 1, 0, '', 0, '', '', 0, 12, '4001_1']] }),
  ];
  const offStory = compileStoryGroup(12, offRows, makeCtx());
  assert.equal(offStory.steps[0].models.length, 1);
  assert.equal(offStory.steps[1].models.length, 0);
});

test('service status endpoint and initializeData project adapter work', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'demoinn-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  initializeData(tmp);
  const proj = JSON.parse(fs.readFileSync(path.join(tmp, 'project.json'), 'utf8'));
  assert.equal(proj.adapter, 'demoinn');

  const svc = createService({ root: tmp, origin: 'http://127.0.0.1:9999' });
  const res = await svc.handle(new Request('http://127.0.0.1:9999/api/status'));
  assert.ok(res);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, 'idle');
  assert.equal(await svc.handle(new Request('http://other-origin:9999/api/status')), null);
});
