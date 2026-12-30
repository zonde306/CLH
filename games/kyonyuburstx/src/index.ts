import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { getSource, readJsonFile, writeJsonFile, type FetchFn } from './source.ts';
import { canonicalId, collectionScope, storyFileId } from './catalog.ts';
import { collect, statusPath, rebuildCatalogFiles } from './collect.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { storyFileId, rebuildCatalogFiles };

const RESOLVE_KINDS = ['portrait', 'actor', 'stand', 'icon', 'bg', 'background', 'cg', 'ev', 'spine', 'voice', 'bgv', 'bgm', 'se', 'sound'];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function resolveFetch(fn?: FetchFn): FetchFn {
  return fn || (fetchModuleResource as unknown as FetchFn);
}

function launchTask(root: string, initial: Record<string, unknown>, job: () => Promise<void>) {
  writeJsonFile(statusPath(root), initial);
  Promise.resolve().then(async () => {
    try {
      await job();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cur = readJsonFile<Record<string, unknown>>(statusPath(root), {});
      writeJsonFile(statusPath(root), { ...initial, ...cur, state: 'failed', failed: Math.max(1, Number(cur.failed) || 0), error: message, errors: [{ error: message }], finished: new Date().toISOString() });
    }
  }).catch(err => console.error(err?.message || err));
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
        const rawIds: unknown[] = Array.isArray(payload?.ids) ? payload.ids : [payload?.id ?? 'main'];
        const ids = rawIds.map(canonicalId).filter(Boolean) as string[];
        if (!ids.length) return jsonResponse({ error: '角色编号有误。' }, 400);
        const catalog = readJsonFile<any>(path.join(root, 'library/index.json'), { characters: [] });
        const known = new Set<string>((catalog.characters || []).map((c: any) => c.id));
        const validIds = ids.filter(id => known.has(id));
        if (!validIds.length) return jsonResponse({ error: '角色未被索引。' }, 404);
        const scope = collectionScope(payload?.scope);
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial = {
          state: 'running', phase: scope, scope, roles: validIds, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [] as unknown[], started: new Date().toISOString(), pid: process.pid,
        };
        launchTask(root, initial, async () => {
          try {
            await collect(root, { roles: validIds, scope, retryMissing: payload.retryMissing === true, fetchResource: fetcher });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', failed: 1, error: message, errors: [{ error: message }], finished: new Date().toISOString() });
          } finally {
            release?.();
          }
        });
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

      const state = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [] as string[],
        targets: 3332, checked: 0, failed: 0, errors: [] as string[], started: new Date().toISOString(), pid: process.pid,
      };
      writeJsonFile(statusPath(root), state);
      const initial = { ...state };
      launchTask(root, initial, async () => {
        try {
          const result = await rebuildCatalogFiles(root, fetcher, {
            refreshManifest: true, refreshTables: true, refreshScripts: true,
            progress: msg => {
              const cur = readJsonFile<Record<string, unknown>>(statusPath(root), {});
              writeJsonFile(statusPath(root), { ...cur, message: msg, checked: Number(msg.match(/(\d+)\/\d+/)?.[1] || 0) });
            },
          });
          writeJsonFile(statusPath(root), {
            ...state, state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories,
            failed: 0, added: result.added, newStories: result.newStories, stats: result.stats,
            finished: new Date().toISOString(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          writeJsonFile(statusPath(root), { ...state, state: 'failed', error: message, finished: new Date().toISOString() });
        } finally {
          release?.();
        }
      });
      return jsonResponse(initial, 202);
    },
  };
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  progress?.({ phase: 'catalog', message: '正在整理内置目录与全量剧本…' });
  const result = await rebuildCatalogFiles(root, resolveFetch(), {
    progress: m => progress?.({ phase: 'catalog', message: m }),
  });
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  return { stories: result.stats.stories, characters: result.stats.characters };
}

const adapter: GameAdapter = { createService, createDiscoveryService, extract };
export default adapter;
