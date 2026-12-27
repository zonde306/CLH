import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  CDN_BASE, cgBundlePath, collectionScope, iconBundlePath, npcBundlePath, spineBundlePath,
} from './constants.ts';
import { fileNonEmpty, readJsonFile, writeJsonFile } from './fsutil.ts';
import { runPython } from './python.ts';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
export type ProgressFn = (patch: any) => void;

const downloadInflight = new Map<string, Promise<string>>();
const mediaInflight = new Map<string, Promise<any>>();
let activeDownloads = 0;
const downloadWaiters: Array<() => void> = [];
const MAX_PARALLEL_DOWNLOADS = 5;

async function acquireDownloadSlot(): Promise<() => void> {
  if (activeDownloads >= MAX_PARALLEL_DOWNLOADS) {
    await new Promise<void>(resolve => downloadWaiters.push(resolve));
  }
  activeDownloads++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeDownloads = Math.max(0, activeDownloads - 1);
    const next = downloadWaiters.shift();
    if (next) next();
  };
}

export function bundleCachePath(root: string, bundleRel: string): string {
  const slug = bundleRel.replace(/[^A-Za-z0-9_.-]+/g, '__');
  return path.join(root, 'state', 'bundles', slug);
}

function checkMagic(dest: string, kind: 'bundle' | 'mp4' | 'mp3' | 'other'): boolean {
  if (!fileNonEmpty(dest, kind === 'mp3' ? 512 : 32)) return false;
  if (kind === 'other') return true;
  const fd = fs.openSync(dest, 'r');
  try {
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    if (kind === 'mp4') return buf.subarray(4, 8).toString('latin1') === 'ftyp' || fs.statSync(dest).size > 65536;
    if (kind === 'mp3') return buf.subarray(0, 3).toString('latin1') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);
    return buf.subarray(0, 7).toString('latin1') === 'UnityFS' || buf.subarray(0, 11).toString('latin1').startsWith('UnityWeb') || fs.statSync(dest).size > 256;
  } finally {
    fs.closeSync(fd);
  }
}

async function writeStreamToPart(body: ReadableStream, tmp: string, append: boolean, initialBytes: number): Promise<number> {
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  let written = initialBytes;
  const stream = fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' });
  try {
    for await (const chunk of Readable.fromWeb(body as any)) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      written += b.length;
      if (!stream.write(b)) await new Promise<void>(r => stream.once('drain', r));
    }
    await new Promise<void>((resolve, reject) => stream.end((err?: unknown) => err ? reject(err) : resolve()));
    return written;
  } catch (err) {
    try { stream.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

export async function downloadToFile(
  fetcher: FetchFn,
  url: string,
  dest: string,
  kind: 'bundle' | 'mp4' | 'mp3' | 'other' = 'bundle',
  timeoutMs = 300000,
): Promise<string> {
  if (fs.existsSync(dest) && checkMagic(dest, kind)) return dest;
  const existing = downloadInflight.get(dest);
  if (existing) return existing;
  const task = (async () => {
    const release = await acquireDownloadSlot();
    const tmp = `${dest}.part`;
    const maxAttempts = kind === 'mp3' ? 6 : 4;
    try {
      let lastError: Error | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          let resumeFrom = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
          const reqHeaders: Record<string, string> = {};
          if (resumeFrom > 0) reqHeaders.Range = `bytes=${resumeFrom}-`;
          const perAttemptMs = kind === 'mp3' ? Math.min(timeoutMs, 90000) : timeoutMs;
          const res = await fetcher(url, { signal: AbortSignal.timeout(perAttemptMs), headers: reqHeaders });
          if (res.status === 416 && resumeFrom > 0) {
            fs.unlinkSync(tmp);
            throw new Error(`Range 416，清除断点重下: ${url}`);
          }
          if (!res.ok || !res.body || (res.status !== 200 && res.status !== 206)) {
            const err: any = new Error(`下载失败 HTTP ${res.status}: ${url}`);
            err.status = res.status === 404 ? 404 : 502;
            throw err;
          }
          const append = resumeFrom > 0 && res.status === 206;
          if (!append) resumeFrom = 0;
          const expected = append
            ? Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1] || 0)
            : Number(res.headers.get('content-length') || 0);
          const written = await writeStreamToPart(res.body, tmp, append, resumeFrom);
          if (expected && written !== expected) throw new Error(`大小不一致 ${written}/${expected}`);
          if (!checkMagic(tmp, kind)) {
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            throw new Error(`文件校验失败（${written}B）: ${url}`);
          }
          fs.renameSync(tmp, dest);
          return dest;
        } catch (error: any) {
          lastError = error;
          if (error?.status === 404) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ } throw error; }
          if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw lastError || new Error(`下载失败: ${url}`);
    } finally {
      release();
    }
  })();
  downloadInflight.set(dest, task);
  try { return await task; } finally { downloadInflight.delete(dest); }
}

