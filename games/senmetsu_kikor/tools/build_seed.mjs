#!/usr/bin/env node
// Parse the public Senmetsu Kikor client tables and write the CLH seed + local library.
// Source files live in parsed-data/senmetsu_kikor/state/source (see ANALYSIS.md).
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const gameRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(gameRoot, '../..');
const dataRoot = process.env.SENMETSU_DATA_ROOT || path.join(repoRoot, 'parsed-data', 'senmetsu_kikor');
const sourceDir = path.join(dataRoot, 'state', 'source');
const libraryDir = path.join(dataRoot, 'library');
const storiesDir = path.join(libraryDir, 'stories');
const metadataDir = path.join(dataRoot, 'metadata');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const table = name => readJson(path.join(sourceDir, `${name}.json`));
const manifest = readJson(path.join(sourceDir, 'version.json'));

const langRows = readJson(path.join(sourceDir, 'LanguageConfig.json'));
const language = new Map(langRows.map(row => [String(row[0]), { zh: String(row[1] ?? ''), jp: String(row[2] ?? '') }]));
const textOf = (id, lang = 'jp') => {
  const key = String(id ?? '');
  if (!key || key === '0') return '';
  return language.get(key)?.[lang] || '';
};
const rowsOf = (name) => {
  const t = table(name);
  return t.data.map(row => Object.fromEntries(t.attrs.map((attr, i) => [attr, row[i]])));
};

const roles = rowsOf('hRoleConfig').sort((a, b) => Number(a.order) - Number(b.order));
const heroes = new Map(rowsOf('HeroConfig').map(row => [Number(row.id), row]));
const movieRows = rowsOf('movieConfig');
const photoRows = rowsOf('photoConfig').sort((a, b) => Number(a.order) - Number(b.order));
const videoRows = rowsOf('videoConfig').sort((a, b) => Number(a.order) - Number(b.order));

function R(logical) {
  if (!logical) return logical;
  const dot = logical.lastIndexOf('.');
  const base = dot > 0 ? logical.slice(0, dot) : logical;
  const ext = dot > 0 ? logical.slice(dot) : '';
  const candidate = `${base}_R${ext}`;
  return manifest[candidate] ? candidate : logical;
}
function requireLogical(logical) {
  if (!manifest[logical]) throw new Error(`manifest 缺少资源：${logical}`);
  return logical;
}
// Motion group names are numeric and also appear in the manifest directory listing.
function live2dAnimationsFromFiles(model3Logical, files) {
  const base = path.basename(model3Logical).replace(/\.model3\.json$/, '');
  const matches = files
    .map(key => /\/Motions\/.*motions(\d+)\.motion3\.json$/.exec(key))
    .filter(Boolean)
    .map(match => String(Number(match[1])))
    .filter((value, index, arr) => arr.indexOf(value) === index)
    .sort((a, b) => Number(a) - Number(b));
  void base;
  return matches.length ? matches : ['1'];
}

function resolveModel(modelName) {
  const rDir = `ui1/movie/live2d/${modelName}_R`;
  const hasR = Object.keys(manifest).some(key => key.startsWith(`${rDir}/`));
  const dir = hasR ? rDir : `ui1/movie/live2d/${modelName}`;
  const prefix = `${dir}/`;
  const files = Object.keys(manifest).filter(key => key.startsWith(prefix));
  if (!files.length) throw new Error(`Live2D 模型缺少资源：${modelName}`);
  const model3 = files.find(key => key.endsWith('.model3.json'));
  if (!model3) throw new Error(`Live2D 模型缺少 model3.json：${modelName}`);
  return { dir, files, model3, animations: live2dAnimationsFromFiles(model3, files), modelName };
}

const models = new Map();
function getModel(modelName) {
  if (!models.has(modelName)) models.set(modelName, resolveModel(modelName));
  return models.get(modelName);
}

fs.mkdirSync(storiesDir, { recursive: true });
fs.mkdirSync(metadataDir, { recursive: true });

const assetPlan = new Map();
function addAsset(logical, role) {
  if (!logical) return;
  const actual = requireLogical(logical);
  const prev = assetPlan.get(actual);
  if (!prev) assetPlan.set(actual, { logical: actual, hashed: manifest[actual], roles: [role] });
  else if (!prev.roles.includes(role)) prev.roles.push(role);
}

