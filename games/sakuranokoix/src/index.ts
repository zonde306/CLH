import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { GAME_ID, GAME_NAME, RESOLVE_KINDS, collectionScope } from './constants.ts';
import { readJsonFile, writeJsonFile } from './fsutil.ts';
import { compileCatalog, type CatalogResult, type LibraryIndex } from './catalog.ts';
import { fetchSource, type SourcePatch } from './source.ts';
import {
  assetMapFile, collect, indexFile, loadAssetMap, loadIndex, refreshDownloadFlags, resolveMedia, statusPath, verifyAssets,
  type FetchFn,
} from './media.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { collect, resolveMedia, refreshDownloadFlags, verifyAssets, loadIndex, loadAssetMap, readJsonFile, writeJsonFile };
export { fetchSource } from './source.ts';
export { compileCatalog } from './catalog.ts';
export { assetMapFile } from './media.ts';

const SEED_REL_RE = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

interface SeedFile {
  version: 1;
  game: string;
  files: Record<string, unknown>;
}

interface StatusPatch {
  [key: string]: unknown;
}

function seedFilePath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed/catalog.json.gz');
}

export function restoreSeed(root: string): boolean {
  const file = seedFilePath();
  if (!fs.existsSync(file)) return false;
  try {
    const payload = JSON.parse(gunzipSync(fs.readFileSync(file), { maxOutputLength: 512 * 1024 ** 2 }).toString('utf8')) as SeedFile;
    if (payload?.version !== 1 || payload.game !== GAME_ID || !payload.files) return false;
    let wrote = 0;
    for (const [rel, data] of Object.entries(payload.files)) {
      if (!SEED_REL_RE.test(rel)) continue;
      const target = path.join(root, rel);
      if (fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        writeJsonFile(target, data);
        wrote++;
      } catch { /* ignore */ }
    }
    return wrote > 0;
  } catch {
    return false;
  }
}

export function initializeData(root: string): void {
  const index = indexFile(root);
  if (!fs.existsSync(index)) restoreSeed(root);
  const projectFile = path.join(root, 'project.json');
  try {
    if (fs.existsSync(projectFile)) {
      const cur = readJsonFile<Record<string, unknown>>(projectFile, {});
      if (!cur.adapter) writeJsonFile(projectFile, { ...cur, adapter: GAME_ID });
    } else {
      writeJsonFile(projectFile, { version: 1, id: GAME_ID, adapter: GAME_ID, name: GAME_NAME, createdAt: new Date().toISOString() });
    }
  } catch { /* ignore */ }
}

export function buildSeedFiles(root: string): SeedFile {
  const files: Record<string, unknown> = {};
  const metaDir = path.join(root, 'metadata');
  if (fs.existsSync(metaDir)) {
    for (const name of fs.readdirSync(metaDir)) {
      const rel = `metadata/${name}`;
      if (SEED_REL_RE.test(rel)) files[rel] = JSON.parse(fs.readFileSync(path.join(metaDir, name), 'utf8'));
    }
  }
  if (fs.existsSync(indexFile(root))) files['library/index.json'] = JSON.parse(fs.readFileSync(indexFile(root), 'utf8'));
  const storiesDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const name of fs.readdirSync(storiesDir)) {
      const rel = `library/stories/${name}`;
      if (SEED_REL_RE.test(rel)) files[rel] = JSON.parse(fs.readFileSync(path.join(storiesDir, name), 'utf8'));
    }
  }
  return { version: 1, game: GAME_ID, files };
}

