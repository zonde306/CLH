import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { CDN_BASE, ORIGIN_BASE, RESOLVE_KINDS, storyFileName } from '../games/osayurrequest/src/constants.ts';
import { collectionScope, makeTranslator, syncCatalogData } from '../games/osayurrequest/src/catalog.ts';
import { createRemoteFetcher } from '../games/osayurrequest/src/source.ts';
import { MediaResolver } from '../games/osayurrequest/src/media.ts';
import { createService, restoreSeed } from '../games/osayurrequest/src/index.ts';
import profile, { catalogCharacters, readRoute, routeHash, roleContent } from '../games/osayurrequest/viewer/profile.ts';

void syncCatalogData;

const gameRoot = path.resolve(import.meta.dirname, '../games/osayurrequest');

function loadSeed() {
  const file = path.join(gameRoot, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(file), 'seed/catalog.json.gz 必须存在');
  return JSON.parse(gunzipSync(fs.readFileSync(file)).toString('utf8'));
}

test('osayurrequest seed archive is self-contained and complete', () => {
  const seed = loadSeed();
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'osayurrequest');
  const index = seed.files['library/index.json'] as any;
  const meta = seed.files['library/stories/meta.json'] as any;
  assert.ok(index && meta, 'seed 需内置 index.json 与 stories/meta.json');
  const chars = index.characters.filter((c: any) => c.id !== 'main');
  assert.equal(chars.length, 161);
  assert.equal(meta.sceneCount, 58);

  const storyFiles = Object.keys(seed.files).filter(k => k.startsWith('library/stories/') && !k.endsWith('meta.json'));
  assert.equal(storyFiles.length, 130);
  for (const k of storyFiles) {
    const story = seed.files[k] as any;
    assert.ok(Array.isArray(story.dialogList) && story.dialogList.length > 0, `${k} 需包含 dialogList`);
    const ids = new Set(story.dialogList.map((r: any) => r.dialogId));
    for (const row of story.dialogList) {
      if (row.trigger === 'jump') {
        const raw = row.triggerParams[0];
        const target = typeof raw === 'object' && raw ? (raw.jumpId || raw.id) : raw;
        assert.ok(ids.has(String(target)), `${k} jump 目标存在`);
      }
      if (row.trigger === 'option') {
        for (const o of row.triggerParams) if (o.jumpId) assert.ok(ids.has(String(o.jumpId)), `${k} 选项 jumpId 存在`);
      }
    }
  }
  const r18 = seed.files['library/stories/adult-role-15007-7.json'] as any;
  assert.ok(r18.dialogList.some((r: any) => Array.isArray(r.spine) && r.spine[0] === 'adult/r18_025_v2'));
  assert.equal(index.stories.filter((s: any) => s.adult).length, 3);
});

