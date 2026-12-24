import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { parseSessionInput, CONSOLE_SNIPPET } from '../games/artwhirl_r/src/session.ts';
import { voiceSubPath, soundSubPath, safeImagePath, pageState, collectScriptAssets } from '../games/artwhirl_r/src/script-utils.ts';
import { buildCatalog, GROUP_CARDS } from '../games/artwhirl_r/src/catalog.ts';
import { saveCatalog, localLibraryFile } from '../games/artwhirl_r/src/collect.ts';
import { extractLibrary } from '../games/artwhirl_r/src/extract.ts';
import { storyFileId } from '../games/artwhirl_r/src/source.ts';
import profile from '../games/artwhirl_r/viewer/profile.ts';

const UID = '12345678';
const TOKEN = '0123456789abcdef0123456789abcdef';

test('会话参数解析：支持 JSON、对象、查询串与 Cookie 混贴，拒绝非法格式', () => {
  assert.deepEqual(parseSessionInput(`{"userId":"${UID}","token":"${TOKEN}"}`), { userId: UID, token: TOKEN });
  assert.deepEqual(parseSessionInput({ owner_user_id: UID, owner_user_token: TOKEN }), { userId: UID, token: TOKEN });
  assert.deepEqual(parseSessionInput(`owner_user_id=${UID}&owner_user_token=${TOKEN}&os=pc`), { userId: UID, token: TOKEN });
  assert.deepEqual(parseSessionInput(`粘贴说明 userId: ${UID}, token: ${TOKEN} 以上`), { userId: UID, token: TOKEN });
  assert.equal(parseSessionInput(''), null);
  assert.equal(parseSessionInput(`userId=${UID}&token=short`), null);
  assert.equal(parseSessionInput(`owner_user_id=abc&owner_user_token=${TOKEN}`), null);
});

/** 模拟 iframe 中可用的最小 DOM（跨源 iframe 禁用 prompt/alert，代码应改为渲染顶部提示条）。 */
function fakeDom(eventParam?: any) {
  const nodes: any[] = [];
  const body: any = { children: [] as any[], appendChild(n: any) { this.children.push(n); n.parent = this; } };
  const doc: any = {
    body,
    eventParam,
    execCommand: () => true,
    getElementById: (id: string) => body.children.find((n: any) => n.id === id) || null,
    createElement: (tag: string) => {
      const n: any = {
        tag, id: '', textContent: '', value: '', children: [] as any[],
        setAttribute() {},
        appendChild(c: any) { n.children.push(c); return c; },
        remove() { body.children = body.children.filter((c: any) => c !== n); },
        focus() {}, select() {}, click() { if (typeof n.onclick === 'function') n.onclick(); }
      };
      nodes.push(n);
      return n;
    }
  };
  return {
    document: doc,
    boxText: () => (doc.getElementById('__artwhirl_session_box')?.children || []).map((c: any) => c.tag === 'textarea' ? c.value : '').filter(Boolean)[0] || '',
    clickCopy: () => {
      const box = doc.getElementById('__artwhirl_session_box');
      const row = box?.children.find((c: any) => c.tag === 'div' && c.children.some((x: any) => x.tag === 'button'));
      row.children[0].click();
      return row.children[0].textContent as string;
    }
  };
}

test('控制台提取脚本：语法有效，能从 Phaser 内存提取并显示顶部参数提示条', async () => {
  assert.doesNotThrow(() => new vm.Script(CONSOLE_SNIPPET));
  const dom = fakeDom();
  const sandbox: any = {
    window: {
      Phaser: {
        GAMES: [{ state: { user: { ownerUserToken: TOKEN, ownerUserId: Number(UID) } } }]
      }
    },
    document: dom.document,
    navigator: {},
    XMLHttpRequest: function () {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    console: { log() {}, warn() {} },
    URLSearchParams,
    JSON, String, Object, Array
  };
  sandbox.window.document = dom.document;
  sandbox.window.top = { crossOrigin: true };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {} };
  sandbox.window.XMLHttpRequest = sandbox.XMLHttpRequest;
  await vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.deepEqual(JSON.parse(dom.boxText()), { userId: UID, token: TOKEN });
  assert.match(dom.clickCopy(), /已复制/);
});