/** Write a compiled catalog (index, story docs, asset map, source meta) into a project root. */
export function writeCompiledCatalog(root: string, result: CatalogResult, refresh = true): void {
  writeJsonFile(assetMapFile(root), result.assetMap, false);
  writeJsonFile(path.join(root, 'metadata', 'catalog-source.json'), result.source);
  const storiesDir = path.join(root, 'library', 'stories');
  fs.rmSync(storiesDir, { recursive: true, force: true });
  fs.mkdirSync(storiesDir, { recursive: true });
  for (const story of Object.values(result.stories)) {
    writeJsonFile(path.join(storiesDir, `story-${story.id}.json`), story, false);
  }
  writeJsonFile(indexFile(root), result.library);
  if (refresh) refreshDownloadFlags(root);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function resolveFetch(fn?: FetchFn): FetchFn {
  // SAFETY: fetchModuleResource returns native Response objects matching FetchFn.
  return fn || (fetchModuleResource as unknown as FetchFn);
}

function lockFile(root: string): string {
  return path.join(root, 'state', 'pack.lock');
}

export function readStatus(root: string) {
  const verify = verifyAssets(root);
  const saved = readJsonFile<StatusPatch | null>(statusPath(root), null);
  const lockBusy = busy(lockFile(root));
  if (saved) {
    const status = { ...saved } as StatusPatch;
    if (status.state === 'running' && !lockBusy) status.state = 'interrupted';
    status.targetAssets = typeof status.targets === 'number' ? status.targets : verify.total;
    status.missingAssets = verify.missing.length;
    if (status.type === 'catalog') {
      status.targetAssets = verify.total;
      status.missingAssets = verify.missing.length;
    }
    return status;
  }
  const library = loadIndex(root);
  const base = {
    phase: 'done', scope: 'all', roles: [] as string[], targets: verify.total,
    checked: verify.total - verify.missing.length, saved: 0, skipped: verify.total - verify.missing.length,
    failed: 0, errors: [] as unknown[], targetAssets: verify.total, missingAssets: verify.missing.length,
  };
  if (!library) return { ...base, state: 'idle', targets: 0, checked: 0, skipped: 0, targetAssets: verify.total };
  if (verify.missing.length === 0) return { ...base, state: 'ready' };
  return { ...base, state: 'idle' };
}

function parseCollectIds(payload: Record<string, unknown>): string[] {
  const id = payload.id;
  if (id != null && String(id).trim()) return [String(id).trim()];
  if (Array.isArray(payload.ids)) return payload.ids.map(item => String(item).trim()).filter(Boolean);
  if (typeof payload.ids === 'string' && payload.ids.trim()) {
    return payload.ids.split(/[\s,，、]+/).map(item => item.trim()).filter(Boolean);
  }
  return ['all'];
}

function expandIds(ids: string[], known: Set<string>): { ids: string[]; unknown: string[] } {
  const expanded: string[] = [];
  const unknown: string[] = [];
  for (const id of ids) {
    if (id === 'all') return { ids: [...known], unknown: [] };
    if (known.has(id)) {
      if (!expanded.includes(id)) expanded.push(id);
    } else {
      unknown.push(id);
    }
  }
  return { ids: expanded, unknown };
}

export function createService({ root, origin, fetchResource }: ServiceOptions) {
  const fetcher = resolveFetch(fetchResource as FetchFn | undefined);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) return jsonResponse({ error: '不支持的资源类型。' }, 400);
        try {
          const result = await resolveMedia(root, kind, u, fetcher);
          return jsonResponse({ ...result, url: `library/${String(result.file)}` }, 200);
        } catch (error) {
          const status = Number((error as { status?: number })?.status) || 500;
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, status >= 400 && status < 600 ? status : 500);
        }
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root));
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: Record<string, unknown> = {};
        try {
          payload = (await request.json()) as Record<string, unknown>;
        } catch {
          return jsonResponse({ error: '请求格式有误。' }, 400);
        }
        const rawIds = parseCollectIds(payload);
        let scope: string;
        try {
          scope = collectionScope(payload.scope || 'all');
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
        const library = loadIndex(root);
        if (!library) return jsonResponse({ error: '内容库尚未生成，请先拉取角色列表。' }, 400);
        const known = new Set(library.characters.map(character => String(character.id)));
        const { ids, unknown } = expandIds(rawIds, known);
        if (unknown.length) return jsonResponse({ error: `角色未被索引：${unknown[0]}` }, 404);
        if (!ids.length) return jsonResponse({ error: '未找到指定角色。' }, 404);

        let release: (() => void) | undefined;
        try {
          release = acquirePackLock(root);
        } catch {
          return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409);
        }

        const started = new Date().toISOString();
        const initial: StatusPatch = {
          type: 'collect', state: 'running', phase: scope, scope, roles: ids, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [], started, pid: process.pid,
        };
        try {
          writeJsonFile(statusPath(root), initial);
        } catch (error) {
          release();
          throw error;
        }

        let lastWrite = 0;
        const writeStatus = (patch: StatusPatch) => {
          const now = Date.now();
          if (now - lastWrite < 250) return;
          lastWrite = now;
          try {
            writeJsonFile(statusPath(root), { ...initial, ...patch });
          } catch { /* progress persistence is best-effort */ }
        };

        Promise.resolve().then(async () => {
          try {
            const outcome = await collect(root, {
              roles: ids, scope, fetchResource: fetcher,
              retryMissing: payload.retryMissing === true,
              onProgress: patch => writeStatus(patch),
            });
            const verify = verifyAssets(root);
            writeJsonFile(statusPath(root), Object.assign({}, initial, outcome, {
              phase: 'done', targets: verify.total, checked: verify.total - verify.missing.length,
              targetAssets: verify.total, missingAssets: verify.missing.length,
            }, outcome.state === 'ready' ? {} : {}));
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const verify = verifyAssets(root);
            writeJsonFile(statusPath(root), Object.assign({}, initial, {
              state: 'failed', phase: 'done', error: message, errors: [{ id: '', role: '', error: message }],
              finished: new Date().toISOString(), targetAssets: verify.total, missingAssets: verify.missing.length,
            }));
          } finally {
            release?.();
          }
        }).catch(error => console.error(error?.message || error));

        return jsonResponse(initial, 202);
      }

      return null;
    },
  };
}

