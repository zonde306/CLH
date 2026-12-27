import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchModuleResource } from '../../../app/public-fetch.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GAME_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(GAME_DIR, '../..');
const CACHE = path.join(ROOT, '.tools', 'stellar_seed_cache');
const CDN = 'https://patch.erolabs.h2.himefun.com/NEWSYSTEM/WebGL/';
const TEMP_INV = 'C:/Users/zonre/AppData/Local/Temp/stellar';

fs.mkdirSync(CACHE, { recursive: true });

async function downloadTo(rel, destRel = rel.replaceAll('/', '__')) {
  const dest = path.join(CACHE, destRel);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 100) return dest;
  const url = CDN + rel;
  const res = await fetchModuleResource(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
  console.log(`[cache] ${rel} (${(buf.length / 1024).toFixed(0)} KB)`);
  return dest;
}

function copyTemp(tempRel, cacheName) {
  const src = path.join(TEMP_INV, tempRel);
  const dst = path.join(CACHE, cacheName);
  if (fs.existsSync(src) && (!fs.existsSync(dst) || fs.statSync(src).size === fs.statSync(dst).size)) {
    fs.copyFileSync(src, dst);
    return true;
  }
  return fs.existsSync(dst);
}

async function main() {
  // 1. Seed static investigation artifacts from Temp cache if present
  if (!fs.existsSync(path.join(CACHE, 'ja_TranslateFileList'))) {
    if (!copyTemp('ja_TranslateFileList', 'ja_TranslateFileList')) {
      await downloadTo('translate_data/db_ja/ja_TranslateFileList', 'ja_TranslateFileList');
    }
  }
  copyTemp('all_bundles.json', 'all_bundles.json');
  copyTemp('ui_asset_map.json', 'ui_asset_map.json');
  const md5s = {};
  const sizes = {};
  const listTxt = fs.readFileSync(path.join(CACHE, 'ja_TranslateFileList'), 'utf8');
  for (const line of listTxt.split(/\r?\n/)) {
    const parts = line.trim().split(':');
    if (parts.length === 4) { md5s[parts[0]] = parts[3]; sizes[parts[0]] = Number(parts[2]); }
  }
  for (const f of ['ja_dialoguequery.lua', 'ja_hplayerquery.lua', 'ja_chapterquery.lua', 'ja_textindexquery.lua']) {
    const dst = path.join(CACHE, f);
    let valid = false;
    if (fs.existsSync(dst) && sizes[f]) {
      const buf = fs.readFileSync(dst);
      valid = buf.length === sizes[f];
    }
    if (valid) continue;
    copyTemp(f, f);
    let okNow = false;
    if (fs.existsSync(dst) && sizes[f]) {
      const buf = fs.readFileSync(dst);
      okNow = buf.length === sizes[f];
    }
    if (okNow) continue;
    const url = `${CDN}translate_data/db_ja/${f}?v=${md5s[f] || ''}`;
    const res = await fetchModuleResource(url, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`JA 表下载失败 ${res.status}: ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dst, buf);
    console.log(`[cache] ${f} 下载完成 ${buf.length} 字节`);
  }

  // 2. Table bundles + bundleinfo + icons
  const tableFiles = [
    'db_dialoguequery.ab', 'db_hplayerquery.ab', 'db_chapterquery.ab',
    'db_chaptermissionquery.ab', 'db_textindexquery.ab', 'db_sweetdatingalbumquery.ab',
  ];
  for (const tf of tableFiles) {
    const cacheName = tf;
    const cachePath = path.join(CACHE, cacheName);
    if (fs.existsSync(cachePath)) continue;
    if (copyTemp(`dl/extra__${tf}`, cacheName)) continue;
    await downloadTo(`extra/${tf}`, cacheName);
  }
  if (!fs.existsSync(path.join(CACHE, 'audio_bundleinfo.ab'))) {
    if (!copyTemp('dl/audio__bundleinfo.ab', 'audio_bundleinfo.ab')) {
      await downloadTo('audio/bundleinfo.ab', 'audio_bundleinfo.ab');
    }
  }
  await downloadTo('ui/icon_item_i80.ab', 'icon_item_i80.ab');
  await downloadTo('ui/icon_item_i81.ab', 'icon_item_i81.ab');

  // 3. Build cg-map & probes from authoritative bundle manifest + live checks
  const allBundles = JSON.parse(fs.readFileSync(path.join(CACHE, 'all_bundles.json'), 'utf8'));
  const bundleSet = new Set(allBundles.map(b => String(b[0])));
  const uiAssetMap = JSON.parse(fs.readFileSync(path.join(CACHE, 'ui_asset_map.json'), 'utf8'));
  const cgMap = {};
  for (const [k, v] of Object.entries(uiAssetMap)) {
    if (!k.startsWith('cg/') || k.startsWith('cg/ingame/')) continue;
    const u = k.slice(3);
    const b = String(v);
    cgMap[u] = b.startsWith('ui/') ? b : `ui/${b}`;
  }
  fs.writeFileSync(path.join(CACHE, 'cg-map.json'), JSON.stringify(cgMap), 'utf8');

  const availableSpine = [];
  for (const b of bundleSet) {
    const m = b.match(/^data\/(h\d+)_skeletondata\.ab$/);
    if (m) availableSpine.push(m[1]);
  }
  availableSpine.sort();

  const probesPath = path.join(CACHE, 'probes.json');
  if (fs.existsSync(probesPath)) {
    const probes = JSON.parse(fs.readFileSync(probesPath, 'utf8'));
    console.log(`[probe] 复用已有 probes.json（spine=${(probes.availableSpine || []).length} cg=${(probes.availableCg || []).length} video=${(probes.availableVideos || []).length}）`);
    runSeedBuilder(CACHE, GAME_DIR, ROOT, cgMap);
    return;
  }

  const bundleForCg = (u) => cgMap[u] || `ui/cg_${u}.ab`;
  // Collect candidate CG ids from cgMap and dialogue Background/Video (parsed via a tiny python helper output)
  const pyOut = spawnSync('python', [
    '-X', 'utf8', '-c',
    `import sys, json\nsys.path.insert(0, ${JSON.stringify(path.join(HERE))})\nfrom lparse import LReader, eval_table, to_py\nimport UnityPy\ndef load_t(p):\n    env = UnityPy.load(p)\n    for o in env.objects:\n        if o.type.name == 'TextAsset':\n            raw = o.read().m_Script\n            b = raw.encode('utf-8','surrogateescape') if isinstance(raw,str) else bytes(raw)\n            return to_py(eval_table(LReader(b).func()))\nc = load_t(${JSON.stringify(path.join(CACHE, 'db_dialoguequery.ab'))})\na = load_t(${JSON.stringify(path.join(CACHE, 'db_sweetdatingalbumquery.ab'))})\nbgs = sorted({str(r['Background']) for g in c.values() if isinstance(g,dict) for r in g.values() if isinstance(r,dict) and r.get('Background')})\nvids = sorted({str(r['Video']) for g in c.values() if isinstance(g,dict) for r in g.values() if isinstance(r,dict) and r.get('Video')} | {str(r['Video']) for r in a.values() if isinstance(r,dict) and r.get('Video')})\ncgs = sorted({str(r[k]) for g in c.values() if isinstance(g,dict) for r in g.values() if isinstance(r,dict) for k in ('Background','Video') if r.get(k)})\nprint(json.dumps({'bgs':bgs,'vids':vids,'cgs':cgs}, ensure_ascii=True))`,
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (pyOut.status !== 0) throw new Error(`Python 候选提取失败: ${pyOut.stderr}`);
  const { cgs, vids } = JSON.parse(pyOut.stdout.trim());

  const availableCg = [];
  const cgChecks = [];
  for (const u of cgs) {
    const bundleRel = bundleForCg(u);
    if (bundleSet.has(bundleRel)) {
      availableCg.push(u);
    } else {
      cgChecks.push(u);
    }
  }
  // Live-verify a sample of cg bundles from manifest (and any not in manifest)
  const spotCheck = availableCg.filter((_, i) => i % 25 === 0);
  async function probeStatus(url) {
    try {
      const res = await fetchModuleResource(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(15000) });
      const st = res.status;
      res.body?.cancel().catch(() => {});
      return st;
    } catch { return 0; }
  }
  const spotResults = await Promise.all(spotCheck.map(u => probeStatus(CDN + bundleForCg(u))));
  const badSpot = spotCheck.filter((_, i) => spotResults[i] === 404);
  if (badSpot.length) {
    console.warn('[probe] 404 CG bundle（剔除）:', badSpot);
    for (const b of badSpot) availableCg.splice(availableCg.indexOf(b), 1);
  }

  // Live probe videos
  const availableVideos = [];
  const queue = [...vids];
  const workers = Array.from({ length: 16 }, async () => {
    while (queue.length) {
      const v = queue.shift();
      const st = await probeStatus(`${CDN}video/${v}.mp4`);
      if (st === 200 || st === 206) availableVideos.push(v);
    }
  });
  await Promise.all(workers);
  availableVideos.sort();

  const probes = { availableSpine, availableCg: [...new Set(availableCg)].sort(), availableVideos };
  fs.writeFileSync(probesPath, JSON.stringify(probes, null, 2), 'utf8');
  console.log(`[probe] spine=${availableSpine.length} cg=${probes.availableCg.length} video=${availableVideos.length}/${vids.length}`);
  runSeedBuilder(CACHE, GAME_DIR, ROOT, cgMap);
}

function runSeedBuilder(cacheDir, gameDir, rootDir, cgMap) {
  const py = spawnSync('python', [
    '-X', 'utf8', path.join(HERE, 'seed_builder.py'),
    '--cache', cacheDir, '--out', gameDir,
    '--materialize', path.join(rootDir, 'parsed-data'),
  ], { stdio: 'inherit' });
  if (py.status !== 0) throw new Error(`seed_builder.py 退出码 ${py.status}`);

  const seedPath = path.join(gameDir, 'seed', 'catalog.json.gz');
  const gzRaw = JSON.parse(gunzipSync(fs.readFileSync(seedPath)).toString('utf8'));
  gzRaw.files['metadata/cg-map.json'] = cgMap;
  const reGz = gzipSync(Buffer.from(JSON.stringify(gzRaw), 'utf8'), { level: 9 });
  fs.writeFileSync(seedPath, reGz);
  console.log(`[seed] 完成 seed/catalog.json.gz = ${(reGz.length / 1048576).toFixed(2)} MiB（含 cg-map）`);
}

main().catch(err => { console.error(err); process.exit(1); });
