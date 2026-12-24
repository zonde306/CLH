import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const DEFAULT_BUILD_BASE = 'https://game.sweet-home-maid.com/r/7LCHDxB8msHV';
export const GADGET_PAGE_URL = 'https://api.sweet-home-maid.com/game-r';
export const DEFAULT_SETTINGS_HASH = '6c894';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const INDICES = Array.from({ length: 36 }, (_, i) => i).filter(i => ![8, 13, 18, 23].includes(i));

/** Decode Cocos compressed UUID (22/23 chars, optional @suffix) into a 36-char UUID. */
export function decodeUuid(value: string): string {
  const s = String(value || '').split('@')[0];
  if (s.length === 36) return s;
  const out = new Array<string>(36).fill('');
  out[0] = s[0]; out[1] = s[1];
  let j = 2;
  for (let i = 2; i < s.length; i += 2) {
    const l = B64.indexOf(s[i]);
    const r = i + 1 < s.length ? B64.indexOf(s[i + 1]) : 0;
    for (const v of [l >> 2, ((l & 3) << 2) | (r >> 4), r & 15]) {
      if (j < 32) out[INDICES[j++]] = (v < 0 ? 0 : v).toString(16);
    }
  }
  for (const p of [8, 13, 18, 23]) out[p] = '-';
  return out.join('');
}

export function readJson<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function hashShort(text: string, len = 12): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const hex = h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0');
  return hex.slice(0, len);
}