const storyList = [];
const characters = [];
const skeletons = [];

function compileStory(movieId, role) {
  const sourceRows = movieRows
    .filter(row => Number(row.movieId) === Number(movieId))
    .sort((a, b) => Number(a.index) - Number(b.index));
  const state = { bg: '', bgm: '', figure: '', head: '', model: '' };
  let pendingTransition = false;
  const lines = [];
  for (const row of sourceRows) {
    const speaker = textOf(row.speaker, 'jp');
    const speakerZh = textOf(row.speaker, 'zh');
    const text = textOf(row.text, 'jp');
    const textZh = textOf(row.text, 'zh');
    const bgRaw = String(row.bg ?? '');
    const bgmRaw = String(row.bgm ?? '');
    const figureRaw = String(row.figure ?? '');
    const headRaw = String(row.head ?? '');
    const modelRaw = String(row.live2d ?? '');
    const voiceRaw = String(row.voice ?? '');
    const shift = Boolean(row.shift);

    if (bgRaw && bgRaw !== 'same') state.bg = bgRaw;
    if (bgmRaw && bgmRaw !== 'same') state.bgm = bgmRaw;
    if (figureRaw && figureRaw !== 'same') state.figure = figureRaw;
    else if (!figureRaw) state.figure = '';
    if (headRaw && headRaw !== 'same') state.head = headRaw;
    else if (!headRaw) state.head = '';
    let motion = null;
    if (modelRaw && modelRaw !== 'same') {
      state.model = modelRaw;
      motion = { name: modelRaw, ani: Number(row.ani) || 0, playOnce: Boolean(row.playOnce) };
    } else if (!modelRaw) {
      state.model = '';
    }
    if (shift) pendingTransition = true;
    if (!text && !voiceRaw) continue;

    lines.push({
      order: Number(row.index),
      speaker,
      speakerZh,
      text,
      textZh,
      bg: state.bg,
      bgm: state.bgm,
      figure: state.figure,
      head: state.head,
      live2d: state.model,
      motion,
      voice: voiceRaw,
      voiceLoop: Boolean(row.voiceLoop),
      transition: shift || pendingTransition,
    });
    pendingTransition = false;
  }
  if (!lines.length) throw new Error(`剧情 ${movieId} 未编译出任何台词`);
  return {
    id: `story-${movieId}`,
    movieId: Number(movieId),
    character: String(role.heroConfigId),
    title: textOf(role.title, 'jp') || textOf(role.title, 'zh'),
    titleZh: textOf(role.title, 'zh'),
    category: 'bond',
    categoryLabel: '角色回想',
    adult: true,
    lines,
  };
}