test('控制台提取脚本：无内存实例时通过拦截请求参数提取并在完成后还原钩子', async () => {
  const dom = fakeDom();
  const origOpen = function () {};
  const origSend = function () {};
  const xhrProto: any = { open: origOpen, send: origSend };
  function XHR(this: any) { this.url = ''; }
  XHR.prototype = xhrProto;
  const sandbox: any = {
    window: {},
    document: dom.document,
    navigator: {},
    XMLHttpRequest: XHR,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console: { log() {}, warn() {} },
    URLSearchParams
  };
  await vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.notEqual(xhrProto.open, origOpen, '非 Phaser 环境应临时挂钩 XHR');
  const req: any = Object.create(xhrProto);
  xhrProto.open.call(req, 'POST', 'https://server-master-pc-r.tencross.site/api/chara/getCharaList');
  xhrProto.send.call(req, `owner_user_id=${UID}&owner_user_token=${TOKEN}&_t=1`);
  assert.deepEqual(JSON.parse(dom.boxText()), { userId: UID, token: TOKEN });
  assert.equal(xhrProto.open, origOpen, '提取后必须还原 open');
  assert.equal(xhrProto.send, origSend, '提取后必须还原 send');
});

test('控制台提取脚本：优先从非枚举 window.document.eventParam 内嵌框架实例直读', () => {
  const dom = fakeDom({ options: { exConnector: { user: { ownerUserId: UID, ownerUserToken: TOKEN } } } });
  const sandbox: any = {
    console: { log() {}, warn() {}, error() {} },
    navigator: {},
    setTimeout: () => 1, clearTimeout() {}, URLSearchParams,
    XMLHttpRequest: function () {}
  };
  sandbox.window = sandbox;
  sandbox.top = { crossOrigin: true };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {} };
  // 与真实游戏内嵌 iframe 一致：window.document 非枚举，eventParam.options.exConnector.user 持有凭证
  Object.defineProperty(sandbox, 'document', { enumerable: false, value: dom.document });
  vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.deepEqual(JSON.parse(dom.boxText()), { userId: UID, token: TOKEN });
});

test('控制台提取脚本：误在顶层上下文执行时立即 alert 指出游戏网址与 gadgets/ifr，并支持 URL query 捕获', () => {
  const alerts: string[] = [];
  let prompted = '';
  const xhrProto: any = { open() {}, send() {} };
  function XHR(this: any) {}
  XHR.prototype = xhrProto;
  const sandbox: any = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 1, clearTimeout() {}, URLSearchParams,
    alert: (m: string) => alerts.push(m),
    prompt: (_m: string, val: string) => { prompted = val; },
    XMLHttpRequest: XHR
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /https:\/\/play\.games\.dmm\.co\.jp\/game\/artwhirl_r/);
  assert.match(alerts[0], /game_frame \(ifr\)/);
  const req: any = Object.create(xhrProto);
  req.__awUrl = `https://server-master-pc-r.tencross.site/quest/getQuestCategory?owner_user_id=${UID}&owner_user_token=${TOKEN}`;
  xhrProto.send.call(req, '');
  assert.deepEqual(JSON.parse(prompted), { userId: UID, token: TOKEN });
});

test('资源路径映射：语音 group、BGM/SE sound 与路径安全', () => {
  assert.equal(voiceSubPath('MAHO_ca10abcdef_01.mp3'), 'voice/MAHO_ca10/MAHO_ca10abcdef_01.mp3');
  assert.equal(voiceSubPath('MAHO_abcd_01.mp3'), 'voice/MAHO/MAHO_abcd_01.mp3');
  assert.equal(voiceSubPath('system/se_battle.mp3'), 'voice/system/se_battle.mp3');
  assert.equal(soundSubPath('bgm/akarui01.mp3'), 'sound/bgm/akarui01.mp3');
  assert.equal(soundSubPath('bgm/battle04'), 'sound/bgm/battle04.mp3');
  assert.equal(soundSubPath('../escape.mp3'), '');
  assert.equal(safeImagePath('bg/country_village.jpg'), 'bg/country_village.jpg');
  assert.equal(safeImagePath('../secret.jpg'), '');
});