const metaCache = new Map<string, { mtime: number; data: any }>();
function loadMetadata(root: string, name: string): any {
  const file = path.join(root, 'metadata', name);
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const key = path.resolve(file);
    const hit = metaCache.get(key);
    if (hit && hit.mtime === mtime) return hit.data;
    const data = readJsonFile(file, {});
    metaCache.set(key, { mtime, data });
    return data;
  } catch { return {}; }
}

const AUDIO_DIR = 'media/audio';
function audioIndexPath(root: string): string {
  return path.join(root, 'state', 'audio-index.json');
}

function updateAudioIndex(root: string, files: Record<string, string>) {
  const file = audioIndexPath(root);
  const cur = readJsonFile<Record<string, string>>(file, {});
  for (const [clip, fname] of Object.entries(files || {})) {
    cur[clip.toLowerCase()] = `${AUDIO_DIR}/${fname}`;
  }
  writeJsonFile(file, cur);
}

function extractAudioBundleCached(root: string, bundleRel: string, fetcher: FetchFn): Promise<Record<string, string>> {
  const rel = bundleRel.includes('/') ? bundleRel : `audio/${bundleRel}`;
  return (async () => {
    const local = await downloadToFile(fetcher, `${CDN_BASE}${rel}`, bundleCachePath(root, rel), 'bundle');
    const res = await runPython<{ files: Record<string, string> }>({
      op: 'audio',
      bundle: local,
      outDir: path.join(root, 'library', AUDIO_DIR),
      names: [],
    });
    updateAudioIndex(root, res.files || {});
    return res.files || {};
  })();
}

async function resolveAudioClip(
  root: string,
  kind: 'voice' | 'se',
  u: string,
  fetcher: FetchFn,
): Promise<{ kind: string; file: string }> {
  const targetRel = `${AUDIO_DIR}/${u}.m4a`;
  if (fileNonEmpty(path.join(root, 'library', targetRel), 64)) return { kind, file: targetRel };
  const idx = readJsonFile<Record<string, string>>(audioIndexPath(root), {});
  const indexed = idx[u.toLowerCase()];
  if (indexed && fileNonEmpty(path.join(root, 'library', indexed), 64)) return { kind, file: indexed };

  const vm = loadMetadata(root, 'voice-map.json');
  const primary = kind === 'se' ? (vm.se || {}) : (vm.voices || {});
  const fallback = kind === 'se' ? (vm.voices || {}) : (vm.se || {});
  const rawList = Array.isArray(primary[u]) ? primary[u] : typeof primary[u] === 'string' ? [primary[u]]
    : Array.isArray(fallback[u]) ? fallback[u] : typeof fallback[u] === 'string' ? [fallback[u]] : [];
  const bundles: string[] = rawList.map((b: string) => String(b).includes('/') ? String(b) : `audio/${b}`);
  if (!bundles.length) {
    const err: any = new Error(`未找到${kind === 'se' ? '音效' : '语音'}资源映射：${u}`);
    err.status = 404;
    throw err;
  }
  for (const bundle of bundles) {
    const files = await extractAudioBundleCached(root, bundle, fetcher);
    const matchKey = Object.keys(files).find(k => k.toLowerCase() === u.toLowerCase()) || u;
    const fname = files[matchKey];
    if (fname) {
      const rel = `${AUDIO_DIR}/${fname}`;
      if (fileNonEmpty(path.join(root, 'library', rel), 64)) return { kind, file: rel };
    }
  }
  const err: any = new Error(`语音包中未包含音频片段：${u}`);
  err.status = 404;
  throw err;
}