for (const role of roles) {
  const movieId = Number(role.id);
  const heroId = String(role.heroConfigId);
  const hero = heroes.get(Number(heroId));
  if (!hero) throw new Error(`HeroConfig 缺少 ${heroId}`);
  const jpName = textOf(hero.name, 'jp') || textOf(hero.name, 'zh');
  const zhName = textOf(role.title, 'zh') || textOf(hero.name, 'zh');
  const jpTitle = textOf(role.title, 'jp') || textOf(hero.name, 'jp');
  const modelName = String(role.live2d);
  const model = getModel(modelName);
  const modelId = `l2d-${heroId}`;
  for (const file of model.files) addAsset(file, `live2d:${heroId}`);

  const iconLogical = R(`a_icon/b_icon_wj_s/${heroId}.png`);
  const headLogical = R(`a_icon/b_icon_wj/${heroId}.png`);
  const portraitLogical = R(`a_icon/b_icon_wj_b/${heroId}.png`);
  addAsset(iconLogical, `icon:${heroId}`);
  addAsset(headLogical, `head:${heroId}`);
  addAsset(portraitLogical, `portrait:${heroId}`);

  const story = compileStory(movieId, role);
  const storyFile = path.join(storiesDir, `${story.id}.json`);
  fs.writeFileSync(storyFile, JSON.stringify(story));

  const cg = [];
  for (const index of [1, 2]) {
    const base = `ui1/movie/picture/${heroId}_${index}.png`;
    const logical = R(base);
    if (!manifest[logical]) continue;
    // The hero cover IDs match for all 13 roles except movie 1 (140006).
    const actual = manifest[logical] ? logical : base;
    if (!manifest[actual]) continue;
    addAsset(actual, `cg:${heroId}`);
    cg.push({ label: `回想画面 ${index}`, file: `media/${actual}` });
  }

  const motionAsset = `media/${model.model3}`;
  const dialogues = story.lines.filter(line => line.text).length;
  const voiceTotal = story.lines.filter(line => line.voice && line.voice !== 'same').length;
  const storyMeta = {
    id: story.id,
    group: Number(role.order) || 0,
    title: role.id === 9999
      ? (jpName ? `${jpName}` : story.title)
      : (story.title || jpName),
    titleZh: role.id === 9999 ? `${zhName}` : (story.titleZh || zhName),
    character: heroId,
    characters: [heroId],
    category: story.category,
    categoryLabel: story.categoryLabel,
    adult: true,
    tags: ['R18', 'Live2D', '内置', '完整'],
    file: `stories/${story.id}.json`,
    downloaded: true,
    complete: true,
    builtIn: true,
    lineCount: story.lines.length,
    dialogue: dialogues,
    voiceTotal,
    voiceSaved: voiceTotal,
  };
  storyList.push(storyMeta);

  const voices = [];
  const seenVoice = new Set();
  for (const line of story.lines) {
    if (!line.voice || line.voice === 'same' || seenVoice.has(line.voice)) continue;
    seenVoice.add(line.voice);
    voices.push({
      file: `media/ui1/movie/voice/${line.voice}.mp3`,
      label: `${line.speaker || jpName} · 语音 ${voices.length + 1}`,
      group: storyMeta.title,
    });
  }

  characters.push({
    id: heroId,
    name: jpName,
    nameZh: zhName,
    subtitle: jpTitle,
    description: `${jpTitle} / ${zhName}\n${story.title}（${story.titleZh}）—— 全 ${story.lines.length} 句，${voiceTotal} 段语音；含 Live2D 动态回想立绘。`,
    descriptionZh: `${zhName}：${story.titleZh}，共 ${story.lines.length} 句。`,
    icon: `media/${iconLogical}`,
    collected: true,
    storyAvailable: true,
    hasDynamicCg: true,
    storyIds: [story.id],
    portraits: [
      { phase: 'live2d', label: 'Live2D 回想立绘', model: modelId },
      { phase: 'stand', label: '全身立绘', file: `media/${portraitLogical}` },
    ],
    cg,
    voices,
    motions: [{
      label: 'Live2D 回想动态',
      file: motionAsset,
      kind: 'l2d',
      animations: model.animations,
      defaultAnimation: model.animations.includes('1') ? '1' : model.animations[0],
    }],
  });

  skeletons.push({
    id: modelId,
    kind: 'portrait',
    file: motionAsset,
    animations: model.animations,
    defaultAnimation: model.animations.includes('1') ? '1' : model.animations[0],
    modelName,
  });
}

// Shared CG / video gallery card.
const galleryCg = [];
const galleryMotions = [];
for (const photo of photoRows) {
  const base = `ui1/movie/cg/${photo.img}.jpg`;
  const logical = R(base);
  if (!manifest[logical]) continue;
  addAsset(logical, 'gallery:cg');
  galleryCg.push({ label: `CG ${photo.img}`, file: `media/${logical}` });
}
for (const video of videoRows) {
  const mp4Base = `ui1/movie/mp4/${video.img}.mp4`;
  const coverBase = `ui1/movie/mp4/${video.img}.png`;
  const mp4 = R(mp4Base);
  const cover = R(coverBase);
  if (!manifest[mp4]) continue;
  addAsset(mp4, 'gallery:video');
  if (manifest[cover]) addAsset(cover, 'gallery:video-cover');
  galleryMotions.push({
    label: `动态影像 ${video.img}`,
    file: `media/${mp4}`,
    cover: manifest[cover] ? `media/${cover}` : undefined,
    kind: 'video',
    animations: ['播放'],
  });
}
characters.push({
  id: 'main',
  name: '剧情与画廊',
  nameZh: '剧情与画廊',
  subtitle: '全 13 篇回想 / 静态 CG / 动态影像',
  description: '汇总全 13 篇角色回想剧情（含未解锁），以及 7 张静态 CG 与 9 段动态影像。',
  icon: galleryCg[0]?.file || (galleryMotions[0]?.cover || ''),
  collected: true,
  storyAvailable: true,
  hasDynamicCg: true,
  storyIds: storyList.map(s => s.id),
  portraits: [{ phase: 'cover', label: '画廊封面', file: galleryCg[0]?.file || '' }].filter(item => item.file),
  cg: galleryCg,
  voices: [],
  motions: galleryMotions,
});

