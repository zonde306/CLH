import fs from 'node:fs';
import path from 'node:path';
import { writeJsonFile } from './source.ts';

export const CDN_BASE = 'https://lsz-cdn.ingame.jp/dxblClient/WebH5/WebGL/0.0.0.4/';
export const PACKAGES = ['DefaultPackage', 'LangPackage', 'RawFilePackage'] as const;

export interface RawBundle { name: string; md5: string; size: number; url: string }
export interface RawAsset { name: string; bi: number }
export interface ParsedManifest {
  pkg: string;
  pkgver: string;
  bundles: RawBundle[];
  assets: RawAsset[];
}

class Reader {
  buf: Buffer;
  o: number;
  constructor(buf: Buffer) { this.buf = buf; this.o = 0; }
  u8() { return this.buf[this.o++]; }
  u16() { const v = this.buf.readUInt16LE(this.o); this.o += 2; return v; }
  i32() { const v = this.buf.readInt32LE(this.o); this.o += 4; return v; }
  str() { const n = this.u16(); const s = this.buf.toString('utf8', this.o, this.o + n); this.o += n; return s; }
}

/** Parse YooAsset OOY binary manifest (layout verified against client manifests). */
export function parseManifest(buf: Buffer, cdnBase = CDN_BASE): ParsedManifest {
  if (buf.length < 32 || buf.subarray(0, 4).toString('latin1') !== 'OOY\0') throw new Error('不是有效的 YooAsset 清单文件。');
  const r = new Reader(buf);
  r.o = 8;
  r.u8(); // flag
  r.i32(); r.i32(); r.i32();
  r.str(); // pipeline
  const pkg = r.str();
  const pkgver = r.str();
  r.str(); // build time
  const ntag = r.u16();
  for (let i = 0; i < ntag; i++) r.str();
  const npaths = r.u16();
  for (let i = 0; i < npaths; i++) r.str();
  const acount = r.i32();
  r.u16(); // lead
  const rawAssets: Array<{ name: string; bi: number }> = [];
  for (let i = 0; i < acount; i++) {
    const name = r.str();
    const c1 = r.u16();
    for (let j = 0; j < c1; j++) r.u16();
    const bi = r.i32();
    const c2 = r.u16();
    for (let j = 0; j < c2; j++) r.i32();
    r.u16();
    rawAssets.push({ name, bi });
  }
  // Zero padding u16(s) separate asset records from bundle records.
  while (r.o + 2 <= buf.length && buf.readUInt16LE(r.o) === 0) r.o += 2;
  const rawBundles: Array<{ name: string; md5: string; size: number }> = [];
  const prefix = `${pkg.toLowerCase()}_`;
  while (r.o + 40 <= buf.length) {
    const save = r.o;
    const n = buf.readUInt16LE(r.o);
    if (n < 10 || n > 512 || r.o + n + 39 > buf.length) break;
    const name = r.str();
    if (!name.toLowerCase().startsWith(prefix) || !/^[\x20-\x7e]+\.[a-z0-9]+$/i.test(name)) { r.o = save; break; }
    r.o += 4; // crc/flags
    const md5 = buf.subarray(r.o, r.o + 16).toString('hex');
    r.o += 16;
    r.o += 4; // secondary crc
    const size = r.i32();
    r.o += 5; // reserved zeros
    const tagCount = r.u16();
    if (tagCount > 100) { r.o = save; break; }
    r.o += tagCount * 2;
    const depCount = r.u16();
    if (depCount > 2000 || r.o + depCount * 4 > buf.length) { r.o = save; break; }
    r.o += depCount * 4;
    rawBundles.push({ name, md5, size });
  }
  const bundles: RawBundle[] = rawBundles.map(b => {
    const dot = b.name.lastIndexOf('.');
    const stem = b.name.slice(0, dot);
    const ext = b.name.slice(dot);
    return { ...b, url: `${cdnBase}${stem}_${b.md5}${ext}` };
  });
  return { pkg, pkgver, bundles, assets: rawAssets };
}

