import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseScript, storyIdForScript } from '../games/taimanin_rpgx/src/story.ts';
import { encodeSteps, decodeSteps } from '../games/taimanin_rpgx/src/steps-codec.ts';
import { canonicalId, collectionScope, buildLibrary, buildSeedFiles } from '../games/taimanin_rpgx/src/catalog.ts';
import { voiceUrl, findFolderMatch } from '../games/taimanin_rpgx/src/source.ts';
import { createService } from '../games/taimanin_rpgx/src/index.ts';
import { initializeGameData } from '../app/initialize.ts';

const SAMPLE = [
  '//■EV001a テスト回想',
  '<BGM_PLAY>bgm_001',
  '<BG>bg_0100_01',
  '<ACTOR>0,chr_0001_a,100,0,0',
  '<ACTOR>1,rt_t003a_r18,-300,0,0',
  '<VOICE_PLAY>chr_0001_1_0000_r18',
  '<NAME_PLATE>秋山 凜子',
  'こんにちは、指揮官。',
  '<GROUP>',
  '<NAME_PLATE>秋山 凜子',
  '（小声で）続きです。',
  '</GROUP>',
  '<EV>chr_0001_1a_r18',
  '<PAUSE>',
  '<NAME_PLATE>',
  '服部が静かに見守った。',
  '<ACTOR_OUT>0',
  '<SE_PLAY>se_battle_01',
  '<BGM_STOP>',
].join('\n');

test('taimanin_rpgx script parser extracts dialogue, voice, actors, bg, ev, audio', () => {
  const c = parseScript('test_a', SAMPLE);
  assert.equal(c.commentTitle, 'テスト回想');
  assert.equal(c.dialogueCount, 3);
  assert.deepEqual(c.refs.voices, ['chr_0001_1_0000_r18']);
  assert.ok(c.refs.actors.includes('chr_0001_a') && c.refs.actors.includes('rt_t003a_r18'));
  assert.ok(c.refs.bgs.includes('bg_0100_01'));
  assert.ok(c.refs.evs.includes('chr_0001_1a_r18'));
  assert.ok(c.refs.bgms.includes('bgm_001'));
  assert.ok(c.refs.ses.includes('se_battle_01'));
  const says = c.steps.filter(s => s.k === 'say');
  assert.equal(says[0].speaker, '秋山 凜子');
  assert.equal(says[0].voice, 'chr_0001_1_0000_r18');
  assert.equal(says[1].text, '（小声で）続きです。');
  assert.equal(says[2].speaker, '');
  assert.ok(c.steps.some(s => s.k === 'actor' && s.slot === 1 && s.name === 'rt_t003a_r18'));
});

test('taimanin_rpgx comment title skips inline tag comments like //<BG>black,NONE', () => {
  const text = '//<BG>black,NONE\n//\u3000朧肉体操作奉仕凌辱\n<EV>kar_c00043_1a_r18,IN,1000\n<NAME_PLATE>朧\nテスト。\n<PAUSE>';
  const c = parseScript('kar_c00043_1_r18', text);
  assert.equal(c.commentTitle, '朧肉体操作奉仕凌辱');
  assert.equal(c.dialogueCount, 1);
});

