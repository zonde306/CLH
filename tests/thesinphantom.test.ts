import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { compileScene, resolveBgFile, resolveModelKey, type SeedScene, type CompilerContext } from '../games/thesinphantom/src/story-compiler.ts';
import { createService } from '../games/thesinphantom/src/index.ts';
import { bundleFileHash, bundleUrl, decodeVersionManifest } from '../games/thesinphantom/src/config.ts';
import { initializeGameData } from '../app/initialize.ts';
import type { GameInfo } from '../app/module.ts';

test('bundle URL and XOR version manifest codec round-trip', () => {
  assert.equal(bundleFileHash('abc').length, 32);
  assert.equal(bundleFileHash('abc'), bundleFileHash('abc').toUpperCase());
  assert.match(bundleUrl('prefab/characterspine/portrait/4001'), /^https:\/\/d20y12gip9twnd\.cloudfront\.net\/m5gameassetDMM\/Prod\/AssetBundles\/WebGL\/[0-9A-F]{32}\.ab$/);
  const obj = { assetBundleMetadatas: { a: { fileSizeInMB: 1.5 } }, version: 3 };
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const enc = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length; i++) enc[i] = plain[i] ^ (i % 63);
  assert.deepEqual(decodeVersionManifest(enc), obj);
});

test('story compiler preserves slots across rows, resolves 5001 CG fallback, emits bg/bgm deltas only', () => {
  const model = {
    skel: 'spine/cg/5001_3/model.skel', atlas: 'spine/cg/5001_3/model.atlas',
    pages: [{ name: 'a.png', file: 'spine/cg/5001_3/page_0.png' }],
    animations: ['1', '2', '3'], defaultAnimation: '1',
  };
  const portrait = {
    skel: 'spine/portrait/4001/model.skel', atlas: 'spine/portrait/4001/model.atlas',
    pages: [{ name: 'a.png', file: 'spine/portrait/4001/page_0.png' }],
    animations: ['1_idle'], defaultAnimation: '1_idle',
  };
  assert.equal(resolveModelKey('cg:5001:2', { 'cg:5001:3': model }), 'cg:5001:3');
  assert.equal(resolveBgFile('cs_5001_cg_1_bg', { cs_5001_cg_3_bg: 'bgs/cs_5001_cg_3_bg.png' }), 'bgs/cs_5001_cg_3_bg.png');

  const scene: SeedScene = {
    id: 50011, key: '50011', kind: 'h', adult: true, title: '测试', hOwner: 5001, cast: [5001], speakers: [],
    rows: [
      { o: 1, c2: [[1, 5001, 2, 1]], sp: '范紅綃', scid: 5001, tx: '一行目', bgm: 'bgm1', bg: 'cs_5001_cg_1_bg', c11: [[1, 0, 0, 0]], c12: [[1, 120, -200, 1.2, '1_idle', 1]], sfx: ['s1'], vo: ['v1'] },
      { o: 2, c2: [[1, 5001, 2, 1]], sp: '范紅綃', scid: 5001, tx: '二行目', bgm: 'bgm1', bg: 'cs_5001_cg_1_bg', c11: [[1, 0, 0, 0]], c12: [], sfx: [], vo: [] },
      { o: 3, c2: [], sp: '', scid: 0, tx: '', bgm: '', bg: '', c11: [], c12: [], sfx: ['s2'], vo: ['v2'] },
    ],
  };
  const ctx: CompilerContext = {
    models: { 'cg:5001:3': model, 'portrait:4001': portrait },
    bgFiles: { cs_5001_cg_3_bg: 'bgs/cs_5001_cg_3_bg.png' },
    bgmFiles: { bgm1: 'audio/bgm/bgm1.wav' },
    voFiles: { v1: 'audio/vo/v1.wav', v2: 'audio/vo/v2.wav' },
    sfxFiles: { s1: 'audio/sfx/s1.wav', s2: 'audio/sfx/s2.wav' },
  };
  const steps = compileScene(scene, ctx);
  assert.equal(steps.length, 3);
  assert.equal(steps[0].models[0].kind, 'cg');
  assert.equal(steps[0].models[0].skel, 'spine/cg/5001_3/model.skel');
  assert.equal(steps[0].models[0].x, 120);
  assert.equal(steps[0].bg, 'bgs/cs_5001_cg_3_bg.png');
  assert.equal(steps[0].bgm, 'audio/bgm/bgm1.wav');
  assert.equal(steps[0].voice?.[0], 'audio/vo/v1.wav');
  assert.equal(steps[0].sfx?.[0], 'audio/sfx/s1.wav');
  assert.equal(steps[1].bg, undefined);
  assert.equal(steps[1].bgm, undefined);
  assert.equal(steps[1].models.length, 1);
  assert.equal(steps[2].bg, null);
  assert.equal(steps[2].bgm, null);
  assert.equal(steps[2].models.length, 0);
  assert.equal(steps[2].sfx?.[0], 'audio/sfx/s2.wav');
});