async function doResolve(root: string, kind: string, u: string, fetcher: FetchFn): Promise<any> {
  if (!u) throw new Error('缺少资源标识 u');
  if (kind === 'spine') {
    const dir = path.join(root, 'library', 'media', 'spine', u);
    if (fs.existsSync(dir)) {
      const skelName = fs.readdirSync(dir).find(n => n.endsWith('.skel'));
      const atlasName = fs.readdirSync(dir).find(n => n.endsWith('.atlas'));
      if (skelName && atlasName) {
        return {
          kind: 'spine',
          skel: `media/spine/${u}/${skelName}`,
          atlas: `media/spine/${u}/${atlasName}`,
          file: `media/spine/${u}/${skelName}`,
        };
      }
    }
    const bundleRel = spineBundlePath(u);
    const local = await downloadToFile(fetcher, `${CDN_BASE}${bundleRel}`, bundleCachePath(root, bundleRel), 'bundle');
    const out = await runPython<{ skel: string; atlas: string }>({
      op: 'spine', bundle: local, key: u, outDir: path.join(root, 'library', 'media', 'spine'), relPrefix: 'media/spine',
    });
    return { kind: 'spine', skel: out.skel, atlas: out.atlas, file: out.skel };
  }

  if (kind === 'npc') {
    const rel = `media/npc/${u}.png`;
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) {
      const bundleRel = npcBundlePath(u);
      const local = await downloadToFile(fetcher, `${CDN_BASE}${bundleRel}`, bundleCachePath(root, bundleRel), 'bundle');
      await runPython({ op: 'image', bundle: local, outDir: path.join(root, 'library', 'media', 'npc'), names: [u], fallback: true });
    }
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) throw new Error(`NPC 立绘解包失败：${u}`);
    return { kind: 'npc', file: rel };
  }

  if (kind === 'cg' || kind === 'bg') {
    const rel = `media/cg/${u}.png`;
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) {
      const cgMap = loadMetadata(root, 'cg-map.json');
      const bundleRel = cgBundlePath(u, cgMap);
      const local = await downloadToFile(fetcher, `${CDN_BASE}${bundleRel}`, bundleCachePath(root, bundleRel), 'bundle');
      await runPython({
        op: 'image', bundle: local, outDir: path.join(root, 'library', 'media', 'cg'), names: [u], fallback: true,
      });
    }
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) throw new Error(`CG/背景图片解包失败：${u}`);
    return { kind: 'image', file: rel };
  }

  if (kind === 'icon') {
    const rel = `media/icons/${u}.png`;
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) {
      const bundleRel = iconBundlePath(u);
      const local = await downloadToFile(fetcher, `${CDN_BASE}${bundleRel}`, bundleCachePath(root, bundleRel), 'bundle');
      await runPython({ op: 'image', bundle: local, outDir: path.join(root, 'library', 'media', 'icons'), names: [u], fallback: true });
    }
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) throw new Error(`头像解包失败：${u}`);
    return { kind: 'icon', file: rel };
  }

  if (kind === 'thumb') {
    const rel = `media/thumbs/${u}.png`;
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) {
      const bundleRel = iconBundlePath(u);
      const local = await downloadToFile(fetcher, `${CDN_BASE}${bundleRel}`, bundleCachePath(root, bundleRel), 'bundle');
      await runPython({ op: 'image', bundle: local, outDir: path.join(root, 'library', 'media', 'thumbs'), names: [u], fallback: true });
    }
    if (!fileNonEmpty(path.join(root, 'library', rel), 64)) throw new Error(`卡面立绘解包失败：${u}`);
    return { kind: 'thumb', file: rel };
  }

  if (kind === 'voice' || kind === 'se') return resolveAudioClip(root, kind, u, fetcher);

  if (kind === 'bgm') {
    if (u === 'bgm_000' || u === '0') {
      const err: any = new Error('静音 BGM 指令');
      err.status = 404;
      throw err;
    }
    const rel = `media/bgm/${u}.mp3`;
    if (!fileNonEmpty(path.join(root, 'library', rel), 1024)) {
      await downloadToFile(fetcher, `${CDN_BASE}bgm/${u}.mp3`, path.join(root, 'library', rel), 'mp3');
    }
    return { kind: 'bgm', file: rel };
  }

  if (kind === 'video') {
    const rel = `media/video/${u}.mp4`;
    if (!fileNonEmpty(path.join(root, 'library', rel), 65536)) {
      await downloadToFile(fetcher, `${CDN_BASE}video/${u}.mp4`, path.join(root, 'library', rel), 'mp4', 600000);
    }
    return { kind: 'video', file: rel };
  }

  throw new Error(`不支持的资源类型：${kind}`);
}

