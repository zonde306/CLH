import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { readJson, writeJson, validRoleId, STATUS_FILE } from './resources.ts';
import { readCatalog } from './catalog.ts';
import { collect, collectionScope } from './collect.ts';
import { extract as extractLibrary } from './extract.ts';

function createService({ root, origin, fetchResource }: any) {
  const file = path.join(root, STATUS_FILE);
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson(file);
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) state.state = 'interrupted';
        return json(state);
      }
      if (!['/api/collect', '/api/discover'].includes(url.pathname) || request.method !== 'POST') return json({ error: '接口不存在。' }, 404);
      let payload: any, scope: string;
      try {
        payload = await request.json();
        scope = url.pathname.endsWith('/discover') ? 'catalog' : collectionScope(payload?.scope);
      } catch { return json({ error: '下载请求格式有误。' }, 400); }
      const catalog = readCatalog(root);
      if (scope !== 'catalog' && (!validRoleId(payload?.id) || !catalog.characters.some((c: any) => c.id === payload.id))) {
        return json({ error: '角色未被索引。' }, 404);
      }
      if (scope === 'catalog' && payload?.ids?.trim()) return json({ error: '本游戏按完整资源目录更新，请将编号框留空。' }, 400);
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); }
      catch { return json({ error: '魔物娘TDX 资源正在处理。' }, 409); }
      const initial = { state: 'running', scope, roles: scope === 'catalog' ? [] : [payload.id], pid: process.pid, started: new Date().toISOString() };
      try { writeJson(file, initial); }
      catch (error) { release(); throw error; }
      Promise.resolve().then(() => collect(root, { roles: initial.roles, scope, fetchResource }))
        .catch(error => writeJson(file, { ...initial, state: 'failed', error: error.message, finished: new Date().toISOString() }))
        .finally(release);
      return json(initial, 202);
    }
  };
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const index = await extractLibrary(root, progress);
  return { state: 'ready', stats: index.stats };
}

export { createService, createService as createDiscoveryService, extract };