test('taimanin_rpgx initializeGameData restores full library into a clean project root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taimanin-init-'));
  try {
    const game = { id: 'taimanin_rpgx', root: path.resolve('games/taimanin_rpgx'), name: 'taimanin_rpgx' } as any;
    initializeGameData(game, tmp);
    const index = JSON.parse(fs.readFileSync(path.join(tmp, 'library/index.json'), 'utf8'));
    assert.equal(index.characters.length > 100, true);
    assert.ok(index.stories.length >= 3900);
    assert.ok(fs.existsSync(path.join(tmp, 'metadata/catalog.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'metadata/seed-state.json')));
    assert.equal(fs.readdirSync(path.join(tmp, 'library/stories')).filter(f => f.endsWith('.json')).length, index.stories.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('taimanin_rpgx steps tuple codec roundtrips every step kind', () => {
  const c = parseScript('test_a', SAMPLE);
  const round = decodeSteps(encodeSteps(c.steps));
  assert.deepEqual(round, c.steps);
});

test('taimanin_rpgx helpers validate canonical ids, scopes, voice urls and folder match', () => {
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('ch484'), 'ch484');
  assert.equal(canonicalId('../etc'), null);
  assert.equal(canonicalId('ch1_1'), null);
  assert.equal(collectionScope('portraits'), 'portraits');
  assert.throws(() => collectionScope('bogus'));
  assert.equal(storyIdForScript('chr_0001_1'), storyIdForScript('chr_0001_1'));
  assert.match(storyIdForScript('chr_0001_1'), /^s-[a-f0-9]{12}$/);
  assert.equal(voiceUrl('chr_0001_1_0000_r18'), 'https://dntgnyxcho2sk.cloudfront.net/asset_bundles/DirectDownloadBundles/Adv/Voice_r18/chr_0001_1/chr_0001_1_0000_r18.ogg');
  assert.equal(voiceUrl('c001_s01a_01'), 'https://dntgnyxcho2sk.cloudfront.net/asset_bundles/DirectDownloadBundles/Adv/Voice/c001_s01a/c001_s01a_01.ogg');
  const m = findFolderMatch('rt_t003a_r18', { rt_t003a: 'https://x/rt_t003a.bundle', rt_t003: 'https://x/rt_t003.bundle' });
  assert.equal(m?.url, 'https://x/rt_t003a.bundle');
});

test('taimanin_rpgx buildLibrary produces valid seed files and story documents', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taimanin-lib-'));
  try {
    const py = {
      scripts: [{ name: 'chr_0001_1_r18' }],
      advMap: { chrFolders: {}, chrFoldersR18: {}, evFolders: {}, evFoldersR18: {}, evExact: {}, bgs: {}, bgms: {}, images: {}, seBundle: '', scenNormal: '', scenR18: '', tableBundle: '' },
      nameToCharId: { '秋山凜子': 'ch1' },
      characters: [{ id: 'ch1', name: '秋山 凜子', cv: 'かとう ゆか', artists: ['画师A'], uniBases: ['c0001'], iconUni: 'c0001_s' }],
      scriptDb: { chr_0001_1_r18: { title: '凜子回想01', charIds: ['ch1'] } },
    };
    // buildLibrary expects text via scriptDir or scriptTexts or py.scripts[i].text
    const texts: Record<string, string> = { chr_0001_1_r18: SAMPLE };
    buildLibrary(root, py, { scriptTexts: texts });
    const files = buildSeedFiles(root);
    const pattern = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;
    assert.ok(Object.keys(files).length > 0);
    for (const key of Object.keys(files)) assert.match(key, pattern);
    const index: any = files['library/index.json'];
    assert.equal(index.stats.stories, 1);
    const storyEntry = index.stories[0];
    assert.equal(storyEntry.downloaded, true);
    assert.equal(storyEntry.title, '凜子回想01');
    const doc: any = files['library/' + storyEntry.file];
    assert.equal(decodeSteps(doc.steps).filter(s => s.k === 'say').length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taimanin_rpgx bundled seed fits initializeGameData budget and service routes work', async () => {
  const seedFile = path.resolve('games/taimanin_rpgx/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedFile));
  const raw = gunzipSync(fs.readFileSync(seedFile), { maxOutputLength: 128 * 1024 ** 2 });
  assert.ok(raw.length < 128 * 1024 ** 2);
  const seed = JSON.parse(raw.toString('utf8'));
  assert.equal(seed.game, 'taimanin_rpgx');
  assert.equal(seed.version, 1);

  const root = path.resolve('parsed-data/taimanin_rpgx');
  const calls: string[] = [];
  const service = createService({
    root, origin: 'http://local.test',
    fetchResource: async (url: string) => { calls.push(url); throw new Error('network disabled in unit test'); },
  });
  const badKind = await service.handle(new Request('http://local.test/api/media-resolve?k=hack&u=x'));
  assert.equal(badKind?.status, 400);
  const collectMain = await service.handle(new Request('http://local.test/api/collect', { method: 'POST', body: JSON.stringify({ id: 'main', scope: 'all' }) }));
  assert.equal(collectMain?.status, 400);
  const collectBadId = await service.handle(new Request('http://local.test/api/collect', { method: 'POST', body: JSON.stringify({ id: 'ch99999_nonexist', scope: 'all' }) }));
  assert.ok(collectBadId?.status === 400 || collectBadId?.status === 404);
});
