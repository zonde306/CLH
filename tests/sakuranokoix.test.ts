import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  AUDIO_TRACKS, CONFIG_LIST_URL, GAME_ID, I18N_URL, RESOLVE_KINDS, SERVER_CONFIG_URL, collectionScope, encodePath,
} from '../games/sakuranokoix/src/constants.ts';
import {
  createDiscoveryService, createService, initializeData, loadIndex, loadAssetMap, restoreSeed, verifyAssets,
} from '../games/sakuranokoix/src/index.ts';
import { parseEff, compileCatalog } from '../games/sakuranokoix/src/catalog.ts';

const GAME_ROOT = path.resolve('games/sakuranokoix');
const ORIGIN = 'http://127.0.0.1:8787';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-test-'));
}

const TINY_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 0x11)]);
const TINY_MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(520, 0x22)]);
const TINY_JPG = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(100, 0x33)]);

function mockResponse(buf: Buffer, init?: RequestInit): Response {
  const headers = new Headers(init?.headers as HeadersInit | undefined);
  const range = headers.get('range');
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
      const slice = buf.subarray(start, end + 1);
      return new Response(slice, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${buf.length}`, 'content-length': String(slice.length) } });
    }
  }
  return new Response(buf, { status: 200, headers: { 'content-length': String(buf.length) } });
}

function mediaFetcher(calls: string[]) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url);
    if (url.endsWith('.mp3')) return mockResponse(TINY_MP3, init);
    if (/\.jpe?g$/i.test(url)) return mockResponse(TINY_JPG, init);
    if (url.endsWith('skeleton.json')) return mockResponse(Buffer.from('{"skeleton":{"spine":"3.8.99"},"bones":[],"slots":[],"skins":[],"animations":{"idle":{}}}'), init);
    if (url.endsWith('skeleton.atlas')) return mockResponse(Buffer.from('skeleton.png\nsize: 64,64\nformat: RGBA8888\nfilter: Linear,Linear\nrepeat: none\nregion\n  bounds: 0,0,32,32\n'), init);
    return mockResponse(TINY_PNG, init);
  };
}

test('sakuranokoix constants, scopes and path encoding', () => {
  assert.equal(GAME_ID, 'sakuranokoix');
  assert.equal(collectionScope('all'), 'all');
  assert.equal(collectionScope(''), 'all');
  assert.equal(collectionScope('portraits'), 'portraits');
  assert.equal(collectionScope('motions'), 'motions');
  assert.equal(collectionScope('voices'), 'voices');
  assert.throws(() => collectionScope('bogus'));
  for (const kind of ['image', 'model', 'audio']) assert.ok((RESOLVE_KINDS as readonly string[]).includes(kind));
  assert.equal(encodePath('role_spine/skin_91001/skeleton.json'), 'role_spine/skin_91001/skeleton.json');
  assert.ok(Object.keys(AUDIO_TRACKS).length >= 4);
  assert.ok(AUDIO_TRACKS.bgm_story.url.startsWith('https://'));
});

test('sakuranokoix seed archive restores full built-in catalog and stories', () => {
  const seedFile = path.join(GAME_ROOT, 'seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile), 'seed/catalog.json.gz must exist');
  assert.ok(fs.statSync(seedFile).size < 16 * 1024 * 1024);
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile)).toString('utf8'));
  assert.equal(payload.version, 1);
  assert.equal(payload.game, 'sakuranokoix');
  assert.ok(payload.files['library/index.json']);
  assert.equal(payload.files['library/index.json'].characters.length, 115);
  assert.equal(payload.files['library/index.json'].stats.stories, 651);
  assert.equal(payload.files['library/index.json'].stats.hStories, 65);

  const root = tempRoot();
  try {
    assert.equal(restoreSeed(root), true);
    initializeData(root);
    const project = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8'));
    assert.equal(project.adapter, 'sakuranokoix');
    const lib = loadIndex(root)!;
    assert.equal(lib.characters.length, 115);
    assert.equal(lib.stats.stories, 651);
    assert.equal(lib.stats.hStories, 65);
    assert.ok(lib.storyUi?.builtIn === true);
    assert.ok(lib.skeletons.length >= 190);
    for (const ch of lib.characters) {
      assert.ok(ch.portraits.length >= 1, `${ch.id} has portraits`);
      const phases = new Set(ch.portraits.map((p: any) => p.phase));
      assert.equal(phases.size, ch.portraits.length, `duplicate portrait phase on ${ch.id}`);
    }
    const cgChar = lib.characters.find((c: any) => (c.motions || []).length > 0);
    assert.ok(cgChar, 'some character has dynamic CG');
    const hStory = lib.characters[0].stories.find((s: any) => s.adult);
    assert.ok(hStory, 'adult story exists');
    const doc = JSON.parse(fs.readFileSync(path.join(root, 'library', hStory.file), 'utf8'));
    assert.ok(doc.lines.length > 0);
    assert.ok(doc.lines.every((l: any) => Array.isArray(l.next)));
    assert.ok(doc.lines.some((l: any) => l.text.length > 0));
    assert.equal(doc.bgm, 'bgm_story');
    // built-in stories are marked downloaded
    const allStories = lib.characters.flatMap((c: any) => c.stories || []);
    assert.equal(allStories.length, 651);
    assert.ok(allStories.every((s: any) => s.downloaded === true));
    // R18 tags
    assert.ok(allStories.some((s: any) => s.adult && (s.tags || []).includes('成人')));
    // asset map covers all images/models/audios
    const map = loadAssetMap(root);
    assert.ok(Object.keys(map.images).length >= 500);
    assert.ok(Object.keys(map.models).length >= 250);
    assert.equal(Object.keys(map.audios).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sakuranokoix parseEff understands skin, cg and ignored effects', () => {
  const skinRows = new Map<string, Record<string, unknown>>([['91001', { id: '91001', skin: 'skin_91001', default_action: 'idle' }]]);
  assert.deepEqual(parseEff('1|91001|idle|1', skinRows), {
    figure: { kind: 'skin', key: 'role_spine/skin_91001', anim: 'idle', loop: true }, unchanged: false,
  });
  const cg = parseEff('2|cg_90001|idle02|2|2', skinRows);
  assert.deepEqual(cg, { figure: { kind: 'cg', key: 'story_line/eff/cg_90001', anim: 'idle02', loop: false }, unchanged: false });
  assert.deepEqual(parseEff('0', skinRows), { figure: null, unchanged: true });
  assert.deepEqual(parseEff('123', skinRows), { figure: null, unchanged: true });
  assert.deepEqual(parseEff('1|99999|idle|1', skinRows), { figure: null, unchanged: true });
});

test('sakuranokoix compileCatalog builds branching stories, propagates bg/figure and handles missing text', () => {
  const input = {
    tables: {
      hero: [{ id: '90001', name: 'hero_90001', sort: '1', skin_id: '91001,92001' }],
      skin: [
        { id: '91001', type: '1', skin: 'skin_91001', image: 'image_90001', icon: 'icon_90001', default_action: 'idle' },
        { id: '92001', type: '2', skin: 'skin_92001', image: 'image_90001', icon: 'icon_90001', default_action: 'idle' },
      ],
      story: [{ id: '1', hid: '90001', show_type: '2', r18: '0', title: 'title_1', star_id: 'm1' }],
      storyCollect: [{ story: '1', story_name: 'short_1' }],
      storyHero: [{ hid: '90001' }],
      storyMsg: [
        { id: 'm1', step: 'line_m1', type: '1', next_step: 'm2_m3', say_name: '0', step_bg: 'img_black.jpg', play_eff: '1|91001|idle|1' },
        { id: 'm2', step: 'line_m2', type: '2', next_step: 'm4', say_name: '0', step_bg: '1', play_eff: '0' },
        { id: 'm3', step: 'line_m3', type: '2', next_step: 'm4', say_name: '0', step_bg: '1', play_eff: '2|cg_90001|idle02|1|2' },
        { id: 'm4', step: '', type: '2', next_step: '0', say_name: '0', step_bg: 'img_H_90001.jpg', play_eff: '0' },
      ],
    },
    i18n: {
      hero_90001: 'ヒロイン', 'line_m1': 'はじめまして', 'line_m2': 'えらぶA', 'line_m3': 'えらぶB', short_1: '短編タイトル',
    },
  };
  const result = compileCatalog(input as any);
  assert.equal(result.library.characters.length, 1);
  const ch = result.library.characters[0];
  assert.equal(ch.name, 'ヒロイン');
  assert.equal(ch.stories.length, 1);
  assert.equal(ch.stories[0].title, '短編タイトル');
  assert.equal(ch.stories[0].complete, false);
  assert.equal(ch.portraits.length, 3); // spine default + extra skin + half image
  const doc = result.stories['1'];
  assert.equal(doc.lines.length, 3); // m4 missing text skipped
  const [l1, l2, l3] = doc.lines;
  assert.equal(l1.bg, 'story_line/bg/img_black.jpg');
  assert.deepEqual(l1.figure, { kind: 'skin', key: 'role_spine/skin_91001', anim: 'idle', loop: true });
  assert.equal(l1.speaker, '主人公');
  assert.equal(l1.next.length, 2);
  // m2 keeps skin figure + bg, m3 switches to cg, both keep bg
  assert.deepEqual(l2.figure, l1.figure);
  assert.deepEqual(l3.figure, { kind: 'cg', key: 'story_line/eff/cg_90001', anim: 'idle02', loop: true });
  assert.equal(l2.bg, 'story_line/bg/img_black.jpg');
  assert.equal(l3.bg, 'story_line/bg/img_black.jpg');
  assert.ok(result.assetMap.models['story_line/eff/cg_90001']);
  assert.ok(result.assetMap.images['story_line/bg/img_black.jpg']);
});

test('sakuranokoix service serves status, resolves media lazily and collects with mock CDN', async () => {
  const root = tempRoot();
  try {
    restoreSeed(root);
    initializeData(root);
    const calls: string[] = [];
    const svc = createService({ root, origin: ORIGIN, fetchResource: mediaFetcher(calls) });
    assert.equal(await svc.handle(new Request('http://other.test/api/status')), null);
    const stRes = await svc.handle(new Request(`${ORIGIN}/api/status`));
    assert.equal(stRes?.status, 200);
    const st = await stRes!.json();
    assert.ok(st.targets > 0 && st.missingAssets === st.targets);

    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=bad&u=x`)))?.status, 400);
    // resolve an image lazily
    const imgRes = await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=image&u=${encodeURIComponent('role_half/image_90001.png')}`));
    assert.equal(imgRes?.status, 200);
    const img = await imgRes!.json();
    assert.equal(img.file, 'media/role_half/image_90001.png');
    assert.equal(img.url, 'library/media/role_half/image_90001.png');
    assert.ok(fs.existsSync(path.join(root, img.url)));
    // resolve a model (3 files)
    const modelRes = await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=model&u=role_spine/skin_91001`));
    assert.equal(modelRes?.status, 200);
    const model = await modelRes!.json();
    assert.equal(model.file, 'media/role_spine/skin_91001/skeleton.json');
    assert.ok(fs.existsSync(path.join(root, 'library/media/role_spine/skin_91001/skeleton.png')));
    // resolve audio from constants
    const audioRes = await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=audio&u=bgm_story`));
    assert.equal(audioRes?.status, 200);
    const audio = await audioRes!.json();
    assert.ok(audio.file.endsWith('.mp3'));
    assert.ok(fs.existsSync(path.join(root, 'library', audio.file)));
    // unknown image -> 404
    assert.equal((await svc.handle(new Request(`${ORIGIN}/api/media-resolve?k=image&u=no/such.png`)))?.status, 404);

    // collect portraits for one character through HTTP
    const res = await svc.handle(new Request(`${ORIGIN}/api/collect`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '90001', scope: 'portraits' }),
    }));
    assert.equal(res?.status, 202);
    const end = Date.now() + 20000;
    let final: any = null;
    while (Date.now() < end) {
      const s = await (await svc.handle(new Request(`${ORIGIN}/api/status`)))!.json();
      if (s.state !== 'running') { final = s; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(final, 'collect finished');
    assert.equal(final.state, 'ready');
    assert.equal(final.failed, 0, JSON.stringify(final.errors));
    assert.equal(final.saved + final.skipped, 3);
    assert.ok(Array.isArray(final.errors) && final.errors.length === 0);
    const lib = loadIndex(root)!;
    const ch = lib.characters.find((c: any) => c.id === '90001')!;
    assert.ok(fs.existsSync(path.join(root, 'library/media/head/role/icon_90001.png')));
    assert.ok(fs.existsSync(path.join(root, 'library/media/role_spine/skin_91001/skeleton.json')));
    assert.ok(fs.existsSync(path.join(root, 'library/media/role_half/image_90001.png')));
    assert.ok(ch.portraits.some((p: any) => p.model && p.downloaded === true));
    // full collected flag requires all scopes, which were not requested here
    assert.equal(ch.collected, false);
    const verify = verifyAssets(root);
    assert.ok(verify.missing.length < verify.total, 'some assets now present');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sakuranokoix discovery merges new characters, stories and downloads their assets', async () => {
  const root = tempRoot();
  try {
    restoreSeed(root);
    initializeData(root);
    const tableBase = 'https://client-oss.test/cfgplt/pro/fs/';
    const fixtureFiles: Record<string, Buffer> = {
      'hero.xlsx.v1': Buffer.from(JSON.stringify([{ id: '99999', name: 'hero_99999', sort: '999', skin_id: '91999' }])),
      'skin.xlsx.v1': Buffer.from(JSON.stringify([{ id: '91999', type: '1', skin: 'skin_91999', image: 'image_99999', icon: 'icon_99999', default_action: 'idle' }])),
      'story.xlsx.v1': Buffer.from(JSON.stringify([{ id: '999', hid: '99999', show_type: '2', r18: '0', title: 'title_999', star_id: 'n1' }])),
      'story_collect.xlsx.v1': Buffer.from(JSON.stringify([{ story: '999', story_name: 'short_999' }])),
      'story_hero.xlsx.v1': Buffer.from(JSON.stringify([{ hid: '99999' }])),
      'story_msg.xlsx.v1': Buffer.from(JSON.stringify([
        { id: 'n1', step: 'line_n1', type: '1', next_step: 'n2_n3', say_name: '0', step_bg: 'img_black.jpg', play_eff: '1|91999|idle|1' },
        { id: 'n2', step: 'line_n2', type: '2', next_step: 'n4', say_name: '0', step_bg: '1', play_eff: '2|cg_99991|idle01|1|2' },
        { id: 'n3', step: 'line_n3', type: '2', next_step: 'n4', say_name: '0', step_bg: '1', play_eff: '0' },
        { id: 'n4', step: 'line_n4', type: '2', next_step: '0', say_name: '0', step_bg: '1', play_eff: '0' },
      ])),
    };
    const i18n = Buffer.from(JSON.stringify({ hero_99999: '新人', line_n1: 'A', line_n2: 'B', line_n3: 'C', line_n4: 'D', short_999: '新短篇' }));
    const calls: string[] = [];
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push(url);
      if (url === SERVER_CONFIG_URL) return mockResponse(Buffer.from(JSON.stringify({ dmm: { table_address: tableBase } })), init);
      if (url === CONFIG_LIST_URL) return mockResponse(Buffer.from(JSON.stringify({ data: {
        'Hero.json': 'hero.xlsx.v1', 'Skin.json': 'skin.xlsx.v1', 'Story.json': 'story.xlsx.v1',
        'Story_msg.json': 'story_msg.xlsx.v1', 'Story_collect.json': 'story_collect.xlsx.v1', 'Story_hero.json': 'story_hero.xlsx.v1',
      } })), init);
      if (url === I18N_URL) return mockResponse(i18n, init);
      if (url.startsWith(tableBase)) {
        const name = url.slice(tableBase.length);
        const buf = fixtureFiles[name];
        return buf ? mockResponse(buf, init) : new Response('not found', { status: 404 });
      }
      return mediaFetcher([])(url, init);
    };
    const svc = createDiscoveryService({ root, origin: ORIGIN, fetchResource: fetcher });
    const res = await svc.handle(new Request(`${ORIGIN}/api/discover`, { method: 'POST' }));
    assert.equal(res?.status, 202);
    const body = await res!.json();
    assert.equal(body.type, 'catalog');
    assert.equal(body.state, 'running');

    const end = Date.now() + 30000;
    let final: any = null;
    while (Date.now() < end) {
      const s = await (await svc.handle(new Request(`${ORIGIN}/api/status`)))!.json();
      if (s.state !== 'running') { final = s; break; }
      await new Promise(r => setTimeout(r, 120));
    }
    assert.ok(final, 'discovery finished');
    assert.equal(final.type, 'catalog');
    assert.equal(final.state, 'ready', JSON.stringify(final.errors));
    assert.deepEqual(final.addedIds, ['99999']);
    assert.equal(final.newStories, 1);
    const lib = loadIndex(root)!;
    assert.equal(lib.characters.length, 1);
    assert.equal(lib.characters[0].id, '99999');
    assert.equal(lib.characters[0].name, '新人');
    assert.equal(lib.characters[0].collected, true);
    assert.ok(fs.existsSync(path.join(root, 'library/media/role_spine/skin_91999/skeleton.json')));
    assert.ok(fs.existsSync(path.join(root, 'library/media/story_line/eff/cg_99991/skeleton.json')));
    assert.ok(fs.existsSync(path.join(root, 'library/media/audio/bgm_story.mp3')));
    const doc = JSON.parse(fs.readFileSync(path.join(root, 'library/stories/story-999.json'), 'utf8'));
    assert.equal(doc.lines.length, 4);
    assert.equal(doc.lines[0].next.length, 2);
    assert.equal(final.missingAssets, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
