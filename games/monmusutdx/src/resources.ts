import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256, loadPack, routeKey, saveManifest } from '../../../app/pack.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';

export const ASSET_ORIGIN = 'https://assets.game-monmusu-td.net/assetbundles/';
export const VERSION_URL = 'https://gapi.game-monmusu-td.net/api/asset_bundle/version';
export const VERSION_BODY = JSON.stringify({ provider: 'dmm', cvr: '1.1.152', cv: 'cl.dmm.web.r' });
export const assetListBase = (version: string) => `${ASSET_ORIGIN}ver_${version}/webgl_r18/`;
export const assetBundleBase = (baseVersion: string) => `${ASSET_ORIGIN}ver_${baseVersion}/webgl_r18/`;
export const STATUS_FILE = 'state/monmusutdx-status.json';
export const MASTER_BUNDLES: Record<string, string> = {
  tables: 'a4a197b8ff3816f0ddf353ead4768c80',
  units: '94840ed598854fe89a08f12ceb25fd1e',
  config: 'e21bec7d43acf93920ddb84dcb19cefc',
};
export const XOR_KEY = Buffer.from(
  '94BBB610A7FFFFCC27FC374D5D794B17869B9C1A31B9940F99223396E6732562' +
  '622573E6963322990F94B9311A9C9B86174B795D4D37FC27CCFFFFA710B6BB94', 'hex');
const UNITY_MAGIC = Buffer.from('UnityFS\0');

export const md5Name = (name: string) => createHash('md5')
  .update(name.toLowerCase().replace(/\//g, '-'), 'utf8').digest('hex');
export const validRoleId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,6}$/.test(value);
export const readJson = (file: string, fallback: any = null): any => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
};
export const writeJson = (file: string, data: unknown) => writeAtomicFileSync(file, JSON.stringify(data));

export function decryptBundle(bytes: Buffer, name: string) {
  if (bytes.subarray(0, 8).equals(UNITY_MAGIC)) return bytes;
  const output = Buffer.allocUnsafe(bytes.length);
  for (let i = 0; i < bytes.length; i++) output[i] = bytes[i] ^ XOR_KEY[i % XOR_KEY.length];
  if (!output.subarray(0, 8).equals(UNITY_MAGIC)) throw Object.assign(new Error(`资源包格式无效：${name}`), { permanent: true });
  return output;
}

export interface AblistEntry { hash: string; path: string; size: number; }

