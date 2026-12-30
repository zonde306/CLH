import fs from 'node:fs';
import path from 'node:path';
import { runPython } from './unity.ts';

export const CDN_ROOT = 'https://patch-ps8.funyoursjapan.pink/res_release/webgl/';
export const RES_ROOT = 'https://patch-ps8.funyoursjapan.pink/res_release/';
export const MANIFEST_URL = `${CDN_ROOT}webgl.bin`;
export const DATA_URL = `${RES_ROOT}1278/webgl.data`;
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export function bundleUrl(name: string): string {
  return `${CDN_ROOT}${name}.bin`;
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

export async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<unknown>): Promise<void> {
  let idx = 0;
  const total = items.length;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, total || 1)) }, async () => {
    while (idx < total) {
      const cur = idx++;
      await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
}

interface ManifestData {
  names: string[];
  hashes: Record<string, string>;
  dependencies: Record<string, string[]>;
  updatedAt?: string;
}

let downloadSeq = 0;
const downloadInflight = new Map<string, Promise<string>>();
const audioBundleInflight = new Map<string, Promise<any>>();

function linkOrCopy(srcFile: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
  try { fs.linkSync(srcFile, dest); }
  catch {
    try { fs.copyFileSync(srcFile, dest, fs.constants.COPYFILE_EXCL); } catch { /* concurrent writer */ }
  }
}

const AUDIO_MIME: Record<string, string> = { '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };

export class Source {
  root: string;
  fetcher: FetchFn;
  manifest: ManifestData;
  nameSet: Set<string>;
  hashMapFile: string;
  hashMap: Record<string, string>;
  audioCacheMeta = new Map<string, any>();
  resolvers = new Map<string, Promise<any>>();
  private indexesBuilt = false;
  private seBundleById = new Map<string, string>();
  private spineAnimsCache: Record<string, { animations?: string[] }> | null = null;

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
    this.indexesBuilt = false;
  }

  private buildIndexes() {
    if (this.indexesBuilt) return;
    this.seBundleById.clear();
    for (const n of this.nameSet) {
      if (!n.startsWith('assets-bundles-sound-dialog-')) continue;
      const m = n.match(/^assets-bundles-sound-dialog-(.+)-(?:mp3|ogg)$/i);
      if (m) this.seBundleById.set(m[1].toLowerCase(), n);
    }
    this.indexesBuilt = true;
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
        if (buf.length < 64 || !buf.subarray(0, 7).toString('latin1').includes('UnityFS')) {
          throw new Error(`下载内容不是有效 UnityFS bundle（前字节 ${buf.subarray(0, 8).toString('hex')}）`);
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
    } catch { /* cache hint */ }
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

  groupInfo(group: string): any {
    const data = readJsonFile<any>(path.join(this.root, 'metadata/groups.json'), { groups: {} });
    return data.groups?.[group] || null;
  }

  private ensureAudioBundle(bundleName: string, bundlePath: string): Promise<any> {
    const clipCacheDir = path.join(this.root, 'cache/audio', bundleSlug(bundleName));
    const marker = path.join(clipCacheDir, '_clips.json');
    const sig = this.manifest.hashes?.[bundleName] || String(fs.existsSync(bundlePath) ? fs.statSync(bundlePath).size : 0);
    const cached = this.audioCacheMeta.get(bundleName);
    if (cached && cached.sig === sig && fs.existsSync(marker)) return Promise.resolve(cached);
    const key = `${bundleName}|${sig}`;
    if (audioBundleInflight.has(key)) return audioBundleInflight.get(key)!;
    const task = (async () => {
      const diskMeta = fs.existsSync(marker) ? readJsonFile<any>(marker, null) : null;
      const meta = diskMeta && diskMeta.sig === sig && diskMeta.clips
        ? diskMeta
        : await runPython({ op: 'audio_extract_all', bundle: bundlePath, cacheDir: clipCacheDir, sig });
      this.audioCacheMeta.set(bundleName, meta);
      return meta;
    })().finally(() => audioBundleInflight.delete(key));
    audioBundleInflight.set(key, task);
    return task;
  }

  private async extractAudio(bundleName: string, clipName: string, subDir: string, fallbackFirst = false): Promise<{ file: string; mime: string }> {
    const bundlePath = await this.ensureBundle(bundleName);
    const meta = await this.ensureAudioBundle(bundleName, bundlePath);
    const clips: Record<string, { file: string; stem: string }> = meta?.clips || {};
    const cleanClip = String(clipName || '').replace(/\.(m4a|mp3|ogg|wav)$/i, '').toLowerCase();
    let hit = clips[cleanClip];
    if (!hit) {
      const foundKey = Object.keys(clips).find(k => k.replace(/\.(m4a|mp3|ogg|wav)$/i, '').toLowerCase() === cleanClip);
      if (foundKey) hit = clips[foundKey];
    }
    if (!hit && fallbackFirst) hit = Object.values(clips)[0];
    if (!hit) throw new Error(`语音包 ${bundleName} 内未找到音频剪辑 ${clipName}`);
    const clipCacheDir = path.join(this.root, 'cache/audio', bundleSlug(bundleName));
    const srcFile = path.join(clipCacheDir, hit.file);
    const ext = (path.extname(hit.file) || '.m4a').toLowerCase();
    const targetName = safeName(hit.stem) + ext;
    const dest = path.join(this.root, 'library/media', subDir, targetName);
    linkOrCopy(srcFile, dest);
    return { file: `media/${subDir}/${targetName}`, mime: AUDIO_MIME[ext] || 'audio/mp4' };
  }

  private spineAnimations(spineKey: string): string[] {
    if (!this.spineAnimsCache) {
      this.spineAnimsCache = readJsonFile<Record<string, { animations?: string[] }>>(path.join(this.root, 'metadata/spine-models.json'), {});
    }
    return this.spineAnimsCache[spineKey]?.animations || [];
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
    if (!u) throw new Error('缺少资源标识。');
    if (kind === 'portrait' || kind === 'actor' || kind === 'stand') return this.resolvePortrait(u);
    if (kind === 'icon') {
      const r = await this.resolvePortrait(u);
      return { file: r.iconFile };
    }
    if (kind === 'bg' || kind === 'background') return this.resolveBg(u, variant);
    if (kind === 'cg' || kind === 'ev') return this.resolveCg(u, variant);
    if (kind === 'spine') return this.resolveSpine(u);
    if (kind === 'voice' || kind === 'bgv') return this.resolveVoice(u, variant);
    if (kind === 'bgm') return this.resolveBgm(u);
    if (kind === 'se' || kind === 'sound') return this.resolveSe(u);
    throw new Error(`不支持的资源类型：${kind}`);
  }

  private async resolvePortrait(groupOrPic: string): Promise<any> {
    const info = this.groupInfo(groupOrPic);
    const gid = String(info?.id || groupOrPic);
    const picId = String(info?.picId || groupOrPic);
    const subDir = `stands/${safeName(gid)}`;
    const metaPath = path.join(this.root, 'library/media', subDir, 'meta.json');
    const cached = readJsonFile<any>(metaPath, null);
    if (cached?.ok && cached.defaultFile && fs.existsSync(path.join(this.root, 'library', cached.defaultFile)) && fs.existsSync(path.join(this.root, 'library', cached.bodyFile))) {
      const emotions = info?.emotions || {};
      return { ...cached, file: cached.defaultFile, kind: 'stand', group: gid, picId, emotions: Object.keys(emotions).length ? emotions : (cached.emotions || {}) };
    }
    const candidates = [`assets-bundles-merc-pic-${picId}`, `assets-bundles-merc-pic-${groupOrPic}`, `assets-bundles-merc-pic-${gid}`];
    const bundleName = candidates.find(n => this.nameSet.has(n)) || candidates[0];
    const bundlePath = await this.ensureBundle(bundleName);
    const outDir = path.join(this.root, 'library/media', subDir);
    const emotions = info?.emotions || {};
    const defaultFace = info?.defaultFace || emotions['通常'] || '01';
    const res = await runPython({
      op: 'stand', bundle: bundlePath, outDir,
      relPrefix: `media/${subDir}`,
      fx: Number(info?.fx || 0), fy: Number(info?.fy || 0),
      defaultFace,
    });
    if (!res?.ok || !res.defaultFile) throw new Error(`立绘 ${gid}（${picId}）导出失败`);
    return { ...res, file: res.defaultFile, kind: 'stand', group: gid, picId, emotions };
  }

  private async resolveBg(tag: string, pack: string): Promise<any> {
    let p = pack || tag.replace(/_[^_]+_[^_]+$/, '');
    const candidates = [
      `assets-bundles-background-bg-${p}`,
      `assets-bundles-background-bg-${tag}`,
    ].filter(n => this.nameSet.has(n));
    if (!candidates.length) {
      // Try deriving shorter pack prefixes (e.g. trailing variant number)
      p = tag.replace(/_([^_]+)$/, '');
      const alt = `assets-bundles-background-bg-${p}`;
      if (this.nameSet.has(alt)) candidates.push(alt);
    }
    const bundleName = candidates[0] || `assets-bundles-background-bg-${pack || p}`;
    const bundlePath = await this.ensureBundle(bundleName);
    const fname = `${safeName(tag)}.webp`;
    const relFile = `media/bg/${fname}`;
    if (fs.existsSync(path.join(this.root, 'library', relFile))) return { file: relFile };
    const res = await runPython({
      op: 'sprites', bundle: bundlePath,
      items: [{ name: tag, out: path.join(this.root, 'library', relFile), relFile, fallbackLargest: true }],
    });
    const item = res?.results?.[0];
    if (!item?.ok) throw new Error(`背景 ${tag} 在 ${bundleName} 中未找到`);
    return { file: item.file, width: item.width, height: item.height };
  }

  private async resolveCg(tag: string, pack: string): Promise<any> {
    const cgPack = pack || String(tag).slice(0, 4);
    const candidates = [
      `assets-bundles-background-hcg-${cgPack}`,
      `assets-bundles-background-hcg-${cgPack.toLowerCase()}`,
      `assets-bundles-background-bg-${cgPack}`,
    ].filter(n => this.nameSet.has(n));
    const bundleName = candidates[0] || `assets-bundles-background-hcg-${cgPack}`;
    const bundlePath = await this.ensureBundle(bundleName);
    const fname = `${safeName(tag)}.webp`;
    const relFile = `media/cg/${fname}`;
    if (fs.existsSync(path.join(this.root, 'library', relFile))) return { file: relFile };
    const res = await runPython({
      op: 'sprites', bundle: bundlePath,
      items: [{ name: tag, out: path.join(this.root, 'library', relFile), relFile, fallbackLargest: true }],
    });
    const item = res?.results?.[0];
    if (!item?.ok) throw new Error(`CG ${tag} 在 ${bundleName} 中未找到`);
    return { file: item.file, width: item.width, height: item.height };
  }

  private async resolveSpine(key: string): Promise<any> {
    let u = String(key || '').trim();
    if (u.startsWith('hcg:')) u = u.slice(4);
    const isStandSpine = u.startsWith('sp:');
    const id = isStandSpine ? u.slice(3) : u;
    const bundleName = isStandSpine
      ? `assets-bundles-merc-spinepic-${id}`
      : `assets-bundles-hcg-${id.toLowerCase()}`;
    const bundlePath = await this.ensureBundle(bundleName);
    const folder = safeName(isStandSpine ? `sp-${id}` : `hcg-${id.toLowerCase()}`);
    const modelJson = path.join(this.root, 'library/media/spine', folder, 'model.json');
    const cachedModel = readJsonFile<any>(modelJson, null);
    if (cachedModel?.skel && cachedModel?.atlas && fs.existsSync(path.join(this.root, 'library', cachedModel.skel)) && fs.existsSync(path.join(this.root, 'library', cachedModel.atlas))) {
      return cachedModel;
    }
    const res = await runPython({
      op: 'spine', bundle: bundlePath,
      outDir: path.join(this.root, 'library/media/spine'),
      key: folder, relPrefix: 'media/spine',
    });
    if (!res?.found) throw new Error(`Spine 模型 ${u}（${bundleName}）导出失败：${res?.error || '未找到 skel/atlas'}`);
    const animations = res.animations?.length ? res.animations : this.spineAnimations(u.startsWith('sp:') ? `sp:${id}` : id);
    const full = { ...res, animations, key: u, modelKind: isStandSpine ? 'standspine' : 'hcg' };
    writeJsonFile(modelJson, full);
    return full;
  }

  private async resolveVoice(tag: string, voicePack: string): Promise<any> {
    let pack = String(voicePack || '').trim();
    let clip = String(tag || '').trim();
    if (tag.includes('/')) {
      const idx = tag.indexOf('/');
      pack = tag.slice(0, idx).trim();
      clip = tag.slice(idx + 1).trim();
    }
    if (!pack) pack = 'K0001';
    const candidates = [
      `assets-bundles-voice-${pack.toLowerCase()}`,
      `assets-bundles-voice-${pack.toLowerCase().replace(/_h$/, '')}`,
    ].filter(n => this.nameSet.has(n));
    const bundleNames = candidates.length ? candidates : [`assets-bundles-voice-${pack.toLowerCase()}`];
    let lastErr: unknown = null;
    for (const bundleName of bundleNames) {
      const subDir = `voice/${safeName(bundleName.replace(/^assets-bundles-voice-/, ''))}`;
      try { return await this.extractAudio(bundleName, clip, subDir, false); }
      catch (err) { lastErr = err; }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`语音 ${tag} 拉取失败`);
  }

  private async resolveBgm(tag: string): Promise<any> {
    const base = String(tag || '').split('#')[0].trim().toLowerCase();
    const candidates = [
      `assets-bundles-bgm-${base}-mp3`,
      `assets-bundles-bgm-${base}`,
    ].filter(n => this.nameSet.has(n));
    const bundleName = candidates[0] || `assets-bundles-bgm-${base}-mp3`;
    return this.extractAudio(bundleName, base, 'bgm', true);
  }

  private async resolveSe(tag: string): Promise<any> {
    this.buildIndexes();
    const base = String(tag || '').split('#')[0].trim().toLowerCase();
    const mapped = this.seBundleById.get(base);
    const candidates = [
      mapped || '',
      `assets-bundles-sound-dialog-${base}-mp3`,
      `assets-bundles-sound-dialog-${base}-ogg`,
    ].filter(n => n && this.nameSet.has(n));
    const bundleName = candidates[0] || `assets-bundles-sound-dialog-${base}-mp3`;
    return this.extractAudio(bundleName, base, 'se', true);
  }
}

const globalCache = new Map<string, Source>();

export function getSource(root: string, fetcher: FetchFn): Source {
  const key = `${root}`;
  const cached = globalCache.get(key);
  if (cached) {
    if (fetcher) cached.fetcher = fetcher;
    return cached;
  }
  const created = new Source(root, fetcher);
  globalCache.set(key, created);
  return created;
}
