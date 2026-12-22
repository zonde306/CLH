'use strict';
const path = require('node:path');
const { acquirePackLock } = require('../../../app/projects.ts');
const { busy } = require('../../../app/download-lock.ts');
const { readJson, writeJson, readCatalog, canonicalId, collectionScope } = require('./catalog.ts');
const { collect } = require('./collect.ts');
const { extract: extractLibrary } = require('./extract.ts');

function createService({ root, origin, fetchResource }: any) {
  const file = path.join(root, 'state/miss-midnight-status.json');
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson(file, null);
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
        try { scope = collectionScope(payload?.scope); } catch (error) { return json({ error: error.message }, 400); }
        if (!catalog.characters.some(character => character.id === id)) return json({ error: '角色未被索引。' }, 404);
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return json({ error: '午夜少女R 资源正在处理，请等当前任务完成。' }, 409); }
        const initial = {
          state: 'running', phase: scope, scope, roles: [id], targets: 0,
          checked: 0, saved: 0, skipped: 0, failed: 0, unavailable: 0, errors: [],
          started: new Date().toISOString(), pid: process.pid
        };
        try { writeJson(file, initial); } catch (error) { release(); throw error; }
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: [id], scope, retryMissing: payload.retryMissing === true, fetchResource });
          } catch (error) {
            writeJson(file, { ...initial, state: 'failed', error: error.message, finished: new Date().toISOString() });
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

async function extract(root: string, progress?: (state: unknown) => void) {
  const index = await extractLibrary(root, progress);
  return { state: 'ready', stats: index.stats };
}

export { createService, extract };
