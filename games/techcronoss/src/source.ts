import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { runUnity } from './unity.ts';

export const sha = (text: string, len = 32) => createHash('sha256').update(text).digest('hex').slice(0, len);
export const safeName = (s: string) => String(s || '').replace(/[^A-Za-z0-9_.-]/g, '_');

export function writeAtomic(file: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, file); } catch { fs.writeFileSync(file, data); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

export function readJsonFile<T = any>(file: string, fallback: T | null = null): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonFile(file: string, data: any) {
  writeAtomic(file, JSON.stringify(data));
}

const inflight = new Map<string, Promise<string>>();
const bankQueues = new Map<string, Promise<unknown>>();

function hasMagic(file: string, kind: 'unity' | 'any'): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(8);
    const n = fs.readSync(fd, head, 0, 8, 0);
    fs.closeSync(fd);
    if (n < 4) return false;
    const magic = head.subarray(0, 4).toString('latin1');
    if (kind === 'any') return magic === 'Unity' || magic === '@UTF' || magic === 'CRID';
    return head.subarray(0, 4).toString('latin1') === 'Unit';
  } catch { return false; }
}

/** Download a ServerData bundle/raw asset into cache/bundles/<hash>.bundle. */
export async function ensureBundle(root: string, url: string, fetchResource: any, kind: 'unity' | 'any' = 'unity'): Promise<string> {
  if (!url || !/^https:\/\//.test(url)) throw new Error('资源 bundle 地址无效。');
  const file = path.join(root, 'cache/bundles', `${sha(url, 32)}.bundle`);
  if (fs.existsSync(file) && fs.statSync(file).size > 64 && hasMagic(file, kind)) return file;
  const key = `${kind}:${url}`;
  if (inflight.has(key)) return inflight.get(key)!;
  const promise = (async () => {
    let lastError: any = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetchResource(url, { signal: AbortSignal.timeout(300000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const magic = buf.subarray(0, 4).toString('latin1');
        const ok = kind === 'any' ? ['Unit', '@UTF', 'CRID'].includes(magic) : magic === 'Unit';
        if (buf.length < 32 || !ok) throw new Error(`返回内容不是预期资源格式（${magic}，${buf.length}B）`);
        writeAtomic(file, buf);
        return file;
      } catch (err) {
        lastError = err;
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    throw new Error(`资源 bundle 下载失败（${url.split('/').pop()}）：${lastError?.message || lastError}`);
  })().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

export interface SoundRow { path: string; cue: string; type: string; comment: string; url: string; }

export class TechCronossSource {
  root: string;
  fetchResource: any;
  keysCache: Record<string, string[]> | null = null;
  soundsCache: Record<string, [string, string, string, string, string?]> | null = null;
  moviesCache: Record<string, string> | null = null;
  urlCachePath: string;
  urlCache: Record<string, string>;
  urlCacheDirty = false;
  resolving = new Map<string, Promise<any>>();

  constructor(root: string, fetchResource: any) {
    this.root = root;
    this.fetchResource = fetchResource || globalThis.fetch;
    this.urlCachePath = path.join(root, 'metadata/url-cache.json');
    this.urlCache = readJsonFile(this.urlCachePath, {}) || {};
  }

  get keys(): Record<string, string[]> {
    if (!this.keysCache) {
      this.keysCache = readJsonFile(path.join(this.root, 'metadata/keys.json'), {}) || {};
    }
    return this.keysCache!;
  }

  get sounds(): Record<string, [string, string, string, string, string?]> {
    if (!this.soundsCache) {
      this.soundsCache = readJsonFile(path.join(this.root, 'metadata/sounds.json'), {}) || {};
    }
    return this.soundsCache!;
  }

  soundRow(tag: string): SoundRow | null {
    const t = this.sounds[tag];
    if (!t) return null;
    return { path: t[0], cue: t[1], type: t[2], comment: t[3] || '', url: t[4] || '' };
  }

  get movies(): Record<string, string> {
    if (!this.moviesCache) {
      this.moviesCache = readJsonFile(path.join(this.root, 'metadata/movies.json'), {}) || {};
    }
    return this.moviesCache;
  }

  reloadMetadata() {
    this.keysCache = null;
    this.soundsCache = null;
    this.moviesCache = null;
  }

  saveUrlCache() {
    if (!this.urlCacheDirty) return;
    this.urlCacheDirty = false;
    writeJsonFile(this.urlCachePath, this.urlCache);
  }

  orderedUrls(cacheKey: string, urls: string[]): string[] {
    const clean = [...new Set((urls || []).filter(u => typeof u === 'string' && u.startsWith('http') && u.endsWith('.bundle')))];
    const cached = this.urlCache[cacheKey];
    if (cached && clean.includes(cached)) return [cached, ...clean.filter(u => u !== cached)];
    return clean;
  }

  private rememberUrl(key: string, url: string) {
    if (this.urlCache[key] !== url) {
      this.urlCache[key] = url;
      this.urlCacheDirty = true;
      this.saveUrlCache();
    }
  }

  private libDir(rel: string): string {
    return path.join(this.root, 'library', rel);
  }

  private findExistingPng(dir: string): string | null {
    if (!fs.existsSync(dir)) return null;
    try {
      const f = fs.readdirSync(dir).find(n => n.endsWith('.png'));
      return f || null;
    } catch { return null; }
  }

  resolve(kind: string, u: string): Promise<any> {
    const k = `${kind}:${u}`;
    if (this.resolving.has(k)) return this.resolving.get(k)!;
    let p: Promise<any>;
    if (kind === 'voice' || kind === 'bgm' || kind === 'se') {
      const prev = bankQueues.get(u) || Promise.resolve();
      p = prev.then(() => this.resolveInner(kind, u), () => this.resolveInner(kind, u));
      bankQueues.set(u, p.catch(() => {}));
    } else {
      p = this.resolveInner(kind, u);
    }
    p = p.finally(() => this.resolving.delete(k));
    this.resolving.set(k, p);
    return p;
  }

  private async resolveInner(kind: string, u: string): Promise<any> {
    if (kind === 'voice' || kind === 'bgm' || kind === 'se') return this.resolveSound(u);
    if (kind === 'bg' || kind === 'ev') return this.resolveImage(u, 'bg' === kind ? 'bg' : 'ev');
    if (kind === 'icon') return this.resolveIcon(u);
    if (kind === 'spine') return this.resolveSpine(u);
    if (kind === 'movie') return this.resolveMovie(u);
    throw new Error(`不支持的资源类型：${kind}`);
  }

  private async resolveSound(tag: string): Promise<any> {
    const row = this.soundRow(tag);
    if (!row) throw new Error(`声音 tag 不在索引中：${tag}`);
    const bankName = row.path.split('/').pop() || row.cue;
    const dirRel = `media/acb/${safeName(bankName)}`;
    const outDir = this.libDir(dirRel);
    const readMap = (): Record<string, string> | null => {
      const m = readJsonFile<Record<string, string>>(path.join(outDir, '_map.json'), null);
      return m && m[row.cue] && fs.existsSync(path.join(outDir, m[row.cue])) ? m : null;
    };
    const map = readMap();
    if (map) return { file: `${dirRel}/${map[row.cue]}`, bank: bankName, duration: null };

    const tryAcbFile = async (file: string, label: string) => {
      const res = await runUnity(this.root, { op: 'acb-bank', files: [file], bankName, cues: [row.cue], outDir }, 300000);
      if (res?.found && res.map?.[row.cue] && fs.existsSync(path.join(outDir, res.map[row.cue]))) {
        this.rememberUrl(`acb:${bankName}`, label);
        this.saveUrlCache();
        return { file: `${dirRel}/${res.map[row.cue]}`, bank: bankName, duration: null };
      }
      return null;
    };
    if (row.url) {
      try {
        const acbFile = await ensureBundle(this.root, row.url, this.fetchResource, 'any');
        const hit = await tryAcbFile(acbFile, row.url);
        if (hit) return hit;
      } catch { /* fall through to catalog candidates */ }
    }

    const criKey = `CRIAssets/WebGL/${row.path}`;
    const urls = this.orderedUrls(`acb:${bankName}`, this.keys[criKey] || []);
    for (const url of urls.slice(0, 16)) {
      try {
        const bundleFile = await ensureBundle(this.root, url, this.fetchResource, 'any');
        const head = Buffer.alloc(4);
        const fd = fs.openSync(bundleFile, 'r');
        fs.readSync(fd, head, 0, 4, 0);
        fs.closeSync(fd);
        if (head.toString('latin1') === '@UTF') {
          const hit = await tryAcbFile(bundleFile, url);
          if (hit) return hit;
          continue;
        }
        const cr = await runUnity(this.root, { op: 'cri-resolve', files: [bundleFile] });
        const h = cr?.banks?.[bankName];
        if (h && /^[0-9a-f]{32}$/.test(h)) {
          const directUrl = `https://contents.techcronoss.techcross.co.jp/ServerData/WebGL/${h}.bundle`;
          const acbFile = await ensureBundle(this.root, directUrl, this.fetchResource, 'any');
          const hit = await tryAcbFile(acbFile, directUrl);
          if (hit) return hit;
        }
      } catch { /* continue */ }
    }
    throw new Error(`未能在候选 ACB bundle 中找到 bank：${bankName}`);
  }

  private async resolveIcon(u: string): Promise<any> {
    return this.resolveImage(u, 'icon');
  }

  private async resolveImage(key: string, kind: 'bg' | 'ev' | 'icon'): Promise<any> {
    const keyHash = sha(`${kind}:${key}`, 20);
    const dirRel = `media/img/${keyHash}`;
    const outDir = this.libDir(dirRel);
    const existing = this.findExistingPng(outDir);
    if (existing) return { file: `${dirRel}/${existing}` };
    let urls = this.keys[key] || [];
    let imageKey = key;
    if (!urls.length && kind === 'icon') {
      const clean = key.replace(/^ui_/, '').replace(/_square_thumbnail_(sp|st)$/, '');
      const candidates = [
        `ui_${clean}_square_thumbnail_sp`,
        `ui_${clean.replace(/_mc$/, '_ac')}_square_thumbnail_sp`,
        `ui_${clean}_square_thumbnail_st`,
        `ui_${clean.replace(/_mc$/, '_ac')}_square_thumbnail_st`,
      ];
      const allKeys = Object.keys(this.keys);
      for (const cand of candidates) {
        const found = allKeys.find(k => k.startsWith('Character/ui/') && k.endsWith(`/${cand}`));
        if (found) { urls = this.keys[found]; imageKey = found; break; }
      }
    } else if (!urls.length) {
      const stem = key.replace(/^(ui_)?/, '').replace(/(_mc|_ac)?$/, '');
      const suffix = `/ui_${stem}_square_thumbnail_sp`;
      const found = Object.keys(this.keys).find(k => k.startsWith('Character/ui/') && k.endsWith(suffix));
      if (found) urls = this.keys[found];
    }
    if (!urls.length) throw new Error(`未找到图像 bundle：${imageKey}`);
    const base = imageKey.split('/').pop() || '';
    const unit = base.replace(/^ui_/, '').replace(/_square_thumbnail_(sp|st)$/, '');
    const names = kind === 'icon'
      ? [base, `ui_${unit}_square_thumbnail_sp`, `${unit}_square_thumbnail_sp`, `ui_${unit}_square_thumbnail_st`]
      : [base];
    let lastErr: any = null;
    for (const url of urls) {
      try {
        const bundleFile = await ensureBundle(this.root, url, this.fetchResource, 'unity');
        const res = await runUnity(this.root, { op: 'image', bundle: bundleFile, names, outDir });
        if (res?.fileName) {
          this.rememberUrl(`img:${key}`, url);
          return { file: `${dirRel}/${res.fileName}`, width: res.width, height: res.height };
        }
      } catch (err) { lastErr = err; }
    }
    throw new Error(lastErr?.message || `图像导出失败：${key}`);
  }

  async resolveSpine(skelKey: string): Promise<any> {
    const keyHash = sha(skelKey, 20);
    const dirRel = `media/spine/${keyHash}`;
    const outDir = this.libDir(dirRel);
    const wantStem = (skelKey.split('/').pop() || '').replace(/\.skel$/, '');
    const done = readJsonFile<{ skel: string; atlas: string; skelName: string }>(path.join(outDir, '_done.json'), null);
    if (done && done.skelName === wantStem && fs.existsSync(path.join(outDir, done.atlas)) && fs.existsSync(path.join(outDir, done.skel))) {
      return { skel: `${dirRel}/${done.skel}`, atlas: `${dirRel}/${done.atlas}`, root: `${dirRel}/` };
    }
    let urls = this.orderedUrls(`spine:${skelKey}`, this.keys[skelKey] || []);
    if (!urls.length) {
      // Accept bare stem/unit/spine key or folder path inputs gracefully
      const allKeys = Object.keys(this.keys);
      let alt = skelKey.endsWith('.skel') ? skelKey : allKeys.find(k => k.endsWith(`/${skelKey}.skel`));
      if (!alt) alt = allKeys.find(k => k.startsWith(skelKey) && k.endsWith('.skel'));
      if (alt) urls = this.orderedUrls(`spine:${skelKey}`, this.keys[alt] || []);
    }
    if (!urls.length) throw new Error(`未找到 Spine 骨骼地址：${skelKey}`);
    let lastErr: any = null;
    for (const url of urls) {
      try {
        const bundleFile = await ensureBundle(this.root, url, this.fetchResource, 'unity');
        const res = await runUnity(this.root, { op: 'spine', bundle: bundleFile, outDir, skelName: wantStem });
        if (res?.atlas && res?.skel && res.skelName === wantStem) {
          this.rememberUrl(`spine:${skelKey}`, url);
          return { skel: `${dirRel}/${res.skel}`, atlas: `${dirRel}/${res.atlas}`, root: `${dirRel}/` };
        }
      } catch (err) { lastErr = err; }
    }
    throw new Error(lastErr?.message || `Spine 导出失败：${skelKey}`);
  }

  private async resolveMovie(usmKey: string): Promise<any> {
    const fileHash = sha(usmKey, 24);
    const mp4Rel = `media/movie/${fileHash}.mp4`;
    const jpgRel = `media/movie/${fileHash}.jpg`;
    const mp4Abs = this.libDir(mp4Rel);
    const jpgAbs = this.libDir(jpgRel);
    if (fs.existsSync(mp4Abs) && fs.statSync(mp4Abs).size > 1024) {
      return { file: mp4Rel, poster: fs.existsSync(jpgAbs) ? jpgRel : undefined };
    }
    const exactMovie = this.movies[usmKey] || this.movies[usmKey.split('/').pop() || ''] || '';
    const rawUrls = exactMovie ? [exactMovie] : (this.keys[usmKey] || []);
    const urls = exactMovie ? rawUrls : this.orderedUrls(`usm:${usmKey}`, rawUrls);
    if (!urls.length) throw new Error(`未找到 USM 视频地址：${usmKey}`);
    for (const url of urls.slice(0, exactMovie ? 1 : urls.length)) {
      const bundleFile = await ensureBundle(this.root, url, this.fetchResource, 'any');
      if (!hasMagic(bundleFile, 'any') || fs.readFileSync(bundleFile).subarray(0, 4).toString('latin1') !== 'CRID') continue;
      const res = await runUnity(this.root, { op: 'usm', file: bundleFile, outPath: mp4Abs, posterPath: jpgAbs }, 360000);
      if (res?.fileName && fs.existsSync(mp4Abs)) {
        this.rememberUrl(`usm:${usmKey}`, url);
        return { file: mp4Rel, poster: res.posterName && fs.existsSync(jpgAbs) ? jpgRel : undefined };
      }
    }
    throw new Error(`未能在候选 bundle 中找到 USM 视频：${usmKey}`);
  }
}

const sources = new Map<string, TechCronossSource>();
export function getSource(root: string, fetchResource: any): TechCronossSource {
  let s = sources.get(root);
  if (!s) { s = new TechCronossSource(root, fetchResource); sources.set(root, s); }
  return s;
}
