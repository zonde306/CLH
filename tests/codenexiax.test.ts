import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { cleanStoryText, compileStories, type StoryCompileSource } from '../games/codenexiax/src/stories.ts';
import { canonicalId, collectionScope } from '../games/codenexiax/src/collect.ts';
import { createService, closeUnityWorkers } from '../games/codenexiax/src/index.ts';
import { initializeGameData } from '../app/initialize.ts';

test.after(() => closeUnityWorkers());

test('cleanStoryText normalizes escaped newlines and protagonist placeholder', () => {
  assert.equal(cleanStoryText('赤い光\\n{name}へ\r\n終わり'), '赤い光\nオペレーターへ\n終わり');
});

test('compileStories folds stage rows, tracks slots/cg/bgm state and skips dev stubs', () => {
  const jp: Record<string, string> = {
    CharacterName1001: '如月弥生', CharacterAVG1: 'ミヤビ', CharacterAVG2: 'シノ',
  };
  const rows: Array<Record<string, string>> = [
    { Id: '10001', NextDialogID: '10002', DialogType: '0', Text_jp: '', CharacterID: '10011', NameStr: '', CharacterTransform: '1', Position: '1', StoryBackgroundID: '100', CGResourceID: '', BgmID: 'bgBGM', SoundID: '0', Se: 'Finish', CGAnimName: '' },
    { Id: '10002', NextDialogID: '10003', DialogType: '1', Text_jp: 'こんにちは、{name}。', CharacterID: '10011', NameStr: 'CharacterAVG1', CharacterTransform: '0', Position: '1', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: '', Se: '0', CGAnimName: '' },
    { Id: '10003', NextDialogID: '100035', DialogType: '0', Text_jp: '', CharacterID: '0', NameStr: '', CharacterTransform: '0', Position: '0', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: 'AVG1001', Se: '0', CGAnimName: '' },
    { Id: '100035', NextDialogID: '10004', DialogType: '1', Text_jp: 'スパインCGに切り替わりました。アニメ指定がなくてもスパインで再生されます。十分な文字数です。', CharacterID: '0', NameStr: '', CharacterTransform: '0', Position: '0', StoryBackgroundID: '', CGResourceID: '100503', BgmID: '', SoundID: 'AVG1001', Se: '0', CGAnimName: '' },
    { Id: '10004', NextDialogID: '10005', DialogType: '2', Text_jp: '画面に美しい光が満ちていくのであった。二人の物語はここから始まる。さらに続く言葉を並べて十分な長さを確保する。', CharacterID: '0', NameStr: '', CharacterTransform: '0', Position: '0', StoryBackgroundID: '', CGResourceID: '100502', BgmID: '', SoundID: '', Se: '0', CGAnimName: '' },
    { Id: '10005', NextDialogID: '10006', DialogType: '1', Text_jp: '次のセリフですよ、きちんと最後まで読んでくださいね。十分な文字数を足すための追加テキストです。', CharacterID: '10012', NameStr: 'CharacterAVG2', CharacterTransform: '1', Position: '3', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: '', Se: '0', CGAnimName: '' },
    { Id: '10006', NextDialogID: '10007', DialogType: '1', Text_jp: 'さらにもう一句、物語を終わらせないための長いセリフをここに置いておきますね。十分な長さになりました。', CharacterID: '10012', NameStr: 'CharacterAVG2', CharacterTransform: '0', Position: '3', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: '', Se: '0', CGAnimName: '' },
    { Id: '10007', NextDialogID: '10008', DialogType: '1', Text_jp: '本当に最後のセリフです。これで七行以上になりましたのでフィルタを通過するはずです。', CharacterID: '10012', NameStr: 'CharacterAVG2', CharacterTransform: '0', Position: '3', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: '', Se: '0', CGAnimName: '' },
  ];
  // 测试短桩（<5 句日文）应被排除
  rows.push(
    { Id: '90001', NextDialogID: '90002', DialogType: '2', Text_jp: 'テスト', CharacterID: '0', NameStr: '', CharacterTransform: '0', Position: '0', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: '', Se: '', CGAnimName: '' },
    { Id: '90002', NextDialogID: '0', DialogType: '2', Text_jp: 'テスト2', CharacterID: '0', NameStr: '', CharacterTransform: '0', Position: '0', StoryBackgroundID: '', CGResourceID: '', BgmID: '', SoundID: '', Se: '', CGAnimName: '' },
  );

  const src: StoryCompileSource = {
    table(name) {
      if (name === 'AVGStory') return rows;
      if (name === 'FigureAsset') return [{ Id: '10011', Name: 'CharacterName1001' }, { Id: '10012', Name: 'CharacterName1002' }];
      return [];
    },
    i2(key, fallback = '') { return jp[key] || fallback; },
    hasAsset(p) { return p.startsWith('Assets/Arts/AVGBG/100') || p.includes('AVGCG/100502'); },
    hasBundle(stem) { return stem === 'share_assets_arts_spines_avgcg_100503'; },
  };

  const { metas, docs } = compileStories(src);
  assert.equal(metas.length, 1);
  assert.equal(metas[0].id, 's-10001');
  const doc = docs.get('s-10001')!;
  assert.ok(doc.steps.length >= 4);
  const firstDialog = doc.steps.find(s => s.text.includes('こんにちは'))!;
  assert.equal(firstDialog.speaker, 'ミヤビ');
  assert.equal(firstDialog.text, 'こんにちは、オペレーター。');
  assert.equal(firstDialog.bgm, 'GameBgm');
  assert.equal(firstDialog.bg, 'avgbg:100');
  assert.deepEqual(firstDialog.se, ['Finish']);
  assert.deepEqual(firstDialog.actors, [{ pos: 1, u: 'figure:10011' }]);

  const cgStep = doc.steps.find(s => s.cg)!;
  assert.equal(cgStep.cg!.kind, 'spine');
  assert.equal(cgStep.cg!.u, 'avgcg:100503');
  assert.equal(cgStep.sound, 'AVG1001');
  // 无 Spine 包的局部条带贴图 ID（100502）不切换到黑底图片，保持上一段 Spine CG
  const nextStep = doc.steps[doc.steps.indexOf(cgStep) + 1];
  assert.equal(nextStep.cg!.u, 'avgcg:100503');
});

