import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  loadSeed, normMediaRel, toKeyPath, flattenHScene,
  buildHStoryFile, buildChatStoryFile, extractLibrary
} from '../games/khe/src/catalog.ts';
import { parseSessionInput, CONSOLE_SNIPPET } from '../games/khe/src/session.ts';
import { jsonKeyPathForResPath } from '../games/khe/src/khe-api.ts';
import { decryptBin, decryptJsonBin, encryptParamEcb, sniffExtAndMime } from '../games/khe/src/source.ts';
import { catalogCharacters, roleContent, readRoute, routeHash } from '../games/khe/viewer/profile.ts';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'clh-khe-test-'));
}

test('khe seed contains all unlocked + locked H scenes, characters and chat stories', () => {
  const seed = loadSeed();
  assert.equal(seed.characters.length, 884);
  assert.equal(seed.chatStories.length, 206);
  assert.equal(seed.hStories.length, 86);
  const locked = seed.hStories.filter(h => Number(h.meta?.isUnlock) !== 1);
  assert.ok(locked.length > 50, `expected many un-locked H scenes bundled in seed, got ${locked.length}`);
  const charIds = new Set(seed.characters.map(c => c.id));
  for (const h of seed.hStories) assert.ok(charIds.has(h.heroId), `heroId ${h.heroId} must match a character id`);
});

test('khe H timeline flattening offsets relative block keys and normalizes keyPaths', () => {
  const seed = loadSeed();
  const sample = seed.hStories.find(h => h.id === 'h_149_138_78') || seed.hStories[0];
  const flat = flattenHScene(sample);
  assert.ok(flat.items.length > 10);
  assert.ok(flat.durationMs > 60000, `expected multi-minute full timeline, got ${flat.durationMs}`);
  for (const it of flat.items) {
    assert.ok(it.start >= 0 && Number.isFinite(it.start));
    if (it.keyPath) assert.ok(it.keyPath.startsWith('khe/'), `keyPath must start with khe/: ${it.keyPath}`);
  }
  const sorted = [...flat.items].sort((a, b) => a.start - b.start);
  assert.deepEqual(flat.items.map(i => i.start), sorted.map(i => i.start));

  assert.equal(normMediaRel('mg/remote/other1/audio', 'v_01'), 'khe/mg/remote/other1/audio/v_01');
  assert.equal(normMediaRel('khe/mg/remote/other1/audio', 'v_01.mp3'), 'khe/mg/remote/other1/audio/v_01.mp3');
  assert.equal(toKeyPath('other1_khe_img_w.png'), 'khe/other1_khe_img_w.png');
  assert.equal(toKeyPath('khe/mg/remote/other1/img/x.png'), 'khe/mg/remote/other1/img/x.png');
  assert.equal(jsonKeyPathForResPath('khe/mg/remote/other1/jsons/a.json'), 'khe/mg/remote/other1/jsons/a.json');
});

