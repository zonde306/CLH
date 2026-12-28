import path from 'node:path';
import { ASSET_BASE, RESOLVE_KINDS, collectionScope, encodePath } from './constants.ts';
import { downloadToFile, type BufferKind, type FetchFn } from './download.ts';
import { fileNonEmpty, mapLimit, readJsonFile, writeJsonFile } from './fsutil.ts';
import type { AssetMap, CharacterItem, LibraryIndex } from './catalog.ts';

export type { FetchFn } from './download.ts';

export type MediaKind = 'image' | 'model' | 'audio';

export interface Target {
  kind: MediaKind;
  key: string;
  owner: string;
}

const MODEL_FILES: Array<{ name: string; kind: BufferKind }> = [
  { name: 'skeleton.json', kind: 'json' },
  { name: 'skeleton.atlas', kind: 'atlas' },
  { name: 'skeleton.png', kind: 'png' },
];

function httpError(message: string, status: number): Error & { status?: number } {
  const error = new Error(message) as Error & { status?: number };
  error.status = status;
  return error;
}

export function indexFile(root: string): string {
  return path.join(root, 'library', 'index.json');
}

export function assetMapFile(root: string): string {
  return path.join(root, 'metadata', 'asset-map.json');
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'collect-status.json');
}

export function loadIndex(root: string): LibraryIndex | null {
  return readJsonFile<LibraryIndex | null>(indexFile(root), null);
}

export function saveIndex(root: string, library: LibraryIndex): void {
  writeJsonFile(indexFile(root), library);
}

export function emptyAssetMap(): AssetMap {
  return { images: {}, models: {}, audios: {} };
}

export function loadAssetMap(root: string): AssetMap {
  const raw = readJsonFile<Partial<AssetMap> | null>(assetMapFile(root), null);
  if (!raw) return emptyAssetMap();
  return { images: raw.images || {}, models: raw.models || {}, audios: raw.audios || {} };
}

function imageKind(file: string): BufferKind {
  const lower = file.toLowerCase();
  if (lower.endsWith('.png')) return 'png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpg';
  return 'any';
}

function normalizeKey(kind: MediaKind, u: string): string {
  let key = String(u || '').trim();
  if (key.startsWith('media/')) key = key.slice('media/'.length);
  if (kind === 'model' && key.endsWith('/skeleton.json')) key = key.slice(0, -'/skeleton.json'.length);
  return key;
}

function libraryPath(root: string, rel: string): string {
  return path.join(root, 'library', rel);
}

export function imageExists(root: string, map: AssetMap, key: string): boolean {
  const entry = map.images[key];
  return !!entry && fileNonEmpty(libraryPath(root, entry.file));
}

export function modelExists(root: string, map: AssetMap, key: string): boolean {
  const entry = map.models[key];
  if (!entry) return false;
  return MODEL_FILES.every(file => fileNonEmpty(libraryPath(root, `${entry.dir}/${file.name}`)));
}

export function audioExists(root: string, map: AssetMap, key: string): boolean {
  const entry = map.audios[key];
  return !!entry && fileNonEmpty(libraryPath(root, entry.file), 512);
}

export function targetExists(root: string, map: AssetMap, target: Target): boolean {
  if (target.kind === 'image') return imageExists(root, map, target.key);
  if (target.kind === 'model') return modelExists(root, map, target.key);
  return audioExists(root, map, target.key);
}

function modelRefForSlot(library: LibraryIndex, modelId: string): string | null {
  const skeleton = (library.skeletons || []).find(item => item.id === modelId);
  return skeleton ? skeleton.modelRef : null;
}

