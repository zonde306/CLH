import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import sharp from 'sharp';

import { parseSessionInput, CONSOLE_SNIPPET } from '../games/jyogakuen/src/session.ts';
import {
  CHARA_BLINK_SEQ, actionEntry, bgmSub, charaSub, clothesSub, collectScriptAssets, collectStoryAssets, itemSub,
  movieSub, resolveSelectChoices, scriptStats, seSub, voiceSub
} from '../games/jyogakuen/src/script-utils.ts';
import { buildCatalog, GROUP_CARDS, SPRITE_NAMES, resolveOwnerByName } from '../games/jyogakuen/src/catalog.ts';
import { localLibraryFile, saveCatalog, scriptLocalFile } from '../games/jyogakuen/src/collect.ts';
import { extractLibrary } from '../games/jyogakuen/src/extract.ts';
import { resourceUrl, storyFileId } from '../games/jyogakuen/src/source.ts';
import profile from '../games/jyogakuen/viewer/profile.ts';

const UID = '1354715';
const TOKEN = '854bb0123456789abcdef0123456789a';

test('立绘眨眼使用官方 38 帧序列（睁眼 29 帧后再眨 9 帧）', () => {
  assert.equal(CHARA_BLINK_SEQ.length, 38);
  assert.deepEqual(CHARA_BLINK_SEQ.slice(0, 29), Array(29).fill(1));
  assert.deepEqual(CHARA_BLINK_SEQ.slice(29), [2, 3, 3, 2, 1, 2, 3, 2, 1]);
});

test('会话参数解析：支持 JSON、对象、查询串与混贴文本，拒绝非法格式', () => {
  assert.deepEqual(parseSessionInput(`{"u":"${UID}","t":"${TOKEN}"}`), { userId: UID, token: TOKEN });
  assert.deepEqual(parseSessionInput({ user_id: UID, login_token: TOKEN }), { userId: UID, token: TOKEN });
  assert.deepEqual(parseSessionInput(`user_id=${UID}&login_token=${TOKEN}&os=pc`), { userId: UID, token: TOKEN });
  assert.deepEqual(parseSessionInput(`粘贴说明 userId: ${UID}, token: ${TOKEN} 以上`), { userId: UID, token: TOKEN });
  assert.equal(parseSessionInput(''), null);
  assert.equal(parseSessionInput(`userId=${UID}&token=short`), null);
  assert.equal(parseSessionInput(`user_id=abc&login_token=${TOKEN}`), null);
});

function fakeDom() {
  const body: any = { children: [] as any[], appendChild(n: any) { this.children.push(n); n.parent = this; } };
  const doc: any = {
    body,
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
      return n;
    }
  };
  return {
    document: doc,
    boxText: () => (doc.getElementById('__jyogakuen_session_box')?.children || []).map((c: any) => c.tag === 'textarea' ? c.value : '').filter(Boolean)[0] || ''
  };
}

