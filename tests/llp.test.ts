import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseManifest, buildAdvMap, CDN_BASE } from '../games/llp/src/manifest.ts';
import { compileLlpData, storyIdForGroup, cleanText } from '../games/llp/src/story.ts';
import { canonicalId, collectionScope } from '../games/llp/src/catalog.ts';
import { createService, createDiscoveryService } from '../games/llp/src/index.ts';
import profile, { roleContent, readRoute } from '../games/llp/viewer/profile.ts';
import { initializeGameData } from '../app/initialize.ts';
import { createRegistry } from '../app/index.ts';

class Writer {
  chunks: Buffer[] = [];
  u16(v: number) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.chunks.push(b); }
  u32(v: number) { const b = Buffer.alloc(4); b.writeUInt32LE(v); this.chunks.push(b); }
  i32(v: number) { const b = Buffer.alloc(4); b.writeInt32LE(v); this.chunks.push(b); }
  u8(v: number) { this.chunks.push(Buffer.from([v])); }
  raw(b: Buffer) { this.chunks.push(b); }
  str(s: string) { const b = Buffer.from(s, 'utf8'); this.u16(b.length); this.raw(b); }
  build() { return Buffer.concat(this.chunks); }
}

function makeManifestFixture(pkg: string) {
  const w = new Writer();
  w.raw(Buffer.from('OOY\0'));
  w.u32(4); // version int
  w.u8(1); // flag
  w.i32(11); w.i32(22); w.i32(33);
  w.str('DefaultPipeline');
  w.str(pkg);
  w.str('1.2.3.4.5');
  w.str('2026-12-25');
  w.u16(0); // tags
  w.u16(0); // search paths
  w.i32(2); // asset count
  w.u16(0); // lead
  // Asset 0 -> bundle 0 with extra tags [5] and deps [1]
  w.str('10001.png'); w.u16(1); w.u16(5); w.i32(0); w.u16(1); w.i32(1); w.u16(0);
  // Asset 1 -> bundle 1
  w.str('FateBg.jpg'); w.u16(0); w.i32(1); w.u16(0); w.u16(0);

  const bundle = (name: string, md5Hex: string, size: number, tags: number[], deps: number[]) => {
    w.str(name);
    w.u32(0x1234);
    w.raw(Buffer.from(md5Hex, 'hex'));
    w.u32(0xabcd);
    w.u32(size);
    w.raw(Buffer.alloc(5));
    w.u16(tags.length); for (const t of tags) w.u16(t);
    w.u16(deps.length); for (const d of deps) w.u32(d);
  };
  bundle(`${pkg.toLowerCase()}_icon_fightbighead_10001.bundle`, 'aabbccddeeff00112233445566778899', 4096, [0], [1]);
  bundle(`${pkg.toLowerCase()}_icon_bg.bundle`, '00112233445566778899aabbccddeeff', 8192, [], []);
  return w.build();
}