export function targetsForCharacter(character: CharacterItem, scope: string, library: LibraryIndex): Target[] {
  const out: Target[] = [];
  const seen = new Set<string>();
  const push = (kind: MediaKind, key: string) => {
    const key0 = key.trim();
    if (!key0) return;
    const id = `${kind}:${key0}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ kind, key: key0, owner: character.id });
  };
  const addPortraits = () => {
    if (character.icon) push('image', character.icon.replace(/^media\//, ''));
    for (const slot of character.portraits || []) {
      if (slot.file) push('image', slot.file.replace(/^media\//, ''));
      if (slot.model) {
        const ref = modelRefForSlot(library, slot.model);
        if (ref) push('model', ref);
      }
    }
  };
  const addMotions = () => {
    for (const motion of character.motions || []) push('model', motion.modelRef);
  };
  const addStories = () => {
    for (const story of character.stories || []) {
      for (const image of story.images || []) push('image', image);
      for (const model of story.models || []) push('model', model);
    }
  };
  const addVoices = () => {
    for (const voice of character.voices || []) push('audio', voice.audioKey);
  };
  if (scope === 'portraits') addPortraits();
  else if (scope === 'motions' || scope === 'cg') addMotions();
  else if (scope === 'stories') addStories();
  else if (scope === 'voices') addVoices();
  else {
    addPortraits();
    addMotions();
    addStories();
    addVoices();
  }
  return out;
}

const resolveInflight = new Map<string, Promise<Record<string, unknown>>>();

export async function resolveMedia(root: string, kind: string, u: string, fetcher: FetchFn): Promise<Record<string, unknown>> {
  if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) throw httpError(`不支持的资源类型：${kind}`, 400);
  const mediaKind = kind as MediaKind;
  const key = normalizeKey(mediaKind, u);
  if (!key) throw httpError('缺少资源标识。', 400);
  const cacheKey = `${root}|${mediaKind}|${key}`;
  const running = resolveInflight.get(cacheKey);
  if (running) return running;
  const task = (async () => resolveMediaUncached(root, mediaKind, key, fetcher))().finally(() => resolveInflight.delete(cacheKey));
  resolveInflight.set(cacheKey, task);
  return task;
}

async function resolveMediaUncached(root: string, kind: MediaKind, key: string, fetcher: FetchFn): Promise<Record<string, unknown>> {
  const map = loadAssetMap(root);
  if (kind === 'image') {
    const entry = map.images[key];
    if (!entry) throw httpError(`图片资源不在清单中：${key}`, 404);
    const dest = libraryPath(root, entry.file);
    if (!fileNonEmpty(dest)) {
      await downloadToFile(fetcher, `${ASSET_BASE}${encodePath(key)}`, dest, { kind: imageKind(entry.file), attempts: 5 });
    }
    return { kind: 'image', file: entry.file, key, url: `library/${entry.file}` };
  }
  if (kind === 'model') {
    const entry = map.models[key];
    if (!entry) throw httpError(`模型资源不在清单中：${key}`, 404);
    await Promise.all(MODEL_FILES.map(file => downloadToFile(
      fetcher,
      `${ASSET_BASE}${encodePath(key)}/${file.name}`,
      libraryPath(root, `${entry.dir}/${file.name}`),
      { kind: file.kind, attempts: 5 },
    )));
    return {
      kind: 'model',
      file: `${entry.dir}/skeleton.json`,
      modelRef: key,
      animations: entry.animations || [],
      defaultAnimation: entry.defaultAnimation || 'idle',
      atlas: `${entry.dir}/skeleton.atlas`,
      pages: [`${entry.dir}/skeleton.png`],
      url: `library/${entry.dir}/skeleton.json`,
      downloaded: true,
    };
  }
  const entry = map.audios[key];
  if (!entry) throw httpError(`音频资源不在清单中：${key}`, 404);
  const dest = libraryPath(root, entry.file);
  if (!fileNonEmpty(dest, 512)) {
    await downloadToFile(fetcher, entry.url, dest, { kind: 'mp3', attempts: 5 });
  }
  return { kind: 'audio', file: entry.file, audioKey: key, label: entry.label, url: `library/${entry.file}`, downloaded: true };
}

export interface VerifyResult {
  total: number;
  missing: string[];
}

export function verifyAssets(root: string): VerifyResult {
  const library = loadIndex(root);
  const map = loadAssetMap(root);
  let total = 0;
  const missing: string[] = [];
  if (!library) {
    const count = Object.keys(map.images).length + Object.keys(map.models).length + Object.keys(map.audios).length;
    return { total: count, missing: [] };
  }
  const seen = new Set<string>();
  for (const character of library.characters) {
    for (const target of targetsForCharacter(character, 'all', library)) {
      const id = `${target.kind}:${target.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      total++;
      if (!targetExists(root, map, target)) missing.push(id);
    }
  }
  return { total, missing };
}

