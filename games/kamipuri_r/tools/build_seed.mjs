// Build seed/catalog.json.gz for kamipuri_r from raw scripts fetched anonymously from the CDN.
// Usage: node --import tsx games/kamipuri_r/tools/build_seed.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildStandInfo } from '../src/portrait.ts';
import { figurePortraitSpec, parseScript } from '../src/parse.ts';
import { targetRelForKind } from '../src/media.ts';
import { resUrl } from '../src/constants.ts';
import { buildSeedFiles } from '../src/index.ts';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INV_DIR = process.env.KAMIPURI_INV_DIR || path.join(os.tmpdir(), 'kamipuri_inv');
const RAW_DIR = process.env.KAMIPURI_RAW_DIR || path.join(INV_DIR, 'scripts');
const STAGE_DIR = process.env.KAMIPURI_BUILD_DIR || path.join(INV_DIR, 'build');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

function fetcher(url, init) {
  const timeoutMs = init?.signal ? 60_000 : 15_000;
  return fetch(url, {
    ...init,
    headers: { 'User-Agent': UA, ...(init?.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const api = JSON.parse(fs.readFileSync(path.join(INV_DIR, 'catalog_api.json'), 'utf8'));
const charaGroups = api.groups_by_cat.chara;
const groupByResId = new Map(charaGroups.map(g => [g.res_id, g]));
const officialLabel = new Map();
for (const row of api.story_rows || []) {
  for (const item of row[4] || []) officialLabel.set(item.res_id, item.label);
}

const files = fs.readdirSync(RAW_DIR).filter(f => f.endsWith('.json')).sort();
const rawByResId = new Map();
for (const f of files) {
  const resId = f.slice(0, -5).replace('__', '/');
  rawByResId.set(resId, JSON.parse(fs.readFileSync(path.join(RAW_DIR, f), 'utf8')));
}
console.log('raw scripts:', rawByResId.size);

// Pass 1: collect stand appearances and body candidates without parsing rows twice.
const standTotals = new Map();
const standBodies = new Map();
for (const raw of rawByResId.values()) {
  const dic = raw.dic || [];
  for (const entry of raw.charas || []) {
    if (!entry) continue;
    const list = Array.isArray(entry) ? entry : [entry];
    for (const c of list) {
      const cd = typeof c === 'number' ? dic[c] : c;
      if (!cd || typeof cd !== 'object' || !cd.key) continue;
      standTotals.set(cd.key, (standTotals.get(cd.key) || 0) + 1);
      if (!standBodies.has(cd.key)) standBodies.set(cd.key, new Set());
      standBodies.get(cd.key).add(cd.body || 'body00');
    }
  }
}

// Fetch layout/atlas for all stands and probe bodies.
const standsInfo = {};
const iconOk = {};
const standList = [...standTotals.keys()].sort();
await mapLimit(standList, 8, async stand => {
  try {
    const layoutRes = await fetcher(resUrl(`chara/${stand}/layout.json`));
    if (!layoutRes.ok) { console.log('skip layout', stand, layoutRes.status); return; }
    const layout = await layoutRes.json();
    const atlas = await (await fetcher(resUrl(`chara/${stand}/atlas.json`))).json();
    const framesArr = Array.isArray(atlas.frames)
      ? atlas.frames
      : Object.entries(atlas.frames || {}).map(([filename, v]) => ({ filename, ...v }));
    const atlasFrames = new Map(framesArr.map(fr => [String(fr.filename), fr.frame]));
    const info = await buildStandInfo(stand, layout, atlasFrames, fetcher, [...(standBodies.get(stand) || [])]);
    if (info) standsInfo[stand] = info;
  } catch (e) {
    console.log('stand fail', stand, e.message);
  }
});

// Probe icons
await mapLimit(standList, 16, async stand => {
  try { iconOk[stand] = (await fetcher(resUrl(`chara/${stand}/icon_m.webp`), { method: 'HEAD' })).ok; } catch { iconOk[stand] = false; }
});
console.log('stands built:', Object.keys(standsInfo).length, '/', standList.length);

// Classify scripts
const CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function metaFor(resId) {
  const [dir, base] = resId.split('/');
  const explicitR18 = /_r18$/i.test(base);
  const tags = explicitR18 ? ['内置', '成人'] : ['内置'];
  if (groupByResId.has(dir)) {
    const suffix = base.slice(dir.length + 1);
    const off = officialLabel.get(resId);
    let title = `${groupByResId.get(dir).name}・${off || suffix}`;
    let category = 'card', categoryLabel = '角色剧情';
    if (suffix === 'h1') { title = `${groupByResId.get(dir).name}・H1`; category = 'hscene'; categoryLabel = 'H场景'; tags.push('成人'); }
    else if (suffix === 'h2') { title = `${groupByResId.get(dir).name}・H2`; category = 'hscene'; categoryLabel = 'H场景'; tags.push('成人'); }
    else if (suffix === 'h1_r18') { title = `${groupByResId.get(dir).name}・H1（R18）`; category = 'hscene'; categoryLabel = 'H场景'; }
    else if (suffix === 'h2_r18') { title = `${groupByResId.get(dir).name}・H2（R18）`; category = 'hscene'; categoryLabel = 'H场景'; }
    else if (suffix.endsWith('_r18')) { title += '（R18）'; }
    return { owner: dir, group: groupByResId.get(dir), title, category, categoryLabel, tags, explicitR18, shortLabel: off || suffix };
  }
  if (/^main\d+$/.test(dir)) {
    const chNum = Number(dir.slice(4));
    const chLabel = chNum <= 10 ? `第${CN[chNum]}章` : `第${chNum}章`;
    const rest = base.slice(dir.length + 1);
    const m = rest.match(/^(\d+)(.*)$/);
    const ep = m ? Number(m[1]) : rest;
    const branch = m && m[2] && !/_r18/i.test(m[2]) ? `（${m[2].replace(/^_/, '').replace(/_/g, ' ')}）` : '';
    const title = `${chLabel}・第${ep}话${branch}${explicitR18 ? '（R18）' : ''}`;
    const category = 'main';
    const categoryLabel = '主线剧情';
    return { owner: 'main', group: null, title, category, categoryLabel, tags, explicitR18, shortLabel: officialLabel.get(resId) || rest };
  }
  if (/^event\d+$/.test(dir)) {
    const evNum = Number(dir.slice(5));
    const ep = base.slice(dir.length + 1);
    const m = ep.match(/^(\d+)/);
    const epNum = m ? Number(m[1]) : ep;
    return { owner: 'other', group: null, title: `第${evNum}回活动・第${epNum}话`, category: 'event', categoryLabel: '活动剧情', tags, explicitR18, shortLabel: officialLabel.get(resId) || ep };
  }
  if (/^memory_\d+$/.test(dir)) {
    const shortLabel = officialLabel.get(resId) || `${base.split('_').pop()}话`;
    return { owner: 'other', group: null, title: shortLabel, category: 'memory', categoryLabel: '回忆剧情', tags, explicitR18, shortLabel };
  }
  return { owner: 'other', group: null, title: base.replace(/_/g, ' '), category: 'extra', categoryLabel: '特别剧情', tags, explicitR18, shortLabel: base };
}

// Parse scripts with rated-body info (pass 2).
const rBodiesMap = {};
for (const [k, v] of Object.entries(standsInfo)) rBodiesMap[k] = v.rBodies;

const parsedByResId = new Map();
const metaByResId = new Map();
const slugByResId = new Map();
const usedSlugs = new Set();
for (const resId of [...rawByResId.keys()].sort()) {
  const raw = rawByResId.get(resId);
  const meta = metaFor(resId);
  const parsed = parseScript(raw, { heroName: '主人公', r18: meta.explicitR18, rBodies: rBodiesMap });
  metaByResId.set(resId, { ...meta, parsed });
  parsedByResId.set(resId, parsed);
  let slug = slugify(resId);
  if (usedSlugs.has(slug)) slug = `${slugify(resId)}-${slugify(resId.split('/').pop())}`;
  let n = 2, baseSlug = slug;
  while (usedSlugs.has(slug)) slug = `${baseSlug}-${n++}`;
  usedSlugs.add(slug);
  slugByResId.set(resId, slug);
}
const resIdByBase = new Map();
for (const resId of rawByResId.keys()) resIdByBase.set(resId.split('/')[1], resId);

const targetMapAll = {};
for (const [resId, slug] of slugByResId.entries()) {
  targetMapAll[resId] = `stories/${slug}.json`;
  targetMapAll[`${resId}.json`] = `stories/${slug}.json`;
}
const baseToTarget = {};
for (const [base, resId] of resIdByBase.entries()) {
  baseToTarget[base] = `stories/${slugByResId.get(resId)}.json`;
}

function topCombos(stand, limit, preferredBody) {
  const combos = new Map();
  for (const info of metaByResId.values()) {
    const fc = info.parsed.faceCombos[stand];
    if (!fc) continue;
    for (const [key, val] of Object.entries(fc)) {
      const prev = combos.get(key) || { count: 0, spec: val.spec };
      prev.count += val.count;
      combos.set(key, prev);
    }
  }
  const arr = [...combos.values()].sort((a, b) => b.count - a.count);
  if (preferredBody) arr.sort((a, b) => (b.spec.b === preferredBody) - (a.spec.a === preferredBody) || b.count - a.count);
  return arr.slice(0, limit).map(x => x.spec);
}

// Build voice candidate pools per chara group, HEAD-verify so collect never 404s on listed voices.
const UA_HEAD = { method: 'HEAD' };
const voiceCache = new Map();
async function voiceExists(u) {
  if (voiceCache.has(u)) return voiceCache.get(u);
  try { return (await fetcher(resUrl(u), UA_HEAD)).ok; } catch { return false; }
}

const charaCandidates = charaGroups.map(g => {
  const groupScripts = [...metaByResId.values()].filter(m => m.owner === g.res_id);
  const perScriptVoices = groupScripts.map(m => {
    const out = [], seen = new Set();
    for (const vi of m.parsed.voiceItems) {
      if (seen.has(vi.path)) continue;
      seen.add(vi.path);
      out.push({ ...vi, groupLabel: m.shortLabel });
    }
    return out;
  });
  // Take round-robin samples from each script so voices cover all episodes + H scenes.
  const sampled = [];
  for (let i = 0; i < 16; i++) {
    for (let s = 0; s < perScriptVoices.length; s++) {
      if (perScriptVoices[s][i]) sampled.push(perScriptVoices[s][i]);
    }
  }
  return { g, groupScripts, sampled };
});
const allSampledPaths = [...new Set(charaCandidates.flatMap(c => c.sampled.map(v => v.path)))];
const okSet = new Set();
const voiceCacheFile = path.join(os.tmpdir(), 'kamipuri-voice-check-cache.json');
let voiceDiskCache = {};
try { voiceDiskCache = JSON.parse(fs.readFileSync(voiceCacheFile, 'utf8')); } catch { voiceDiskCache = {}; }
const missingIdx = [];
for (let i = 0; i < allSampledPaths.length; i++) {
  if (Object.prototype.hasOwnProperty.call(voiceDiskCache, allSampledPaths[i])) {
    if (voiceDiskCache[allSampledPaths[i]]) okSet.add(allSampledPaths[i]);
  } else missingIdx.push(i);
}
console.log(`voice check cached ${allSampledPaths.length - missingIdx.length}, probing ${missingIdx.length}...`);
let voiceDone = 0;
await mapLimit(missingIdx, 48, async idx => {
  const p = allSampledPaths[idx];
  const ok = await voiceExists(p);
  voiceDiskCache[p] = ok;
  if (ok) okSet.add(p);
  voiceDone++;
  if (voiceDone % 500 === 0) console.log(`voice probed ${voiceDone}/${missingIdx.length}`);
});
fs.writeFileSync(voiceCacheFile, JSON.stringify(voiceDiskCache));
console.log('sampled voice CDN check ok:', okSet.size, '/', allSampledPaths.length);

// Stand -> best speaker name and appearances for NPC cards.
const speakerVotes = new Map();
const standStoryCount = new Map();
for (const [resId, info] of metaByResId.entries()) {
  const countsInScript = new Map();
  for (const row of info.parsed.rows) {
    const uniqueStands = [...new Set(row.ch.map(f => f.k))];
    if (uniqueStands.length === 1 && row.name && row.name !== '？？？' && !/^\d+$/.test(row.name)) {
      const st = uniqueStands[0];
      if (!speakerVotes.has(st)) speakerVotes.set(st, new Map());
      const votes = speakerVotes.get(st);
      votes.set(row.name, (votes.get(row.name) || 0) + 1);
    }
    for (const st of uniqueStands) countsInScript.set(st, (countsInScript.get(st) || 0) + 1);
  }
  for (const [st, c] of countsInScript.entries()) {
    if (!standStoryCount.has(st)) standStoryCount.set(st, new Map());
    standStoryCount.get(st).set(resId, c);
  }
}

const assetFiles = {};
function registerAsset(kind, u) {
  const rel = targetRelForKind(kind, u);
  assetFiles[rel] = { kind, u };
  return rel;
}

const characters = [];
function makePortraitItems(stand, limit) {
  return topCombos(stand, limit).map((spec, idx) => {
    const u = figurePortraitSpec(spec);
    return { phase: `p${idx}`, label: idx === 0 ? '默认立绘' : `立绘 ${idx + 1}`, u, file: registerAsset('portrait', u), downloaded: false };
  });
}

function makeMotionItems(scriptList, labelPrefix = '') {
  const dirs = new Map();
  for (const m of scriptList) {
    for (const v of m.parsed.videos) {
      const slash = v.lastIndexOf('/');
      const dir = v.slice(0, slash);
      if (!dirs.has(dir)) dirs.set(dir, new Set());
      dirs.get(dir).add(v);
    }
  }
  const sortedDirs = [...dirs.keys()].sort();
  const motions = [];
  for (const dir of sortedDirs) {
    const list = [...dirs.get(dir)].sort((a, b) => {
      const na = Number((a.split('/').pop() || '').split('.')[0].split('_')[0]) || 0;
      const nb = Number((b.split('/').pop() || '').split('.')[0].split('_')[0]) || 0;
      return na - nb || a.localeCompare(b);
    });
    const sources = list.map(v => {
      const base = (v.split('/').pop() || v).replace(/\.mp4$/i, '');
      const u = v;
      return { label: base, file: registerAsset('video', u), u };
    });
    const id = slugify(`${labelPrefix || 'motion'}-${dir}`);
    motions.push({
      id,
      title: sources.length > 1 ? `动态场景 ${motions.length + 1}` : sources[0].label,
      file: sources[0].file,
      u: sources[0].u,
      downloaded: false,
      animations: sources.map(s => s.label),
      sources,
    });
  }
  return motions;
}

function makeCgItems(scriptList) {
  const seen = new Set(), out = [];
  for (const m of scriptList) {
    for (const u of m.parsed.cgImages) {
      if (seen.has(u)) continue;
      seen.add(u);
      out.push({ file: registerAsset('image', u), u, downloaded: false });
    }
  }
  return out;
}

for (const g of charaGroups) {
  const cand = charaCandidates.find(c => c.g.res_id === g.res_id);
  const scriptList = cand.groupScripts;
  const preferredStand = standsInfo[g.res_id] && scriptList.some(m => m.parsed.standCounts[g.res_id]) ? g.res_id : [...scriptList.reduce((acc, m) => {
    for (const [st, c] of Object.entries(m.parsed.standCounts)) acc.set(st, (acc.get(st) || 0) + c);
    return acc;
  }, new Map()).entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const portraits = preferredStand ? makePortraitItems(preferredStand, 12) : [];
  // Also include rated variant of top combos? faceCombos already include rb=1 from R18 scripts if applicable.

  const voiceMap = new Map();
  for (const v of cand.sampled) {
    if (!okSet.has(v.path) || voiceMap.has(v.path)) continue;
    voiceMap.set(v.path, {
      file: registerAsset('audio', v.path),
      u: v.path,
      label: `${v.speaker ? `${v.speaker}：` : ''}${v.label}`.slice(0, 70),
      group: v.groupLabel,
      downloaded: false,
    });
  }
  const voices = [...voiceMap.values()];

  const storyIds = [...metaByResId.entries()].filter(([, m]) => m.owner === g.res_id).map(([resId]) => slugByResId.get(resId));

  const icon = iconOk[g.res_id] ? registerAsset('icon', g.res_id) : '';
  characters.push({
    id: `c-${slugify(g.res_id)}`,
    name: g.name,
    sysId: String(g.sys_id),
    icon,
    iconU: icon ? g.res_id : '',
    downloaded: false,
    portraits,
    cg: makeCgItems(scriptList),
    motions: makeMotionItems(scriptList, g.res_id),
    voices,
    storyIds,
    hasDynamicCg: scriptList.some(m => m.parsed.videos.length > 0),
    cgAvailable: true,
    voiceAvailable: true,
    storyAvailable: true,
    features: { portrait: true, staticCg: true, motions: true, voices: true, stories: true },
  });
}

// Collection characters for main / other / notable NPC stands.
const mainEntries = [...metaByResId.entries()].filter(([, m]) => m.owner === 'main');
const otherEntries = [...metaByResId.entries()].filter(([, m]) => m.owner === 'other');
function collectionCharacter(id, name, entries, iconStand) {
  const standScore = new Map();
  for (const [, m] of entries) for (const [st, c] of Object.entries(m.parsed.standCounts)) {
    if (standsInfo[st]) standScore.set(st, (standScore.get(st) || 0) + c);
  }
  const topStands = [...standScore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(x => x[0]);
  const portraits = [];
  for (const st of topStands) {
    for (const spec of topCombos(st, 1)) {
      const u = figurePortraitSpec(spec);
      portraits.push({ phase: `p${portraits.length}`, label: st, u, file: registerAsset('portrait', u), downloaded: false });
    }
  }
  const icon = iconStand && iconOk[iconStand] ? registerAsset('icon', iconStand) : '';
  return {
    id, name,
    icon, iconU: icon ? iconStand : '',
    downloaded: false,
    portraits,
    cg: makeCgItems(entries.map(e => e[1])).slice(0, 200),
    motions: makeMotionItems(entries.map(e => e[1]), id),
    voices: [],
    storyIds: entries.map(([resId]) => slugByResId.get(resId)),
    hasDynamicCg: entries.some(([, m]) => m.parsed.videos.length > 0),
    cgAvailable: true, voiceAvailable: true, storyAvailable: true,
    features: { portrait: true, staticCg: true, motions: true, voices: false, stories: true },
  };
}
characters.push(collectionCharacter('main', '主线剧情合集', mainEntries, charaGroups[0].res_id));
characters.push(collectionCharacter('other', '活动・回忆・特别剧情', otherEntries, charaGroups[0].res_id));

const npcStands = [...standStoryCount.keys()]
  .filter(st => !groupByResId.has(st) && st !== '' && standsInfo[st] && (standTotals.get(st) || 0) >= 80)
  .sort((a, b) => (standTotals.get(b) || 0) - (standTotals.get(a) || 0));
for (const st of npcStands) {
  const storiesMap = standStoryCount.get(st);
  const storyResIds = [...storiesMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 80).map(x => x[0]);
  const storyList = storyResIds.map(r => metaByResId.get(r));
  const votes = speakerVotes.get(st);
  const speakerName = votes ? [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0] : st;
  const icon = iconOk[st] ? registerAsset('icon', st) : '';
  characters.push({
    id: `npc-${slugify(st)}`,
    name: `${speakerName}（${st}）`,
    icon, iconU: icon ? st : '',
    downloaded: false,
    portraits: makePortraitItems(st, 12),
    cg: makeCgItems(storyList).slice(0, 60),
    motions: [],
    voices: [],
    storyIds: storyResIds.map(r => slugByResId.get(r)),
    hasDynamicCg: false,
    cgAvailable: true, voiceAvailable: false, storyAvailable: true,
    features: { portrait: true, staticCg: true, motions: false, voices: false, stories: true },
  });
}

// Stories index & story JSON files.
const storiesIndex = [];
const storyFilesOut = new Map();
for (const [resId, m] of metaByResId.entries()) {
  const slug = slugByResId.get(resId);
  const rel = `stories/${slug}.json`;
  const voiceTotal = new Set(m.parsed.rows.map(r => r.voice).filter(Boolean)).size;
  const dialogue = m.parsed.rows.filter(r => r.text).length;
  const storyData = {
    id: slug,
    resId,
    title: m.title,
    r18: m.tags.includes('成人'),
    heroName: '主人公',
    rows: m.parsed.rows,
    targetMap: { ...baseToTarget, ...targetMapAll },
  };
  storyFilesOut.set(`library/${rel}`, storyData);
  storiesIndex.push({
    id: slug,
    file: rel,
    title: m.title,
    category: m.category,
    categoryLabel: m.categoryLabel,
    tags: m.tags,
    dialogue,
    voiceTotal,
    downloaded: true,
    builtIn: true,
    complete: true,
  });
}

// Compact stand stage placement info for viewer.
const standStage = {};
for (const [st, info] of Object.entries(standsInfo)) {
  standStage[st] = { c: info.center, py: info.pivotY, b: info.bodies };
}

const indexData = {
  version: 1,
  game: 'kamipuri_r',
  characters,
  stories: storiesIndex,
  images: [],
  audio: [],
  skeletons: [],
  standStage,
};

const metadataDir = path.join(STAGE_DIR, 'metadata');
const storiesDir = path.join(STAGE_DIR, 'library', 'stories');
fs.mkdirSync(metadataDir, { recursive: true });
fs.mkdirSync(storiesDir, { recursive: true });
fs.writeFileSync(path.join(metadataDir, 'stands.json'), JSON.stringify(standsInfo));
fs.writeFileSync(path.join(metadataDir, 'asset-map.json'), JSON.stringify({ files: assetFiles }));
fs.writeFileSync(path.join(metadataDir, 'catalog.json'), JSON.stringify({
  version: 1, game: 'kamipuri_r', generatedAt: new Date().toISOString(),
  counts: { scripts: storiesIndex.length, characters: characters.length, stands: Object.keys(standsInfo).length, assetMappings: Object.keys(assetFiles).length },
}, null, 2));
fs.writeFileSync(path.join(STAGE_DIR, 'library', 'index.json'), JSON.stringify(indexData));

// Inline tiny character icons as data URIs so catalog <img> tags never depend on remote connectivity or localhost request floods.
/** @type {Record<string, string>} */
const iconsData = {};
for (const [rel, entry] of Object.entries(assetFiles)) {
  if (entry.kind !== 'icon') continue;
  try {
    const r = await fetch(resUrl(entry.u), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (r.ok) iconsData[rel] = `data:image/webp;base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
  } catch { /* skip single icon */ }
}
fs.writeFileSync(path.join(metadataDir, 'icons-data.json'), JSON.stringify(iconsData));
console.log('icons-data inlined:', Object.keys(iconsData).length);

for (const [rel, data] of storyFilesOut.entries()) {
  fs.writeFileSync(path.join(STAGE_DIR, rel), JSON.stringify(data));
}

const payload = buildSeedFiles(STAGE_DIR);
const gz = gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 });
fs.mkdirSync(path.join(GAME_DIR, 'seed'), { recursive: true });
fs.writeFileSync(path.join(GAME_DIR, 'seed', 'catalog.json.gz'), gz);

console.log('=== SEED BUILT ===');
console.log('characters:', characters.length, 'stories:', storiesIndex.length, 'stands:', Object.keys(standsInfo).length);
console.log('standless scripts:', metaByResId.size, 'asset map entries:', Object.keys(assetFiles).length);
console.log('gz size MB:', (gz.length / 1048576).toFixed(2));
console.log('sample chara:', characters[0].id, 'portraits', characters[0].portraits.length, 'cg', characters[0].cg.length, 'motions', characters[0].motions.length, 'voices', characters[0].voices.length, 'stories', characters[0].storyIds.length);