test('控制台提取脚本：语法有效，可从内存提取并显示顶部参数提示条', async () => {
  assert.doesNotThrow(() => new vm.Script(CONSOLE_SNIPPET));
  const dom = fakeDom();
  const sandbox: any = {
    window: {},
    document: dom.document,
    navigator: {},
    XMLHttpRequest: function () {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    console: { log() {}, warn() {}, error() {} },
    URLSearchParams, JSON, String, Object, Array
  };
  sandbox.window = Object.assign(sandbox, { user_id: UID, login_token: TOKEN });
  sandbox.top = sandbox;
  await vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.deepEqual(JSON.parse(dom.boxText()), { userId: UID, token: TOKEN });
});

test('控制台提取脚本：无内存实例时挂钩 XHR 捕获请求参数并在提取后还原', async () => {
  const dom = fakeDom();
  const origOpen = function () {};
  const origSend = function () {};
  const xhrProto: any = { open: origOpen, send: origSend };
  function XHR(this: any) {}
  XHR.prototype = xhrProto;
  const sandbox: any = {
    document: dom.document,
    navigator: {},
    XMLHttpRequest: XHR,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console: { log() {}, warn() {}, error() {} },
    URLSearchParams
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  await vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.notEqual(xhrProto.open, origOpen, '应临时挂钩 XHR');
  const req: any = Object.create(xhrProto);
  xhrProto.open.call(req, 'POST', 'https://koi-server-master.tencross.site/master/api/mypage/1354715/');
  xhrProto.send.call(req, `user_id=${UID}&login_token=${TOKEN}&_t=1`);
  assert.deepEqual(JSON.parse(dom.boxText()), { userId: UID, token: TOKEN });
  assert.equal(xhrProto.open, origOpen);
  assert.equal(xhrProto.send, origSend);
});

test('控制台提取脚本：误在顶层上下文执行时 alert 指出游戏网址与 game_frame', async () => {
  const alerts: string[] = [];
  const xhrProto: any = { open() {}, send() {} };
  function XHR(this: any) {}
  XHR.prototype = xhrProto;
  const sandbox: any = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 1, clearTimeout() {}, URLSearchParams,
    alert: (m: string) => alerts.push(m),
    XMLHttpRequest: XHR
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  await vm.runInNewContext(CONSOLE_SNIPPET, sandbox);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /https:\/\/play\.games\.dmm\.co\.jp\/game\/jyogakuen/);
  assert.match(alerts[0], /game_frame \(ifr\)/);
});

test('资源路径映射与资源清单解析', () => {
  assert.equal(resourceUrl('bg/b_sora.jpg'), 'https://koi-server-master.tencross.site/master/html5/img/p/story_bg/b_sora.jpg');
  assert.equal(resourceUrl('chara/1001.png'), 'https://koi-server-master.tencross.site/master/html5/swf/p/chara/m/1001.png');
  assert.equal(resourceUrl('clothes/f001.png'), 'https://koi-server-master.tencross.site/master/html5/img/p/clothes/m/f001.png');
  assert.equal(resourceUrl('item/it01.png'), 'https://koi-server-master.tencross.site/master/html5/img/p/story_item/it01.png');
  assert.equal(resourceUrl('movie/ma01_2A.jpg'), 'https://koi-server-master.tencross.site/master/html5/img/p/movie/ma01_2A.jpg');
  assert.equal(resourceUrl('bgm/akarui1.mp3'), 'https://koi-server-master.tencross.site/master/music/p/bgm/akarui1.mp3');
  assert.equal(resourceUrl('se/pi.mp3'), 'https://koi-server-master.tencross.site/master/music/p/se/pi.mp3');
  assert.equal(resourceUrl('voice/chara/09_0_01_ino_001.mp3'), 'https://koi-server-master.tencross.site/master/music/p/voice/chara/09_0_01_ino_001.mp3');
  assert.equal(resourceUrl('voice/card/1_11000011.mp3'), 'https://koi-server-master.tencross.site/master/music/p/voice/card/1_11000011.mp3');
  assert.equal(resourceUrl('card/xxl/11000011.jpg'), 'https://koi-server-master.tencross.site/master/img/p/card/xxl/11000011.jpg');
  assert.equal(resourceUrl('scene/s/110000.jpg'), 'https://koi-server-master.tencross.site/master/img/p/scene/s/110000.jpg');

  assert.equal(charaSub('1010.swf'), 'chara/1010.png');
  assert.equal(clothesSub('f001.png'), 'clothes/f001.png');
  assert.equal(itemSub('it01.png'), 'item/it01.png');
  assert.equal(movieSub('ma01_2A.swf'), 'movie/ma01_2A.jpg');
  assert.equal(bgmSub('akarui1.mp3'), 'bgm/akarui1.mp3');
  assert.equal(seSub('pi.mp3'), 'se/pi.mp3');
  assert.equal(voiceSub('09_0_01_ino_001.mp3'), 'voice/chara/09_0_01_ino_001.mp3');
  assert.equal(voiceSub('.mp3'), '');

  assert.deepEqual(actionEntry({ bg: { src: 'a.jpg' } }), { key: 'bg', val: { src: 'a.jpg' } });
  assert.equal(actionEntry(null), null);

  const script = [
    { bg: { type: null, src: 'b_sora.jpg' } },
    { char: { src: '1010.swf', eye: 0, lip: 0, fashion: 'f001.png' } },
    { text: { name: '幕ノ内　桜子', color: 2, serif: '「你好」' } },
    { vo: { src: '09_0_01_ino_001.mp3' } },
    { bgm: { src: 'akarui1.mp3' } },
    { se: { src: 'pi.mp3' } },
    { movie: { src: 'ma01_2A.swf', action: 'loop' } },
    { item: { src: 'it01.png' } },
    { wait: -2 }
  ];
  const assets = collectScriptAssets(script);
  assert.deepEqual(assets.images.sort(), ['bg/b_sora.jpg', 'chara/1010.png', 'clothes/f001.png', 'item/it01.png', 'movie/ma01_2A.jpg'].sort());
  assert.deepEqual(assets.sounds.sort(), ['bgm/akarui1.mp3', 'se/pi.mp3']);
  assert.deepEqual(assets.voices, ['voice/chara/09_0_01_ino_001.mp3']);
  assert.deepEqual(assets.movies, ['ma01_2A.jpg']);
  assert.deepEqual(assets.charaIds, ['1010']);
  const stats = scriptStats(script);
  assert.equal(stats.dialogue, 1);
  assert.equal(stats.voiceTotal, 1);
  assert.equal(stats.movieCount, 1);

  const selectScript = [{ select: [{ answer: '正解', next: 'nampa_1001_1_1.json' }, { answer: '失败', next: '' }] }];
  const choices = resolveSelectChoices(selectScript, '1001', '1', new Set(['nampa/nampa_1001_1_1', 'nampa/nampa_1001_1_2']));
  assert.deepEqual(choices.map(c => [c.scriptId, c.exists]), [['nampa/nampa_1001_1_1', true], ['nampa/nampa_1001_1_2', true]]);

  const storyAssets = collectStoryAssets(
    { scriptId: 'quest/quest_pro_1', scripts: ['quest/quest_pro_1'], heroineId: '1001', lewdImage: 'scene/s/110000.jpg' },
    { 'quest/quest_pro_1': script }
  );
  assert.ok(storyAssets.images.includes('scene/s/110000.jpg'));
  assert.ok(storyAssets.voices.includes('voice/chara/09_0_01_ino_001.mp3'));
});

test('目录聚合：角色卡牌归属、逆ナン选项与合集分组', () => {
  const selectScripts = {
    'nampa/nampa_select_1001_1': [{ select: [{ answer: 'A', next: 'nampa_1001_1_1.json' }, { answer: 'B', next: 'nampa_1001_1_2.json' }] }]
  };
  const catalog = buildCatalog({
    cards: [{ card_id: 11000011, rarity: { rarity_name: 'N' } }, { card_id: 99000001, rarity: { rarity_name: 'R' } }],
    cardDetails: {
      '11000011': { card_data: { name: 'ナナ', rarity: { rarity_name: 'N' }, voice: 'https://koi-server-master.tencross.site/master/music/p/voice/card/1_11000011.mp3' } },
      '99000001': { card_data: { name: '未知角色', rarity: { rarity_name: 'R' } } }
    },
    lewd: [{ lewd_scene_id: 110000, scene_division: 'stage', scene_name: 'ナナおさわり', lewd_image: 'x', story_file: 'https://koi-server-master.tencross.site/master/story/p/album/ma00_0.json' }],
    scriptPaths: [
      'album/ma00_0', 'nampa/nampa_1001_1', 'nampa/nampa_select_1001_1', 'nampa/nampa_1001_1_1', 'nampa/nampa_1001_1_2',
      'quest/quest_pro_1', 'quest/quest_clear_1', 'quest/quest_area_1_2', 'event/raid/quest_first_7', 'tutorial/tyu01'
    ],
    selectScripts
  } as any);
  assert.equal(catalog.characters.length, Object.keys(SPRITE_NAMES).length + GROUP_CARDS.length);
  const nana = catalog.characters.find((c: any) => c.id === '1001');
  assert.equal(nana.cards.length, 1);
  assert.equal(nana.cards[0].cardId, '11000011');
  assert.equal(nana.cards[0].hasVoice, true);
  const groupCards = catalog.characters.find((c: any) => c.id === 'group-cards');
  assert.equal(groupCards.cards.length, 1);
  const album = catalog.stories.find((s: any) => s.scriptId === 'album/ma00_0');
  assert.equal(album.character, '1001');
  assert.equal(album.adult, true);
  assert.equal(album.lewdImage, 'scene/s/110000.jpg');
  assert.equal(album.file, `stories/${storyFileId('album/ma00_0')}.json`);
  const nampa = catalog.stories.find((s: any) => s.scriptId === 'nampa/nampa_1001_1');
  assert.equal(nampa.select.choices.length, 2);
  assert.equal(nampa.scripts.length, 4);
  assert.ok(nampa.select.choices.every((c: any) => c.file?.startsWith('stories/')));
  assert.ok(catalog.stories.some((s: any) => s.scriptId === 'quest/quest_pro_1' && s.character === 'group-main'));
  assert.ok(catalog.stories.some((s: any) => s.scriptId === 'event/raid/quest_first_7' && s.character === 'group-event'));
  assert.equal(resolveOwnerByName('ナナ（水着）'), '1001');
});

test('extractLibrary 索引实时反映媒体落盘状态、立绘合成与动态 CG 元数据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clh-jy-test-'));
  try {
    saveCatalog(root, {
      version: 1, game: 'jyogakuen', updatedAt: new Date().toISOString(),
      characters: [{ id: '1001', name: 'ナナ', kind: 'chara', main: true, sprites: ['1001'], cards: [{ cardId: '11000011', name: 'ナナ', rarity: 'N' }], storyIds: ['s1'] }],
      stories: [{
        id: 's1', scriptId: 'quest/quest_pro_1', file: 'stories/s1.json', scripts: ['quest/quest_pro_1'],
        title: '主线剧情 第1话', character: 'group-main', characters: ['group-main', '1001'], category: 'quest',
        categoryLabel: '主线剧情', groupLabel: '主线剧情', adult: false, lewdImage: 'scene/s/110000.jpg'
      }]
    });
    const script = [
      { bg: { type: null, src: 'b_sora.jpg' } },
      { char: { src: '1001.swf', eye: 0, lip: 0 } },
      { vo: { src: '09_0_01_nana_001.mp3' } },
      { movie: { src: 'ma01_2A.swf' } },
      { text: { name: 'ナナ', color: 2, serif: '「你好」' } },
      { wait: -2 }
    ];
    const storyPath = scriptLocalFile(root, 'quest/quest_pro_1');
    fs.mkdirSync(path.dirname(storyPath), { recursive: true });
    fs.writeFileSync(storyPath, JSON.stringify(script));
    const metaPath = localLibraryFile(root, 'res/movie/movie.json');
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(metaPath, JSON.stringify([{ file: 'ma01_2A.jpg', frame: 30, loop: false, fps: 12 }]));

    const before = await extractLibrary(root);
    assert.equal(before.stories[0].downloaded, true);
    assert.equal(before.stories[0].complete, false);
    assert.equal(before.stories[0].dialogue, 1);
    assert.equal(before.stories[0].voiceTotal, 1);
    assert.equal(before.stories[0].voiceSaved, 0);
    assert.equal(before.stories[0].movieCount, 1);
    assert.deepEqual(before.movies['ma01_2A.jpg'], { frame: 30, fps: 12, loop: false });

    // 写入素材与立绘 sheet（900x1440 足以覆盖 body/eye/lip 裁切区）
    const sheetPath = localLibraryFile(root, 'res/chara/1001.png');
    fs.mkdirSync(path.dirname(sheetPath), { recursive: true });
    await sharp({ create: { width: 900, height: 1440, channels: 4, background: { r: 200, g: 150, b: 180, alpha: 1 } } }).png().toFile(sheetPath);
    for (const sub of ['res/bg/b_sora.jpg', 'res/voice/chara/09_0_01_nana_001.mp3', 'res/movie/ma01_2A.jpg', 'res/card/11000011.jpg', 'res/voice/card/1_11000011.mp3', 'res/scene/s/110000.jpg']) {
      const p = localLibraryFile(root, sub);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
    }

    const after = await extractLibrary(root);
    assert.equal(after.stories[0].complete, true);
    assert.equal(after.stories[0].voiceSaved, 1);
    const nana = after.characters.find((c: any) => c.id === '1001');
    assert.equal(nana.portraits.length, 1);
    assert.equal(nana.portraits[0].file, 'portraits/1001.jpg');
    assert.ok(fs.existsSync(localLibraryFile(root, 'portraits/1001.jpg')));
    assert.ok(fs.existsSync(localLibraryFile(root, 'icons/1001.jpg')));
    assert.ok(nana.cg.some((c: any) => c.file === 'res/card/11000011.jpg'));
    assert.ok(nana.cg.some((c: any) => c.file === 'res/scene/s/110000.jpg'));
    assert.ok(nana.voices.some((v: any) => v.file === 'res/voice/card/1_11000011.mp3'));
    assert.ok(nana.voices.some((v: any) => v.file === 'res/voice/chara/09_0_01_nana_001.mp3'));
    assert.ok(nana.stories.includes('s1'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('查看器 profile：拉取会话配置、路由与角色页内容映射', () => {
  assert.ok(profile.discoverySession.code.includes('login_token'));
  assert.ok(profile.discoverySession.help.includes('game_frame (ifr)'));
  assert.ok(profile.discoverySession.help.includes('osapi.games.dmm.com'));
  assert.equal(profile.discoverySession.siteUrl, 'https://play.games.dmm.co.jp/game/jyogakuen');
  assert.deepEqual(profile.readRoute('#characters/1001/stories'), { tab: 'characters', id: '1001', section: 'stories' });
  assert.deepEqual(profile.readRoute('#characters/group-main/stories'), { tab: 'characters', id: 'group-main', section: 'stories' });
  assert.equal(profile.routeHash('characters', '1001', 'presentation'), '#characters/1001/presentation');
  const rc = profile.roleContent({ stories: [{ id: 's1', character: '1001' }, { id: 's2', character: 'group-main', characters: ['1001'] }] }, { id: '1001', portraits: [], cg: [], voices: [] });
  assert.equal(rc.stories.length, 2);
  assert.match(profile.portraitStatus({ id: '1001', portraits: [1], cg: [1, 2], voices: [1] }), /立绘 1 张 · CG 2 张 · 语音 1 条/);
});
