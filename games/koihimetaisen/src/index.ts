import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { readCatalog, syncCatalog, writeCatalog } from './catalog.ts';
import { collectCharacter } from './collect.ts';
import { extractLibrary } from './extract.ts';
import { loadIndex, readJson, VALID_SCOPES } from './source.ts';

function canonicalRoleId(value: unknown): string | null {
  const text = String(value ?? '').trim();
  if (text === 'main') return '0000';
  if (text === 'event') return '0001';
  if (text === 'card') return '0002';
  return /^\d{4}$/.test(text) ? text : null;
}

function statusPath(root: string) { return path.join(root, 'state/koihimetaisen-status.json'); }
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
        const scope = String(payload?.scope ?? 'all');
        if (!(VALID_SCOPES as readonly string[]).includes(scope)) return jsonResponse({ error: '资源范围无效。' }, 400);

        let release: () => void;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '恋姫†大戦资源正在处理，请等当前任务完成。' }, 409); }
        const initial: any = {
          state: 'running', phase: 'version', scope, roles: [id], characterId: id,
          targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [],
          started: new Date().toISOString(), pid: process.pid
        };
        try { writeStatus(root, initial); }
        catch (error) { release(); throw error; }

        Promise.resolve().then(async () => {
          const save = (patch: any) => { Object.assign(initial, patch); writeStatus(root, initial); };
          try {
            let catalog: any;
            try { catalog = readCatalog(root); }
            catch { catalog = await syncCatalog(root, fetchResource, p => save({ ...p, state: 'running' })); }
            if (!catalog.characters.some((c: any) => c.id === id)) throw new Error('角色未被索引，请先更新目录。');
            const index = await loadIndex(root, fetchResource);
            const result = await collectCharacter({
              root, characterId: id, scope, catalog, index, fetchResource,
              onProgress: (state: any) => save({ ...state, state: 'running' })
            });
            save({ state: 'running', phase: 'extracting' });
            const libraryIndex = await extractLibrary(root, p => save({ ...p, state: 'running' }));
            // Update story titles/flags in catalog metadata where enriched.
            writeCatalog(root, { ...catalog, updatedAt: new Date().toISOString() });
            const failed = Number(result.failed || 0);
            save({
              state: failed ? 'partial' : 'ready', phase: 'done',
              stats: libraryIndex.stats,
              error: failed ? (result.errors?.[0]?.error || '部分资源下载失败。') : undefined,
              finished: new Date().toISOString()
            });
          } catch (error: any) {
            const message = error?.message || String(error);
            save({ state: 'failed', phase: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
          } finally {
            release();
          }
        }).catch(error => console.error(error?.message || error));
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
      const save = (patch: any) => { Object.assign(state, patch); writeStatus(root, state); };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };

      Promise.resolve().then(async () => {
        try {
          const indexFile = path.join(root, 'library/index.json');
          const before = readJson(indexFile, { characters: [] });
          const known = new Set<string>((before.characters || []).map((c: any) => String(c.id)));
          const catalog = await syncCatalog(root, fetchResource, patch => save({ ...patch, state: 'running' }), { force: true });
          const extracted = await extractLibrary(root, patch => save({ ...patch, state: 'running' }));
          const addedIds = (extracted.characters || []).map((c: any) => String(c.id)).filter((cid: string) => !known.has(cid));
          save({
            state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done',
            targets: catalog.characters.length, checked: catalog.characters.length,
            failed: 0, errors: [], addedIds, added: addedIds.length, missingIds: [],
            stats: extracted.stats, finished: new Date().toISOString()
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', type: 'catalog', scope: 'catalog', phase: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release();
        }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(initial, 202);
    }
  };
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const index = extractLibrary(root, (progress || (() => {})) as (state: any) => void);
  return { state: 'ready', stats: index.stats, issues: index.issues || [] };
}

export { createService, createDiscoveryService, extract };
