import fs from 'node:fs';
import path from 'node:path';
import { cgSpineLogical, portraitLogical } from './config.ts';
import { readMediaMaps } from './catalog.ts';
import { ensureBundle, runWorker, writeJson } from './source.ts';

export type MediaKind = 'portrait' | 'cg' | 'icon' | 'bg' | 'bgm' | 'sfx' | 'voice';
export const SUPPORTED_MEDIA_KINDS: readonly string[] = ['portrait', 'cg', 'icon', 'bg', 'bgm', 'sfx', 'voice'];

export interface SpineMediaResult {
  kind: 'spine';
  dir: string;
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; width?: number; height?: number }>;
}

export interface FileMediaResult {
  kind: 'file';
  file: string;
}

export type MediaResolveResult = SpineMediaResult | FileMediaResult;

interface SpineWorkerOut {
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; texName: string; width: number; height: number }>;
}

const inflight = new Map<string, Promise<MediaResolveResult>>();

export function safeName(s: string): string {
  let out = '';
  for (const ch of s) {
    out += /[\p{L}\p{N}._-]/u.test(ch) ? ch : '_';
  }
  return out || 'unnamed';
}

function lookupMap(map: Record<string, string>, key: string): string | undefined {
  if (map[key]) return map[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function writeMetaCache(root: string): void {
  const libMeta = path.join(root, 'library', 'metadata');
  fs.mkdirSync(libMeta, { recursive: true });
  fs.cpSync(path.join(root, 'metadata', 'zn-asset-maps.json'), path.join(libMeta, 'zn-asset-maps.json'), { force: true });
  fs.cpSync(path.join(root, 'metadata', 'zn-icg.json'), path.join(libMeta, 'zn-icg.json'), { force: true });
}

export async function resolveMedia(root: string, kind: MediaKind, u: string): Promise<MediaResolveResult> {
  const key = `${root}|${kind}|${u}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = doResolve(root, kind, u).finally(() => { inflight.delete(key); });
  inflight.set(key, p);
  return p;
}

async function doResolve(root: string, kind: MediaKind, u: string): Promise<MediaResolveResult> {
  if (!u || !/^[a-zA-Z0-9_:.-]{1,160}$/.test(u)) throw new Error(`无效的资源标识：${u}`);
  if (kind === 'portrait') {
    if (!/^\d+$/.test(u)) throw new Error(`无效角色立绘 ID：${u}`);
    return resolveSpine(root, portraitLogical(u), path.join(root, 'library', 'media', 'spine', 'portrait', u), `media/spine/portrait/${u}`);
  }
  if (kind === 'cg') {
    const parts = u.split(':');
    if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) throw new Error(`无效动态 CG 标识：${u}（应为 charId:cgIndex）`);
    const [cid, cgi] = parts;
    return resolveSpine(root, cgSpineLogical(cid, cgi), path.join(root, 'library', 'media', 'spine', 'cg', cid, cgi), `media/spine/cg/${cid}/${cgi}`);
  }

  const maps = readMediaMaps(root);
  if (kind === 'icon') {
    const mapBundle = lookupMap(maps.icon, u) || lookupMap(maps.icon, u.replace(/[BG]$/, ''));
    if (!mapBundle) throw new Error(`未找到图标映射：${u}`);
    return extractSingleImage(root, mapBundle, u, path.join(root, 'library', 'media', 'icons'), 'media/icons');
  }
  if (kind === 'bg') {
    const mapBundle = lookupMap(maps.bg, u);
    if (!mapBundle) throw new Error(`未找到背景图映射：${u}`);
    return extractSingleImage(root, mapBundle, u, path.join(root, 'library', 'media', 'bg'), 'media/bg');
  }
  if (kind === 'bgm') {
    const mapBundle = lookupMap(maps.bgm, u);
    if (!mapBundle) throw new Error(`未找到 BGM 映射：${u}`);
    return extractSingleAudio(root, mapBundle, u, path.join(root, 'library', 'media', 'bgm'), 'media/bgm');
  }
  if (kind === 'sfx') {
    const mapBundle = lookupMap(maps.sfx, u);
    if (!mapBundle) throw new Error(`未找到音效映射：${u}`);
    return extractSingleAudio(root, mapBundle, u, path.join(root, 'library', 'media', 'sfx'), 'media/sfx');
  }
  if (kind === 'voice') {
    let mapBundle = lookupMap(maps.vo, u);
    if (!mapBundle) {
      const m = /^(\d+)_/.exec(u);
      if (!m) throw new Error(`未找到语音映射：${u}`);
      mapBundle = `avgres/vo/${m[1]}`;
    }
    return extractSingleAudio(root, mapBundle, u, path.join(root, 'library', 'media', 'voice'), 'media/voice');
  }
  throw new Error(`不支持的资源类型：${kind}`);
}

async function resolveSpine(root: string, logical: string, outDir: string, relDir: string): Promise<SpineMediaResult> {
  fs.mkdirSync(outDir, { recursive: true });
  const manifestFile = path.join(outDir, 'spine-manifest.json');
  if (fs.existsSync(manifestFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as SpineMediaResult;
      if (fs.existsSync(path.join(root, 'library', cached.skel)) && cached.pages.every(pg => fs.existsSync(path.join(root, 'library', pg.file)))) {
        return cached;
      }
    } catch { /* rebuild */ }
  }
  const ab = await ensureBundle(root, logical);
  const r = await runWorker<SpineWorkerOut>({ cmd: 'spine', ab, outDir });
  const pages = (r.pages || []).map(p => ({ name: p.name, file: `${relDir}/${p.file}`, width: p.width, height: p.height }));
  const result: SpineMediaResult = {
    kind: 'spine',
    dir: relDir,
    skel: `${relDir}/${r.skel}`,
    atlas: `${relDir}/${r.atlas}`,
    pages,
  };
  writeJson(manifestFile, result);
  return result;
}

async function extractSingleImage(root: string, logical: string, assetKey: string, outDir: string, relDir: string): Promise<FileMediaResult> {
  fs.mkdirSync(outDir, { recursive: true });
  const expectedRel = `${relDir}/${safeName(assetKey)}.png`;
  if (fs.existsSync(path.join(root, 'library', expectedRel)) && fs.statSync(path.join(root, 'library', expectedRel)).size > 0) {
    return { kind: 'file', file: expectedRel };
  }
  const ab = await ensureBundle(root, logical);
  const r = await runWorker<{ images: Array<{ name: string; file: string }>; count: number }>({
    cmd: 'image', ab, outDir, names: [assetKey], maxSize: 0,
  });
  const found = (r.images || []).find(i => i.name.toLowerCase() === assetKey.toLowerCase()) || r.images?.[0];
  if (!found) throw new Error(`包 ${logical} 中未找到贴图 ${assetKey}`);
  return { kind: 'file', file: `${relDir}/${found.file}` };
}

async function extractSingleAudio(root: string, logical: string, assetKey: string, outDir: string, relDir: string): Promise<FileMediaResult> {
  fs.mkdirSync(outDir, { recursive: true });
  const expectedRel = `${relDir}/${safeName(assetKey)}.m4a`;
  if (fs.existsSync(path.join(root, 'library', expectedRel)) && fs.statSync(path.join(root, 'library', expectedRel)).size > 0) {
    return { kind: 'file', file: expectedRel };
  }
  const ab = await ensureBundle(root, logical);
  const r = await runWorker<{ clips: Array<{ name: string; file: string }>; count: number }>({
    cmd: 'audio', ab, outDir, names: [assetKey],
  });
  const found = (r.clips || []).find(c => c.name.toLowerCase() === assetKey.toLowerCase()) || r.clips?.[0];
  if (!found) throw new Error(`包 ${logical} 中未找到音频 ${assetKey}`);
  return { kind: 'file', file: `${relDir}/${found.file}` };
}

export function copyViewerMetadata(root: string): void {
  writeMetaCache(root);
}
