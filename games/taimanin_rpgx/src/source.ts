import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { runUnity } from './unity.ts';

export const CDN_ORIGIN = 'https://dntgnyxcho2sk.cloudfront.net';
export const CATALOG_BASE = CDN_ORIGIN + '/asset_bundles/WebGL/LIVE/';
export const CATALOG_URLS: Record<string, string> = {
  rpgx: CATALOG_BASE + 'catalog_rpgx.bin',
  basicimage: CATALOG_BASE + 'catalog_basicimage.bin',
  r18image: CATALOG_BASE + 'catalog_r18image.bin',
  table: CATALOG_BASE + 'catalog_table.bin',
};

export const sha = (text: string, len = 24) => createHash('sha256').update(text).digest('hex').slice(0, len);

export function voiceUrl(tag: string): string {
  const clean = String(tag || '').trim();
  const r18 = /_r18$/i.test(clean);
  const base = r18 ? clean.slice(0, -4) : clean;
  const idx = base.lastIndexOf('_');
  const folder = idx > 0 ? base.slice(0, idx) : base;
  const sub = r18 ? 'Voice_r18' : 'Voice';
  return `${CDN_ORIGIN}/asset_bundles/DirectDownloadBundles/Adv/${sub}/${encodeURIComponent(folder)}/${encodeURIComponent(clean)}.ogg`;
}

