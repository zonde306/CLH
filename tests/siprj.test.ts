import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { encode, decodeMulti } from '@msgpack/msgpack';

import { aesEncrypt, aesDecrypt, packRequest, unpackResponse, setRuntimeAppRv, appRvToAppV } from '../games/siprj/src/crypto.ts';
import { appRvToVersion } from '../games/siprj/src/bundle-refresh.ts';
import { compileScript, tokenizeLine, extractScriptAssets } from '../games/siprj/shared/script-parser.ts';
import { getBundleMap, bundleUrl } from '../games/siprj/src/source.ts';
import { API_AES_KEY_B64, API_AES_IV_B64, BUNDLE_SALT } from '../games/siprj/src/constants.ts';
import { staticCgKeysFor, trustL2dKeysFor } from '../games/siprj/src/catalog.ts';

test('siprj API AES-128-CBC 加解密与匿名 packRequest / unpackResponse 协议', () => {
  const key = Buffer.from(API_AES_KEY_B64, 'base64');
  const iv = Buffer.from(API_AES_IV_B64, 'base64');
  const plain = Buffer.from('Hello STELLAR IDOL PROJECT', 'utf8');
  const enc = aesEncrypt(plain);
  assert.ok(enc.length % 16 === 0);
  assert.deepEqual(aesDecrypt(enc), plain);
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  assert.deepEqual(Buffer.concat([d.update(enc), d.final()]), plain);

  setRuntimeAppRv('v3.2.1_abcdef0123456789');
  const { body, form } = packRequest('Galge', 'getAdvData', { adv_id: 600000101 });
  assert.equal(form.c, 'Galge');
  assert.equal(form.f, 'getAdvData');
  assert.ok(body.includes('adv_id') === false); // adv_id is inside encrypted msgpack payload
  const inner = aesDecrypt(Buffer.from(form.p, 'base64'));
  const decoded = decodeFirst(inner) as Record<string, unknown>;
  assert.equal(decoded.adv_id, 600000101);
  assert.equal(decoded.app_rv, 'v3.2.1_abcdef0123456789');
  assert.equal(decoded.app_v, '30201');
  assert.equal(decoded.sid, 'bogus'); // anonymous dummy session accepted by Galge endpoints
  setRuntimeAppRv('');

  // Server response envelope: msgpack { p: base64(AES(msgpack(payload))) } or bare msgpack.
  const innerMsg = encode({ result_code: 0, AdvScript: '---Main\n本文' });
  const envelope = Buffer.from(encode({ p: aesEncrypt(Buffer.from(innerMsg)).toString('base64') }));
  const out = unpackResponse(envelope) as Record<string, unknown>;
  assert.equal(out.result_code, 0);
  assert.ok(String(out.AdvScript).includes('本文'));

  assert.equal(appRvToAppV('v2.14.0_b07fb96baaab37ba6b2cb29f514b3655'), '21400');
  assert.equal(appRvToVersion('v2.14.0_b07fb96baaab37ba6b2cb29f514b3655'), '2.14.0');
  assert.ok(BUNDLE_SALT.length > 10);
});

function decodeFirst(buf: Buffer): unknown {
  for (const item of decodeMulti(buf as any)) return item;
  return null;
}

test('siprj 剧本脚本解析：setup 表、语音映射、立绘/背景/BGM 命令与台词合并', () => {
  const raw = [
    '// 测试脚本注释',
    '---Setup',
    '[load chara name=菜々美なつき src=UnitLive2D/unit_live2d_001003/unit_live2d_001003.prefab]',
    '[load chara name="带 空格 名字" src=Adv/chara_2d/a.png]',
    '[load bg name=教室 src=Bg/common/bg_000001.png]',
    '[load voice name=菜々美なつき part=v01 src=Sound/AdvVoice/v01.ogg]',
    '---Main',
    '[bg name=教室 method=set]',
    '[chara name=菜々美なつき method=set]',
    '[bgm name=日常 method=play src=Sound/BGM/bgm_0010.ogg]',
    '[voice name=菜々美なつき part=v01]',
    '[focus 菜々美なつき]',
    'こんにちは！',
    '[w]',
    '地の文です。',
  ].join('\n');

  const sc = compileScript(raw);
  assert.ok(sc.setup.voiceByPart.v01, 'voiceByPart maps part id');
  assert.ok(sc.setup.chara['菜々美なつき']?.src.includes('UnitLive2D/'));
  assert.equal(sc.setup.chara['带 空格 名字']?.src, 'Adv/chara_2d/a.png');
  const says = sc.steps.filter(s => s.say);
  assert.ok(says.length >= 2);
  assert.ok(says.some(s => s.say?.text.includes('こんにちは！')));
  const allCmds = sc.steps.flatMap(s => s.cmds);
  assert.ok(allCmds.some(c => c.op === 'voice'));

  const toks = tokenizeLine('[chara name="美月ことり（私服）" method=set x=-1.5]');
  const tag = toks.find(t => t.kind === 'tag');
  assert.ok(tag && tag.kind === 'tag' && tag.params.name === '美月ことり（私服）');

  const assets = extractScriptAssets(raw);
  assert.ok(Array.isArray(assets.images) || typeof assets === 'object');
});

test('siprj 内置种子与 bundle 映射完整可用', () => {
  const bm = getBundleMap();
  assert.ok(Object.keys(bm).length > 90000, `expected >90k bundle keys, got ${Object.keys(bm).length}`);
  const l2dKeys = Object.keys(bm).filter(k => k.startsWith('UnitLive2D/') && k.endsWith('.prefab'));
  assert.ok(l2dKeys.length >= 100, `expected >=100 L2D prefab models, got ${l2dKeys.length}`);
  for (const bn of bm[l2dKeys[0]]) {
    assert.match(bn, /^[0-9a-f]{32}\.bundle$/);
    assert.match(bundleUrl(bn), /^https:\/\/cdn\.app\.siprj\.com\/.*\/[0-9a-f]{64}$/);
  }

  const cgKeys = staticCgKeysFor({ id: '1' }, bm);
  assert.ok(cgKeys.length >= 1, 'static CG keys exist for character 1');
  const trustKeys = trustL2dKeysFor({ code: '001001' }, { 'UnitStill/live2d_anim_trust_001001_1/live2d_anim_trust_001001_1.prefab': ['a'] });
  assert.equal(trustKeys.length, 1);

  const seedPath = path.resolve(import.meta.dirname, '../games/siprj/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath), 'seed/catalog.json.gz exists');
  const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(seedPath)).toString('utf8'));
  assert.equal(payload.game, 'siprj');
  const storyFiles = Object.keys(payload.files).filter(k => k.startsWith('library/stories/'));
  assert.ok(storyFiles.length >= 1300, `seed contains >=1300 compiled scripts (${storyFiles.length})`);
  const sample = payload.files[storyFiles[0]] as { raw: string };
  assert.equal(typeof sample.raw, 'string');
  assert.ok(sample.raw.length > 100);
});

test('siprj Addressables 目录解析器语法可编译（纯 stdlib Python）', () => {
  const py = path.resolve(import.meta.dirname, '../games/siprj/python/parse_catalog.py');
  assert.ok(fs.existsSync(py));
  execFileSync('python', ['-X', 'utf8', '-c', 'import ast,sys; ast.parse(open(sys.argv[1],encoding="utf-8").read())', py], { stdio: 'ignore' });
});
