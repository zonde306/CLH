import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { AVG_LOGICAL, CORE_LOGICAL, GAME_ID, LANG_LOGICAL } from './config.ts';
import {
  downloadMasterData, ensureBundle, ensureBundleManifest, readJson, writeFileAtomic, writeJson,
} from './source.ts';
import { runWorker } from './unity.ts';
import type { AssetMaps, MapTuple } from './media.ts';
import { safeName } from './media.ts';
import { canonicalId, collectionScope, compileStories, type MasterTables, type Row, type StoryMeta } from './story.ts';
import type { CharacterInfo } from './types.ts';

export { canonicalId, collectionScope };

export interface SyncResult {
  stats: Record<string, number>;
  index: Record<string, unknown>;
}

function compactMap(rawMap: Record<string, { b?: string; a?: string; p?: string }> | undefined): Record<string, MapTuple> {
  const out: Record<string, MapTuple> = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  for (const [k, v] of Object.entries(rawMap)) {
    if (!v || typeof v !== 'object' || !v.b) continue;
    out[k] = [String(v.b).toLowerCase(), String(v.a || k)];
  }
  return out;
}

const VO_GROUPS: Array<{ re: RegExp; group: string; label: string }> = [
  { re: /^(intro2?|gacha)$/, group: '问候与招募', label: '' },
  { re: /^click\d*$/, group: '日常触摸', label: '触摸互动' },
  { re: /^(happy|sad|angry|question|shock|sorry|doubt|surprise)$/, group: '情绪表达', label: '' },
  { re: /^(battle_start|dead|resonancebreak|skill\w*|attack\w*|hurt\w*)$/, group: '战斗语音', label: '' },
];

const VO_LABELS: Record<string, string> = {
  intro: '自我介绍', intro2: '自我介绍（续）', gacha: '招募登场',
  happy: '高兴', sad: '难过', angry: '生气', question: '疑惑', shock: '惊讶', sorry: '道歉',
  doubt: '怀疑', surprise: '惊讶', battle_start: '战斗开始', dead: '战斗败北', resonancebreak: '共鸣爆发', player: '呼唤指挥官',
};

function voicePresentation(key: string, cid: string): { group: string; label: string } {
  const suffix = key.startsWith(`${cid}_`) ? key.slice(cid.length + 1) : key;
  for (const g of VO_GROUPS) {
    if (g.re.test(suffix)) {
      if (g.label) return { group: g.group, label: `${g.label} ${suffix.replace(/\D+/g, '')}` };
      return { group: g.group, label: VO_LABELS[suffix] || suffix };
    }
  }
  if (/hcg/i.test(suffix)) return { group: '亲密语音', label: suffix };
  if (/_event_\d+$/i.test(suffix)) return { group: '好感语音', label: `好感语音 ${suffix.match(/(\d+)$/)![1]}` };
  if (/^ch\d+/i.test(suffix)) return { group: '剧情配音', label: `剧情 ${suffix}` };
  return { group: '其他语音', label: suffix };
}

function videoLabel(key: string, cid: string): string {
  const m = new RegExp(`^${cid}_(.+)$`, 'i').exec(key);
  const s = (m ? m[1] : key).toLowerCase();
  if (s.startsWith('hcg') && s.endsWith('_loop')) return `动态 CG ${s.match(/hcg(\d+)/i)?.[1] || ''} · 循环`;
  if (s.startsWith('hcg') && s.endsWith('_end')) return `动态 CG ${s.match(/hcg(\d+)/i)?.[1] || ''} · 收尾`;
  if (s === 'cutin') return '必杀 Cut-in 动画';
  if (s === 'gachagot') return '招募登场动画';
  return `视频 · ${key}`;
}

function characterVideos(videoMap: Record<string, MapTuple>, cid: string) {
  const keys = Object.keys(videoMap).filter(k => k.toLowerCase().startsWith(`${cid.toLowerCase()}_`));
  const rank = (k: string) => {
    if (/_HCG\d+_loop$/i.test(k)) return 0;
    if (/_HCG\d+_end$/i.test(k)) return 1;
    if (/_cutin$/i.test(k)) return 2;
    return 3;
  };
  keys.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return keys.map((key, i) => ({
    id: `video-${cid}-${i}`,
    kind: 'portrait',
    label: videoLabel(key, cid),
    character: cid,
    mediaType: 'video',
    videoKey: key,
    defaultAnimation: '',
    animations: [] as string[],
    file: `axmotion-${cid}-${i}`,
  }));
}

