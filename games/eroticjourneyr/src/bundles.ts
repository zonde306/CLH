import fs from 'node:fs';
import path from 'node:path';
import { BUNDLE_VERS_MAP, cacheDir } from './config.ts';
import { bundleConfigUrl, decrypt, fetchBuffer, fetchDecrypted, nativeUrl, packUrl } from './source.ts';

export interface BundleConfig {
  name?: string;
  uuids: string[];
  types: string[];
  paths: Record<string, [string, number]>;
  packs: Record<string, number[]>;
  versions: { import: (string | number)[]; native: (string | number)[] };
}

const cfgMem = new Map<string, BundleConfig>();
const nativeVerMaps = new Map<string, Map<number, string>>();

export function cacheFilePath(root: string, rel: string): string {
  const p = path.join(cacheDir(root), rel);
  if (!p.startsWith(cacheDir(root))) throw new Error('非法缓存路径');
  return p;
}

export async function getBundleConfig(root: string, bundleHash: string, force = false): Promise<BundleConfig> {
  if (!force && cfgMem.has(bundleHash)) return cfgMem.get(bundleHash)!;
  const local = cacheFilePath(root, `bundle-${bundleHash}.json`);
  if (!force && fs.existsSync(local)) {
    try {
      const c = JSON.parse(fs.readFileSync(local, 'utf8')) as BundleConfig;
      if (c.uuids && c.paths) { cfgMem.set(bundleHash, c); return c; }
    } catch { /* refetch */ }
  }
  const ver = BUNDLE_VERS_MAP[bundleHash];
  if (!ver) throw new Error(`缺少 bundle 版本号：${bundleHash}`);
  const raw = await fetchDecrypted(bundleConfigUrl(bundleHash, ver));
  const cfg = JSON.parse(raw.toString('utf8')) as BundleConfig;
  cfgMem.set(bundleHash, cfg);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, JSON.stringify(cfg));
  return cfg;
}

export function nativeVerFor(cfg: BundleConfig, idx: number): string {
  let map = nativeVerMaps.get(cfg.name || '');
  if (!map) {
    map = new Map();
    const nv = cfg.versions?.native || [];
    for (let i = 0; i + 1 < nv.length; i += 2) map.set(Number(nv[i]), String(nv[i + 1]));
    if (cfg.name) nativeVerMaps.set(cfg.name, map);
  }
  return map.get(idx) || '';
}

export interface AssetLocation { bk: string; idx: number; cu: string; path: string; type: string; nativeVer: string }

export function findAsset(cfg: BundleConfig, bundleHash: string, assetPath: string, type?: string): AssetLocation | null {
  for (const [key, val] of Object.entries(cfg.paths || {})) {
    if (val[0] !== assetPath) continue;
    const t = cfg.types[val[1]] || '';
    if (type && t !== type) continue;
    const idx = Number(key);
    const cu = cfg.uuids[idx];
    if (!cu) continue;
    return { bk: bundleHash, idx, cu, path: assetPath, type: t, nativeVer: nativeVerFor(cfg, idx) };
  }
  return null;
}

export async function downloadAsset(bundleHash: string, loc: AssetLocation, ext: string): Promise<Buffer> {
  const url = nativeUrl(bundleHash, loc.cu, ext, loc.nativeVer);
  return fetchDecrypted(url);
}

export async function fetchPackJson(root: string, bundleHash: string, packKey: string, cfg?: BundleConfig): Promise<unknown[]> {
  const c = cfg || await getBundleConfig(root, bundleHash);
  const local = cacheFilePath(root, `packs/${packKey}.json`);
  if (fs.existsSync(local)) {
    try { return JSON.parse(fs.readFileSync(local, 'utf8')) as unknown[]; } catch { /* refetch */ }
  }
  const uuids = c.uuids || [];
  const pidx = uuids.indexOf(packKey);
  const map: Record<number, string> = {};
  const iv = c.versions?.import || [];
  for (let i = 0; i + 1 < iv.length; i += 2) map[Number(iv[i])] = String(iv[i + 1]);
  const ver = (pidx >= 0 && map[pidx]) || 'd41d8';
  const raw = await fetchDecrypted(packUrl(bundleHash, packKey, ver));
  const json = JSON.parse(raw.toString('utf8')) as unknown[];
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, JSON.stringify(json));
  return json;
}

