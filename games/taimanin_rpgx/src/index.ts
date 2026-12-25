import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { getSource, readJsonFile, writeJsonFile, CATALOG_URLS } from './source.ts';
import { canonicalId, collectionScope, buildLibrary, buildSeedFiles } from './catalog.ts';
import { collect, statusPath } from './collect.ts';
import { runPythonOnce } from './unity.ts';

export { buildSeedFiles };

function jsonResponse(data: unknown, status = 200, cacheSeconds = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
    },
  });
}

/** Sync project files directly into a given project root (used by tools/CLI). */
export async function syncCatalog(root: string, fetchResource: any, options: { localCatalogs?: Record<string, string>; localBundles?: Record<string, string>; progress?: (msg: string) => void } = {}) {
  const cacheDir = path.join(root, 'cache/unity');
  const pyCatalog = await runPythonOnce({
    command: 'catalog',
    cacheDir,
    catalogUrls: CATALOG_URLS,
    localCatalogs: options.localCatalogs || undefined,
    localBundles: options.localBundles || undefined,
  }, { timeoutMs: 1200000 });
  options.progress?.(`已从公开目录提取 ${pyCatalog.scripts.length} 篇剧本，正在编译…`);
  return buildLibrary(root, pyCatalog, {
    scriptDir: path.join(cacheDir, 'scripts'),
    progress: options.progress,
  });
}

export async function extract(root: string, progress?: (patch: any) => void) {
  const indexPath = path.join(root, 'library/index.json');
  if (!fs.existsSync(indexPath) || !fs.existsSync(path.join(root, 'metadata/adv-map.json'))) {
    progress?.({ phase: 'catalog', checked: 0, targets: 1 });
    const result = await syncCatalog(root, undefined, { progress: msg => progress?.({ phase: 'catalog', message: msg }) });
    return { state: 'ready', stats: result.stats, issues: [] as string[] };
  }
  // Refresh local media file pointers in index.json (e.g. after media was resolved/downloaded).
  const index = readJsonFile(indexPath, null);
  progress?.({ phase: 'done', checked: 1, targets: 1 });
  return { state: 'ready', stats: index?.stats || {}, issues: [] as string[] };
}

export function createService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        const variant = url.searchParams.get('v') || '';
        if (!['actor', 'ev', 'bg', 'sprite', 'icon', 'bgm', 'se', 'voice'].includes(kind)) {
          return jsonResponse({ error: '不支持的资源类型。' }, 400);
        }
        try {
          const source = getSource(root, fetchResource);
          const result = await source.resolve(kind, u, { variant });
          return jsonResponse(result, 200, 86400);
        } catch (error: any) {
          return jsonResponse({ error: error?.message || String(error) }, 404);
        }
      }

      if (!url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJsonFile(statusPath(root), null);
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
        if (id === 'main') return jsonResponse({ error: '「全部剧情」汇总了全游戏 3,900+ 篇剧本，请进入具体角色页面按需下载立绘、CG 与语音。' }, 400);
        const catalog = readJsonFile(path.join(root, 'library/index.json'), { characters: [] });
        if (!catalog.characters.some((c: any) => c.id === id)) return jsonResponse({ error: '角色未被索引。' }, 404);
        let scope: string;
        try { scope = collectionScope(payload?.scope); } catch (error: any) { return jsonResponse({ error: error.message }, 400); }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }
        const initial = {
          state: 'running', phase: scope, scope, roles: [id], targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
        };
        writeJsonFile(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: [id], scope, retryMissing: payload.retryMissing === true, fetchResource });
          } catch (error: any) {
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', error: error?.message || String(error), finished: new Date().toISOString() });
          } finally {
            release();
          }
        }).catch(error => console.error(error?.message || error));
        return jsonResponse(initial, 202);
      }
      return jsonResponse({ error: '接口不存在。' }, 404);
    },
  };
}

export function createDiscoveryService({ root, origin }: any) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源。' }, 409); }
      const state: any = { state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [], targets: 0, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid };
      const save = (patch: any) => { Object.assign(state, patch); writeJsonFile(statusPath(root), state); };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalog(root, undefined, { progress: msg => save({ message: msg }) });
          save({
            state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories,
            failed: 0, stats: result.stats, finished: new Date().toISOString(),
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release();
        }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(initial, 202);
    },
  };
}
