import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { BUNDLE_ROOT, CDN_ROOT, coalesceByKey, ensureDir, fetchBuffer, fileExists, writeFileAtomic } from './source.ts';

/** Cocos Creator 2.4 自定义序列化（pack / 单资产）反序列化，逐行等价于 cocos_unpack.py。 */

function clsName(c: any): string {
  return typeof c === 'string' ? c : Array.isArray(c) ? String(c[0]) : String(c);
}

const VALUE_MAPS_A: Record<number, [string, number][]> = {
  0: [['x', 1], ['y', 2]],
  1: [['x', 1], ['y', 2], ['z', 3]],
  2: [['x', 1], ['y', 2], ['z', 3], ['w', 4]],
  4: [['_val', 1]],
  5: [['width', 1], ['height', 2]],
  6: [['x', 1], ['y', 2], ['width', 3], ['height', 4]]
};
const VALUE_MAPS_8: Record<number, [string, number][]> = {
  0: [['x', 1], ['y', 2]],
  1: [['x', 1], ['y', 2], ['z', 3]],
  2: [['x', 1], ['y', 2], ['z', 3], ['w', 4]],
  5: [['width', 1], ['height', 2]],
  6: [['x', 1], ['y', 2], ['width', 3], ['height', 4]]
};

function isInt(n: any): n is number {
  return typeof n === 'number' && Number.isInteger(n);
}

function deserializeTail(uuids: any[], strings: any[], classes: any[], resolvedMasks: any[][], tail: any[]): [any[], number] {
  const rawInstances = tail[0] || [];
  const instances: any[] = rawInstances.map((x: any) => (Array.isArray(x) ? x.slice() : x));
  const instTypes: any = tail[1];
  const typedRefs: any[] | null = Array.isArray(tail[2]) ? tail[2].slice() : null;
  const uuidObjList: any[] = Array.isArray(tail[3]) ? tail[3].slice() : [];
  const uuidPropList: any[] = Array.isArray(tail[4]) ? tail[4].slice() : [];
  const uuidList: any[] = Array.isArray(tail[5]) ? tail[5].slice() : [];

  const dispatchE = (h: number, e: any, i: any, n: any): void => {
    switch (h) {
      case 0:
        e[i] = n;
        break;
      case 1:
        if (n >= 0) {
          e[i] = instances[n];
        } else if (typedRefs) {
          typedRefs[3 * (-n - 1)] = e;
        }
        break;
      case 2:
        e[i] = n;
        for (let s = 0; s < n.length; s++) dispatchE(1, n, s, n[s]);
        break;
      case 3:
        e[i] = n;
        for (let s = 0; s < n.length; s++) dispatchE(6, n, s, n[s]);
        break;
      case 4:
        e[i] = A(n);
        break;
      case 5: {
        const o: any = {};
        for (const [k, p] of VALUE_MAPS_A[n[0]] || []) o[k] = n[p];
        e[i] = o;
        break;
      }
      case 6:
        e[i] = null;
        uuidObjList[n] = e;
        break;
      case 7:
        e[i] = n;
        break;
      case 8: {
        const o: any = {};
        for (const [k, p] of VALUE_MAPS_8[n[0]] || []) o[k] = n[p];
        e[i] = o;
        break;
      }
      case 9:
        e[i] = n;
        for (let s = 0; s < n.length; s++) e[i][s] = A(n[s]);
        break;
      case 10: {
        const cl = classes[n[0]];
        e[i] = { __type__: clsName(cl), _data: n[1] };
        break;
      }
      case 11: {
        const r = n[0];
        e[i] = r;
        for (let s = 1; s < n.length; s += 3) dispatchE(n[s + 1], r, n[s], n[s + 2]);
        break;
      }
      case 12: {
        const r = n[0];
        e[i] = r;
        for (let s = 0; s < r.length; s++) {
          const o = r[s];
          const a = n[s + 1];
          if (a !== 0) dispatchE(a, r, s, o);
        }
        break;
      }
      default:
        e[i] = n;
    }
  };

  const A = (e: any[]): any => {
    const i = resolvedMasks[e[0]];
    const n = i[0];
    const r: any = { __type__: clsName(n) };
    const s = Array.isArray(n) && n.length > 1 && Array.isArray(n[1]) ? n[1] : [];
    const o = Array.isArray(n) && n.length > 2 && isInt(n[2]) ? n[2] : 0;
    const a = i[i.length - 1];
    let c = 1;
    while (c < a) {
      r[s[i[c]]] = e[c];
      c += 1;
    }
    while (c < e.length) {
      const l = s[i[c]];
      const h = n[i[c] + o];
      dispatchE(h, r, l, e[c]);
      c += 1;
    }
    return r;
  };

  const n = instTypes === 0 ? 0 : (Array.isArray(instTypes) ? instTypes.length : 0);
  const last = instances.length ? instances[instances.length - 1] : undefined;
  let s = instances.length - n;
  let r = 0;
  if (!isInt(last)) {
    r = 0;
  } else {
    r = last < 0 ? ~last : last;
    s -= 1;
  }
  for (let o = 0; o < s; o++) instances[o] = A(instances[o]);
  for (let c = 0; c < n; c++) {
    const l = instTypes[c];
    const h = instances[s + c];
    if (l >= 0) {
      instances[s + c] = { __type__: clsName(classes[l]), _data: h };
    } else {
      dispatchE(~l, instances, s + c, h);
    }
  }

  if (typedRefs && typedRefs.length) {
    const total = 3 * typedRefs[typedRefs.length - 1];
    let rr = 0;
    while (rr < total) {
      const holder = typedRefs[rr];
      const hObj = isInt(holder) ? instances[holder] : holder;
      const val = instances[typedRefs[rr + 2]];
      const c = typedRefs[rr + 1];
      const key = c >= 0 ? strings[c] : ~c;
      if (hObj && typeof hObj === 'object') {
        hObj[key as any] = val;
      }
      rr += 3;
    }
    while (rr + 2 < typedRefs.length) {
      const holder = typedRefs[rr];
      const hObj = isInt(holder) ? instances[holder] : holder;
      const val = instances[typedRefs[rr + 2]];
      const u = typedRefs[rr + 1];
      const key = u >= 0 ? strings[u] : ~u;
      if (hObj && typeof hObj === 'object') hObj[key as any] = val;
      rr += 3;
    }
  }

  const count = Math.min(uuidObjList.length, uuidPropList.length, uuidList.length);
  for (let aIdx = 0; aIdx < count; aIdx++) {
    let cObj: any = uuidObjList[aIdx];
    if (isInt(cObj)) cObj = cObj >= 0 && cObj < instances.length ? instances[cObj] : null;
    if (!cObj || typeof cObj !== 'object') continue;
    let prop: any = uuidPropList[aIdx];
    if (isInt(prop)) prop = prop >= 0 ? strings[prop] : ~prop;
    const uIdx = uuidList[aIdx];
    const uVal = isInt(uIdx) && uIdx >= 0 && uIdx < uuids.length ? uuids[uIdx] : uIdx;
    if (Array.isArray(cObj)) {
      const idx = isInt(prop) ? prop : parseInt(String(prop), 10);
      cObj[idx] = uVal;
    } else {
      cObj[prop] = uVal;
    }
  }
  return [instances, r];
}

