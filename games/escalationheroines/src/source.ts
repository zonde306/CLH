import fs from 'node:fs';
import path from 'node:path';
import { createDecipheriv, createHash } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const ASSET_BASE = 'https://cdn.e-heroines.net/choukou/AssetBundles';
export const MANIFEST_NAMES = ['Manifest1Ex', 'Manifest2Ex'];
export const AES_KEY = Buffer.from('}vq4p>cLPLpB6/Uk|dISq{jLg<o$G@Sr', 'utf8');
export const AES_IV = Buffer.from('DGZv_YSCe0muI6%G', 'utf8');
export const VALID_SCOPES = ['all', 'portraits', 'cg', 'voices', 'stories'] as const;
export type CollectionScope = typeof VALID_SCOPES[number];

export interface ManifestEntry {
  bundle_name: string;
  crc?: number;
  size?: number;
  hash?: string;
  dependencies?: string[];
}

export interface ManifestData {
  version: string;
  entries: ManifestEntry[];
  byName: Map<string, ManifestEntry>;
  /** Event CG bundles keyed by `<idHex>:<idPart>`, from bundle_eventimage_[hash]<idHex>_<idPart>. */
  cgByKey: Map<string, { bundle: string; hash: string }>;
}

export function readJson(file: string, fallback: any = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (fallback !== undefined) return fallback; throw error; }
}

export function writeJson(file: string, value: any) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(value));
}

export function safeName(value: string) { return String(value).replace(/[^0-9A-Za-z_.-]+/g, '_'); }

export function sha256Hex(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function pad(value: any, width: number) { return String(value ?? 0).padStart(width, '0'); }

export async function mapLimit<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index], index);
    }
  }));
}

function decryptManifest(bytes: Buffer): Buffer {
  const text = bytes.toString('utf8').trim();
  if (text.startsWith('{')) return Buffer.from(text, 'utf8');
  const cipher = Buffer.from(text.replace(/\s+/g, ''), 'base64');
  if (!cipher.length || cipher.length % 16 !== 0) throw new Error('escalationheroines 资源清单密文长度无效。');
  const decipher = createDecipheriv('aes-256-cbc', AES_KEY, AES_IV);
  return Buffer.concat([decipher.update(cipher), decipher.final()]);
}

function parseManifest(bytes: Buffer) {
  const plain = decryptManifest(bytes);
  let data: any;
  try { data = JSON.parse(plain.toString('utf8')); }
  catch { throw new Error('escalationheroines 资源清单解析失败。'); }
  if (!Array.isArray(data?.data)) throw new Error('escalationheroines 资源清单格式无效。');
  const entries: ManifestEntry[] = data.data.filter((entry: any) =>
    entry && typeof entry.bundle_name === 'string' && entry.bundle_name.length > 0);
  return entries;
}

export function buildCgIndex(entries: ManifestEntry[]) {
  const index = new Map<string, { bundle: string; hash: string }>();
  for (const entry of entries) {
    if (!entry.bundle_name.startsWith('bundle_eventimage_')) continue;
    const rest = entry.bundle_name.slice('bundle_eventimage_'.length);
    const match = /^([0-9a-f]{16})?([0-9a-f]{8})_([0-9a-f]+)$/.exec(rest);
    if (!match) continue;
    const key = `${match[2]}:${match[3]}`;
    if (!index.has(key)) index.set(key, { bundle: entry.bundle_name, hash: match[1] || '' });
  }
  return index;
}