test('剧本页状态与资源清单解析：转场 effect 取下一页、waits 透传、立绘/语音/BGM 汇总', () => {
  const script = {
    dic: [null, 'bg/a.jpg', 'bgm/akarui01.mp3', '#ffdcf5', 'メイ', 'こんにちは{n1}', { key: 'MAY', body: 'body20', brow: 'b4', eye: 'e2', lip: 'r1', h: true, pos: 0.3 }, 'effect/frame/recall.png', 'notice/ev1/notice.jpg'],
    texts: ['こんにちは{n1}', ''],
    names: [4, 4],
    colors: [3, 3],
    bgs: [1, 1],
    bgms: [2, 2],
    effects: [7, 8],
    voices: ['MAY_01.mp3', null],
    waits: [-2, 1000],
    charas: [[6], [6]],
    chara_keys: ['MAY'],
    chara_bodies: { 'chara/MAY/body20.png': 'MAY_body20' },
    resources: ['bg/a.jpg', 'bgm/akarui01.mp3', 'notice/ev1/notice.jpg'],
    others: [[{ cmd: 'bg_change', val: 'c' }], []],
    panels: [null, null]
  };
  const st0 = pageState(script, 0);
  assert.equal(st0.text, 'こんにちはオーナー');
  assert.equal(st0.color, '#ffdcf5');
  assert.equal(st0.bgTransition, 'c');
  assert.equal(st0.effect, 'notice/ev1/notice.jpg'); // 官方：转场页取下一页 effect
  assert.equal(st0.wait, -2);
  assert.equal(st0.charas.length, 1);
  assert.equal(st0.charas[0].brow, 'b4');
  const st1 = pageState(script, 1);
  assert.equal(st1.wait, 1000);
  assert.equal(st1.effect, 'notice/ev1/notice.jpg');

  const assets = collectScriptAssets(script);
  assert.ok(assets.images.includes('bg/a.jpg'));
  assert.ok(assets.images.includes('effect/frame/recall.png'));
  assert.ok(assets.images.includes('notice/ev1/notice.jpg'));
  assert.ok(assets.images.includes('chara/MAY/body20.png'));
  assert.ok(assets.sounds.includes('sound/bgm/akarui01.mp3'));
  assert.ok(assets.voices.includes('voice/MAY/MAY_01.mp3'));
  assert.deepEqual(assets.charaAtlases, ['chara/MAY']);
});

test('目录聚合：角色服装去重、合集卡分组、H 场景归属与图鉴补全', () => {
  const catalog = buildCatalog({
    charaGroups: [{ res_id: 'MAHO', name: 'マホ', atlas_res_id: { 0: 'MAHO', 1: 'MAHO_ca1' } }],
    groupsByCategory: {
      main: [{ sys_id: 1, res_id: 'mt', name: 'メイン' }],
      chara: [{ sys_id: 2, res_id: 'MAHO', name: 'マホ' }],
      event: [], other: [], ruins: [], dungeon: []
    },
    stages: [
      { category: 'main', sys_id: 1, res_id: 'mt' },
      { category: 'chara', sys_id: 2, res_id: 'MAHO' }
    ],
    storiesByGroupKey: {
      'main:1': [{ res_id: 'mt/1', label: '第1話' }],
      'chara:2': [{ res_id: 'MAHO/1', label: '第1話' }, { res_id: 'MAHO/1', label: '重复项' }]
    },
    hStoryList: [{ quest_story_res_id: 'MAHO/h1', chara_res_id: 'MAHO', chara_name: 'マホ', category: '基本ストーリー' }],
    gallery: { episode: [{ quest_story_res_id: 'MAHO_ep1/1', name: 'おまけ' }] }
  } as any);

  assert.equal(catalog.characters.length, 1 + GROUP_CARDS.length);
  const maho = catalog.characters.find(c => c.id === 'MAHO');
  assert.equal(maho.outfits.length, 2);
  assert.equal(maho.storyIds.length, 3); // 角色关卡 1 篇（去重）+ H 场景 1 篇 + 归属到该角色的图鉴小故事 1 篇
  assert.equal(catalog.stories.length, 4); // main + chara + h + episode
  assert.ok(catalog.stories.some(s => s.character === 'group-main'));
  assert.ok(catalog.stories.some(s => s.character === 'MAHO' && s.adult));
  for (const s of catalog.stories) assert.match(s.file, new RegExp(`^stories/${s.id}\\.json$`));
  assert.equal(storyFileId('MAHO/1'), sId(catalog, 'MAHO/1'));
});

