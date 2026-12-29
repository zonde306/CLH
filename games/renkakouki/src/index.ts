import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { GAME_ID, GAME_NAME, QUEUE_SCOPES, RESOLVE_KINDS } from './constants.ts';
import { collect, readJsonFile, resolveMedia, statusPath, syncCatalogData, writeJsonFile } from './media.ts';
import type { AnyMap } from './source.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { compileCatalog } from './catalog.ts';
export { createRemoteSource } from './source.ts';
export { collect, resolveMedia, syncCatalogData };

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

function seedPath(): string {
  return path.resolve(__dirname, '../seed/catalog.json.gz');
}

export function initializeData(root: string): void {
  const indexFile = path.join(root, 'library', 'index.json');
  const seed = seedPath();
  if (!fs.existsSync(indexFile) && fs.existsSync(seed)) {
    try {
      const payload = JSON.parse(gunzipSync(fs.readFileSync(seed), { maxOutputLength: 256 * 1024 ** 2 }).toString('utf8'));
      for (const [rel, data] of Object.entries(payload.files || {})) {
        if (!/^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/.test(rel)) continue;
        const target = path.join(root, rel);
        if (fs.existsSync(target)) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(data));
      }
    } catch (error) {
      console.error('[renkakouki] seed restore failed:', error instanceof Error ? error.message : error);
    }
  }
  const projectFile = path.join(root, 'project.json');
  if (!fs.existsSync(projectFile)) {
    writeJsonFile(projectFile, { version: 1, id: GAME_ID, adapter: GAME_ID, name: GAME_NAME, createdAt: new Date().toISOString() });
  }
}

export function createService({ root, origin, fetchResource }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) return jsonResponse({ error: '不支持的资源类型。' }, 400);
        try {
          const result = await resolveMedia(root, kind, u, fetchResource);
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
        const scope = String(payload.scope || 'all');
        if (!QUEUE_SCOPES.has(scope)) return jsonResponse({ error: `不支持的下载范围：${scope}` }, 400);
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }
        const initial: AnyMap = { state: 'running', phase: scope, scope, started: new Date().toISOString(), pid: process.pid };
        writeJsonFile(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            await collect(root, { scope, fetchResource });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', phase: 'done', error: message, finished: new Date().toISOString() });
          } finally {
            release?.();
          }
        }).catch(console.error);
        return jsonResponse(initial, 202);
      }

      if (url.pathname === '/api/sync' && request.method === 'POST') {
        try {
          const result = await syncCatalogData(root, fetchResource, undefined, { forceRefresh: true });
          return jsonResponse({ ok: true, stats: result.catalog.stats, version: result.version }, 200);
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      }

      return jsonResponse({ error: '接口不存在。' }, 404);
    },
  };
}

export function createDiscoveryService(options: ServiceOptions) {
  return createService(options);
}

export async function extract(root: string, progress: (state: unknown) => void): Promise<unknown> {
  const release = acquirePackLock(root);
  try {
    await syncCatalogData(root, undefined, s => progress(s));
    return await collect(root, { scope: 'all', onProgress: s => progress(s) });
  } finally {
    release();
  }
}

const adapter: GameAdapter = { createService, createDiscoveryService, extract, initializeData };
export default adapter;
