import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { collectionScope, syncCatalogData } from './catalog.ts';
import { collect, statusPath } from './collect.ts';
import { RESOLVE_KINDS } from './constants.ts';
import { getMediaResolver } from './media.ts';
import { defaultFetchResource, readJsonFile, writeJsonFile, type FetchFn } from './source.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { collect, syncCatalogData };

const GAME_ID = 'osayurrequest';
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
      writeJsonFile(projectFile, { version: 1, id: GAME_ID, adapter: GAME_ID, name: 'おさわり勇者さまR Re:Quest', createdAt: new Date().toISOString() });
    } else {
      const cur = readJsonFile<Record<string, unknown>>(projectFile, {});
      if (!cur.adapter) writeJsonFile(projectFile, { ...cur, adapter: GAME_ID });
    }
  } catch { /* ignore */ }
  initializedRoots.add(key);
}

export function buildSeedFiles(root: string): SeedFile {
  const files: Record<string, unknown> = {};
  const catalogFile = path.join(root, 'metadata/catalog.json');
  const indexFile = path.join(root, 'library/index.json');
  if (fs.existsSync(catalogFile)) files['metadata/catalog.json'] = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  if (fs.existsSync(indexFile)) files['library/index.json'] = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const storiesDir = path.join(root, 'library/stories');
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

function readStatus(root: string): Record<string, unknown> | null {
  const state = readJsonFile<Record<string, unknown> | null>(statusPath(root), null);
  if (state && state.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
    state.state = 'interrupted';
  }
  return state;
}

function resolveFetch(fn?: FetchFn): FetchFn {
  // SAFETY: host fetchResource and fetchModuleResource both implement standard (url, init) => Promise<Response>.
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
        const variant = url.searchParams.get('v') || '';
        if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) {
          return jsonResponse({ error: '不支持的资源类型。' }, 400);
        }
        try {
          const result = await getMediaResolver(root, fetcher).resolve(kind, u, { variant });
          return jsonResponse({ ...result, url: `library/${result.file}` }, 200);
        } catch (error) {
          const status = Number((error as { status?: number })?.status) || 404;
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, status >= 400 && status < 600 ? status : 404);
        }
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root) || { state: 'idle' });
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: { id?: string; scope?: string; retryMissing?: boolean; ids?: string[] } = {};
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        let ids: string[] = [];
        if (payload.id) ids = [String(payload.id)];
        else if (Array.isArray(payload.ids)) ids = payload.ids.map(String).filter(Boolean);
        if (!ids.length) return jsonResponse({ error: '请指定角色编号。' }, 400);
        const catalog = readJsonFile<{ characters?: Array<{ id: string }> }>(path.join(root, 'library/index.json'), {});
        const known = new Set((catalog.characters || []).map(c => String(c.id)));
        for (const id of ids) if (!known.has(id)) return jsonResponse({ error: `角色未被索引：${id}` }, 404);
        let scope: string;
        try { scope = collectionScope(payload.scope || 'all'); } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial = {
          state: 'running', phase: scope, scope, roles: ids, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [] as string[], started: new Date().toISOString(), pid: process.pid,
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

      const state: Record<string, unknown> = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [] as string[], started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: Record<string, unknown>) => { Object.assign(state, patch); writeJsonFile(statusPath(root), state); };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };

      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalogData(root, fetcher, s => save({
            message: `同步目录与剧本（${s.phase}）${s.checked}/${s.targets}`,
            checked: s.checked, targets: s.targets,
          }));
          const stats = ((result.indexJson as { stats?: Record<string, number> }).stats || {});
          getMediaResolver(root, fetcher).setBgmMap({});
          save({
            state: 'ready', phase: 'done', targets: stats.stories || 0, checked: stats.stories || 0,
            failed: 0, stats, finished: new Date().toISOString(),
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
  const indexPath = path.join(root, 'library/index.json');
  if (fs.existsSync(indexPath)) {
    const index = readJsonFile<{ stats?: Record<string, number> }>(indexPath, {});
    progress?.({ phase: 'done', checked: 1, targets: 1 });
    return { state: 'ready', stats: index.stats || {}, issues: [] as string[] };
  }
  try {
    const result = await syncCatalogData(root, defaultFetchResource(), s => progress?.({ phase: s.phase, message: String(s.phase) }));
    const stats = (result.indexJson as { stats?: Record<string, number> }).stats || {};
    return { state: 'ready', stats, issues: [] as string[] };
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
