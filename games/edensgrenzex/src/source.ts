import fs from 'node:fs';
import path from 'node:path';
import { createDecipheriv } from 'node:crypto';
import { loadPack, routeKey } from '../../../app/pack.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const CDN_BASE = 'https://eg-patch.funyoursjapan.pink/res_2021';
export const MANIFEST_URL = `${CDN_BASE}/version/version-webgl.xml`;
const SETTING_KEY = Buffer.from('Q+fJL/+j3vCNg1ckuVo5Xz/FqRIh2a5DZeQM5p04DL4=', 'base64');
const SETTING_IV = Buffer.from('uspyzGMP3+nRjEcpuU2Wsw==', 'base64');

export function readJson(file: string, fallback: any = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function isUnityFs(file: string) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < 16) return false;
    const handle = fs.openSync(file, 'r');
    const head = Buffer.alloc(7);
    try { fs.readSync(handle, head, 0, 7, 0); } finally { fs.closeSync(handle); }
    return head.toString('latin1') === 'UnityFS';
  } catch { return false; }
}

export function assetUrl(assetKey: string, ver: string | number) {
  let rel = String(assetKey || '');
  const patchIndex = rel.indexOf('PatchRes/');
  if (patchIndex >= 0) rel = rel.slice(patchIndex + 'PatchRes/'.length);
  rel = rel.replace(/^Assets\/Editor\/SpritePacker\//, '').replace(/\//g, '_').toLowerCase();
  const suffix = ver !== undefined && ver !== null && ver !== '' ? `?v=${encodeURIComponent(String(ver))}` : '';
  return `${CDN_BASE}/webgl/${rel}${suffix}`;
}

// Keep only the asset groups the adapter consumes so metadata/assets.json stays compact.
const TRACKED_PREFIXES = [
  'patchres/merc/pic/',
  'patchres/bg/dialogbg/',
  'patchres/voice/',
  'patchres/bgm/',
  'patchres/sound/',
];

export function parseManifest(xml: string) {
  const text = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const versions: Record<string, string> = {};
  const tags = text.match(/<version\b[^>]*>/g) || [];
  for (const tag of tags) {
    const keyMatch = /\bAssetKey="([^"]*)"/.exec(tag);
    const verMatch = /\bAssetVer="([^"]*)"/.exec(tag);
    if (!keyMatch || !verMatch || !keyMatch[1]) continue;
    const key = keyMatch[1].toLowerCase();
    if (key === 'setting/tw' || TRACKED_PREFIXES.some(prefix => key.startsWith(prefix))) {
      versions[key] = verMatch[1];
    }
  }
  if (!versions['setting/tw']) throw new Error('资源版本清单缺少 setting/TW 条目。');
  return versions;
}

export async function fetchAssetVersions(fetchResource: typeof fetch) {
  const response = await fetchResource(`${MANIFEST_URL}?t=${Date.now()}`, {
    headers: { 'user-agent': 'Mozilla/5.0', 'cache-control': 'no-cache', pragma: 'no-cache' }
  });
  if (!response.ok) throw new Error(`版本清单下载失败（HTTP ${response.status}）。`);
  const xml = await response.text();
  return parseManifest(xml);
}

export function readAssetVersions(root: string) {
  return readJson(path.join(root, 'metadata/assets.json'), {}) || {};
}

export function writeAssetVersions(root: string, versions: Record<string, string>) {
  writeJson(path.join(root, 'metadata/assets.json'), versions);
}

export function hasAssetKey(versions: Record<string, string>, assetKey: string) {
  return Object.prototype.hasOwnProperty.call(versions, assetKey.toLowerCase());
}

export function bundleUrlFor(versions: Record<string, string>, assetKey: string) {
  const ver = versions[assetKey.toLowerCase()];
  if (!ver) return null;
  return assetUrl(assetKey, ver);
}

export function decryptSetting(bundle: Buffer) {
  if (bundle.subarray(0, 7).toString('latin1') === 'UnityFS') return bundle;
  const decipher = createDecipheriv('aes-256-cbc', SETTING_KEY, SETTING_IV);
  const text = Buffer.concat([decipher.update(bundle), decipher.final()]).toString('utf8').trim();
  const out = Buffer.from(text, 'base64');
  if (out.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error('setting/TW 解密结果不是有效的 UnityFS 包。');
  return out;
}

export function packBodyPath(root: string, url: string) {
  const pack = loadPack(path.join(root, 'cache'));
  const records = pack.manifest.routes[routeKey('GET', url)] || [];
  const record = records.findLast((item: any) => item && item.status === 200 && /^[a-f0-9]{64}$/.test(item.body || ''));
  if (!record) return null;
  const file = path.join(pack.root, 'bodies', record.body);
  return fs.existsSync(file) ? file : null;
}

export function wrapFetchWithUa(fetchResource: typeof fetch): typeof fetch {
  const base = fetchResource || fetch;
  return ((input: any, init: any = {}) => base(input, {
    ...init,
    headers: { 'user-agent': 'Mozilla/5.0', ...(init?.headers || {}) }
  })) as typeof fetch;
}
