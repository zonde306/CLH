import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { FACE_ANIMATION_MAP, storySlug, voiceRel } from '../games/yokujobyoinx/src/config.ts';
import { compileStory, parseFaceTag, splitMultiDelim, type StoryCompileDeps, type StoryRow } from '../games/yokujobyoinx/src/story.ts';
import { createService } from '../games/yokujobyoinx/src/index.ts';
import { createServer } from '../app/server.ts';

const deps: StoryCompileDeps = {
  roleById: new Map([
    [9011001, { name: '白鳥リーネ', skinresource: 'skin_911100101', head: 'icon_9111001' }],
    [9012001, { name: '有栖川マヤ', skinresource: 'skin_912100101', head: 'icon_9121001' }],
  ]),
  bgFileFor: name => `media/bg/story_bg/${name}.jpg`,
  cgModelRel: key => ({
    skel: `media/spine/cg/${key}/skeleton.json`,
    atlas: `media/spine/cg/${key}/skeleton.atlas`,
  }),
  knownCgAnims: () => ['in', 'in2', 'idle01', 'idle02', 'idle03'],
};

let rowSeq = 1;
function row(group: number, orderType: string, target = '', p: string[] = []): StoryRow {
  return {
    id: rowSeq++,
    OrderGroup: group,
    OrderType: orderType,
    OrderTarget: target,
    Parameter1: p[0] ?? '',
    Parameter2: p[1] ?? '',
    Parameter3: p[2] ?? '',
    Parameter4: p[3] ?? '',
    Parameter5: p[4] ?? '',
    Parameter6: p[5] ?? '',
  };
}

test('config helpers and face tag parser produce deterministic values', () => {
  assert.equal(FACE_ANIMATION_MAP[0], 'Normal');
  assert.equal(FACE_ANIMATION_MAP[3], 'Shy');
  assert.deepEqual(parseFaceTag('ふふっ{face, 3}♪{face,5}'), { text: 'ふふっ♪', face: 5 });
  assert.deepEqual(splitMultiDelim('2,3|4'), ['2', '3', '4']);
  assert.match(storySlug('R18_9011001_01'), /^[a-z0-9-]+$/);
  assert.equal(voiceRel('9011001_05'), 'media/audio/voice/9011001/9011001_05.wav');
});

test('compileStory tracks slots, face tags, voice, BGM channels and branch targets', () => {
  rowSeq = 1;
  const rows: StoryRow[] = [
    row(1, 'BgSet', 'bg_013', ['bg_013']),
    row(1, 'BgmSet', 'BGM_DATE', ['BGM_DATE', '1', '0.8']),
    row(1, 'CharSet', '白鳥リーネ', ['9011001', '0']),
    row(1, 'CharSet', '有栖川マヤ', ['9012001', '-1']),
    row(1, 'Dialog', '白鳥リーネ', ['白鳥リーネ', 'はじめまして{face,2}。', '9011001_01']),
    row(1, 'StoryBranch', '2,3', ['2', '左へ進む,右へ進む']),
    row(2, 'CharHide', '有栖川マヤ'),
    row(2, 'Dialog', '白鳥リーネ', ['白鳥リーネ', '左ルートです。', '0']),
    row(2, 'End'),
    row(3, 'Dialog', '有栖川マヤ', ['有栖川マヤ', '右ルートです。', '0']),
    row(3, 'End'),
  ];
  const compiled = compileStory('9011001-01', rows, deps);
  const firstDialog = compiled.steps.find(s => s.kind === 'dialog' && s.speaker === '白鳥リーネ');
  assert.ok(firstDialog);
  assert.equal(firstDialog.text, 'はじめまして。');
  assert.equal(firstDialog.voiceFile, 'media/audio/voice/9011001/9011001_01.wav');
  assert.equal(firstDialog.bg, 'media/bg/story_bg/bg_013.jpg');
  assert.equal(firstDialog.bgm.length, 1);
  assert.equal(firstDialog.bgm[0].channel, 'BGM_DATE');
  assert.equal(firstDialog.portraits.length, 2);
  const reine = firstDialog.portraits.find(p => p.name === '白鳥リーネ');
  assert.equal(reine?.face, 'Happy');
  assert.equal(reine?.skin, 'skin_911100101');

  const branchIdx = compiled.steps.findIndex(s => s.kind === 'branch');
  assert.ok(branchIdx >= 0);
  const branch = compiled.steps[branchIdx];
  assert.equal(branch.options?.length, 2);
  const targetA = branch.options![0].target;
  const targetB = branch.options![1].target;
  assert.ok(targetA !== null && targetB !== null && targetA !== targetB);
  assert.equal(compiled.steps[targetA!].text, '左ルートです。');
  assert.equal(compiled.steps[targetB!].text, '右ルートです。');
  assert.equal(compiled.steps[targetA!].portraits.length, 1);
  assert.equal(compiled.steps[targetB!].portraits.length, 2);
  assert.ok(compiled.steps[targetA!].end);
  assert.ok(compiled.steps[targetB!].end);
});

