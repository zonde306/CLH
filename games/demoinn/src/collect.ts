import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkerPool } from './worker.ts';
import { readSpineAnimations, type ModelAssets } from './spine-meta.ts';
import { compileStoryGroup, type AvgRow, type CompilerContext } from './story-compiler.ts';
import {
  DEFAULT_DATA_ROOT, CDN_BASES, GAME_ID, resolvePaths, readJson, writeJsonAtomic, writeSeedArchive,
  readBundledSeed, safeKey, fetchBytes,
} from './config.ts';

interface ModelEntry {
  source: string;
  bundle: string;
  skelName: string;
  atlasNames: string[];
  kind: string;
  charId: string;
}
interface ModelMap {
  models: Record<string, ModelEntry>;
  keyToId: Record<string, string>;
  stillFallback: Record<string, string>;
}
interface AssetIndex {
  bg: Record<string, { bundle: string; asset: string }>;
  bgBundles: string[];
  bgmBundles: string[];
  bgmKeys: Record<string, { clip: string; exact: boolean }>;
  bgmClips: Record<string, string>;
  sfxBundles: string[];
  sfxMap: Record<string, string>;
  voBundles: string[];
  voMap: Record<string, string>;
  video: Record<string, { bundle: string; asset: string }>;
  videoBundles: string[];
}
interface SeedCharacter {
  cid: number; id: string; nameKey: string; altNameKey: string; iconKey: string;
  hasCutin: boolean; hcgKeys: string[]; portraitModelKey: string; spineassetBundle: string;
}
interface TextData { rows: AvgRow[]; lang: Record<string, string> }

export interface CollectOptions {
  force?: boolean;
  workers?: number;
  extraBundleDirs?: string[];
  log?: (message: string) => void;
  onProgress?: (message: string, done?: number, total?: number) => void;
}

const DEFAULT_EXTRA_DIRS = [
  'C:\\Users\\zonre\\AppData\\Local\\Temp\\demoinn_inv\\bundles_dl',
];

function bundleCacheName(bundle: string): string {
  return bundle.replace(/\//g, '__');
}

export async function ensureBundles(
  bundles: string[],
  p: ReturnType<typeof resolvePaths>,
  opts: CollectOptions,
): Promise<Map<string, string>> {
  const extraDirs = [
    ...DEFAULT_EXTRA_DIRS,
    ...(opts.extraBundleDirs || []),
    ...(process.env.DEMOINN_BUNDLE_CACHE ? process.env.DEMOINN_BUNDLE_CACHE.split(';').filter(Boolean) : []),
  ];
  const resolved = new Map<string, string>();
  const unique = [...new Set(bundles)];
  const toDownload: string[] = [];

  for (const b of unique) {
    const flat = bundleCacheName(b);
    const cacheFile = path.join(p.bundleCacheDir, flat);
    if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 1000) {
      resolved.set(b, cacheFile);
      continue;
    }
    let found = '';
    for (const dir of extraDirs) {
      if (!dir) continue;
      const cand = path.join(dir, flat);
      if (fs.existsSync(cand) && fs.statSync(cand).size > 1000) { found = cand; break; }
    }
    if (found) resolved.set(b, found);
    else toDownload.push(b);
  }

  opts.log?.(`资源包定位完成：本地已有 ${unique.length - toDownload.length}/${unique.length}，待下载 ${toDownload.length} 个包`);
  let dlDone = 0;
  let cursor = 0;
  const workers = Array.from({ length: 8 }, async () => {
    while (cursor < toDownload.length) {
      const b = toDownload[cursor++];
      const localTarget = path.join(p.bundleCacheDir, bundleCacheName(b));
      let data: Buffer | null = null;
      let lastErr = '';
      for (const base of CDN_BASES) {
        try {
          const buf = await fetchBytes(base + b, 180000);
          if (buf.length < 1000 || buf.includes(Buffer.from('<html', 'utf8')) && buf.length < 4096) {
            lastErr = `unexpected body (${buf.length}B)`; continue;
          }
          if (!buf.includes(Buffer.from('UnityFS'))) {
            lastErr = 'missing UnityFS header'; continue;
          }
          data = buf;
          break;
        } catch (e) {
          lastErr = (e as Error).message;
        }
      }
      if (!data) throw new Error(`下载资源包失败 ${b}: ${lastErr}`);
      fs.mkdirSync(path.dirname(localTarget), { recursive: true });
      fs.writeFileSync(`${localTarget}.tmp`, data);
      fs.renameSync(`${localTarget}.tmp`, localTarget);
      resolved.set(b, localTarget);
      dlDone++;
      opts.onProgress?.(`下载资源包 ${dlDone}/${toDownload.length}（${b}）`, dlDone, toDownload.length);
    }
  });
  await Promise.all(workers);
  return resolved;
}