test('createService serves /api/status and ignores unrelated requests', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sin-svc-'));
  try {
    fs.mkdirSync(path.join(root, 'state'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state', 'status.json'), JSON.stringify({ state: 'ready', characters: 31 }));
    const svc = createService({ root, origin: 'http://127.0.0.1:9999' });
    const res = await svc.handle(new Request('http://127.0.0.1:9999/api/status'));
    assert.equal(res?.status, 200);
    assert.equal((await res!.json() as { state: string }).state, 'ready');
    assert.equal(await svc.handle(new Request('http://127.0.0.1:9999/api/other')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seed/catalog.json.gz matches host initializeGameData contract and restores cleanly', () => {
  const gameRoot = path.resolve(__dirname, '..', 'games', 'thesinphantom');
  const seedFile = path.join(gameRoot, 'seed', 'catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed file missing');
  const seed = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8')) as { version: number; game: string; files: Record<string, unknown> };
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'thesinphantom');
  for (const key of Object.keys(seed.files)) {
    assert.match(key, /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/);
  }
  const tmpDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sin-seed-'));
  try {
    const projRoot = path.join(tmpDataRoot, 'thesinphantom');
    fs.mkdirSync(projRoot, { recursive: true });
    const gameInfo: GameInfo = {
      id: 'thesinphantom', name: '華京夜探', label: '華京夜探', root: gameRoot, revision: 'test', stylesheet: true,
    };
    assert.doesNotThrow(() => initializeGameData(gameInfo, projRoot));
    assert.ok(fs.existsSync(path.join(projRoot, 'library', 'index.json')));
    assert.ok(fs.existsSync(path.join(projRoot, 'project.json')));
    // Second run must be a no-op thanks to seed-state marker
    assert.doesNotThrow(() => initializeGameData(gameInfo, projRoot));
  } finally {
    fs.rmSync(tmpDataRoot, { recursive: true, force: true });
  }
});

test('local library integrity: 31 character cards, 307 stories, referenced assets all exist', (t) => {
  const root = path.resolve(__dirname, '..', 'parsed-data', 'thesinphantom');
  const idxFile = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(idxFile)) return t.skip('library not collected');
  const lib = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
  assert.equal(lib.characters.length, 31);
  assert.equal(lib.stories.length, 307);
  const relPaths = new Set<string>();
  for (const c of lib.characters) {
    if (c.icon) relPaths.add(c.icon);
    for (const p of c.portraits) if (p.file) relPaths.add(p.file);
    for (const m of c.motions) {
      relPaths.add(m.skel); relPaths.add(m.atlas);
      for (const pg of m.pages) relPaths.add(pg.file);
    }
    for (const v of c.voices) relPaths.add(v.file);
    for (const g of c.cg) relPaths.add(g.file);
  }
  let steps = 0, voiced = 0;
  for (const s of lib.stories) {
    const storyFile = path.join(root, 'library', s.file);
    assert.ok(fs.existsSync(storyFile));
    const d = JSON.parse(fs.readFileSync(storyFile, 'utf8'));
    for (const st of d.steps) {
      steps++;
      if (st.voice?.length) voiced++;
      for (const v of st.voice || []) relPaths.add(v);
      for (const b of st.sfx || []) relPaths.add(b);
      if (st.bgm) relPaths.add(st.bgm);
      if (st.bg) relPaths.add(st.bg);
      for (const m of st.models || []) relPaths.add(m.skel);
    }
  }
  assert.equal(steps, 9797);
  assert.equal(voiced, 1014);
  for (const rel of relPaths) {
    assert.ok(fs.existsSync(path.join(root, 'library', rel)), `missing asset: ${rel}`);
  }
});
