import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseScript, compileScript, parseStoryTitle } from '../games/sweethomemaid_r/src/script.ts';
import { canonicalId, collectionScope, storyIdFromRel } from '../games/sweethomemaid_r/src/catalog.ts';
import { createService } from '../games/sweethomemaid_r/src/index.ts';

test('sweethomemaid_r script parser handles BOM, args, arrays and $$ binding', () => {
  const sample = '﻿// 注释\n@PlayBgm\n$$Sound/BGM005\n@ShowBg,Bg_0046_01\n@ShowCast,彩葉,1,通常,,0\n@ShowCastMessage,彩葉\nおはよう！\nようこそ\n$$Voice/Common/Adv/Chara102/voice_102_047';
  const recs = parseScript(sample);
  assert.equal(recs.length, 4);
  const bgm = recs.find(r => r.method === 'PlayBgm');
  assert.ok(bgm);
  assert.equal(bgm?.fileName, 'Sound/BGM005');
  const msg = recs.find(r => r.method === 'ShowCastMessage');
  assert.equal(msg?.text, 'おはよう！\nようこそ');
  assert.equal(msg?.fileName, 'Voice/Common/Adv/Chara102/voice_102_047');
});

test('compileScript strips Skit micro-commands and preserves multi-track slots', () => {
  const adv = JSON.parse(fs.readFileSync(path.resolve('parsed-data/sweethomemaid_r/metadata/advconfig.json'), 'utf8'));
  const text = [
    '@ShowBg\n$$Bg_0046_01',
    '@ShowCast,いろは,1,通常,,0',
    '@PlaySe\n$$Sound/SE091',
    '@ShowCastMessage,いろは\nこんにちは\n$$Voice/test/voice_001',
    '@ShowStill,Card/card107054/still107054,Image',
    '@PlayStillAnimation,animation_01',
    '@ShowCastMessage,\n次のページ',
    '@HideCast,いろは'
  ].join('\n');
  const c = compileScript(text, adv);
  const last = c.frames[c.frames.length - 1];
  assert.ok(last && c.frames.length >= 1);
  assert.ok(c.voices.includes('Voice/test/voice_001'));
  assert.ok(c.bgPaths.includes('Adv/Bg/Bg_0046_01'));
  assert.ok(c.sePaths.includes('Sound/SE091'));
  assert.ok(c.stills.some(s => s.path === 'Card/card107054/still107054'));
  assert.ok(c.frames.some(f => f.casts.some(v => v.tracks.length > 0)));
  assert.equal(last.still?.anim, 'animation_01');
});

test('parseStoryTitle extracts Japanese corner bracket titles', () => {
  assert.equal(parseStoryTitle('//★好感度Aパート　タイトル「お風呂はきらい」\n@ShowBg,a', 'x.txt'), 'お風呂はきらい（好感度Aパート）');
});

test('catalog helpers validate ids and scopes', () => {
  assert.equal(canonicalId('iroha'), 'iroha');
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('../etc'), null);
  assert.equal(collectionScope('portraits'), 'portraits');
  assert.throws(() => collectionScope('bogus'));
  assert.equal(storyIdFromRel('Main/storyM00101'), 'main-storym00101');
});

test('seed bundle is valid and under initializeGameData budget', { skip: !fs.existsSync(path.resolve('games/sweethomemaid_r/seed/catalog.json.gz')) }, () => {
  const raw = gunzipSync(fs.readFileSync(path.resolve('games/sweethomemaid_r/seed/catalog.json.gz')), { maxOutputLength: 128 * 1024 ** 2 });
  const seed = JSON.parse(raw.toString('utf8'));
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'sweethomemaid_r');
  assert.ok(seed.files['library/index.json']);
  assert.ok(seed.files['metadata/catalog.json']);
  for (const key of Object.keys(seed.files)) {
    assert.match(key, /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/);
  }
  const storyKeys = Object.keys(seed.files).filter(k => k.startsWith('library/stories/'));
  assert.equal(storyKeys.length, 2422);
});

test('service rejects invalid collect ids and bad media params without network', async () => {
  const root = path.resolve('parsed-data/sweethomemaid_r');
  const origin = 'http://127.0.0.1:1';
  const svc = createService({ root, origin, fetchResource: fetch });
  const badCollect = await svc.handle(new Request(`${origin}/api/collect`, { method: 'POST', body: JSON.stringify({ id: '../../x', scope: 'all' }), headers: { 'content-type': 'application/json' } }));
  assert.equal(badCollect?.status, 400);
  const badMedia = await svc.handle(new Request(`${origin}/api/media-resolve?k=image&u=`));
  assert.equal(badMedia?.status, 400);
});