export interface CachedPackageManifest {
  pkg: string;
  version: string;
  fetchedAt: number;
  manifest: ParsedManifest;
}

/** Download package .version + <pkg>_<version>.bytes (anonymous CDN), with local disk cache. */
export async function getPackageManifest(
  root: string,
  pkg: string,
  fetchResource: (url: string, init?: any) => Promise<Response>,
  { force = false, ttlMs = 20 * 60 * 1000, signal }: { force?: boolean; ttlMs?: number; signal?: AbortSignal } = {},
): Promise<ParsedManifest> {
  const dir = path.join(root, 'cache/manifests');
  fs.mkdirSync(dir, { recursive: true });
  const cacheFile = path.join(dir, `${pkg}.json`);
  let cached: CachedPackageManifest | null = null;
  try { cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { cached = null; }
  if (!force && cached && Date.now() - cached.fetchedAt < ttlMs) return cached.manifest;

  const get = async (url: string) => {
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchResource(url, { signal: signal || AbortSignal.timeout(120000) });
        if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
        return Buffer.from(await res.arrayBuffer());
      } catch (error) {
        lastErr = error;
        if (attempt < 2) await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
      }
    }
    throw lastErr || new Error('下载清单失败');
  };

  try {
    const verText = (await get(`${CDN_BASE}${pkg}.version`)).toString('utf8').trim();
    if (!verText || verText.length > 64 || /[<>\s]/.test(verText)) throw new Error(`${pkg}.version 内容异常：${verText.slice(0, 60)}`);
    if (!force && cached && cached.version === verText) {
      writeJsonFile(cacheFile, { ...cached, fetchedAt: Date.now() });
      return cached.manifest;
    }
    const bin = await get(`${CDN_BASE}${pkg}_${encodeURIComponent(verText)}.bytes`);
    const parsed = parseManifest(bin);
    writeJsonFile(cacheFile, { pkg, version: verText, fetchedAt: Date.now(), manifest: parsed });
    return parsed;
  } catch (error) {
    if (cached) return cached.manifest;
    throw error;
  }
}

export interface AdvMap {
  version: number;
  builtAt: string;
  pkgVersions: Record<string, string>;
  audioBanks: Record<string, Record<string, string>>;
  dataUrl: string;
  lanJpUrl: string;
  fightBig: Record<string, string>;
  shipMeet: Record<string, string>;
  shipBg: Record<string, string>;
  avatarIconUrl: string;
  bgMap: Record<string, string>;
  rescue: Record<string, string>;
  shipVideo: Record<string, string>;
  videos: Record<string, { url: string; file: string }>;
  actors?: Record<string, { kind: 'video' | 'image'; id: string }>;
  actorStatic?: Record<string, string>;
}

const stemOf = (file: string) => {
  const base = file.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
};

