import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import {
  BGM_TABLE, CONFIG_URL, DICTIONARY_URL, FACE_REMOTE_BASE, HD_BASE,
  INDEX_HTML_URL, MAIN_BASE, MAIN_JS_URL, RESOLVE_KINDS, SCENE_REMOTE_BASE, VDRAWING_REMOTE_BASE,
} from './constants.ts';
import { CocosIndex, extractSkeletonData, extractStoryAssets } from './cocos.ts';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export function readJsonFile<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonFile(file: string, data: unknown): void {
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function fileOk(file: string): boolean {
  try { return fs.statSync(file).isFile() && fs.statSync(file).size > 0; } catch { return false; }
}

export function safeName(value: string): string {
  const s = String(value || '');
  if (!s || s.length > 120 || s.includes('..') || s.includes('/') || s.includes('\\') || !/^[A-Za-z0-9_.-]+$/.test(s)) {
    throw new Error('资源名格式有误。');
  }
  return s;
}

export function safeCocosPath(value: string): string {
  const s = String(value || '').replace(/\.mp3$/i, '');
  if (!s || s.length > 160 || s.includes('..') || s.startsWith('/') || !/^[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*$/.test(s)) {
    throw new Error('资源路径格式有误。');
  }
  return s;
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class Source {
  root: string;
  fetcher: FetchFn;
  private indexCache: CocosIndex | null = null;
  private inFlight = new Map<string, Promise<string>>();
  private mapFile: string;

  constructor(root: string, fetcher: FetchFn) {
    this.root = root;
    this.fetcher = fetcher;
    this.mapFile = path.join(root, 'metadata/media-map.json');
  }

  libraryAbs(rel: string): string {
    return path.join(this.root, 'library', ...rel.split('/'));
  }

  async fetchBuffer(url: string, timeoutMs = 45000): Promise<Buffer> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 404 || res.status === 403) throw Object.assign(new Error(`HTTP ${res.status}: ${url}`), { status: res.status });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error(`资源为空：${url}`);
        return buf;
      } catch (error) {
        lastError = error;
        if ((error as any)?.status === 404 || (error as any)?.status === 403) throw error;
        if (attempt < 2) await delay(600 * (attempt + 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private rememberMap(key: string, result: any): void {
    try {
      const map = readJsonFile<Record<string, unknown>>(this.mapFile, {});
      map[key] = result;
      writeJsonFile(this.mapFile, map);
    } catch { /* non-fatal cache */ }
  }

  private recalledMap(key: string): any | null {
    const map = readJsonFile<Record<string, unknown>>(this.mapFile, {});
    return (map[key] as Record<string, unknown> | undefined) || null;
  }

  private urlInfo: { configUrl: string; mainJsUrl: string } | null = null;

  async bundleUrls(force = false): Promise<{ configUrl: string; mainJsUrl: string }> {
    const metaFile = path.join(this.root, 'metadata/bundle-urls.json');
    if (!force && this.urlInfo) return this.urlInfo;
    if (!force) {
      const cached = readJsonFile<{ configUrl?: string; mainJsUrl?: string } | null>(metaFile, null);
      if (cached?.configUrl && cached?.mainJsUrl && cached.configUrl.includes('config.')) {
        this.urlInfo = { configUrl: cached.configUrl, mainJsUrl: cached.mainJsUrl };
        return this.urlInfo;
      }
    }
    let configUrl = CONFIG_URL, mainJsUrl = MAIN_JS_URL;
    try {
      const html = (await this.fetchBuffer(INDEX_HTML_URL, 30000)).toString('utf8');
      const entryM = html.match(/System\.import\(['"]\.(\/index\.[a-f0-9]+\.js)['"]\)/i) || html.match(/(\/index\.[a-f0-9]+\.js)/i);
      if (entryM) {
        const entryJs = (await this.fetchBuffer(`${MAIN_BASE}${entryM[1]}`, 30000)).toString('utf8');
        const appM = entryJs.match(/application\.[a-f0-9]+\.js/i);
        if (appM) {
          const appJs = (await this.fetchBuffer(`${MAIN_BASE}/${appM[0]}`, 30000)).toString('utf8');
          const setM = appJs.match(/src\/settings\.[a-f0-9]+\.json/i);
          if (setM) {
            const settings = JSON.parse((await this.fetchBuffer(`${MAIN_BASE}/${setM[0]}`, 30000)).toString('utf8'));
            const bv = settings?.assets?.bundleVers || {};
            if (bv.resources) configUrl = `${MAIN_BASE}/assets/resources/config.${bv.resources}.json`;
            if (bv.main) mainJsUrl = `${MAIN_BASE}/assets/main/index.${bv.main}.js`;
          }
        }
      }
    } catch { /* fall back to unversioned URLs */ }
    this.urlInfo = { configUrl, mainJsUrl };
    writeJsonFile(metaFile, this.urlInfo);
    return this.urlInfo;
  }

  async getIndex(force = false): Promise<CocosIndex> {
    const cacheFile = path.join(this.root, 'metadata/cocos-config.json');
    if (!force && this.indexCache?.config && (this.indexCache.config.versions?.import?.length || 0) > 0) return this.indexCache;
    if (!force) {
      const cached = readJsonFile<any>(cacheFile, null);
      if (cached?.uuids && cached?.paths && (cached.versions?.import?.length || 0) > 0) {
        this.indexCache = new CocosIndex(cached);
        return this.indexCache;
      }
    }
    const urls = await this.bundleUrls(force);
    const buf = await this.fetchBuffer(urls.configUrl, 60000);
    const config = JSON.parse(buf.toString('utf8'));
    if (!config?.uuids || !config?.paths || !(config.versions?.import?.length)) throw new Error('资源 bundle 配置版本信息缺失，请重试目录同步。');
    writeJsonFile(cacheFile, config);
    this.indexCache = new CocosIndex(config);
    return this.indexCache;
  }

  async getMainJs(force = false): Promise<string> {
    const cacheFile = path.join(this.root, 'cache/main-index.js');
    const urlFile = path.join(this.root, 'metadata/main-js-url.txt');
    const urls = await this.bundleUrls(force);
    if (!force && fileOk(cacheFile) && fileOk(urlFile) && fs.readFileSync(urlFile, 'utf8') === urls.mainJsUrl) {
      return fs.readFileSync(cacheFile, 'utf8');
    }
    const buf = await this.fetchBuffer(urls.mainJsUrl, 180000);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeAtomicFileSync(cacheFile, buf);
    writeAtomicFileSync(urlFile, urls.mainJsUrl);
    return buf.toString('utf8');
  }

  async getDictionary(force = false): Promise<Record<string, any[]>> {
    const cacheFile = path.join(this.root, 'metadata/dictionary.json');
    if (!force) {
      const cached = readJsonFile<Record<string, any[]> | null>(cacheFile, null);
      if (cached && typeof cached === 'object') return cached;
    }
    const buf = await this.fetchBuffer(DICTIONARY_URL, 120000);
    const dict = JSON.parse(buf.toString('utf8'));
    writeJsonFile(cacheFile, dict);
    return dict;
  }

  async getRawStoryAssets(name: string, useCache = true): Promise<any> {
    if (!/^[a-z0-9_]{1,64}$/.test(name)) throw new Error('剧本名称有误。');
    const cacheFile = path.join(this.root, 'cache/raw-stories', `${name}.json`);
    if (useCache && fileOk(cacheFile)) {
      const cached = readJsonFile<any>(cacheFile, null);
      if (cached?.Conversations) return cached;
    }
    const index = await this.getIndex();
    const entry = index.find(`data/lang/1/story/${name}`, 'cc.JsonAsset') || index.find(`data/lang/1/story/${name}`);
    if (!entry) throw new Error(`未找到剧本资源：${name}`);
    const buf = await this.fetchBuffer(index.importUrl(entry));
    const assets = extractStoryAssets(JSON.parse(buf.toString('utf8')));
    if (!assets?.Conversations) throw new Error(`剧本内容为空：${name}`);
    writeJsonFile(cacheFile, assets);
    return assets;
  }

  async downloadToRel(url: string, rel: string): Promise<string> {
    const abs = this.libraryAbs(rel);
    if (fileOk(abs)) return rel;
    const running = this.inFlight.get(abs);
    if (running) return running;
    const task = (async () => {
      const buf = await this.fetchBuffer(url);
      writeAtomicFileSync(abs, buf);
      return rel;
    })().finally(() => { this.inFlight.delete(abs); });
    this.inFlight.set(abs, task);
    return task;
  }

  /** Resolve a kind/u to local library-relative files, downloading & caching on first use. */
  async resolve(kind: string, u: string, { variant = '' }: { variant?: string } = {}): Promise<any> {
    if (!RESOLVE_KINDS.includes(kind as any)) throw new Error(`不支持的资源类型：${kind}`);

    if (kind === 'portrait') {
      const name = safeName(u);
      if (!/\.png$/i.test(name)) throw new Error('立绘文件名有误。');
      const rel = `media/portrait/${name}`;
      await this.downloadToRel(VDRAWING_REMOTE_BASE + encodeURIComponent(name), rel);
      return { file: rel, kind: 'image' };
    }
    if (kind === 'face') {
      const name = safeName(u);
      if (!/\.png$/i.test(name)) throw new Error('表情文件名有误。');
      const rel = `media/face/${name}`;
      await this.downloadToRel(FACE_REMOTE_BASE + encodeURIComponent(name), rel);
      return { file: rel, kind: 'image' };
    }
    if (kind === 'bg') {
      const name = safeName(u);
      if (!/\.jpg$/i.test(name)) throw new Error('背景文件名有误。');
      const rel = `media/bg/${name}`;
      await this.downloadToRel(SCENE_REMOTE_BASE + encodeURIComponent(name), rel);
      return { file: rel, kind: 'image' };
    }
    if (kind === 'icon') {
      const base = safeName(u.split('/').pop() || u);
      if (!base.endsWith('.png')) throw new Error('图标文件名有误。');
      const rel = `media/icon/${base}`;
      await this.downloadToRel(`${HD_BASE}/hd/icons/role/list/${base}`, rel);
      return { file: rel, kind: 'image' };
    }
    if (kind === 'banner') {
      const base = safeName(u.split('/').pop() || u);
      if (!base.endsWith('.png')) throw new Error('横幅文件名有误。');
      const rel = `media/banner/${base}`;
      await this.downloadToRel(`${HD_BASE}/hd/icons/role/fx/${base}`, rel);
      return { file: rel, kind: 'image' };
    }
    if (kind === 'voice') {
      const cpath = safeCocosPath(u);
      const rel = `media/voice/${cpath}.mp3`;
      const abs = this.libraryAbs(rel);
      if (fileOk(abs)) return { file: rel, kind: 'audio' };
      const mapKey = `voice:${cpath}`;
      const cached = this.recalledMap(mapKey) as any;
      if (cached?.url) {
        try {
          await this.downloadToRel(cached.url, rel);
          return { file: rel, kind: 'audio' };
        } catch (e) {
          if ((e as any)?.status === 404) throw e;
        }
      }
      const index = await this.getIndex();
      const entry = index.findAudio(cpath);
      if (!entry) throw Object.assign(new Error(`语音不在资源包中：${cpath}`), { status: 404 });
      const url = index.nativeUrl(entry, '.mp3');
      await this.downloadToRel(url, rel);
      this.rememberMap(mapKey, { url });
      return { file: rel, kind: 'audio' };
    }
    if (kind === 'bgm') {
      let stem = '';
      if (/^\d+$/.test(u)) {
        const item = BGM_TABLE[Number(u)];
        if (!item) throw new Error('BGM 编号超出范围。');
        stem = item.file.replace(/\.mp3$/i, '');
      } else {
        stem = safeName(u).replace(/\.mp3$/i, '');
      }
      const rel = `media/bgm/${stem}.mp3`;
      const abs = this.libraryAbs(rel);
      if (fileOk(abs)) return { file: rel, kind: 'audio' };
      const index = await this.getIndex();
      const entry = index.findAudio(`music/battle/${stem}`);
      if (!entry) throw Object.assign(new Error(`BGM 不在资源包中：${stem}`), { status: 404 });
      await this.downloadToRel(index.nativeUrl(entry, '.mp3'), rel);
      return { file: rel, kind: 'audio', label: BGM_TABLE.find(b => b.file === `${stem}.mp3`)?.name };
    }
    if (kind === 'spine') {
      const cpath = String(u || '').replace(/\.atlas$/i, '');
      if (!/^hd\/armatures\/lihuispine(?:_D)?\/Lihui_[A-Za-z0-9_]+$/.test(cpath)) {
        throw new Error('Spine 模型路径有误。');
      }
      void variant;
      return this.ensureSpine(cpath);
    }
    throw new Error('未知资源类型。');
  }

  /** Ensure all files of a Spine model exist under library/media/spine/<key>/. */
  async ensureSpine(cpath: string): Promise<{ file: string; atlas: string; pages: string[]; version: string }> {
    const clean = String(cpath).replace(/\.atlas$/i, '');
    if (!/^hd\/armatures\/lihuispine(?:_D)?\/Lihui_[A-Za-z0-9_]+$/.test(clean)) throw new Error('Spine 路径有误。');
    const key = clean.split('/').slice(-2).join('-');
    const dirRel = `media/spine/${key}`;
    const metaPath = this.libraryAbs(`${dirRel}/meta.json`);
    const cached = readJsonFile<any>(metaPath, null);
    if (cached?.file && cached?.atlas && Array.isArray(cached.pages)
      && fileOk(this.libraryAbs(cached.file)) && fileOk(this.libraryAbs(cached.atlas))
      && cached.pages.every((p: string) => fileOk(this.libraryAbs(p)))) {
      return cached;
    }

    const mapKey = `spine:${clean}`;
    let skelJson: any = null, atlasText: string | null = null, textureUrls: string[] | null = null, textureNames: string[] | null = null, version = '';

    const cachedRaw = readJsonFile<any>(this.libraryAbs(`${dirRel}/meta.cache.json`), null);
    if (cachedRaw?.skelJson && cachedRaw?.atlasText && Array.isArray(cachedRaw.textureUrls) && cachedRaw.textureUrls.length) {
      skelJson = cachedRaw.skelJson;
      atlasText = cachedRaw.atlasText; textureUrls = cachedRaw.textureUrls;
      textureNames = cachedRaw.textureNames || []; version = cachedRaw.version || '';
    }

    if (!skelJson || !atlasText || !textureUrls) {
      const index = await this.getIndex();
      const entry = index.find(clean, 'sp.SkeletonData') || index.find(clean);
      if (!entry) throw Object.assign(new Error(`未找到 Spine 模型：${clean}`), { status: 404 });
      const skelBuf = await this.fetchBuffer(index.importUrl(entry));
      const parsed = extractSkeletonData(JSON.parse(skelBuf.toString('utf8')), index);
      skelJson = typeof parsed.skeleton === 'string' ? JSON.parse(parsed.skeleton) : parsed.skeleton;
      atlasText = parsed.atlasText;
      textureUrls = parsed.textureUrls;
      textureNames = parsed.textureNames;
      version = String(skelJson?.skeleton?.spine || '');
      writeJsonFile(this.libraryAbs(`${dirRel}/meta.cache.json`), { skelJson, atlasText, textureUrls, textureNames, version, skelUrl: index.importUrl(entry) });
      this.rememberMap(mapKey, { skelUrl: index.importUrl(entry) });
    }

    const base = `${dirRel}`;
    writeAtomicFileSync(this.libraryAbs(`${base}/skeleton.json`), JSON.stringify(skelJson));
    writeAtomicFileSync(this.libraryAbs(`${base}/skeleton.atlas`), atlasText!);
    const pageNames = textureNames!.length ? textureNames! : [`${key}.png`];
    const pages: string[] = [];
    for (let i = 0; i < textureUrls!.length; i++) {
      const pageName = safeName(pageNames[i] || `${key}_${i}.png`);
      const rel = `${base}/${pageName}`;
      await this.downloadToRel(textureUrls![i], rel);
      pages.push(rel);
    }
    const result = { file: `${base}/skeleton.json`, atlas: `${base}/skeleton.atlas`, pages, version: version || '3.3.07' };
    writeJsonFile(metaPath, result);
    return result;
  }
}

const sourcesByFetcher = new WeakMap<FetchFn, Map<string, Source>>();

export function getSource(root: string, fetcher: FetchFn): Source {
  const key = path.resolve(root);
  let map = sourcesByFetcher.get(fetcher);
  if (!map) { map = new Map(); sourcesByFetcher.set(fetcher, map); }
  let s = map.get(key);
  if (!s) { s = new Source(key, fetcher); map.set(key, s); }
  return s;
}
