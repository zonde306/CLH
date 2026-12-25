import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { getSource, readJsonFile, writeJsonFile } from './source.ts';
import { canonicalId, collectionScope, storyFileId } from './catalog.ts';
import { collect, statusPath, syncCatalog, rebuildCatalogFiles } from './collect.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { syncCatalog, rebuildCatalogFiles, storyFileId };

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const RESOLVE_KINDS = ['actor', 'portrait', 'icon', 'bg', 'cg', 'ev', 'sprite', 'spine', 'voice', 'bgv', 'bgm', 'se', 'cgicon'];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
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
        const state: any = readJsonFile(statusPath(root), { state: 'idle' });
        if (state && state.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
          state.state = 'interrupted';
        }
        return jsonResponse(state);
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any;
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const id = canonicalId(payload?.id);
        if (!id) return jsonResponse({ error: '角色编号有误。' }, 400);
        const catalog = readJsonFile<any>(path.join(root, 'library/index.json'), { characters: [] });
        if (!catalog.characters.some((c: any) => c.id === id)) return jsonResponse({ error: '角色未被索引。' }, 404);
        const scope = collectionScope(payload?.scope);
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial = {
          state: 'running', phase: scope, scope, roles: [id], targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [] as unknown[], started: new Date().toISOString(), pid: process.pid,
        };
        writeJsonFile(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: [id], scope, retryMissing: payload.retryMissing === true, fetchResource: fetcher });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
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

      const state: Record<string, any> = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 264, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: Record<string, any>) => { Object.assign(state, patch); writeJsonFile(statusPath(root), state); };
      save({});
      const initial = { ...state };

      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalog(root, fetcher, {
            force: true,
            progress: msg => save({ message: msg, checked: Number(msg.match(/(\d+)\/\d+/)?.[1] || 0) }),
          });
          save({
            state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories,
            failed: 0, added: result.added, newStories: result.newStories, stats: result.stats,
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

export async function extract(root: string, progress?: (patch: unknown) => void) {
  progress?.({ phase: 'catalog', message: '正在整理内置目录…' });
  const result = await rebuildCatalogFiles(root, resolveFetch(), { progress: m => progress?.({ phase: 'catalog', message: m }) });
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  return { stories: result.stats.stories, characters: result.stats.characters };
}

const adapter: GameAdapter = { createService, createDiscoveryService, extract };
export default adapter;