function makeAdvMap() {
  return buildAdvMap({
    DefaultPackage: {
      pkg: 'DefaultPackage', pkgver: '1', bundles: [
        { name: 'defaultpackage_icon_fightbighead_10001.bundle', md5: 'aa', size: 1, url: 'https://cdn/fb10001.bundle' },
        { name: 'defaultpackage_icon_fightbighead_10002.bundle', md5: 'ab', size: 1, url: 'https://cdn/fb10002.bundle' },
        { name: 'defaultpackage_icon_shipmeet_7.bundle', md5: 'bb', size: 1, url: 'https://cdn/meet7.bundle' },
        { name: 'defaultpackage_assets_download_icon_avatar_sdk_ingame.bundle', md5: 'cc', size: 1, url: 'https://cdn/icons.bundle' },
        { name: 'defaultpackage_assets_download_icon_bg.bundle', md5: 'dd', size: 1, url: 'https://cdn/bgmap.bundle' },
        { name: 'defaultpackage_icon_rescue_bg_101_open.bundle', md5: '11', size: 1, url: 'https://cdn/res101.bundle' },
        { name: 'defaultpackage_icon_rescue_lock_101_1.bundle', md5: '22', size: 1, url: 'https://cdn/lock101.bundle' },
        { name: 'defaultpackage_datatable_data.bundle', md5: '33', size: 1, url: 'https://cdn/data.bundle' },
      ],
      assets: [
        { name: '10001.png', bi: 0 },
        { name: '10002.png', bi: 1 },
        { name: '7.jpg', bi: 2 },
        { name: 'icons.png', bi: 3 },
        { name: 'Common.jpg', bi: 4 },
        { name: 'FateBg.jpg', bi: 4 },
        { name: 'Bg_101_Open.png', bi: 5 },
        { name: 'Lock_101_1.png', bi: 6 },
        { name: 'DataTable.bytes', bi: 7 },
      ],
    },
    LangPackage: {
      pkg: 'LangPackage', pkgver: '1',
      bundles: [
        { name: 'langpackage_audioasset_dialog_jp_shard_0.bundle', md5: '44', size: 1, url: 'https://cdn/dj.bundle' },
        { name: 'langpackage_audioasset_ship_jp.bundle', md5: '55', size: 1, url: 'https://cdn/sj.bundle' },
        { name: 'langpackage_audioasset_sound_jp.bundle', md5: '66', size: 1, url: 'https://cdn/snd.bundle' },
        { name: 'langpackage_lan_jp.bundle', md5: '77', size: 1, url: 'https://cdn/lan.bundle' },
      ],
      assets: [
        { name: '30041.ogg', bi: 0 },
        { name: '65.ogg', bi: 1 },
        { name: 'FortBGM.ogg', bi: 2 },
        { name: 'lan_Jp.bytes', bi: 3 },
      ],
    },
    RawFilePackage: {
      pkg: 'RawFilePackage', pkgver: '1',
      bundles: [
        { name: 'rawfilepackage_shipvideo_1.bundle', md5: '88', size: 1, url: 'https://cdn/sv1.bundle' },
        { name: 'rawfilepackage_videoasset_startvideo.bundle', md5: '99', size: 1, url: 'https://cdn/startv.bundle' },
      ],
      assets: [
        { name: '1.mp4', bi: 0 },
        { name: 'StartVideo.mp4', bi: 1 },
      ],
    },
  });
}

test('llp YooAsset manifest parser decodes sequential asset and bundle records accurately', () => {
  const buf = makeManifestFixture('DefaultPackage');
  const parsed = parseManifest(buf, 'https://cdn.example/');
  assert.equal(parsed.pkg, 'DefaultPackage');
  assert.equal(parsed.pkgver, '1.2.3.4.5');
  assert.equal(parsed.assets.length, 2);
  assert.equal(parsed.assets[0].name, '10001.png');
  assert.equal(parsed.assets[0].bi, 0);
  assert.equal(parsed.assets[1].bi, 1);
  assert.equal(parsed.bundles.length, 2);
  assert.equal(parsed.bundles[0].size, 4096);
  assert.equal(parsed.bundles[1].size, 8192);
  assert.equal(
    parsed.bundles[0].url,
    'https://cdn.example/defaultpackage_icon_fightbighead_10001_aabbccddeeff00112233445566778899.bundle',
  );
  assert.throws(() => parseManifest(Buffer.from('not a manifest at all............')), /不是有效的/);
  assert.ok(CDN_BASE.startsWith('https://lsz-cdn.ingame.jp/'));
});

test('llp buildAdvMap maps icons, CG, audio banks, ship videos and BGM without cross-bank collisions', () => {
  const adv = makeAdvMap();
  assert.equal(adv.fightBig['10001'], 'https://cdn/fb10001.bundle');
  assert.equal(adv.shipMeet['7'], 'https://cdn/meet7.bundle');
  assert.equal(adv.avatarIconUrl, 'https://cdn/icons.bundle');
  assert.equal(adv.bgMap.fatebg, 'https://cdn/bgmap.bundle');
  assert.equal(adv.bgMap.common, 'https://cdn/bgmap.bundle');
  assert.ok(adv.rescue.bg_101_open);
  assert.equal(adv.rescue.lock_101_1, undefined);
  assert.equal(adv.dataUrl, 'https://cdn/data.bundle');
  assert.equal(adv.lanJpUrl, 'https://cdn/lan.bundle');
  assert.equal(adv.shipVideo['1'], 'https://cdn/sv1.bundle');
  assert.equal(adv.videos.startvideo?.file, 'StartVideo.mp4');
  assert.equal(adv.audioBanks.dialog_jp['30041'], 'https://cdn/dj.bundle');
  assert.equal(adv.audioBanks.ship_jp['65'], 'https://cdn/sj.bundle');
  assert.equal(adv.audioBanks.sound_jp.fortbgm, 'https://cdn/snd.bundle');
});

