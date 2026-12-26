import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createService, initializeData, restoreSeed } from '../games/seicone/src/index.ts';
import { createRemoteSource } from '../games/seicone/src/source.ts';
import { unzipEntry } from '../games/seicone/src/zip.ts';
import { collectionScope, GAME_ID } from '../games/seicone/src/constants.ts';
import { profile, catalogCharacters, readRoute, routeHash, roleContent } from '../games/seicone/viewer/profile.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'seicone-test-'));
}

function makeTinyStoredZip(name: string, text: string): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const data = Buffer.from(text, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const localFull = Buffer.concat([local, nameBuf, data]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const centralFull = Buffer.concat([central, nameBuf]);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralFull.length, 12);
  end.writeUInt32LE(localFull.length, 16);
  return Buffer.concat([localFull, centralFull, end]);
}

test('seicone seed bundle is well-formed and complete', () => {
  const seedFile = path.resolve('games/seicone/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz exists');
  const seed = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(seed.version, 1);
  assert.equal(seed.game, GAME_ID);
  const index = seed.files['library/index.json'] as { characters: any[]; stories: any[] };
  assert.ok(index.characters.length >= 78, `expected >=78 characters, got ${index.characters.length}`);
  assert.ok(index.stories.length >= 200, `expected >=200 stories, got ${index.stories.length}`);
  for (const s of index.stories) {
    const st = seed.files[`library/${s.file}`] as { dialogList: any[]; title: string };
    assert.ok(st && Array.isArray(st.dialogList) && st.dialogList.length > 0, `story ${s.id} bundled`);
    for (const r of st.dialogList) {
      assert.equal(typeof r.text, 'string');
      assert.ok(!r.text.includes('|C:'), 'rich color tags cleaned');
    }
  }
  const heroCount = index.characters.filter(c => String(c.id).startsWith('hero-')).length;
  assert.equal(heroCount, 76);
  for (const c of index.characters) {
    const phases = (c.portraits || []).map((p: any) => p.phase);
    assert.equal(new Set(phases).size, phases.length, `unique phases for ${c.id}`);
  }
});

test('fresh dataRoot restores from seed and profile contract works', () => {
  const tmp = tmpDir();
  try {
    assert.equal(restoreSeed(tmp), true);
    initializeData(tmp);
    assert.ok(fs.existsSync(path.join(tmp, 'project.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'library/index.json')));

    const library = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    profile.prepareLibrary(library);
    assert.equal(profile.features.presentation, true);
    const all = catalogCharacters(library, {});
    assert.equal(all.length, 79);
    const cai = catalogCharacters(library, { rarity: 'cai' });
    assert.ok(cai.length > 0 && cai.every((c: any) => c.rarityId === 'cai'));
    const searched = catalogCharacters(library, { query: 'ヘリオス' });
    assert.ok(searched.some((c: any) => c.id === 'hero-1024'));
    const dyn = catalogCharacters(library, { dynamicOnly: true });
    assert.ok(dyn.length >= 20);

    const hash = routeHash('characters', 'hero-1024', 'stories');
    assert.deepEqual(readRoute(hash), { tab: 'characters', id: 'hero-1024', section: 'stories' });
    assert.deepEqual(readRoute('#characters/main/presentation'), { tab: 'characters', id: 'main', section: 'stories' });

    const hero1024 = library.characters.find((c: any) => c.id === 'hero-1024');
    const content = roleContent(library, hero1024);
    assert.ok(content.portraits.length >= 3);
    assert.ok(content.motions.some((m: any) => m.kind === 'scene' && m.lines?.length));
    assert.ok(content.motions.some((m: any) => m.kind === 'video' && m.video));
    assert.ok(content.stories.length >= 4 && content.stories.every((s: any) => s.downloaded === undefined));
    assert.ok(content.voices.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('service API validation and media-resolve caching / URL fallback (mocked fetch)', async () => {
  const tmp = tmpDir();
  try {
    initializeData(tmp);
    const fetchCalls: string[] = [];
    const mockFetch = async (input: any) => {
      const url = String(input);
      fetchCalls.push(url);
      if (url.includes('/resources/YH_luoji1/')) {
        return new Response('not found', { status: 404 });
      }
      if (url.endsWith('.mp4')) {
        const buf = Buffer.alloc(8192, 0x61);
        buf.write('ftypisom', 4);
        return new Response(buf, { status: 200 });
      }
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(256, 1)]);
      return new Response(png, { status: 200 });
    };

    const svc = createService({ root: tmp, origin: 'http://t.test', fetchResource: mockFetch } as any);
    const badKind = await svc.handle(new Request('http://t.test/api/media-resolve?k=exe&u=x'));
    assert.equal(badKind?.status, 400);
    const missingImg = await svc.handle(new Request('http://t.test/api/media-resolve?k=image&u=no-such-key'));
    assert.equal(missingImg?.status, 404);
    const badScope = await svc.handle(new Request('http://t.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'hero-1024', scope: 'nope' }),
    }));
    assert.equal(badScope?.status, 400);
    assert.throws(() => collectionScope('bogus'));
    assert.equal(collectionScope('ui'), 'all');
    assert.equal(collectionScope('motions'), 'motions');

    const status = await svc.handle(new Request('http://t.test/api/status'));
    assert.equal((await status?.json()).state, 'idle');

    // Video download + local cache hit
    const v1 = await svc.handle(new Request('http://t.test/api/media-resolve?k=video&u=ttg_w_taiyangshen02.mp4'));
    assert.equal(v1?.status, 200);
    const vj = await v1?.json();
    assert.ok(vj.file.startsWith('media/video/'));
    assert.equal(vj.url, `library/${vj.file}`);
    const before = fetchCalls.length;
    const v2 = await svc.handle(new Request('http://t.test/api/media-resolve?k=video&u=ttg_w_taiyangshen02.mp4'));
    assert.equal((await v2?.json()).file, vj.file);
    assert.equal(fetchCalls.length, before, 'cached video served without network fetch');

    // resources -> resources-test automatic fallback
    const remote = createRemoteSource(mockFetch as any);
    const buf = await remote.fetchBuffer('https://isekai-x-cdn.ingame.jp/resources/YH_luoji1/test_payload.bin');
    assert.ok(buf.length > 0);
    assert.ok(fetchCalls.some(u => u.includes('/resources-test/YH_luoji1/test_payload.bin')), 'tried resources-test fallback');

    // Unknown collect id -> 404 (no background job started)
    const unknownId = await svc.handle(new Request('http://t.test/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'hero-999999', scope: 'stories' }),
    }));
    assert.equal(unknownId?.status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ZIP parser extracts stored JSON entries', () => {
  const payload = JSON.stringify({ HeroConfig: { '1024': { name: 'ヘリオス' } } });
  const zip = makeTinyStoredZip('config.zz', payload);
  const entry = unzipEntry(zip, 'config.zz');
  assert.equal(entry.name, 'config.zz');
  const parsed = JSON.parse(entry.data.toString('utf8'));
  assert.equal(parsed.HeroConfig['1024'].name, 'ヘリオス');
});

test('live CDN anonymous fetch of verc.ios and JP config.zz works without auth', { timeout: 120_000 }, async () => {
  const remote = createRemoteSource();
  const data = await remote.loadGameData(false);
  assert.ok(data.ver.skeleton.hero, 'skeleton manifest present');
  assert.equal(data.config.HeroConfig['1024'].name, 'ヘリオス');
  assert.ok(Object.keys(data.config.HeroDatingWelfareSpecialConfig).length > 20);
});
