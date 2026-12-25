import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import vm from 'node:vm';

import { parseSessionInput, CONSOLE_SNIPPET } from '../games/kamipror/src/session.ts';
import { compileKs, isBlackBgUrl, firstUsableBgUrl, firstRealBgFrameIndex } from '../games/kamipror/src/ks.ts';
import { parseScenarioJson, buildFilmManifest, planFilmSlices, isBlackFilmUrl, firstUsableFilmUrls, firstRealFilmFrameIndex } from '../games/kamipror/src/film.ts';
import { createService, createDiscoveryService } from '../games/kamipror/src/index.ts';
import { initializeGameData } from '../app/initialize.ts';
import profile, { catalogCharacters, readFavorites, readRoute, roleContent } from '../games/kamipror/viewer/profile.ts';

const SID = 'eyJ' + 'A'.repeat(285);

test('会话参数解析：JSON、字段混贴、裸 token 均可提取，非法输入拒绝', () => {
  assert.deepEqual(parseSessionInput({ sessionId: SID }), { sessionId: SID });
  assert.deepEqual(parseSessionInput(`{"sessionId":"${SID}"}`), { sessionId: SID });
  assert.deepEqual(parseSessionInput(`[kamipror] 日志：X-KH-Session: ${SID} 完毕`), { sessionId: SID });
  assert.deepEqual(parseSessionInput(SID), { sessionId: SID });
  assert.equal(parseSessionInput('short'), null);
  assert.equal(parseSessionInput(''), null);
});