export function refreshDownloadFlags(root: string): { library: LibraryIndex | null; total: number; missing: number } {
  const library = loadIndex(root);
  if (!library) return { library: null, total: 0, missing: 0 };
  const map = loadAssetMap(root);
  const before = JSON.stringify(library);
  for (const skeleton of library.skeletons || []) {
    skeleton.downloaded = modelExists(root, map, skeleton.modelRef);
  }
  let total = 0;
  let missing = 0;
  for (const character of library.characters) {
    for (const slot of character.portraits || []) {
      if (slot.file) slot.downloaded = imageExists(root, map, slot.file.replace(/^media\//, ''));
      else if (slot.model) {
        const ref = modelRefForSlot(library, slot.model);
        slot.downloaded = ref ? modelExists(root, map, ref) : false;
      }
    }
    for (const motion of character.motions || []) {
      motion.downloaded = modelExists(root, map, motion.modelRef);
      motion.animations = (map.models[motion.modelRef]?.animations) || motion.animations;
    }
    for (const voice of character.voices || []) {
      voice.downloaded = audioExists(root, map, voice.audioKey);
    }
    const targets = targetsForCharacter(character, 'all', library);
    const missingHere = targets.filter(target => !targetExists(root, map, target)).length;
    character.collected = targets.length > 0 && missingHere === 0;
    total += targets.length;
    missing += missingHere;
  }
  if (JSON.stringify(library) !== before) saveIndex(root, library);
  return { library, total, missing };
}

export interface CollectOptions {
  roles?: string[];
  scope?: string;
  fetchResource: FetchFn;
  onProgress?: (patch: Record<string, unknown>) => void;
  retryMissing?: boolean;
}

export async function collect(root: string, options: CollectOptions): Promise<Record<string, unknown>> {
  const started = new Date().toISOString();
  const library = loadIndex(root);
  if (!library) throw new Error('内容库尚未生成。');
  const scope = collectionScope(options.scope);
  const allIds = library.characters.map(character => character.id);
  const requested = options.roles && options.roles.length ? options.roles.map(String) : allIds;
  const known = new Set(allIds);
  const roles = requested.filter(id => known.has(id));
  if (!roles.length) throw httpError('未找到指定角色。', 404);

  const targets: Target[] = [];
  const seen = new Set<string>();
  for (const roleId of roles) {
    const character = library.characters.find(item => item.id === roleId);
    if (!character) continue;
    for (const target of targetsForCharacter(character, scope, library)) {
      const id = `${target.kind}:${target.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      targets.push(target);
    }
  }
  const map = loadAssetMap(root);
  const errors: Array<{ id: string; role: string; error: string }> = [];
  let checked = 0;
  let saved = 0;
  let skipped = 0;
  let failed = 0;
  const progress = (patch: Record<string, unknown> = {}) => {
    options.onProgress?.({
      type: 'collect', state: 'running', phase: scope, scope, roles,
      targets: targets.length, checked, saved, skipped, failed,
      errors: errors.slice(), started, ...patch,
    });
  };
  progress({ detail: '检查本地资源' });

  await mapLimit(targets, 4, async target => {
    const character = library.characters.find(item => item.id === target.owner);
    try {
      if (targetExists(root, map, target)) {
        skipped++;
      } else {
        await resolveMedia(root, target.kind, target.key, options.fetchResource);
        saved++;
      }
    } catch (error) {
      failed++;
      errors.push({ id: target.owner, role: character?.name || target.owner, error: (error as Error)?.message || String(error) });
    } finally {
      checked++;
      progress();
    }
  });

  refreshDownloadFlags(root);
  const finished = new Date().toISOString();
  const state = failed === 0 ? 'ready' : saved > 0 || skipped > 0 ? 'partial' : 'failed';
  return {
    type: 'collect', state, phase: scope, scope, roles,
    targets: targets.length, checked, saved, skipped, failed,
    errors, started, finished,
    error: failed ? `${failed} 项资源下载失败：${errors[0]?.error || ''}` : undefined,
  };
}