async function runDiscovery(root: string, fetcher: FetchFn, writeStatus: (patch: StatusPatch) => void): Promise<StatusPatch> {
  const started = new Date().toISOString();
  const existing = loadIndex(root);
  const prevIds = new Set((existing?.characters || []).map(character => String(character.id)));
  const prevStoryIds = new Set<string>();
  for (const character of existing?.characters || []) {
    for (const story of character.stories || []) prevStoryIds.add(String(story.id));
  }
  const base: StatusPatch = {
    type: 'catalog', state: 'running', phase: 'tables', scope: 'catalog', roles: [], targets: 0,
    checked: 0, saved: 0, skipped: 0, failed: 0, errors: [], started, pid: process.pid,
  };
  writeStatus(base);
  let lastWrite = 0;
  const throttled = (patch: StatusPatch) => {
    const now = Date.now();
    if (now - lastWrite < 250) return;
    lastWrite = now;
    writeStatus(patch);
  };
  const onSource = (patch: SourcePatch) => {
    throttled({ ...base, phase: 'tables', detail: patch.detail, targets: patch.total || 0, checked: patch.done || 0 });
  };
  const source = await fetchSource(fetcher, { onProgress: onSource });
  writeStatus({ ...base, phase: 'catalog', detail: '编译角色与剧情目录' });
  const result: CatalogResult = compileCatalog(source);
  writeCompiledCatalog(root, result);

  const addedIds = existing ? result.library.characters.map(character => String(character.id)).filter(id => !prevIds.has(id)) : [];
  const newStories = existing
    ? Object.values(result.stories).filter(doc => !prevStoryIds.has(String(doc.id))).length
    : 0;
  let final: StatusPatch;
  if (existing && addedIds.length) {
    const outcome = await collect(root, {
      roles: addedIds, scope: 'all', fetchResource: fetcher,
      onProgress: patch => throttled({ ...base, ...patch, type: 'catalog', scope: 'catalog', phase: 'catalog', addedIds, added: addedIds.length, newStories }),
    });
    final = { ...base, ...outcome, type: 'catalog', phase: 'done', scope: 'catalog', addedIds, added: addedIds.length, newStories };
  } else {
    const verify = verifyAssets(root);
    final = {
      ...base, state: 'ready', phase: 'done', targets: verify.total, checked: verify.total - verify.missing.length,
      saved: 0, skipped: verify.total - verify.missing.length, failed: 0, errors: [], addedIds, added: addedIds.length, newStories,
    };
  }
  const verify = verifyAssets(root);
  return {
    ...final, finished: new Date().toISOString(), stats: result.library.stats,
    targetAssets: verify.total, missingAssets: verify.missing.length,
  };
}