export function safeSlug(text: string): string {
  const clean = String(text || '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return clean || hashShort(String(text));
}

export function imageRelFor(fullPath: string, ext: string): string {
  return `images/${safeSlug(fullPath)}.${ext}`;
}
export function audioRelFor(fullPath: string): string {
  return `audio/${safeSlug(fullPath)}.mp3`;
}
export function voiceRelFor(fullPath: string): string {
  return `voices/${safeSlug(fullPath)}.mp3`;
}
export function modelDirRel(fullPath: string): string {
  return `models/${safeSlug(fullPath)}`;
}

export async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function fetchWithRetry(fetchResource: any, url: string, attempts = 3): Promise<Response> {
  let lastError: any;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchResource(url, { headers: { 'accept-encoding': 'identity', 'user-agent': 'Mozilla/5.0' } });
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status} ${url}`);
      if (res.status !== 403 && res.status < 500 && res.status !== 429) break;
    } catch (error) {
      lastError = error;
    }
    await new Promise(r => setTimeout(r, 300 * (i + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export interface BundleEntry {
  uidx: number;
  path: string;
  type: string;
  uuid: string;
  impVer?: string;
  natVer?: string;
}

interface CachedBundleConfig {
  bundle: string;
  bundleVer: string;
  uuids: string[];
  paths: Record<string, [string, number, ...any[]]>;
  types: string[];
  impVer: Record<string, string>;
  natVer: Record<string, string>;
}

/** Extract the text of a cc.TextAsset from a Cocos import JSON. */
export function extractTextAsset(json: any): string {
  if (!json) throw new Error('空 TextAsset JSON');
  if (typeof json.text === 'string') return json.text;
  if (Array.isArray(json[5])) {
    for (const inst of json[5]) {
      if (Array.isArray(inst) && typeof inst[2] === 'string' && inst.length >= 3) return inst[2];
      if (inst && typeof inst.text === 'string') return inst.text;
    }
  }
  throw new Error('无法解析 TextAsset 内容');
}

/** Extract the value of a cc.JsonAsset from a Cocos import JSON. */
export function extractJsonAsset(json: any): any {
  if (json && typeof json.json !== 'undefined' && !Array.isArray(json)) return json.json;
  // Prefer class metadata field names when available: [["cc.JsonAsset", ["_name","json"], ...], ...]
  if (Array.isArray(json)) {
    const classes = json[3], insts = json[5];
    if (Array.isArray(classes) && Array.isArray(insts)) {
      for (const inst of insts) {
        if (!Array.isArray(inst) || inst.length < 3) continue;
        const cls = classes.find((c: any) => Array.isArray(c) && typeof c[1]?.[1] === 'string' && (c[0] === 'cc.JsonAsset' || c[1].includes('json')));
        if (cls && Array.isArray(cls[1])) {
          const pos = cls[1].indexOf('json');
          if (pos >= 0 && inst[pos + 1] !== undefined) return inst[pos + 1];
        }
        if (typeof inst[2] === 'object' && inst[2] !== null) return inst[2];
      }
    }
    for (const inst of Array.isArray(json[5]) ? json[5] : []) {
      if (Array.isArray(inst) && inst.length >= 3 && inst[2] !== null && typeof inst[2] === 'object') return inst[2];
    }
  }
  return null;
}

/** Extract SkeletonData fields (skeleton JSON + atlas text) from a sp.SkeletonData import JSON. */
export function extractSkeletonData(json: any): { skeletonJson: any; atlasText: string } {
  let skeletonJson: any = null, atlasText = '';
  const scan = (node: any, depth: number) => {
    if (depth > 4 || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string' && item.includes('.png') && item.includes('size:') && !atlasText) atlasText = item;
        else if (item && typeof item === 'object' && !Array.isArray(item) && (item.bones || item.skeleton || item.animations) && !skeletonJson) skeletonJson = item;
        else scan(item, depth + 1);
      }
    }
  };
  scan(json?.[5] ?? json, 0);
  if (!atlasText || !skeletonJson) throw new Error('SkeletonData 缺少图集文本或骨骼 JSON');
  return { skeletonJson, atlasText };
}

export class CdnClient {
  root: string;
  fetchResource: any;
  private buildBaseCache: string | null = null;
  private settingsCache: any = null;
  private bundleConfigs = new Map<string, CachedBundleConfig>();
  private bundleEntries = new Map<string, BundleEntry[]>();
  private masterBundlesCache: any[] | null = null;
  private inflight = new Map<string, Promise<any>>();

  /** Coalesce concurrent identical async tasks into a single promise. */
  coalesce<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const next = task().finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, next);
    return next;
  }

  constructor(root: string, fetchResource: any) {
    this.root = root;
    this.fetchResource = fetchResource || ((url: string, init?: any) => fetch(url, init));
  }

  private cacheFile(rel: string) { return path.join(this.root, 'metadata', rel); }

  async getBuildBase(force = false): Promise<string> {
    if (this.buildBaseCache && !force) return this.buildBaseCache;
    const metaFile = this.cacheFile('source.json');
    const meta = readJson<any>(metaFile, {});
    if (!force && meta?.buildBase) { this.buildBaseCache = meta.buildBase; return meta.buildBase; }
    let found = '';
    try {
      const res = await fetchWithRetry(this.fetchResource, GADGET_PAGE_URL, 2);
      const html = await res.text();
      const m = html.match(/https:\/\/game\.sweet-home-maid\.com\/[a-z]+\/[A-Za-z0-9_-]+\//);
      if (m) found = m[0].replace(/\/$/, '');
    } catch { /* fall back to known build path */ }
    const base = found || meta?.buildBase || DEFAULT_BUILD_BASE;
    writeJson(metaFile, { ...meta, buildBase: base });
    this.buildBaseCache = base;
    return base;
  }

  async getSettings(force = false): Promise<any> {
    if (this.settingsCache && !force) return this.settingsCache;
    const base = await this.getBuildBase();
    const file = this.cacheFile('source.json');
    const meta = readJson<any>(file, {});
    const hash = meta?.settingsHash || DEFAULT_SETTINGS_HASH;
    try {
      const res = await fetchWithRetry(this.fetchResource, `${base}/src/settings.${hash}.json`, 2);
      this.settingsCache = await res.json();
    } catch {
      if (meta?.settings?.bundleVers) { this.settingsCache = meta.settings; return meta.settings; }
      throw new Error('无法读取游戏 bundleVers 配置（settings.json）。');
    }
    writeJson(file, { ...meta, buildBase: base, settingsHash: hash, settings: this.settingsCache });
    return this.settingsCache;
  }

  async getBundleVersion(bundle: string): Promise<string> {
    const settings = await this.getSettings();
    return settings?.assets?.bundleVers?.[bundle] || '';
  }

  async loadBundleConfig(bundle: string, force = false): Promise<CachedBundleConfig> {
    if (!force && this.bundleConfigs.has(bundle)) return this.bundleConfigs.get(bundle)!;
    const ver = await this.getBundleVersion(bundle);
    const file = this.cacheFile(`bundle-configs/${bundle}.json`);
    if (!force) {
      const cached = readJson<CachedBundleConfig | null>(file, null);
      if (cached && cached.bundleVer === ver && Array.isArray(cached.uuids) && cached.paths) {
        this.bundleConfigs.set(bundle, cached);
        return cached;
      }
    }
    const base = await this.getBuildBase();
    const urls = [
      ver ? `${base}/assets/${bundle}/config.${ver}.json` : `${base}/assets/${bundle}/config.json`,
      `${base}/assets/${bundle}/config.json`
    ];
    let raw: any = null;
    for (const url of urls) {
      try {
        const res = await fetchWithRetry(this.fetchResource, url, 2);
        raw = await res.json();
        break;
      } catch { /* try fallback */ }
    }
    if (!raw) throw new Error(`无法下载 bundle 配置：${bundle}`);
    const vi = raw?.versions?.import || [], vn = raw?.versions?.native || [];
    const impVer: Record<string, string> = {}, natVer: Record<string, string> = {};
    for (let i = 0; i + 1 < vi.length; i += 2) impVer[vi[i]] = String(vi[i + 1]);
    for (let i = 0; i + 1 < vn.length; i += 2) natVer[vn[i]] = String(vn[i + 1]);
    const norm: CachedBundleConfig = {
      bundle,
      bundleVer: ver,
      uuids: (raw.uuids || []).map((u: string) => decodeUuid(u)),
      paths: raw.paths || {},
      types: raw.types || [],
      impVer,
      natVer
    };
    writeJson(file, norm);
    this.bundleConfigs.set(bundle, norm);
    return norm;
  }

  async listBundleEntries(bundle: string, force = false): Promise<BundleEntry[]> {
    if (!force && this.bundleEntries.has(bundle)) return this.bundleEntries.get(bundle)!;
    const cfg = await this.loadBundleConfig(bundle, force);
    const out: BundleEntry[] = [];
    for (const [key, val] of Object.entries(cfg.paths)) {
      const uidx = Number(key);
      out.push({
        uidx,
        path: String(val[0]),
        type: cfg.types[val[1]] || String(val[1]),
        uuid: cfg.uuids[uidx],
        impVer: cfg.impVer[String(uidx)],
        natVer: cfg.natVer[String(uidx)]
      });
    }
    this.bundleEntries.set(bundle, out);
    return out;
  }

  async getMasterBundles(force = false): Promise<any[]> {
    if (!force && this.masterBundlesCache) return this.masterBundlesCache;
    const file = this.cacheFile('master-bundles.json');
    if (!force) {
      const cached = readJson<any[] | null>(file, null);
      if (Array.isArray(cached) && cached.length) { this.masterBundlesCache = cached; return cached; }
    }
    const entries = await this.listBundleEntries('Master', force);
    const entry = entries.find(e => e.type === 'cc.JsonAsset') || entries[0];
    const json = await this.fetchImportJson('Master', entry);
    const data = extractJsonAsset(json);
    const list = Array.isArray(data) ? data : data?.bundles;
    if (!Array.isArray(list) || !list.length) throw new Error('Master bundles 索引为空');
    writeJson(file, list);
    this.masterBundlesCache = list;
    return list;
  }

  async importUrls(bundle: string, entry: { uuid: string; impVer?: string }): Promise<string[]> {
    const base = await this.getBuildBase();
    const prefix = `${base}/assets/${bundle}/import/${entry.uuid.slice(0, 2)}/${entry.uuid}`;
    return entry.impVer ? [`${prefix}.${entry.impVer}.json`, `${prefix}.json`] : [`${prefix}.json`];
  }

  async nativeUrls(bundle: string, entry: { uuid: string; natVer?: string }, ext: string): Promise<string[]> {
    const base = await this.getBuildBase();
    const prefix = `${base}/assets/${bundle}/native/${entry.uuid.slice(0, 2)}/${entry.uuid}`;
    return entry.natVer ? [`${prefix}.${entry.natVer}.${ext}`, `${prefix}.${ext}`] : [`${prefix}.${ext}`];
  }

  async fetchImportJson(bundle: string, entry: BundleEntry): Promise<any> {
    const urls = await this.importUrls(bundle, entry);
    for (const url of urls) {
      try {
        const res = await fetchWithRetry(this.fetchResource, url, 2);
        return await res.json();
      } catch { /* next */ }
    }
    throw new Error(`import JSON 下载失败：${bundle}:${entry.path}`);
  }

  /** Download a native binary, trying preferred extensions in order. */
  async fetchNativeBinary(bundle: string, entry: BundleEntry, exts: string[]): Promise<{ data: Buffer; ext: string }> {
    for (const ext of exts) {
      const urls = await this.nativeUrls(bundle, entry, ext);
      for (const url of urls) {
        try {
          const res = await fetchWithRetry(this.fetchResource, url, 2);
          const data = Buffer.from(await res.arrayBuffer());
          if (data.length) return { data, ext };
        } catch { /* try next */ }
      }
    }
    throw new Error(`native 文件下载失败（${exts.join('/')}）：${bundle}:${entry.path}`);
  }

  async resolveLogical(fullPath: string, preferredTypes: string[]): Promise<{ bundle: string; entry: BundleEntry } | null> {
    const bundles = await this.getMasterBundles();
    const master = bundles.find((it: any) => it && it.path && fullPath.startsWith(it.path));
    if (!master) return null;
    const rel = fullPath.slice(master.path.length).replace(/^\/+/, '');
    const baseName = rel.split('/').pop() || rel;
    const entries = await this.listBundleEntries(master.bundle);
    const candidates = [rel, baseName];
    const wanted = preferredTypes.map(t => t.toLowerCase());
    for (const cand of candidates) {
      for (const type of wanted) {
        const found = entries.find(e => e.path === cand && e.type.toLowerCase() === type);
        if (found) return { bundle: master.bundle, entry: found };
      }
      for (const type of wanted) {
        const found = entries.find(e => (e.path.endsWith('/' + cand) || e.path === cand) && e.type.toLowerCase() === type);
        if (found) return { bundle: master.bundle, entry: found };
      }
    }
    return null;
  }

  /** Resolve image native extension order from ImageAsset import fmt field. */
  async imageExtOrder(bundle: string, entry: BundleEntry): Promise<string[]> {
    if (entry.impVer !== undefined) {
      try {
        const json = await this.fetchImportJson(bundle, entry);
        const insts = Array.isArray(json?.[5]) ? json[5] : [];
        for (const inst of insts) {
          if (Array.isArray(inst)) {
            const fmtObj = inst.find((v: any) => v && typeof v === 'object' && typeof v.fmt === 'string');
            if (fmtObj) return fmtObj.fmt === '1' ? ['jpg', 'png'] : ['png', 'jpg'];
          }
        }
      } catch { /* default to png first */ }
    }
    return ['png', 'jpg'];
  }
}
