import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { encode, decode } from '@msgpack/msgpack';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { runPython } from './unity.ts';

export const API_BASE = 'https://game.ayarabu.com';
export const ASSET_BASE = `${API_BASE}/AssetBundles/DmmR18Web`;
export const MANIFEST_URL = `${ASSET_BASE}/DmmR18Web?param=639336276000000000`;
export const SALT = 'aesydreoi8714dfgqw3nyanpksdgnu';
export const HASH_COUNT = 14;
export const IP_ADDRESS = '139.162.91.23';
export const VALID_SCOPES = ['all', 'portraits', 'voices', 'cg', 'motions', 'stories'];

const TOKEN = Buffer.from('20f7a086e20705dcda3a50b94d6fdea2a5c07a05f4f12a07d5b60c4c27d22d465f1bb287ade030da0be1ba45ac398ba0', 'hex');
const KEY = Buffer.from(Array.from({ length: 32 }, (_, j) => TOKEN[(3 * j + 4) % 32]));
const IV = Buffer.from(Array.from({ length: 16 }, (_, j) => TOKEN[32 + ((3 * j + 3) % 16)]));

export const API_HEADERS: Record<string, string> = {
  'X-Authentication-Type': 'None',
  'X-App-Version': '8050100',
  'X-Platform-Type': '1',
  'Content-Type': 'application/x-www-form-urlencoded',
  'Accept': '*/*'
};

export function readJson(file: string, fallback: any = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (fallback !== undefined) return fallback; throw error; }
}

export function writeJson(file: string, value: any) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(value));
}

export function safeName(value: string) { return String(value).replace(/[^0-9A-Za-z_.-]+/g, '_'); }

export function sha256Hex(text: string) { return createHash('sha256').update(text, 'utf8').digest('hex'); }

/** Salted iterative SHA-256 used by AssetBundleDownloadUtility.makeAssetBundleFileNameHash. */
export function bundlePath(logicalPath: string) {
  const clean = logicalPath.replace(/^\/+/, '');
  const slash = clean.lastIndexOf('/');
  const dir = slash >= 0 ? clean.slice(0, slash) : '';
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot) : '';
  const stem = dot >= 0 ? base.slice(0, dot) : base;
  let hash = createHash('sha256').update(stem + SALT, 'utf8').digest();
  for (let i = 1; i < HASH_COUNT; i++) {
    for (let j = 0; j < hash.length; j++) hash[j] ^= 0x2c;
    hash = createHash('sha256').update(hash).digest();
  }
  return `${dir ? dir + '/' : ''}${hash.toString('hex')}${ext}`;
}

export function assetUrl(logicalPath: string, param: string) {
  return `${ASSET_BASE}/${bundlePath(logicalPath)}?param=${param}`;
}

export function packRequest(payload: any) {
  const raw = Buffer.from(encode(payload));
  const pad = 16 - (raw.length % 16);
  const plain = Buffer.concat([raw, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv('aes-256-cbc', KEY, IV);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const d = encrypted.toString('base64url').replace(/=+/g, '.');
  const h = sha256Hex(d);
  return `d=${d}&h=${h}`;
}

export function decryptEnvelope(text: string) {
  const parts = Object.fromEntries(text.trim().split('&').map(part => {
    const index = part.indexOf('=');
    return [part.slice(0, index), part.slice(index + 1)];
  }));
  if (!parts.d) throw new Error('ayarabux 响应格式无效。');
  const raw = Buffer.from(parts.d.replace(/\./g, '='), 'base64url');
  const decipher = createDecipheriv('aes-256-cbc', KEY, IV);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(raw), decipher.final()]);
  const pad = plain[plain.length - 1];
  if (!pad || pad > 16) throw new Error('ayarabux 响应填充无效。');
  return plain.subarray(0, plain.length - pad);
}

