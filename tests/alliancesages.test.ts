import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { decryptTableEntry, TABLE_KEY, TABLE_IV } from '../games/alliancesages/src/crypto.ts';
import { collectionScope } from '../games/alliancesages/src/collect.ts';
import { compileStoryLines, mergeCompiledSegments, resolveVoiceRef } from '../games/alliancesages/src/story.ts';
import { createService } from '../games/alliancesages/src/index.ts';
import profile, { roleContent, readRoute, catalogCharacters } from '../games/alliancesages/viewer/profile.ts';
import { initializeGameData } from '../app/initialize.ts';
import { createRegistry } from '../app/index.ts';

test('AES-256-CBC table decrypt with PKCS7', () => {
  const payload = { ja: [{ id: 1001, name: 'テスト' }], n: '✓'.repeat(30) };
  const cipher = crypto.createCipheriv('aes-256-cbc', TABLE_KEY, TABLE_IV);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const b64 = enc.toString('base64');
  const out = decryptTableEntry(Buffer.from(b64, 'utf8'));
  assert.equal(out.n, payload.n);
});

test('collectionScope normalizes supported scopes', () => {
  assert.equal(collectionScope('all'), 'all');
  assert.equal(collectionScope('motions'), 'motions');
  assert.equal(collectionScope('stories'), 'stories');
  assert.throws(() => collectionScope('weird'));
});

test('compileStoryLines handles bg, bgm, voice, spine commands and branch options', () => {
  const ctx = {
    fileLowerMap: new Map([['cv_1001', 'cv_1001']]),
    bundleNames: ['cv_1001', 'hscene'],
    cardCvByFace: new Map([[1001, 'cv_1001']]),
  };
  const raw = [
    { name: 'アイリス', faceID: 1001, message: 'こんにちは', cv: 'cv_1001/voice_001' },
    { message: '背景とBGM', background: '01', music: 'magical' },
    { message: '動くよ', faceID: 1001, skin: '01', skinAnimate: ['emo_wink'] },
    { command: 'switch', option: [{ message: '選択肢A', to: 'a1' }, { message: '選択肢B', to: 'b1' }] },
  ];
  const out = compileStoryLines(raw, ctx as any);
  assert.ok(out.lines.length >= 3);
  const first = out.lines.find((l: any) => l.t && l.t.includes('こんにちは'));
  assert.ok(first, 'dialogue line present');
  assert.equal(first!.v, 'cv_1001/voice_001');
  const merged = mergeCompiledSegments([{ label: 'part1', result: out }]);
  assert.ok(merged.lines.length >= 3);
  assert.ok(typeof resolveVoiceRef('cv_1001/voice_001', undefined, ctx as any) === 'string');
});

test('seed restores full catalog and viewer profile contract holds', () => {
  const seedFile = path.resolve('games/alliancesages/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz built');
  const rawSeed = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(rawSeed.version, 1);
  assert.equal(rawSeed.game, 'alliancesages');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-test-'));
  try {
    const game = { id: 'alliancesages', name: 'アライアンスセージス R', label: 'アライアンスセージス', root: path.resolve('games/alliancesages'), revision: 'test', stylesheet: true };
    initializeGameData(game, tmp);
    const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.ok(idx.characters.length > 300);
    assert.ok(idx.stories.length > 4000);
    const mainEntry = idx.characters.find((c: any) => c.id === 'main');
    assert.ok(mainEntry);
    const sampleChar = idx.characters.find((c: any) => c.id !== 'main' && (c.stories?.length || idx.stories.some((s: any) => s.character === c.id)));
    assert.ok(sampleChar, 'has at least one character with stories');
    const rc = roleContent(idx, sampleChar);
    assert.ok(rc.stories.length > 0);

    const sampleStoryMeta = rc.stories[0];
    const story = JSON.parse(fs.readFileSync(path.join(tmp, 'library', sampleStoryMeta.file), 'utf8'));
    assert.ok(Array.isArray(story.lines) && story.lines.length > 0);
    assert.ok(story.lines.some((l: any) => l.t));

    assert.equal(readRoute('#characters/1001/stories').id, '1001');
    assert.equal(readRoute('#characters/1001/stories').section, 'stories');
    assert.equal(readRoute('#characters/main/stories').section, 'stories');
    assert.equal(typeof profile.Player, 'function');
    assert.ok(catalogCharacters(idx, { query: sampleChar.name.slice(0, 2) }).length >= 1);

    const reg = createRegistry(path.resolve('games'));
    assert.ok(reg.get('alliancesages'), 'registry discovers alliancesages');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('service media-resolve validates kinds and origin', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-svc-'));
  try {
    const svc = createService({ root: tmp, origin: 'http://localhost', fetchResource: async () => new Response('no', { status: 404 }) });
    const badKind = await svc.handle(new Request('http://localhost/api/media-resolve?k=hack&u=x'));
    assert.equal(badKind?.status, 400);
    const status = await svc.handle(new Request('http://localhost/api/status'));
    assert.equal(status?.status, 200);
    const other = await svc.handle(new Request('http://other.test/api/status'));
    assert.equal(other, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