export async function refreshCatalog(root: string, fetchResource?: FetchFn): Promise<StatusPatch> {
  const fetcher = resolveFetch(fetchResource);
  return runDiscovery(root, fetcher, patch => writeJsonFile(statusPath(root), patch));
}

export function createDiscoveryService({ root, origin, fetchResource }: ServiceOptions) {
  const base = createService({ root, origin, fetchResource });
  const fetcher = resolveFetch(fetchResource as FetchFn | undefined);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;
      if (url.pathname === '/api/discover' && request.method === 'POST') {
        let release: (() => void) | undefined;
        try {
          release = acquirePackLock(root);
        } catch {
          return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409);
        }
        const initial: StatusPatch = {
          type: 'catalog', state: 'running', phase: 'tables', scope: 'catalog', roles: [], targets: 0,
          checked: 0, saved: 0, skipped: 0, failed: 0, errors: [], addedIds: [], added: 0, newStories: 0,
          started: new Date().toISOString(), pid: process.pid,
        };
        try {
          writeJsonFile(statusPath(root), initial);
        } catch (error) {
          release();
          throw error;
        }
        Promise.resolve().then(async () => {
          try {
            const final = await runDiscovery(root, fetcher, patch => {
              try {
                writeJsonFile(statusPath(root), { ...initial, ...patch });
              } catch { /* progress persistence is best-effort */ }
            });
            const verify = verifyAssets(root);
            writeJsonFile(statusPath(root), {
              ...initial, ...final, targets: Math.max(Number(final.targets) || 0, verify.total),
              checked: verify.total - verify.missing.length, targetAssets: verify.total, missingAssets: verify.missing.length,
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const verify = verifyAssets(root);
            writeJsonFile(statusPath(root), {
              ...initial, state: 'failed', phase: 'done', error: message, errors: [{ id: '', role: '', error: message }],
              finished: new Date().toISOString(), targetAssets: verify.total, missingAssets: verify.missing.length,
            });
          } finally {
            release?.();
          }
        }).catch(error => console.error(error?.message || error));
        return jsonResponse(initial, 202);
      }
      return base.handle(request);
    },
  };
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  const indexPath = indexFile(root);
  try {
    let library: LibraryIndex | null = fs.existsSync(indexPath) ? loadIndex(root) : null;
    if (!library) {
      progress?.({ phase: 'tables', detail: '读取公开表与日文文本' });
      const source = await fetchSource(resolveFetch(undefined), {
        onProgress: patch => progress?.({ phase: 'tables', checked: patch.done || 0, targets: patch.total || 0, message: patch.detail }),
      });
      const result = compileCatalog(source);
      progress?.({ phase: 'catalog', detail: '写入角色与剧情目录' });
      writeCompiledCatalog(root, result);
      library = result.library;
    }
    const refreshed = refreshDownloadFlags(root);
    progress?.({ phase: 'done', checked: 1, targets: 1 });
    const verify = verifyAssets(root);
    return { state: 'ready', stats: refreshed.library?.stats || library?.stats || {}, issues: verify.missing.slice(0, 5) };
  } catch (error) {
    return { state: 'failed', stats: {}, issues: [error instanceof Error ? error.message : String(error)] };
  }
}

const adapter: GameAdapter = {
  createService,
  createDiscoveryService,
  extract,
  initializeData,
};

export default adapter;
