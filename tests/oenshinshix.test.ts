import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { decUuid, CocosBundle } from '../games/oenshinshix/src/cocos.ts';
import { parseSessionInput, CONSOLE_SNIPPET } from '../games/oenshinshix/src/session.ts';
import { cleanScriptText } from '../games/oenshinshix/viewer/player-stage.ts';
import profileDefault, { readFavorites, readRoute, roleContent, catalogCharacters } from '../games/oenshinshix/viewer/profile.ts';
import { initializeData, createService, createDiscoveryService } from '../games/oenshinshix/src/index.ts';
import { extractLibrary } from '../games/oenshinshix/src/extract.ts';
import { saveCatalog } from '../games/oenshinshix/src/collect.ts';
import type { FullCatalog } from '../games/oenshinshix/src/catalog.ts';

test('decUuid expands Cocos 22-char uuids and passes 36-char uuids through', () => {
  assert.equal(decUuid('00ASzBgfZDE68lC4GyGvcU'), '00012cc1-81f6-4313-af25-0b81b21af714');
  assert.equal(decUuid('00ADlpAthCp5Eb5layR1As'), '00003969-02d8-42a7-911b-e656b247502c');
  assert.equal(decUuid('00012cc1-81f6-4313-af25-0b81b21af714@f9941'), '00012cc1-81f6-4313-af25-0b81b21af714');
});

test('spriteFrameMeta reports AutoAtlas rotated flag from _data', () => {
  const bundle = new CocosBundle('.', async () => { throw new Error('no network'); });
  const base = { rect: { x: 125, y: 111, width: 120, height: 108 }, offset: { x: 0, y: 0 }, originalSize: { width: 120, height: 108 }, name: 'emotion2' };
  const rot = bundle.spriteFrameMeta({ __type__: 'cc.SpriteFrame', _data: { ...base, rotated: 1 } });
  const norm = bundle.spriteFrameMeta({ __type__: 'cc.SpriteFrame', _data: base });
  assert.equal(rot?.rotated, true);
  assert.deepEqual(rot?.rect, [125, 111, 120, 108]);
  assert.equal(norm?.rotated, false);
});

test('parseSessionInput accepts json, header text and rejects incomplete tokens', () => {
  const accessToken = '1798539502:577309:92e9f36b2ef6749d3c28895b166c86083db91bbd49f079ab07918d43f8d347bd392f92354958ca1062ab840e47373f49832d18c412c8231b9e297702f79d9cd4';
  const gameToken = 'cc7e5e11740ea6abfd72c9f00d15c2987ce9fd5e48d7b52fa975b9a565584fba';
  assert.deepEqual(parseSessionInput({ accessToken, gameToken }), { accessToken, gameToken });
  assert.deepEqual(parseSessionInput(JSON.stringify({ session: { 'X-Access-Token': accessToken, 'X-Game-Token': gameToken } })), { accessToken, gameToken });
  assert.deepEqual(parseSessionInput(`'x-access-token': '${accessToken}', 'x-game-token': '${gameToken}'`), { accessToken, gameToken });
  assert.equal(parseSessionInput({ accessToken: 'short', gameToken }), null);
  assert.equal(parseSessionInput(''), null);
  assert.equal(parseSessionInput({ accessToken: 'a'.repeat(40), gameToken }), null);
  assert.deepEqual(parseSessionInput({ accessToken: '1798545211%3A751019%3A' + 'ab'.repeat(64), gameToken }), { accessToken: '1798545211:751019:' + 'ab'.repeat(64), gameToken });
  assert.ok(!CONSOLE_SNIPPET.includes('console.log') && !CONSOLE_SNIPPET.includes('console.warn') && !CONSOLE_SNIPPET.includes('alert(') && !CONSOLE_SNIPPET.includes('prompt('));
  assert.doesNotThrow(() => new Function(CONSOLE_SNIPPET));
  assert.ok(CONSOLE_SNIPPET.includes('__os_token_popup') && CONSOLE_SNIPPET.includes('点此复制参数'));
  assert.deepEqual(parseSessionInput(`curl 'https://x/api' -H 'x-access-token: ${accessToken}' -H 'x-game-token: ${gameToken}'`), { accessToken, gameToken });
});

test('cleanScriptText strips rich-text tags and replaces player name macro', () => {
  assert.equal(cleanScriptText('<color=#ff0000>主公${name}</color>、参る！'), '主公剣丞、参る！');
  assert.equal(cleanScriptText('  ふふ……そうね  '), 'ふふ……そうね');
  assert.equal(cleanScriptText(''), '');
});

