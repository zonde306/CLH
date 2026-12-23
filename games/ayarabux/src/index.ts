import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { canonicalId, collectionScope, readCatalog } from './catalog.ts';
import { collect } from './collect.ts';
import { syncCatalog } from './catalog-sync.ts';
import { extract as extractLibrary } from './extract.ts';
import { readJson } from './source.ts';

function statusPath(root: string) { return path.join(root, 'state/ayarabux-status.json'); }

function createService({ root, origin, fetchResource }: any) {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson(statusPath(root), null);
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) state.state = 'interrupted';
        return json(state);
      }
      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any;
        try { payload = await request.json(); } catch { return json({ error: '请求格式有误。' }, 400); }
        const catalog = readCatalog(root);
        const id = canonicalId(payload?.id);
        if (!id) return json({ error: '角色编号有误。' }, 400);
        let scope: string;
        try { scope = collectionScope(payload?.scope); } catch (error: any) { return json({ error: error.message }, 400); }
        if (!catalog.characters.some((character: any) => character.id === id)) return json({ error: '角色未被索引。' }, 404);
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return json({ error: 'ayarabux 资源正在处理，请等当前任务完成。' }, 409); }
        const initial = {
          state: 'running', phase: 'prepare', scope, roles: [id], targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [],
          started: new Date().toISOString(), pid: process.pid
        };
        try { writeAtomicFileSync(statusPath(root), JSON.stringify(initial)); }
        catch (error) { release(); throw error; }
        Promise.resolve().then(async () => {
          try {
            await collect(root, {
              roles: [id], scope, retryMissing: payload.retryMissing === true, fetchResource,
              onProgress: (state: any) => writeAtomicFileSync(statusPath(root), JSON.stringify(state))
            });
          } catch (error: any) {
            writeJsonStatus(root, { ...initial, state: 'failed', error: error.message || String(error), finished: new Date().toISOString() });
          } finally {
            release();
          }
        }).catch(error => console.error(error.message));
        return json(initial, 202);
      }
      return json({ error: '接口不存在。' }, 404);
    }
  };
}

function writeJsonStatus(root: string, data: any) {
  writeAtomicFileSync(statusPath(root), JSON.stringify(data));
}

function createDiscoveryService({ root, origin, fetchResource }: any) {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return json({ error: '请求方式有误。' }, 405);
      try { await request.json(); } catch { return json({ error: '请求格式有误。' }, 400); }
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); } catch { return json({ error: '当前游戏正在处理资源，请等任务完成后再更新目录。' }, 409); }
      const state: any = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'version', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [],
        started: new Date().toISOString(), pid: process.pid
      };
      const save = (patch: any) => {
        Object.assign(state, patch);
        writeAtomicFileSync(statusPath(root), JSON.stringify(state));
      };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const indexFile = path.join(root, 'library/index.json');
          const before = readJson(indexFile, { characters: [] });
          const known = new Set<string>((before.characters || []).map((character: any) => character.id));
          const result = await syncCatalog(root, {
            fetchResource,
            onProgress: (patch: any) => save({ ...patch, state: 'running' })
          });
          const extracted = await extractLibrary(root, (progress: any) => save({ ...progress, state: 'running' }));
          const library = readJson(indexFile, { characters: [] });
          const addedIds = (library.characters || [])
            .filter((character: any) => !known.has(character.id))
            .map((character: any) => character.id);
          const issues = Array.isArray(extracted?.issues) ? extracted.issues : [];
          save({
            state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done', roles: [],
            targets: (result.catalog?.characters || []).length,
            checked: (result.catalog?.characters || []).length,
            failed: 0, errors: [],
            addedIds, added: addedIds.length, missingIds: [],
            warnings: issues.slice(0, 3).map((item: any) => `${item.resource || ''}: ${item.error || ''}`),
            stats: extracted?.stats || { characters: (result.catalog?.characters || []).length },
            finished: new Date().toISOString()
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({
            state: 'failed', type: 'catalog', scope: 'catalog', phase: 'failed',
            error: message, errors: [{ error: message }], finished: new Date().toISOString()
          });
        } finally {
          release();
        }
      }).catch(error => console.error(error.message));
      return json(initial, 202);
    }
  };
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const index = await extractLibrary(root, progress || (() => {}));
  return { state: 'ready', stats: index.stats, issues: index.issues || [] };
}

export { createService, createDiscoveryService, extract };
