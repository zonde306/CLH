import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';

import { collectionScope, resUrl, RESOLVE_KINDS } from '../games/kamipuri_r/src/constants.ts';
import { parsePortraitSpec, figurePortraitSpec, parseScript, voiceResPath } from '../games/kamipuri_r/src/parse.ts';
import { portraitRelFile } from '../games/kamipuri_r/src/portrait.ts';
import { createService, restoreSeed, initializeData } from '../games/kamipuri_r/src/index.ts';

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kamipuri-r-test-'));
}

test('kamipuri_r scope/id/portrait spec helpers validate cleanly', () => {
  assert.equal(collectionScope('portrait'), 'portraits');
  assert.equal(collectionScope('dynamiccg'), 'motions');
  assert.equal(collectionScope('voice'), 'voices');
  assert.throws(() => collectionScope('bogus_scope'));
  assert.throws(() => collectionScope('ui'));
  for (const k of ['portrait', 'image', 'video', 'audio', 'icon']) assert.ok((RESOLVE_KINDS as readonly string[]).includes(k));

  assert.equal(resUrl('voice/AKINA_DEFAULT/びちゃびちゃ.mp3').includes(' '), false);
  assert.ok(resUrl('bg/dormitory.webp') === 'https://tcd3-master-front.tencross.site/res/bg/dormitory.webp');

  assert.equal(voiceResPath('RIINE_SR_h1_001.mp3'), 'voice/RIINE_SR/RIINE_SR_h1_001.mp3');
  assert.equal(voiceResPath('main01_05_010.mp3'), 'voice/main01/main01_05_010.mp3');
  assert.equal(voiceResPath('event002_05_NONOKA_002.mp3'), 'voice/event002/event002_05_NONOKA_002.mp3');

  const spec = figurePortraitSpec({ k: 'RIINE_SR', b: 'body30', br: 'b1', e: 'e2', l: 'r3', h: 1, rb: 1 });
  assert.equal(spec, 'RIINE_SR|body30|b1|e2|r3|1|1');
  const parsed = parsePortraitSpec(spec);
  assert.ok(parsed);
  assert.equal(parsed!.k, 'RIINE_SR');
  assert.equal(parsed!.rb, 1);
  assert.equal(parsePortraitSpec('../../bad|body00||e|||0|0'), null);
  assert.match(portraitRelFile(spec), /^media\/portraits\/riine_sr_[0-9a-f]{14}\.webp$/);
});

test('parseScript collapses non-visual frames, extracts mp4/CG/voice and choices', () => {
  const dic: any[] = [
    { key: 'RIINE_SR', body: 'body30', brow: 'b1', eye: 'e', lip: 'r', h: true, pos: 0.5, scale: 1 },
    'bg/dormitory_cafeteria.webp',
    'chara/RIINE_DEFAULT/hash1/1.mp4',
    'chara/RIINE_DEFAULT/hash1/zengi/1.webp',
    'bgm/sad009.mp3',
  ];
  const raw = {
    dic,
    texts: ['第一行', '', '@@CHOICE@@进结局=main07/main07_04_BAD_END_01\n继续主线=main07/main07_05', '最后一行'],
    names: [0, 0, null, null],
    bgs: [1, 1, 2, 3],
    charas: [null, null, [0], null],
    bgms: [4, 4, 4, 4],
    voices: [null, null, 'RIINE_SR_h1_001.mp3', null],
    others: [[{ cmd: 'se_loop', val: 'se/rain_loop.mp3' }], [], [{ cmd: 'flash', val: '#ffffff' }], [{ cmd: 'se_loop', val: null }]],
    r18_script: 'RIINE_DEFAULT/RIINE_DEFAULT_h1_r18',
  };
  const p = parseScript(raw, { heroName: 'テスト主人公', r18: true, rBodies: { RIINE_SR: ['body30'] } });
  assert.ok(p.rows.length >= 3);
  assert.equal(p.rows[0].text, '第一行');
  const choiceRow = p.rows.find(r => r.choices?.length);
  assert.ok(choiceRow);
  assert.equal(choiceRow!.choices![0].target, 'main07/main07_04_BAD_END_01');
  assert.ok(p.videos.includes('chara/RIINE_DEFAULT/hash1/1.mp4'));
  assert.ok(p.cgImages.includes('chara/RIINE_DEFAULT/hash1/zengi/1.webp'));
  assert.ok(p.rows.some(r => r.voice === 'voice/RIINE_SR/RIINE_SR_h1_001.mp3'));
  assert.ok(p.rows.some(r => r.ch[0]?.rb === 1));
  assert.ok(p.rows.some(r => r.seLoop === 'sound/se/rain_loop.mp3'));
  assert.ok(p.rows.some(r => r.flash === '#ffffff'));
});