test('viewer profile helpers handle routes, favorites and cross-character story dedup', () => {
  assert.equal(profileDefault.label, '戦国恋姫オンライン 奥宴新史');
  assert.deepEqual(readRoute('#characters/../bad/cg'), { tab: 'characters', id: null, section: 'presentation' });
  assert.deepEqual(readRoute('#characters/u_10014002/voices'), { tab: 'characters', id: 'u_10014002', section: 'voices' });
  assert.deepEqual(readRoute('#characters/u_1/bogus'), { tab: 'characters', id: 'u_1', section: 'presentation' });
  const library = { characters: [{ id: 'u_1', name: 'A' }, { id: 'u_2', name: 'B' }] };
  assert.deepEqual([...readFavorites('["u_1","bad id","u_9"]', library)], ['u_1']);
  const roleLib = {
    stories: [
      { id: 's1', character: 'u_1', characters: ['u_1', 'u_2'] },
      { id: 's1', character: 'u_1', characters: ['u_1'] },
      { id: 's2', character: 'u_2', characters: ['u_2'] }
    ]
  };
  const rc = roleContent(roleLib, { id: 'u_1', portraits: [], cg: [], voices: [] });
  assert.equal(rc.stories.length, 1);
  assert.equal(catalogCharacters(library, { query: 'B' }).length, 1);
});

test('initializeData and extractLibrary produce valid CLH index without network', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oenshin-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeData(root);
  assert.equal(fs.existsSync(path.join(root, 'project.json')), true);
  assert.equal(fs.existsSync(path.join(root, 'library/index.json')), true);

  const catalog: FullCatalog = {
    version: 1, game: 'oenshinshix', updatedAt: '', bundleVer: 'test',
    characters: [
      { id: 'u_100', kind: 'unit', name: 'テスト', unitId: '100', stories: ['100'] },
      { id: 'u_200', kind: 'unit', name: '未収録', unitId: '200', stories: ['200'] }
    ],
    stories: [
      { id: '100', scriptId: '100', title: '第一話', character: 'u_100', characters: ['u_100'], category: 'main', categoryLabel: 'メインストーリー', adult: false, voiceTotal: 2 },
      { id: '200', scriptId: '200', title: '未取得', character: 'u_200', characters: ['u_200'], category: 'main', categoryLabel: 'メインストーリー', adult: false }
    ],
    stats: { units: 2, scriptsInBundle: 2, stories: 2 }
  };
  saveCatalog(root, catalog);
  fs.mkdirSync(path.join(root, 'library/media/icons'), { recursive: true });
  fs.writeFileSync(path.join(root, 'library/media/icons/u_100.webp'), Buffer.from('RIFF', 'ascii'));
  fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
  fs.writeFileSync(path.join(root, 'library/stories/100.json'), JSON.stringify({
    id: '100', tokens: [{ type: 0, message: 'テスト' }],
    manifest: { bg: { bg_a_1: { file: 'media/bg/bg_a_1.jpg', w: 1, h: 1, ox: 0, oy: 0 } }, still: {}, sprite: {}, chara: {}, stillAnim: {}, bgm: {}, se: {}, vo: {} }
  }));
  fs.mkdirSync(path.join(root, 'library/media/bg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'library/media/bg/bg_a_1.jpg'), Buffer.from('jpg'));
  fs.mkdirSync(path.join(root, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(root, 'cache/manifest_stats.json'), JSON.stringify({ '100': { count: 3, voiceSaved: 2, dialogue: 1, voiceTotal: 2 } }));

  const { stats } = await extractLibrary(root);
  assert.equal(stats.stories, 2);
  assert.equal(stats.downloadedStories, 1);
  assert.equal(stats.completeStories, 1);
  const idx = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
  assert.equal(idx.characters[0].icon, 'media/icons/u_100.webp');
  assert.equal(idx.characters[0].cg.length, 1);
  assert.equal(idx.characters[1].collected, false);
  assert.equal(idx.stories[0].downloaded, true);
  assert.equal(idx.stories[1].downloaded, false);
});

test('service request validation rejects bad origin, invalid scope and missing session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oenshin-svc-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deps = { root, origin: 'http://127.0.0.1:9999', fetchResource: async () => { throw new Error('unexpected network'); } };
  const svc = createService(deps);
  assert.equal(await svc.handle(new Request('http://evil.example/api/status')), null);
  const badScope = await svc.handle(new Request('http://127.0.0.1:9999/api/collect', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'hack', all: true })
  }));
  assert.equal(badScope?.status, 400);

  const disc = createDiscoveryService(deps);
  const badSession = await disc.handle(new Request('http://127.0.0.1:9999/api/discover', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionJson: 'invalid' })
  }));
  assert.equal(badSession?.status, 400);
});
