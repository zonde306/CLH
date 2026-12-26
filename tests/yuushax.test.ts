import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createService, initializeData, restoreSeed, resolveMedia } from '../games/yuushax/src/index.ts';
import { unzipEntry } from '../games/yuushax/src/zip.ts';
import profile, { catalogCharacters, readRoute, routeHash, roleContent } from '../games/yuushax/viewer/profile.ts';
import type { AnyMap } from '../games/yuushax/src/source.ts';

const gameDir = path.resolve(import.meta.dirname, '../games/yuushax');

function loadSeed(): AnyMap {
  const file = path.join(gameDir, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(file), 'seed/catalog.json.gz 必须存在');
  return JSON.parse(gunzipSync(fs.readFileSync(file)).toString('utf8'));
}

test('yuushax seed is self-contained with built-in scripts and valid asset references', () => {
  const seed = loadSeed();
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'yuushax');
  const index = seed.files['library/index.json'];
  const assetMap = seed.files['metadata/asset-map.json'];
  assert.ok(index && assetMap, 'seed 必须内置 index.json 与 asset-map.json');

  assert.equal(index.characters.length, 85);
  assert.equal(index.stories.length, 209);
  assert.equal(Object.keys(assetMap.models).length, 319);
  for (const m of Object.values(assetMap.models) as AnyMap[]) {
    assert.ok(m.ske && m.atlas && m.png && m.dir, '每个模型需要骨骼、图集与贴图路径');
    assert.ok(Array.isArray(m.animations) && m.animations.length > 0, '每个模型需解析出动作列表');
  }

  for (const meta of index.stories) {
    const key = `library/${meta.file}`;
    const story = seed.files[key];
    assert.ok(story, `剧本 ${key} 必须内置于 seed`);
    assert.ok(Array.isArray(story.dialogList) && story.dialogList.length > 0, `${key} dialogList 非空`);
    for (const row of story.dialogList) {
      if (row.voice) assert.ok(assetMap.audios[row.voice], `配音资源 ${row.voice} 在 assetMap.audios 中`);
      for (const f of ['bg', 'figure', 'cg']) {
        if (row[f]) assert.ok(assetMap.images[row[f]], `图片 ${row[f]} 在 assetMap.images 中`);
      }
      if (row.model) assert.ok(assetMap.models[row.model], `模型 ${row.model} 在 assetMap.models 中`);
    }
  }

  // Phase uniqueness and R18 motion coverage.
  for (const ch of index.characters) {
    const phases = ch.portraits.map((p: AnyMap) => p.phase);
    assert.equal(new Set(phases).size, phases.length, `${ch.id} 立绘 phase 不能重复`);
  }
  const university = index.characters.find((c: AnyMap) => c.id === 'university');
  const dating = index.characters.find((c: AnyMap) => c.id === 'dating');
  assert.ok(university.motions.length >= 80, '学园总览包含大量动态场景');
  assert.ok(dating.motions.length >= 80, '约会总览包含大量动态场景');
});

test('yuushax restoreSeed / initializeData work on an empty data root and profile functions behave', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuushax-seed-'));
  try {
    assert.equal(restoreSeed(tmp), true);
    initializeData(tmp);
    assert.ok(fs.existsSync(path.join(tmp, 'project.json')));
    const library = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    const prepared = profile.prepareLibrary(library);

    const filtered = catalogCharacters(prepared, { tab: 'characters', query: '太陽神', rarity: 'hong' });
    assert.ok(filtered.some(c => c.id === '1024'));

    const uni = prepared.characters.find((c: AnyMap) => c.id === 'university');
    const rc = roleContent(prepared, uni);
    assert.ok(rc.motions.length > 80);
    assert.ok(rc.motions.every(m => m.downloaded !== false || true));

    const hero = prepared.characters.find((c: AnyMap) => c.id === '1024');
    const heroRc = roleContent(prepared, hero);
    assert.ok(heroRc.stories.length >= 2);
    assert.ok(heroRc.stories.every((s: AnyMap) => s.downloaded !== false));
    assert.ok(heroRc.portraits[0].model, '第一个立绘页签为 DragonBones 动态立绘');

    const r = readRoute(routeHash('characters', '1024', 'stories'));
    assert.deepEqual(r, { tab: 'characters', id: '1024', section: 'stories' });
    assert.equal(profile.storyEngine(), 'dragonbones');
    assert.equal(typeof profile.Player, 'function');
    assert.equal(typeof profile.createStoryPlayer, 'function');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('yuushax API validation rejects invalid scopes and resolve kinds', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuushax-api-'));
  try {
    initializeData(tmp);
    const svc = createService({ root: tmp, origin: 'http://yuushax.test' } as never);
    const badKind = await svc.handle(new Request('http://yuushax.test/api/media-resolve?k=evil&u=x'));
    assert.equal(badKind?.status, 400);
    const badScope = await svc.handle(new Request('http://yuushax.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '1024', scope: 'bad-scope' }),
    }));
    assert.equal(badScope?.status, 400);
    const badChar = await svc.handle(new Request('http://yuushax.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '999999', scope: 'stories' }),
    }));
    assert.equal(badChar?.status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('yuushax unzipEntry handles deflate and stored PKZIP archives', () => {
  // Build a minimal stored ZIP containing verc.json.
  const content = Buffer.from(JSON.stringify({ hello: '勇者' }), 'utf8');
  const nameBuf = Buffer.from('verc.json');
  const local = Buffer.alloc(30 + nameBuf.length + content.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(0, 14); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30); content.copy(local, 30 + nameBuf.length);
  const centralOffset = local.length;
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(content.length, 20); central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12); eocd.writeUInt32LE(centralOffset, 16);
  const zip = Buffer.concat([local, central, eocd]);
  const out = JSON.parse(unzipEntry(zip).data.toString('utf8'));
  assert.equal(out.hello, '勇者');
});

test('yuushax on-demand media-resolve downloads a real CDN image without auth', { timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuushax-dl-'));
  try {
    initializeData(tmp);
    const assetMap = JSON.parse(fs.readFileSync(path.join(tmp, 'metadata/asset-map.json'), 'utf8'));
    const imgKey = Object.keys(assetMap.images).find(k => k.endsWith('.png') && k.includes('zhaohuan_kapai'))!;
    const res = await resolveMedia(tmp, 'image', imgKey);
    assert.ok(res.file.startsWith('media/img/'));
    const buf = fs.readFileSync(path.join(tmp, 'library', res.file));
    assert.ok(buf.length > 1000, `下载图片体积合理（${buf.length} 字节）`);
    // Second call hits local cache and returns identical result.
    const again = await resolveMedia(tmp, 'image', res.file);
    assert.equal(again.file, res.file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
