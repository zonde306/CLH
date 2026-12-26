import fs from 'node:fs';
import path from 'node:path';
import { runPython, runPythonOnce } from './unity.ts';
import { splitBundleAsset, slug, iconRel, imageRel, spineJsonRel, spineAtlasRel, spineInfoRel } from '../shared/keys.ts';

export const DEFAULT_CDN = 'https://dgpy66k08gpp0.cloudfront.net';

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export function readJsonFile<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (err: any) {
      if (!['EPERM', 'EBUSY', 'EEXIST', 'EACCES'].includes(err?.code) || i === 5) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (i + 1));
    }
  }
}

let dlSeq = 0;

export class Source {
  root: string;
  libraryDir: string;
  metaDir: string;
  cacheDir: string;
  fetchResource: FetchFn;
  inflight = new Map<string, Promise<any>>();
  bundleInflight = new Map<string, Promise<string>>();
  tablesInflight: Promise<Map<string, string>> | null = null;
  tableCache = new Map<string, any>();
  fileListCache: { version: string; list: any[]; lowerMap: Map<string, any>; names: string[] } | null = null;
  catalogCache: any = null;
  catalogStamp = '';
  iconBatch: string[] = [];
  iconBatchTimer: ReturnType<typeof setTimeout> | null = null;
  iconBatchWaiters = new Map<string, Array<{ resolve: (v: string) => void; reject: (e: Error) => void }>>();