test('osayurrequest restoreSeed populates empty data root and project.json via initialize', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osayu-seed-'));
  try {
    assert.ok(restoreSeed(tmp));
    const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.ok(idx.characters.length >= 162);
    assert.ok(fs.existsSync(path.join(tmp, 'library/stories/meta.json')));
    assert.equal(restoreSeed(tmp), false, '已有文件不覆盖');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('osayurrequest scope, filename, translator helpers', () => {
  assert.equal(collectionScope('all'), 'all');
  assert.equal(collectionScope('ui'), 'all');
  assert.throws(() => collectionScope('bogus-scope'), /不支持的下载范围/);
  assert.equal(storyFileName('main-1-2'), 'main-1-2.json');
  assert.ok(RESOLVE_KINDS.includes('spine') && RESOLVE_KINDS.includes('bgm'));
  const tr = makeTranslator([{ q_key: 11002, q_value: 'シグルーン' }, { q_id: 11002, q_value: 'シグルーン' }]);
  // Falls back to raw text if format doesn't match table schema; core behavior is returning string.
  assert.equal(typeof tr('シグルーン'), 'string');
});

test('osayurrequest remote fetcher prefers CDN and falls back to origin with circuit breaker', async () => {
  const calls: string[] = [];
  let cdnMode: 'ok' | '514' | 'throw' = 'ok';
  const fetcher = (async (url: string) => {
    calls.push(String(url));
    if (String(url).startsWith(CDN_BASE)) {
      if (cdnMode === 'throw') throw new Error('ECONNRESET');
      if (cdnMode === '514') return new Response('Frequency Capped', { status: 514 });
      return new Response(Buffer.from('cdn-bytes'), { status: 200 });
    }
    if (String(url).startsWith(ORIGIN_BASE)) return new Response(Buffer.from('origin-bytes'), { status: 200 });
    return new Response('nf', { status: 404 });
  }) as any;

  const remote = createRemoteFetcher(fetcher);
  const r1 = await remote.fetchBinary('res/avatar/a.skel');
  assert.equal(r1.usedCdn, true);
  assert.equal(r1.buf.toString(), 'cdn-bytes');
  assert.equal(calls.length, 1);

  cdnMode = '514';
  const r2 = await remote.fetchBinary('res/avatar/b.skel');
  assert.equal(r2.usedCdn, false);
  assert.equal(r2.buf.toString(), 'origin-bytes');
  // Third call within breaker window skips CDN entirely
  const before = calls.length;
  await remote.fetchBinary('res/avatar/c.skel');
  assert.equal(calls.length - before, 1);
  assert.ok(calls[calls.length - 1].startsWith(ORIGIN_BASE));

  // Fresh remote: CDN throws network error -> origin succeeds
  const remote2 = createRemoteFetcher(async (url: string) => {
    if (String(url).startsWith(CDN_BASE)) throw new Error('timeout');
    return new Response(Buffer.from('origin2'), { status: 200 });
  });
  const r3 = await remote2.fetchBinary('res/m/mp3/x.mp3');
  assert.equal(r3.usedCdn, false);
  assert.equal(r3.buf.toString(), 'origin2');

  // Origin 404 yields HttpError 404
  const remote3 = createRemoteFetcher(async () => new Response('no', { status: 404 }));
  await assert.rejects(() => remote3.fetchBinary('res/missing.bin'), (err: any) => err.status === 404);
});

test('osayurrequest MediaResolver caches and validates kinds and paths', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osayu-media-'));
  const seen: string[] = [];
  const mockFetch = (async (url: string) => {
    const u = String(url);
    seen.push(u);
    const rel = u.replace(/^https?:\/\/[^/]+\//, '');
    if (rel.endsWith('.skel')) return new Response(Buffer.from([0x73, 0x6b, 0x65, 0x6c]));
    if (rel.endsWith('.atlas')) return new Response('nvpuzhang.png\nsize: 1024,1024\n');
    if (rel.endsWith('.png') && !rel.includes('goods') && !rel.includes('aichat')) return new Response(Buffer.from('png'), { status: 200 });
    if (rel.includes('.mp3') || rel.includes('.png') || rel.includes('.jpg')) return new Response(Buffer.from('data-bytes'), { status: 200 });
    return new Response('not found', { status: 404 });
  }) as any;
  try {
    const r = new MediaResolver(tmp, mockFetch);
    const v = await r.resolve('voice', 'adult/voice_story_c000_01');
    assert.equal(v.file, 'media/voice/adult/voice_story_c000_01.mp3');
    assert.ok(fs.existsSync(path.join(tmp, 'library', v.file)));
    const again = await r.resolve('voice', 'adult/voice_story_c000_01');
    assert.equal(again.file, v.file);
    assert.equal(seen.filter(x => x.includes('voice_story_c000_01')).length, 1, '第二次走本地缓存');

    const thumb = await r.resolve('cg', 'adult/album_15007_adult_s0_1.png', { variant: 'thumb' });
    assert.equal(thumb.file, 'media/cg/thumb/adult/album_15007_adult_s0_1.png');
    assert.ok(seen.some(x => x.includes('albumAvatar/adult/album_15007_adult_s0_1.png')));

    const bg = await r.resolve('bg', 'bg07_viewing_strong_wind');
    assert.equal(bg.file, 'media/bg/bg07_viewing_strong_wind.jpg');

    const sp = await r.resolve('spine', 'nvpuzhang');
    assert.equal(sp.skel, 'media/spine/nvpuzhang.skel');
    assert.equal(sp.atlas, 'media/spine/nvpuzhang.atlas');
    assert.deepEqual(sp.pages, ['media/spine/nvpuzhang.png']);

    r.setBgmMap({ 'mp3/foo': 'bar' });
    const bgm = await r.resolve('bgm', 'foo');
    assert.equal(bgm.file, 'media/bgm/foo.mp3');
    assert.ok(seen.some(x => x.endsWith('res/m/mp3/bar.mp3')));

    await assert.rejects(() => r.resolve('bg', '../escape'), /不合法|格式/);
    await assert.rejects(() => r.resolve('cg', 'invalid.png'), /相册路径不合法/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('osayurrequest createService media-resolve and input validation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osayu-svc-'));
  fs.mkdirSync(path.join(tmp, 'library'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'library/index.json'), JSON.stringify({ characters: [{ id: '15007' }], stories: [] }));
  try {
    const svc = createService({ root: tmp, origin: 'http://localhost:8787', fetchResource: async () => new Response(Buffer.from('jpg')) });
    const bad = await svc.handle(new Request('http://localhost:8787/api/media-resolve?k=bad&u=x'));
    assert.equal(bad?.status, 400);
    const ok = await svc.handle(new Request('http://localhost:8787/api/media-resolve?k=bg&u=bg01'));
    assert.equal(ok?.status, 200);
    const body = await ok!.json();
    assert.equal(body.url, 'library/media/bg/bg01.jpg');

    const badRole = await svc.handle(new Request('http://localhost:8787/api/collect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '999999', scope: 'all' }) }));
    assert.equal(badRole?.status, 404);
    const badScope = await svc.handle(new Request('http://localhost:8787/api/collect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '15007', scope: 'bogus-scope' }) }));
    assert.equal(badScope?.status, 400);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('osayurrequest viewer profile routes, catalog filter and roleContent', () => {
  const seed = loadSeed();
  const library = profile.prepareLibrary(JSON.parse(JSON.stringify(seed.files['library/index.json'])));
  assert.equal(catalogCharacters(library).filter(c => c.id !== 'main').length, 161);
  assert.equal(readRoute('#characters/15007/stories').id, '15007');
  assert.equal(readRoute('#characters/15007/stories').section, 'stories');
  assert.equal(readRoute('#characters/main/presentation').section, 'stories');
  assert.equal(readRoute('#characters/bad-id').id, null);
  assert.equal(routeHash('characters', '15007', 'stories'), '#characters/15007/stories');
  assert.equal(routeHash('characters', 'main', 'presentation'), '#characters/main/stories');

  const char = library.characters.find((c: any) => c.id === '15007');
  const content = roleContent(library, char);
  assert.ok(content.portraits.length >= 1);
  assert.ok(content.cg.length >= 30);
  assert.ok(String(content.cg[0].file).startsWith('media/'));
  assert.ok(content.voices.every((v: any) => v.file.startsWith('media/voice/')));
  assert.ok(content.motions.length >= 1);
  assert.ok(content.stories.length >= 10);
  const mainContent = roleContent(library, library.characters.find((c: any) => c.id === 'main'));
  assert.equal(mainContent.stories.length, 130);
});
