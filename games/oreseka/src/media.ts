import fs from 'node:fs';
import path from 'node:path';
import { GAME_ID } from './config.ts';
import { mapsPath } from './config.ts';
import { ensureBundle, readJson, writeJsonAtomic } from './source.ts';
import { runWorker } from './unity.ts';

export type MediaKind = 'portrait' | 'r18' | 'bg' | 'bgm' | 'voice' | 'icon';
export const SUPPORTED_MEDIA_KINDS: readonly string[] = ['portrait', 'r18', 'bg', 'bgm', 'voice', 'icon'];

export interface SpineMediaResult {
  kind: 'spine';
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; width?: number; height?: number; pma?: boolean }>;
}

export interface FileMediaResult {
  kind: 'file';
  file: string;
}

export type MediaResolveResult = SpineMediaResult | FileMediaResult;

export interface MapCharacter {
  cnum: number;
  charId: number;
  romaji?: string;
  name: string;
  lore: string;
  portraitBundle: string;
  r18Bundles: Record<string, string>;
  storyVoiceBundle: string;
  charVoiceBundle: string;
  iconSprite: string;
  cardSprite: string;
  headSprite: string;
  staticCgThumbs: string[];
}

export interface OreskaMaps {
  version: number;
  game: string;
  resourceVersion: number;
  cdnBase: string;
  updatedAt: string;
  characters: MapCharacter[];
  bgBundle: string;
  bgNames: string[];
  iconHeadBundle: string;
  cardHeadBundle: string;
  cardImageBundle: string;
  charImageBundle: string;
  bgmBundleByKey: Record<string, string>;
  mainVoiceAllIds: Record<string, string>;
  bundleNames: string[];
  speakerCnum: Record<string, number>;
}

export function readMaps(root: string): OreskaMaps {
  const m = readJson<OreskaMaps | null>(mapsPath(root), null);
  if (!m || !Array.isArray(m.characters)) throw new Error('资源映射尚未生成（metadata/oreseka-maps.json 不存在）');
  return m;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function findBgmBundle(bgmPath: string, maps: Pick<OreskaMaps, 'bgmBundleByKey' | 'bundleNames'>): string | null {
  if (maps.bgmBundleByKey[bgmPath]) return maps.bgmBundleByKey[bgmPath];
  const stem = norm(path.basename(bgmPath).replace(/\.mp3$/i, ''));
  const candidates = maps.bundleNames.filter(n => n.startsWith('audio_assets_audio-bgm_bgm_') && n.endsWith('.bundle'));
  for (const n of candidates) {
    if (n.includes(`bgm_${stem}`) || (stem.length >= 11 && norm(n).includes(stem.slice(-11)))) return n;
  }
  return null;
}

export function resolveVoiceTarget(
  u: string,
  maps: {
    characters: Array<{ cnum: number; charId: number; storyVoiceBundle: string; charVoiceBundle: string }>;
    mainVoiceAllIds: Record<string, string>;
    bundleNames: string[];
  },
): { bundle: string; container: string } | null {
  const clean = u.replace(/^\/+/, '');
  const parts = clean.split('/');
  // StoryVoice path: Audio-StoryVoice/JP/{Character|Main}/<storyId>/<file>.mp3
  if (parts[0]?.toLowerCase() === 'audio-storyvoice' && parts.length >= 5) {
    const kind = parts[2]?.toLowerCase();
    const sid = parts[3];
    const file = parts[parts.length - 1];
    if (!/^\d{3,12}$/.test(sid) || !/^[a-zA-Z0-9_.-]+\.mp3$/i.test(file)) return null;
    if (kind === 'character') {
      const prefixCharId = Number(sid.slice(0, 6));
      const ch = maps.characters.find(c => c.charId === prefixCharId) ||
        maps.characters.find(c => c.cnum === (prefixCharId % 1000));
      if (!ch || !ch.storyVoiceBundle) return null;
      return {
        bundle: ch.storyVoiceBundle,
        container: `Assets/Arts/Audio/StoryVoice/JP/Character/${sid}/${file}`,
      };
    }
    if (kind === 'main') {
      const container = `Assets/Arts/Audio/StoryVoice/JP/Main/${sid}/${file}`;
      if (maps.mainVoiceAllIds[sid]) return { bundle: maps.mainVoiceAllIds[sid], container };
      const fileLower = file.toLowerCase();
      const escaped = fileLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`_main_${sid}_${escaped}_[a-f0-9]{32}\\.bundle$`);
      const hit = maps.bundleNames.find(n => re.test(n));
      return hit ? { bundle: hit, container } : null;
    }
    return null;
  }

  // CharacterVoice path or bare voice name: Assets/Arts/Audio/CharacterVoice/C01/VOICE-00.mp3
  const cvMatch = /(?:CharacterVoice\/)?C(\d{1,2})[\/_-](VOICE-[A-Z0-9-]+?)(?:\.mp3)?$/i.exec(clean);
  if (cvMatch) {
    const cnum = Number(cvMatch[1]);
    const ch = maps.characters.find(c => c.cnum === cnum);
    if (!ch || !ch.charVoiceBundle) return null;
    const stem = cvMatch[2].toUpperCase();
    return {
      bundle: ch.charVoiceBundle,
      container: `Assets/Arts/Audio/CharacterVoice/C${String(cnum).padStart(2, '0')}/${stem}.mp3`,
    };
  }
  return null;
}

