import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const API_HOST = 'https://rkyfxfex.aimia.dmmgames.com';
export const CDN_HOST = 'https://rkyfxfex.cdn.aimia.dmmgames.com';
export const CATALOG_URL = `${API_HOST}/master/list`;
export const VALID_SCOPES = ['all', 'portraits', 'stories', 'cg'];

const SECRET_KEY = 'dB3aqcLtAmBd';
const KEY_BASE = 'RWd3NusabzRc';
const BUNDLE_KEY = createHmac('sha256', Buffer.from(SECRET_KEY, 'utf8')).update(KEY_BASE, 'utf8').digest();

export interface BundleAsset { name: string; hash: string; }

export function assetUrl(version: string, name: string, hash = '') {
  const clean = name.replace(/^\/+/, '');
  const query = hash ? `?x=${encodeURIComponent(hash)}` : '';
  return `${CDN_HOST}/${encodeURIComponent(version)}/assetbundle/WebGL/${clean}.encrypted${query}`;
}

export function catalogUrl(version: string) {
  return `${CDN_HOST}/${encodeURIComponent(version)}/assetbundle/WebGL/WebGL`;
}

export function soundManifestUrl(version: string) {
  return `${CDN_HOST}/${encodeURIComponent(version)}/assetbundle/sound/WebGL/SCENARIO/manifest.json`;
}

export function soundAssetUrl(version: string, soundPath: string, hash = '') {
  const clean = soundPath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  const query = hash ? `?x=${encodeURIComponent(hash)}` : '';
  return `${CDN_HOST}/${encodeURIComponent(version)}/assetbundle/sound/WebGL/SCENARIO/${clean}${query}`;
}

export function storySoundPath(assetName: string) {
  const id = (assetName.split('/').pop() || '').replace(/\.jp$/i, '');
  if (/^scenarios\/quest\//.test(assetName)) return `Quest/${id}.acb`;
  if (/^scenarios\/favorite\//.test(assetName)) return `Favorite/${id}.acb`;
  return '';
}

/** Encrypted bundle = IV(16) || AES-256-CBC(PKCS#7, key = HMAC-SHA256(secret, keyBase)). */
export function decryptBundle(encrypted: Buffer): Buffer {
  if (encrypted.subarray(0, 7).toString('latin1') === 'UnityFS') return encrypted;
  if (encrypted.length < 32 || encrypted.length % 16 !== 0) throw new Error('加密资源长度无效。');
  const iv = encrypted.subarray(0, 16);
  const decipher = createDecipheriv('aes-256-cbc', BUNDLE_KEY, iv);
  const output = Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]);
  if (output.subarray(0, 7).toString('latin1') !== 'UnityFS') throw new Error('解密结果不是 UnityFS 资源。');
  return output;
}

export function encryptForTest(plain: Buffer, iv = Buffer.alloc(16)): Buffer {
  const cipher = createCipheriv('aes-256-cbc', BUNDLE_KEY, iv);
  return Buffer.concat([iv, cipher.update(plain), cipher.final()]);
}

export function decryptedPath(root: string, name: string, hash: string) {
  const id = createHash('sha256').update(`${name}|${hash}`).digest('hex').slice(0, 24);
  return path.join(root, 'cache/decrypted', `${id}.unity3d`);
}

export function storyIdFromAsset(assetName: string) {
  return (assetName.split('/').pop() || '').replace(/\.jp$/i, '');
}

export function parseStoryAsset(assetName: string) {
  const id = storyIdFromAsset(assetName);
  const match = /^main_(\d+)_(\d+)$/.exec(id);
  return match ? { id, part: Number(match[2]) } : { id, part: 0 };
}

export function chapterParts(chapter: string) {
  const match = /^\s*(\d+)\s*章\s*(?:(\d+)\s*話)?/.exec(String(chapter || ''));
  if (!match) return { chapterNumber: 0, episode: 0 };
  return { chapterNumber: Number(match[1]), episode: Number(match[2] || 0) };
}

export function chapterSortKey(chapter: string) {
  const text = String(chapter || '').trim();
  if (!text) return '';
  const match = /^(\d+)\s*章\s*(?:(\d+)\s*話)?(.*)$/.exec(text);
  if (!match) return '';
  const chapterNumber = Number(match[1]);
  const episode = match[2] ? Number(match[2]) : (/アフター/.test(match[3] || '') ? 9000 : 0);
  return `${String(chapterNumber).padStart(4, '0')}-${String(episode).padStart(4, '0')}`;
}

export function storySortKey(assetName: string, chapter = '') {
  const { id } = parseStoryAsset(assetName);
  const key = chapterSortKey(chapter);
  return key ? `${key}|${id}` : `9999-9999|${id}`;
}

export async function resolveAssetVersion(fetchResource: any, fallback = ''): Promise<string> {
  try {
    const response = await fetchResource(CATALOG_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30000)
    });
    const text = await response.text();
    try {
      const data = JSON.parse(text);
      const version = data?.versions?.assetversion;
      if (typeof version === 'string' && /^[0-9A-Za-z_.-]+$/.test(version)) return version;
    } catch { /* 403 responses still carry the versions JSON in practice. */ }
    const match = /"assetversion"\s*:\s*"([0-9A-Za-z_.-]+)"/.exec(text);
    if (match) return match[1];
  } catch (error) {
    if (!fallback) throw error;
  }
  if (fallback) return fallback;
  throw new Error('无法确定游戏资源版本，请稍后重试。');
}

export function readJson(file: string, fallback: any = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (fallback !== undefined) return fallback; throw error; }
}

export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(data));
}
