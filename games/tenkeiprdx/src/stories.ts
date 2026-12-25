import fs from 'node:fs';
import path from 'node:path';
import { chainScenesForBins, compileStoryPayload, isCompactTuple } from './catalog.ts';
import { compactScene, expandCompactScene } from './scene-codec.ts';
import { toNum } from './msgpack-lz4.ts';

export const readJson = <T = any>(file: string, fallback: T | null = null): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
};

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function safeSid(sid: string): string {
  return String(sid).replace(/[^0-9A-Za-z_-]/g, '').slice(0, 64);
}

export function importedDir(root: string): string {
  return path.join(root, 'metadata/imported-scenes');
}

export function importedSceneIds(root: string): Set<string> {
  const dir = importedDir(root);
  const out = new Set<string>();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.json')) out.add(f.slice(0, -5));
    }
  } catch { /* none */ }
  return out;
}

/** 读取官方离线剧本 + 公开存档补充内置剧本（官方版本优先）。 */
export function loadBuiltinScenes(root: string): Record<string, any[]> {
  const extra = readJson<Record<string, any[]>>(path.join(root, 'metadata/builtin-scenes.json'), {}) || {};
  const official = readJson<Record<string, any[]>>(path.join(root, 'metadata/offline-scenes.json'), {}) || {};
  return { ...extra, ...official };
}

export function createSceneGetter(root: string, offlineScenes: Record<string, any[]>) {
  const cache = new Map<string, { mtimeMs: number; data: any }>();
  return (sid: string): any[] | null => {
    const clean = safeSid(sid);
    const impFile = path.join(importedDir(root), `${clean}.json`);
    try {
      const st = fs.statSync(impFile);
      const hit = cache.get(clean);
      if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
      const loaded = readJson<any>(impFile, null);
      if (loaded) {
        const tuple = Array.isArray(loaded) ? loaded : null;
        if (tuple) {
          cache.set(clean, { mtimeMs: st.mtimeMs, data: tuple });
          return tuple;
        }
      }
    } catch { /* not imported */ }
    return offlineScenes[sid] || null;
  };
}

