'use strict';
/**
 * edensgrenzex（エデンズリッターグレンツェX）离线回归测试：
 *   node --import tsx --test tests/edensgrenzex.test.ts
 */
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import test from 'node:test';
import {
  assetUrl, parseManifest, decryptSetting, bundleUrlFor, assetUrl as buildAssetUrl
} from '../games/edensgrenzex/src/source.ts';
import { canonicalId, collectionScope } from '../games/edensgrenzex/src/catalog.ts';
import { buildCatalogFromTables } from '../games/edensgrenzex/src/catalog-sync.ts';
import { bundleSlug, backgroundAssetKey } from '../games/edensgrenzex/src/collect.ts';
import profile from '../games/edensgrenzex/viewer/profile.ts';

const KEY = Buffer.from('Q+fJL/+j3vCNg1ckuVo5Xz/FqRIh2a5DZeQM5p04DL4=', 'base64');
const IV = Buffer.from('uspyzGMP3+nRjEcpuU2Wsw==', 'base64');

test('CDN URL 由 AssetKey 转换：去 PatchRes/、斜杠转下划线、全小写并带 ?v=', () => {
  assert.equal(assetUrl('PatchRes/MERC/PIC/101001', 5), 'https://eg-patch.funyoursjapan.pink/res_2021/webgl/merc_pic_101001?v=5');
  assert.equal(assetUrl('PatchRes/BG/DialogBG/cg_101001_1_0', 4), 'https://eg-patch.funyoursjapan.pink/res_2021/webgl/bg_dialogbg_cg_101001_1_0?v=4');
  assert.equal(assetUrl('setting/TW', 5530), 'https://eg-patch.funyoursjapan.pink/res_2021/webgl/setting_tw?v=5530');
});

test('版本清单解析：只保留消费的目录且要求 setting/TW 存在', () => {
  const xml = `<?xml version="1.0"?><root>
    <version AssetKey="setting/TW" AssetVer="5530" AssetSize="1" />
    <version AssetKey="PatchRes/MERC/PIC/101011" AssetVer="7" />
    <version AssetKey="PatchRes/BG/DialogBG/bg_001" AssetVer="3" />
    <version AssetKey="PatchRes/BG/BattleBG/btl_001" AssetVer="2" />
    <version AssetKey="PatchRes/VOICE/101001_ep01" AssetVer="9" />
    <version AssetKey="PatchRes/SPINE/101011" AssetVer="1" />
  </root>`;
  const map = parseManifest(xml);
  assert.equal(map['setting/tw'], '5530');
  assert.equal(map['patchres/merc/pic/101011'], '7');
  assert.equal(map['patchres/bg/dialogbg/bg_001'], '3');
  assert.equal(map['patchres/voice/101001_ep01'], '9');
  assert.equal(map['patchres/bg/battlebg/btl_001'], undefined);
  assert.equal(map['patchres/spine/101011'], undefined);
  assert.throws(() => parseManifest('<root></root>'), /setting\/TW/);
});

test('setting/TW 双层编码解密：AES-256-CBC(base64(UnityFS)) 与明文直通', () => {
  const raw = Buffer.concat([Buffer.from('UnityFS\0'), Buffer.from('mock-bundle-payload'.repeat(10))]);
  const b64 = raw.toString('base64');
  const cipher = createCipheriv('aes-256-cbc', KEY, IV);
  const encrypted = Buffer.concat([cipher.update(b64, 'utf8'), cipher.final()]);
  assert.deepEqual(decryptSetting(encrypted), raw);
  assert.deepEqual(decryptSetting(raw), raw);
  assert.throws(() => decryptSetting(encrypted.subarray(0, 32)), /UnityFS|bad decrypt/i);
});

test('编号与获取范围校验', () => {
  assert.equal(canonicalId('101001'), '101001');
  assert.equal(canonicalId('1001'), '1001');
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('../101001'), null);
  assert.equal(canonicalId('101001/'), null);
  assert.equal(canonicalId(101001), null);
  assert.equal(collectionScope('portraits'), 'portraits');
  assert.throws(() => collectionScope('everything'), /获取范围/);
});