test('控制台提取代码：直接从 kh.gameSession 读取会话并显示顶部提示框', async () => {
  const children: any[] = [];
  const body: any = { appendChild(n: any) { children.push(n); n.parent = this; } };
  const makeNode = () => {
    const n: any = {
      children: [], style: {}, dataset: {}, className: '', textContent: '', value: '', readOnly: false,
      setAttribute() {}, appendChild(c: any) { this.children.push(c); }, remove() {}, focus() {}, select() {}
    };
    return n;
  };
  const doc: any = {
    body, documentElement: body,
    getElementById: (id: string) => children.find(n => n.id === id) || null,
    createElement: () => makeNode(),
    execCommand: () => true
  };
  const sandbox: any = {
    document: doc, console: { log() {}, warn() {}, error() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1,
    kh: { createInstance: (name: string) => name === 'gameSession' ? { getSessionId: () => SID } : null },
    XMLHttpRequest: function () {}
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox.window;
  vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.equal(sandbox.__kamiprorSessionId, SID);
  assert.ok(children.some(n => n.id === '__kamipror_session_box'));
  assert.ok(!CONSOLE_SNIPPET.includes('console.log('));
  assert.ok(!CONSOLE_SNIPPET.includes('prompt('));
  assert.ok(!CONSOLE_SNIPPET.includes('alert('));
});

test('控制台提取代码：在错误上下文（无 kh）也立即在页面弹出切换指引，不静默失败', () => {
  const children: any[] = [];
  const body: any = { appendChild(n: any) { children.push(n); n.parent = this; } };
  const makeNode = () => {
    const n: any = {
      children: [], style: {}, dataset: {}, className: '', textContent: '', value: '', readOnly: false, innerHTML: '',
      setAttribute() {}, appendChild(c: any) { this.children.push(c); }, remove() {}, focus() {}, select() {},
      querySelector() { return null; }
    };
    return n;
  };
  const doc: any = {
    body, documentElement: body,
    getElementById: (id: string) => children.find(n => n.id === id) || null,
    createElement: () => makeNode(),
    execCommand: () => true
  };
  const sandbox: any = {
    document: doc, location: { hostname: 'play.games.dmm.co.jp' },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1,
    XMLHttpRequest: function () {}
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox.window;
  sandbox.window.frames = [];
  vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  const box = children.find(n => n.id === '__kamipror_session_box');
  assert.ok(box, 'must mount overlay box immediately without kh');
  assert.ok(String(box.innerHTML).includes('r.kamihimeproject.net'), `guide text must mention r.kamihimeproject.net: ${box.innerHTML}`);
  assert.equal(sandbox.__kamiprorSessionId, undefined);
});

test('经典胶片竖条切片与开场黑屏回退计算正确', () => {
  assert.deepEqual(planFilmSlices(640, 900), { frameHeight: 900, count: 1 });
  assert.deepEqual(planFilmSlices(640, 14400), { frameHeight: 900, count: 16 });
  assert.deepEqual(planFilmSlices(640, 640), { frameHeight: 640, count: 1 });
  assert.equal(isBlackFilmUrl('https://static-r.kamihimeproject.net/x/black.jpg'), true);
  assert.equal(isBlackFilmUrl('https://static-r.kamihimeproject.net/x/0001_a.jpg'), false);

  const base = 'https://static-r.kamihimeproject.net/scenarios/aaa/bbb/' + '1'.repeat(40);
  const frames = [
    { films: [`${base}/black.jpg`] },
    { films: [`${base}/black.jpg`] },
    { films: [`${base}/0001_a.jpg`] },
    { films: [`${base}/0001_b.jpg`] }
  ];
  assert.deepEqual(firstUsableFilmUrls(frames), [`${base}/0001_a.jpg`]);
  assert.equal(firstRealFilmFrameIndex(frames), 2);

  const ksUrls = [`${base}/black.jpg`, `${base}/bg_pc_h.jpg`];
  const ksFrames = [{ bg: 0 }, { bg: -1 }, { bg: 1 }];
  assert.equal(isBlackBgUrl(ksUrls[0]), true);
  assert.equal(firstUsableBgUrl(ksUrls, ksFrames), ksUrls[1]);
  assert.equal(firstRealBgFrameIndex(ksUrls, ksFrames), 2);

  const raw = JSON.stringify([
    { film: 'black.jpg', fps: 1, talk: [{ chara: 'サタン', words: 'a' }] },
    { film: '0001_b.jpg', fps: 16, talk: [{ chara: 'サタン', words: 'b' }] },
    { film: '0001_c3.jpg', fps: 8, repeat: false, talk: [{ chara: '', words: '' }] }
  ]);
  const man = buildFilmManifest(raw, 'aaa/bbb/' + '1'.repeat(40));
  assert.equal(man.frames[0].loop, true);
  assert.equal(man.frames[1].loop, true);
  assert.equal(man.frames[man.frames.length - 1].loop, false);
});

test('.ks 剧本编译：立绘 _h、背景 _pc_h、语音与 BGM URL 池及角色名映射正确', () => {
  const hash = '0123456789abcdef0123456789abcdef0123456789';
  const raw = [
    `[chara_new name="satan" storage="satan_00-${hash}.png" jname="サタン"]`,
    `[playbgm storage="bgm_talk_002-${hash}.mp3" loop=true]`,
    `[bg storage="story_bg-${hash}.jpg"]`,
    `[chara_show name="satan" top=0]`,
    '#satan',
    '[chara_mod name="satan" face="no"]',
    '[playse storage="v_satan_01.mp3" loop=false]',
    'こんにちは！[r]元気？',
    '[l][r][cm]',
    '#',
    '地の文です。',
    '[l][cm]'
  ].join('\n');
  const compiled = compileKs(raw, { dir6: 'abc/def/0123456789abcdef0123456789abcdef0123456789abcdef0123456789' });
  assert.equal(compiled.frames.length, 2);
  assert.equal(compiled.frames[0].name, 'サタン');
  assert.equal(compiled.frames[0].text, 'こんにちは！\n元気？');
  assert.ok(compiled.urls[compiled.frames[0].bg].includes(`/bgimage/story_bg_pc_h-${hash}.jpg`));
  assert.ok(compiled.frames[0].imgs.length === 1);
  assert.ok(compiled.urls[compiled.frames[0].imgs[0]].includes(`/fgimage/satan_00_h-${hash}.png`));
  assert.ok(compiled.audio[compiled.frames[0].bgm].includes(`/bgm/bgm_talk_002-${hash}.mp3`));
  assert.ok(compiled.audio[compiled.frames[0].voice].endsWith('/sound/v_satan_01.mp3'));
  assert.equal(compiled.frames[1].name, '');
  assert.ok(compiled.frames[1].voice === -1 || compiled.frames[1].voice >= 0);
});

test('经典胶片 scenario.json 解析：兼容尾随逗号与尾部杂文本，展开台词共享画面', () => {
  const text = `[\n{"talk":[{"chara":"サタン","words":"テスト1","voice":"v1.mp3"},{"chara":"","words":"テスト2"}],"film":"0001_a.jpg","fps":8,"bgm":"bgm.mp3","stay":"2s","loop":true},\n{"talk":[{"chara":"サタン","words":"テスト3"}],"film":"0002_a.jpg",},\n]; // trailing comment`;
  const parsed = parseScenarioJson(text);
  assert.equal(parsed.length, 2);
  const man = buildFilmManifest(text, 'c2d/c46/7b40b24d2302fe133063052091581f33f35e8ff45bc2dc46');
  assert.equal(man.frames.length, 3);
  assert.equal(man.frames[0].text, 'テスト1');
  assert.equal(man.frames[1].text, 'テスト2');
  assert.ok(man.frames[0].films[0].includes('/0001_a.jpg'));
  assert.ok(man.frames[0].bgm?.endsWith('/bgm.mp3'));
  assert.ok(man.frames[2].bgm?.endsWith('/bgm.mp3'));
});

test('种子目录完整且符合宿主种子格式约束，初始化为本地内容库', () => {
  const gameDir = path.resolve(process.cwd(), 'games/kamipror');
  const gz = fs.readFileSync(path.join(gameDir, 'seed/catalog.json.gz'));
  const raw = zlib.gunzipSync(gz, { maxOutputLength: 128 * 1024 ** 2 });
  const seed = JSON.parse(raw.toString('utf8'));
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'kamipror');

  const regex = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;
  for (const key of Object.keys(seed.files)) assert.ok(regex.test(key), `bad seed path ${key}`);

  const index = seed.files['library/index.json'];
  const catalog = seed.files['metadata/catalog.json'];
  assert.ok(index.characters.length > 900, `characters=${index.characters.length}`);
  assert.ok(index.stories.length > 4000, `stories=${index.stories.length}`);
  assert.equal(index.characters.length, catalog.characters.length);
  for (const st of index.stories) assert.ok(seed.files[`library/${st.file}`], `missing story file ${st.file}`);

  // Full initialize into a fresh project dir (existing files never overwritten).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kamipror-test-'));
  try {
    initializeGameData({ id: 'kamipror', name: '神姫PROJECT R', label: '神姫PROJECT R', root: gameDir, revision: '1', stylesheet: true }, tmp);
    const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.equal(idx.characters.length, catalog.characters.length);
    const profileFiltered = catalogCharacters(idx, { query: 'サタン' });
    assert.ok(profileFiltered.length >= 1);
    const favs = readFavorites(`["${idx.characters[0].id}","bogus"]`, idx);
    assert.equal(favs.has('bogus'), false);
    assert.equal(readRoute('#characters/c1/stories').id, 'c1');
    const content = roleContent(idx, idx.characters[0]);
    assert.equal(content.stories.length, idx.characters[0].storyCount);
    assert.ok(profile.features.stories && profile.features.voices);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('服务路由：非法参数与域名白名单校验', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kamipror-svc-'));
  try {
    const origin = 'http://127.0.0.1:8787';
    const svc = createService({ root: tmp, origin, fetchResource: fetch });
    const badScope = await svc.handle(new Request(`${origin}/api/collect`, { method: 'POST', body: JSON.stringify({ scope: 'bad', id: 'c1' }) }));
    assert.equal(badScope?.status, 400);
    const badHost = await svc.handle(new Request(`${origin}/api/media-resolve?k=url&u=${encodeURIComponent('https://evil.example.com/a.jpg')}`));
    assert.equal(badHost?.status, 404);
    const st = await svc.handle(new Request(`${origin}/api/status`));
    assert.equal(st?.status, 200);
    const dsvc = createDiscoveryService({ root: tmp, origin, fetchResource: fetch });
    const discoverBad = await dsvc.handle(new Request(`${origin}/api/discover`, { method: 'POST', body: JSON.stringify({ session: 'bad' }) }));
    assert.equal(discoverBad?.status, 400);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