export async function collect(root = DEFAULT_DATA_ROOT, opts: CollectOptions = {}) {
  const p = resolvePaths(root);
  const log = (msg: string) => { opts.log?.(msg); opts.onProgress?.(msg); };
  fs.mkdirSync(p.storiesDir, { recursive: true });
  fs.mkdirSync(p.metadataDir, { recursive: true });
  fs.mkdirSync(p.stateDir, { recursive: true });
  fs.mkdirSync(p.bundleCacheDir, { recursive: true });

  writeJsonAtomic(p.projectFile, { version: 1, id: GAME_ID, adapter: GAME_ID, name: 'Demon Inspector' });

  log('读取内置剧本与资源索引…');
  const textData = readBundledSeed<TextData>('text-data.json.gz');
  const assetIndex = readBundledSeed<AssetIndex>('asset-index.json');
  const modelMap = readBundledSeed<ModelMap>('model-map.json');
  const seedChars = readBundledSeed<SeedCharacter[]>('characters.json');
  const lang = textData.lang;

  const iconBundles = ['common/heroicon/0'];
  const cutinBundles = ['common/herocutin/0', 'common/herocutin/1', 'common/herocutin/2', 'common/herocutin/3'];

  const requiredBundles = [
    ...Object.values(modelMap.models).map(m => m.bundle),
    ...assetIndex.bgBundles,
    ...assetIndex.bgmBundles,
    ...assetIndex.sfxBundles,
    ...assetIndex.voBundles,
    ...assetIndex.videoBundles,
    ...iconBundles,
    ...cutinBundles,
  ];

  log('检查并同步公开 CDN 资源包…');
  const bundlePaths = await ensureBundles(requiredBundles, p, opts);

  const pool = new WorkerPool(opts.workers || Math.max(2, Math.min(6, os.cpus().length || 4)), p.libraryDir);
  try {
    await pool.run('ping');

    // 1. Spine 4.0 models
    const modelEntries = Object.entries(modelMap.models);
    const models: Record<string, ModelAssets> = {};
    const modelCacheFile = path.join(p.stateDir, 'model-cache.json');
    const modelCache = opts.force ? {} : readJson<Record<string, ModelAssets>>(modelCacheFile, {});

    let doneCount = 0;
    await Promise.all(modelEntries.map(async ([mid, entry]) => {
      const outDirRel = `spine/${safeKey(mid)}`;
      const cached = modelCache[mid];
      if (cached && fs.existsSync(path.join(p.libraryDir, cached.skel)) && fs.existsSync(path.join(p.libraryDir, cached.atlas))) {
        models[mid] = cached;
        doneCount++;
        return;
      }
      const abPath = bundlePaths.get(entry.bundle)!;
      const done = await pool.run<{ pages: Array<{ name: string; file: string; pma: boolean }> }>('export_spine', {
        abPath, outDirRel, skelName: entry.skelName, atlasNames: entry.atlasNames,
      });
      const meta = readSpineAnimations(path.join(p.libraryDir, outDirRel));
      const isPortrait = entry.kind === 'portrait';
      const anims = meta.animations;
      const pickDefault = (): string => {
        if (!anims.length) return '';
        if (isPortrait) return anims.find(a => a.endsWith('_idle')) || anims[0];
        return anims.find(a => a === '01' || a === '1') || anims[0];
      };
      const assets: ModelAssets = {
        kind: entry.kind,
        skel: `${outDirRel}/model.skel`,
        atlas: `${outDirRel}/model.atlas`,
        pages: done.pages.map(pg => ({ ...pg, file: `${outDirRel}/${pg.file}` })),
        animations: anims,
        skins: meta.skins,
        defaultAnimation: pickDefault(),
        width: meta.width,
        height: meta.height,
      };
      models[mid] = assets;
      modelCache[mid] = assets;
      doneCount++;
      if (doneCount % 15 === 0 || doneCount === modelEntries.length) {
        opts.onProgress?.(`导出 Spine 模型 ${doneCount}/${modelEntries.length}`, doneCount, modelEntries.length);
      }
    }));
    writeJsonAtomic(modelCacheFile, modelCache);
    log(`Spine 模型导出完成：${Object.keys(models).length}/${modelEntries.length}`);

    // 2. Icons & cutins
    const iconPathByCid: Record<string, string> = {};
    {
      const abPath = bundlePaths.get('common/heroicon/0')!;
      const items = seedChars.map(c => ({ texNameLower: c.iconKey.toLowerCase(), outRel: `icons/${c.cid}.png`, fallbackFirst: false }));
      const res = await pool.run<{ results: Array<{ texNameLower: string; found: boolean; relFile?: string }> }>('export_images', { abPath, items });
      for (const r of res.results || []) if (r.found && r.relFile) iconPathByCid[r.texNameLower] = r.relFile;
    }
    const cutinFiles: Record<string, string> = {};
    for (const cb of cutinBundles) {
      const abPath = bundlePaths.get(cb);
      if (!abPath) continue;
      const missingCids = seedChars.filter(c => !cutinFiles[c.id]).map(c => c.id);
      if (!missingCids.length) break;
      const items = missingCids.map(cid => ({ texNameLower: cid.toLowerCase(), outRel: `cutins/${cid}.png`, fallbackFirst: false }));
      const res = await pool.run<{ results: Array<{ texNameLower: string; found: boolean; relFile?: string }> }>('export_images', { abPath, items });
      for (const r of res.results || []) if (r.found && r.relFile) cutinFiles[r.texNameLower] = r.relFile;
    }
    log(`头像与立绘原图导出完成：头像 ${Object.keys(iconPathByCid).length}，立绘原图 ${Object.keys(cutinFiles).length}`);

    // 3. Backgrounds (all 499 static BG & HCG stills)
    const bgGroupByBundle = new Map<string, Array<{ key: string; asset: string }>>();
    for (const [k, v] of Object.entries(assetIndex.bg)) {
      const arr = bgGroupByBundle.get(v.bundle) || [];
      arr.push({ key: k, asset: v.asset });
      bgGroupByBundle.set(v.bundle, arr);
    }
    const bgFiles: Record<string, string> = {};
    let bgDoneBundles = 0;
    await Promise.all([...bgGroupByBundle.entries()].map(async ([bn, entries]) => {
      const abPath = bundlePaths.get(bn);
      if (!abPath) return;
      const items = entries.map(e => ({ texNameLower: e.asset.toLowerCase(), outRel: `bgs/${safeKey(e.key)}.png`, fallbackFirst: false }));
      const res = await pool.run<{ results: Array<{ texNameLower: string; found: boolean; relFile?: string }> }>('export_images', { abPath, items });
      const lowerToKey = new Map(entries.map(e => [e.asset.toLowerCase(), e.key]));
      for (const r of res.results || []) {
        const k = lowerToKey.get(r.texNameLower);
        if (k && r.found && r.relFile) bgFiles[k] = r.relFile;
      }
      bgDoneBundles++;
      if (bgDoneBundles % 25 === 0 || bgDoneBundles === bgGroupByBundle.size) {
        opts.onProgress?.(`导出背景与静态 CG 图片（包 ${bgDoneBundles}/${bgGroupByBundle.size}）`, bgDoneBundles, bgGroupByBundle.size);
      }
    }));
    log(`背景/静态 CG 图片导出完成：${Object.keys(bgFiles).length} 张`);

    // 4. Audio (BGM, SFX, VO all clips)
    const runAudioBundles = async (bundles: string[], outDirRel: string, label: string) => {
      const clipMap: Record<string, string> = {};
      let n = 0;
      await Promise.all(bundles.map(async (bn) => {
        const abPath = bundlePaths.get(bn);
        if (!abPath) return;
        const res = await pool.run<{ results: Array<{ name?: string; keyLower?: string; relFile?: string }> }>('export_audio', {
          abPath, allClips: true, outDirRel,
        });
        for (const r of res.results || []) {
          if (r.keyLower && r.relFile) clipMap[r.keyLower] = r.relFile;
        }
        n++;
        opts.onProgress?.(`导出${label}（${n}/${bundles.length} 包）`, n, bundles.length);
      }));
      return clipMap;
    };
    const bgmFiles = await runAudioBundles(assetIndex.bgmBundles, 'audio/bgm', 'BGM');
    log(`BGM 导出完成：${Object.keys(bgmFiles).length} 首`);
    const sfxClipFiles = await runAudioBundles(assetIndex.sfxBundles, 'audio/sfx', '音效');
    log(`音效导出完成：${Object.keys(sfxClipFiles).length} 个`);
    const voFiles = await runAudioBundles(assetIndex.voBundles, 'audio/vo', '角色语音');
    log(`角色语音导出完成：${Object.keys(voFiles).length} 条`);

    // 5. Videos (MP4 TextAssets)
    const videoFiles: Record<string, string> = {};
    const videoEntries = Object.entries(assetIndex.video);
    let vidDone = 0;
    await Promise.all(videoEntries.map(async ([vkey, v]) => {
      const abPath = bundlePaths.get(v.bundle);
      if (!abPath) return;
      try {
        const res = await pool.run<{ ok: boolean; relFile: string }>('export_video', {
          abPath, assetName: v.asset, outRel: `videos/${safeKey(vkey)}.mp4`,
        });
        if (res.ok && res.relFile) videoFiles[vkey] = res.relFile;
      } catch (e) {
        log(`视频导出失败 ${vkey}: ${(e as Error).message}`);
      }
      vidDone++;
      if (vidDone % 15 === 0 || vidDone === videoEntries.length) {
        opts.onProgress?.(`导出 H 动画视频 ${vidDone}/${videoEntries.length}`, vidDone, videoEntries.length);
      }
    }));
    log(`MP4 视频导出完成：${Object.keys(videoFiles).length}/${videoEntries.length}`);

    // Build BGM key -> clip lookup (assetIndex.bgmKeys values give clip lowercase)
    const bgmKeyToClip: Record<string, string> = {};
    for (const [k, v] of Object.entries(assetIndex.bgmKeys)) {
      bgmKeyToClip[k] = v.clip.toLowerCase();
      bgmKeyToClip[k.toLowerCase()] = v.clip.toLowerCase();
    }
    for (const [k, v] of Object.entries(assetIndex.bgmClips)) {
      bgmKeyToClip[k.toLowerCase()] = v.toLowerCase();
    }
    const sfxKeyToClip: Record<string, string> = {};
    for (const [k, v] of Object.entries(assetIndex.sfxMap)) {
      sfxKeyToClip[k] = v.toLowerCase();
      sfxKeyToClip[k.toLowerCase()] = v.toLowerCase();
    }

    // Default BG: first background referenced in group 1, else first BG key
    const defaultBgKey = textData.rows.find(r => r.Background && assetIndex.bg[String(r.Background)])?.Background || '';
    const defaultBg = defaultBgKey ? bgFiles[defaultBgKey] : Object.values(bgFiles)[0] || '';

    // stillFallback for any <cid>_1 portrait without herospine Spine (e.g. 4048): use cutin or still BG
    const stillFallback = { ...modelMap.stillFallback };
    for (const c of seedChars) {
      if (!models[`p_${c.cid}`] && cutinFiles[c.id]) {
        stillFallback[`${c.id}_1`] = `cutin:${c.cid}`;
      }
    }

    const ctx: CompilerContext = {
      lang,
      models,
      modelCharIds: Object.fromEntries(Object.entries(modelMap.models).map(([k, v]) => [k, v.charId])),
      modelKinds: Object.fromEntries(Object.entries(modelMap.models).map(([k, v]) => [k, v.kind])),
      keyToModelId: modelMap.keyToId,
      stillFallback,
      bgFiles,
      cutinFiles,
      bgmKeyToClip,
      bgmFiles,
      sfxKeyToClip,
      sfxClipFiles,
      videoFiles,
      defaultBg,
    };

    // Compile stories grouped by AvgGroupID
    const groups = new Map<number, AvgRow[]>();
    for (const r of textData.rows) {
      const gid = Number(r.AvgGroupID);
      if (!Number.isFinite(gid)) continue;
      const arr = groups.get(gid) || [];
      arr.push(r);
      groups.set(gid, arr);
    }
    const sortedGids = [...groups.keys()].sort((a, b) => a - b);
    const storyMetas: Array<Record<string, unknown>> = [];
    const storyCharIdsById: Record<string, string[]> = {};
    const groupIdsByChar: Record<string, Set<string>> = {};
    for (const c of seedChars) groupIdsByChar[c.id] = new Set();
    const overviewIds: string[] = [];
    const seedFiles: Record<string, unknown> = {};

    for (const gid of sortedGids) {
      const rows = groups.get(gid)!;
      const nonEmptyText = rows.filter(r => String(r.Dialogue || '').trim()).length;
      const hasTrans = rows.some(r => (r.Transitions || []).length > 0);
      if (!nonEmptyText && !hasTrans) continue;

      const story = compileStoryGroup(gid, rows, ctx);
      if (!story.steps.length) continue;

      // Associate with characters that speak (CharName AvgName_<cid>) in this group
      const charSet = new Set(story.charIds);
      for (const r of rows) {
        const m = /^AvgName_(\d{4})$/i.exec(String(r.CharName || '').trim());
        if (m && seedChars.some(c => c.id === m[1])) charSet.add(m[1]);
      }
      const charIds = [...charSet].sort();
      storyCharIdsById[story.id] = charIds;
      for (const cid of charIds) groupIdsByChar[cid]?.add(story.id);
      overviewIds.push(story.id);

      const relFile = `stories/${story.id}.json`;
      writeJsonAtomic(path.join(p.libraryDir, relFile), story);
      seedFiles[`library/${relFile}`] = story;

      storyMetas.push({
        id: story.id,
        title: story.title,
        file: relFile,
        category: story.category,
        categoryLabel: story.categoryLabel,
        tags: [story.categoryLabel, ...(charIds.length ? ['内置'] : [])],
        adult: story.adult,
        characters: charIds,
        character: story.characterId,
        downloaded: true,
        complete: true,
        builtIn: true,
        dialogue: story.steps.filter(s => s.text).length,
        voiceTotal: 0,
        voiceSaved: 0,
      });
    }

    // Per-character voices & motions
    const rawVoByChar: Record<string, Array<{ file: string; suffix: string }>> = {};
    const charVoSet: Record<string, Set<string>> = {};
    for (const c of seedChars) { rawVoByChar[c.id] = []; charVoSet[c.id] = new Set(); }
    for (const [clipLower, file] of Object.entries(voFiles)) {
      const m = /^(\d{4})_(.+)$/.exec(clipLower);
      if (!m) continue;
      const cid = m[1];
      if (!rawVoByChar[cid] || charVoSet[cid].has(file)) continue;
      charVoSet[cid].add(file);
      rawVoByChar[cid].push({ file, suffix: m[2] });
    }
    const charNameByCid: Record<string, string> = {};
    for (const c of seedChars) {
      const nm = (lang[c.nameKey.toLowerCase()] || lang[c.altNameKey.toLowerCase()] || '').trim();
      charNameByCid[c.id] = nm && nm.toLowerCase() !== 'null' ? nm : `角色 ${c.cid}`;
    }
    const charVoices: Record<string, Array<{ file: string; label: string; group: string }>> = {};
    const voicesCatalog: Array<{ file: string; label: string; group: string; characterId: string }> = [];
    for (const c of seedChars) {
      const nm = charNameByCid[c.id];
      charVoices[c.id] = rawVoByChar[c.id].map(v => ({
        file: v.file,
        label: `${nm} · ${v.suffix}`,
        group: `${nm} · 角色语音`,
      })).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
      for (const v of charVoices[c.id]) voicesCatalog.push({ ...v, characterId: c.id });
    }

    const motionObjFromModel = (key: string, label: string, m: ModelAssets) => ({
      id: key,
      file: key,
      label,
      kind: 'spine',
      skel: m.skel,
      atlas: m.atlas,
      pages: m.pages,
      animations: m.animations,
      defaultAnimation: m.defaultAnimation,
      width: m.width,
      height: m.height,
    });

    const skeletons: Array<Record<string, unknown>> = [];
    const motionsCatalog: Array<Record<string, unknown>> = [];
    const characters = seedChars.map((c, idx) => {
      const id = c.id;
      const nm = charNameByCid[id];
      const pm = models[`p_${c.cid}`];
      const portraits: Array<Record<string, unknown>> = [];
      if (pm) {
        const sid = `portrait-${id}`;
        skeletons.push({ ...motionObjFromModel(sid, `${nm} · 动态立绘`, pm), kind: 'portrait' });
        portraits.push({ phase: 'spine', label: '动态立绘', model: sid });
      }
      if (cutinFiles[id]) portraits.push({ phase: 'card', label: '角色立绘原图', file: cutinFiles[id] });
      else if (!portraits.length && iconPathByCid[id]) portraits.push({ phase: 'card', label: '角色头像', file: iconPathByCid[id] });

      const charMotions: Array<Record<string, unknown>> = [];
      for (const [mid, entry] of Object.entries(modelMap.models)) {
        if (entry.source !== 'spineasset' || String(entry.charId) !== id || !models[mid]) continue;
        const stem = entry.skelName.replace(/\.skel$/i, '');
        const label = entry.kind === 'gallery' ? `${stem} · 动态卡面` : `${stem} · 动态场景`;
        const mo = motionObjFromModel(mid, label, models[mid]);
        charMotions.push(mo);
        motionsCatalog.push(mo);
      }
      // H MP4 videos for this character in motions tab
      for (const [vkey, rel] of Object.entries(videoFiles)) {
        const nums: string[] = vkey.match(/\d{4}/g) || [];
        if (nums.includes(id) && (vkey.startsWith(`${id}_`) || vkey.toUpperCase().includes(`${id}HMOVIE`))) {
          charMotions.push({ id: `video:${vkey}`, file: `video:${vkey}`, label: `${vkey}（MP4 动画）`, kind: 'video', video: rel, animations: [] });
        }
      }

      const myCgImgs = (c.hcgKeys || []).filter(k => bgFiles[k]).map(k => ({ file: bgFiles[k], label: k }));
      const storyIds = [...(groupIdsByChar[id] || [])].sort((a, b) => Number(a) - Number(b));
      return {
        id, name: nm, icon: iconPathByCid[id] || '',
        collected: true,
        hasDynamicCg: charMotions.length > 0,
        cgGroups: [] as number[],
        portraits, motions: charMotions, motionKeys: charMotions.map(m => m.file),
        voices: charVoices[id], storyIds, cg: myCgImgs,
        sortOrder: idx,
      };
    });

    const mainIcon = characters.find(c => c.icon)?.icon || '';
    characters.push({
      id: 'main', name: '全部内置剧情', icon: mainIcon,
      collected: true, hasDynamicCg: false, cgGroups: [], portraits: [], motions: [], motionKeys: [],
      voices: [], storyIds: overviewIds, cg: [], sortOrder: 9999,
    });

    const libraryIndex = {
      generatedAt: new Date().toISOString(),
      version: 1,
      characters,
      skeletons,
      portraits: skeletons,
      motions: motionsCatalog,
      voices: voicesCatalog,
      cg: Object.values(bgFiles).map(file => ({ file })),
      images: Object.values(bgFiles).map(file => ({ file })),
      audio: voicesCatalog.map(v => ({ file: v.file, label: v.label })),
      stories: storyMetas,
    };
    writeJsonAtomic(p.indexFile, libraryIndex);
    writeJsonAtomic(p.metaCatalogFile, libraryIndex);

    const seedArchiveFiles: Record<string, unknown> = {
      'library/index.json': libraryIndex,
      'metadata/catalog.json': libraryIndex,
      ...seedFiles,
    };
    try {
      writeSeedArchive(path.join(root, 'seed'), seedArchiveFiles);
      // Also mirror into repo game seed? Only project-level seed is auto-restored by initialize.ts for this project path.
    } catch (e) {
      log(`写入 seed/catalog.json.gz 警告：${(e as Error).message}`);
    }

    const result = {
      state: 'ready',
      scope: 'all',
      phase: 'done',
      characters: seedChars.length,
      stories: storyMetas.length,
      motions: motionsCatalog.length,
      videos: Object.keys(videoFiles).length,
      images: Object.keys(bgFiles).length,
      voices: Object.keys(voFiles).length,
      voiceSaved: Object.keys(voFiles).length,
      finished: new Date().toISOString(),
    };
    writeJsonAtomic(p.statusFile, result);
    log(`完成：${seedChars.length} 位角色、${storyMetas.length} 篇内置剧本、${Object.keys(models).length} 个 Spine 模型、${Object.keys(videoFiles).length} 段 MP4 视频。`);
    return result;
  } finally {
    pool.close();
  }
}