test('compileStory keeps Spine CG model loaded across non-loop intro and loop animation steps', () => {
  rowSeq = 1;
  const rows: StoryRow[] = [
    row(1, 'SpineSet', 'skin_9011001', ['in', '1', '1']),
    row(1, 'Dialog', '', ['', '導入アニメーション後の台詞。']),
    row(1, 'SpineSet', 'skin_9011001', ['idle01', '0', '1.5']),
    row(1, 'Dialog', '', ['', 'ループアニメーションの台詞。']),
    row(1, 'SpineSet', 'skin_9011001', ['idle02', '0', '1']),
    row(1, 'Dialog', '', ['', '次のフェーズの台詞。']),
    row(1, 'SpineHide', 'skin_9011001'),
    row(1, 'Dialog', '', ['', 'CGが終わった後の台詞。']),
  ];
  const { steps } = compileStory('R18_9011001_01', rows, deps);
  const dialogs = steps.filter(s => s.kind === 'dialog');
  assert.equal(dialogs.length, 4);
  assert.ok(dialogs[0].cg);
  assert.equal(dialogs[0].cg?.key, 'skin_9011001');
  assert.equal(dialogs[0].cg?.skel, 'media/spine/cg/skin_9011001/skeleton.json');
  assert.equal(dialogs[1].cg?.anim, 'idle01');
  assert.equal(dialogs[1].cg?.intro, 'in');
  assert.equal(dialogs[2].cg?.anim, 'idle02');
  assert.equal(dialogs[3].cg, null);
});

test('createService serves status for an uninitialized temp root', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-svc-'));
  try {
    const svc = createService({ root: tmp, origin: 'http://127.0.0.1:1', fetchResource: fetch });
    const res = await svc.handle(new Request('http://127.0.0.1:1/api/status'));
    assert.ok(res);
    const body = await res.json() as { state: string };
    assert.equal(body.state, 'ready');
    assert.ok(fs.existsSync(path.join(tmp, 'library', 'index.json')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLH HTTP server exposes yokujobyoinx in game list, status, library index and story documents', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-data-'));
  const server = createServer({ dataRoot });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const games = await (await fetch(`${base}/api/games`)).json() as Array<{ id: string; moduleUrl: string; stylesheet: string | null }>;
    const entry = games.find(g => g.id === 'yokujobyoinx');
    assert.ok(entry, 'yokujobyoinx registered in /api/games');
    assert.ok(entry.moduleUrl.startsWith('/modules/yokujobyoinx/module.js'));
    assert.ok(entry.stylesheet);

    const status = await (await fetch(`${base}/games/yokujobyoinx/api/status`)).json() as { state: string };
    assert.equal(status.state, 'ready');

    const lib = await (await fetch(`${base}/games/yokujobyoinx/library/index.json`)).json() as { characters: Array<{ id: string; name: string }>; stories: Array<{ id: string; file?: string }> };
    assert.equal(lib.characters.length, 58);
    assert.equal(lib.stories.length, 171);

    const r18 = lib.stories.find(s => s.id.startsWith('r18-'));
    assert.ok(r18);
    const doc = await (await fetch(`${base}/games/yokujobyoinx/library/stories/${r18!.id}.json`)).json() as { steps: Array<{ cg?: { skel: string } | null }> };
    assert.ok(Array.isArray(doc.steps) && doc.steps.length > 0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