/** Build compact O(1) asset lookup map from parsed manifests (stored in metadata/adv-map.json). */
export function buildAdvMap(manifests: Record<string, ParsedManifest>, versionText: Record<string, string> = {}): AdvMap {
  const dm = manifests.DefaultPackage;
  const lm = manifests.LangPackage;
  const rm = manifests.RawFilePackage;
  if (!dm || !lm || !rm) throw new Error('清单不完整（需要 DefaultPackage / LangPackage / RawFilePackage）。');

  const audioBanks: Record<string, Record<string, string>> = {};
  for (let bi = 0; bi < lm.bundles.length; bi++) {
    const b = lm.bundles[bi];
    const m = b.name.match(/_audioasset_([a-z]+_[a-z0-9]+?)(?:_shard_\d+)?\.bundle$/);
    if (!m) continue;
    const bank = m[1];
    audioBanks[bank] ||= {};
  }
  for (const a of lm.assets) {
    if (a.bi < 0 || a.bi >= lm.bundles.length) continue;
    const b = lm.bundles[a.bi];
    const m = b.name.match(/_audioasset_([a-z]+_[a-z0-9]+?)(?:_shard_\d+)?\.bundle$/);
    if (!m) continue;
    const bank = m[1];
    const key = stemOf(a.name).toLowerCase();
    if (!audioBanks[bank][key]) audioBanks[bank][key] = b.url;
  }

  const fightBig: Record<string, string> = {};
  const shipMeet: Record<string, string> = {};
  const shipBg: Record<string, string> = {};
  const bgMap: Record<string, string> = {};
  const rescue: Record<string, string> = {};
  let avatarIconUrl = '';
  let dataUrl = '';
  let lanJpUrl = '';

  for (const a of dm.assets) {
    if (a.bi < 0 || a.bi >= dm.bundles.length) continue;
    const b = dm.bundles[a.bi];
    const name = b.name;
    const stem = stemOf(a.name);
    if (name.includes('_icon_fightbighead_')) {
      const m = name.match(/_icon_fightbighead_sdk_ingame_(.+)\.bundle$/) || name.match(/_icon_fightbighead_(.+)\.bundle$/);
      const id = m ? m[1] : stem;
      if (!fightBig[id]) fightBig[id] = b.url;
    } else if (name.includes('_icon_shipmeet_')) {
      const m = name.match(/_icon_shipmeet_(.+)\.bundle$/);
      if (m) shipMeet[m[1]] = b.url;
    } else if (name.includes('_icon_shipbg_')) {
      const m = name.match(/_icon_shipbg_(\d+)\.bundle$/);
      if (m) shipBg[m[1]] = b.url;
    } else if (name.includes('_icon_avatar_sdk_ingame.')) {
      avatarIconUrl = b.url;
    } else if (name === 'defaultpackage_assets_download_icon_bg.bundle' || name.includes('_icon_bg_sdk_ingame.')) {
      bgMap[stem.toLowerCase()] = b.url;
      // Also map file stem without extension variations just in case.
      bgMap[a.name.toLowerCase()] = b.url;
    } else if (name.includes('_icon_rescue_') && /^open/i.test(stem) || (name.includes('_icon_rescue_') && /_open$/i.test(stem))) {
      rescue[stem.toLowerCase()] = b.url;
    } else if (name.includes('_datatable_data.')) {
      dataUrl = b.url;
    }
  }
  // Fallback bg keys from asset name stems.
  for (const a of dm.assets) {
    const b = dm.bundles[a.bi];
    if (b && (b.name === 'defaultpackage_assets_download_icon_bg.bundle' || b.name.includes('_icon_bg_sdk_ingame.'))) {
      bgMap[stemOf(a.name).toLowerCase()] = b.url;
    }
  }
  for (const a of lm.assets) {
    if (a.name === 'lan_Jp.bytes') {
      const b = lm.bundles[a.bi];
      if (b) lanJpUrl = b.url;
    }
  }

  const shipVideo: Record<string, string> = {};
  const videos: Record<string, { url: string; file: string }> = {};
  for (const a of rm.assets) {
    if (a.bi < 0 || a.bi >= rm.bundles.length) continue;
    const b = rm.bundles[a.bi];
    if (b.name.includes('_shipvideo_')) {
      shipVideo[stemOf(a.name)] = b.url;
    } else if (b.name.includes('_videoasset_')) {
      videos[stemOf(a.name).toLowerCase()] = { url: b.url, file: a.name };
    }
  }

  return {
    version: 1,
    builtAt: new Date().toISOString(),
    pkgVersions: versionText,
    audioBanks,
    dataUrl,
    lanJpUrl,
    fightBig,
    shipMeet,
    shipBg,
    avatarIconUrl,
    bgMap,
    rescue,
    shipVideo,
    videos,
  };
}