const inflight = new Map<string, Promise<MediaResolveResult>>();

interface SpineWorkerOut {
  skelName: string;
  skel: string;
  atlas: string;
  pages: Array<{ name: string; w: number; h: number; pma: boolean }>;
}

interface ManifestFile {
  bundle: string;
  result: SpineMediaResult;
}

async function resolveSpineMedia(root: string, bundle: string, relDir: string, which: 'main' | 'alt'): Promise<SpineMediaResult> {
  const manifestPath = path.join(root, 'library', relDir, 'manifest.json');
  const cached = readJson<ManifestFile | null>(manifestPath, null);
  if (cached && cached.bundle === bundle && cached.result.kind === 'spine') {
    const r = cached.result;
    if (fs.existsSync(path.join(root, 'library', r.skel)) &&
        fs.existsSync(path.join(root, 'library', r.atlas)) &&
        r.pages.length > 0 &&
        r.pages.every(pg => fs.existsSync(path.join(root, 'library', pg.file)))) {
      return r;
    }
  }
  const ab = await ensureBundle(root, bundle);
  const outDir = path.join(root, 'library', relDir);
  const out = await runWorker<SpineWorkerOut>({ cmd: 'spine', ab, outDir, which }, 300000);
  if (!out.pages.length) throw new Error(`Spine 纹理页导出失败: ${bundle}`);
  const result: SpineMediaResult = {
    kind: 'spine',
    skel: `${relDir}/${out.skel}`,
    atlas: `${relDir}/${out.atlas}`,
    pages: out.pages.map(p => ({ name: p.name, file: `${relDir}/${p.name}`, width: p.w, height: p.h, pma: p.pma })),
  };
  writeJsonAtomic(manifestPath, { bundle, result });
  return result;
}

async function extractVoiceToLibrary(root: string, bundle: string, container: string, outSubdir: string, baseName: string): Promise<string> {
  const ab = await ensureBundle(root, bundle);
  const outDir = path.join(root, 'library', 'media', 'voice', outSubdir);
  const out = await runWorker<{ clips: Array<{ file: string; size: number }>; missing: string[] }>({
    cmd: 'audio',
    ab,
    outDir,
    targets: [{ match: container, outName: `${baseName}.m4a` }],
  }, 180000);
  const clip = out.clips[0];
  if (!clip || !fs.existsSync(path.join(outDir, clip.file))) {
    throw new Error(`语音未在 bundle 中找到: ${container}`);
  }
  return `media/voice/${outSubdir}/${clip.file.split('/').pop()}`;
}

