import fs from 'node:fs';
import path from 'node:path';
import { createRemoteFetcher, defaultFetchResource, readJsonFile, writeBufferFile, writeJsonFile, type FetchFn, type RemoteFetcher } from './source.ts';
import { RESOLVE_KINDS, type ResolveKind } from './constants.ts';

export function safeSegment(value: string, label = '资源键'): string {
  const s = String(value || '').trim();
  if (!s || s.includes('..') || s.startsWith('/') || /[\0\\]/.test(s) || !/^[A-Za-z0-9_./-]+$/.test(s)) {
    throw Object.assign(new Error(`${label}不合法。`), { status: 400 });
  }
  return s.replace(/^\/+|\/+$/g, '');
}

export function parseAtlasPages(text: string): string[] {
  const lines = String(text || '').split(/\r?\n/);
  const pages: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.trim() !== line || line.includes(':')) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
      const sub = lines[j];
      if (!sub || !sub.trim() || sub.trim() !== sub) break;
      if (/^size\s*:/.test(sub)) { pages.push(line); break; }
      if (!sub.includes(':')) break;
    }
  }
  return [...new Set(pages)];
}

export interface ResolvedMedia {
  file: string;
  kind: 'spine' | 'image' | 'audio' | 'video';
  skel?: string;
  atlas?: string;
  pages?: string[];
  url?: string;
}

interface MediaState {
  bgmMap?: Record<string, string>;
}

export class MediaResolver {
  root: string;
  fetcher: FetchFn;
  remote: RemoteFetcher;
  stateFile: string;
  inFlight = new Map<string, Promise<ResolvedMedia>>();
  bgmMapCache: Record<string, string> | null = null;

  constructor(root: string, fetchResource?: FetchFn) {
    this.root = path.resolve(root);
    this.fetcher = fetchResource || defaultFetchResource();
    this.remote = createRemoteFetcher(this.fetcher);
    this.stateFile = path.join(this.root, 'state/osayurrequest-media.json');
  }

  private abs(rel: string): string {
    return path.join(this.root, 'library', rel);
  }

  private exists(rel: string): boolean {
    try { return fs.statSync(this.abs(rel)).size > 0; } catch { return false; }
  }

  private async fetchTo(relPath: string, localRel: string, originTimeoutMs = 120000): Promise<string> {
    if (this.exists(localRel)) return localRel;
    const { buf } = await this.remote.fetchBinary(relPath, { originTimeoutMs, retries: 3 });
    writeBufferFile(this.abs(localRel), buf);
    return localRel;
  }

  private getBgmMap(): Record<string, string> {
    if (this.bgmMapCache) return this.bgmMapCache;
    const storyMeta = readJsonFile<{ bgmMap?: Record<string, string> }>(path.join(this.root, 'library/stories/meta.json'), {});
    if (storyMeta.bgmMap && Object.keys(storyMeta.bgmMap).length) {
      this.bgmMapCache = storyMeta.bgmMap;
      return this.bgmMapCache;
    }
    const st = readJsonFile<MediaState>(this.stateFile, {});
    this.bgmMapCache = st.bgmMap || {};
    return this.bgmMapCache;
  }

  setBgmMap(map: Record<string, string>): void {
    this.bgmMapCache = map || {};
    const st = readJsonFile<MediaState>(this.stateFile, {});
    st.bgmMap = this.bgmMapCache;
    try { writeJsonFile(this.stateFile, st); } catch { /* best effort */ }
  }