export class Resources {
  pack: any;
  records = new Map<string, any>();
  entries: Record<string, AblistEntry> | null = null;
  version = '';
  baseVersion = '';
  listBase = '';
  base = '';
  verified = new Set<string>();
  constructor(public root: string, public fetchResource = fetchModuleResource) {
    this.pack = loadPack(path.join(root, 'cache'));
    for (const rows of Object.values<any[]>(this.pack.manifest.routes || {})) for (const record of rows) {
      if (typeof record?.url === 'string' && record.url.startsWith(ASSET_ORIGIN) && record.method === 'GET' && record.status === 200 && /^[a-f0-9]{64}$/.test(record.body || '')) {
        const md5 = /assetbundles\/[^/]+\/[^/]+\/[a-f0-9]{32}([a-f0-9]{32})\.bytes$/.exec(record.url)?.[1];
        if (md5) this.records.set(md5, record);
      }
    }
    const cached = readJson(path.join(root, 'metadata/ablist.json'));
    if (cached?.entries && cached.version && cached.baseVersion) {
      this.entries = cached.entries; this.version = cached.version; this.baseVersion = cached.baseVersion;
      this.listBase = assetListBase(this.version); this.base = assetBundleBase(this.baseVersion);
    }
  }
  async fetchVersion() {
    const response = await this.fetchResource(VERSION_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: VERSION_BODY,
      signal: AbortSignal.timeout(60000)
    });
    if (response.status !== 200) { await response.body?.cancel(); throw new Error(`无法获取游戏资源版本（HTTP ${response.status}）。`); }
    const payload = await response.json();
    const version = String(payload?.data?.version || '');
    if (!/^[a-zA-Z0-9]+$/.test(version)) throw new Error('游戏资源版本格式无效。');
    return version;
  }
  async ensureAblist(refresh = false, force = false) {
    if (this.entries && this.base && !refresh) return this.entries;
    const file = path.join(this.root, 'metadata/ablist.json');
    if (!refresh) {
      const cached = readJson(file);
      if (cached?.entries && cached.version && cached.baseVersion && Object.keys(cached.entries).length) {
        this.entries = cached.entries; this.version = cached.version; this.baseVersion = cached.baseVersion;
        this.listBase = assetListBase(this.version); this.base = assetBundleBase(this.baseVersion);
        return this.entries;
      }
    }
    let lastError: any;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const version = await this.fetchVersion();
        const listBase = assetListBase(version);
        const response = await this.fetchResource(listBase + 'ablist.json', { signal: AbortSignal.timeout(120000) });
        if (response.status !== 200) { await response.body?.cancel(); throw Object.assign(new Error(`资源版本列表下载失败（HTTP ${response.status}）。`), { permanent: true }); }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 64 * 1024 ** 2) throw Object.assign(new Error('资源版本列表超过大小限制。'), { permanent: true });
        const data = JSON.parse(bytes.toString('utf8'));
        if (!Array.isArray(data?.data)) throw Object.assign(new Error('资源版本列表格式无效。'), { permanent: true });
        const baseVersion = String(data.baseVersion ?? '');
        if (!/^[0-9]+$/.test(baseVersion)) throw Object.assign(new Error('资源版本列表缺少基础版本。'), { permanent: true });
        const base = assetBundleBase(baseVersion);
        const entries: Record<string, AblistEntry> = {};
        for (const item of data.data) {
          if (!/^[a-f0-9]{32}\.bytes$/.test(item?.path) || !/^[a-f0-9]{32}$/.test(item?.hash)) continue;
          entries[item.path.slice(0, 32)] = { hash: item.hash, path: item.path, size: Number(item.size) || 0 };
        }
        if (!Object.keys(entries).length) throw Object.assign(new Error('资源版本列表为空。'), { permanent: true });
        this.version = version; this.baseVersion = baseVersion; this.listBase = listBase; this.base = base; this.entries = entries;
        writeJson(file, { source: listBase + 'ablist.json', version, baseVersion, entries });
        return entries;
      } catch (error) {
        lastError = error;
        if (error?.permanent || force) break;
        if (attempt < 3) await delay(500 * 2 ** attempt);
      }
    }
    throw new Error(`无法获取资源版本列表：${lastError?.message || lastError}`);
  }
  md5Of(nameOrMd5: string) {
    return /^[a-f0-9]{32}$/.test(nameOrMd5) ? nameOrMd5 : md5Name(nameOrMd5);
  }
  exists(nameOrMd5: string) {
    if (!this.entries) return false;
    return !!this.entries[this.md5Of(nameOrMd5)];
  }
  entry(nameOrMd5: string) {
    if (!this.entries) return null;
    const md5 = this.md5Of(nameOrMd5);
    const entry = this.entries[md5];
    return entry ? { md5, ...entry } : null;
  }
  file(nameOrMd5: string) {
    if (!this.entries || !this.base) return null;
    const md5 = this.md5Of(nameOrMd5);
    const entry = this.entries[md5];
    const record = this.records.get(md5);
    if (!entry || !record || record.url !== this.base + entry.hash + entry.path) return null;
    const file = path.join(this.pack.root, 'bodies', record.body);
    try {
      if (fs.statSync(file).size !== record.size) return null;
      if (!this.verified.has(record.body)) {
        if (sha256(fs.readFileSync(file)) !== record.body) return null;
        this.verified.add(record.body);
      }
      return file;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  put(md5: string, entry: AblistEntry, bytes: Buffer) {
    const digest = sha256(bytes), file = path.join(this.pack.root, 'bodies', digest);
    if (!fs.existsSync(file) || sha256(fs.readFileSync(file)) !== digest) writeAtomicFileSync(file, bytes);
    const url = this.base + entry.hash + entry.path;
    const record = { url, method: 'GET', status: 200, body: digest, size: bytes.length, headers: [], mimeType: 'application/octet-stream', range: '' };
    this.pack.manifest.routes[routeKey('GET', url)] = [record];
    this.records.set(md5, record);
    this.verified.add(digest);
    return file;
  }
  putBytes(nameOrMd5: string, bytes: Buffer) {
    const md5 = this.md5Of(nameOrMd5);
    const entry = this.entries?.[md5] || { hash: md5, path: md5 + '.bytes', size: bytes.length };
    return this.put(md5, entry, bytes);
  }
  async get(nameOrMd5: string, refresh = false) {
    await this.ensureAblist();
    const md5 = this.md5Of(nameOrMd5);
    const entry = this.entries?.[md5];
    if (!entry) throw Object.assign(new Error(`资源包不存在：${nameOrMd5}`), { permanent: true });
    if (!refresh) { const local = this.file(md5); if (local) return local; }
    const url = this.base + entry.hash + entry.path;
    const maxBytes = 512 * 1024 ** 2;
    if (entry.size > maxBytes) throw Object.assign(new Error('资源包超过大小限制。'), { permanent: true });
    let payload: Buffer | null = null, lastError: any;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await this.fetchResource(url, { signal: AbortSignal.timeout(240000) });
        if (response.status !== 200) {
          await response.body?.cancel();
          throw Object.assign(new Error(`资源下载失败（HTTP ${response.status}）：${nameOrMd5}`), { permanent: true });
        }
        const chunks: Buffer[] = []; let size = 0;
        for await (const part of response.body as any) {
          const chunk = Buffer.from(part); size += chunk.length;
          if (size > maxBytes) throw Object.assign(new Error('资源包超过大小限制。'), { permanent: true });
          chunks.push(chunk);
        }
        payload = Buffer.concat(chunks);
        break;
      } catch (error) {
        lastError = error;
        if (error?.permanent) break;
        const code = error?.code || error?.cause?.code || error?.name;
        if (!['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR', 'TimeoutError', 'AbortError'].includes(code || '')) break;
        if (attempt < 3) await delay(500 * 2 ** attempt);
      }
    }
    if (!payload) throw new Error(`资源下载失败：${nameOrMd5}（${lastError?.message || lastError}）`);
    const decrypted = decryptBundle(payload, nameOrMd5);
    return this.put(md5, entry, decrypted);
  }
  save() { saveManifest(this.pack.root, this.pack.manifest); }
}

export async function eachLimit<T>(items: T[], work: (item: T) => Promise<unknown>, limit = 4) {
  let index = 0, failed = false, failure: unknown;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length && !failed) {
      try { await work(items[index++]); }
      catch (error) { failed = true; failure = error; }
    }
  }));
  if (failed) throw failure;
}
