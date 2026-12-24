import fs from 'node:fs';
import path from 'node:path';
import type { BundleEntry } from './cocos.ts';
import sharp from 'sharp';
import { CdnClient, extractJsonAsset, extractSkeletonData, fetchWithRetry, hashShort, mapPool, modelDirRel, readJson, writeJson } from './cocos.ts';

export type MediaKind = 'image' | 'audio' | 'model' | 'still';

export interface AssetMap {
  version: number;
  entries: Record<string, string>;
}

export function assetMapPath(root: string): string {
  return path.join(root, 'library/asset-map.json');
}

export function loadAssetMap(root: string): AssetMap {
  const m = readJson<AssetMap>(assetMapPath(root), { version: 1, entries: {} });
  m.entries = m.entries || {};
  return m;
}

export function saveAssetMap(root: string, map: AssetMap): void {
  writeJson(assetMapPath(root), map);
}

export function existsUnderRoot(root: string, rel: string): boolean {
  if (!rel || rel.includes('..')) return false;
  const clean = rel.replace(/^\/+/, '');
  const candidates = clean.startsWith('library/')
    ? [path.join(root, clean), path.join(root, clean.slice('library/'.length))]
    : [path.join(root, 'library', clean), path.join(root, clean)];
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return true; } catch { /* ignore */ }
  }
  return false;
}

export function parseAtlasPages(atlasText: string): string[] {
  const pages: string[] = [];
  const lines = String(atlasText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith(' ') || line.startsWith('\t')) continue;
    const trimmed = line.trim();
    if (!/\.(png|jpg|jpeg|webp)$/i.test(trimmed)) continue;
    // Verify next non-empty line is an atlas page property (size:/filter:/repeat:) rather than region xy
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    if (j < lines.length && /^\s+(size|filter|repeat|pma):/i.test(lines[j])) pages.push(trimmed);
  }
  return pages;
}

function findPageImageEntry(entries: BundleEntry[], skelRel: string, pageName: string): BundleEntry | undefined {
  const images = entries.filter(e => e.type === 'cc.ImageAsset');
  const pageStem = pageName.replace(/\.[^.]+$/, '');
  const skelBase = skelRel.split('/').pop() || skelRel;
  const candidates = [
    e => e.path === skelRel,
    e => e.path === pageStem,
    e => e.path === skelBase,
    e => e.path.endsWith('/' + pageStem),
    e => (e.path.split('/').pop() || '') === pageStem,
    e => e.path.startsWith(skelRel + '/'),
    e => e.path.startsWith(skelBase + '_')
  ];
  for (const fn of candidates) {
    const found = images.find(fn);
    if (found) return found;
  }
  return images.length === 1 ? images[0] : undefined;
}

export class MediaStore {
  root: string;
  cdn: CdnClient;
  map: AssetMap;

  constructor(root: string, cdn: CdnClient) {
    this.root = root;
    this.cdn = cdn;
    this.map = loadAssetMap(root);
  }

  saveMap() { saveAssetMap(this.root, this.map); }

  private cached(kind: MediaKind, logical: string): string | null {
    const rel = this.map.entries[`${kind}:${logical}`];
    if (rel && existsUnderRoot(this.root, rel)) return rel;
    return null;
  }

  private put(kind: string, logical: string, rel: string): string {
    this.map.entries[`${kind}:${logical}`] = rel;
    return rel;
  }

  async resolve(kind: MediaKind, logical: string): Promise<string> {
    const clean = String(logical || '').trim();
    if (!clean) throw new Error('空资源路径');
    const cached = this.cached(kind, logical);
    if (cached) return cached;
    return this.cdn.coalesce(`media:${kind}:${clean}`, async () => {
      const again = this.cached(kind, logical);
      if (again) return again;
      if (kind === 'image') return this.downloadImage(clean);
      if (kind === 'audio') return this.downloadAudio(clean);
      if (kind === 'model') return this.downloadModel(clean);
      return this.downloadStill(clean, 'Spine');
    });
  }