// Story audio / background assets.
const bgUsed = new Set();
const bgmUsed = new Set();
const voiceUsed = new Set();
for (const role of roles) {
  const story = readJson(path.join(storiesDir, `story-${role.id}.json`));
  for (const line of story.lines) {
    if (line.bg) bgUsed.add(line.bg);
    if (line.bgm) bgmUsed.add(line.bgm);
    if (line.voice && line.voice !== 'same') voiceUsed.add(line.voice);
  }
}
for (const bg of [...bgUsed].sort()) {
  const logical = R(`ui1/movie/bg/${bg}.jpg`);
  if (manifest[logical]) addAsset(logical, 'story:bg');
}
for (const bgm of [...bgmUsed].sort()) addAsset(`ui1/movie/bgm/${bgm}.mp3`, 'story:bgm');
for (const voice of [...voiceUsed].sort()) addAsset(`ui1/movie/voice/${voice}.mp3`, 'story:voice');
addAsset('ui1/movie/tafang_zhuangchang/tafang_zhuangchang.png', 'story:transition');
addAsset('ui1/movie/tafang_zhuangchang/tafang_zhuangchang.sk', 'story:transition');

characters.sort((a, b) => {
  if (a.id === 'main') return 1;
  if (b.id === 'main') return -1;
  return 0;
});

const stats = {
  characters: characters.length,
  portraits: characters.reduce((sum, c) => sum + (c.portraits || []).filter(p => p.file).length, 0),
  cg: characters.reduce((sum, c) => sum + (c.cg || []).length, 0),
  stories: storyList.length,
  motions: characters.reduce((sum, c) => sum + (c.motions || []).length, 0),
  lines: storyList.reduce((sum, story) => sum + story.lineCount, 0),
};
const index = {
  version: 1,
  game: 'senmetsu_kikor',
  title: '殲滅の機甲姫R',
  generatedAt: new Date().toISOString(),
  characters,
  skeletons,
  stories: storyList,
  stats,
};
fs.writeFileSync(path.join(libraryDir, 'index.json'), JSON.stringify(index, null, 2));

const catalog = {
  version: 1,
  game: 'senmetsu_kikor',
  source: 'https://play.games.dmm.co.jp/game/senmetsu_kikor_643925',
  cdn: 'https://h.cgg4game.com/games/townDefense/',
  contentVersion: 'c9a11d8750',
  assetCount: assetPlan.size,
  stats,
  characterIds: characters.map(c => c.id),
  storyIds: storyList.map(s => s.id),
};
fs.writeFileSync(path.join(metadataDir, 'catalog.json'), JSON.stringify(catalog, null, 2));
fs.writeFileSync(path.join(metadataDir, 'assets.json'), JSON.stringify({
  version: 1,
  manifestVersion: 'c9a11d8750',
  files: Object.fromEntries([...assetPlan].map(([logical, item]) => [logical, item.hashed])),
}, null, 2));

const seed = { version: 1, game: 'senmetsu_kikor', files: {} };
seed.files['metadata/catalog.json'] = catalog;
seed.files['metadata/assets.json'] = readJson(path.join(metadataDir, 'assets.json'));
seed.files['library/index.json'] = index;
for (const story of storyList) {
  const id = story.id.replace(/[^a-z0-9-]/g, '');
  seed.files[`library/stories/${id}.json`] = readJson(path.join(storiesDir, `${id}.json`));
}
const seedFile = path.join(gameRoot, 'seed', 'catalog.json.gz');
fs.mkdirSync(path.dirname(seedFile), { recursive: true });
fs.writeFileSync(seedFile, gzipSync(Buffer.from(JSON.stringify(seed)), { level: 9 }));

const plan = [...assetPlan.values()].map(item => ({ ...item, url: `https://h.cgg4game.com/games/townDefense/${item.hashed}` }));
fs.writeFileSync(path.join(dataRoot, 'state', 'asset-plan.json'), JSON.stringify(plan, null, 2));

console.log(JSON.stringify({ stats, assets: plan.length, seedBytes: fs.statSync(seedFile).size }, null, 2));
