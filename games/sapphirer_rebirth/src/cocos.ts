import { RES_BASE } from './constants.ts';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const INDICES = Array.from({ length: 36 }, (_, i) => i).filter(i => ![8, 13, 18, 23].includes(i));

export function decodeUuid(value: string): string {
  const s = String(value || '').split('@')[0];
  if (s.length === 36) return s;
  const out = new Array<string>(36).fill('');
  out[0] = s[0] || ''; out[1] = s[1] || '';
  let j = 2;
  for (let i = 2; i < s.length; i += 2) {
    const l = B64.indexOf(s[i]);
    const r = i + 1 < s.length ? B64.indexOf(s[i + 1]) : 0;
    for (const v of [l >> 2, ((l & 3) << 2) | (r >> 4), r & 15]) {
      if (j < 32 && v >= 0) out[INDICES[j++]] = v.toString(16);
    }
  }
  out[8] = out[13] = out[18] = out[23] = '-';
  return out.join('');
}

export interface CocosEntry {
  uidx: number;
  uuid: string;
  type: string;
  path: string;
}

export class CocosIndex {
  config: any;
  vImp: Record<number, string> = {};
  vNat: Record<number, string> = {};
  uuids: string[] = [];
  byPath = new Map<string, CocosEntry[]>();
  byUuid = new Map<string, CocosEntry>();

  constructor(config: any) {
    this.config = config || {};
    this.uuids = this.config.uuids || [];
    for (let i = 0; i < (this.config.versions?.import?.length || 0); i += 2) {
      this.vImp[this.config.versions.import[i]] = this.config.versions.import[i + 1];
    }
    for (let i = 0; i < (this.config.versions?.native?.length || 0); i += 2) {
      this.vNat[this.config.versions.native[i]] = this.config.versions.native[i + 1];
    }
    const types: string[] = this.config.types || [];
    for (const [k, e] of Object.entries(this.config.paths || {})) {
      const uidx = Number(k);
      const pair: any[] = e as any[];
      const type = types[pair[1]] || '';
      const entry: CocosEntry = { uidx, uuid: decodeUuid(this.uuids[uidx]), type, path: pair[0] };
      if (!this.byPath.has(entry.path)) this.byPath.set(entry.path, []);
      this.byPath.get(entry.path)!.push(entry);
      if (!this.byUuid.has(entry.uuid)) this.byUuid.set(entry.uuid, entry);
    }
  }

  entries(cocosPath: string, type?: string): CocosEntry[] {
    const list = this.byPath.get(cocosPath) || [];
    return type ? list.filter(e => e.type === type) : list;
  }

  find(cocosPath: string, type?: string): CocosEntry | null {
    return this.entries(cocosPath, type)[0] || null;
  }

  /** Find audio clip ignoring optional trailing .mp3. */
  findAudio(cocosPath: string): CocosEntry | null {
    const clean = String(cocosPath).replace(/\.mp3$/i, '');
    return this.find(clean, 'cc.AudioClip') || this.find(clean) || null;
  }

  importUrl(entry: CocosEntry, ext = '.json'): string {
    const v = this.vImp[entry.uidx] ? `.${this.vImp[entry.uidx]}` : '';
    return `${RES_BASE}/import/${entry.uuid.slice(0, 2)}/${entry.uuid}${v}${ext}`;
  }

  nativeUrl(entry: CocosEntry, ext: string): string {
    const v = this.vNat[entry.uidx] ? `.${this.vNat[entry.uidx]}` : '';
    return `${RES_BASE}/native/${entry.uuid.slice(0, 2)}/${entry.uuid}${v}${ext}`;
  }

  nativeUrlByIndex(index: number, ext: string): string | null {
    const raw = this.uuids[index];
    if (!raw) return null;
    const uuid = decodeUuid(String(raw));
    const v = this.vNat[index] ? `.${this.vNat[index]}` : '';
    return `${RES_BASE}/native/${uuid.slice(0, 2)}/${uuid}${v}${ext}`;
  }