export function deserializePack(data: any): any[] {
  if (!Array.isArray(data)) return [];
  const uuids = data[1] || [];
  const strings = data[2] || [];
  const classes = data[3] || [];
  const resolvedMasks = (data[4] || []).map((m: any[]) => [classes[m[0]], ...m.slice(1)]);
  const out: any[] = [];
  const subs = Array.isArray(data[5]) ? data[5] : [];
  for (const sub of subs) {
    const [insts, r] = deserializeTail(uuids, strings, classes, resolvedMasks, sub);
    if (isInt(r) && r >= 0 && r < insts.length) out.push(insts[r]);
    else out.push(insts.length ? insts[0] : null);
  }
  return out;
}

export function deserializeSingle(data: any): any {
  if (!Array.isArray(data)) return data;
  const uuids = data[1] || [];
  const strings = data[2] || [];
  const classes = data[3] || [];
  const resolvedMasks = (data[4] || []).map((m: any[]) => [classes[m[0]], ...m.slice(1)]);
  const [insts, r] = deserializeTail(uuids, strings, classes, resolvedMasks, data.slice(5));
  if (isInt(r) && r >= 0 && r < insts.length) return insts[r];
  return insts[0];
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const IND = Array.from({ length: 36 }, (_, i) => i).filter(i => ![8, 13, 18, 23].includes(i));

export function decUuid(s: string): string {
  const clean = String(s || '').split('@')[0];
  if (clean.length === 36) return clean;
  if (clean.length < 22) return clean;
  const out = Array.from({ length: 36 }, () => '');
  out[0] = clean[0];
  out[1] = clean[1];
  let j = 2;
  for (let i = 2; i < clean.length; i += 2) {
    const l = B64.indexOf(clean[i]);
    const r = i + 1 < clean.length ? B64.indexOf(clean[i + 1]) : 0;
    for (const v of [l >> 2, ((l & 3) << 2) | (r >> 4), r & 15]) {
      if (j < 32) {
        out[IND[j]] = v.toString(16);
        j += 1;
      }
    }
  }
  for (const p of [8, 13, 18, 23]) out[p] = '-';
  return out.join('');
}

function numPair(v: any): [number, number] {
  if (Array.isArray(v)) return [Number(v[0] || 0), Number(v[1] || 0)];
  if (v && typeof v === 'object') return [Number(v.x || 0), Number(v.y || 0)];
  return [0, 0];
}

function numRect(v: any): [number, number, number, number] | null {
  if (Array.isArray(v)) return [Number(v[0] || 0), Number(v[1] || 0), Number(v[2] || 0), Number(v[3] || 0)];
  if (v && typeof v === 'object') return [Number(v.x || 0), Number(v.y || 0), Number(v.width || 0), Number(v.height || 0)];
  return null;
}

export interface SpriteFrameMeta {
  name: string;
  rect: [number, number, number, number];
  offset: [number, number];
  originalSize: [number, number];
  texUidx: number | null;
  rotated: boolean;
}

export interface TrsNode {
  tx: number; ty: number; sx: number; sy: number;
}

export function readTrs(node: any): TrsNode {
  const t = node?._trs;
  if (Array.isArray(t)) {
    return { tx: Number(t[0] || 0), ty: Number(t[1] || 0), sx: t[7] === undefined ? 1 : Number(t[7]), sy: t[8] === undefined ? 1 : Number(t[8]) };
  }
  return { tx: Number(node?.x || 0), ty: Number(node?.y || 0), sx: 1, sy: 1 };
}

const DEFAULT_BUNDLE_VER = '4913b';

/** Cocos 资源包索引与惰性加载器（带本地磁盘缓存）。 */
export class CocosBundle {
  root: string;
  fetchResource: any;
  raw: any = null;
  bundleVer = DEFAULT_BUNDLE_VER;
  uuids: string[] = [];
  types: string[] = [];
  paths: Record<string, [string, number]> = {};
  packs: Record<string, number[]> = {};
  iver = new Map<string, string>();
  nver = new Map<string, string>();
  uuidToUidx = new Map<string, number>();
  pathToUidx = new Map<string, number>();
  uidxToPath = new Map<number, string>();
  packOfUidx = new Map<number, string>();
  audioBySuffix = new Map<string, number[]>();

  private packCache = new Map<string, Map<number, any>>();
  private singleCache = new Map<number, any>();
  private texExtCache = new Map<number, string>();
  private texBufferCache = new Map<number, { buf: Buffer; file: string }>();
  private texOrder: number[] = [];
  private texSizeCache = new Map<number, { w: number; h: number }>();

  constructor(root: string, fetchResource: any) {
    this.root = root;
    this.fetchResource = fetchResource;
  }

  configPath() { return path.join(this.root, 'metadata/assetbundle_config.json'); }

  /** 从 index_jp.html -> settings.<hash>.js 探测最新 assetbundle 版本号，失败则用本地缓存或默认值。 */
  async detectBundleVersion(): Promise<string> {
    try {
      const htmlBuf = await fetchBuffer(this.fetchResource, `${CDN_ROOT}/index_jp.html`, { timeoutMs: 20000, retries: 1 });
      const html = htmlBuf.toString('utf8');
      const m = html.match(/settings\.([0-9a-z]+)\.js/i);
      const candidates: string[] = [];
      if (m) candidates.push(`${CDN_ROOT}/src/settings.${m[1]}.js`);
      candidates.push(`${CDN_ROOT}/src/settings.js`);
      for (const url of candidates) {
        try {
          const js = (await fetchBuffer(this.fetchResource, url, { timeoutMs: 15000, retries: 0 })).toString('utf8');
          const am = js.match(/assetbundle\s*:\s*["']([0-9a-z]+)["']/i) || js.match(/["']assetbundle["']\s*:\s*["']([0-9a-z]+)["']/);
          if (am) return am[1];
        } catch { /* next */ }
      }
    } catch { /* offline or blocked */ }
    const localVer = JSON.parse(fs.existsSync(path.join(this.root, 'metadata/assetbundle_version.json'))
      ? fs.readFileSync(path.join(this.root, 'metadata/assetbundle_version.json'), 'utf8') : '{}');
    return localVer.version || this.bundleVer || DEFAULT_BUNDLE_VER;
  }

  async init(options: { refreshConfig?: boolean; onProgress?: (msg: string) => void } = {}) {
    const cfgFile = this.configPath();
    const ver = await this.detectBundleVersion();
    const localMeta = fs.existsSync(path.join(this.root, 'metadata/assetbundle_version.json'))
      ? JSON.parse(fs.readFileSync(path.join(this.root, 'metadata/assetbundle_version.json'), 'utf8'))
      : { version: ver };
    const cachedVer = localMeta.version || this.bundleVer;

    let rawText: string | null = null;
    if (fileExists(cfgFile) && !options.refreshConfig && cachedVer === ver) {
      rawText = fs.readFileSync(cfgFile, 'utf8');
      this.bundleVer = cachedVer;
    } else {
      try {
        options.onProgress?.(`下载 Cocos 资源索引 config.${ver}.json`);
        const buf = await fetchBuffer(this.fetchResource, `${BUNDLE_ROOT}config.${ver}.json`, { timeoutMs: 120000 });
        rawText = buf.toString('utf8');
        writeFileAtomic(cfgFile, rawText);
        writeFileAtomic(path.join(this.root, 'metadata/assetbundle_version.json'), JSON.stringify({ version: ver }));
        this.bundleVer = ver;
      } catch (err) {
        if (!fileExists(cfgFile)) throw err;
        rawText = fs.readFileSync(cfgFile, 'utf8');
        const meta = JSON.parse(fs.readFileSync(path.join(this.root, 'metadata/assetbundle_version.json'), 'utf8'));
        this.bundleVer = meta.version || DEFAULT_BUNDLE_VER;
      }
    }
    this.raw = JSON.parse(rawText);
    this.loadFromRaw();
  }

  /** 允许直接注入本地已有的 assetbundle_config（测试 / 离线分析用）。 */
  loadFromRaw(configObj?: any) {
    this.raw = configObj || this.raw;
    if (!this.raw) throw new Error('assetbundle config 未加载');
    this.uuids = this.raw.uuids || [];
    this.types = this.raw.types || [];
    this.paths = this.raw.paths || {};
    this.packs = this.raw.packs || {};
    const vi = this.raw.versions?.import || [];
    const vn = this.raw.versions?.native || [];
    this.iver.clear();
    this.nver.clear();
    for (let i = 0; i < vi.length; i += 2) this.iver.set(String(vi[i]), String(vi[i + 1]));
    for (let i = 0; i < vn.length; i += 2) this.nver.set(String(vn[i]), String(vn[i + 1]));
    this.uuidToUidx.clear();
    this.pathToUidx.clear();
    this.uidxToPath.clear();
    this.packOfUidx.clear();
    this.audioBySuffix.clear();
    this.packCache.clear();
    this.singleCache.clear();

    for (let i = 0; i < this.uuids.length; i++) {
      const u = this.uuids[i];
      const base = u.split('@')[0];
      if (!this.uuidToUidx.has(base)) this.uuidToUidx.set(base, i);
      if (!this.uuidToUidx.has(u)) this.uuidToUidx.set(u, i);
      const hex = decUuid(u);
      if (!this.uuidToUidx.has(hex)) this.uuidToUidx.set(hex, i);
    }
    for (const [k, v] of Object.entries(this.paths)) {
      const uidx = Number(k);
      const p = v[0];
      this.pathToUidx.set(p, uidx);
      this.uidxToPath.set(uidx, p);
      if (p.startsWith('audios/')) {
        const suffix = p.slice(p.lastIndexOf('/'));
        const arr = this.audioBySuffix.get(suffix);
        if (arr) arr.push(uidx);
        else this.audioBySuffix.set(suffix, [uidx]);
      }
    }
    for (const [pk, members] of Object.entries(this.packs)) {
      for (const u of members) this.packOfUidx.set(Number(u), pk);
    }
  }

  typeName(uidx: number): string {
    const hit = this.paths[uidx];
    return hit ? (this.types[hit[1]] || '') : '';
  }

  findUidx(pathExact: string, prefix?: string): number | null {
    const direct = this.pathToUidx.get(pathExact);
    if (direct !== undefined) return direct;
    if (prefix) {
      for (const [p, u] of this.pathToUidx) {
        if (p.startsWith(prefix)) return u;
      }
    }
    return null;
  }

  findByPrefix(prefix: string, typeFilter?: string, limit = 50): number[] {
    const out: number[] = [];
    for (const [p, u] of this.pathToUidx) {
      if (!p.startsWith(prefix)) continue;
      if (typeFilter && this.typeName(u) !== typeFilter) continue;
      out.push(u);
      if (out.length >= limit) break;
    }
    return out;
  }

  findAudioUidx(name: string, kind: 'voice' | 'bgm' | 'se', scriptId?: string): number | null {
    // 优先精确路径
    const directPaths = kind === 'bgm'
      ? [`audios/bgm/${name}`, `audios/bgm/${String(name).toLowerCase()}`]
      : kind === 'se'
        ? [`audios/se/${name}`, `audios/se_browser/${name}`, `adventure/audios/se/${name}`]
        : [
          scriptId ? `audios/voice/adv/${scriptId}/${name}` : '',
          (() => {
            const m = String(name).match(/^vo_adv(\d+)_.*$/i);
            return m ? `audios/voice/char/${m[1]}/${name}` : '';
          })(),
          `audios/voice/adv/${name}`
        ].filter(Boolean);
    for (const p of directPaths) {
      const u = this.pathToUidx.get(p);
      if (u !== undefined) return u;
    }
    // 后缀索引 /audios/.../<name> 匹配
    const matches = this.audioBySuffix.get(`/${name}`);
    if (matches?.length) {
      if (kind === 'bgm') {
        const hit = matches.find(u => this.uidxToPath.get(u)?.startsWith('audios/bgm/'));
        if (hit !== undefined) return hit;
      } else if (kind === 'se') {
        const hit = matches.find(u => /audios\/se/.test(this.uidxToPath.get(u) || ''));
        if (hit !== undefined) return hit;
      } else {
        if (scriptId) {
          const inStory = matches.find(u => (this.uidxToPath.get(u) || '').includes(`/adv/${scriptId}/`));
          if (inStory !== undefined) return inStory;
        }
        const inAdv = matches.find(u => (this.uidxToPath.get(u) || '').startsWith('audios/voice/'));
        if (inAdv !== undefined) return inAdv;
      }
    }
    return null;
  }

  private importUrlForSingle(u: number): string {
    const hex = decUuid(this.uuids[u]);
    const ver = this.iver.get(String(u));
    return `${BUNDLE_ROOT}import/${hex.slice(0, 2)}/${hex}${ver ? `.${ver}` : ''}.json`;
  }

  private async loadRawJsonCached(url: string, cacheKey: string): Promise<any> {
    const cacheFile = path.join(this.root, 'cache/import', `${cacheKey}.json`);
    if (fileExists(cacheFile)) {
      try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* redownload */ }
    }
    const buf = await fetchBuffer(this.fetchResource, url, { timeoutMs: 120000 });
    const text = buf.toString('utf8');
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      writeFileAtomic(cacheFile, buf);
    }
    return parsed;
  }

  async getAsset(uidx: number): Promise<any> {
    if (uidx === null || uidx === undefined || Number.isNaN(Number(uidx))) return null;
    const u = Number(uidx);
    if (this.singleCache.has(u)) return this.singleCache.get(u);
    const pk = this.packOfUidx.get(u);
    if (pk) {
      await this.ensurePackLoaded(pk);
      return this.packCache.get(pk)?.get(u) ?? null;
    }
    const raw = await this.loadRawJsonCached(this.importUrlForSingle(u), decUuid(this.uuids[u]));
    const obj = deserializeSingle(raw);
    if (this.singleCache.size > 3000) {
      const first = this.singleCache.keys().next().value;
      if (first !== undefined) this.singleCache.delete(first);
    }
    this.singleCache.set(u, obj);
    return obj;
  }

  private async ensurePackLoaded(pk: string): Promise<void> {
    if (this.packCache.has(pk)) return;
    const ver = this.iver.get(pk) || '';
    const url = `${BUNDLE_ROOT}import/${pk.slice(0, 2)}/${pk}${ver ? `.${ver}` : ''}.json`;
    const raw = await this.loadRawJsonCached(url, pk);
    const map = new Map<number, any>();
    if (Array.isArray(raw)) {
      const objs = deserializePack(raw);
      (this.packs[pk] || []).forEach((mu, idx) => map.set(Number(mu), objs[idx] ?? null));
    }
    this.packCache.set(pk, map);
    while (this.packCache.size > 100) {
      const oldest = this.packCache.keys().next().value;
      if (oldest === undefined || oldest === pk) break;
      this.packCache.delete(oldest);
    }
  }

  /** 预加载一批 uidx 所在 pack/单资产，之后 refSync 可直接同步返回。 */
  async preload(uids: number[]): Promise<void> {
    const needPacks = new Set<string>();
    const singles: number[] = [];
    for (const u of new Set(uids.map(Number))) {
      const pk = this.packOfUidx.get(u);
      if (pk) {
        if (!this.packCache.has(pk)) needPacks.add(pk);
      } else if (!this.singleCache.has(u)) {
        singles.push(u);
      }
    }
    // 并发加载 pack
    let cursor = 0;
    const packList = [...needPacks];
    await Promise.all(Array.from({ length: Math.min(12, Math.max(1, packList.length)) }, async () => {
      while (cursor < packList.length) {
        await this.ensurePackLoaded(packList[cursor++]);
      }
    }));
    cursor = 0;
    await Promise.all(Array.from({ length: Math.min(16, Math.max(1, singles.length)) }, async () => {
      while (cursor < singles.length) {
        await this.getAsset(singles[cursor++]);
      }
    }));
  }

  private getAssetSync(u: number): any {
    const pk = this.packOfUidx.get(u);
    if (pk) {
      const m = this.packCache.get(pk);
      return m ? (m.get(u) ?? null) : null;
    }
    return this.singleCache.get(u) ?? null;
  }

  /** 同步 ref（调用前先 await preload 相关 uidx，或直接引用已反序列化 pack 内的对象）。 */
  refSync(val: any): any {
    if (val && typeof val === 'object') {
      if (val.__uuid__) return this.refSync(val.__uuid__);
      return val;
    }
    if (typeof val !== 'string') return null;
    const u = this.uuidToUidx.get(val.split('@')[0]) ?? this.uuidToUidx.get(val);
    if (u === undefined) return null;
    return this.getAssetSync(u);
  }

  spriteFrameMeta(sf: any): SpriteFrameMeta | null {
    if (!sf || typeof sf !== 'object') return null;
    const d = sf._data && typeof sf._data === 'object' && (sf._data.rect || sf._data.originalSize) ? sf._data : sf;
    const rect = numRect(d.rect);
    if (!rect) return null;
    const offset = numPair(d.offset);
    const originalSize: [number, number] = d.originalSize ? numPair(d.originalSize) : [rect[2], rect[3]];
    const texRef = sf._textureSetter || sf._texture || (d._textureSetter ?? null);
    let texUidx: number | null = null;
    if (typeof texRef === 'string') {
      texUidx = this.uuidToUidx.get(texRef.split('@')[0]) ?? this.uuidToUidx.get(texRef) ?? null;
    } else if (texRef && typeof texRef === 'object' && texRef.__uuid__) {
      texUidx = this.uuidToUidx.get(texRef.__uuid__) ?? null;
    }
    const rotated = Boolean(d.rotated || sf.rotated || sf._rotated || d._rotated);
    return { name: String(d.name || ''), rect, offset, originalSize, texUidx, rotated };
  }

  /** 获取 SpriteFrame 元数据（支持传入 uuid 字符串或对象，必要时先 await preload）。 */
  async getSpriteFrameMeta(sfRef: any): Promise<SpriteFrameMeta | null> {
    if (!sfRef) return null;
    let sfObj: any = sfRef;
    if (typeof sfRef === 'string') {
      const u = this.uuidToUidx.get(sfRef.split('@')[0]) ?? this.uuidToUidx.get(sfRef);
      if (u === undefined) return null;
      sfObj = await this.getAsset(u);
    } else if (sfRef.__uuid__) {
      return this.getSpriteFrameMeta(sfRef.__uuid__);
    }
    if (!sfObj) return null;
    return this.spriteFrameMeta(sfObj);
  }

  /** 收集对象中所有嵌套引用的压缩 uuid（字符串），用于 preload。 */
  collectUuidsFromNode(node: any, out = new Set<number>(), visited = new Set<any>()): Set<number> {
    if (!node || typeof node !== 'object') return out;
    if (visited.has(node)) return out;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) this.collectUuidsFromNode(item, out, visited);
      return out;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '_parent' || k === 'node' || k === '_prefab') continue;
      if (typeof v === 'string') {
        const u = this.uuidToUidx.get(v.split('@')[0]) ?? this.uuidToUidx.get(v);
        if (u !== undefined && !this.packOfUidx.has(u)) {
          // 只预加载非 Texture2D 资产（Texture2D 单资产存在时反序列化无意义但安全）
          const tn = this.typeName(u);
          if (tn && tn !== 'cc.Texture2D' && tn !== 'cc.AudioClip') out.add(u);
        }
      } else if (typeof v === 'object') {
        this.collectUuidsFromNode(v, out, visited);
      }
    }
    return out;
  }

  private async getTextureBinary(texUidx: number): Promise<{ buf: Buffer; file: string }> {
    const cached = this.texBufferCache.get(texUidx);
    if (cached) return cached;
    const texDir = path.join(this.root, 'cache/tex');
    ensureDir(texDir);
    for (const ext of ['.jpg', '.png', '.webp']) {
      const f = path.join(texDir, `${texUidx}${ext}`);
      if (fileExists(f)) {
        const buf = fs.readFileSync(f);
        this.rememberTexBuf(texUidx, { buf, file: f });
        return { buf, file: f };
      }
    }
    const hex = decUuid(this.uuids[texUidx]);
    const ver = this.nver.get(String(texUidx));
    const base = `${BUNDLE_ROOT}native/${hex.slice(0, 2)}/${hex}${ver ? `.${ver}` : ''}`;
    const order = this.texExtCache.get(texUidx) === '.png' ? ['.png', '.jpg'] : ['.jpg', '.png'];
    let lastErr: any = null;
    for (const ext of order) {
      try {
        const buf = await fetchBuffer(this.fetchResource, `${base}${ext}`, { timeoutMs: 120000 });
        const file = path.join(texDir, `${texUidx}${ext}`);
        writeFileAtomic(file, buf);
        this.texExtCache.set(texUidx, ext);
        this.rememberTexBuf(texUidx, { buf, file });
        return { buf, file };
      } catch (err: any) {
        lastErr = err;
        if (!err?.notFound && err?.status !== 403) throw err;
      }
    }
    throw lastErr || new Error(`纹理下载失败 texUidx=${texUidx}`);
  }

  private rememberTexBuf(texUidx: number, entry: { buf: Buffer; file: string }) {
    this.texBufferCache.set(texUidx, entry);
    this.texOrder.push(texUidx);
    while (this.texOrder.length > 24) {
      const oldest = this.texOrder.shift()!;
      if (oldest !== texUidx) this.texBufferCache.delete(oldest);
    }
  }

  /** 从纹理中裁出 SpriteFrame 并编码保存。format: webp（保 alpha、小体积）/ png / jpeg。 */
  private readonly sfInFlight = new Map<string, Promise<{ meta: SpriteFrameMeta; width: number; height: number } | null>>();

  async extractSpriteFrame(sfRef: any, outFile: string, format: 'webp' | 'png' | 'jpeg' = 'webp', quality = 90, force = false): Promise<{ meta: SpriteFrameMeta; width: number; height: number } | null> {
    if (!force && fileExists(outFile)) {
      const meta0 = await this.getSpriteFrameMeta(sfRef);
      if (meta0) return { meta: meta0, width: meta0.rect[2], height: meta0.rect[3] };
    }
    const key = force ? `${outFile}|force` : outFile;
    return coalesceByKey(this.sfInFlight, key, () => this.extractSpriteFrameInner(sfRef, outFile, format, quality, force));
  }

  private async extractSpriteFrameInner(sfRef: any, outFile: string, format: 'webp' | 'png' | 'jpeg', quality: number, force = false): Promise<{ meta: SpriteFrameMeta; width: number; height: number } | null> {
    const meta = await this.getSpriteFrameMeta(sfRef);
    if (!meta || !meta.texUidx) return null;
    if (!force && fileExists(outFile)) return { meta, width: meta.rect[2], height: meta.rect[3] };
    const { buf } = await this.getTextureBinary(meta.texUidx);
    let size = this.texSizeCache.get(meta.texUidx);
    if (!size) {
      const imgMeta = await sharp(buf).metadata();
      size = { w: imgMeta.width || 0, h: imgMeta.height || 0 };
      this.texSizeCache.set(meta.texUidx, size);
    }
    const [rx, ry, rw, rh] = meta.rect.map(Math.round);
    if (rw <= 0 || rh <= 0) return null;
    const left = Math.max(0, Math.min(rx, Math.max(0, size.w - 1)));
    const top = Math.max(0, Math.min(ry, Math.max(0, size.h - 1)));
    // Cocos AutoAtlas rotated=1：纹理上实际占用宽高互换（rh × rw），恢复正立需逆时针旋转 90°（sharp rotate(-90)）
    const width = Math.min(meta.rotated ? rh : rw, size.w - left);
    const height = Math.min(meta.rotated ? rw : rh, size.h - top);
    let pipeline = sharp(buf).extract({ left, top, width, height });
    if (meta.rotated) pipeline = pipeline.rotate(-90);
    if (format === 'webp') pipeline = pipeline.webp({ quality, effort: 4 });
    else if (format === 'jpeg') pipeline = pipeline.jpeg({ quality });
    else pipeline = pipeline.png({ compressionLevel: 6 });
    const outBuf = await pipeline.toBuffer();
    writeFileAtomic(outFile, outBuf);
    return { meta, width, height };
  }

  /** 直接复制原始纹理（当 rect 为完整贴图且无需透明裁切时最快最清晰），否则裁切。 */
  async extractFullOrRect(sfRef: any, outBaseFileWithoutExt: string, preferJpeg = true): Promise<string | null> {
    const meta = await this.getSpriteFrameMeta(sfRef);
    if (!meta || !meta.texUidx) return null;
    if (!meta.rotated) {
      for (const ext of ['.jpg', '.webp', '.png']) {
        if (fileExists(`${outBaseFileWithoutExt}${ext}`)) return `${outBaseFileWithoutExt}${ext}`;
      }
    }
    const { buf, file: srcFile } = await this.getTextureBinary(meta.texUidx);
    const size = await sharp(buf).metadata();
    const [rx, ry, rw, rh] = meta.rect.map(Math.round);
    const [ox, oy] = meta.offset;
    if (rx === 0 && ry === 0 && rw === size.width && rh === size.height && ox === 0 && oy === 0 && srcFile.endsWith('.jpg')) {
      const dest = `${outBaseFileWithoutExt}.jpg`;
      if (!fileExists(dest)) {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(srcFile, dest);
      }
      return dest;
    }
    const dest = `${outBaseFileWithoutExt}.${preferJpeg ? 'jpg' : 'webp'}`;
    await this.extractSpriteFrame(sfRef, dest, preferJpeg ? 'jpeg' : 'webp', 88, meta.rotated);
    return dest;
  }

  /** 解析音频 native 下载地址并保存到 destDir，返回本地绝对路径（或 null）。 */
  async downloadAudioClip(audioUidx: number, destDir: string, preferredBaseName?: string): Promise<string | null> {
    const obj = await this.getAsset(audioUidx);
    let ext = '.mp3';
    if (obj && typeof obj._native === 'string' && obj._native.startsWith('.')) ext = obj._native;
    const baseName = (preferredBaseName || this.uidxToPath.get(audioUidx)?.split('/').pop() || String(audioUidx)).replace(/[^0-9A-Za-z_.-]/g, '_');
    const localFile = path.join(destDir, `${baseName}${ext}`);
    if (fileExists(localFile)) return localFile;
    const hex = decUuid(this.uuids[audioUidx]);
    const ver = this.nver.get(String(audioUidx));
    const stem = `${BUNDLE_ROOT}native/${hex.slice(0, 2)}/${hex}${ver ? `.${ver}` : ''}`;
    for (const e of new Set([ext, '.mp3', '.ogg', '.wav'])) {
      const dest = path.join(destDir, `${baseName}${e}`);
      try {
        const buf = await fetchBuffer(this.fetchResource, `${stem}${e}`, { timeoutMs: 120000 });
        writeFileAtomic(dest, buf);
        return dest;
      } catch (err: any) {
        if (!err?.notFound && err?.status !== 403) throw err;
      }
    }
    return null;
  }
}