  resolve(kind: string, u: string, opts: { variant?: string } = {}): Promise<ResolvedMedia> {
    if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) {
      return Promise.reject(Object.assign(new Error(`不支持的资源类型：${kind}`), { status: 400 }));
    }
    const variant = opts.variant || '';
    const key = `${kind}|${u}|${variant}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const p = this.doResolve(kind as ResolveKind, u, variant).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, p);
    return p;
  }

  private async doResolve(kind: ResolveKind, u: string, variant: string): Promise<ResolvedMedia> {
    switch (kind) {
      case 'spine': return this.resolveSpine(safeSegment(u, 'Spine 路径'));
      case 'figure': {
        const name = safeSegment(u, '立绘名称');
        let crop = '';
        if (variant === '1') crop = '_m';
        else if (variant === '2') crop = '_s';
        const rel = `media/figure/${name}${crop}.png`;
        await this.fetchTo(`res/comui/story/figure/hd/${name}${crop}.png`, rel);
        return { file: rel, kind: 'image' };
      }
      case 'bg': {
        if (u.startsWith('video:')) {
          const stem = safeSegment(u.slice(6), '视频背景名');
          const rel = `media/bg/video-${stem}.jpg`;
          await this.fetchTo(`res/video/story/${stem}.jpg`, rel);
          return { file: rel, kind: 'image' };
        }
        const scene = safeSegment(u, '背景名称');
        const rel = `media/bg/${scene}.jpg`;
        await this.fetchTo(`res/comui/story/scene/${scene}_w.jpg`, rel);
        return { file: rel, kind: 'image' };
      }
      case 'cg': {
        // u = '<official|adult>/<file.png>'
        const parts = String(u || '').split('/');
        let channel = '';
        if (parts[0] === 'adult' || parts[0] === 'official') channel = parts[0];
        if (!channel || parts.length !== 2) throw Object.assign(new Error('相册路径不合法。'), { status: 400 });
        const file = safeSegment(parts[1], '相册文件名');
        if (!/\.(png|jpg|jpeg|webp)$/i.test(file)) throw Object.assign(new Error('相册文件名格式不对。'), { status: 400 });
        let sub = 'full';
        let folder = 'album';
        if (variant === 'thumb') { sub = 'thumb'; folder = 'albumAvatar'; }
        const rel = `media/cg/${sub}/${channel}/${file}`;
        await this.fetchTo(`res/comui/aichat/${folder}/${channel}/${file}`, rel);
        return { file: rel, kind: 'image' };
      }
      case 'video': {
        // u = 'story:<name>' or 'aichat/album/...' remote path without extension
        let rel: string;
        if (u.startsWith('story:')) {
          const name = safeSegment(u.slice(6), '剧情视频名');
          rel = `media/video/story/${name}.mp4`;
          await this.fetchTo(`res/video/story/${name}.mp4`, rel, 300000);
        } else {
          const clean = safeSegment(u, '视频路径').replace(/\.mp4$/i, '');
          rel = `media/video/${clean}.mp4`;
          await this.fetchTo(`res/video/${clean}.mp4`, rel, 300000);
        }
        return { file: rel, kind: 'video' };
      }
      case 'voice':
      case 'se': {
        const key = safeSegment(u, '音频路径');
        const sub = kind === 'se' ? 'se' : 'voice';
        const rel = `media/${sub}/${key}.mp3`;
        await this.fetchTo(`res/m/mp3/${key}.mp3`, rel);
        return { file: rel, kind: 'audio' };
      }
      case 'bgm': {
        const key = safeSegment(u.replace(/^mp3\//, '').replace(/\.mp3$/i, ''), 'BGM 名称');
        const rel = `media/bgm/${key}.mp3`;
        if (this.exists(rel)) return { file: rel, kind: 'audio' };
        const target = this.getBgmMap()[`mp3/${key}`];
        let remoteRel = `res/m/mp3/${key}.mp3`;
        if (typeof target === 'string' && target) {
          remoteRel = target.includes('/') ? `res/m/${target}.mp3` : `res/m/mp3/${target}.mp3`;
        }
        try {
          await this.fetchTo(remoteRel, rel, 180000);
        } catch (err) {
          if (remoteRel === `res/m/mp3/${key}.mp3`) {
            throw err;
          }
          await this.fetchTo(`res/m/mp3/${key}.mp3`, rel, 180000);
        }
        return { file: rel, kind: 'audio' };
      }
      case 'icon': {
        const key = safeSegment(u.replace(/\.png$/i, ''), '头像名称');
        const rel = `media/icon/${key}.png`;
        if (this.exists(rel)) return { file: rel, kind: 'image' };
        try {
          await this.fetchTo(`res/i/goods/${key}.png`, rel);
        } catch {
          const alt = key.startsWith('s_') ? key.slice(2) : `s_${key}`;
          const altRel = `media/icon/${alt}.png`;
          await this.fetchTo(`res/i/goods/${alt}.png`, altRel);
          return { file: altRel, kind: 'image' };
        }
        return { file: rel, kind: 'image' };
      }
      default:
        throw Object.assign(new Error(`不支持的资源类型：${kind}`), { status: 400 });
    }
  }

  private async resolveSpine(spineKey: string): Promise<ResolvedMedia> {
    const skelRel = `media/spine/${spineKey}.skel`;
    const atlasRel = `media/spine/${spineKey}.atlas`;
    await this.fetchTo(`res/avatar/${spineKey}.skel`, skelRel);
    await this.fetchTo(`res/avatar/${spineKey}.atlas`, atlasRel);

    const atlasText = fs.readFileSync(this.abs(atlasRel), 'utf8');
    const pageNames = parseAtlasPages(atlasText);
    if (!pageNames.length) {
      const fallback = `${path.posix.basename(spineKey)}.png`;
      pageNames.push(fallback);
    }
    const uDir = spineKey.includes('/') ? spineKey.slice(0, spineKey.lastIndexOf('/') + 1) : '';
    const pages: string[] = [];
    for (const pageName of pageNames) {
      const cleanPage = pageName.replace(/^\/+/, '');
      if (cleanPage.includes('..') || !cleanPage.toLowerCase().endsWith('.png')) continue;
      const localRel = `media/spine/${uDir}${cleanPage}`;
      if (!this.exists(localRel)) {
        const hdRel = `res/avatar/hd/${uDir}${cleanPage}`;
        const aiChatHd = spineKey.startsWith('AIChat/') ? `res/avatar/${uDir}hd/${cleanPage}` : '';
        try {
          await this.fetchTo(hdRel, localRel, 180000);
        } catch (firstErr) {
          if (aiChatHd) {
            try {
              await this.fetchTo(aiChatHd, localRel, 180000);
            } catch {
              await this.fetchTo(`res/avatar/${uDir}${cleanPage}`, localRel, 180000);
            }
          } else {
            try {
              await this.fetchTo(`res/avatar/${uDir}${cleanPage}`, localRel, 180000);
            } catch {
              throw firstErr;
            }
          }
        }
      }
      pages.push(localRel);
    }
    return { file: skelRel, skel: skelRel, atlas: atlasRel, pages, kind: 'spine' };
  }
}

const resolvers = new WeakMap<FetchFn, Map<string, MediaResolver>>();

export function getMediaResolver(root: string, fetchResource?: FetchFn): MediaResolver {
  const fetcher = fetchResource || defaultFetchResource();
  const key = path.resolve(root);
  let byRoot = resolvers.get(fetcher);
  if (!byRoot) { byRoot = new Map(); resolvers.set(fetcher, byRoot); }
  let inst = byRoot.get(key);
  if (!inst) { inst = new MediaResolver(key, fetcher); byRoot.set(key, inst); }
  return inst;
}