  async downloadImage(logical: string): Promise<string> {
    const found = await this.cdn.resolveLogical(logical, ['cc.ImageAsset']);
    if (!found) throw new Error(`未找到图片资源：${logical}`);
    const exts = await this.cdn.imageExtOrder(found.bundle, found.entry);
    const { data, ext } = await this.cdn.fetchNativeBinary(found.bundle, found.entry, exts);
    const rel = `media/images/${hashShort(logical, 16)}.${ext}`;
    const dest = path.join(this.root, 'library', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    const out = this.put('image', logical, rel);
    this.saveMap();
    return out;
  }

  async downloadAudio(logical: string): Promise<string> {
    const found = await this.cdn.resolveLogical(logical, ['cc.AudioClip']);
    if (!found) throw new Error(`未找到音频资源：${logical}`);
    const { data, ext } = await this.cdn.fetchNativeBinary(found.bundle, found.entry, ['mp3', 'm4a', 'ogg']);
    const rel = `media/audio/${hashShort(logical, 16)}.${ext === 'mp3' ? 'mp3' : ext}`;
    const dest = path.join(this.root, 'library', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    const out = this.put('audio', logical, rel);
    this.saveMap();
    return out;
  }

  async downloadModel(logicalModelPath: string): Promise<string> {
    const found = await this.cdn.resolveLogical(logicalModelPath, ['sp.SkeletonData']);
    if (!found) throw new Error(`未找到 Spine 立绘：${logicalModelPath}`);
    const json = await this.cdn.fetchImportJson(found.bundle, found.entry);
    const { skeletonJson, atlasText } = extractSkeletonData(json);
    const pages = parseAtlasPages(atlasText);
    const entries = await this.cdn.listBundleEntries(found.bundle);
    const dirRel = `media/models/${found.entry.path.split('/').map(s => s.replace(/[^a-zA-Z0-9_-]/g, '_')).join('_')}`;
    const dirAbs = path.join(this.root, 'library', dirRel);
    fs.mkdirSync(dirAbs, { recursive: true });
    const localPages: string[] = [];

    const pageList = pages.length ? pages : [`${found.entry.path.split('/').pop()}.png`];
    for (let i = 0; i < pageList.length; i++) {
      const pageName = pageList[i].replace(/[\\/]/g, '_');
      const imgEntry = findPageImageEntry(entries, found.entry.path, pageList[i]);
      if (!imgEntry) continue;
      const extList = await this.cdn.imageExtOrder(found.bundle, imgEntry);
      const order = extList.includes('png') ? ['png', 'jpg'] : ['jpg', 'png'];
      try {
        const { data, ext } = await this.cdn.fetchNativeBinary(found.bundle, imgEntry, order);
        const fname = `page_${i}.${ext === 'jpg' ? 'jpg' : 'png'}`;
        fs.writeFileSync(path.join(dirAbs, fname), data);
        localPages.push(`${dirRel}/${fname}`);
      } catch { /* try next page */ }
      void pageName;
    }
    if (!localPages.length) throw new Error(`立绘图集图片缺失：${logicalModelPath}`);
    const modelRel = `${dirRel}/model.json`;
    writeJson(path.join(this.root, 'library', modelRel), {
      id: found.entry.path.split('/').pop() || logicalModelPath,
      kind: 'portrait',
      label: logicalModelPath,
      logicalPath: logicalModelPath,
      skeleton: skeletonJson,
      atlasText,
      pages: localPages
    });
    const out = this.put('model', logicalModelPath, modelRel);
    this.saveMap();
    return out;
  }

  async downloadStill(logicalPath: string, fileType = 'Spine'): Promise<string> {
    const keyLogical = `${logicalPath}|${fileType}`;
    const cached = this.map.entries[`still:${keyLogical}`];
    if (cached && existsUnderRoot(this.root, cached)) return cached;
    return this.cdn.coalesce(`still:${keyLogical}`, async () => {
      const slug = modelDirRel(logicalPath).replace(/^models\//, '');
      const dirRel = `media/stills/${slug}`;
      if (fileType !== 'Spine') {
        const imgRel = await this.resolve('image', logicalPath);
        const manifestRel = `${dirRel}/manifest.json`;
        writeJson(path.join(this.root, 'library', manifestRel), { type: 'image', frames: [imgRel], animations: {} });
        const out = this.put('still', keyLogical, manifestRel);
        this.saveMap();
        return out;
      }
      const found = await this.cdn.resolveLogical(logicalPath, ['cc.JsonAsset']);
      if (!found) throw new Error(`未找到序列帧 CG 配置：${logicalPath}`);
      const data = extractJsonAsset(await this.cdn.fetchImportJson(found.bundle, found.entry)) || {};
      const stillPathList: string[] = Array.isArray(data.stillPathList) ? data.stillPathList : [];
      const animations = data.animation && typeof data.animation === 'object' ? data.animation : {};
      const entries = await this.cdn.listBundleEntries(found.bundle);
      const images = entries.filter(e => e.type === 'cc.ImageAsset');
      const frameAbsDir = path.join(this.root, 'library', dirRel, 'frames');
      fs.mkdirSync(frameAbsDir, { recursive: true });

      const targets = (stillPathList.length ? stillPathList.map(name => ({ name, entry: images.find(e => e.path === name) })) : images.map(e => ({ name: e.path.split('/').pop() || e.path, entry: e })))
        .filter(t => t.entry) as Array<{ name: string; entry: BundleEntry }>;
      // Download frames concurrently per still bundle (fast & bounded).
      const results = await mapPool(targets, 8, async item => {
        const exts = await this.cdn.imageExtOrder(found.bundle, item.entry);
        try {
          const { data: buf, ext } = await this.cdn.fetchNativeBinary(found.bundle, item.entry, exts);
          const safeName = item.name.replace(/[^a-zA-Z0-9_-]/g, '_') + `.${ext === 'jpg' ? 'jpg' : 'png'}`;
          fs.writeFileSync(path.join(frameAbsDir, safeName), buf);
          return `${dirRel}/frames/${safeName}`;
        } catch { return null; }
      });
      const frames = results.filter(Boolean) as string[];
      if (!frames.length) throw new Error(`序列帧 CG 帧图全部下载失败：${logicalPath}`);
      const animNames = Object.keys(animations).sort();
      const defaultAnim = animations['animation_01'] ? 'animation_01' : (animNames.find(n => n.startsWith('animation_')) || animNames[0] || '');
      const manifestRel = `${dirRel}/manifest.json`;
      writeJson(path.join(this.root, 'library', manifestRel), { type: 'sequence', frames, animations, defaultAnim });
      // Generate a static cover JPG so sequence CGs also show in the gallery grid.
      try {
        const firstAbs = path.join(this.root, 'library', frames[0]);
        const coverRel = `media/images/cover_${hashShort(keyLogical, 16)}.jpg`;
        await sharp(firstAbs).jpeg({ quality: 88 }).toFile(path.join(this.root, 'library', coverRel));
        this.put('cgcover', logicalPath, coverRel);
      } catch { /* cover is best-effort */ }
      const out = this.put('still', keyLogical, manifestRel);
      this.saveMap();
      return out;
    });
  }

  /** Pre-download static cover icon for a model? Not needed — portraits use model JSON. */
  async downloadUrlToLocal(url: string, rel: string): Promise<string> {
    const res = await fetchWithRetry(this.cdn.fetchResource, url);
    const dest = path.join(this.root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    return rel;
  }
}
