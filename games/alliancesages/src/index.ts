import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { getSource, readJsonFile, writeJsonAtomic } from './source.ts';
import { syncCatalog } from './catalog.ts';
import { collectAssets, collectionScope, statusPath } from './collect.ts';

export { syncCatalog, collectionScope, collectAssets };
export { buildCatalogData, buildSeedFilesFromData } from './catalog.ts';
export { closeUnityWorkers } from './unity.ts';

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const RESOLVE_KINDS = ['icon', 'bg', 'cg', 'tachie', 'image', 'voice', 'bgm', 'spine'];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function resolveFetch(fn?: FetchFn): FetchFn {
  // SAFETY: moduleFetch and global fetch both conform to (url, init) => Promise<Response>.
  return fn || (fetchModuleResource as unknown as FetchFn);
}

export function createService({ root, origin, fetchResource }: { root: string; origin: string; fetchResource?: FetchFn }) {
  const fetcher = resolveFetch(fetchResource);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        const variant = url.searchParams.get('v') || '';
        if (!RESOLVE_KINDS.includes(kind)) return jsonResponse({ error: '不支持的资源类型。' }, 400);
        try {
          const source = getSource(root, fetcher);
          const result = await source.resolve(kind, u, { variant });
          return jsonResponse(result, 200);
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 404);
        }
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJsonFile<Record<string, unknown>>(statusPath(root), { state: 'idle' });
        if (state && state.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
          state.state = 'interrupted';
        }
        return jsonResponse(state);
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: { id?: unknown; scope?: unknown };
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const id = String(payload?.id || '').trim();
        const catalog = readJsonFile<{ characters?: Array<{ id?: string }> }>(path.join(root, 'library/index.json'), {});
        if (!id || !(catalog.characters || []).some(c => String(c.id) === id)) {
          return jsonResponse({ error: `角色未被索引：${id || '(空)'}` }, 404);
        }
        let scope: ReturnType<typeof collectionScope>;
        try { scope = collectionScope(payload.scope); } catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial = {
          state: 'running', phase: scope, scope, roles: [id], targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [] as Array<{ error: string }>,
          started: new Date().toISOString(), pid: process.pid,
        };
        writeJsonAtomic(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            const source = getSource(root, fetcher);
            await collectAssets(root, source, { roles: [id], scope, initial });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonAtomic(statusPath(root), {
              ...initial, state: 'failed', failed: 1, error: message,
              errors: [{ error: message }], finished: new Date().toISOString(),
            });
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

export function createDiscoveryService({ root, origin, fetchResource }: { root: string; origin: string; fetchResource?: FetchFn }) {
  const fetcher = resolveFetch(fetchResource);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源。' }, 409); }

      const state: Record<string, unknown> = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: Record<string, unknown>) => { Object.assign(state, patch); writeJsonAtomic(statusPath(root), state); };
      save({});
      const initial = { ...state };

      Promise.resolve().then(async () => {
        try {
          const source = getSource(root, fetcher);
          const result = await syncCatalog(root, source, {
            force: true,
            progress: patch => save({ message: patch.phase || '', checked: 0, targets: 0 }),
          });
          save({
            state: 'ready', type: 'catalog', phase: 'done', scope: 'catalog',
            targets: result.summary.stories, checked: result.summary.stories,
            added: 0, newStories: 0, stats: result.index.stats, summary: result.summary,
            finished: new Date().toISOString(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', error: message, finished: new Date().toISOString() });
        } finally {
          release?.();
        }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(initial, 202);
    },
  };
}

export async function extract(root: string, progress?: (patch: Record<string, unknown>) => void) {
  progress?.({ state: 'running', phase: 'catalog', message: '正在同步アライアンスセージス目录…' });
  const source = getSource(root, resolveFetch());
  const result = await syncCatalog(root, source, {
    force: false,
    progress: patch => progress?.({ state: 'running', phase: 'catalog', message: String(patch.phase || '') }),
  });
  return { state: 'ready', stories: result.summary.stories, characters: result.summary.characters };
}

export function initializeData(root: string): void {
  fs.mkdirSync(path.join(root, 'library', 'stories'), { recursive: true });
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
}

export default { createService, createDiscoveryService, extract, initializeData };
