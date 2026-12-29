import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildRowMap, traceChain, findRootStarts, compileEpisode, resolvePos, resolveBgmFile, resolveSeFile,
  type ScriptRow, type CompilerContext,
} from '../games/dokyusei/src/story-compiler.ts';
import profile, { canonical, catalogCharacters, readFavorites, readRoute, roleContent, routeHash } from '../games/dokyusei/viewer/profile.ts';
import { parseFpsFromLabel } from '../games/dokyusei/viewer/player.ts';
import { createService, initializeData } from '../games/dokyusei/src/index.ts';

function makeCtx(): CompilerContext {
  const images: Record<string, { file: string }> = {
    bg01: { file: 'images/bg01.webp' },
    bg10: { file: 'images/bg10.webp' },
    cutin_01006a: { file: 'images/cutin_01006a.webp' },
    cutin_02003a: { file: 'images/cutin_02003a.webp' },
    h_stl_01006a: { file: 'images/h_stl_01006a.webp' },
  };
  for (let i = 1; i <= 6; i++) images[`anime_01006a${i}`] = { file: `images/anime_01006a${i}.webp` };
  return {
    media: {
      images,
      bgm: { bgm01_loop: 'audio/bgm/bgm01_loop.m4a', bgm03_loop: 'audio/bgm/bgm03_loop.m4a' },
      se: { '01_02_bell': 'audio/se/01_02_bell.m4a' },
    },
    imageFramesCache: new Map(),
  };
}

function row(id: number, type: string, extra: Partial<ScriptRow> = {}): ScriptRow {
  return { ADVENT_ID: id, ADVENT_NEXT_ID: id + 1, ADVENT_TYPE: type, ...extra };
}

test('traceChain follows next id, stops on END and detects cycles', () => {
  const rows = [
    row(1, 'TALK', { ADVENT_NEXT_ID: 5, TALK_TEXT: 'start' }),
    row(5, 'TALK', { ADVENT_NEXT_ID: 8, TALK_TEXT: 'middle' }),
    row(8, 'END', { ADVENT_NEXT_ID: 99 }),
  ];
  const map = buildRowMap(rows);
  assert.deepEqual(traceChain(map, 1).map(r => r.ADVENT_ID), [1, 5, 8]);
  assert.ok(findRootStarts(map).includes(1));

  const cycle = buildRowMap([
    row(10, 'TALK', { ADVENT_NEXT_ID: 11 }),
    row(11, 'TALK', { ADVENT_NEXT_ID: 10 }),
  ]);
  assert.equal(traceChain(cycle, 10).length, 2);
});

test('compileEpisode renders portraits, bg/cg transitions, frame animation, bgm and effects', () => {
  const chain: ScriptRow[] = [
    row(1, 'PLAY_BGM', { LOAD_FILE: 'BGM_03' }),
    row(2, 'CG', { LOAD_FILE: 'bg10' }),
    row(3, 'IN_CHARA', { LOAD_FILE: 'cutin_01006a', TARGET: 'TARGET_A', POSTION: 'LEFT', WIDTH: 1024 }),
    row(4, 'IN_CHARA', { LOAD_FILE: 'cutin_02003a', TARGET: 'TARGET_C', POSTION: 'RIGHT', WIDTH: 1200, REVERSE_TYPE: 1 }),
    row(5, 'SHAKE', { TARGET: 'TARGET_A' }),
    row(6, 'PLAY_SE', { LOAD_FILE: 'SE_01_02' }),
    row(7, 'TALK', { CHARA_NAME: 'くるみ', TALK_TEXT: 'こんにちは、{0}。' }),
    row(8, 'CG', { LOAD_FILE: 'anime_01006a', ANIME_TIME: 15 }),
    row(9, 'TALK', { CHARA_NAME: 'くるみ', TALK_TEXT: 'アニメ再生中' }),
    row(10, 'CG', { LOAD_FILE: 'h_stl_01006a' }),
    row(11, 'TALK', { CHARA_NAME: 'くるみ', TALK_TEXT: '静止CG' }),
    row(12, 'OUT_CHARA', { TARGET: 'ALL' }),
    row(13, 'CG', { LOAD_FILE: 'bg01' }),
    row(14, 'PLAY_BGM', { LOAD_FILE: 'NONE' }),
    row(15, 'TALK', { CHARA_NAME: '', TALK_TEXT: 'おしまい' }),
    row(16, 'END'),
  ];
  const ctx = makeCtx();
  const st = compileEpisode('30100606', chain, { category: 'h', categoryLabel: 'H 场景', title: 'くるみ・H 场景', adult: false, characterId: '1006' }, ctx);
  assert.equal(st.steps.length, 4);
  const s0 = st.steps[0];
  assert.equal(s0.speaker, 'くるみ');
  assert.equal(s0.text, 'こんにちは、あなた。');
  assert.equal(s0.bg, 'images/bg10.webp');
  assert.equal(s0.bgm, 'audio/bgm/bgm03_loop.m4a');
  assert.equal(s0.portraits.length, 2);
  assert.equal(s0.portraits[0].pos, 'LEFT');
  assert.equal(s0.portraits[1].pos, 'RIGHT');
  assert.equal(s0.portraits[1].flip, true);
  assert.ok(Math.abs(s0.portraits[1].scale - 1.17) < 0.01);
  assert.deepEqual(s0.sfx, ['audio/se/01_02_bell.m4a']);
  assert.ok(s0.effects.some(e => e.type === 'shake'));

  const s1 = st.steps[1];
  assert.equal(s1.anim, 'anime_01006a');
  assert.equal(s1.cg, 'images/anime_01006a1.webp');
  assert.equal(st.anims['anime_01006a'].frames.length, 6);
  assert.equal(st.anims['anime_01006a'].fps, 15);

  const s2 = st.steps[2];
  assert.equal(s2.anim, '');
  assert.equal(s2.cg, 'images/h_stl_01006a.webp');

  const s3 = st.steps[3];
  assert.equal(s3.bgm, '');
  assert.equal(s3.portraits.length, 0);
  assert.equal(s3.bg, 'images/bg01.webp');
  assert.equal(st.adult, true);
  assert.deepEqual(st.characterId, '1006');
});