test('khe story file builders produce h-scene and chat payloads', () => {
  const root = tmpRoot();
  try {
    const seed = loadSeed();
    const hf = buildHStoryFile(root, seed.hStories[0]);
    assert.equal(hf.kind, 'h-scene');
    assert.ok(Array.isArray(hf.items) && Array.isArray(hf.lines));
    const cf = buildChatStoryFile(seed.chatStories[0]);
    assert.equal(cf.kind, 'chat');
    assert.ok(Array.isArray(cf.rows) && cf.rows.length > 0);

    const idx = extractLibrary(root);
    assert.equal(idx.characters.length, 886);
    assert.equal(idx.stories.length, 292);
    assert.ok(idx.skeletons.length > 800);
    assert.ok(fs.existsSync(path.join(root, 'library/stories', `${seed.hStories[0].id}.json`)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('khe session parsing and console snippet (iframe-safe DOM panel, no alert)', () => {
  const fakeJwt = (payload: object) => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}.signature12345678`;
  };
  const platJwt = fakeJwt({ platform_id: 'dmm', exp: Math.floor(Date.now() / 1000) + 3600 });
  const ptok = fakeJwt({ server_id: 40, exp: Math.floor(Date.now() / 1000) + 3600 });
  const p1 = parseSessionInput(JSON.stringify({ token: ptok, platJwt }))!;
  assert.equal(p1.ptok, ptok);
  assert.equal(p1.platJwt, platJwt);
  const p2 = parseSessionInput(platJwt)!;
  assert.equal(p2.platJwt, platJwt);

  assert.ok(!CONSOLE_SNIPPET.includes('alert('), 'snippet must not rely on alert (blocked in non-top iframe)');
  assert.ok(CONSOLE_SNIPPET.includes('createElement("div")'), 'snippet renders a DOM floating panel');
});

test('khe AES-128-CBC .bin decryption and AES-128-ECB param encryption', () => {
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const plain = Buffer.from('{"hello":"神妖伝","items":[1,2,3]}', 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const enc = Buffer.concat([iv, cipher.update(plain), cipher.final()]);
  assert.deepEqual(decryptBin(enc, key.toString('base64')), plain);
  assert.deepEqual(decryptBin(enc, key.toString('hex')), plain);

  // gzip compressed JSON 解密
  const gzPlain = zlib.gzipSync(plain);
  const gc = crypto.createCipheriv('aes-128-cbc', key, iv);
  const gzEnc = Buffer.concat([iv, gc.update(gzPlain), gc.final()]);
  assert.deepEqual(decryptJsonBin(gzEnc, key.toString('base64')), JSON.parse(plain.toString('utf8')));

  const st = 'ST_0123456789abcdef_SERVICETOKEN';
  const ecbB64 = encryptParamEcb('{"heroId":"149_77"}', st);
  const dec = crypto.createDecipheriv('aes-128-ecb', Buffer.from(st.slice(-16)), null);
  const decOut = Buffer.concat([dec.update(Buffer.from(ecbB64, 'base64')), dec.final()]).toString('utf8');
  assert.equal(decOut, '{"heroId":"149_77"}');

  assert.equal(sniffExtAndMime(Buffer.from('89504e470d0a1a0a00000000', 'hex')).ext, 'png');
});

test('khe viewer profile routing and role content mapping', () => {
  const root = tmpRoot();
  try {
    const idx = extractLibrary(root);
    const groupH = idx.characters.find((c: { id: string }) => c.id === 'group-h-all')!;
    const groupC = idx.characters.find((c: { id: string }) => c.id === 'group-chat-all')!;
    assert.equal(roleContent(idx, groupH).stories.length, 86);
    assert.equal(roleContent(idx, groupC).stories.length, 206);

    const charWithH = idx.characters.find((c: { storyIds?: string[]; kind?: string }) => (c.storyIds || []).length > 0 && c.kind !== 'group')!;
    assert.ok(roleContent(idx, charWithH).stories.length >= charWithH.storyIds.length);
    assert.ok(catalogCharacters(idx, { rarity: '5' }).every((c: { rarityId?: string }) => c.rarityId === '5'));
    assert.equal(routeHash('characters', '149_138', 'stories'), '#characters/149_138/stories');
    assert.deepEqual(readRoute('#characters/149_138/stories'), { tab: 'characters', id: '149_138', section: 'stories' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('khe viewer module builds and registers on CharacterVault', () => {
  const code = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { buildViewer } = require('./tools/build-viewer.ts');
    console.log(JSON.stringify(buildViewer({ ids: ['khe'], shell: false })));
  `], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 60000 });
  assert.equal(code.status, 0, code.stderr);
  const modFile = path.resolve(__dirname, '../games/khe/dist/module.js');
  const src = fs.readFileSync(modFile, 'utf8');
  assert.ok(src.includes('CharacterVault') || src.includes('register'));
});