  constructor(root: string, fetchResource: FetchFn) {
    this.root = root;
    this.libraryDir = path.join(root, 'library');
    this.metaDir = path.join(root, 'metadata');
    this.cacheDir = path.join(root, 'cache', 'asr');
    this.fetchResource = fetchResource;
    fs.mkdirSync(this.libraryDir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  cdnBase(): string {
    return (process.env.ASR_CDN_BASE || DEFAULT_CDN).replace(/\/+$/, '');
  }

  webglBase(ver: string): string {
    return `${this.cdnBase()}/data_ob/update/webgl/${encodeURIComponent(ver)}`;
  }

  rel(absFile: string): string {
    return path.relative(this.libraryDir, absFile).split(path.sep).join('/');
  }

  imageGroup(kind: string): string {
    if (kind === 'bg') return 'bg';
    if (kind === 'cg') return 'cg';
    return 'img';
  }

  cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().catch(err => { this.inflight.delete(key); throw err; });
    this.inflight.set(key, p);
    return p;
  }

  getCatalogMeta(): any {
    const file = path.join(this.metaDir, 'catalog.json');
    try {
      const st = fs.statSync(file);
      const stamp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
      if (this.catalogCache && this.catalogStamp === stamp) return this.catalogCache;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.catalogCache = data; this.catalogStamp = stamp;
      return data;
    } catch { return this.catalogCache || {}; }
  }

  async getVersion(force = false): Promise<string> {
    const file = path.join(this.cacheDir, 'version.json');
    const cached = readJsonFile<any>(file, null);
    if (!force && cached?.version && Date.now() - (cached.time || 0) < 12 * 3600 * 1000) return cached.version;
    try {
      const res = await this.fetchResource(`${this.cdnBase()}/data_ob/update/webgl/version.txt`, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`version.txt HTTP ${res.status}`);
      const ver = (await res.text()).trim();
      if (!/^[\w.-]+$/.test(ver)) throw new Error('version.txt 内容异常');
      writeJsonAtomic(file, { version: ver, time: Date.now() });
      return ver;
    } catch (err) {
      if (cached?.version) return cached.version;
      throw err;
    }
  }

  async getFileList(force = false): Promise<{ version: string; list: any[]; lowerMap: Map<string, any>; names: string[] }> {
    if (this.fileListCache && !force) return this.fileListCache;
    const ver = await this.getVersion(force);
    const local = path.join(this.cacheDir, `filelist-${ver}.json`);
    const wrap = (version: string, raw: any[]) => {
      const list = raw.filter(x => x && typeof x.filename === 'string');
      const lowerMap = new Map<string, any>(list.map(x => [x.filename.toLowerCase(), x]));
      const names = list.map(x => x.filename);
      return { version, list, lowerMap, names };
    };
    if (!force && fs.existsSync(local)) {
      const raw = readJsonFile<any[]>(local, []);
      if (raw.length) {
        this.fileListCache = wrap(ver, raw);
        return this.fileListCache;
      }
    }
    try {
      const res = await this.fetchResource(`${this.webglBase(ver)}/filelist`, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`filelist HTTP ${res.status}`);
      const raw = await res.json();
      writeJsonAtomic(local, raw);
      writeJsonAtomic(path.join(this.metaDir, 'bundles.json'), { version: ver, files: raw });
      this.fileListCache = wrap(ver, raw);
      return this.fileListCache;
    } catch (err) {
      const meta = readJsonFile<any>(path.join(this.metaDir, 'bundles.json'), null);
      if (meta?.files?.length) {
        this.fileListCache = wrap(ver || meta.version, meta.files);
        return this.fileListCache;
      }
      throw err;
    }
  }

  bundleUrl(version: string, filename: string): string {
    return `${this.webglBase(version)}/${filename.split('/').map(encodeURIComponent).join('/')}`;
  }

  async ensureBundle(bundleName: string): Promise<string> {
    const fl = await this.getFileList();
    const entry = fl.lowerMap.get(String(bundleName).toLowerCase());
    if (!entry) throw new Error(`资源包不在官方清单中：${bundleName}`);
    const target = path.join(this.cacheDir, 'bundles', fl.version, ...entry.filename.split('/'));
    const valid = (p: string) => {
      try {
        const st = fs.statSync(p);
        if (entry.size && st.size !== entry.size) return false;
        const fd = fs.openSync(p, 'r');
        const head = Buffer.alloc(7);
        fs.readSync(fd, head, 0, 7, 0);
        fs.closeSync(fd);
        return head.toString('latin1') === 'UnityFS';
      } catch { return false; }
    };
    if (valid(target)) return target;
    const existing = this.bundleInflight.get(target);
    if (existing) return existing;
    const task = (async () => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const url = this.bundleUrl(fl.version, entry.filename);
      const res = await this.fetchResource(url, { signal: AbortSignal.timeout(900000) });
      if (!res.ok) throw new Error(`下载资源包失败 HTTP ${res.status}：${entry.filename}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error(`资源包文件头无效：${entry.filename}`);
      const tmp = `${target}.dl.${process.pid}.${++dlSeq}.${Date.now()}`;
      fs.writeFileSync(tmp, buf);
      for (let i = 0; i < 8; i++) {
        try { fs.renameSync(tmp, target); break; }
        catch (err: any) {
          if (valid(target)) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } break; }
          if (i === 7) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw err; }
          await new Promise(r => setTimeout(r, 80 * (i + 1)));
        }
      }
      return target;
    })().finally(() => { this.bundleInflight.delete(target); });
    this.bundleInflight.set(target, task);
    return task;
  }

  /** Ensure clientData.zip downloaded and AES tables extracted to cache/asr/tables. */
  ensureTables(force = false): Promise<Map<string, string>> {
    if (this.tablesInflight && !force) return this.tablesInflight;
    this.tablesInflight = (async () => {
      const zipPath = path.join(this.cacheDir, 'clientData.zip');
      const marker = path.join(this.cacheDir, 'tables-ready.json');
      const markerData = readJsonFile<any>(marker, null);
      if (force || !fs.existsSync(zipPath) || !markerData) {
        const res = await this.fetchResource(`${this.cdnBase()}/data_ob/table/clientData.zip`, { signal: AbortSignal.timeout(180000) });
        if (!res.ok) throw new Error(`下载 clientData.zip 失败 HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100000) throw new Error('clientData.zip 体积异常');
        writeJsonAtomic(`${zipPath}.meta.json`, { size: buf.length, time: Date.now() });
        fs.writeFileSync(zipPath, buf);
      }
      const outDir = path.join(this.cacheDir, 'tables');
      if (!force && markerData && fs.existsSync(path.join(outDir, 'Card.json')) && fs.existsSync(path.join(outDir, 'CharEvent.json'))) {
        const cachedMap = new Map<string, string>();
        for (const fn of fs.readdirSync(outDir)) {
          if (!fn.endsWith('.json')) continue;
          cachedMap.set(fn.replace(/__/g, '/'), path.join(outDir, fn));
        }
        return cachedMap;
      }
      const res = await runPythonOnce({ op: 'extract_client_zip', zipPath, outDir, includeMap: true }, { timeoutMs: 300000 });
      writeJsonAtomic(marker, { time: Date.now(), count: res.count });
      this.tableCache.clear();
      const map = new Map<string, string>();
      for (const [k, v] of Object.entries(res.files || {})) map.set(k, String(v));
      return map;
    })().catch(err => { this.tablesInflight = null; throw err; });
    return this.tablesInflight;
  }

  async readTable(name: string): Promise<any> {
    if (this.tableCache.has(name)) return this.tableCache.get(name);
    const map = await this.ensureTables(false);
    const local = map.get(name) || path.join(this.cacheDir, 'tables', name.replace('/', '__'));
    if (fs.existsSync(local)) {
      const data = readJsonFile<any>(local, null);
      this.tableCache.set(name, data);
      return data;
    }
    // Fallback: decrypt directly from local zip via one-off helper (if python partial zip).
    const zipFallback = path.join(this.cacheDir, 'clientData.zip');
    if (fs.existsSync(zipFallback)) {
      // Re-run full table extraction once.
      const map2 = await this.ensureTables(true);
      const p2 = map2.get(name);
      if (p2 && fs.existsSync(p2)) {
        const data = readJsonFile<any>(p2, null);
        this.tableCache.set(name, data);
        return data;
      }
    }
    throw new Error(`主数据表缺失：${name}`);
  }

  async bundleNames(): Promise<string[]> {
    const fl = await this.getFileList();
    return fl.names;
  }

  async exportIcons(keys: string[]): Promise<Record<string, { ok: boolean; file?: string; error?: string }>> {
    const out: Record<string, { ok: boolean; file?: string; error?: string }> = {};
    const meta = this.getCatalogMeta();
    const icons = meta.icons || {};
    const pending = keys.filter(key => {
      const abs = path.join(this.libraryDir, iconRel(key));
      if (fs.existsSync(abs) && fs.statSync(abs).size > 100) { out[key] = { ok: true, file: iconRel(key) }; return false; }
      return true;
    });
    // Group by bundle + fallback bundle to batch exports into single bundle loads.
    const groups = new Map<string, Array<{ key: string; info: any }>>();
    for (const key of pending) {
      const info = icons[key];
      if (!info) { out[key] = { ok: false, error: `未知图标键：${key}` }; continue; }
      const gk = `${info.bundle}|${info.fallbackBundle || ''}`;
      if (!groups.has(gk)) groups.set(gk, []);
      groups.get(gk)!.push({ key, info });
    }
    for (const group of groups.values()) {
      const first = group[0].info;
      const bp = await this.ensureBundle(first.bundle);
      let fbBp = '';
      if (first.fallbackBundle && first.fallbackBundle.toLowerCase() !== first.bundle.toLowerCase()) {
        try { fbBp = await this.ensureBundle(first.fallbackBundle); } catch { fbBp = ''; }
      } else fbBp = bp;
      const items = group.map(({ key, info }) => ({
        key: info.sprite, atlasName: info.atlas, spriteName: info.sprite,
        outPath: path.join(this.libraryDir, iconRel(key)),
      }));
      const res = await runPython({
        op: 'icons', bundlePath: bp, items,
        fallbackBundlePath: fbBp || undefined,
        fallbackAsset: first.fallbackAsset || undefined,
      }, { timeoutMs: 300000 });
      for (const { key, info } of group) {
        const abs = path.join(this.libraryDir, iconRel(key));
        // Python wrote to outPath directly, so verify each item's own file.
        const itemOk = fs.existsSync(abs) && fs.statSync(abs).size > 100;
        out[key] = itemOk ? { ok: true, file: iconRel(key) } : { ok: false, error: res?.results?.[info.sprite]?.error || '图标导出失败' };
      }
    }
    return out;
  }

  async resolveImages(kind: string, uList: string[]): Promise<Record<string, { ok: boolean; file?: string; width?: number; height?: number; error?: string }>> {
    return resolveImagesWith(this, kind, uList);
  }

  private enqueueIcon(key: string): Promise<string> {
    const abs = path.join(this.libraryDir, iconRel(key));
    if (fs.existsSync(abs) && fs.statSync(abs).size > 100) return Promise.resolve(iconRel(key));
    return new Promise<string>((resolve, reject) => {
      if (!this.iconBatchWaiters.has(key)) this.iconBatchWaiters.set(key, []);
      this.iconBatchWaiters.get(key)!.push({ resolve, reject });
      this.iconBatch.push(key);
      if (this.iconBatch.length >= 24) this.flushIconBatch();
      else if (!this.iconBatchTimer) this.iconBatchTimer = setTimeout(() => this.flushIconBatch(), 60);
    });
  }

  private flushIconBatch(): void {
    if (this.iconBatchTimer) { clearTimeout(this.iconBatchTimer); this.iconBatchTimer = null; }
    const keys = [...new Set(this.iconBatch.splice(0, this.iconBatch.length))];
    if (!keys.length) return;
    this.exportIcons(keys).then(res => {
      for (const key of keys) {
        const waiters = this.iconBatchWaiters.get(key) || [];
        this.iconBatchWaiters.delete(key);
        for (const w of waiters) {
          if (res[key]?.ok && res[key].file) w.resolve(res[key].file!);
          else w.reject(new Error(res[key]?.error || '图标导出失败'));
        }
      }
    }).catch(err => {
      for (const key of keys) {
        const waiters = this.iconBatchWaiters.get(key) || [];
        this.iconBatchWaiters.delete(key);
        for (const w of waiters) w.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async exportVoiceBundle(bundle: string): Promise<Array<{ clip: string; file: string; size: number }>> {
    const outDir = path.join(this.libraryDir, 'media', 'voice', slug(bundle));
    const bp = await this.ensureBundle(bundle);
    const res = await runPython({ op: 'audio', bundlePath: bp, outDir, allClips: true }, { timeoutMs: 900000 });
    const out: Array<{ clip: string; file: string; size: number }> = [];
    for (const c of res?.clips || []) {
      if (!c.ok || !c.path) continue;
      const abs = path.resolve(String(c.path));
      if (!abs.startsWith(this.libraryDir + path.sep)) continue;
      out.push({ clip: String(c.name), file: this.rel(abs), size: c.size || 0 });
    }
    return out;
  }

  async exportAudioClips(bundle: string, clips: string[], kind: 'voice' | 'bgm'): Promise<Record<string, { ok: boolean; file?: string; error?: string }>> {
    const out: Record<string, { ok: boolean; file?: string; error?: string }> = {};
    const outDir = path.join(this.libraryDir, 'media', kind, slug(bundle));
    const items = clips.map(clip => ({ clip, outPath: path.join(outDir, `${slug(clip)}.m4a`) }));
    for (const it of items) if (fs.existsSync(it.outPath) && fs.statSync(it.outPath).size > 64) out[it.clip] = { ok: true, file: this.rel(it.outPath) };
    const missing = items.filter(it => !out[it.clip]);
    if (!missing.length) return out;
    const bp = await this.ensureBundle(bundle);
    const res = await runPython({ op: 'audio', bundlePath: bp, items: missing.map(it => ({ clip: it.clip, outPath: it.outPath })) }, { timeoutMs: 900000 });
    for (const r of res?.clips || []) {
      if (!r.ok || !r.path) continue;
      const orig = missing.find(m => m.clip.toLowerCase() === String(r.name).toLowerCase()) || missing.find(m => m.outPath === r.path);
      if (orig) out[orig.clip] = { ok: true, file: this.rel(path.resolve(String(r.path))) };
    }
    for (const it of missing) if (!out[it.clip]) out[it.clip] = { ok: false, error: res?.clips?.find((c: any) => String(c.name).toLowerCase() === it.clip.toLowerCase())?.error || '音频未找到' };
    return out;
  }

  async exportSpines(list: Array<{ bundle: string; asset: string; defaultIdle?: string }>): Promise<Record<string, Record<string, unknown>>> {
    const out: Record<string, Record<string, unknown>> = {};
    const byBundle = new Map<string, Array<{ bundle: string; asset: string; defaultIdle?: string }>>();
    for (const item of list) {
      const key = `${item.bundle}\n${item.asset}`;
      if (fs.existsSync(path.join(this.libraryDir, spineJsonRel(item.bundle, item.asset)))
        && fs.existsSync(path.join(this.libraryDir, spineAtlasRel(item.bundle, item.asset)))
        && fs.existsSync(path.join(this.libraryDir, spineInfoRel(item.bundle, item.asset)))) {
        const info = readJsonFile<any>(path.join(this.libraryDir, spineInfoRel(item.bundle, item.asset)), {});
        out[key] = this.spineResponse(item.bundle, item.asset, info);
        continue;
      }
      const bk = item.bundle.toLowerCase();
      if (!byBundle.has(bk)) byBundle.set(bk, []);
      byBundle.get(bk)!.push(item);
    }
    for (const items of byBundle.values()) {
      const bundle = items[0].bundle;
      let bp = '';
      try { bp = await this.ensureBundle(bundle); }
      catch (err: any) {
        for (const it of items) out[`${it.bundle}\n${it.asset}`] = { ok: false, error: err?.message || String(err) };
        continue;
      }
      const res = await runPython({
        op: 'spine', bundlePath: bp,
        items: items.map(it => {
          const base = path.join(this.libraryDir, 'media', 'spine', slug(bundle), slug(it.asset));
          return {
            asset: it.asset, defaultIdle: it.defaultIdle || '',
            outDir: base,
            jsonFile: path.basename(spineJsonRel(it.bundle, it.asset)),
            atlasFile: path.basename(spineAtlasRel(it.bundle, it.asset)),
            infoFile: path.basename(spineInfoRel(it.bundle, it.asset)),
          };
        }),
      }, { timeoutMs: 900000 });
      for (const it of items) {
        const r = res?.results?.[it.asset];
        if (r?.ok) out[`${it.bundle}\n${it.asset}`] = this.spineResponse(it.bundle, it.asset, r);
        else out[`${it.bundle}\n${it.asset}`] = { ok: false, error: r?.error || `Spine 导出失败：${it.asset}` };
      }
    }
    return out;
  }

  private spineResponse(bundle: string, asset: string, info: any): any {
    return {
      ok: true,
      kind: 'spine',
      bundle, asset,
      file: spineJsonRel(bundle, asset),
      atlas: spineAtlasRel(bundle, asset),
      animations: info.animations || [],
      skins: info.skins || [],
      defaultAnimation: info.defaultAnimation || (info.animations && info.animations[0]) || '',
      width: info.width || 0,
      height: info.height || 0,
    };
  }

  async resolve(kind: string, u: string, extra: { variant?: string } = {}): Promise<any> {
    const target = String(u || '').trim();
    if (!target || target.length > 500 || target.split('/').includes('..') || target.includes('\\')) throw new Error('无效的资源参数。');
    if (kind === 'icon') {
      return this.cached(`icon|${target}`, async () => {
        const file = await this.enqueueIcon(target);
        return { file, kind: 'image' };
      });
    }
    if (['bg', 'cg', 'tachie', 'image'].includes(kind)) {
      const group = this.imageGroup(kind);
      return this.cached(`${group}|${target}`, async () => {
        const r = await this.resolveImages(group, [target]);
        if (r[target]?.ok && r[target].file) return { ...r[target], kind: 'image' };
        throw new Error(r[target]?.error || '图片解析失败');
      });
    }
    if (kind === 'voice' || kind === 'bgm') {
      const fl = await this.getFileList();
      let bundle = 'bgm', clip = target;
      if (kind === 'voice') {
        const parts = splitBundleAsset(target, fl.names);
        if (!parts || !parts.asset) throw new Error(`语音路径无效：${target}`);
        bundle = parts.bundle; clip = parts.asset;
      } else {
        const parts = target.includes('/') ? splitBundleAsset(target, fl.names) : null;
        if (parts && parts.asset) { bundle = parts.bundle; clip = parts.asset; }
      }
      return this.cached(`${kind}|${bundle}|${clip}`, async () => {
        const r = await this.exportAudioClips(bundle, [clip], kind);
        if (r[clip]?.ok && r[clip].file) return { file: r[clip].file };
        throw new Error(r[clip]?.error || '音频解析失败');
      });
    }
    if (kind === 'spine') {
      const fl = await this.getFileList();
      const parts = splitBundleAsset(target, fl.names);
      if (!parts || !parts.asset) throw new Error(`Spine 路径无效：${target}`);
      const idle = extra.variant || '';
      return this.cached(`spine|${parts.bundle.toLowerCase()}|${parts.asset.toLowerCase()}|${idle}`, async () => {
        const r = await this.exportSpines([{ bundle: parts.bundle, asset: parts.asset, defaultIdle: idle }]);
        const hit = r[`${parts.bundle}\n${parts.asset}`];
        if (hit?.ok && typeof hit.file === 'string') return hit;
        throw new Error(String(hit?.error || 'Spine 解析失败'));
      });
    }
    throw new Error(`不支持的资源类型：${kind}`);
  }
}

interface PendingImg {
  u: string;
  cands: Array<{ bundle: string; asset: string }>;
  abs: string;
  relFile: string;
}

function buildPendingImages(flNames: string[], group: string, uList: string[], source: Source) {
  const result: Record<string, { ok: boolean; file?: string; width?: number; height?: number; error?: string }> = {};
  const extraBundles = group === 'cg' ? flNames.filter(n => /(^|\/)eventpreview\d*$/i.test(n)) : [];
  const pending: PendingImg[] = [];
  for (const u of uList) {
    if (result[u]) continue;
    const cands: Array<{ bundle: string; asset: string }> = [];
    for (const cand of String(u).split('|').map(s => s.trim()).filter(Boolean)) {
      const parts = splitBundleAsset(cand, flNames);
      if (parts && parts.asset) cands.push(parts);
      if ((!parts && cand && !cand.includes('/')) || (parts && parts.asset === '')) {
        let defaults: string[] = [];
        if (group === 'bg') defaults = flNames.filter(n => /(^|\/)bg$/i.test(n));
        else if (group === 'cg') defaults = ['eventpreview'];
        else defaults = ['cardimage0'];
        if (!defaults.length) defaults = ['bg'];
        for (const db of defaults) cands.push({ bundle: db, asset: cand });
        if (group === 'cg' && !cand.includes('/')) cands.push({ bundle: 'eventpreview2', asset: cand });
      }
      if (group === 'bg' && /[^\x20-\x7E]/.test(cand)) {
        // Localized script aliases such as '12黃昏' often reference base background '12'.
        const dm = /^(\d+)/.exec(cand);
        const bases = flNames.filter(n => /(^|\/)bg$/i.test(n));
        for (const asset of [cand, ...(dm ? [dm[1]] : [])]) {
          for (const b of bases) {
            if (!cands.some(c => c.bundle.toLowerCase() === b.toLowerCase() && c.asset.toLowerCase() === asset.toLowerCase())) {
              cands.push({ bundle: b, asset });
            }
          }
        }
      }
    }
    if (!cands.length) { result[u] = { ok: false, error: `资源路径无效：${u}` }; continue; }
    const abs = path.join(source.libraryDir, imageRel(group, cands[0].bundle, cands[0].asset));
    const relFile = source.rel(abs);
    if (fs.existsSync(abs) && fs.statSync(abs).size > 100) {
      result[u] = { ok: true, file: relFile };
      continue;
    }
    for (const eb of extraBundles) {
      if (!cands.some(c => c.bundle.toLowerCase() === eb.toLowerCase())) cands.push({ bundle: eb, asset: cands[0].asset });
    }
    pending.push({ u, cands, abs, relFile });
  }
  return { result, pending };
}

async function exportTextureBundle(source: Source, bundle: string, pairs: Array<{ p: PendingImg; cand: { bundle: string; asset: string } }>) {
  let bp = '';
  try { bp = await source.ensureBundle(bundle); }
  catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  try {
    const res = await runPython({
      op: 'texture', bundlePath: bp,
      items: pairs.map(({ cand, p }) => ({ asset: cand.asset, outPath: p.abs })),
    }, { timeoutMs: 600000 });
    return { ok: true, results: res?.results || {} };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function resolveImagesWith(source: Source, kind: string, uList: string[]): Promise<Record<string, { ok: boolean; file?: string; width?: number; height?: number; error?: string }>> {
  const fl = await source.getFileList();
  const group = source.imageGroup(kind);
  const { result, pending } = buildPendingImages(fl.names, group, uList, source);
  const remaining = new Map(pending.map(p => [p.u, p]));
  const bundlesLower = fl.names.map(n => ({ raw: n, lower: n.toLowerCase() }));
  const tried = new Map<string, Set<string>>();
  const maxCands = Math.max(1, ...pending.map(p => p.cands.length));
  void bundlesLower;
  for (let pass = 0; pass < maxCands && remaining.size; pass++) {
    // Round-based: every item tries its Nth candidate in priority order per round, grouped by bundle.
    const rounds = new Map<string, { raw: string; pairs: Array<{ p: PendingImg; cand: { bundle: string; asset: string } }> }>();
    for (const p of remaining.values()) {
      const tSet = tried.get(p.u) || new Set<string>();
      tried.set(p.u, tSet);
      const cand = p.cands.find(c => !tSet.has(c.bundle.toLowerCase() + '/' + c.asset.toLowerCase()));
      if (!cand) continue;
      tSet.add(cand.bundle.toLowerCase() + '/' + cand.asset.toLowerCase());
      const bk = cand.bundle.toLowerCase();
      if (!rounds.has(bk)) rounds.set(bk, { raw: cand.bundle, pairs: [] });
      rounds.get(bk)!.pairs.push({ p, cand });
    }
    if (!rounds.size) break;
    for (const { raw, pairs } of rounds.values()) {
      const out = await exportTextureBundle(source, raw, pairs);
      for (const { p, cand } of pairs) {
        const r = out.ok ? out.results?.[cand.asset] : null;
        if (out.ok && r?.ok) {
          result[p.u] = { ok: true, file: p.relFile, width: r.width, height: r.height };
          remaining.delete(p.u);
        } else {
          result[p.u] = { ok: false, error: out.error || r?.error || '图片导出失败' };
        }
      }
    }
  }
  for (const u of Object.keys(result)) if (result[u].ok) delete result[u].error;
  for (const p of remaining.values()) if (!result[p.u]?.ok) result[p.u] = { ok: false, error: result[p.u]?.error || `图片未找到：${p.cands[0].asset}` };
  return result;
}

const sources = new Map<string, Source>();

export function getSource(root: string, fetchResource?: FetchFn): Source {
  const key = path.resolve(root);
  let s = sources.get(key);
  if (!s || (fetchResource && s.fetchResource !== fetchResource)) {
    // SAFETY: Node 22 global fetch has a compatible signature with our FetchFn (url, init) => Promise<Response>.
    s = new Source(key, fetchResource || (globalThis.fetch.bind(globalThis) as unknown as FetchFn));
    sources.set(key, s);
  }
  return s;
}