export async function resolveMedia(root: string, kind: string, u: string, fetcher: FetchFn): Promise<any> {
  const key = `${kind}|${u}`;
  const hit = mediaInflight.get(key);
  if (hit) return hit;
  const p = doResolve(root, kind, u, fetcher).catch(err => { throw err; });
  mediaInflight.set(key, p);
  try { return await p; } finally { mediaInflight.delete(key); }
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'collect-status.json');
}

function storyFileIdsForCharacter(character: any, library: any): string[] {
  const all = library.stories || [];
  const wanted = new Set<string>(Array.isArray(character.storyIds) ? character.storyIds : []);
  if (!wanted.size) {
    return all.filter((s: any) => s.character === character.id || (s.characters || []).includes(character.id)).map((s: any) => s.id);
  }
  return all.filter((s: any) => wanted.has(s.id)).map((s: any) => s.id);
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

export async function collect(
  root: string,
  options: { roles: string[]; scope: string; fetchResource: FetchFn; progress?: ProgressFn },
): Promise<void> {
  const scope = collectionScope(options.scope || 'all');
  const fetcher = options.fetchResource;
  const library = readJsonFile<any>(path.join(root, 'library', 'index.json'), { characters: [], stories: [] });
  const characters: any[] = library.characters || [];
  const allRealIds = characters.filter(c => c.id !== 'main' && c.id !== 'other').map(c => c.id);
  const requested = options.roles || [];
  const roleIds = new Set<string>();
  if (!requested.length || requested.includes('all') || requested.includes('全部')) {
    for (const id of allRealIds) roleIds.add(id);
  }
  for (const r of requested) {
    if (r === 'all') continue;
    const ch = characters.find(c => c.id === r);
    if (ch) roleIds.add(ch.id);
  }

  type Task = { label: string; run: () => Promise<void> };
  const tasks: Task[] = [];
  const seenSpine = new Set<string>();
  const seenCg = new Set<string>();
  const seenVideo = new Set<string>();
  const seenVoiceBundle = new Set<string>();
  const seenAudioClip = new Set<string>();

  const addSpine = (spineId: string) => {
    if (!spineId || seenSpine.has(spineId)) return;
    seenSpine.add(spineId);
    tasks.push({ label: `立绘 ${spineId}`, run: async () => { await resolveMedia(root, 'spine', spineId, fetcher); } });
  };
  const addIcon = (iconId: string) => {
    if (!iconId) return;
    tasks.push({ label: `头像 ${iconId}`, run: async () => { await resolveMedia(root, 'icon', iconId, fetcher); } });
  };
  const addCg = (cgName: string) => {
    if (!cgName || seenCg.has(cgName)) return;
    seenCg.add(cgName);
    tasks.push({ label: `CG ${cgName}`, run: async () => { await resolveMedia(root, 'cg', cgName, fetcher); } });
  };
  const addVideo = (videoName: string) => {
    if (!videoName || seenVideo.has(videoName)) return;
    seenVideo.add(videoName);
    tasks.push({ label: `动态 CG ${videoName}`, run: async () => { await resolveMedia(root, 'video', videoName, fetcher); } });
  };

  const vm = loadMetadata(root, 'voice-map.json');
  const voiceMap: Record<string, string[]> = { ...(vm.se || {}), ...(vm.voices || {}) };
  const addVoice = (clip: string) => {
    const bundles = Array.isArray(voiceMap[clip]) ? voiceMap[clip] : [];
    if (seenAudioClip.has(clip)) return;
    seenAudioClip.add(clip);
    if (bundles.length) {
      const b = String(bundles[0]).includes('/') ? String(bundles[0]) : `audio/${bundles[0]}`;
      if (seenVoiceBundle.has(b)) return;
      seenVoiceBundle.add(b);
      tasks.push({ label: `语音包 ${b.split('/').pop()}`, run: async () => { await extractAudioBundleCached(root, b, fetcher); } });
    } else {
      tasks.push({ label: `语音 ${clip}`, run: async () => { try { await resolveMedia(root, 'voice', clip, fetcher); } catch { /* unreleased */ } } });
    }
  };

  const doPortraits = scope === 'all' || scope === 'portraits';
  const doCg = scope === 'all' || scope === 'cg' || scope === 'stories';
  const doVoices = scope === 'all' || scope === 'voices' || scope === 'stories';
  const doMotions = scope === 'all' || scope === 'motions';
  const doStoriesBg = scope === 'stories';

  for (const ch of characters) {
    if (ch.id !== 'main' && ch.id !== 'other' && !roleIds.has(ch.id)) continue;
    if (ch.id === 'main' || ch.id === 'other') {
      if (scope !== 'stories' && scope !== 'all') continue;
    } else {
      if (doPortraits) {
        for (const p of ch.portraits || []) {
          if (p.spine) addSpine(p.spine);
        }
        for (const model of library.skeletons || []) {
          if (model.kind === 'portrait' && model.spineId && String(model.id || '').includes(ch.id)) addSpine(model.spineId);
        }
        if (ch.iconId) addIcon(ch.iconId);
      }
      if (doCg || doMotions) {
        for (const item of ch.cg || []) if (item.u) addCg(item.u);
        for (const item of ch.thumbs || []) if (item.u) addIcon(item.u);
      }
      if (doMotions) {
        for (const m of ch.motions || []) if (m.u || m.video) addVideo(m.u || m.video);
      }
    }

    if (doVoices || doStoriesBg || doPortraits) {
      const storyIds = new Set<string>(storyFileIdsForCharacter(ch, library));
      for (const s of library.stories || []) {
        if (ch.id === 'main' && s.category !== 'main') continue;
        if (ch.id === 'other' && (s.category === 'main' || s.character === ch.id || (s.characters || []).includes(ch.id))) continue;
        if (ch.id !== 'main' && ch.id !== 'other' && !storyIds.has(s.id) && s.character !== ch.id && !(s.characters || []).includes(ch.id)) continue;
        if (ch.id === 'other' && s.category !== 'event' && s.character !== ch.id) continue;
        const storyData = readJsonFile<any>(path.join(root, 'library', 'stories', `${s.id}.json`), null);
        if (!storyData || !Array.isArray(storyData.lines)) continue;
        const bgSet = new Set<string>();
        const voiceSet = new Set<string>();
        for (const line of storyData.lines) {
          if (line.bg) bgSet.add(line.bg);
          if (line.voice) voiceSet.add(line.voice);
          if (line.sound) voiceSet.add(line.sound);
        }
        if (doStoriesBg || (scope === 'all' && (ch.id === 'main' || ch.id === 'other'))) {
          for (const bg of bgSet) addCg(bg);
        }
        if (doVoices) {
          for (const v of voiceSet) addVoice(v);
        }
      }
    }
  }

  const state: any = {
    state: 'running', phase: scope, scope, roles: [...roleIds],
    targets: tasks.length, checked: 0, saved: 0, skipped: 0, failed: 0,
    errors: [] as string[], started: new Date().toISOString(), pid: process.pid,
  };
  const save = () => writeJsonFile(statusPath(root), state);
  save();

  let sinceSave = 0;
  await mapLimit(tasks, 4, async task => {
    try {
      await task.run();
      state.saved++;
    } catch (error: any) {
      state.failed++;
      if (state.errors.length < 50) state.errors.push(`${task.label}: ${error?.message || String(error)}`);
    }
    state.checked++;
    sinceSave++;
    if (sinceSave >= 5 || state.checked === tasks.length) {
      sinceSave = 0;
      save();
      options.progress?.({ checked: state.checked, saved: state.saved, failed: state.failed });
    }
  });

  state.state = state.failed ? 'partial' : 'ready';
  state.phase = 'done';
  state.finished = new Date().toISOString();
  save();
}
