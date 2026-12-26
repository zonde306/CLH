import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assetRel, CDN_BASE, type ResolveKind } from './constants.ts';
import { runPython } from './unity.ts';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface CostumeAccSpec {
  bundle?: string;
  prefab?: string;
  sub?: string;
  parent?: string;
  pos?: string;
  euler?: string;
  scale?: string;
}

export interface CostumeSpec {
  neck?: string;
  mind?: number;
  tall?: number;
  hair?: string;
  face?: string;
  body?: string;
  tex?: string;
  accs?: CostumeAccSpec[];
  [key: string]: unknown;
}

const MODULE_DIR = path.resolve(__dirname, '..');
const fileListMap: Record<string, number> = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'seed_data/filelist.json'), 'utf8')) as Record<string, number>; } catch { return {}; }
})();
const costumesDb: Record<string, CostumeSpec> = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'seed_data/costumes.json'), 'utf8')) as Record<string, CostumeSpec>; } catch { return {}; }
})();
let inlineSeedCsets: Record<string, CostumeSpec> | null = null;
export function mergeInlineCsets(root: string, specs: Record<string, CostumeSpec>): number {
  const entries = Object.entries(specs || {}).filter(([k, v]) => k && v && typeof v === 'object' && Boolean(v.body));
  if (!entries.length) return 0;
  const file = path.join(root, 'cache', 'inline_csets.json');
  const cur = readJson<Record<string, CostumeSpec>>(file, {});
  let added = 0;
  for (const [k, v] of entries) { if (!cur[k]) added++; cur[k] = v; }
  writeJsonAtomic(file, cur);
  return added;
}

export function md5Hex(s: string): string {
  return crypto.createHash('md5').update(String(s)).digest('hex');
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function bundleUrl(rel: string): string {
  const ver = fileListMap[rel] || fileListMap[rel.toLowerCase()];
  return CDN_BASE + rel + (ver ? `?ver=${ver}` : '');
}

export function parseCsetText(text: string): CostumeSpec | null {
  const clean = String(text || '').replace(/\$\w+\s*=.*\r?\n/g, '');
  const rawTokens = clean.split(/[\t\r\n ]+/).map(s => s.trim()).filter(Boolean);
  const tokens: string[] = [];
  for (const t of rawTokens) {
    if (t === 'ch' || t === 'cset' || t === '$wait' || t === 'wait') continue;
    tokens.push(t);
  }
  const out: CostumeSpec = {};
  const known = new Set(['neck', 'mind', 'tall', 'hair', 'face', 'body', 'tex']);
  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i];
    let val: string | undefined;
    if (tok.startsWith('hair') && tok.length > 4) { val = tok.slice(4); tok = 'hair'; }
    else if (/^body\d/.test(tok)) { val = tok.slice(4); tok = 'body'; }
    else if (tok.startsWith('face') && tok.length > 4) { val = tok.slice(4); tok = 'face'; }
    if (!known.has(tok)) continue;
    if (val === undefined) {
      val = tokens[i + 1];
      if (val !== undefined) i++;
    }
    if (tok === 'neck') out.neck = String(val || '1,1,1');
    else if (tok === 'mind' || tok === 'tall') out[tok] = Number(val || 0) || 0;
    else if (tok === 'hair' || tok === 'face') out[tok] = String(val || '1');
    else if (tok === 'body') {
      const b = String(val || '').replace(/^body/i, '');
      out.body = b ? `body${b}` : '';
      if (tokens[i + 1] && tokens[i + 1].startsWith('/')) { out.tex = tokens[i + 1]; i++; }
    }
  }
  if (!out.body) return null;
  out.hair = out.hair || '1';
  out.face = out.face || '1';
  out.tex = out.tex || '';
  out.accs = [];
  return out;
}

function safeRelUnderLibrary(rel: string): boolean {
  return /^[a-z0-9/_-]+\.(png|m4a|wav|ogg|mp3)$/i.test(rel) && !rel.includes('..');
}

interface TextureInfo {
  name: string;
  pathId: string;
  file: string;
  w: number;
  h: number;
  bundleTag?: string;
}

export { type TextureInfo };

export class Source {
  root: string;
  fetcher: FetchFn;
  bundleDir: string;
  private inFlight = new Map<string, Promise<string>>();
  private mediaMapFile: string;
  texExportDir: string;
  private fileListCache: { at: number; map: Record<string, number> } | null = null;

