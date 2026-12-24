import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { readCatalog, syncCatalog } from './catalog.ts';
import { collectCharacter } from './collect.ts';
import { extract as extractLibrary } from './extract.ts';
import { fetchManifest, readJson, VALID_SCOPES } from './source.ts';

function canonicalRoleId(value: unknown) {
  const text = String(value ?? '').trim();
  if (/^(main|event|other|op|tutorial)$/.test(text)) return text;
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? String(number) : null;
}

function parseCollectionScope(value: unknown) {
  const scope = String(value ?? 'all');
  if (!(VALID_SCOPES as readonly string[]).includes(scope)) throw new Error('资源范围无效。');
  return scope;
}

function statusPath(root: string) { return path.join(root, 'state/escalationheroines-status.json'); }
function writeStatus(root: string, data: unknown) { writeAtomicFileSync(statusPath(root), JSON.stringify(data)); }

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

function createService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson(statusPath(root), null);
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
          state.state = 'interrupted';
          state.error = state.error || '上次任务被中断，请重新开始。';
        }
        return jsonResponse(state);
      }
      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any;
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const id = canonicalRoleId(payload?.id);
        if (!id) return jsonResponse({ error: '角色编号有误。' }, 400);
        let scope: string;
        try { scope = parseCollectionScope(payload?.scope); } catch (error: any) { return jsonResponse({ error: error.message }, 400); }
        let catalog: any;
        try { catalog = readCatalog(root); } catch (error: any) { return jsonResponse({ error: error.message }, 409); }
        if (!catalog.characters.some((character: any) => character.id === id)) return jsonResponse({ error: '角色未被索引。' }, 404);
        let release: () => void;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: 'escalationheroines 资源正在处理，请等当前任务完成。' }, 409); }
        const initial: any = {
          state: 'running', phase: 'prepare', scope, roles: [id], characterId: id,
          targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [],
          started: new Date().toISOString(), pid: process.pid
        };
        try { writeStatus(root, initial); }
        catch (error) { release(); throw error; }
        Promise.resolve().then(async () => {
          const save = (patch: any) => {
            Object.assign(initial, patch);
            writeStatus(root, initial);
          };
          try {
            const manifest = await fetchManifest(root, fetchResource);
            const result = await collectCharacter({
              root, characterId: id, scope, manifest, catalog, fetchResource,
              onProgress: (state: any) => save(state)
            });
            save({ ...result, state: 'running', phase: 'indexing' });
            const index = await extractLibrary(root, (progress: any) => save({ ...progress, state: 'running' }));
            const failed = Number(result.failed || 0);
            save({
              ...result, state: failed ? 'partial' : 'ready', phase: 'done',
              stats: index.stats,
              error: failed ? (result.errors?.[0]?.error || '部分资源下载失败。') : undefined,
              finished: new Date().toISOString()
            });
          } catch (error: any) {
            const message = error?.message || String(error);
            save({
              state: 'failed', phase: 'failed', error: message,
              errors: [{ error: message }], finished: new Date().toISOString()
            });
          } finally {
            release();
          }
        }).catch(error => console.error(error.message));
        return jsonResponse(initial, 202);
      }
      return jsonResponse({ error: '接口不存在。' }, 404);
    }
  };
}

function createDiscoveryService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      try { await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
      let release: () => void;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等任务完成后再更新目录。' }, 409); }
      const state: any = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'version', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [],
        started: new Date().toISOString(), pid: process.pid
      };
      const save = (patch: any) => {
        Object.assign(state, patch);
        writeStatus(root, state);
      };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const indexFile = path.join(root, 'library/index.json');
          const before = readJson(indexFile, { characters: [] });
          const known = new Set<string>((before.characters || []).map((character: any) => character.id));
          const catalog = await syncCatalog(root, fetchResource, (patch: any) => save({ ...patch, state: 'running' }), { forceManifest: true });
          const extracted = await extractLibrary(root, (progress: any) => save({ ...progress, state: 'running' }));
          const library = readJson(indexFile, { characters: [] });
          const addedIds = (library.characters || [])
            .filter((character: any) => !known.has(character.id))
            .map((character: any) => character.id);
          const issues = Array.isArray(extracted?.issues) ? extracted.issues : [];
          save({
            state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done', roles: [],
            targets: catalog.characters.length, checked: catalog.characters.length,
            failed: 0, errors: [], addedIds, added: addedIds.length, missingIds: [],
            warnings: issues.slice(0, 3).map((item: any) => `${item.resource || ''}: ${item.error || ''}`),
            stats: extracted.stats, finished: new Date().toISOString()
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
      return jsonResponse(initial, 202);
    }
  };
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const index = await extractLibrary(root, progress || (() => {}));
  return { state: 'ready', stats: index.stats, issues: index.issues || [] };
}

export { createService, createDiscoveryService, extract };