export function writeAtomic(file: string, data: Buffer | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function readJsonFile<T = any>(file: string, fallback: T | null = null): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonFile(file: string, data: any) {
  writeAtomic(file, JSON.stringify(data));
}

const inflight = new Map<string, Promise<string>>();

/** Download a UnityFS bundle to root/cache/unity-bundles/<hash>.bundle (cached & atomic). */
export async function ensureBundle(root: string, url: string, fetchResource: any): Promise<string> {
  if (!url || !/^https:\/\//.test(url)) throw new Error('资源 bundle 地址无效。');
  const file = path.join(root, 'cache/unity-bundles', sha(url, 32) + '.bundle');
  if (fs.existsSync(file) && fs.statSync(file).size > 1024) return file;
  const key = 'bundle:' + url;
  if (inflight.has(key)) return inflight.get(key)!;
  const promise = (async () => {
    let lastError: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchResource(url, { signal: AbortSignal.timeout(240000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 64 || buf.subarray(0, 7).toString('latin1') !== 'UnityFS') {
          throw new Error('返回内容不是 UnityFS bundle（' + buf.length + 'B）');
        }
        writeAtomic(file, buf);
        return file;
      } catch (error: any) {
        lastError = error;
        if (attempt < 2) await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    throw new Error('bundle 下载失败：' + (lastError?.message || lastError));
  })().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

export function findFolderMatch(name: string, folders: Record<string, string>): { folder: string; url: string } | null {
  const nl = String(name || '').toLowerCase().trim();
  if (!nl || !folders) return null;
  let best: string | null = null;
  for (const key of Object.keys(folders)) {
    if (nl.startsWith(key) && (best === null || key.length > best.length)) best = key;
  }
  return best ? { folder: best, url: folders[best] } : null;
}

export interface AdvMap {
  chrFolders: Record<string, string>;
  chrFoldersR18: Record<string, string>;
  evFolders: Record<string, string>;
  evFoldersR18: Record<string, string>;
  evExact: Record<string, string>;
  bgs: Record<string, string>;
  bgms: Record<string, string>;
  images: Record<string, string>;
  seBundle: string;
  scenNormal: string;
  scenR18: string;
  tableBundle: string;
}

export class Source {
  root: string;
  fetchResource: any;
  libraryDir: string;
  advMap: AdvMap | null = null;
  advMapMtime = 0;
  resolvedCache = new Map<string, any>();

  constructor(root: string, fetchResource: any) {
    this.root = root;
    this.fetchResource = fetchResource;
    this.libraryDir = path.join(root, 'library');
  }

  getAdvMap(): AdvMap {
    const file = path.join(this.root, 'metadata/adv-map.json');
    const st = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    if (!this.advMap || st !== this.advMapMtime) {
      const data = readJsonFile<AdvMap>(file);
      if (!data) throw new Error('尚未生成对魔忍资源索引（metadata/adv-map.json），请先同步目录。');
      this.advMap = data;
      this.advMapMtime = st;
    }
    return this.advMap!;
  }

  rel(file: string): string {
    return path.relative(this.libraryDir, file).split(path.sep).join('/');
  }

  mediaPath(sub: string, filename: string): string {
    const target = path.join(this.libraryDir, 'media', sub, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  }

  private cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.resolvedCache.get(key);
    if (hit && !(hit instanceof Promise)) return Promise.resolve(hit as T);
    if (hit instanceof Promise) return hit;
    const p = fn().then(result => { this.resolvedCache.set(key, result); return result; })
      .catch(err => { this.resolvedCache.delete(key); throw err; });
    this.resolvedCache.set(key, p);
    return p;
  }

  private async runOp(item: any): Promise<any> {
    const res = await runUnity(this.root, { command: 'media', ...item }, 180000);
    return res;
  }

  matchActorFolder(name: string) {
    const adv = this.getAdvMap();
    const r18 = /_r18$/i.test(name);
    const pools = r18 ? [adv.chrFoldersR18, adv.chrFolders] : [adv.chrFolders, adv.chrFoldersR18];
    for (const pool of pools) {
      const hit = findFolderMatch(name, pool);
      if (hit) return hit;
    }
    return null;
  }

  matchEv(evName: string): { kind: 'sprite' | 'ev'; url: string; folder?: string } | null {
    const adv = this.getAdvMap();
    const nl = evName.toLowerCase();
    if (adv.evExact[nl]) return { kind: 'sprite', url: adv.evExact[nl] };
    const r18 = /_r18$/i.test(nl);
    const pools = r18 ? [adv.evFoldersR18, adv.evFolders] : [adv.evFoldersR18, adv.evFolders];
    for (const pool of pools) {
      const hit = findFolderMatch(evName, pool);
      if (hit) return { kind: 'ev', url: hit.url, folder: hit.folder };
    }
    // Non-r18 EV name sometimes matches an evExact key with a different suffix (e.g. variant).
    const exactKeys = Object.keys(adv.evExact);
    let best: string | null = null;
    for (const k of exactKeys) {
      if ((nl.startsWith(k) || k.startsWith(nl)) && (best === null || k.length > best.length)) best = k;
    }
    if (best && best.length >= Math.min(nl.length, 6)) return { kind: 'sprite', url: adv.evExact[best] };
    return null;
  }

  matchBg(name: string): string | null {
    const adv = this.getAdvMap();
    const nl = name.toLowerCase();
    if (adv.bgs[nl]) return adv.bgs[nl];
    const stripped = nl.replace(/^kar_/, '');
    if (adv.bgs[stripped]) return adv.bgs[stripped];
    const keys = Object.keys(adv.bgs);
    let best: string | null = null;
    for (const k of keys) {
      const base = k.replace(/^kar_/, '');
      if ((base.startsWith(stripped.slice(0, -1)) && stripped.length >= 6) ||
          (stripped.startsWith(base) && base.length >= 6)) {
        if (best === null || base.length > best.length) best = base;
      }
    }
    return best ? adv.bgs[best] || adv.bgs[Object.keys(adv.bgs).find(k => k.replace(/^kar_/, '') === best)!] : null;
  }

  matchIconKey(uniBase: string): string | null {
    const adv = this.getAdvMap();
    const u = uniBase.includes('_') ? uniBase : uniBase.replace(/^uni/i, 'uni_');
    for (const candidate of [`Image/Chr/S/${u}_s.png`, `Image/Chr/S/${u}_r18_s.png`, `Image/Chr/Bt/${u}_bt.png`, `Image/Chr/Bt/${u}_r18_bt.png`]) {
      if (adv.images[candidate]) return candidate;
    }
    const lower = Object.keys(adv.images).find(k => k.startsWith(`Image/Chr/S/${u}`) || k.startsWith(`Image/Chr/Bt/${u}`));
    return lower || null;
  }

  cardImageKeys(uniBase: string): string[] {
    const adv = this.getAdvMap();
    const u = uniBase.includes('_') ? uniBase : uniBase.replace(/^uni/i, 'uni_');
    return [`Image/Chr/L/${u}_l_1.png`, `Image/Chr/L/${u}_r18_l_1.png`].filter(k => adv.images[k]);
  }

  async resolve(kind: string, u: string, extra: { variant?: string } = {}): Promise<any> {
    u = String(u || '').trim();
    if (!u || u.length > 300 || u.includes('..')) throw new Error('无效的资源参数。');
    const adv = this.getAdvMap();

    if (kind === 'actor') {
      const variant = String(extra.variant || '');
      const key = `actor|${u.toLowerCase()}|${variant.toLowerCase()}`;
      return this.cached(key, async () => {
        const hit = this.matchActorFolder(u);
        if (!hit) throw new Error('未找到立绘：' + u);
        const bundle = await ensureBundle(this.root, hit.url, this.fetchResource);
        const out = this.mediaPath('portrait', sha(key, 28) + '.png');
        const res = await this.runOp({ op: 'actor', bundle, name: variant || u, out });
        return { file: this.rel(res.out), width: res.width, height: res.height, variants: res.variants || [], fallback: !!res.fallback, folder: hit.folder };
      });
    }
    if (kind === 'ev') {
      const variant = String(extra.variant || '');
      const key = `ev|${u.toLowerCase()}|${variant.toLowerCase()}`;
      return this.cached(key, async () => {
        const hit = this.matchEv(u);
        if (!hit) throw new Error('未找到 CG：' + u);
        const bundle = await ensureBundle(this.root, hit.url, this.fetchResource);
        const out = this.mediaPath('ev', sha(key, 28) + '.png');
        const res = hit.kind === 'sprite'
          ? await this.runOp({ op: 'sprite', bundle, name: u, out })
          : await this.runOp({ op: 'ev', bundle, name: variant || u, out, allowFallback: true });
        return { file: this.rel(res.out), width: res.width, height: res.height, folder: hit.folder || u };
      });
    }
    if (kind === 'bg') {
      const key = `bg|${u.toLowerCase()}`;
      return this.cached(key, async () => {
        const url = this.matchBg(u);
        if (!url) throw new Error('未找到背景：' + u);
        const bundle = await ensureBundle(this.root, url, this.fetchResource);
        const out = this.mediaPath('bg', sha(url, 28) + '.png');
        const res = await this.runOp({ op: 'bg', bundle, name: u, out });
        return { file: this.rel(res.out), width: res.width, height: res.height };
      });
    }
    if (kind === 'sprite') {
      // Direct Image/Chr/... bundle key (card art / icon).
      const url = adv.images[u];
      if (!url) throw new Error('未找到图像资源：' + u);
      const key = `sprite|${u}`;
      return this.cached(key, async () => {
        const bundle = await ensureBundle(this.root, url, this.fetchResource);
        const out = this.mediaPath('sprite', sha(u, 28) + '.png');
        const stem = u.split('/').pop() || u;
        const res = await this.runOp({ op: 'sprite', bundle, name: stem, out });
        return { file: this.rel(res.out), width: res.width, height: res.height };
      });
    }
    if (kind === 'icon') {
      return this.cached(`icon|${u}`, async () => {
        const iconKey = this.matchIconKey(u);
        if (!iconKey) throw new Error('未找到角色头像：' + u);
        return this.resolve('sprite', iconKey);
      });
    }
    if (kind === 'bgm' || kind === 'se') {
      const key = `${kind}|${u.toLowerCase()}`;
      return this.cached(key, async () => {
        const url = kind === 'bgm' ? adv.bgms[u.toLowerCase()] : adv.seBundle;
        if (!url) throw new Error('未找到音频资源：' + u);
        const bundle = await ensureBundle(this.root, url, this.fetchResource);
        const out = this.mediaPath(kind, u.toLowerCase().replace(/[^a-z0-9_.-]/g, '_') + '.m4a');
        const res = await this.runOp({ op: 'audio', bundle, name: u, out });
        return { file: this.rel(res.out), clip: res.clip || u };
      });
    }
    if (kind === 'voice') {
      const key = `voice|${u}`;
      return this.cached(key, async () => {
        const out = this.mediaPath('voice', sha(u, 28) + '.ogg');
        if (!fs.existsSync(out) || fs.statSync(out).size < 64) {
          const url = voiceUrl(u);
          let lastErr: any = null;
          let saved = false;
          for (let attempt = 0; attempt < 2 && !saved; attempt++) {
            try {
              const res = await this.fetchResource(url, { signal: AbortSignal.timeout(60000) });
              if (!res.ok) throw new Error('HTTP ' + res.status);
              const buf = Buffer.from(await res.arrayBuffer());
              if (buf.length < 32 || buf.subarray(0, 4).toString('latin1') !== 'OggS') throw new Error('返回内容不是 Ogg 音频');
              writeAtomic(out, buf);
              saved = true;
            } catch (error: any) { lastErr = error; }
          }
          if (!saved) throw new Error('语音下载失败（' + u + '）：' + (lastErr?.message || '未知错误'));
        }
        return { file: this.rel(out), url: voiceUrl(u) };
      });
    }
    throw new Error('不支持的资源类型：' + kind);
  }
}

const sources = new Map<string, Source>();
export function getSource(root: string, fetchResource: any): Source {
  let s = sources.get(root);
  if (!s || (fetchResource && s.fetchResource !== fetchResource)) {
    s = new Source(root, fetchResource);
    sources.set(root, s);
  }
  return s;
}