export function ensureStoryFiles(root: string, opts: { force?: boolean } = {}): { written: number; playable: number; total: number } {
  const indexFile = path.join(root, 'library/index.json');
  const index = readJson<any>(indexFile, null);
  const catalogMeta = readJson<any>(path.join(root, 'metadata/catalog.json'), null);
  const offlineScenes = loadBuiltinScenes(root);
  const hasSceneMaps = fs.existsSync(path.join(root, 'metadata/offline-scenes.json')) || fs.existsSync(path.join(root, 'metadata/builtin-scenes.json'));
  if (!index || !catalogMeta || !hasSceneMaps) return { written: 0, playable: 0, total: 0 };

  const stampOf = (p: string) => { try { const s = fs.statSync(p); return `${s.size}:${Math.trunc(s.mtimeMs)}`; } catch { return '0:0'; } };
  const syncKey = [
    catalogMeta.builtAt || '',
    stampOf(path.join(root, 'metadata/offline-scenes.json')),
    stampOf(path.join(root, 'metadata/builtin-scenes.json')),
    stampOf(path.join(root, 'metadata/imported-scenes')),
  ].join('|');

  const getScene = createSceneGetter(root, offlineScenes);
  const importedIds = importedSceneIds(root);
  const maps = {
    sceneAssets: catalogMeta.sceneAssets || {},
    itemIndex: catalogMeta.itemIndex || {},
    voiceAdventure: catalogMeta.voiceAdventure || {},
    castSpine: (id: number) => (catalogMeta.spineById && catalogMeta.spineById[String(id)]) || null,
  };

  let written = 0;
  let playableCount = 0;
  const playableIds = new Set<string>();

  for (const story of index.stories || []) {
    const binIds: string[] = Array.isArray(story.binIds) ? story.binIds.map(String) : [];
    const chain = chainScenesForBins(binIds, getScene);
    const playable = chain.length > 0;
    const slug = String(story.slug || story.id).replace(/[^a-z0-9-]/g, '');
    story.slug = slug;
    story.downloaded = playable;
    story.file = playable ? `stories/${slug}.json` : '';
    const allOffline = chain.length > 0 && chain.every(sid => !importedIds.has(sid));
    const complete = playable && binIds.every(b => chain.includes(b));
    story.complete = complete;
    story.tags = playable ? [allOffline ? '内置' : '已导入'] : ['需导入剧本'];
    if (playable && !complete) story.tags.push('部分章节');
    if (playable) { playableCount++; playableIds.add(story.id); }

    const outFile = path.join(root, 'library/stories', `${slug}.json`);
    if (playable) {
      const needs = opts.force || !fs.existsSync(outFile) || fs.statSync(outFile).size < 100 || story._syncedStamp !== syncKey;
      if (needs) {
        const payload = compileStoryPayload(
          { id: story.id, slug, title: story.title, categoryLabel: story.categoryLabel || '', character: story.character || '', characters: story.characters || [], binIds },
          getScene,
          maps,
        );
        writeJsonAtomic(outFile, payload);
        written++;
      }
    } else if (fs.existsSync(outFile)) {
      try { fs.unlinkSync(outFile); } catch { /* ignore */ }
    }
    story._syncedStamp = syncKey;
  }
  const prevSync = readJson<any>(path.join(root, 'metadata/story-sync.json'), null);
  const stampChanged = prevSync?.syncKey !== syncKey;

  // Maintain aggregate pseudo-character membership and character counts.
  const mainIds = (index.stories || []).filter((s: any) => playableIds.has(s.id) && s.cat !== 'event').map((s: any) => s.id);
  const eventIds = (index.stories || []).filter((s: any) => playableIds.has(s.id) && s.cat === 'event').map((s: any) => s.id);
  const byChar = new Map<string, string[]>();
  for (const s of index.stories || []) {
    if (!playableIds.has(s.id)) continue;
    const ids: string[] = [];
    if (s.character) ids.push(String(s.character));
    else if (Array.isArray(s.characters)) for (const x of s.characters) ids.push(String(x));
    for (const cid of ids) {
      const list = byChar.get(cid) || [];
      if (!list.includes(s.id)) list.push(s.id);
      byChar.set(cid, list);
    }
  }
  for (const c of index.characters || []) {
    if (c.id === 'main') { c.stories = mainIds; c.storyCount = mainIds.length; c.storyAvailable = mainIds.length > 0; }
    else if (c.id === 'events') { c.stories = eventIds; c.storyCount = eventIds.length; c.storyAvailable = eventIds.length > 0; }
    else {
      const ids = byChar.get(c.id) || [];
      c.stories = ids;
      c.storyCount = ids.length;
      c.storyAvailable = ids.length > 0;
    }
  }

  index.stats = { ...index.stats, stories: (index.stories || []).length, playableStories: playableCount };
  if (written > 0 || opts.force || stampChanged) {
    writeJsonAtomic(indexFile, index);
    writeJsonAtomic(path.join(root, 'metadata/story-sync.json'), { syncKey });
  }

  // Also write story metadata `metadata/catalog.json` unaffected; return summary.
  return { written, playable: playableCount, total: (index.stories || []).length };
}

/** Import decoded scene tuples from collector scene_*.bin buffers into metadata/imported-scenes/. */
export function importSceneTuple(root: string, tuple: any[], source = 'bin'): { sid: string; commands: number } {
  let scene: any = tuple;
  if (Array.isArray(tuple)) {
    if (isCompactTuple(tuple)) scene = expandCompactScene(tuple);
    else if (Array.isArray(tuple[0])) scene = tuple[0];
  }
  if (!Array.isArray(scene)) throw new Error('剧本文件结构无法识别（不是场景数组）。');
  const sidRaw = scene[0];
  const sid = safeSid(sidRaw == null ? '' : String(toNum(sidRaw)));
  if (!sid) throw new Error('剧本缺少有效场景编号。');
  const cmds = Array.isArray(scene[4]) ? scene[4] : [];
  if (!cmds.length) throw new Error(`剧本 ${sid} 没有指令内容（可能不是完整的场景包）。`);
  // Persist in compact form so ensureStoryFiles can hydrate uniformly.
  writeJsonAtomic(path.join(importedDir(root), `${sid}.json`), compactScene(scene));
  void source;
  return { sid, commands: cmds.length };
}