  uidxByCompressedUuid(compressed: string): number {
    const bare = String(compressed).split('@')[0];
    return this.uuids.findIndex(u => String(u).split('@')[0] === bare);
  }
}

/** Extract the script's root Assets object from a Cocos cc.JsonAsset import JSON. */
export function extractStoryAssets(json: any): any {
  if (json && !Array.isArray(json) && json.json && typeof json.json === 'object') {
    const inner = json.json.data || json.json;
    if (inner?.Assets) return inner.Assets;
  }
  const seen = new Set<any>();
  const visit = (node: any, depth: number): any => {
    if (!node || typeof node !== 'object' || depth > 14 || seen.has(node)) return undefined;
    seen.add(node);
    if (!Array.isArray(node) && node.Assets?.Conversations) return node.Assets;
    if (node.data?.Assets?.Conversations) return node.data.Assets;
    if (node.json) {
      const r = visit(typeof node.json === 'string' ? safeParse(node.json) : node.json, depth + 1);
      if (r) return r;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        const r = visit(item, depth + 1);
        if (r) return r;
      }
      return undefined;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith('_') && k !== '_data') continue;
      const r = visit(v, depth + 1);
      if (r) return r;
    }
    return undefined;
  };
  const found = visit(json, 0);
  if (!found) throw new Error('无法解析剧本 JsonAsset 内容。');
  return found;
}

function safeParse(text: string) {
  try { return JSON.parse(text); } catch { return null; }
}

export interface SpineImportData {
  name: string;
  skeleton: any;
  atlasText: string;
  textureNames: string[];
  textureUrls: string[];
}

/** Decode sp.SkeletonData from Cocos packed import array (or plain object). */
export function extractSkeletonData(json: any, index: CocosIndex): SpineImportData {
  let obj: any = null;
  if (json && !Array.isArray(json) && json._skeletonJson) {
    obj = json;
  } else if (Array.isArray(json)) {
    const classes = json[3] || [], masks = json[4] || [], instances = json[5] || [], sharedUuids: string[] = json[1] || [];
    const inst = instances.find((it: any) => Array.isArray(it) && classes[it[0]]?.[0] === 'sp.SkeletonData');
    if (inst) {
      const ci = inst[0], cls = classes[ci], layout = masks.find((m: any) => m[0] === ci);
      if (layout) {
        obj = {};
        for (let i = 1; i < layout.length; i++) {
          const key = cls[1][layout[i]];
          if (key) obj[key] = inst[i];
        }
      }
    }
    if (obj?._skeletonJson) {
      const refs: number[] = Array.isArray(obj.textures) ? obj.textures : [];
      const textureUrls: string[] = [];
      for (const ref of refs) {
        const shared = sharedUuids[Number(ref)];
        const uidx = shared ? index.uidxByCompressedUuid(shared) : -1;
        const url = uidx >= 0 ? index.nativeUrlByIndex(uidx, '.png') : null;
        if (!url) throw new Error(`找不到 Spine 贴图资源：${obj._name || ref}`);
        textureUrls.push(url);
      }
      const textureNames: string[] = Array.isArray(obj.textureNames) && obj.textureNames.length
        ? obj.textureNames
        : parseAtlasPages(String(obj._atlasText || ''));
      return {
        name: String(obj._name || ''),
        skeleton: typeof obj._skeletonJson === 'string' ? JSON.parse(obj._skeletonJson) : obj._skeletonJson,
        atlasText: String(obj._atlasText || ''),
        textureNames,
        textureUrls,
      };
    }
  }
  throw new Error('无法解析 SkeletonData 序列化内容。');
}

export function parseAtlasPages(atlasText: string): string[] {
  const pages: string[] = [];
  let prevBlank = true;
  for (const raw of atlasText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { prevBlank = true; continue; }
    if (prevBlank && !line.includes(':')) pages.push(line);
    prevBlank = false;
  }
  return pages;
}
