import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const BROWSER_BASE = 'https://prod-cdn-dmm.koihimetaisen.com/browser';
export const BUNDLE_PATH = 'remote/remoteAssets';
export const BUNDLE_BASE = `${BROWSER_BASE}/${BUNDLE_PATH}`;
export const VALID_SCOPES = ['all', 'portraits', 'cg', 'voices', 'stories'] as const;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const INDICES = Array.from({ length: 36 }, (_, i) => i).filter(i => ![8, 13, 18, 23].includes(i));

/** Decode a Cocos compressed UUID (22/23 chars) into a standard 36-char UUID. */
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
  out[8] = out[13] = out[18] = out[23] = '-';
  return out.join('');
}

export function readJson<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function fileExists(file: string): boolean {
  try { return fs.statSync(file).isFile() && fs.statSync(file).size > 0; } catch { return false; }
}

export async function mapLimit<T, R>(items: Iterable<T>, limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const list = Array.from(items);
  const results = new Array<R>(list.length);
  let cursor = 0;
  async function run() {
    for (;;) {
      const index = cursor++;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  }
  const n = Math.max(1, Math.min(limit, list.length || 1));
  await Promise.all(Array.from({ length: n }, () => run()));
  return results;
}

export interface CocosEntry {
  uidx: number;
  uuid: string;
  type: string;
  path: string;
}

export class CocosIndex {
  config: any;
  version: string;
  vImp: Record<number, string> = {};
  vNat: Record<number, string> = {};
  extMap: Record<number, string> = {};
  byPath = new Map<string, CocosEntry[]>();
  packOf = new Map<number, { packUuid: string; index: number }>();

  constructor(config: any, version: string) {
    this.config = config;
    this.version = version || config?._version || '';
    for (let i = 0; i < (config.versions?.import?.length || 0); i += 2) this.vImp[config.versions.import[i]] = config.versions.import[i + 1];
    for (let i = 0; i < (config.versions?.native?.length || 0); i += 2) this.vNat[config.versions.native[i]] = config.versions.native[i + 1];
    for (const [ext, ids] of Object.entries(config.extensionMap || {})) {
      for (const id of ids as number[]) this.extMap[Number(id)] = ext;
    }
    const uuids = config.uuids || [];
    for (const [k, e] of Object.entries(config.paths || {})) {
      const uidx = Number(k);
      const entry: CocosEntry = { uidx, uuid: decodeUuid(uuids[uidx]), type: config.types?.[e[1]] || '', path: e[0] };
      if (!this.byPath.has(e[0])) this.byPath.set(e[0], []);
      this.byPath.get(e[0])!.push(entry);
    }
    // Map uidx -> pack uuid string so packed entries can be fetched from their pack bundle.
    for (const [packUuid, indices] of Object.entries(config.packs || {})) {
      const arr = (Array.isArray(indices) ? indices : Object.values(indices || {})).map(Number);
      arr.forEach((idx, position) => this.packOf.set(idx, { packUuid, index: position }));
    }
  }

  entries(cocosPath: string, type?: string): CocosEntry[] {
    const list = this.byPath.get(cocosPath) || [];
    return type ? list.filter(e => e.type === type) : list;
  }

  find(cocosPath: string, type?: string): CocosEntry | null {
    const list = this.entries(cocosPath, type);
    return list[0] || null;
  }

  has(cocosPath: string, type?: string): boolean {
    return !!this.find(cocosPath, type);
  }

  importUrl(entry: CocosEntry, ext = '.json'): string {
    const v = this.vImp[entry.uidx] ? `.${this.vImp[entry.uidx]}` : '';
    return `${BUNDLE_BASE}/import/${entry.uuid.slice(0, 2)}/${entry.uuid}${v}${ext}`;
  }

  nativeUrl(entry: CocosEntry, ext: string): string {
    const v = this.vNat[entry.uidx] ? `.${this.vNat[entry.uidx]}` : '';
    return `${BUNDLE_BASE}/native/${entry.uuid.slice(0, 2)}/${entry.uuid}${v}${ext}`;
  }

  imageUrl(cocosPath: string): string | null {
    const entry = this.find(cocosPath, 'cc.ImageAsset') || this.find(cocosPath);
    return entry ? this.nativeUrl(entry, '.webp') : null;
  }

  audioUrl(cocosPath: string): string | null {
    const entry = this.find(cocosPath, 'cc.AudioClip') || this.find(cocosPath);
    return entry ? this.nativeUrl(entry, '.mp3') : null;
  }

  private async fetchPackJson(fetchResource: any, uidx: number): Promise<any | null> {
    const ref = this.packOf.get(uidx);
    if (!ref) return null;
    const { packUuid, index } = ref;
    const packIdx = (this.config.uuids || []).findIndex((u: string) => String(u).split('@')[0] === packUuid);
    if (packIdx < 0) return null;
    const v = this.vImp[packIdx] ? `.${this.vImp[packIdx]}` : '';
    const url = `${BUNDLE_BASE}/import/${packUuid.slice(0, 2)}/${packUuid}${v}.json`;
    const res = await fetchResource(url, { headers: { 'accept-encoding': 'identity' } });
    if (!res.ok) return null;
    const pack = await res.json();
    return Array.isArray(pack) ? pack[index] ?? null : null;
  }

  async fetchImportJson(fetchResource: any, entry: CocosEntry): Promise<any> {
    const altExt = this.extMap[entry.uidx];
    const urls = [this.importUrl(entry, '.json')];
    if (altExt && altExt !== '.json') urls.push(this.importUrl(entry, altExt));
    for (const url of urls) {
      const res = await fetchResource(url, { headers: { 'accept-encoding': 'identity' } });
      if (res.ok) return await res.json();
    }
    const packed = await this.fetchPackJson(fetchResource, entry.uidx);
    if (packed) return packed;
    throw new Error(`资源索引请求失败：${entry.path}`);
  }
}

/** Extract text from a Cocos cc.TextAsset serialized JSON. */
export function extractTextAsset(json: any): string {
  if (typeof json?.text === 'string') return json.text;
  // Cocos packed import format: [..., [instances]] where TextAsset instance is [typeIdx, _name, text]
  if (Array.isArray(json) && Array.isArray(json[5])) {
    for (const item of json[5]) {
      if (Array.isArray(item) && typeof item[2] === 'string') return item[2];
      if (item && typeof item.text === 'string') return item.text;
    }
  }
  if (json && typeof json.json === 'string') return json.json;
  const candidates = Array.isArray(json) ? json : [json];
  for (const item of candidates) {
    if (Array.isArray(item) && typeof item[2] === 'string') return item[2];
  }
  const visit = (node: any): string | null => {
    if (!node || typeof node !== 'object') return null;
    if (typeof node.text === 'string') return node.text;
    if (Array.isArray(node)) {
      for (const v of node) { const r = visit(v); if (typeof r === 'string') return r; }
      return null;
    }
    for (const k of ['text', 'data', 'json', 'content', '_text']) {
      if (typeof node[k] === 'string') return node[k];
    }
    for (const v of Object.values(node)) { const r = visit(v); if (r !== null) return r; }
    return null;
  };
  const found = visit(json?.[5] ?? json);
  if (found === null) throw new Error('无法解析 TextAsset 内容。');
  return found;
}

/** Extract data array/object from a Cocos cc.JsonAsset serialized JSON. */
export function extractJsonAsset(json: any): any {
  const unwrap = (v: any): any => {
    while (Array.isArray(v) && v.length === 1) v = v[0];
    if (v && !Array.isArray(v) && typeof v === 'object') {
      if (Array.isArray(v.data)) return v.data;
      if (v.data && typeof v.data === 'object') return unwrap(v.data);
    }
    return v;
  };
  if (json && !Array.isArray(json) && json.json !== undefined) {
    const v = unwrap(json.json);
    if (Array.isArray(v)) return v;
  }
  if (Array.isArray(json) && Array.isArray(json[5])) {
    for (const item of json[5]) {
      if (Array.isArray(item) && item.length >= 3 && item[2] !== null && typeof item[2] === 'object') {
        const v = unwrap(item[2]);
        if (Array.isArray(v)) return v;
      }
    }
  }
  const visit = (node: any, depth: number): any => {
    if (!node || typeof node !== 'object' || depth > 6) return undefined;
    if (!Array.isArray(node) && node.data !== undefined && (Array.isArray(node.data) || typeof node.data === 'object')) return node.data;
    if (Array.isArray(node)) {
      for (const v of node) { const r = visit(v, depth + 1); if (r !== undefined) return r; }
      return undefined;
    }
    for (const key of Object.keys(node)) {
      if (['__id__', '__type__', '_name'].includes(key)) continue;
      const r = visit(node[key], depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  const result = unwrap(visit(json, 0));
  if (result === undefined) throw new Error('无法解析 JsonAsset 内容。');
  return result;
}

async function fetchText(fetchResource: any, url: string): Promise<string> {
  const res = await fetchResource(url, { headers: { 'accept-encoding': 'identity' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return await res.text();
}

export async function discoverBundleVersion(fetchResource: any): Promise<string> {
  const html = await fetchText(fetchResource, `${BROWSER_BASE}/index.html`);
  const indexMatch = html.match(/System\.import\(['"]\.\/([^'"]+\.js)['"]\)/) || html.match(/index\.[a-z0-9]+\.js/);
  const indexFile = indexMatch ? (indexMatch[1] || indexMatch[0]).replace(/^\.\//, '') : 'index.14e8c.js';
  const indexJs = await fetchText(fetchResource, `${BROWSER_BASE}/${indexFile}`);
  const appFile = indexJs.match(/application\.[a-z0-9]+\.js/)?.[0];
  let settingsPath = indexJs.match(/src\/settings\.[a-z0-9]+\.json/)?.[0];
  if (appFile) {
    const appJs = await fetchText(fetchResource, `${BROWSER_BASE}/${appFile}`);
    settingsPath = appJs.match(/src\/settings\.[a-z0-9]+\.json/)?.[0] || settingsPath;
  }
  if (!settingsPath) throw new Error('未找到 Cocos settings.json 路径。');
  const settings = JSON.parse(await fetchText(fetchResource, `${BROWSER_BASE}/${settingsPath}`));
  const version = settings?.assets?.bundleVers?.remoteAssets;
  if (!version) throw new Error('未找到 remoteAssets 版本号。');
  return String(version);
}

function configCacheFile(root: string) { return path.join(root, 'metadata/cocos-config.json'); }

export async function loadIndex(root: string, fetchResource: any, { force = false }: { force?: boolean } = {}): Promise<CocosIndex> {
  const cached = readJson<any>(configCacheFile(root), null);
  let version = '';
  if (force || !cached?.config) {
    try { version = await discoverBundleVersion(fetchResource); }
    catch (error) { if (!cached?.config) throw error; version = cached.version; }
  } else {
    version = cached.version;
  }
  if (!force && cached?.config && cached.version === version) {
    return new CocosIndex(cached.config, version);
  }
  if (cached?.config && cached.version === version) return new CocosIndex(cached.config, version);
  const url = `${BUNDLE_BASE}/config.${version}.json`;
  const res = await fetchResource(url, { headers: { 'accept-encoding': 'identity' } });
  if (!res.ok) {
    if (cached?.config) return new CocosIndex(cached.config, cached.version);
    throw new Error(`下载 Cocos 资源清单失败：HTTP ${res.status}`);
  }
  const config = await res.json();
  writeAtomicFileSync(configCacheFile(root), JSON.stringify({ version, fetchedAt: new Date().toISOString(), config }));
  return new CocosIndex(config, version);
}

export async function fetchMasterTable(root: string, fetchResource: any, index: CocosIndex, name: string): Promise<any[]> {
  const file = path.join(root, 'metadata/master', `${name}.json`);
  const cached = readJson<any>(file, null);
  if (Array.isArray(cached)) return cached;
  const entry = index.find(`masterData/${name}`, 'cc.JsonAsset');
  if (!entry) throw new Error(`未找到主数据表：${name}`);
  const json = await index.fetchImportJson(fetchResource, entry);
  const data = extractJsonAsset(json);
  const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
  writeAtomicFileSync(file, JSON.stringify(rows));
  return rows;
}

export async function fetchScenarioText(root: string, fetchResource: any, index: CocosIndex, fileNm: string): Promise<string> {
  const safe = String(fileNm).replace(/[^A-Za-z0-9_-]/g, '');
  const file = path.join(root, 'metadata/scripts', `${safe}.txt`);
  if (fileExists(file)) return fs.readFileSync(file, 'utf8');
  const entry = index.find(`adv/scenario/${safe}`, 'cc.TextAsset');
  if (!entry) throw new Error(`未找到剧本：${safe}`);
  const json = await index.fetchImportJson(fetchResource, entry);
  const text = extractTextAsset(json);
  writeAtomicFileSync(file, text);
  return text;
}

/** Local library relative path for an image Cocos path (no extension). */
export function localImageRel(cocosPath: string): string {
  return `images/${cocosPath}.webp`;
}

/** Local library relative path for an audio Cocos path (sound/... -> audio/...). */
export function localAudioRel(cocosPath: string): string {
  const stripped = cocosPath.startsWith('sound/') ? cocosPath.slice(6) : cocosPath;
  return `audio/${stripped}.mp3`;
}

export interface LayoutRect { x: number; y: number; w: number; h: number; }

export interface PortraitLayout {
  canvasW: number;
  canvasH: number;
  bodies: string[];
  emotions: string[];
  elements: Record<string, LayoutRect & { image?: string }>;
}

export async function getPortraitLayout(root: string, fetchResource: any, index: CocosIndex, asset: string): Promise<PortraitLayout | null> {
  const safe = String(asset).replace(/[^A-Za-z0-9_-]/g, '');
  const file = path.join(root, 'metadata/layouts', `${safe}.json`);
  const cached = readJson<PortraitLayout | null>(file, null);
  if (cached && Array.isArray(cached.bodies)) return cached;
  const cocosPath = `adv/characters/${safe}/${safe}.layout`;
  const entry = index.find(cocosPath, 'cc.TextAsset');
  if (!entry) return null;
  try {
    const text = extractTextAsset(await index.fetchImportJson(fetchResource, entry));
    const raw = JSON.parse(text);
    const image = raw?.info?.canvas?.image || { w: 2000, h: 2000 };
    const rawElements = Array.isArray(raw?.root?.elements) ? raw.root.elements : [];
    const elements: PortraitLayout['elements'] = {};
    const bodies: string[] = [];
    const emotions: string[] = [];
    for (const el of rawElements) {
      const name = String(el?.name || '');
      const img = String(el?.image || '');
      if (!name) continue;
      elements[name] = { x: Number(el.x) || 0, y: Number(el.y) || 0, w: Number(el.w) || 0, h: Number(el.h) || 0, image: img };
      const bMatch = name.match(/^body_(\d+)$/) || img.match(/^body(\d+)$/);
      if (bMatch && !bodies.includes(bMatch[1])) bodies.push(bMatch[1]);
      const emMatch = name.match(/^emotion_(\d+)$/) || img.match(/^emotion(\d+)$/);
      if (emMatch && !emotions.includes(emMatch[1])) emotions.push(emMatch[1]);
    }
    bodies.sort((a, b) => Number(a) - Number(b));
    emotions.sort((a, b) => Number(a) - Number(b));
    const layout: PortraitLayout = { canvasW: Number(image.w) || 2000, canvasH: Number(image.h) || 2000, bodies: bodies.length ? bodies : ['1'], emotions: emotions.length ? emotions : ['1'], elements };
    writeAtomicFileSync(file, JSON.stringify(layout));
    return layout;
  } catch { return null; }
}

export function emotionRect(layout: PortraitLayout | null, emotionId: string): LayoutRect {
  if (layout) {
    const byName = layout.elements[`emotion_${emotionId}`] || layout.elements[`emotion${emotionId}`];
    if (byName && byName.w > 0 && byName.h > 0) return { x: byName.x, y: byName.y, w: byName.w, h: byName.h };
  }
  return { x: 940, y: 400, w: 120, h: 120 };
}

/** Download a native CDN asset (image .webp or audio .mp3) to library-relative destination. */
export async function downloadNativeTo(
  root: string,
  fetchResource: any,
  url: string | null,
  relFile: string,
  { retries = 3 }: { retries?: number } = {}
): Promise<'saved' | 'skipped'> {
  if (!url) throw new Error(`缺少下载地址：${relFile}`);
  const dest = path.join(root, 'library', relFile);
  if (fileExists(dest)) return 'skipped';
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetchResource(url, { headers: { 'accept-encoding': 'identity' } });
      if (res.status === 403 || res.status === 404) throw Object.assign(new Error(`HTTP ${res.status}`), { noRetry: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('空响应文件');
      writeAtomicFileSync(dest, buf);
      return 'saved';
    } catch (error: any) {
      if (error?.noRetry || attempt >= retries - 1) throw error;
      await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
    }
  }
}