test('canonicalId and collectionScope validate inputs', () => {
  assert.equal(canonicalId('1001'), '1001');
  assert.equal(canonicalId('all'), 'all');
  assert.equal(canonicalId('*'), 'all');
  assert.equal(canonicalId('../escape'), null);
  assert.equal(canonicalId(''), null);
  assert.equal(collectionScope('ui'), 'all');
  assert.equal(collectionScope('story-ui'), 'stories');
  assert.equal(collectionScope('bogus'), 'all');
});

test('createService rejects invalid parameters without touching network', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cnx-svc-'));
  const origin = 'http://127.0.0.1:0';
  const svc = createService({ root, origin, fetchResource: async () => new Response('') });
  try {
    const badKind = await svc.handle(new Request(`${origin}/api/media-resolve?k=bogus&u=x`));
    assert.equal(badKind?.status, 400);
    const badEnc = await svc.handle(new Request(`${origin}/api/media/image/%25E0%25A4%25A`));
    assert.equal(badEnc?.status, 400);
    const badPost = await svc.handle(new Request(`${origin}/api/collect`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '../bad' }),
    }));
    assert.equal(badPost?.status, 400);
    const passthrough = await svc.handle(new Request(`${origin}/api/other`));
    assert.equal(passthrough, null);
  } finally {
    closeUnityWorkers();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seed archive passes host initializeGameData contract and restores 77 stories', () => {
  const seedPath = path.resolve('games/codenexiax/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath), 'seed archive exists');
  const seed = JSON.parse(gunzipSync(fs.readFileSync(seedPath)).toString('utf8'));
  assert.equal(seed.version, 1);
  assert.equal(seed.game, 'codenexiax');
  assert.ok(seed.files['library/index.json']);
  assert.ok(seed.files['metadata/catalog.json']);
  for (const rel of Object.keys(seed.files)) {
    assert.match(rel, /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/);
    assert.equal(typeof seed.files[rel], 'object');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cnx-seed-'));
  try {
    const game = { id: 'codenexiax', name: 'Codenexia X', root: path.resolve('games/codenexiax') };
    initializeGameData(game as never, root);
    const idx = JSON.parse(fs.readFileSync(path.join(root, 'library/index.json'), 'utf8'));
    assert.equal(idx.characters.length, 13);
    assert.equal(idx.stories.length, 77);
    assert.ok(fs.existsSync(path.join(root, 'metadata/catalog.json')));
    const storyFiles = fs.readdirSync(path.join(root, 'library/stories')).filter(f => f.endsWith('.json'));
    assert.equal(storyFiles.length, 77);
    const sample = JSON.parse(fs.readFileSync(path.join(root, 'library/stories', storyFiles[0]), 'utf8'));
    assert.ok(Array.isArray(sample.steps) && sample.steps.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