export async function apiPost(fetchResource: any, endpoint: string, payload: any, timeoutMs = 60000) {
  const response = await fetchResource(`${API_BASE}${endpoint}`, {
    method: 'POST',
    headers: API_HEADERS,
    body: packRequest(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const errorCode = response.headers.get('x-error-code');
  const text = await response.text();
  if (response.status !== 200) throw new Error(`ayarabux API HTTP ${response.status}：${endpoint}`);
  if (errorCode != null && errorCode !== '0') throw new Error(`ayarabux API 错误 ${errorCode}：${endpoint}`);
  return text;
}

export async function masterVersions(fetchResource: any) {
  const text = await apiPost(fetchResource, '/api/MasterDataVersionCheck', {
    platformType: 1, ipAddress: IP_ADDRESS, fetchPolicy: 0, supportDataFormat: 1
  });
  const decoded: any = decode(decryptEnvelope(text));
  if (!Array.isArray(decoded?.datas)) throw new Error('ayarabux 主数据版本响应无效。');
  return decoded.datas as Array<{ masterDataType: number; version: string }>;
}

export async function downloadMasterTable(fetchResource: any, masterDataType: number) {
  const text = await apiPost(fetchResource, '/api/MasterDataDownload', {
    masterDataType, platformType: 1, ipAddress: IP_ADDRESS, fetchPolicy: 1, supportDataFormat: 1
  }, 120000);
  const plain = decryptEnvelope(text);
  return plain;
}

export function masterTablePath(root: string, type: number) {
  return path.join(root, 'cache/master', `${type}.bin`);
}

export async function ensureMasterTables(root: string, fetchResource: any, types: number[], refresh = false) {
  const missing = types.filter(type => refresh || !fs.existsSync(masterTablePath(root, type)));
  let cursor = 0;
  const worker = async () => {
    while (cursor < missing.length) {
      const type = missing[cursor++];
      const plain = await downloadMasterTable(fetchResource, type);
      fs.mkdirSync(path.dirname(masterTablePath(root, type)), { recursive: true });
      writeAtomicFileSync(masterTablePath(root, type), plain);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, missing.length) }, worker));
}

export function readMasterTable(root: string, type: number): any[][] {
  const file = masterTablePath(root, type);
  if (!fs.existsSync(file)) throw new Error(`缺少主数据表 ${type}`);
  const decoded: any = decode(fs.readFileSync(file));
  return Array.isArray(decoded?.records) ? decoded.records : [];
}

export function tableObjects(rows: any[][]) {
  if (!rows.length) return [] as Array<Record<string, unknown>>;
  const header = rows[0].map(String);
  const objects: Array<Record<string, unknown>> = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const item: Record<string, unknown> = {};
    for (let j = 0; j < header.length; j++) item[header[j]] = row[j];
    objects.push(item);
  }
  return objects;
}

export interface ManifestData {
  names: Map<number, string>;
  byName: Map<string, number>;
  hashes: Map<string, string>;
}

export async function fetchManifest(root: string, fetchResource: any, force = false): Promise<ManifestData> {
  const cacheFile = path.join(root, 'cache/manifest.json');
  const cached = !force ? readJson(cacheFile, null) : null;
  if (cached?.names?.length && cached?.infos?.length) {
    const names = new Map<number, string>(cached.names.map((pair: any[]) => [Number(pair[0]), String(pair[1])]));
    const byName = new Map<string, number>();
    for (const [index, name] of names) byName.set(name, index);
    const hashes = new Map<string, string>(cached.infos.map((info: any[]) => [String(info[0]), String(info[1])]));
    const hashByName = new Map<string, string>();
    for (const [name, index] of byName) { const hash = hashes.get(String(index)); if (hash) hashByName.set(name, hash); }
    return { names, byName, hashes: hashByName };
  }
  const rawFile = path.join(root, 'cache/raw/DmmR18Web.bundle');
  fs.mkdirSync(path.dirname(rawFile), { recursive: true });
  const response = await fetchResource(MANIFEST_URL, { signal: AbortSignal.timeout(180000) });
  if (response.status !== 200) throw new Error(`ayarabux 资源清单下载失败（HTTP ${response.status}）。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error('ayarabux 资源清单格式无效。');
  writeAtomicFileSync(rawFile, bytes);
  const parsed = await runPython('unity_export.py', { command: 'manifest', source: rawFile }, { timeoutMs: 180000 });
  if (!Array.isArray(parsed?.names) || !Array.isArray(parsed?.infos)) throw new Error('ayarabux 资源清单解析失败。');
  writeJson(cacheFile, { names: parsed.names, infos: parsed.infos });
  return fetchManifest(root, fetchResource, false);
}

export function manifestHash(manifest: ManifestData, name: string) {
  return manifest.hashes.get(name) || '';
}

export function bundleCacheFile(root: string, name: string) {
  return path.join(root, 'cache/bundles', `${sha256Hex(name)}.bundle`);
}

export async function fetchBundle(root: string, manifest: ManifestData, name: string, fetchResource: any) {
  const file = bundleCacheFile(root, name);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return { file, cached: true, bytes: 0 };
  if (!manifest.byName.has(name)) throw new Error(`资源不在清单中：${name}`);
  const param = manifestHash(manifest, name);
  if (!param) throw new Error(`资源缺少哈希：${name}`);
  const response = await fetchResource(assetUrl(name, param), { signal: AbortSignal.timeout(180000) });
  if (response.status !== 200) throw new Error(`资源下载失败（HTTP ${response.status}）：${name}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error(`资源不是 UnityFS：${name}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, bytes);
  return { file, cached: false, bytes: bytes.length };
}

export function formatTemplate(template: string, args: any[]) {
  return String(template || '').replace(/\{(\d+)(?::D(\d+))?\}/g, (_match, index, width) => {
    const value = args[Number(index) - 1];
    if (value == null) return '';
    const text = String(value);
    return width ? text.padStart(Number(width), '0') : text;
  });
}

export function pad(value: any, width: number) { return String(value ?? 0).padStart(width, '0'); }
