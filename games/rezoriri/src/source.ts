import fs from 'node:fs';
import path from 'node:path';
import { runPython } from './unity.ts';

export const CDN_ROOT = 'https://rezoriri.funyoursjapan.pink/prod/res/webgl/';
export const RES_ROOT = 'https://rezoriri.funyoursjapan.pink/prod/res/';
export const MANIFEST_URL = `${CDN_ROOT}webgl.bin`;
export const DATA_URL = `${RES_ROOT}Build/WebGL_X.data`;
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export function bundleUrl(name: string): string {
  return `${CDN_ROOT}${encodeURIComponent(name)}.bin`;
}

export function readJsonFile<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function safeName(s: string): string {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function bundleSlug(name: string): string {
  return safeName(name).replace(/\.bin$/i, '');
}

interface ManifestData {
  names: string[];
  hashes: Record<string, string>;
  dependencies: Record<string, string[]>;
  updatedAt?: string;
}

let downloadSeq = 0;
const downloadInflight = new Map<string, Promise<string>>();

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<any>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await fn(cur);
    }
  });
  await Promise.all(workers);
}

function infoOffset(group: string, self: any, key: string): string | number {
  return self.groupInfo(group)?.offsets?.[key] ?? 0;
}

const audioBundleInflight = new Map<string, Promise<any>>();
function ensureAudioBundle(self: any, bundleName: string, clipCacheDir: string, sig: string, bundlePath: string): Promise<any> {
  const marker = path.join(clipCacheDir, '_clips.json');
  const cached = self.audioCacheMeta.get(bundleName);
  if (cached && cached.sig === sig && fs.existsSync(marker)) return Promise.resolve(cached);
  const key = `${bundleName}|${sig}`;
  const existing = audioBundleInflight.get(key);
  if (existing) return existing;
  const task = (async () => {
    const diskMeta = fs.existsSync(marker) ? readJsonFile<any>(marker, null) : null;
    const meta = diskMeta && (!sig || diskMeta.sig === sig) ? diskMeta : await runPython({ op: 'audio_extract_all', bundle: bundlePath, cacheDir: clipCacheDir, sig });
    self.audioCacheMeta.set(bundleName, meta);
    return meta;
  })().finally(() => audioBundleInflight.delete(key));
  audioBundleInflight.set(key, task);
  return task;
}

export class Source {
  root: string;
  fetcher: FetchFn;
  manifest: ManifestData;
  nameSet: Set<string>;
  hashMapFile: string;
  hashMap: Record<string, string>;
  audioCacheMeta = new Map<string, any>();
  resolvers = new Map<string, Promise<any>>();

  constructor(root: string, fetcher: FetchFn) {
    this.root = root;
    this.fetcher = fetcher || ((u, init) => fetch(u, init));
    this.manifest = readJsonFile<ManifestData>(path.join(root, 'metadata/bundles.json'), { names: [], hashes: {}, dependencies: {} });
    this.nameSet = new Set(this.manifest.names || []);
    this.hashMapFile = path.join(root, 'cache/bundle-hashes.json');
    this.hashMap = readJsonFile<Record<string, string>>(this.hashMapFile, {});
  }

  reloadManifest() {
    this.manifest = readJsonFile<ManifestData>(path.join(this.root, 'metadata/bundles.json'), { names: [], hashes: {}, dependencies: {} });
    this.nameSet = new Set(this.manifest.names || []);
  }

  bundleCachePath(name: string): string {
    return path.join(this.root, 'cache/bundles', `${bundleSlug(name)}.bin`);
  }

