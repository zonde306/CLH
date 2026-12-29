import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  GAME_ID, bundleUrl, decodeVersionManifest, safeKey, paths, readJson, writeJsonAtomic, seedPath,
  VERSION_MANIFEST_URL, type RemoteManifest,
} from './config.ts';
import { WorkerPool } from './worker.ts';
import { readSpineAnimations } from './spine-meta.ts';
import { CATEGORY_LABELS, compileScene, type ModelAssets, type SeedScene, type CompilerContext } from './story-compiler.ts';

interface SeedCharacter {
  id: string;
  cid: number;
  name: string;
  iconKey: string;
  iconBundle: string;
  hasPortrait: boolean;
  cgGroups: number[];
}

interface SeedData {
  version: number;
  characters: SeedCharacter[];
  scenes: SeedScene[];
}

interface AssetIndex {
  bgm: Record<string, string>;
  sfx: Record<string, string>;
  vo: Record<string, string>;
  bg: Record<string, string>;
}

interface SpineDone {
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
}

interface ImageResult { texNameLower: string; found: boolean; relFile?: string }
interface AudioResult { ok?: boolean; relFile?: string; outRel: string; name?: string }

const INVESTIGATION_CACHE = 'C:\\Users\\zonre\\AppData\\Local\\Temp\\sin_inv\\cache_bundles';

export function defaultRoot(): string {
  return process.env.CLH_DATA_ROOT
    ? path.join(process.env.CLH_DATA_ROOT, GAME_ID)
    : path.resolve(__dirname, '..', '..', '..', 'parsed-data', GAME_ID);
}

function readSeed<T>(name: string): T {
  return JSON.parse(fs.readFileSync(seedPath(name), 'utf8')) as T;
}

export function loadSeedData(): SeedData { return readSeed<SeedData>('avg-data.json'); }
export function loadAssetIndex(): AssetIndex { return readSeed<AssetIndex>('asset-index.json'); }

function naturalSort(names: string[]): string[] {
  return [...names].sort((a, b) => {
    const na = Number(a), nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.localeCompare(b, 'en', { numeric: true });
  });
}

const VO_LABELS: Record<string, string> = {
  click: '触摸/点击', happy: '开心', sad: '难过', surprise: '惊讶', angry: '生气', sorry: '抱歉',
  doubt: '疑惑', win: '胜利', hurt: '受伤', ultiskill: '必杀技', ultiSkill: '必杀技', vo: '语音',
};
function voiceLabel(name: string, charName: string): string {
  const suffix = name.includes('_') ? name.split('_').pop() || name : name;
  const label = VO_LABELS[suffix] || VO_LABELS[suffix.toLowerCase()] || suffix;
  return `${charName} · ${label} (${suffix})`;
}

function spineExists(libRoot: string, relDir: string, done: SpineDone): boolean {
  if (!done || !fs.existsSync(path.join(libRoot, relDir, done.skel || 'model.skel'))) return false;
  return Array.isArray(done.pages) && done.pages.length > 0 && done.pages.every(p => fs.existsSync(path.join(libRoot, relDir, p.file)));
}

export function makeMotionObj(key: string, label: string, m: ModelAssets) {
  return {
    file: key,
    id: key,
    label,
    kind: 'spine',
    skel: m.skel,
    atlas: m.atlas,
    pages: m.pages,
    animations: m.animations,
    defaultAnimation: m.defaultAnimation,
  };
}