export function findPackKeyForPath(cfg: BundleConfig, assetPath: string): string | null {
  const targetIdx: number[] = [];
  for (const [k, v] of Object.entries(cfg.paths || {})) if (v[0] === assetPath) targetIdx.push(Number(k));
  if (!targetIdx.length) return null;
  const set = new Set(targetIdx);
  for (const [pk, list] of Object.entries(cfg.packs || {})) {
    if ((list || []).some(i => set.has(i))) return pk;
  }
  return null;
}

function stringPool(pack: unknown[]): string[] {
  const p = pack[2];
  return Array.isArray(p) ? p.map(x => typeof x === 'string' ? x : '') : [];
}

function resolveStrProp(pool: string[], v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && v < 0) return pool[-v - 1] || '';
  return '';
}

export interface ClassProps { [key: string]: string }

/** Walk packed JSON instances and return all string-valued props of instances of className. */
export function findClassInstances(pack: unknown[], className: string): ClassProps[] {
  if (!Array.isArray(pack) || pack.length < 6) return [];
  const classes = pack[3] as unknown[];
  const masks = pack[4] as unknown[];
  const pool = stringPool(pack);
  const out: ClassProps[] = [];
  const matchMasks = new Set<number>();
  if (Array.isArray(masks)) {
    masks.forEach((m, i) => {
      if (!Array.isArray(m)) return;
      const cls = classes[Number(m[0])] as unknown[] | undefined;
      if (Array.isArray(cls) && cls[0] === className) matchMasks.add(i);
    });
  }
  if (!matchMasks.size) return out;
  const visited = new Set<unknown[]>();
  const walk = (o: unknown) => {
    if (!Array.isArray(o)) return;
    if (visited.has(o)) return;
    visited.add(o);
    if (typeof o[0] === 'number' && matchMasks.has(o[0])) {
      const mask = masks[o[0]] as number[];
      const cls = classes[mask[0]] as unknown[];
      const props: unknown[] = Array.isArray(cls[1]) ? cls[1] as unknown[] : [];
      const obj: ClassProps = {};
      for (let i = 0; i < props.length; i++) obj[String(props[i])] = resolveStrProp(pool, o[i + 1]);
      out.push(obj);
    }
    for (const x of o) walk(x);
  };
  for (const grp of pack[5] as unknown[]) walk(grp);
  return out;
}

export interface RawStandPrefab {
  name: string;
  atlasText: string;
  textureNames: string[];
  defaultAnimation: string;
  skelUuid: string; // compressed cu without @
  textureUuids: string[]; // base compressed cu without @ (in atlas page order)
}

export function parseStandPrefab(pack: unknown[]): RawStandPrefab | null {
  const sds = findClassInstances(pack, 'sp.SkeletonData');
  if (!sds.length) return null;
  const sd = sds[0];
  const atlasText = String(sd._atlasText || '');
  const skelComps = findClassInstances(pack, 'sp.Skeleton');
  const defaultAnimation = skelComps[0]?.defaultAnimation || 'Idle';
  const sharedUuids = Array.isArray(pack[1]) ? (pack[1] as string[]) : [];
  const skelCuRaw = sharedUuids.find(u => !String(u).includes('@')) || '';
  const texCus = sharedUuids.filter(u => String(u).includes('@')).map(u => String(u).split('@')[0]);
  const textureNames = atlasText.split(/\r?\n/)
    .filter(line => line.trim() === line && /\.(png|webp|jpg|jpeg)$/i.test(line.trim()))
    .map(line => line.trim());
  return {
    name: sd._name || '',
    atlasText,
    textureNames,
    defaultAnimation,
    skelUuid: String(skelCuRaw).split('@')[0],
    textureUuids: texCus,
  };
}

export async function fetchNativeByUuid(bundleHash: string, cfg: BundleConfig, cuBase: string, ext: string): Promise<Buffer> {
  const clean = String(cuBase).split('@')[0];
  const idx = cfg.uuids.indexOf(clean);
  if (idx < 0) throw new Error(`bundle ${bundleHash.slice(0, 8)} 中找不到 uuid ${clean}`);
  const nv = nativeVerFor(cfg, idx);
  const url = nativeUrl(bundleHash, clean, ext, nv);
  return decrypt(await fetchBuffer(url));
}