test('compileEpisode static anime frame with tail digit stops animation', () => {
  const ctx = makeCtx();
  const chain = [
    row(1, 'CG', { LOAD_FILE: 'anime_01006a' }),
    row(2, 'TALK', { TALK_TEXT: '動く' }),
    row(3, 'CG', { LOAD_FILE: 'anime_01006a3' }),
    row(4, 'TALK', { TALK_TEXT: '静止指定' }),
  ];
  const st = compileEpisode('x', chain, { category: 'affection', categoryLabel: '好感度剧情', title: 't', adult: false }, ctx);
  assert.equal(st.steps[0].anim, 'anime_01006a');
  assert.equal(st.steps[1].anim, '');
  assert.equal(st.steps[1].cg, 'images/anime_01006a3.webp');
});

test('resolvers map position, BGM and SE cleanly', () => {
  const ctx = makeCtx();
  assert.equal(resolvePos('LEFT', 'TARGET_B'), 'LEFT');
  assert.equal(resolvePos('', 'TARGET_A'), 'LEFT');
  assert.equal(resolvePos('', 'TARGET_C'), 'RIGHT');
  assert.equal(resolveBgmFile('BGM_001', ctx.media), 'audio/bgm/bgm01_loop.m4a');
  assert.equal(resolveBgmFile('NONE', ctx.media), '');
  assert.equal(resolveSeFile('SE_01_02', ctx.media), 'audio/se/01_02_bell.m4a');
  assert.equal(parseFpsFromLabel('快速 (20fps)'), 20);
  assert.equal(parseFpsFromLabel('慢速 (8fps)'), 8);
});

test('profile helpers and roleContent work as expected', () => {
  assert.equal(canonical('001006'), '1006');
  assert.equal(canonical('main'), 'main');
  assert.deepEqual([...readFavorites('["1006","main","bad!"]')], ['1006', 'main', 'bad']);
  assert.deepEqual(readRoute('#favorites/1006/voices'), { tab: 'favorites', id: '1006', section: 'voices' });
  assert.equal(routeHash('favorites', '1006', 'stories'), '#favorites/1006/stories');
  assert.equal(typeof profile.createStoryPlayer, 'function');

  const lib = {
    stories: [
      { id: '2', category: 'h', characters: ['1006'], sortOrder: 600 },
      { id: '1', category: 'intro', characters: ['1006'], sortOrder: 100 },
    ],
  };
  const ch = { id: '1006', storyIds: ['1', '2'] };
  assert.deepEqual(roleContent(lib, ch).stories.map(s => s.id), ['1', '2']);
  assert.equal(catalogCharacters({ characters: [ch, { id: 'main', name: '总览' }] }, { query: '总览' }).length, 1);
});

test('service status endpoint and initializeData work on a temp root', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dokyusei-test-'));
  try {
    initializeData(dir);
    assert.ok(fs.existsSync(path.join(dir, 'project.json')));
    const svc = createService({ root: dir, origin: 'http://localhost:8080' });
    const ok = await svc.handle(new Request('http://localhost:8080/api/status'));
    assert.equal(ok?.status, 200);
    const st = await ok!.json();
    assert.equal(st.state, 'idle');
    const foreign = await svc.handle(new Request('http://evil.example/api/status'));
    assert.equal(foreign, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