test('llp story compiler filters JP-localized lines, tracks multiple speakers, and compiles fate + guide stories', () => {
  const tables = {
    sys_ship: [
      { ShipID: 7, AvatarID: 11, ScoreName: 'SSR', Audio: '{"show":["65","999999"]}' },
      { ShipID: 11, AvatarID: 12, ScoreName: 'SR', Audio: '{"dispatch":["77"]}' },
    ],
    sys_avatar: [
      { AvatarID: 11, ShipID: 7, RoleAvatarID: 10001, ShipAvatarID: 1, Spine: 2 },
      { AvatarID: 12, ShipID: 11, RoleAvatarID: 10002, ShipAvatarID: 2, Spine: 1 },
    ],
    sys_dialog: [
      { DialogID: 501, DialogGroupID: 900, NPCID: 11, Pos: 0, Audio: 30041, TypeP: '{}' },
      { DialogID: 502, DialogGroupID: 900, NPCID: 12, Pos: 1, Audio: 0, TypeP: '{}' },
      { DialogID: 503, DialogGroupID: 900, NPCID: 11, Pos: 0, Audio: 30042, TypeP: '{}' },
      { DialogID: 601, DialogGroupID: 901, NPCID: 11, Pos: 0, Audio: 31001, TypeP: '{}' },
    ],
    sys_dialog_group: [
      { DialogGroupID: 900, List: '[501,502,503]' },
      { DialogGroupID: 901, List: '[601]' },
    ],
    sys_fate_cg: [
      { ShipID: 7, Type: 'Dialog', TypeP: '{"ID":900}' },
      { ShipID: 7, Type: 'Audio', TypeP: '{"ID":65}' },
    ],
    sys_guide_story: [{ ID: 1, DialogGroupID: 901, Params: '{"VideoName":"StartVideo"}' }],
    sys_guide: [],
    sys_slg_tunnel: [],
    sys_npcbuild_tips: [],
  };
  const lan: Record<string, string> = {
    S_Ship_7_Name: 'セレスティア',
    S_Ship_7_Desc: '蒼き砦の司令官',
    S_Ship_11_Name: 'アテナ',
    S_Avatar_11_Name: 'セレスティア',
    S_Avatar_12_Name: 'アテナ',
    S_Dialog_501_Content: '<color=#fff>ようこそ、司令官。</color>',
    S_Dialog_502_Content: '私も一緒に行くわ！',
    // 503 deliberately has no JP text -> filtered out
    S_Dialog_601_Content: 'ここは地下トンネルです。',
  };
  const adv = makeAdvMap();
  const { index, storyDocs } = compileLlpData(tables, lan, adv);

  assert.equal(index.characters[0].id, 'main');
  assert.equal(index.characters.length, 3);
  assert.equal(index.stories.length, 2);

  const fate = storyDocs[storyIdForGroup(900)];
  assert.equal(fate.category, 'fate');
  assert.equal(fate.character, 'ch7');
  assert.deepEqual(fate.characters.sort(), ['ch11', 'ch7']);
  const says = fate.steps.filter(s => s.k === 'say');
  assert.equal(says.length, 2);
  assert.equal(says[0].speaker, 'セレスティア');
  assert.equal(says[0].text, 'ようこそ、司令官。');
  assert.equal(says[0].voice, 'd:30041');
  assert.equal(says[1].speaker, 'アテナ');
  assert.equal(says[1].voice, '');
  assert.ok(fate.steps.some(s => s.k === 'actor' && s.slot === 0 && s.u === '11'));
  assert.ok(fate.steps.some(s => s.k === 'actor' && s.slot === 1 && s.u === '12'));

  const guide = storyDocs[storyIdForGroup(901)];
  assert.deepEqual(guide.videos, ['StartVideo']);

  const ch7 = index.characters.find(c => c.id === 'ch7')!;
  assert.equal(ch7.portraits[0].u, 'v:1');
  assert.ok(ch7.portraits.some((p: any) => p.u === 'f:10001'));
  assert.equal(ch7.cg[0].u, 'meet:7');
  assert.deepEqual(ch7.voices.map(v => v.tag), ['s:65']);
  assert.equal(ch7.storyCount, 2);
  assert.equal(ch7.bio.includes('蒼き砦'), true);
  assert.equal(cleanText('<br/>a&nbsp;b'), 'a b');
});