async function resolveMediaInner(root: string, kind: MediaKind, u: string): Promise<MediaResolveResult> {
  const maps = readMaps(root);
  if (!u || u.length > 220 || u.includes('..') || !/^[a-zA-Z0-9_:/.()' -]+$/.test(u)) {
    throw new Error(`无效的资源 key: ${u}`);
  }

  if (kind === 'portrait') {
    const cm = /^c?(\d{1,2})$/i.exec(u);
    const cnum = cm ? Number(cm[1]) : 0;
    const ch = maps.characters.find(c => c.cnum === cnum);
    if (!ch || !ch.portraitBundle) throw new Error(`未找到角色立绘: ${u}`);
    return resolveSpineMedia(root, ch.portraitBundle, `media/spine/portrait/c${String(cnum).padStart(2, '0')}`, 'main');
  }

  if (kind === 'r18') {
    const m = /^(\d{1,2}):(\d)(:alt)?$/.exec(u);
    if (!m) throw new Error(`无效 R18 key: ${u}`);
    const cnum = Number(m[1]);
    const pose = m[2];
    const alt = m[3] === ':alt';
    const ch = maps.characters.find(c => c.cnum === cnum);
    const bundle = ch?.r18Bundles[pose];
    if (!ch || !bundle) throw new Error(`未找到角色 R18 动态模型: ${u}`);
    const dir = `media/spine/r18/c${String(cnum).padStart(2, '0')}_${pose}${alt ? '_alt' : ''}`;
    return resolveSpineMedia(root, bundle, dir, alt ? 'alt' : 'main');
  }

  if (kind === 'bg') {
    if (!maps.bgNames.includes(u)) throw new Error(`未找到背景: ${u}`);
    const rel = `media/bg/${u}.png`;
    const dest = path.join(root, 'library', rel);
    if (!fs.existsSync(dest)) {
      const ab = await ensureBundle(root, maps.bgBundle);
      await runWorker({ cmd: 'image', ab, outDir: path.join(root, 'library', 'media', 'bg'), names: [u] }, 180000);
      if (!fs.existsSync(dest)) throw new Error(`背景导出失败: ${u}`);
    }
    return { kind: 'file', file: rel };
  }

  if (kind === 'bgm') {
    const bundle = findBgmBundle(u, maps);
    if (!bundle) throw new Error(`未找到 BGM bundle: ${u}`);
    const hashKey = u.split('?')[0];
    const stem = path.basename(hashKey).replace(/\.mp3$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const fname = `bgm_${stem}.m4a`;
    const rel = `media/bgm/${fname}`;
    const dest = path.join(root, 'library', rel);
    if (!fs.existsSync(dest)) {
      const ab = await ensureBundle(root, bundle);
      const out = await runWorker<{ clips: Array<{ file: string; size: number }> }>({
        cmd: 'audio', ab, outDir: path.join(root, 'library', 'media', 'bgm'), extractAll: true,
      }, 180000);
      if (!out.clips.length) throw new Error(`BGM 导出失败: ${bundle}`);
      const produced = path.join(root, 'library', 'media', 'bgm', out.clips[0].file.split('/').pop() || fname);
      if (produced !== dest && fs.existsSync(produced)) fs.copyFileSync(produced, dest);
    }
    if (!fs.existsSync(dest)) throw new Error(`BGM 文件缺失: ${fname}`);
    return { kind: 'file', file: rel };
  }

  if (kind === 'voice') {
    const target = resolveVoiceTarget(u, maps);
    if (!target) throw new Error(`未识别的语音路径: ${u}`);
    const m = /([^/]+)\/([^/]+)$/.exec(target.container);
    const dirName = m ? m[1].replace(/[^a-zA-Z0-9_-]/g, '_') : 'misc';
    const baseName = (m ? m[2] : 'voice').replace(/\.mp3$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const rel = await extractVoiceToLibrary(root, target.bundle, target.container, dirName, baseName);
    return { kind: 'file', file: rel };
  }

  throw new Error(`不支持的资源类型: ${kind} (${GAME_ID})`);
}

export function resolveMedia(root: string, kind: MediaKind, u: string): Promise<MediaResolveResult> {
  const key = `${root}|${kind}|${u}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = resolveMediaInner(root, kind, u).finally(() => { inflight.delete(key); });
  inflight.set(key, p);
  return p;
}
