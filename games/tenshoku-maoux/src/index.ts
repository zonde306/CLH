import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { readJson, writeJson } from './source.ts';
import { collectionScope, collect } from './collect.ts';
import { readCatalog, syncCatalog } from './catalog.ts';
import { extract as extractLibrary } from './extract.ts';

const STATUS_FILE = 'state/tenshoku-maoux-status.json';

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

function createService({ root, origin, fetchResource }: any) {
  const statusPath = path.join(root, STATUS_FILE);
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson(statusPath);
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) state.state = 'interrupted';
        return jsonResponse(state);
      }
      if (url.pathname !== '/api/collect' || request.method !== 'POST') return jsonResponse({ error: '接口不存在。' }, 404);
      let payload: any;
      try { payload = await request.json(); }
      catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
      const id = typeof payload?.id === 'string' && /^\d{1,6}$/.test(payload.id) ? payload.id : null;
      if (!id) return jsonResponse({ error: '角色编号有误。' }, 400);
      let scope: string;
      try { scope = collectionScope(payload?.scope); }
      catch (error: any) { return jsonResponse({ error: error.message }, 400); }
      let catalog: any;
      try { catalog = readCatalog(root); }
      catch (error: any) { return jsonResponse({ error: error.message }, 404); }
      if (!catalog.characters.some((character: any) => character.id === id)) {
        return jsonResponse({ error: '角色未被索引。' }, 404);
      }
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); }
      catch { return jsonResponse({ error: '転職魔王X 资源正在处理，请等当前任务完成。' }, 409); }
      const state: any = {
        state: 'running', type: 'collection', phase: 'prepare', scope, roles: [id],
        targets: 0, checked: 0, failed: 0, errors: [], added: 0, addedIds: [],
        started: new Date().toISOString(), pid: process.pid
      };
      const save = () => { try { writeJson(statusPath, state); } catch { /* Keep the job alive. */ } };
      try { save(); }
      catch (error) { release(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const result = await collect(root, {
            roles: [id], scope, fetchResource,
            onProgress: (patch: any) => {
              Object.assign(state, patch, { state: 'running', type: 'collection', scope, roles: [id] });
              save();
            }
          });
          const failed = Number(state.failed || 0) + (result.issues?.length || 0);
          Object.assign(state, {
            state: failed ? 'partial' : 'ready', type: 'collection', phase: 'done',
            scope, roles: [id], stats: result.library.stats,
            checked: result.checked ?? state.checked, targets: result.targets ?? state.targets,
            failed: result.failed ?? state.failed,
            errors: [...(state.errors || []), ...(result.issues || [])].slice(-50),
            finished: new Date().toISOString()
          });
          save();
        } catch (error: any) {
          Object.assign(state, {
            state: 'failed', type: 'collection', phase: 'failed',
            error: error?.message || String(error),
            errors: [...(state.errors || []), { resource: 'collection', error: error?.message || String(error) }].slice(-50),
            finished: new Date().toISOString()
          });
          save();
        } finally { release(); }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(initial, 202);
    }
  };
}

function createDiscoveryService({ root, origin, fetchResource }: any) {
  const statusPath = path.join(root, STATUS_FILE);
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      try { await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); }
      catch { return jsonResponse({ error: '当前游戏正在处理资源，请等任务完成后再更新目录。' }, 409); }
      const state: any = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'version', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [], added: 0, addedIds: [],
        started: new Date().toISOString(), pid: process.pid
      };
      const save = (patch: any = {}) => {
        Object.assign(state, patch);
        writeJson(statusPath, state);
      };
      try { save(); }
      catch (error) { release(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const before = readJson(path.join(root, 'library/index.json'), { characters: [] });
          const known = new Set<string>((before.characters || []).map((character: any) => character.id));
          const result = await syncCatalog(root, {
            fetchResource,
            onProgress: (patch: any) => save({ ...patch, state: 'running', type: 'catalog', scope: 'catalog', roles: [] })
          });
          const total = result.catalog.characters.length;
          save({ state: 'running', type: 'catalog', scope: 'catalog', phase: 'indexing', targets: total, checked: 0 });
          const library = await extractLibrary(root, (progress: any) => {
            save({ ...progress, state: 'running', type: 'catalog', scope: 'catalog', roles: [] });
          });
          const addedIds = (library.characters || []).filter((character: any) => !known.has(character.id)).map((character: any) => character.id);
          const issues = Array.isArray(library.issues) ? library.issues : [];
          save({
            state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done', roles: [],
            targets: total, checked: total, failed: 0, errors: [], added: addedIds.length, addedIds,
            missingIds: [], warnings: issues.slice(0, 3).map((item: any) => `${item.resource || ''}: ${item.error || ''}`),
            stats: library.stats, finished: new Date().toISOString()
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({
            state: 'failed', type: 'catalog', scope: 'catalog', phase: 'failed',
            error: message, errors: [{ resource: 'catalog', error: message }], finished: new Date().toISOString()
          });
        } finally { release(); }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(initial, 202);
    }
  };
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const library = await extractLibrary(root, progress || (() => {}));
  return { state: 'ready', stats: library.stats, issues: library.issues || [] };
}

export { createService, createDiscoveryService, extract };
