import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { collectionScope, GAME_ID, GAME_NAME, RESOLVE_KINDS } from './constants.ts';
import { collect, readJsonFile, refreshDownloadFlags, resolveMedia, statusPath, syncCatalogData, writeJsonFile } from './media.ts';
import { createRemoteSource, type AnyMap, type FetchFn } from './source.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { collect, syncCatalogData, resolveMedia, writeJsonFile, readJsonFile };
export { compileCatalog } from './catalog.ts';
export { createRemoteSource };

const initializedRoots = new Set<string>();
const SEED_REL_RE = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

interface SeedFile { version: 1; game: string; files: Record<string, unknown> }

function seedPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed/catalog.json.gz');
}

export function restoreSeed(root: string): boolean {
  const file = seedPath();
  if (!fs.existsSync(file)) return false;
  const payload = JSON.parse(gunzipSync(fs.readFileSync(file), { maxOutputLength: 128 * 1024 ** 2 }).toString('utf8')) as SeedFile;
  if (payload?.version !== 1 || payload.game !== GAME_ID || !payload.files) return false;
  let wrote = 0;
  for (const [rel, data] of Object.entries(payload.files)) {
    if (!SEED_REL_RE.test(rel)) continue;
    const target = path.join(root, rel);
    if (fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { writeJsonFile(target, data); wrote++; } catch { /* ignore */ }
  }
  return wrote > 0;
}

export function initializeData(root: string): void {
  const key = path.resolve(root);
  if (initializedRoots.has(key)) return;
  const indexFile = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexFile)) restoreSeed(root);
  const projectFile = path.join(root, 'project.json');
  try {
    if (!fs.existsSync(projectFile)) {
      writeJsonFile(projectFile, { version: 1, id: GAME_ID, adapter: GAME_ID, name: GAME_NAME, createdAt: new Date().toISOString() });
    } else {
      const cur = readJsonFile<AnyMap>(projectFile, {});
      if (!cur.adapter) writeJsonFile(projectFile, { ...cur, adapter: GAME_ID });
    }
  } catch { /* ignore */ }
  initializedRoots.add(key);
}

export function buildSeedFiles(root: string): SeedFile {
  const files: Record<string, unknown> = {};
  for (const rel of ['metadata/catalog.json', 'metadata/asset-map.json', 'library/index.json']) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) files[rel] = JSON.parse(fs.readFileSync(full, 'utf8'));
  }
  const storiesDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const name of fs.readdirSync(storiesDir)) {
      if (!name.endsWith('.json')) continue;
      const rel = `library/stories/${name}`;
      if (SEED_REL_RE.test(rel)) files[rel] = JSON.parse(fs.readFileSync(path.join(storiesDir, name), 'utf8'));
    }
  }
  return { version: 1, game: GAME_ID, files };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function readStatus(root: string): AnyMap {
  const state = readJsonFile<AnyMap | null>(statusPath(root), null);
  if (state && state.state === 'running' && !busy(path.join(root, 'state', 'pack.lock'))) {
    state.state = 'interrupted';
  }
  return state || { state: 'idle' };
}

function resolveFetch(fn?: FetchFn): FetchFn {
  return fn || (fetchModuleResource as FetchFn);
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
        if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) {
          return jsonResponse({ error: '不支持的资源类型。' }, 400);
        }
        try {
          const result = await resolveMedia(root, kind, u, fetcher);
          return jsonResponse({ ...result, url: `library/${result.file}` }, 200);
        } catch (error) {
          const status = Number((error as AnyMap)?.status) || 500;
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, status >= 400 && status < 600 ? status : 500);
        }
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root));
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: AnyMap = {};
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        let ids: string[] = [];
        if (payload.id) ids = [String(payload.id)];
        else if (Array.isArray(payload.ids)) ids = payload.ids.map(String).filter(Boolean);
        if (typeof payload.ids === 'string' && payload.ids.trim()) {
          ids = payload.ids.split(/[\s,，、]+/).map(s => s.trim()).filter(Boolean);
        }
        if (!ids.length) ids = ['all'];
        let scope: string;
        try { scope = collectionScope(payload.scope || 'all'); } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
        const catalog = readJsonFile<AnyMap>(path.join(root, 'library', 'index.json'), {});
        const known = new Set((catalog.characters || []).map((c: AnyMap) => String(c.id)));
        for (const id of ids) {
          if (id !== 'all' && !known.has(id)) {
            // Numeric bare hero id convenience: allow matching numeric suffix if exact id absent.
            return jsonResponse({ error: `角色未被索引：${id}` }, 404);
          }
        }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial: AnyMap = {
          state: 'running', phase: scope, scope, roles: ids, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
        };
        try { writeJsonFile(statusPath(root), initial); } catch (error) { release(); throw error; }
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: ids, scope, fetchResource: fetcher });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', phase: 'done', error: message, errors: [message], finished: new Date().toISOString() });
          } finally {
            release?.();
          }
        }).catch(error => console.error(error?.message || error));
        return jsonResponse(initial, 202);
      }

      return jsonResponse({ error: '接口不存在。' }, 404);
    },
  };
}

export function createDiscoveryService({ root, origin, fetchResource }: ServiceOptions) {
  const fetcher = resolveFetch(fetchResource as FetchFn | undefined);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源。' }, 409); }

      const prevIndex = readJsonFile<AnyMap>(path.join(root, 'library', 'index.json'), {});
      const prevIds = new Set<string>((prevIndex.characters || []).map((c: AnyMap) => String(c.id)));
      const prevStoryIds = new Set<string>((prevIndex.stories || []).map((s: AnyMap) => String(s.id)));

      const state: AnyMap = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [], added: 0, newStories: 0,
        started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: AnyMap) => { Object.assign(state, patch); writeJsonFile(statusPath(root), state); };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };

      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalogData(root, fetcher, s => save({
            message: s.message || `同步目录与剧本（${s.phase}）`,
            checked: s.checked ?? state.checked, targets: s.targets ?? state.targets,
          }), { forceRefresh: true });
          const stats = result.stats || {};
          const nextIds: string[] = (result.indexJson.characters || []).map((c: AnyMap) => String(c.id));
          const nextStoryIds: string[] = (result.indexJson.stories || []).map((s: AnyMap) => String(s.id));
          const added = nextIds.filter(id => !prevIds.has(id)).length;
          const newStories = nextStoryIds.filter(id => !prevStoryIds.has(id)).length;
          save({
            state: 'ready', phase: 'done', targets: stats.stories || 0, checked: stats.stories || 0,
            failed: 0, stats, added, newStories, message: `同步完成：共 ${stats.characters || 0} 个图鉴项、${stats.stories || 0} 篇剧情（新增 ${added} 个图鉴项、${newStories} 篇剧本）。`,
            finished: new Date().toISOString(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', error: message, errors: [message], finished: new Date().toISOString() });
        } finally {
          release?.();
        }
      }).catch(error => console.error(error?.message || error));

      return jsonResponse(initial, 202);
    },
  };
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  const indexPath = path.join(root, 'library', 'index.json');
  try {
    if (!fs.existsSync(indexPath)) {
      await syncCatalogData(root, undefined, s => progress?.({ phase: s.phase, message: s.message || s.phase }));
    }
    const refreshed = refreshDownloadFlags(root);
    progress?.({ phase: 'done', checked: 1, targets: 1 });
    return { state: 'ready', stats: refreshed.stats || {}, issues: [] as string[] };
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
