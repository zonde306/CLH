import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { bundleUrl, masterDataUrl, GAME_ID } from '../games/agentx/src/config.ts';
import { canonicalId, collectionScope, compileStories } from '../games/agentx/src/story.ts';
import { safeName, resolveMedia, SUPPORTED_MEDIA_KINDS } from '../games/agentx/src/media.ts';
import { createService, initializeData, closeUnityWorkers } from '../games/agentx/src/index.ts';
import type { AssetMaps } from '../games/agentx/src/media.ts';

function readSeed(): { version: number; game: string; files: Record<string, any> } {
  const seedPath = path.resolve(__dirname, '../games/agentx/seed/catalog.json.gz');
  assert.ok(fs.existsSync(seedPath), 'seed/catalog.json.gz must exist');
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8'));
}

test('agentx CDN URLs and key/scope sanitization match public CloudFront layout', () => {
  assert.equal(bundleUrl('hcgbg/17', 'abc123'), 'https://d22ykrhmyy3ft0.cloudfront.net/axassetDMM/WebGL/hcgbg/17?abh=abc123');
  assert.equal(masterDataUrl(), 'https://d22ykrhmyy3ft0.cloudfront.net/axassetDMM/master-data.bytes');
  assert.equal(canonicalId('4001'), '4001');
  assert.equal(canonicalId('main'), 'main');
  assert.equal(canonicalId('../bad'), null);
  assert.equal(canonicalId('4001_1'), null);
  assert.equal(collectionScope('motions'), 'motions');
  assert.equal(collectionScope('story-ui'), 'story-ui');
  assert.throws(() => collectionScope('invalid_scope'));
  assert.equal(safeName('4001_HCG1_001'), '4001_HCG1_001');
  assert.ok(SUPPORTED_MEDIA_KINDS.includes('spine') && SUPPORTED_MEDIA_KINDS.includes('video') && SUPPORTED_MEDIA_KINDS.includes('voice'));
});

test('agentx seed contains 41 characters and 360 unlocked built-in stories (H + chat included)', () => {
  const seed = readSeed();
  assert.equal(seed.version, 1);
  assert.equal(seed.game, GAME_ID);
  const index = seed.files['library/index.json'];
  const chars = index.characters.filter((c: { id: string }) => c.id !== 'main');
  assert.equal(chars.length, 41);
  assert.ok(seed.files['metadata/ax-asset-maps.json'].maps.spine['4028_1'], '4028 (初穂) spine mapped');
  const c4001 = chars.find((c: { id: string }) => c.id === '4001');
  assert.equal(c4001.name, 'エヴリン');
  assert.ok(c4001.motions.some((m: { videoKey: string }) => m.videoKey === '4001_HCG1_loop'));
  assert.ok(c4001.voices.length > 50);
  assert.ok(index.skeletons.some((s: { id: string; kind: string }) => s.id === 'spine-4001' && s.kind === 'portrait'));

  for (const ch of index.characters) {
    const phases = (ch.portraits || []).map((p: { phase: string }) => p.phase);
    assert.equal(new Set(phases).size, phases.length, `unique portrait phases for ${ch.id}`);
    if (ch.id !== 'main') {
      for (const m of ch.motions) {
        const model = index.skeletons.find((s: { id: string }) => s.id === m.model);
        void model;
      }
    }
  }

  const stories = index.stories;
  assert.equal(stories.length, 360);
  const byCat = (cat: string) => stories.filter((s: { category: string }) => s.category === cat);
  assert.equal(byCat('main').length, 107);
  assert.equal(byCat('h').length, 51);
  assert.equal(byCat('chat').length, 40);
  assert.ok(byCat('bond').length >= 130);

  for (const s of stories) {
    assert.match(s.id, /^[a-z0-9-]+$/);
    assert.equal(s.file, `stories/${s.id}.json`);
    assert.ok(s.downloaded === true && s.builtIn === true, `built-in unlocked ${s.id}`);
    assert.ok(seed.files[`library/${s.file}`], `story file bundled ${s.id}`);
  }

  const hDoc = seed.files['library/stories/g-400101.json'];
  assert.equal(hDoc.kind, 'avg');
  assert.ok(hDoc.steps.length > 20);
  assert.ok(hDoc.steps.some((st: { t: string }) => st.t && !st.t.startsWith('AVGDES')));
  assert.ok(hDoc.steps.some((st: { video?: { key?: string } }) => st.video?.key?.includes('HCG1_loop')));
  assert.equal(hDoc.category, 'h');
  assert.ok(stories.find((s: { id: string }) => s.id === 'g-400101').tags.includes('成人'));

  const chatDoc = seed.files['library/stories/c-300101.json'];
  assert.equal(chatDoc.kind, 'chat');
  assert.equal(chatDoc.rewardCgs.length, 2);
  const nodeIds = new Set(chatDoc.nodes.map((n: { id: number }) => n.id));
  assert.ok(chatDoc.nodes.some((n: { choices?: unknown[] }) => Array.isArray(n.choices) && n.choices.length > 1));
  for (const n of chatDoc.nodes) {
    for (const ch of n.choices || []) assert.ok(nodeIds.has(ch.next), `choice target exists ${n.id} -> ${ch.next}`);
    if (n.gallery) assert.ok(seed.files['metadata/ax-asset-maps.json'].maps.hubcg[n.gallery], `gallery mapped ${n.gallery}`);
  }

  for (const [rel] of Object.entries(seed.files)) {
    assert.match(rel, /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/);
  }
});

