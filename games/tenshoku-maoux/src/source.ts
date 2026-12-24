import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const MANIFEST_URL = 'https://d1kigprvfr8m6j.cloudfront.net/king/static/prod/manifest.json';
export const BUILD_HOST = 'https://app-dot-king-20240410.an.r.appspot.com';
export const BUILD_PAGE_URL = `${BUILD_HOST}/5791070751293440/game/adult`;
export const D1KIG_BASE = 'https://d1kigprvfr8m6j.cloudfront.net';
export const API_KEY = 'prod-dc65f323-1267-4aba-adb0-ee22c85abdee';

export function readJson(file: string, fallback: any = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error: any) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeJson(file: string, value: unknown) {
  writeAtomicFileSync(file, JSON.stringify(value));
}

export function exists(file: string) {
  try { return fs.statSync(file).isFile() && fs.statSync(file).size > 0; }
  catch { return false; }
}

export function sha256Hex(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function maybeGunzip(bytes: Buffer) {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  try { return zlib.gunzipSync(bytes); }
  catch { return bytes; }
}

export function textOf(bytes: Buffer) {
  return maybeGunzip(bytes).toString('utf8');
}

export function cachePath(root: string, url: string) {
  return path.join(root, 'cache', sha256Hex(url) + '.bin');
}

export function readCached(root: string, url: string) {
  const file = cachePath(root, url);
  try { return fs.readFileSync(file); }
  catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function writeCached(root: string, url: string, bytes: Buffer) {
  const file = cachePath(root, url);
  if (!fs.existsSync(file) || fs.statSync(file).size !== bytes.length) writeAtomicFileSync(file, bytes);
  return bytes;
}

export const REQUEST_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'accept': '*/*'
};

export async function remoteBytes(fetchResource: any, url: string, options: any = {}): Promise<Buffer | null> {
  const { timeout = 120000, attempts = 3, missingOk = false, headers = {}, method = 'GET', body } = options;
  const requestHeaders = { ...REQUEST_HEADERS, ...headers };
  let lastError: any;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetchResource(url, {
        method, headers: requestHeaders, body,
        signal: AbortSignal.timeout(timeout)
      });
      if (response.status === 404 && missingOk) {
        await response.body?.cancel();
        return null;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        const error: any = new Error(`资源下载失败（HTTP ${response.status}）：${url}`);
        error.status = response.status;
        error.permanent = response.status >= 400 && response.status < 500;
        throw error;
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error: any) {
      lastError = error;
      if (error?.permanent || attempt >= attempts - 1) break;
      await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
    }
  }
  throw new Error(`资源下载失败：${lastError?.message || lastError}`);
}

/**
 * Read a remote resource through the local cache. When readOnly is set, a cache
 * miss returns null instead of touching the network.
 */
export async function getRemote(root: string, fetchResource: any, url: string, options: any = {}): Promise<Buffer | null> {
  const { fresh = false, readOnly = false, missingOk = true, timeout = 120000, attempts = 3, headers = {} } = options;
  const missing = cachePath(root, url) + '.missing';
  if (!fresh) {
    const cached = readCached(root, url);
    if (cached) return cached;
    if (fs.existsSync(missing)) return null;
  }
  if (readOnly) return null;
  const bytes = await remoteBytes(fetchResource, url, { timeout, attempts, missingOk, headers });
  if (bytes == null) {
    try { writeAtomicFileSync(missing, JSON.stringify({ url, at: new Date().toISOString(), status: 404 })); }
    catch { /* A missing marker is only an optimization. */ }
    return null;
  }
  try { fs.unlinkSync(missing); } catch { /* Nothing to clear. */ }
  return writeCached(root, url, bytes);
}

export async function getRemoteText(root: string, fetchResource: any, url: string, options: any = {}) {
  const bytes = await getRemote(root, fetchResource, url, options);
  return bytes ? textOf(bytes) : null;
}