function sId(catalog: any, scriptId: string) {
  return catalog.stories.find((s: any) => s.scriptId === scriptId)?.id;
}

test('extractLibrary 索引实时反映媒体落盘状态（不缓存过时的语音/CG/完整度统计）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clh-aw-test-'));
  try {
    const script = {
      dic: [null, 'bg/cg_test.jpg', '#ffffff', 'マホ', 'セリフ', { key: 'MAHO', body: 'body00', brow: 'b', eye: 'e', lip: 'r', h: false, pos: 0.5 }],
      texts: ['セリフ', 'セリフ2'],
      names: [3, 3], colors: [2, 2], bgs: [1, 1], bgms: [null, null],
      effects: [null, null], voices: ['MAHO_01.mp3', 'MAHO_01.mp3'],
      waits: [-2, -2], charas: [[5], [5]], chara_keys: ['MAHO'],
      chara_bodies: {}, resources: [], others: [[], []], panels: [null, null]
    };
    saveCatalog(root, {
      version: 1, game: 'artwhirl_r', updatedAt: new Date().toISOString(),
      characters: [{ id: 'MAHO', key: 'MAHO', name: 'マホ', kind: 'chara', outfits: [{ costume: 0, resId: 'MAHO', label: '通常服装' }], storyIds: ['s1'] }],
      stories: [{ id: 's1', scriptId: 'MAHO/1', file: 'stories/s1.json', title: 'マホ · 第1話', character: 'MAHO', characters: ['MAHO'], category: 'chara', categoryLabel: '角色剧情' }]
    });
    const storyPath = localLibraryFile(root, 'stories/s1.json');
    fs.mkdirSync(path.dirname(storyPath), { recursive: true });
    fs.writeFileSync(storyPath, JSON.stringify(script));

    const before = await extractLibrary(root);
    assert.equal(before.stories[0].complete, false);
    assert.equal(before.stories[0].voiceSaved, 0);
    assert.equal(before.stats.cgImages, 0);

    // 模拟后台 collect 落盘媒体（剧本 JSON 本身 mtime/大小不变）
    for (const sub of ['res/voice/MAHO/MAHO_01.mp3', 'res/bg/cg_test.jpg', 'res/chara/MAHO/layout.json', 'res/chara/MAHO/body00.png']) {
      const p = localLibraryFile(root, sub);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
    }
    const after = await extractLibrary(root);
    assert.equal(after.stories[0].complete, true);
    assert.equal(after.stories[0].voiceSaved, 1);
    assert.equal(after.stories[0].voiceTotal, 1);
    assert.equal(after.stats.cgImages, 1);
    assert.equal(after.characters[0].cg.length, 1);
    assert.equal(after.characters[0].voices.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('查看器 profile：拉取会话配置、路由与角色页内容映射', () => {
  assert.ok(profile.discoverySession.code.includes('owner_user_token'));
  assert.ok(profile.discoverySession.help.includes('game_frame (ifr)'));
  assert.ok(profile.discoverySession.help.includes('osapi.games.dmm.com'));
  assert.equal(profile.discoverySession.siteUrl, 'https://play.games.dmm.co.jp/game/artwhirl_r');
  assert.deepEqual(profile.readRoute('#characters/group-main/stories'), { tab: 'characters', id: 'group-main', section: 'stories' });
  assert.equal(profile.routeHash('characters', 'MAHO', 'presentation'), '#characters/MAHO/presentation');
  const rc = profile.roleContent({ stories: [{ id: 's1', character: 'MAHO' }] }, { id: 'MAHO', portraits: [], cg: [], voices: [] });
  assert.equal(rc.stories.length, 1);
});
