import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { bundleHashName, bundleUrl, portraitLogical, cgSpineLogical, BUNDLE_MAP_LOGICAL_NAMES } from '../games/zonenova/src/config.ts';
import { canonicalId, collectionScope } from '../games/zonenova/src/catalog.ts';
import { safeName, SUPPORTED_MEDIA_KINDS } from '../games/zonenova/src/media.ts';
import { initializeData, closeUnityWorkers } from '../games/zonenova/src/index.ts';
import { resolveMedia } from '../games/zonenova/src/media.ts';

function readSeed(): { version: number; game: string; files: Record<string, any> } {
  const seedPath = path.resolve(__dirname, '../games/zonenova/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath), 'seed/catalog.json.gz must exist');
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8'));
}

test('zonenova URL hash and logical name conventions match reverse-engineered MD5 rule', () => {
  assert.equal(bundleHashName('version.json'), '1D330B2007429978055B6EF9BBB58A15');
  assert.equal(portraitLogical(3001), 'prefab/characterspine/portrait/3001');
  assert.equal(cgSpineLogical(4001, 2), 'prefab/characterspine/cg/2/4001');
  assert.ok(bundleUrl('version.json').startsWith('https://d23odp11837l0m.cloudfront.net/amgameassetDMM/Prod/AssetBundles/WebGL/'));
  assert.ok(bundleUrl('version.json').endsWith('/1D330B2007429978055B6EF9BBB58A15.ab'));
  assert.ok(BUNDLE_MAP_LOGICAL_NAMES.length >= 5);
});

test('zonenova id/scope/safeName validation rejects traversal and unknown scopes', () => {
  assert.equal(canonicalId('4001'), '4001');
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('../etc'), null);
  assert.equal(canonicalId('4001/2'), null);
  assert.equal(collectionScope('motions'), 'motions');
  assert.throws(() => collectionScope('drop_table'));
  const sn = safeName('../../foo bar:*?.png');
  assert.ok(!sn.includes('/') && !sn.includes('\\') && !sn.includes(':'));
  assert.equal(sn, '.._.._foo_bar___.png');
  assert.ok(SUPPORTED_MEDIA_KINDS.includes('cg') && SUPPORTED_MEDIA_KINDS.includes('voice'));
});

test('zonenova seed bundles all characters, locked H stories and interactive CG configs without auth', () => {
  const seed = readSeed();
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'zonenova');
  const index = seed.files['library/index.json'];
  const chars = index.characters.filter((c: { id: string }) => c.id !== 'main');
  assert.equal(chars.length, 74);
  assert.ok(chars.some((c: { id: string; name: string }) => c.id === '4001' && c.name === 'ナイヤ'));

  const stories = index.stories;
  assert.equal(stories.length, 619);
  const hStories = stories.filter((s: { category: string }) => s.category === 'h');
  assert.ok(hStories.length >= 140, `expected unlocked H stories in seed, got ${hStories.length}`);
  const h40011 = stories.find((s: { id: string }) => s.id === '40011');
  assert.ok(h40011 && h40011.characters.includes('4001'));
  assert.ok(seed.files['library/stories/40011.json'].steps.length > 30);
  assert.ok(seed.files['library/stories/40011.json'].steps.some((s: { voice?: string }) => s.voice && s.voice.startsWith('4001_')));

  const icg = seed.files['metadata/zn-icg.json'];
  assert.equal(icg.length, 130);
  assert.ok(icg.every((it: { States?: unknown[]; EndingStates?: unknown[] }) => Array.isArray(it.States) && it.States.length > 0 && Array.isArray(it.EndingStates)));
});

test('zonenova story step format includes slots, animMap and Japanese + Chinese text', () => {
  const seed = readSeed();
  const s11 = seed.files['library/stories/11.json'];
  assert.ok(s11.steps.length > 10);
  const withSlot = s11.steps.find((s: { slots: unknown[] }) => s.slots.length > 0);
  assert.ok(Array.isArray(withSlot.slots[0]) && withSlot.slots[0].length >= 3);
  assert.ok(withSlot.t && typeof withSlot.t === 'string');
  assert.ok(s11.steps.some((s: { anim?: number[][] }) => Array.isArray(s.anim) && s.anim.length > 0));
  const s40011 = seed.files['library/stories/40011.json'];
  assert.ok(s40011.steps.some((s: { animMap?: Record<string, string> }) => s.animMap && Object.keys(s.animMap).length > 0));
});

test('zonenova initializeData restores seed on temp root and resolveMedia rejects bad input / uses cache', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clh-zonenova-test-'));
  try {
    initializeData(tmp);
    const index = JSON.parse(fs.readFileSync(path.join(tmp, 'library', 'index.json'), 'utf8'));
    assert.equal(index.characters.filter((c: { id: string }) => c.id !== 'main').length, 74);
    assert.ok(fs.existsSync(path.join(tmp, 'library', 'metadata', 'zn-icg.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'library', 'metadata', 'zn-asset-maps.json')));

    await assert.rejects(() => resolveMedia(tmp, 'portrait', '../../escape'), /无效/);
    await assert.rejects(() => resolveMedia(tmp, 'cg', '4001:abc'), /无效/);

    // Cached spine manifest short-circuits network completely.
    const dir = path.join(tmp, 'library', 'media', 'spine', 'portrait', '4001');
    fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(dir, '4001.skel'), Buffer.from('skel'));
    fs.writeFileSync(path.join(dir, '4001.atlas'), Buffer.from('atlas'));
    fs.writeFileSync(path.join(dir, 'pages', '4001.png'), Buffer.from('png'));
    const manifest = {
      kind: 'spine',
      dir: 'media/spine/portrait/4001',
      skel: 'media/spine/portrait/4001/4001.skel',
      atlas: 'media/spine/portrait/4001/4001.atlas',
      pages: [{ name: '4001', file: 'media/spine/portrait/4001/pages/4001.png', width: 100, height: 100 }],
    };
    fs.writeFileSync(path.join(dir, 'spine-manifest.json'), JSON.stringify(manifest));
    const cached = await resolveMedia(tmp, 'portrait', '4001');
    assert.equal(cached.kind, 'spine');
    assert.equal((cached as { skel: string }).skel, manifest.skel);
  } finally {
    closeUnityWorkers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