function characterGallery(maps: AssetMaps, cid: string) {
  const keys = new Set<string>();
  for (const k of Object.keys(maps.hcg)) if (k.startsWith(`${cid}_`)) keys.add(k);
  for (const k of Object.keys(maps.hubcg)) if (k.startsWith(cid)) keys.add(k);
  const rank = (s: string) => {
    if (s.includes('_HCG')) return 0;
    if (s.endsWith('_Agent_Hub')) return 1;
    return 2;
  };
  const list = Array.from(keys).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return list.map((key, i) => ({
    id: `cg-${key}`,
    label: `CG ${i + 1} · ${key}`,
    file: `media/img/${safeName(key)}.png`,
    key,
  }));
}

export async function syncCatalog(
  root: string,
  _fetcher?: unknown,
  opts: { force?: boolean; progress?: (msg: string) => void } = {},
): Promise<SyncResult> {
  const progress = opts.progress || (() => {});
  const force = opts.force === true;
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library', 'stories'), { recursive: true });

  progress('正在拉取公开 CDN 资源清单 version.json …');
  const manifest = await ensureBundleManifest(root, force);

  progress('正在下载并解析主数据 master-data.bytes …');
  const mdFile = await downloadMasterData(root, force);
  const mdOutFile = path.join(root, 'metadata', 'ax-md-tables.json');
  await runWorker({ cmd: 'parseMaster', path: mdFile, out: mdOutFile });
  const mdParsed = readJson<{ tables: MasterTables }>(mdOutFile, { tables: {} });
  const master = mdParsed.tables;

  progress('正在下载 core 映射包并解析素材索引 …');
  const coreAb = await ensureBundle(root, CORE_LOGICAL, { force });
  const rawMapsFile = path.join(root, 'metadata', 'ax-raw-maps.json');
  await runWorker({ cmd: 'assetMap', ab: coreAb, out: rawMapsFile });
  const rawMaps = readJson<Record<string, Record<string, { b?: string; a?: string; p?: string }>>>(rawMapsFile, {});
  const maps: AssetMaps = {
    icon: compactMap(rawMaps.CharIconBundleInfo),
    spine: compactMap(rawMaps.CharSpineBundleInfo),
    bg: compactMap(rawMaps.BGBundleInfo),
    hcg: compactMap(rawMaps.HCGBGBundleInfo),
    hubcg: compactMap(rawMaps.AgentHubCGBundleInfo),
    banner: compactMap(rawMaps.AVGBannerBundleInfo),
    vo: compactMap(rawMaps.VOBundleInfo),
    sfx: compactMap(rawMaps.SFXBundleInfo),
    bgm: compactMap(rawMaps.BGMBundleInfo),
    video: compactMap(rawMaps.CharVideoBundleInfo),
  };
  writeJson(path.join(root, 'metadata', 'ax-asset-maps.json'), { maps });

  progress('正在下载 AVG 剧本包 avg/0 与多语言文本包 lang/0 …');
  const avgAb = await ensureBundle(root, AVG_LOGICAL, { force });
  const avgOutFile = path.join(root, 'metadata', 'ax-avg-raw.json');
  await runWorker({ cmd: 'parseScript', ab: avgAb, out: avgOutFile });
  const langAb = await ensureBundle(root, LANG_LOGICAL, { force });
  const langOutFile = path.join(root, 'metadata', 'ax-lang-raw.json');
  await runWorker({ cmd: 'parseScript', ab: langAb, out: langOutFile });

  const avgParsed = readJson<{ avg: Row[] }>(avgOutFile, { avg: [] });
  const langParsed = readJson<{ langJPN: Record<string, string>; langCHS: Record<string, string> }>(langOutFile, { langJPN: {}, langCHS: {} });

  progress('正在编译全部主线、羁绊、H 剧情与分支私密聊天 …');
  const compiled = compileStories({
    avgRows: avgParsed.avg || [],
    langJPN: langParsed.langJPN || {},
    langCHS: langParsed.langCHS || {},
    maps,
    master,
  });

  for (const doc of Object.values(compiled.storyDocs)) {
    writeJson(path.join(root, 'library', 'stories', `${doc.id}.json`), doc);
  }

  const storyMetas = compiled.storyMetas;
  const characters: CharacterInfo[] = [];
  const skeletons: Record<string, unknown>[] = [];

  characters.push({
    id: 'main',
    name: '剧情总览（全剧本）',
    nameJa: '全ストーリー',
    nameZh: '全剧情总览',
    icon: '',
    bio: `全量内置 ${storyMetas.length} 篇剧本（含未解锁主线、角色羁绊、支线、H 剧情与 40 篇分支私密聊天），另有全角色立绘、动态 CG 与语音鉴赏。`,
    portraits: [],
    cg: [],
    motions: [],
    voiceKeys: [],
    voices: [],
    storyAvailable: true,
    collected: false,
  });

  for (const cid of compiled.characterIds) {
    if (!maps.spine[`${cid}_1`]) continue;
    const nm = compiled.charNames[cid] || { ja: cid, zh: cid, isPlayable: false };
    const skelId = `spine-${cid}`;
    skeletons.push({
      id: skelId,
      kind: 'portrait',
      label: '动态立绘',
      character: cid,
      charId: Number(cid),
      spineKind: 'portrait',
      mediaType: 'spine',
      modelKey: `${cid}_1`,
      stem: cid,
      defaultAnimation: '',
      animations: [] as string[],
      file: skelId,
    });

    const voiceKeys = Object.keys(maps.vo).filter(k => k.startsWith(`${cid}_`)).sort((a, b) => {
      const score = (k: string) => {
        const s = k.slice(cid.length + 1).toLowerCase();
        if (/^(intro|intro2|gacha)$/.test(s)) return 0;
        if (/^(happy|sad|angry|question|shock|sorry|click\d*)$/.test(s)) return 1;
        if (/hcg/i.test(k)) return 4;
        if (/_event_\d+$/i.test(k)) return 3;
        return 2;
      };
      return score(a) - score(b) || a.localeCompare(b, undefined, { numeric: true });
    });

    const voices = voiceKeys.map(k => {
      const vp = voicePresentation(k, cid);
      return { id: `vo-${k}`, label: vp.label, group: vp.group, tag: k, file: `media/voice/${safeName(k)}.m4a` };
    });

    const motions = characterVideos(maps.video, cid);
    const cg = characterGallery(maps, cid);
    const storyCount = storyMetas.filter(s => s.character === cid || s.characters.includes(cid)).length;
    const bioBits: string[] = [];
    if (nm.zh && nm.zh !== nm.ja) bioBits.push(`简中名：${nm.zh}`);
    if (!nm.isPlayable) bioBits.push('NPC / 敌方角色');
    bioBits.push(`立绘动作模型 ${cid}_1`);
    if (motions.length) bioBits.push(`${motions.filter(m => m.videoKey.includes('HCG')).length} 个动态 CG 视频`);
    if (cg.length) bioBits.push(`${cg.length} 张静态 CG`);

    characters.push({
      id: cid,
      name: nm.ja,
      nameJa: nm.ja,
      nameZh: nm.zh,
      nameEn: nm.zh,
      icon: '',
      iconKey: cid,
      bio: bioBits.join(' · '),
      rarityId: null,
      portraits: [{ phase: 'spine', label: '动态立绘', model: skelId }],
      cg,
      cgAvailable: cg.length > 0,
      hasDynamicCg: motions.length > 0,
      motions,
      voiceKeys,
      voices,
      voiceAvailable: voices.length > 0,
      storyCount,
      storyAvailable: storyCount > 0,
      collected: false,
      collectedScopes: {},
    });
  }

  const stats = {
    characters: characters.length - 1,
    stories: storyMetas.length,
    avgStories: compiled.counts.avg,
    chatStories: compiled.counts.chat,
    hStories: compiled.counts.h,
    mainStories: compiled.counts.main,
    bundles: Object.keys(manifest.bundles).length,
    version: manifest.version,
  };

  const index = {
    version: 1,
    game: GAME_ID,
    updatedAt: new Date().toISOString(),
    masterVersion: manifest.version,
    stats,
    characters,
    stories: storyMetas,
    skeletons,
    images: [],
    audio: [],
  };

  writeJson(path.join(root, 'metadata', 'catalog.json'), { stats, version: manifest.version });
  writeJson(path.join(root, 'library', 'index.json'), index);
  progress(`完成：${stats.characters} 位角色、${stats.stories} 篇内置剧本（主线 ${stats.mainStories}、H 剧情 ${stats.hStories}、私密聊天 ${stats.chatStories}）。`);
  return { stats, index };
}

export function buildSeedFiles(root: string): Record<string, unknown> {
  const files: Record<string, unknown> = {
    'library/index.json': readJson(path.join(root, 'library/index.json'), {}),
    'metadata/catalog.json': readJson(path.join(root, 'metadata/catalog.json'), {}),
    'metadata/ax-asset-maps.json': readJson(path.join(root, 'metadata/ax-asset-maps.json'), { maps: {} }),
  };
  const storyDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storyDir)) {
    for (const name of fs.readdirSync(storyDir)) {
      if (/^[a-z0-9-]+\.json$/.test(name)) files[`library/stories/${name}`] = readJson(path.join(storyDir, name), {});
    }
  }
  return files;
}

export function writeSeedArchive(root: string, outFile: string): number {
  const payload = { version: 1, game: GAME_ID, files: buildSeedFiles(root) };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  writeFileAtomic(outFile, gz);
  return gz.length;
}

export type { StoryMeta };