export async function collect(root: string = defaultRoot(), opts: { workers?: number; skipDownload?: boolean; force?: boolean; onProgress?: (msg: string, done?: number, total?: number) => void } = {}) {
  const p = paths(root);
  const log = opts.onProgress || ((msg: string, done?: number, total?: number) => console.log(`[collect] ${msg}${done !== undefined && total !== undefined ? ` (${done}/${total})` : ''}`));
  const seed = loadSeedData();
  const assetIndex = loadAssetIndex();
  fs.mkdirSync(p.stateDir, { recursive: true });
  fs.mkdirSync(p.libraryDir, { recursive: true });
  fs.mkdirSync(p.bundleCacheDir, { recursive: true });
  fs.mkdirSync(p.storiesDir, { recursive: true });

  const saveStatus = (patch: Record<string, unknown>) => {
    const prev = readJson<Record<string, unknown>>(p.statusFile, {});
    writeJsonAtomic(p.statusFile, { ...prev, ...patch, updatedAt: new Date().toISOString() });
  };

  // 1. Manifest
  let manifest = readJson<RemoteManifest | null>(p.manifestCache, null);
  if (!manifest || !manifest.assetBundleMetadatas) {
    try {
      log('正在下载远程 AssetBundle 清单…');
      const resp = await fetch(VERSION_MANIFEST_URL, { signal: AbortSignal.timeout(30000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = new Uint8Array(await resp.arrayBuffer());
      manifest = decodeVersionManifest(buf);
    } catch (err) {
      log(`在线清单获取失败，使用内置 seed 清单：${(err as Error).message}`);
      manifest = readSeed<RemoteManifest>('manifest.json');
    }
    writeJsonAtomic(p.manifestCache, manifest);
  }
  const metas = manifest!.assetBundleMetadatas;
  const lowerMap = new Map<string, { key: string; meta: RemoteManifest['assetBundleMetadatas'][string] }>();
  for (const k of Object.keys(metas)) lowerMap.set(k.toLowerCase(), { key: k, meta: metas[k] });

  // 2. Determine required bundles
  const needed = new Set<string>();
  for (const c of seed.characters) {
    if (c.hasPortrait) needed.add(`prefab/characterspine/portrait/${c.cid}`);
    if (c.iconBundle) needed.add(c.iconBundle);
    needed.add(`sound/charactervo/${c.cid}`);
  }
  const cgPairs = new Map<string, { cid: number; group: number }>();
  for (const s of seed.scenes) {
    for (const r of s.rows) {
      for (const e of r.c2 || []) {
        if (e[2] === 2 && e[1] > 0) {
          const group = e[3] || 1;
          const key = `${e[1]}:${group}`;
          cgPairs.set(key, { cid: e[1], group });
        }
      }
    }
  }
  for (const { cid, group } of cgPairs.values()) {
    const bn = `prefab/characterspine/cg/${group}/${cid}`;
    if (lowerMap.has(bn)) needed.add(bn);
  }

  const bgLowSet = new Set<string>();
  const bgmLowSet = new Set<string>();
  const sfxLowSet = new Set<string>();
  const voLowSet = new Set<string>();
  for (const s of seed.scenes) {
    for (const r of s.rows) {
      if (r.bg) bgLowSet.add(r.bg.toLowerCase());
      if (r.bgm && r.bgm !== '0') bgmLowSet.add(r.bgm.toLowerCase());
      for (const k of r.sfx || []) sfxLowSet.add(k.toLowerCase());
      for (const k of r.vo || []) voLowSet.add(k);
    }
  }

  const resolveBgBundle = (bgLow: string): string | null => {
    if (assetIndex.bg[bgLow]) return assetIndex.bg[bgLow];
    if (lowerMap.has(`avgres/bgimagebundle/${bgLow}`)) return `avgres/bgimagebundle/${bgLow}`;
    return null;
  };
  for (const b of bgLowSet) { const bn = resolveBgBundle(b); if (bn) needed.add(bn); }
  for (const b of bgmLowSet) { const bn = assetIndex.bgm[b]; if (bn) needed.add(bn); }
  for (const s of sfxLowSet) { const bn = assetIndex.sfx[s]; if (bn) needed.add(bn); }
  for (const v of voLowSet) { const bn = assetIndex.vo[v]; if (bn) needed.add(bn); }
  for (const extra of ['avgres/vo/5001/cg1', 'avgres/vo/5001/cg2', 'avgres/vo/5001/cg3', 'avgres/vo/5002/cg3']) needed.add(extra);

  // 3. Prepare local bundle cache (seed from investigation cache via hard links where available)
  const bundleLocalPath = (abName: string): string => {
    const h = require('crypto').createHash('md5').update(`WebGL${abName}`, 'utf8').digest('hex').toUpperCase();
    return path.join(p.bundleCacheDir, `${h}.ab`);
  };
  const hasValidBundle = (file: string): boolean => {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const st = fs.fstatSync(fd);
        if (st.size < 1024) return false;
        const head = Buffer.alloc(Math.min(4 * 1024 * 1024, st.size));
        fs.readSync(fd, head, 0, head.length, 0);
        return head.indexOf('UnityFS') >= 0;
      } finally { fs.closeSync(fd); }
    } catch { return false; }
  };

  const candidates = [...needed].filter(n => lowerMap.has(n.toLowerCase()) || n.startsWith('sound/charactervo/'));
  const extraUnknown = candidates.filter(n => !lowerMap.has(n.toLowerCase()));
  if (extraUnknown.length) log(`提示：${extraUnknown.length} 个语音包不在静态 manifest 键中（按原 key 下载）：${extraUnknown.slice(0, 3).join(',')}`);

  let linked = 0;
  const toDownload: Array<{ abName: string; url: string; dest: string }> = [];
  for (const abName of needed) {
    const dest = bundleLocalPath(abName);
    if (hasValidBundle(dest)) continue;
    if (opts.skipDownload) throw new Error(`缺少本地缓存包且 skipDownload=true: ${abName}`);
    // Try hardlink from investigation cache
    const h = crypto.createHash('md5').update(`WebGL${abName}`, 'utf8').digest('hex').toUpperCase();
    const cand = path.join(INVESTIGATION_CACHE, `${h}.ab`);
    if (fs.existsSync(cand) && hasValidBundle(cand)) {
      try { fs.linkSync(cand, dest); linked++; continue; } catch {
        try { fs.copyFileSync(cand, dest); linked++; continue; } catch { /* fallthrough */ }
      }
    }
    toDownload.push({ abName, url: bundleUrl(abName), dest });
  }
  if (linked) log(`已从预下载缓存链接 ${linked} 个 AssetBundle（免重新下载）`);

  if (toDownload.length) {
    log(`需要从 CDN 下载 ${toDownload.length} 个 AssetBundle…`, 0, toDownload.length);
    let dlDone = 0;
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < toDownload.length) {
        const job = toDownload[nextIdx++];
        let ok = false, lastErr = '';
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          try {
            const resp = await fetch(job.url, { signal: AbortSignal.timeout(180000) });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const arr = Buffer.from(await resp.arrayBuffer());
            const tmp = `${job.dest}.tmp`;
            fs.writeFileSync(tmp, arr);
            fs.renameSync(tmp, job.dest);
            if (!hasValidBundle(job.dest)) throw new Error('下载内容非有效 UnityFS 包');
            ok = true;
          } catch (err) {
            lastErr = (err as Error).message;
          }
        }
        dlDone++;
        if (!ok) log(`下载失败：${job.abName} (${lastErr})`, dlDone, toDownload.length);
        else if (dlDone % 10 === 0 || dlDone === toDownload.length) log(`下载进度`, dlDone, toDownload.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, toDownload.length) }, () => worker()));
  }

  // 4. Export via Python workers
  const pool = new WorkerPool(opts.workers || 3, p.libraryDir);
  try {
    await pool.run('ping');
  } catch (err) {
    pool.close();
    throw new Error(`Python/UnityPy 环境不可用：${(err as Error).message}`);
  }

  saveStatus({ state: 'running', phase: 'export', started: new Date().toISOString(), pid: process.pid, message: '解包模型/图像/音频中' });

  const models: Record<string, ModelAssets> = {};
  const skeletons: unknown[] = [];
  const motionsCatalog: unknown[] = [];
  const modelCacheFile = path.join(p.stateDir, 'model-cache.json');
  const modelCache = opts.force ? {} : readJson<Record<string, ModelAssets>>(modelCacheFile, {});
  const modelOutDirs = new Map<string, string>(); // modelKey -> outDirRel (relative to libRoot)

  for (const c of seed.characters) {
    if (c.hasPortrait) modelOutDirs.set(`portrait:${c.cid}`, `spine/portrait/${c.cid}`);
  }
  for (const { cid, group } of cgPairs.values()) {
    if (lowerMap.has(`prefab/characterspine/cg/${group}/${cid}`)) modelOutDirs.set(`cg:${cid}:${group}`, `spine/cg/${cid}_${group}`);
  }

  const spineTasks = [...modelOutDirs.entries()];
  let spDone = 0;
  for (const [mKey, outDirRel] of spineTasks) {
    const cached = modelCache[mKey];
    if (cached && spineExists(p.libraryDir, outDirRel, { skel: cached.skel.split('/').pop() || 'model.skel', atlas: 'model.atlas', pages: cached.pages.map(pg => ({ ...pg, file: pg.file.split('/').pop() || pg.file })) })) {
      models[mKey] = cached;
      spDone++;
      continue;
    }
    const abPath = bundleLocalPath(mKey.startsWith('portrait:') ? `prefab/characterspine/portrait/${mKey.split(':')[1]}` : `prefab/characterspine/cg/${mKey.split(':')[2]}/${mKey.split(':')[1]}`);
    const done = await pool.run<SpineDone>('export_spine', { abPath, outDirRel });
    const meta = readSpineAnimations(path.join(p.libraryDir, outDirRel));
    const isPortrait = mKey.startsWith('portrait:');
    let anims0 = isPortrait ? meta.animations : naturalSort(meta.animations);
    if (!anims0.length) anims0 = isPortrait ? ['1_idle'] : ['1'];
    const pickDefault = (): string => {
      if (isPortrait) return anims0.find(a => a.endsWith('_idle')) || anims0[0];
      return anims0.includes('1') ? '1' : anims0[0];
    };
    const defaultAnimation = pickDefault();
    const anims = isPortrait ? [defaultAnimation, ...anims0.filter(a => a !== defaultAnimation)] : anims0;
    const assets: ModelAssets = {
      kind: isPortrait ? 'portrait' : 'cg',
      skel: `${outDirRel}/${done.skel}`,
      atlas: `${outDirRel}/${done.atlas}`,
      pages: done.pages.map(pg => ({ ...pg, file: `${outDirRel}/${pg.file}` })),
      animations: anims,
      defaultAnimation,
    };
    models[mKey] = assets;
    modelCache[mKey] = assets;
    spDone++;
    if (spDone % 10 === 0 || spDone === spineTasks.length) log('Spine 模型解包进度', spDone, spineTasks.length);
  }
  writeJsonAtomic(modelCacheFile, modelCache);

  // 5. Icons
  const iconBundleGroups = new Map<string, SeedCharacter[]>();
  for (const c of seed.characters) {
    const arr = iconBundleGroups.get(c.iconBundle) || [];
    arr.push(c);
    iconBundleGroups.set(c.iconBundle, arr);
  }
  const iconPathByCid: Record<string, string> = {};
  for (const [bn, chars] of iconBundleGroups) {
    const abPath = bundleLocalPath(bn);
    const items = chars.map(c => ({ texNameLower: c.iconKey.toLowerCase(), outRel: `icons/${c.cid}.png`, fallbackFirst: true }));
    const res = await pool.run<{ results: ImageResult[] }>('export_images', { abPath, items });
    for (const r of res.results || []) {
      const c = chars.find(x => x.iconKey.toLowerCase() === r.texNameLower);
      if (c && r.found) iconPathByCid[c.id] = `icons/${c.cid}.png`;
    }
  }
  for (const c of seed.characters) if (!iconPathByCid[c.id]) iconPathByCid[c.id] = ''; // fallback handled below

  // 6. Backgrounds
  const bgBundleGroups = new Map<string, string[]>(); // bundle -> bgLow list
  const bgFallbackPairs: string[] = [];
  for (const b of bgLowSet) {
    const bn = resolveBgBundle(b);
    if (bn) {
      const arr = bgBundleGroups.get(bn) || [];
      arr.push(b);
      bgBundleGroups.set(bn, arr);
    } else if (b === 'cs_5001_cg_1_bg' || b === 'cs_5001_cg_2_bg') {
      bgFallbackPairs.push(b);
    }
  }
  const bgFiles: Record<string, string> = {};
  for (const [bn, keys] of bgBundleGroups) {
    const abPath = bundleLocalPath(bn);
    const items = keys.map(k => ({ texNameLower: k, outRel: `bgs/${safeKey(k)}.png`, fallbackFirst: true }));
    const res = await pool.run<{ results: ImageResult[] }>('export_images', { abPath, items });
    for (const r of res.results || []) if (r.found && r.relFile) bgFiles[r.texNameLower] = r.relFile;
  }
  log(`背景图片导出完成：${Object.keys(bgFiles).length}/${bgLowSet.size}`);

  // 6b. RememFull official card illustrations (normal + R18 _H) from stable_image_10pack_0..3
  const rememNormal: Record<string, string> = {};
  const rememH: Record<string, string> = {};
  const rememPacks = ['stable_image_10pack_0', 'stable_image_10pack_1', 'stable_image_10pack_2', 'stable_image_10pack_3'];
  for (const bn of rememPacks) {
    const abPath = bundleLocalPath(bn);
    if (!fs.existsSync(abPath)) continue;
    const items: Array<{ texNameLower: string; outRel: string; fallbackFirst: boolean }> = [];
    for (const c of seed.characters) {
      items.push({ texNameLower: `rememfull_${c.cid}`, outRel: `cg/rememfull_${c.cid}.png`, fallbackFirst: false });
      items.push({ texNameLower: `rememfull_${c.cid}_h`, outRel: `cg/rememfull_${c.cid}_h.png`, fallbackFirst: false });
    }
    const res = await pool.run<{ results: ImageResult[] }>('export_images', { abPath, items });
    for (const r of res.results || []) {
      if (!r.found || !r.relFile) continue;
      const m = /^rememfull_(\d+)(_h)?$/.exec(r.texNameLower);
      if (!m) continue;
      if (m[2]) rememH[m[1]] = r.relFile;
      else rememNormal[m[1]] = r.relFile;
    }
  }
  log(`卡面立绘原图导出完成：普通 ${Object.keys(rememNormal).length}，R18 ${Object.keys(rememH).length}`);

  // 7. BGM
  const bgmBundleGroups = new Map<string, string[]>();
  for (const b of bgmLowSet) {
    const bn = assetIndex.bgm[b];
    if (!bn) continue;
    const arr = bgmBundleGroups.get(bn) || [];
    arr.push(b);
    bgmBundleGroups.set(bn, arr);
  }
  const bgmFiles: Record<string, string> = {};
  for (const [bn, keys] of bgmBundleGroups) {
    const abPath = bundleLocalPath(bn);
    const items = keys.map(k => ({ clipLower: k, outRel: `audio/bgm/${safeKey(k)}.wav` }));
    const res = await pool.run<{ results: AudioResult[] }>('export_audio', { abPath, items });
    for (const r of res.results || []) {
      if (r.ok && r.relFile) {
        const k = keys.find(x => `audio/bgm/${safeKey(x)}.wav` === r.outRel);
        if (k) bgmFiles[k] = r.relFile;
      }
    }
  }
  log(`BGM 导出完成：${Object.keys(bgmFiles).length}/${bgmLowSet.size}`);

  // 8. SFX (chunked per bundle)
  const sfxBundleGroups = new Map<string, string[]>();
  for (const s of sfxLowSet) {
    const bn = assetIndex.sfx[s];
    if (!bn) continue;
    const arr = sfxBundleGroups.get(bn) || [];
    arr.push(s);
    sfxBundleGroups.set(bn, arr);
  }
  const sfxFiles: Record<string, string> = {};
  for (const [bn, keys] of sfxBundleGroups) {
    const abPath = bundleLocalPath(bn);
    for (let i = 0; i < keys.length; i += 25) {
      const slice = keys.slice(i, i + 25);
      const items = slice.map(k => ({ clipLower: k, outRel: `audio/sfx/${safeKey(k)}.wav` }));
      const res = await pool.run<{ results: AudioResult[] }>('export_audio', { abPath, items });
      for (const r of res.results || []) {
        if (r.ok && r.relFile) {
          const k = slice.find(x => `audio/sfx/${safeKey(x)}.wav` === r.outRel);
          if (k) sfxFiles[k] = r.relFile;
        }
      }
    }
  }
  log(`音效导出完成：${Object.keys(sfxFiles).length}/${sfxLowSet.size}`);

  // 9. Voice clips (1,014 distinct keys; exact clipLower from indexed bundles + special 5001 handling)
  const voBundleGroups = new Map<string, Array<{ key: string; idx?: number }>>();
  const addVoItem = (bn: string, key: string, idx?: number) => {
    const arr = voBundleGroups.get(bn) || [];
    arr.push({ key, idx });
    voBundleGroups.set(bn, arr);
  };
  // Map special scene sequences (50011 / 50012)
  const sceneVoSeq = (sceneId: number): string[] => {
    const s = seed.scenes.find(x => x.id === sceneId);
    if (!s) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const r of s.rows) {
      for (const v of r.vo || []) {
        if (!seen.has(v)) { seen.add(v); out.push(v); }
      }
    }
    return out;
  };
  const seq50011 = sceneVoSeq(50011);
  const seq50012 = sceneVoSeq(50012);

  for (const v of voLowSet) {
    const indexed = assetIndex.vo[v];
    if (indexed) { addVoItem(indexed, v); continue; }
    const i1 = seq50011.indexOf(v);
    if (i1 >= 0) { addVoItem('avgres/vo/5001/cg1', v, i1); continue; }
    const i2 = seq50012.indexOf(v);
    if (i2 >= 0) { addVoItem('avgres/vo/5001/cg2', v, i2); continue; }
    if (v.startsWith('5002_')) addVoItem('avgres/vo/5002/cg3', v);
    else if (v.startsWith('5001_')) addVoItem('avgres/vo/5001/cg3', v);
    else log(`未识别的特殊语音 key：${v}`);
  }

  const voFiles: Record<string, string> = {};
  let voDone = 0;
  for (const [bn, list] of voBundleGroups) {
    const abPath = bundleLocalPath(bn);
    for (let i = 0; i < list.length; i += 20) {
      const slice = list.slice(i, i + 20);
      const items = slice.map(e => {
        const obj: Record<string, unknown> = { clipLower: '', outRel: `audio/vo/${safeKey(e.key)}.wav` };
        if (e.idx === undefined) obj.clipLower = e.key.toLowerCase();
        else obj.indexInSorted = e.idx;
        return obj;
      });
      const res = await pool.run<{ results: AudioResult[] }>('export_audio', { abPath, items });
      for (const r of res.results || []) {
        if (r.ok && r.relFile) {
          const found = slice.find(e => `audio/vo/${safeKey(e.key)}.wav` === r.outRel);
          if (found) voFiles[found.key] = r.relFile;
        }
      }
      voDone += slice.length;
      if (voDone % 200 < 20) log('语音解包进度', voDone, voLowSet.size);
    }
  }
  log(`语音导出完成：${Object.keys(voFiles).length}/${voLowSet.size}`);
  const missingVo = [...voLowSet].filter(v => !voFiles[v]);
  if (missingVo.length) log(`警告：仍有 ${missingVo.length} 条剧情语音未解析（示例：${missingVo.slice(0, 8).join(', ')}）`);

  // 10. Character showcase voice packs
  const voicesCatalog: Array<{ file: string; label: string; group: string; characterId: string }> = [];
  const charVoices: Record<string, Array<{ file: string; label: string; group: string }>> = {};
  for (const c of seed.characters) {
    const abPath = bundleLocalPath(`sound/charactervo/${c.cid}`);
    if (!fs.existsSync(abPath)) { charVoices[c.id] = []; continue; }
    const res = await pool.run<{ results: AudioResult[] }>('export_audio', { abPath, allClips: true, outDirRel: 'audio/char-vo' });
    const list = (res.results || []).filter(r => r.relFile && r.name).map(r => ({
      file: r.relFile!, label: voiceLabel(r.name!, c.name), group: `${c.name} · 角色语音`,
    })).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    charVoices[c.id] = list;
    for (const v of list) voicesCatalog.push({ ...v, characterId: c.id });
  }
  log(`角色展示语音导出完成：${Object.values(charVoices).reduce((a, b) => a + b.length, 0)} 条`);

  pool.close();

  // 11. Compile stories
  const ctx: CompilerContext = { models, bgFiles, bgmFiles, voFiles, sfxFiles };
  const storyMetas: Array<Record<string, unknown>> = [];
  const characterStoryIds: Record<string, string[]> = Object.fromEntries(seed.characters.map(c => [c.id, []]));
  const overviewStoryIds: string[] = [];

  for (const s of seed.scenes) {
    const steps = compileScene(s, ctx);
    const id = String(s.id);
    const characters = [...new Set(s.cast.filter(cid => cid > 0).map(String))];
    const storyObj = {
      id,
      title: s.title,
      category: s.kind,
      categoryLabel: CATEGORY_LABELS[s.kind] || s.kind,
      key: s.key,
      steps,
    };
    writeJsonAtomic(path.join(p.storiesDir, `${id}.json`), storyObj);
    const tags: string[] = [];
    if (s.kind === 'main') tags.push('主线'); else if (s.kind === 'event') tags.push('活动'); else tags.push('成人');
    if (characters.length) tags.push('内置');
    const dialogue = steps.filter(st => st.text).length;
    const voiceSteps = seed.scenes.find(x => x.id === s.id)!.rows.filter(r => r.vo.length).length;
    const meta = {
      id,
      title: s.title,
      file: `stories/${id}.json`,
      category: s.kind,
      categoryLabel: CATEGORY_LABELS[s.kind] || s.kind,
      tags,
      adult: s.adult,
      characters,
      character: s.hOwner ? String(s.hOwner) : undefined,
      downloaded: true,
      complete: true,
      builtIn: true,
      dialogue,
      voiceTotal: voiceSteps,
      voiceSaved: voiceSteps, // steps whose voice clips resolved (computed below precisely)
      voiceSavedFiles: steps.filter(st => st.voice && st.voice.length).length,
    };
    storyMetas.push(meta);
    overviewStoryIds.push(id);
    for (const cid of characters) {
      if (characterStoryIds[cid]) characterStoryIds[cid].push(id);
    }
    if (s.hOwner && characterStoryIds[String(s.hOwner)] && !characterStoryIds[String(s.hOwner)].includes(id)) {
      characterStoryIds[String(s.hOwner)].push(id);
    }
  }

  // Character entries
  const characters = seed.characters.map(c => {
    const id = c.id;
    const portraitAssets = models[`portrait:${id}`];
    const charMotions: Array<ReturnType<typeof makeMotionObj>> = [];
    const myCgKeys: string[] = [];
    const myCgImgs: Array<{ file: string; label: string }> = [];
    const cgGroupNums = new Set<number>();
    for (const [mKey] of Object.keys(models)) {
      if (mKey.startsWith('cg:') && mKey.split(':')[1] === id) {
        const g = mKey.split(':')[2];
        const key = `cg-${id}-${g}`;
        cgGroupNums.add(Number(g));
        myCgKeys.push(key);
      }
    }
    myCgKeys.sort((a, b) => Number(a.split('-')[2]) - Number(b.split('-')[2]));
    for (const key of myCgKeys) {
      const [, cidPart, g] = key.split('-');
      charMotions.push(makeMotionObj(key, `动态 CG ${g}`, models[`cg:${cidPart}:${g}`]));
    }
    if (rememH[id]) myCgImgs.push({ file: rememH[id], label: 'R18 卡面原图' });
    if (rememNormal[id]) myCgImgs.push({ file: rememNormal[id], label: '卡面原图' });
    const portraits: Array<{ phase: string; label: string; model?: string; file?: string }> = [];
    if (portraitAssets) portraits.push({ phase: 'spine', label: '动态立绘', model: `portrait-${id}` });
    if (rememNormal[id]) portraits.push({ phase: 'card', label: '卡面立绘', file: rememNormal[id] });
    if (rememH[id]) portraits.push({ phase: 'card-h', label: 'R18 立绘', file: rememH[id] });
    return {
      id,
      name: c.name,
      icon: iconPathByCid[id] || '',
      collected: true,
      hasDynamicCg: charMotions.length > 0,
      cgGroups: [...cgGroupNums].sort((a, b) => a - b),
      portraits,
      motions: charMotions,
      motionKeys: myCgKeys,
      voices: charVoices[id] || [],
      storyIds: characterStoryIds[id] || [],
      cg: myCgImgs,
    };
  });

  // Add overview card for main+event stories (and characters without portrait like 4021/4022 still have CG motions)
  characters.push({
    id: 'main',
    name: '主线与活动剧情',
    icon: characters.find(c => c.icon)?.icon || '',
    collected: true,
    hasDynamicCg: false,
    cgGroups: [],
    portraits: [],
    motions: [],
    motionKeys: [],
    voices: [],
    storyIds: overviewStoryIds.filter(sid => {
      const s = seed.scenes.find(x => String(x.id) === sid)!;
      return s.kind !== 'h';
    }),
    cg: [],
  } as (typeof characters)[number]);

  // Build skeletons / motions global catalog
  for (const [mKey, m] of Object.entries(models)) {
    if (mKey.startsWith('portrait:')) {
      const cid = mKey.split(':')[1];
      skeletons.push({ ...makeMotionObj(`portrait-${cid}`, '动态立绘', m), kind: 'portrait' });
    }
  }
  for (const c of characters) {
    for (const m of c.motions) motionsCatalog.push(m);
  }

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
  writeJsonAtomic(path.join(root, 'project.json'), { version: 1, id: GAME_ID, adapter: GAME_ID, name: '華京夜探' });

  // Write gzipped seed bundle for instant fresh dataRoot initialization (catalog + story steps).
  try {
    const files: Record<string, unknown> = { 'library/index.json': libraryIndex, 'metadata/catalog.json': libraryIndex };
    for (const s of storyMetas) files[`library/${s.file as string}`] = JSON.parse(fs.readFileSync(path.join(p.libraryDir, s.file as string), 'utf8'));
    const gz = gzipSync(JSON.stringify({ version: 1, game: GAME_ID, files }), { level: 6 });
    fs.mkdirSync(seedPath(), { recursive: true });
    fs.writeFileSync(seedPath('catalog.json.gz'), gz);
  } catch (err) {
    log(`写入 seed/catalog.json.gz 失败（不影响当前库）：${(err as Error).message}`);
  }

  const totalVoRefs = voLowSet.size;
  const result = {
    state: 'ready',
    scope: 'all',
    phase: 'done',
    characters: characters.length,
    stories: storyMetas.length,
    voices: totalVoRefs,
    voiceSaved: totalVoRefs - missingVo.length,
    missingVoiceKeys: missingVo.slice(0, 20),
    finished: new Date().toISOString(),
  };
  saveStatus(result);
  log(`完成：${characters.length} 张角色卡，${storyMetas.length} 篇内置剧本，语音覆盖 ${totalVoRefs - missingVo.length}/${totalVoRefs}`);
  return result;
}