  private async downloadWithRetry(url: string): Promise<Buffer> {
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await this.fetcher(url, {
          method: 'GET',
          headers: { 'user-agent': USER_AGENT, accept: '*/*' },
          signal: AbortSignal.timeout(240000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 64 || buf.subarray(0, 6).toString('latin1').includes('error')) {
          throw new Error('下载内容不是有效 bundle（可能被 CDN 拦截）');
        }
        return buf;
      } catch (err) {
        lastErr = err;
        if (attempt < 4) await new Promise(r => setTimeout(r, attempt * 1500));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private persistHash(name: string, value: string) {
    this.hashMap[name] = value;
    try {
      const disk = readJsonFile<Record<string, string>>(this.hashMapFile, {});
      const merged = { ...disk, ...this.hashMap };
      writeJsonFile(this.hashMapFile, merged);
      this.hashMap = merged;
    } catch { /* hash map is a cache hint */ }
  }

  ensureBundle(name: string, opts: { force?: boolean } = {}): Promise<string> {
    const key = `${this.root}|${name}|${opts.force ? 'f' : 'c'}`;
    if (downloadInflight.has(key)) return downloadInflight.get(key)!;
    const task = (async () => {
      const file = this.bundleCachePath(name);
      const expectedHash = this.manifest.hashes?.[name] || '';
      if (!opts.force && fs.existsSync(file) && fs.statSync(file).size > 64) {
        if (!expectedHash || !this.hashMap[name] || this.hashMap[name] === expectedHash) {
          this.persistHash(name, expectedHash || `size:${fs.statSync(file).size}`);
          return file;
        }
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.dl.${process.pid}.${++downloadSeq}.${Math.random().toString(36).slice(2, 7)}`;
      const buf = await this.downloadWithRetry(bundleUrl(name));
      fs.writeFileSync(tmp, buf);
      let renamed = false;
      for (let attempt = 1; attempt <= 5 && !renamed; attempt++) {
        try { fs.renameSync(tmp, file); renamed = true; }
        catch (err: any) {
          if (attempt < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) {
            await new Promise(r => setTimeout(r, attempt * 150));
            continue;
          }
          break;
        }
      }
      if (!renamed) {
        // Windows can briefly lock the destination; if a valid bundle already exists there, keep it.
        if (fs.existsSync(file) && fs.statSync(file).size > 64) {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        } else {
          throw new Error(`缓存写入失败：${name}`);
        }
      }
      this.persistHash(name, expectedHash || `size:${buf.length}`);
      return file;
    })().finally(() => downloadInflight.delete(key));
    downloadInflight.set(key, task);
    return task;
  }

  private async extractAudio(bundleName: string, clipName: string, subDir: string): Promise<{ file: string } | null> {
    const bundlePath = await this.ensureBundle(bundleName);
    const sig = this.manifest.hashes?.[bundleName] || String(fs.statSync(bundlePath).size);
    const clipCacheDir = path.join(this.root, 'cache/audio', bundleSlug(bundleName));
    const meta = await ensureAudioBundle(this, bundleName, clipCacheDir, sig, bundlePath);
    const clips: Record<string, { file: string; stem: string }> = meta?.clips || {};
    const key = clipName.toLowerCase();
    const hit = clips[key] || clips[clipName.replace(/\.mp3$/i, '').toLowerCase()];
    if (!hit) return null;
    const outDirAbs = path.join(this.root, 'library/media', subDir);
    fs.mkdirSync(outDirAbs, { recursive: true });
    const targetName = safeName(hit.stem) + path.extname(hit.file);
    const dest = path.join(outDirAbs, targetName);
    if (!fs.existsSync(dest)) {
      const srcFile = path.join(clipCacheDir, hit.file);
      // Hard-link creation is atomic on NTFS; never use a shared .tmp name.
      try { fs.linkSync(srcFile, dest); }
      catch {
        try { fs.copyFileSync(srcFile, dest, fs.constants.COPYFILE_EXCL); }
        catch { /* concurrent writer already produced dest */ }
      }
    }
    return { file: `media/${subDir}/${targetName}` };
  }

  async resolve(kind: string, u: string, opts: { variant?: string } = {}): Promise<any> {
    const variant = opts.variant || '';
    const key = `${kind}|${u}|${variant}`;
    if (this.resolvers.has(key)) return this.resolvers.get(key)!;
    const p = this.doResolve(kind, u, variant).catch(err => { this.resolvers.delete(key); throw err; });
    this.resolvers.set(key, p);
    return p;
  }

  private async doResolve(kind: string, u: string, variant: string): Promise<any> {
    if (!u && kind !== 'icon') throw new Error('缺少资源标识。');
    if (kind === 'portrait' || kind === 'actor') return this.resolvePortrait(u, variant);
    if (kind === 'icon') return this.resolveIcon(u);
    if (kind === 'bg' || kind === 'cg' || kind === 'ev' || kind === 'sprite') return this.resolveBg(u);
    if (kind === 'spine') return this.resolveSpine(u);
    if (kind === 'cgicon') return this.resolveCgicon(u);
    if (kind === 'voice') return this.resolveVoice(u);
    if (kind === 'bgv') return this.resolveBgv(u);
    if (kind === 'bgm') return this.resolveBgm(u);
    if (kind === 'se' || kind === 'sound') return this.resolveSe(u);
    throw new Error(`不支持的资源类型：${kind}`);
  }

  groupInfo(group: string): any {
    const data = readJsonFile<any>(path.join(this.root, 'metadata/groups.json'), { groups: {} });
    return data.groups?.[group] || null;
  }

  private async resolvePortrait(group: string, face: string): Promise<any> {
    const info = this.groupInfo(group);
    const picId = String(info?.picId || group);
    const candidates = [`assets-bundles-hero-pic-${picId}`, `assets-bundles-hero-pic-${group}`];
    const bundleName = candidates.find(n => this.nameSet.has(n)) || candidates[0];
    const bundlePath = await this.ensureBundle(bundleName);
    const st = fs.statSync(bundlePath);
    const hash = this.manifest.hashes?.[bundleName] || `${st.size}:${st.mtimeMs}`;

    const metaFile = path.join(this.root, 'metadata/portrait-cache', `${safeName(group)}.json`);
    let meta = readJsonFile<any>(metaFile, null);
    const validCache = meta && meta.hash === hash && meta.faces && Object.values(meta.faces).every((f: any) =>
      f?.file && fs.existsSync(path.join(this.root, 'library', f.file)));

    if (!validCache) {
      const relPrefix = `media/portrait/g${safeName(group)}`;
      const outDir = path.join(this.root, 'library', relPrefix);
      const result = await runPython({
        op: 'portrait', bundle: bundlePath, picId, outDir, relPrefix,
        offsets: info?.offsets || {}, picOrder: info?.picOrder || '',
      }, { pool: false });
      meta = { hash, ...result };
      writeJsonFile(metaFile, meta);
    }

    const faces: Record<string, { file: string; width: number; height: number; ox: number; oy: number }> = meta.faces || {};
    const faceNames = Object.keys(faces);
    if (!faceNames.length) throw new Error(`角色 ${group} 立绘无可用差分。`);
    let chosen = faceNames[0];
    if (faces['face01']) chosen = 'face01';
    if (faces[face]) chosen = face;
    const f = faces[chosen];
    return {
      kind: 'portrait',
      file: f.file,
      width: f.width,
      height: f.height,
      ox: f.ox,
      oy: f.oy,
      anchorX: 800,
      anchorY: 900,
      face: chosen,
      faces,
      group,
    };
  }

  iconBundleCandidates(group: string): string[] {
    const n = parseInt(group, 10);
    const list: Array<{ lo: number; hi: number; name: string }> = [];
    for (const name of this.nameSet) {
      const m = /^assets-bundles-hero-pic-u(\d+)-(\d+)$/.exec(name);
      if (m) list.push({ lo: Number(m[1]), hi: Number(m[2]), name });
    }
    list.sort((a, b) => (a.hi - a.lo) - (b.hi - b.lo));
    const matches = Number.isFinite(n) ? list.filter(x => n >= x.lo && n <= x.hi) : [];
    return matches.map(x => x.name);
  }

  private async resolveIcon(group: string): Promise<any> {
    const cleanGroup = String(group || '').trim();
    if (!cleanGroup) throw new Error('缺少角色编号。');
    const relFile = `media/icon/${safeName(cleanGroup)}.png`;
    const abs = path.join(this.root, 'library', relFile);
    if (fs.existsSync(abs) && fs.statSync(abs).size > 100) return { file: relFile };

    for (const bundleName of this.iconBundleCandidates(cleanGroup)) {
      const bundlePath = await this.ensureBundle(bundleName);
      const res = await runPython({
        op: 'icon', bundle: bundlePath, name: cleanGroup, out: abs, relFile, fallbackLargest: false,
      });
      if (res?.ok && res.sprite && (res.sprite.toLowerCase() === cleanGroup.toLowerCase() || res.sprite.toLowerCase().startsWith(`${cleanGroup.toLowerCase()}_a`))) {
        return { file: res.file, width: res.width, height: res.height };
      }
      try { if (fs.existsSync(abs)) fs.unlinkSync(abs); } catch { /* ignore */ }
    }
    // Fallback: head-crop from standing portrait face01 so a real local square icon always exists.
    const p = await this.resolvePortrait(cleanGroup, 'face01');
    const faceX = Number(infoOffset(cleanGroup, this, 'face_x') || 0);
    const faceY = Number(infoOffset(cleanGroup, this, 'face_y') || 0);
    const cx = 800 + faceX - Number(p.ox || 0);
    const cy = 900 + faceY - Number(p.oy || 0);
    try {
      const r = await runPython({ op: 'icon-crop', src: path.join(this.root, 'library', p.file), out: abs, relFile, cx, cy }, { pool: false });
      if (r?.file) return { ...r, fallback: 'portrait' };
    } catch { /* fall through to portrait path */ }
    return { file: p.file, fallback: 'portrait' };
  }

  bgBundleAndSprite(u: string): { bundle: string; sprite: string } {
    let p = String(u || '').trim().replace(/\\/g, '/');
    p = p.replace(/^Assets\/Bundles\/BACKGROUND\//i, '').replace(/^Assets\//i, '').replace(/\.png$/i, '');
    const parts = p.split('/').filter(Boolean);
    if (parts[0]?.toLowerCase() === 'dialogbackground' && parts.length >= 2) {
      const folder = parts[1];
      const sprite = parts[2] || parts[1];
      return { bundle: `assets-bundles-background-dialogbackground-${folder.toLowerCase()}`, sprite };
    }
    if (parts[0]?.toLowerCase() === 'cg' && parts.length >= 2) {
      const id = parts[1];
      return { bundle: `assets-bundles-background-cg-${id.toLowerCase()}`, sprite: parts[2] || id };
    }
    // Generic fallback: find background bundle matching first or last segment.
    const last = (parts[parts.length - 1] || p).toLowerCase();
    const first = (parts[0] || '').toLowerCase();
    const found = [...this.nameSet].find(n =>
      n.startsWith('assets-bundles-background-') && (n.includes(last) || (first && n.endsWith(first))));
    return { bundle: found || `assets-bundles-background-${last}`, sprite: parts[parts.length - 1] || last };
  }

  private async resolveBg(u: string): Promise<any> {
    const { bundle, sprite } = this.bgBundleAndSprite(u);
    const relDir = `media/bg/${bundleSlug(bundle)}`;
    const base = safeName(sprite);
    for (const ext of ['.png']) {
      const rel = `${relDir}/${base}${ext}`;
      const abs = path.join(this.root, 'library', rel);
      if (fs.existsSync(abs) && fs.statSync(abs).size > 100) return { kind: 'image', file: rel };
    }
    const bundlePath = await this.ensureBundle(bundle);
    const out = path.join(this.root, 'library', relDir, base + '.png');
    const res = await runPython({
      op: 'sprites', bundle: bundlePath,
      items: [{ name: sprite, out, relFile: `${relDir}/${base}.png`, fallbackLargest: true }],
    });
    const item = res?.results?.[0];
    if (!item?.ok) throw new Error(`未在 ${bundle} 中找到背景 ${sprite}`);
    return { kind: 'image', file: item.file, width: item.width, height: item.height };
  }

  private async resolveCgicon(cgId: string): Promise<any> {
    const cleanId = String(cgId || '').trim();
    if (!cleanId) throw new Error('缺少 HCG 图标编号。');
    const relFile = `media/cgicon/${safeName(cleanId)}.png`;
    const abs = path.join(this.root, 'library', relFile);
    if (fs.existsSync(abs) && fs.statSync(abs).size > 100) return { kind: 'image', file: relFile };
    const bundles = [...this.nameSet].filter(n => n.startsWith('assets-bundles-icon-hcgicon-')).sort();
    for (const bundleName of bundles) {
      const bundlePath = await this.ensureBundle(bundleName);
      const res = await runPython({
        op: 'sprites', bundle: bundlePath,
        items: [{ name: cleanId, out: abs, relFile, fallbackLargest: false }],
      });
      if (res?.results?.[0]?.ok) return { kind: 'image', file: res.results[0].file, width: res.results[0].width, height: res.results[0].height };
    }
    throw new Error(`未找到动态 CG ${cleanId} 的图标。`);
  }

  private async resolveSpine(cgId: string): Promise<any> {
    const cleanId = String(cgId || '').trim();
    const cacheMetaFile = path.join(this.root, 'metadata/spine-cache', `${safeName(cleanId)}.json`);
    const cached = readJsonFile<any>(cacheMetaFile, null);
    if (cached?.found && cached.skel && cached.atlas
      && fs.existsSync(path.join(this.root, 'library', cached.skel))
      && fs.existsSync(path.join(this.root, 'library', cached.atlas))) {
      return { kind: 'spine', skel: cached.skel, atlas: cached.atlas };
    }

    const tried = new Set<string>();
    const queue: string[] = [`assets-bundles-hcg-${cleanId}`];
    const visitedBundles = new Set<string>();
    let hops = 0;
    while (queue.length && hops < 6) {
      const bundleName = queue.shift()!;
      if (visitedBundles.has(bundleName)) continue;
      visitedBundles.add(bundleName);
      if (!this.nameSet.has(bundleName)) continue;
      const bundlePath = await this.ensureBundle(bundleName);
      hops++;
      const result = await runPython({
        op: 'spine', bundle: bundlePath, key: safeName(cleanId), outDir: path.join(this.root, 'library/media/spine'), relPrefix: 'media/spine',
      });
      if (result?.found) {
        writeJsonFile(cacheMetaFile, { found: true, skel: result.skel, atlas: result.atlas, bundle: bundleName });
        return { kind: 'spine', skel: result.skel, atlas: result.atlas };
      }
      for (const dep of result?.dependencies || []) {
        if (tried.has(dep)) continue;
        if (/material|shader|mat$/.test(dep)) continue;
        if (!this.nameSet.has(dep)) continue;
        if (/hero-spinepic|hero-ani|hcg/.test(dep)) { tried.add(dep); queue.push(dep); }
      }
    }
    // Explicit hero-spinepic fallback for 4-digit IDs
    const spName = `assets-bundles-hero-spinepic-${cleanId}`;
    if (!visitedBundles.has(spName) && this.nameSet.has(spName)) {
      const bundlePath = await this.ensureBundle(spName);
      const result = await runPython({
        op: 'spine', bundle: bundlePath, key: safeName(cleanId), outDir: path.join(this.root, 'library/media/spine'), relPrefix: 'media/spine',
      });
      if (result?.found) {
        writeJsonFile(cacheMetaFile, { found: true, skel: result.skel, atlas: result.atlas, bundle: spName });
        return { kind: 'spine', skel: result.skel, atlas: result.atlas };
      }
    }
    throw new Error(`未找到动态 CG ${cleanId} 的 Spine 骨骼资源。`);
  }

  private findVoiceBundle(grp: string, prefix: string): string | null {
    const exact = `${prefix}${grp}`;
    if (this.nameSet.has(exact)) return exact;
    const matches = [...this.nameSet].filter(n => n.startsWith(exact)).sort((a, b) => a.length - b.length);
    return matches[0] || null;
  }

  private async resolveVoice(u: string): Promise<{ file: string }> {
    const clean = String(u || '').trim().replace(/^Assets\/DialogVoice\//i, '').replace(/\.mp3$/i, '');
    const parts = clean.split('/').filter(Boolean);
    if (!parts.length) throw new Error('空的语音路径。');
    const grp = parts[0];
    const stem = parts[parts.length - 1];
    const bundleName = this.findVoiceBundle(grp, 'assets-dialogvoice-');
    if (!bundleName) throw new Error(`未找到语音 bundle：${grp}`);
    const r = await this.extractAudio(bundleName, stem, 'voice');
    if (!r) throw new Error(`语音 bundle 中未找到片段：${u}`);
    return r;
  }

  private async resolveBgv(u: string): Promise<{ file: string }> {
    const clean = String(u || '').trim().replace(/^Assets\/Bundles\/VOICE\//i, '').replace(/\.mp3$/i, '');
    const parts = clean.split('/').filter(Boolean);
    if (parts.length < 2) throw new Error(`背景语音路径格式不正确：${u}`);
    const grp = parts[0];
    const stem = parts[parts.length - 1];
    const bundleName = this.findVoiceBundle(grp, 'assets-bundles-voice-')
      || this.findVoiceBundle(grp, 'assets-dialogvoice-');
    if (!bundleName) throw new Error(`未找到背景语音 bundle：${grp}`);
    const r = await this.extractAudio(bundleName, stem, 'voice/bgv');
    if (!r) throw new Error(`背景语音 bundle 中未找到片段：${u}`);
    return r;
  }

  private async resolveBgm(u: string): Promise<{ file: string }> {
    const name = String(u || '').trim().replace(/^Assets\/Bundles\/BGM\//i, '').replace(/\.mp3$/i, '');
    let bundleName = `assets-bundles-bgm-${name.toLowerCase()}-mp3`;
    if (!this.nameSet.has(bundleName)) {
      const norm = name.toLowerCase().replace(/[_\s]/g, '');
      bundleName = [...this.nameSet].find(n =>
        n.startsWith('assets-bundles-bgm-') && n.slice(0, -4).replace(/[_\s]/g, '').endsWith(norm)) || bundleName;
    }
    const r = await this.extractAudio(bundleName, name, 'bgm');
    if (!r) throw new Error(`BGM 中未找到曲目：${name}`);
    return r;
  }

  private async resolveSe(u: string): Promise<{ file: string }> {
    let p = String(u || '').trim().replace(/\\/g, '/').replace(/^Assets\//i, '').replace(/\.mp3$/i, '');
    if (p.toLowerCase().startsWith('dialogvoice/')) {
      return this.resolveVoice(p.slice('dialogvoice/'.length));
    }
    const parts = p.split('/').filter(Boolean);
    const stem = parts[parts.length - 1] || p;
    const bundleName = `assets-${p.toLowerCase().replace(/\//g, '-')}-mp3`;
    const r = await this.extractAudio(bundleName, stem, 'se');
    if (!r) throw new Error(`SE 中未找到音效：${u}`);
    return r;
  }
}

const sources = new Map<string, Source>();
export function getSource(root: string, fetcher: FetchFn): Source {
  const existing = sources.get(root);
  if (existing) {
    existing.fetcher = fetcher || existing.fetcher;
    existing.reloadManifest();
    return existing;
  }
  const s = new Source(root, fetcher);
  sources.set(root, s);
  return s;
}

export { mapLimit };