export async function fetchManifest(root: string, fetchResource: (url: string, options?: RequestInit) => Promise<Response>, force = false): Promise<ManifestData> {
  const cacheFile = path.join(root, 'cache/manifest.json');
  if (!force) {
    const cached = readJson(cacheFile, null);
    if (cached?.version && Array.isArray(cached.entries) && cached.entries.length) {
      return manifestFromEntries(String(cached.version), cached.entries);
    }
  }
  const rawFiles: Buffer[] = [];
  for (const name of MANIFEST_NAMES) {
    const response = await fetchResource(`${ASSET_BASE}/${name}`, { signal: AbortSignal.timeout(180000) });
    if (response.status !== 200) throw new Error(`escalationheroines 资源清单下载失败（${name}，HTTP ${response.status}）。`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const entries = parseManifest(bytes);
    rawFiles.push(Buffer.from(JSON.stringify(entries), 'utf8'));
    const partial = path.join(root, 'cache/raw', `${name}.json`);
    fs.mkdirSync(path.dirname(partial), { recursive: true });
    writeAtomicFileSync(partial, JSON.stringify(entries));
  }
  const version = sha256Hex(Buffer.concat(rawFiles)).slice(0, 16);
  const entries: ManifestEntry[] = [];
  for (const name of MANIFEST_NAMES) {
    const parsed = readJson(path.join(root, 'cache/raw', `${name}.json`), []);
    if (Array.isArray(parsed)) entries.push(...parsed);
  }
  writeJson(cacheFile, { version, entries });
  return manifestFromEntries(version, entries);
}

function manifestFromEntries(version: string, entries: ManifestEntry[]): ManifestData {
  const byName = new Map<string, ManifestEntry>();
  for (const entry of entries) if (!byName.has(entry.bundle_name)) byName.set(entry.bundle_name, entry);
  return { version, entries, byName, cgByKey: buildCgIndex(entries) };
}

export function bundleCacheFile(root: string, name: string) {
  return path.join(root, 'cache/bundles', `${sha256Hex(name)}.bundle`);
}

export async function fetchBundle(root: string, manifest: ManifestData, name: string, fetchResource: (url: string, options?: RequestInit) => Promise<Response>) {
  const file = bundleCacheFile(root, name);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return { file, cached: true, bytes: 0 };
  if (!manifest.byName.has(name)) throw new Error(`资源不在清单中：${name}`);
  const response = await fetchResource(`${ASSET_BASE}/${name}`, { signal: AbortSignal.timeout(180000) });
  if (response.status !== 200) throw new Error(`资源下载失败（HTTP ${response.status}）：${name}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error(`资源不是 UnityFS：${name}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, bytes);
  return { file, cached: false, bytes: bytes.length };
}

const sjis = new TextDecoder('shift_jis');

export function decodeHexSjis(hex: string) {
  try {
    const text = sjis.decode(Buffer.from(hex, 'hex'));
    return text.replace(/\0+$/g, '').trim();
  } catch { return hex; }
}

export function decodeHexAscii(hex: string) {
  try {
    const text = Buffer.from(hex, 'hex').toString('latin1');
    return text.replace(/\0+$/g, '').trim() || hex;
  } catch { return hex; }
}

export interface StandToken {
  token: string;
  rawId: string;
  bodyHex: string;
  bodyLower: string;
  faceHex: string;
  faceUpper: string;
  key: string;
  prefix: string;
}

export function parseStandToken(token: string): StandToken | null {
  const match = /^stand_([^_]+)_([0-9a-fA-F]+)_([0-9a-fA-F]+)$/.exec(String(token || ''));
  if (!match) return null;
  const rawId = match[1];
  const bodyLower = match[2].toLowerCase();
  return {
    token: String(token),
    rawId,
    bodyHex: match[2].toUpperCase(),
    bodyLower,
    faceHex: match[3].toUpperCase(),
    faceUpper: match[3].toUpperCase(),
    key: `bundle_standimage_stand_${rawId}_${bodyLower}`,
    prefix: `${rawId}_${bodyLower}`
  };
}

export function standPortraitFile(charId: string, rawId: string, bodyLower: string) {
  return `portraits/${charId}_${rawId}_${bodyLower}.png`;
}

export function iconMeta(id: string, manifest: ManifestData) {
  const padded = pad(id, 5);
  const key = `bundle_miniicons_character_mini_${padded}`;
  if (!manifest.byName.has(key)) return null;
  return { key, object: `character_mini_${padded}`, file: `icons/${id}.png` };
}

export function bgKey(token: string) { return `bundle_bgimage_${String(token).toLowerCase()}`; }
export function musicKey(token: string) { return `bundle_music_${String(token).toLowerCase()}`; }
export function soundKey(token: string) { return `bundle_sound_${String(token).toLowerCase()}`; }

export interface CgRef {
  token: string;
  idHex: string;
  idPart: string;
  key: string;
  object: string;
  file: string;
  label: string;
}

export function resolveCg(manifest: ManifestData, token: string): CgRef | null {
  const parts = String(token || '').split('_');
  if (parts.length < 2) return null;
  const idHex = parts[0].toLowerCase();
  const idPart = parts[1].toLowerCase();
  const found = manifest.cgByKey.get(`${idHex}:${idPart}`);
  if (!found) return null;
  const object = `${found.hash}${String(token)}`;
  const idText = decodeHexAscii(idPart);
  return {
    token: String(token), idHex, idPart, key: found.bundle, object,
    file: `cg/${String(token).toLowerCase()}.png`,
    label: `CG ${idText || idPart}`
  };
}