test('llp seed restores full library and 212 built-in JP stories without network', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llp-seed-test-'));
  try {
    const game = { id: 'llp', root: path.resolve('games/llp') } as any;
    initializeGameData(game, root);
    const index = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(index.game, 'llp');
    assert.equal(index.characters.length, 68); // 67 ships + main overview
    assert.equal(index.stories.length, 212);
    assert.equal(index.characters.filter((c: any) => c.id !== 'main' && c.cg.length > 0).length, 39);
    for (const story of index.stories) {
      assert.equal(story.downloaded, true);
      assert.ok(fs.existsSync(path.join(root, 'library', story.file)), story.file);
    }
    assert.ok(fs.existsSync(path.join(root, 'metadata/adv-map.json')));

    const ch7 = index.characters.find((c: any) => c.id === 'ch7')!;
    assert.ok(ch7.portraits.length >= 1);
    assert.ok(ch7.voices.length >= 1);
    const all = roleContent(index, index.characters[0]);
    assert.equal(all.stories.length, 212);
    const ch7Stories = roleContent(index, ch7).stories;
    assert.ok(ch7Stories.every((s: any) => s.character === 'ch7' || s.characters.includes('ch7')));
    assert.equal(readRoute('#characters/ch7/stories').section, 'stories');
    assert.equal(profile.catalogCharacters(index, { query: 'ch7' }).some((c: any) => c.id === 'ch7'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('llp service validation, scope mapping, and unauthenticated status/media routes', async () => {
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('ch12'), 'ch12');
  assert.equal(canonicalId('ch12x'), null);
  assert.equal(canonicalId('../../etc'), null);
  assert.equal(collectionScope('all'), 'all');
  assert.throws(() => collectionScope('bogus'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llp-svc-test-'));
  try {
    const registry = createRegistry();
    const entry = registry.get('llp');
    assert.ok(entry && typeof entry.adapter.createService === 'function');

    const service = createService({ root, origin: 'http://127.0.0.1:9999', fetchResource: async () => new Response('nf', { status: 404 }) });
    assert.equal(await service.handle(new Request('http://other.invalid/api/status')), null);
    const badKind = await service.handle(new Request('http://127.0.0.1:9999/api/media-resolve?k=hack&u=1'));
    assert.equal(badKind?.status, 400);
    const status = await service.handle(new Request('http://127.0.0.1:9999/api/status'));
    assert.equal(status?.status, 200);
    const badCollect = await service.handle(new Request('http://127.0.0.1:9999/api/collect', {
      method: 'POST', body: JSON.stringify({ id: 'bad-id', scope: 'all' }),
    }));
    assert.equal(badCollect?.status, 400);
    const missingChar = await service.handle(new Request('http://127.0.0.1:9999/api/collect', {
      method: 'POST', body: JSON.stringify({ id: 'ch999', scope: 'all' }),
    }));
    assert.equal(missingChar?.status, 404);

    const discover = createDiscoveryService({ root, origin: 'http://127.0.0.1:9999' });
    assert.equal(await discover.handle(new Request('http://127.0.0.1:9999/api/other')), null);
    const wrongMethod = await discover.handle(new Request('http://127.0.0.1:9999/api/discover'));
    assert.equal(wrongMethod?.status, 405);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