export async function getRemoteJson(root: string, fetchResource: any, url: string, options: any = {}) {
  const text = await getRemoteText(root, fetchResource, url, options);
  if (text == null) return null;
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error(`资源 JSON 格式无效：${url}`), { permanent: true }); }
}

export async function discoverEndpoints(fetchResource: any, root: string) {
  const manifestText = await getRemoteText(root, fetchResource, MANIFEST_URL, { fresh: true, readOnly: false, timeout: 60000 });
  if (!manifestText) throw new Error('无法读取游戏公开配置。');
  let manifest: any;
  try { manifest = JSON.parse(manifestText); }
  catch { throw new Error('游戏公开配置格式无效。'); }
  const urls = manifest?.url;
  if (!urls?.auth || !urls?.api || !urls?.assets) throw new Error('游戏公开配置缺少接口地址。');

  const page = await getRemoteText(root, fetchResource, BUILD_PAGE_URL, { fresh: true, readOnly: false, timeout: 60000 });
  if (!page) throw new Error('无法读取游戏页面配置。');
  const buildId = /prod\/([0-9a-f-]{36})\/__settings__\.js/.exec(page)?.[1]
    || /__settings__\.js/i.test(page) && /"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?/.exec(page)?.[1];
  if (!buildId) throw new Error('无法确认游戏资源版本。');

  const loginBody = JSON.stringify({
    uid: randomUUID(), apikey: API_KEY,
    osName: 'Windows', osVersion: '10', browserName: 'Chrome', browserVersion: '120',
    navigatorUserAgent: 'Mozilla/5.0', navigatorPlatform: 'Win32', navigatorVendor: 'Google Inc.'
  });
  const loginUrl = `${urls.auth}/login?x=${randomBytes(6).toString('hex')}`;
  const loginBytes = await remoteBytes(fetchResource, loginUrl, {
    method: 'POST', body: loginBody, timeout: 60000,
    headers: { 'content-type': 'application/json', 'accept': 'application/json' }
  });
  if (!loginBytes) throw new Error('游戏匿名会话创建失败。');
  let login: any;
  try { login = JSON.parse(textOf(loginBytes)); } catch { throw new Error('游戏匿名会话响应格式无效。'); }
  const token = login?.accessToken;
  if (!token || typeof token !== 'string') throw new Error('游戏匿名会话未返回访问令牌。');

  const playerUrl = `${urls.api}/_king/player/all`;
  const playerText = await (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const bytes = await remoteBytes(fetchResource, playerUrl, {
          timeout: 60000, headers: { 'authorization': `Bearer ${token}`, 'accept': 'application/json' }
        });
        return textOf(bytes!);
      } catch (error: any) {
        if (error?.permanent || attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt));
      }
    }
    return '';
  })();
  let masterdataId: string | null = null;
  try {
    const player = JSON.parse(playerText);
    const value = player?.adminMasterdata?.id;
    if (value != null) masterdataId = String(value);
  } catch { /* Fall back to a textual match below. */ }
  if (!masterdataId) masterdataId = /"adminMasterdata"\s*:\s*\{\s*"id"\s*:\s*(\d+)/.exec(playerText)?.[1] || null;
  if (!masterdataId || !/^\d+$/.test(masterdataId)) throw new Error('无法确认游戏主数据版本。');

  return {
    buildId,
    masterdataId,
    urls: {
      auth: urls.auth, api: urls.api, masterdata: urls.masterdata, assets: urls.assets,
      buildBase: `${D1KIG_BASE}/king/prod/${buildId}`
    }
  };
}

export async function eachLimit<T>(items: T[], work: (item: T) => Promise<unknown>, limit = 3) {
  let index = 0, failed = false, failure: unknown;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length && !failed) {
      try { await work(items[index++]); }
      catch (error) { failed = true; failure = error; }
    }
  }));
  if (failed) throw failure;
}