  constructor(root: string, fetcher: FetchFn) {
    this.root = root;
    this.fetcher = fetcher;
    this.bundleDir = path.join(root, 'cache', 'bundles');
    this.texExportDir = path.join(root, 'cache', 'textures');
    fs.mkdirSync(this.bundleDir, { recursive: true });
    fs.mkdirSync(this.texExportDir, { recursive: true });
    this.mediaMapFile = path.join(root, 'cache', 'media-map.json');
  }

  async fetchArrayBuffer(url: string, headers: Record<string, string> = {}, timeoutMs = 45000): Promise<{ buf: Buffer; status: number; contentRange: string }> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetcher(url, { headers, signal: AbortSignal.timeout(timeoutMs) } as RequestInit);
        if (res.status === 404 || res.status === 403) {
          throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
        }
        if (res.status !== 200 && res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        return { buf, status: res.status, contentRange: res.headers.get('content-range') || '' };
      } catch (err) {
        lastErr = err;
        if ((err as any)?.status === 404 || (err as any)?.status === 403) throw err;
        await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async getBundleByLogical(logical: string): Promise<string> {
    return this.getBundleByRel(assetRel(logical));
  }

  /** Seed filelist merged with latest discovery state/filelist.json (5s TTL cache). */
  fileList(): Record<string, number> {
    if (this.fileListCache && Date.now() - this.fileListCache.at < 5000) return this.fileListCache.map;
    const stateMap = readJson<Record<string, number>>(path.join(this.root, 'state', 'filelist.json'), {});
    const map = { ...fileListMap, ...stateMap };
    this.fileListCache = { at: Date.now(), map };
    return map;
  }

  invalidateFileList(): void { this.fileListCache = null; }

  bundleUrlFor(rel: string): string {
    const map = this.fileList();
    const ver = map[rel] || map[rel.toLowerCase()];
    return CDN_BASE + rel + (ver ? `?ver=${ver}` : '');
  }

  getBundleByRel(rel: string): Promise<string> {
    const cleanRel = String(rel || '').toLowerCase();
    if (!cleanRel || cleanRel.includes('..')) return Promise.reject(new Error('非法 bundle 路径。'));
    const cachedPath = path.join(this.bundleDir, `${md5Hex(cleanRel)}.unity3d`);
    const verFile = `${cachedPath}.ver`;
    const ver = this.fileList()[cleanRel];
    try {
      const st = fs.statSync(cachedPath);
      if (st.isFile() && st.size > 32) {
        const side = fs.existsSync(verFile) ? fs.readFileSync(verFile, 'utf8').trim() : '';
        const seedVer = fileListMap[cleanRel];
        if (!ver || side === String(ver) || (!side && seedVer && Number(seedVer) === Number(ver))) {
          return Promise.resolve(cachedPath);
        }
      }
    } catch { /* not cached */ }
    const flightKey = `${cleanRel}|${ver || 0}`;
    if (this.inFlight.has(flightKey)) return this.inFlight.get(flightKey)!;
    const p = this.downloadAndCache(cleanRel, cachedPath, ver).finally(() => { this.inFlight.delete(flightKey); });
    this.inFlight.set(flightKey, p);
    return p;
  }

  private async downloadAndCache(rel: string, destFile: string, ver?: number): Promise<string> {
    const url = ver ? `${CDN_BASE}${rel}?ver=${ver}` : bundleUrl(rel);
    // Small range probe learns total length and whether Range is supported.
    const first = await this.fetchArrayBuffer(url, { Range: 'bytes=0-65535' }, 45000);
    if (first.status === 200 && first.buf.subarray(0, 4).toString('latin1') === 'Unit') {
      this.atomicWriteBuffer(destFile, first.buf);
      return destFile;
    }
    const m = /\/(\d+)\s*$/.exec(first.contentRange);
    // Small bundles (motions, bodies, heads) download much faster in one full GET than 64KB range chunks through a proxy.
    if (first.status === 206 && m && Number(m[1]) <= 8 * 1024 * 1024) {
      const full = await this.fetchArrayBuffer(url, {}, 90000);
      if (full.buf.length < 32 || full.buf.subarray(0, 4).toString('latin1') !== 'Unit') throw new Error(`bundle 下载无效：${rel}`);
      this.atomicWriteBuffer(destFile, full.buf);
      return destFile;
    }
    if (first.status !== 206 || !m) {
      const full = await this.fetchArrayBuffer(url, {}, 120000);
      if (full.buf.length < 32 || full.buf.subarray(0, 4).toString('latin1') !== 'Unit') throw new Error(`bundle 下载无效：${rel}`);
      this.atomicWriteBuffer(destFile, full.buf);
      return destFile;
    }

    const totalSize = Number(m[1]);
    const chunkSize = 65536;
    const nChunks = Math.ceil(totalSize / chunkSize);
    const buf = Buffer.alloc(totalSize);
    first.buf.copy(buf, 0, 0, Math.min(chunkSize, totalSize));

    let nextIdx = 1;
    const worker = async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= nChunks) return;
        const start = idx * chunkSize;
        const end = Math.min(totalSize, start + chunkSize) - 1;
        const { buf: part } = await this.fetchArrayBuffer(url, { Range: `bytes=${start}-${end}` }, 45000);
        part.copy(buf, start, 0, Math.min(part.length, totalSize - start));
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, Math.max(1, nChunks - 1)) }, () => worker()));
    if (buf.subarray(0, 4).toString('latin1') !== 'Unit') throw new Error(`bundle 校验失败：${rel}`);
    this.atomicWriteBuffer(destFile, buf);
    try { fs.writeFileSync(`${destFile}.ver`, String(ver || '')); } catch { /* ignore */ }
    return destFile;
  }

  private atomicWriteBuffer(file: string, buf: Buffer) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
  }

  findAccTextureRel(accBundle: string, sub?: string): string | null {
    const base = String(accBundle || '').split('/').pop()?.toLowerCase() || '';
    if (!base) return null;
    const prefix = `chara/parts/accessory/${base}_texture/`;
    const keys = Object.keys(this.fileList()).filter(k => k.startsWith(prefix) || k.includes(`/${base}_texture/`));
    if (sub) {
      const s = String(sub).toLowerCase();
      const tail = s.replace(base, '').replace(/^_/, '');
      const exact = keys.find(k => k.endsWith(`_${s}`) || (tail && k.endsWith(`_${tail}`)));
      if (exact) return exact;
    }
    if (keys.length) return keys[0];
    // filelist seed is partial; compute canonical acc texture rel matching Unity m_Dependencies naming.
    const relAcc = assetRel(accBundle);
    const relDir = relAcc.slice(0, relAcc.lastIndexOf('/') + 1);
    const relBase = relAcc.slice(relAcc.lastIndexOf('/') + 1);
    return `${relDir}${base}_texture/${relBase}_texture_${(sub || `${base}_0`).toLowerCase()}`;
  }

  private inlineRootCache: { at: number; map: Record<string, CostumeSpec> } | null = null;

  private lookupInlineCset(key: string): CostumeSpec | undefined {
    if (this.inlineRootCache && Date.now() - this.inlineRootCache.at < 5000) {
      if (this.inlineRootCache.map[key]) return this.inlineRootCache.map[key];
    } else {
      const map = readJson<Record<string, CostumeSpec>>(path.join(this.root, 'cache', 'inline_csets.json'), {});
      this.inlineRootCache = { at: Date.now(), map };
      if (map[key]) return map[key];
    }
    if (inlineSeedCsets === null) inlineSeedCsets = readJson<Record<string, CostumeSpec>>(path.join(MODULE_DIR, 'seed_data/inline_csets.json'), {});
    return inlineSeedCsets[key];
  }

  async fetchCset(key: string): Promise<CostumeSpec | null> {
    if (costumesDb[key]) return costumesDb[key];
    const inline = this.lookupInlineCset(key);
    if (inline) return inline;
    const cacheFile = path.join(this.root, 'cache', 'csets', `${md5Hex(key)}.json`);
    const cached = readJson<CostumeSpec | null>(cacheFile, null);
    if (cached && cached.body) { costumesDb[key] = cached; return cached; }
    try {
      const rel = assetRel(`Costume/CostumeData/costume_${key}`);
      const bpath = await this.getBundleByRel(rel);
      const r = await runPython({ op: 'cset_text', bundle: bpath }, { timeoutMs: 60000 }) as { text?: string };
      const spec = parseCsetText(String(r?.text || ''));
      if (spec) {
        costumesDb[key] = spec;
        writeJsonAtomic(cacheFile, spec);
        return spec;
      }
    } catch { /* ignore */ }
    return null;
  }

  private libraryOut(rel: string): string {
    if (!safeRelUnderLibrary(rel)) throw new Error('非法的输出相对路径。');
    const out = path.join(this.root, 'library', ...rel.split('/'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    return out;
  }

  async exportTexturesForBundles(bundlePaths: string[], tagByPath?: Record<string, string>): Promise<TextureInfo[]> {
    const out: TextureInfo[] = [];
    for (const bp of bundlePaths) {
      const tag = tagByPath?.[bp] || path.basename(bp, '.unity3d');
      const r = await runPython({ op: 'export_textures', bundles: [bp], outDir: this.texExportDir }, { timeoutMs: 120000 }) as { textures?: TextureInfo[] };
      for (const t of r?.textures || []) out.push({ ...t, bundleTag: tag });
    }
    return out;
  }

  private saveTextureToLibrary(pngFile: string, sub: string): string {
    const rel = `cache/${sub}.png`;
    const out = this.libraryOut(rel);
    const st = fs.statSync(pngFile);
    if (st.isFile() && st.size > 0) fs.copyFileSync(pngFile, out);
    return rel;
  }

  async resolve(kind: ResolveKind, u: string): Promise<{ file: string }> {
    if (kind === 'bgm' && /^(stop|off|end|none|bg|-)$/i.test(String(u).trim())) {
      throw new Error('BGM 停止指令');
    }
    if (!u || u.length > 200 || u.includes('..')) throw new Error('非法的资源键。');
    const key = `${kind}|${u}`;
    const map = readJson<Record<string, { file: string }>>(this.mediaMapFile, {});
    if (map[key] && fs.existsSync(path.join(this.root, 'library', map[key].file))) return map[key];

    let result: { file: string };
    if (kind === 'voice' || kind === 'bgm' || kind === 'se') {
      const sub = kind === 'voice' ? 'Sound/Voice/' : kind === 'bgm' ? 'Sound/Bgm/' : 'Sound/Se/';
      const bpath = await this.getBundleByLogical(sub + u);
      const outRel = `cache/audio/${md5Hex(key)}.m4a`;
      const outAbs = this.libraryOut(outRel);
      const r = await runPython({ op: 'audio', bundle: bpath, outFile: outAbs }, { timeoutMs: 120000 }) as { file: string };
      const finalRel = r.file.endsWith('.wav') ? outRel.replace(/\.m4a$/, '.wav') : outRel;
      result = { file: finalRel };
    } else if (kind === 'portrait' || kind === 'icon') {
      const bpath = await this.getBundleByLogical(u);
      const textures = (await this.exportTexturesForBundles([bpath])).filter(t => t.w >= 64 && t.h >= 64);
      if (!textures.length) throw new Error(`立绘纹理为空：${u}`);
      textures.sort((a, b) => b.w * b.h - a.w * a.h);
      result = { file: this.saveTextureToLibrary(textures[0].file, `portraits/${md5Hex(key)}`) };
    } else if (kind === 'bg') {
      const logical = u.replace(/^\/+/, '');
      const bpath = await this.getBundleByLogical(logical);
      const textures = (await this.exportTexturesForBundles([bpath])).filter(t => t.w >= 64 && t.h >= 64);
      if (!textures.length) throw new Error(`背景纹理为空：${u}`);
      textures.sort((a, b) => b.w * b.h - a.w * a.h);
      result = { file: this.saveTextureToLibrary(textures[0].file, `bgs/${md5Hex(key)}`) };
    } else {
      throw new Error(`不支持的资源类型：${kind}`);
    }

    map[key] = result;
    writeJsonAtomic(this.mediaMapFile, map);
    return result;
  }
}

const sourceCache = new Map<string, Source>();
export function getSource(root: string, fetcher: FetchFn): Source {
  const k = path.resolve(root);
  let s = sourceCache.get(k);
  if (!s) { s = new Source(root, fetcher); sourceCache.set(k, s); }
  return s;
}