test('bundle 命名与背景查找回退', () => {
  assert.equal(bundleSlug('PatchRes/BG/DialogBG/cg_101001_1_0'), 'bg_dialogbg_cg_101001_1_0');
  const versions = {
    'patchres/bg/battlebg/bg_777': '1',
    'patchres/bg/dialogbg/bg_777': '2'
  };
  assert.equal(backgroundAssetKey(versions, 'bg_777'), 'PatchRes/BG/DialogBG/bg_777');
  assert.equal(backgroundAssetKey(versions, 'BG_777'), 'PatchRes/BG/DialogBG/BG_777');
  assert.equal(backgroundAssetKey(versions, 'missing'), null);
});

test('目录聚合：角色立绘、CG 合并、皮肤 CG、剧情摘要与主线入口', () => {
  const versions = {
    'setting/tw': '100',
    'patchres/merc/pic/101001': '3',
    'patchres/bg/dialogbg/cg_101001_1_0': '1',
    'patchres/bg/dialogbg/cg_101001_2_0': '1',
    'patchres/bg/dialogbg/cg_900001_1_0': '1',
    'patchres/bg/dialogbg/bg_100': '1'
  };
  const tablesData = {
    tables: {
      herobook: [
        { id: '101001', name: '测试骑士', cv: 'CV甲', illustrator: '画师A' }
      ],
      cg_pic: [
        { page: '角色', id: '101001', cg_pic1: 'cg_101001_1_0' },
        { page: 'SKIN', id: '10100101', cg_pic1: 'cg_900001_1_0' }
      ],
      favor: [{ hero_id: '101001', memo_cg1: 'cg_101001_2_0' }],
      skin_setting: [{ group_id: '10100101', skin_name: '泳装', use_hero_id: '101001' }]
    }
  };
  const summary = {
    roles: {
      101001: [
        { key: 'memory-101001-1', title: '回忆1', category: 'memory', categoryLabel: '角色回忆', tags: [], dialogue: 42, complete: true, cgNames: ['cg_101001_1_0'], bgIds: ['bg_100', 'cg_101001_2_0'], cast: ['101001'], voicePacks: ['101001_ep01'], bgmIds: ['ER1_bgm01'] }
      ]
    },
    review: [{ key: 'review-1', title: '第一節', category: 'main', categoryLabel: '主線', tags: [], dialogue: 30 }]
  };
  const catalog = buildCatalogFromTables(versions, tablesData, summary, '100');
  assert.equal(catalog.settingVer, '100');
  const role = catalog.characters.find((c: any) => c.id === '101001');
  assert.equal(role.name, '测试骑士');
  assert.deepEqual(role.artists, ['画师A']);
  assert.equal(role.portraitKey, 'PatchRes/MERC/PIC/101001');
  assert.equal(role.cg.length, 3);
  assert.ok(role.cg.some((item: any) => item.name === 'cg_900001_1_0' && item.label === '皮肤 · 泳装'));
  assert.equal(role.stories.length, 1);
  assert.equal(role.stories[0].id, 'memory-101001-1');
  assert.equal(role.stories[0].steps, undefined);

  const main = catalog.characters.find((c: any) => c.id === 'main');
  assert.equal(main.kind, 'story');
  assert.equal(main.stories.length, 1);
  assert.equal(buildAssetUrl(role.cg[0].key, versions[role.cg[0].key.toLowerCase()]), bundleUrlFor(versions, role.cg[0].key));
});

test('查看器 profile：开启画师筛选且识别 main 入口', () => {
  assert.equal(profile.features?.artists, true);
  assert.equal(profile.readRoute('#characters/main/presentation').id, 'main');
  assert.equal(profile.readRoute('#characters/main/presentation').section, 'stories');
  assert.equal(profile.readRoute('#characters/101011/presentation').id, '101011');
  assert.equal(profile.readRoute('#characters/bad!').id, null);
});