test('compileStories handles stage slot positions, video loop/stop, and ZH fallback', () => {
  const maps: AssetMaps = {
    icon: {}, spine: { '4001_1': ['charspine/0', '4001_1'] },
    bg: { bgA: ['bg/0', 'bgA'] }, hcg: {}, hubcg: { g1: ['agenthubcg/0', 'g1'], g2: ['agenthubcg/0', 'g2'] },
    banner: {}, vo: { v1: ['audio/vo/0', 'v1'] }, sfx: {}, bgm: { AVGNormal: ['audio/bgm/2', 'AVGNormal'] },
    video: { '4001_HCG1_loop': ['charvideo/1', '4001_HCG1_loop'] },
  };
  const rows = [
    { Id: 1, GroupId: 400101, CharName: 'AvgName_4001', Dialogue: 'K1', MusicKey: 'AVGNormal', VoiceKey: 'v1', Background: 'bgA', ClipKey: '4001_HCG1_loop', LoopClip: 1, Transitions: [[0, 0, [-1800, 50], [120, 50], 1, 1, 0, 0, 0, 0.2, 0, '', 0, '', '', 0, 12, '4001_1']] },
    { Id: 2, GroupId: 400101, CharName: 'AvgName_4001', Dialogue: 'K2', Background: 'bgA', ClipKey: '-1', Transitions: [[0, 0, [120, 50], [-1800, 50], 1, 1, 0, 0, 0, 0.2, 0, '', 0, '', '', 0, 12, '4001_1']] },
  ];
  const master = { character_info: [{ Id: 4001, IsPlayable: 1 }] };
  const r = compileStories({
    avgRows: rows,
    langJPN: { K1: 'やあ', K2: 'またね', AvgName_4001: 'エヴリン' },
    langCHS: { K1: '你好' }, // K2 intentionally missing in ZH
    maps, master,
  });
  assert.equal(r.counts.h, 1);
  const doc = r.storyDocs['g-400101'];
  const st0 = doc.steps![0];
  assert.equal(st0.c, '你好');
  assert.equal(st0.slots!.length, 1);
  assert.equal(st0.slots![0].x, 960);
  assert.deepEqual(st0.video, { key: '4001_HCG1_loop', loop: true });
  const st1 = doc.steps![1];
  assert.equal(st1.c, undefined, 'ZH missing omits c and player falls back to JA');
  assert.equal(st1.slots!.length, 0, 'off-screen toX removes slot');
  assert.deepEqual(st1.video, { stop: true });
});

test('initializeData restores seed offline and cached media-resolve works without network', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clh-agentx-test-'));
  try {
    initializeData(tmp);
    assert.ok(fs.existsSync(path.join(tmp, 'library/index.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'metadata/ax-asset-maps.json')));

    await assert.rejects(() => resolveMedia(tmp, 'image', '../escape'));
    await assert.rejects(() => resolveMedia(tmp, 'image', 'a/b'));
    await assert.rejects(() => resolveMedia(tmp, 'image', 'NON_EXISTENT_IMAGE_KEY_999'));

    const cachedDir = path.join(tmp, 'library', 'media', 'img');
    fs.mkdirSync(cachedDir, { recursive: true });
    fs.writeFileSync(path.join(cachedDir, '4001.png'), Buffer.alloc(256, 7));
    const res = await resolveMedia(tmp, 'icon', '4001') as { kind: string; file: string };
    assert.equal(res.kind, 'file');
    assert.equal(res.file, 'media/img/4001.png');

    const origin = 'http://127.0.0.1';
    const svc = createService({ root: tmp, origin, fetchResource: async () => { throw new Error('offline'); } });
    const st = await svc.handle(new Request(`${origin}/api/status`));
    assert.equal(st?.status, 200);
    const bad = await svc.handle(new Request(`${origin}/api/media-resolve?k=bogus&u=x`));
    assert.equal(bad?.status, 400);
    const ok = await svc.handle(new Request(`${origin}/api/media-resolve?k=icon&u=4001`));
    assert.equal(ok?.status, 200);
    const body = await ok!.json();
    assert.equal(body.file, 'media/img/4001.png');
  } finally {
    closeUnityWorkers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