test('kamipuri_r seed restores self-contained catalog and stories', () => {
  const seedFile = path.resolve(__dirname, '../games/kamipuri_r/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz must exist');
  const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(payload.version, 1);
  assert.equal(payload.game, 'kamipuri_r');

  const root = makeTempRoot();
  try {
    assert.equal(restoreSeed(root), true);
    assert.equal(restoreSeed(root), false, 'restoreSeed must not overwrite existing files');
    const index = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.ok(index.characters.length >= 38, `expected >=38 characters, got ${index.characters.length}`);
    assert.ok(index.stories.length >= 400, `expected >=400 stories, got ${index.stories.length}`);
    const storyIds = new Set(index.stories.map((s: any) => s.id));
    for (const ch of index.characters) {
      const phases = new Set((ch.portraits || []).map((p: any) => p.phase));
      assert.equal(phases.size, (ch.portraits || []).length, `duplicate portrait phase on ${ch.id}`);
      for (const sid of ch.storyIds || []) assert.ok(storyIds.has(sid), `unknown story ${sid} on ${ch.id}`);
    }
    for (const st of index.stories) {
      assert.match(st.file, /^stories\/[a-z0-9-]+\.json$/);
      assert.ok(fs.existsSync(path.join(root, 'library', st.file)), `missing story file ${st.file}`);
    }
    const hScene = index.stories.find((s: any) => s.id.includes('h2-r18')) || index.stories.find((s: any) => s.id.includes('h1-r18'));
    assert.ok(hScene, 'expected R18 H script in index');
    const sd = JSON.parse(fs.readFileSync(path.join(root, 'library', hScene.file), 'utf8'));
    assert.ok(sd.rows.length > 10);
    assert.ok(sd.rows.some((r: any) => (r.video && /\.mp4$/.test(r.video)) || (r.bg && r.bg.startsWith('chara/'))), 'R18 H script should render mp4 stage video or character CG');
    assert.ok(fs.existsSync(path.join(root, 'metadata', 'stands.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('kamipuri_r HTTP service handles status, validation and on-demand media resolve', async () => {
  const root = makeTempRoot();
  try {
    initializeData(root);
    restoreSeed(root);
    let fetchCount = 0;
    const imgBytes = await sharp({ create: { width: 64, height: 64, channels: 3, noise: { type: 'gaussian', mean: 120, sigma: 40 } } }).webp().toBuffer();
    const fakeFetch = async (_url: string) => {
      fetchCount++;
      return new Response(imgBytes, { status: 200 });
    };
    const svc = createService({ root, origin: 'http://127.0.0.1:8787', fetchResource: fakeFetch } as any);
    const call = (url: string, init?: RequestInit) => svc.handle(new Request(`http://127.0.0.1:8787${url}`, init));

    const badKind = await call('/api/media-resolve?k=bogus&u=bg/x.webp');
    assert.equal(badKind?.status, 400);
    const unknownRole = await call('/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'nope', scope: 'all' }),
    });
    assert.equal(unknownRole?.status, 404);

    const first = await call(`/api/media-resolve?k=image&u=${encodeURIComponent('bg/dormitory_cafeteria.webp')}`);
    assert.equal(first?.status, 200);
    const j1 = await first!.json();
    assert.ok(fs.existsSync(path.join(root, 'library', j1.file)));
    const second = await call(`/api/media-resolve?k=image&u=${encodeURIComponent('bg/dormitory_cafeteria.webp')}`);
    const j2 = await second!.json();
    assert.equal(j1.file, j2.file);
    assert.equal(fetchCount, 1, 'second resolve should reuse cached file without downloading again');

    // Offline reverse-lookup heal via media/... path
    const heal = await call(`/api/media-resolve?k=image&u=${encodeURIComponent(j1.file)}`);
    assert.equal(heal?.status, 200);

    const okJob = await call('/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'main', scope: 'stories' }),
    });
    assert.equal(okJob?.status, 202);
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 100));
      const st = await (await call('/api/status'))!.json();
      if (st.state !== 'running') { assert.equal(st.state, 'ready'); return; }
    }
    assert.fail('stories collect job did not finish in 4s');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
