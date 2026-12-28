import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { initializeGameData } from '../../../app/initialize.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { collectResources, fetchFullCatalog, readCatalog, saveCatalog } from './collect.ts';
import { VALID_SCOPES, apiPost, readJson } from './source.ts';
import { parseSessionInput } from './session.ts';
import { extractLibrary } from './extract.ts';

function statusPath(root: string) { return path.join(root, 'state/jyogakuen-status.json'); }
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
        const scope = String(payload?.scope || 'all');
        if (!(VALID_SCOPES as readonly string[]).includes(scope)) return jsonResponse({ error: '资源范围无效。' }, 400);
        const id = payload?.id ? String(payload.id).trim() : '';
        const ids = payload?.ids ? String(payload.ids).trim() : '';
        if (!id && !ids && payload?.all !== true) return jsonResponse({ error: '缺少角色编号。' }, 400);

        let release: () => void;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等当前任务完成。' }, 409); }
        const initial = {
          state: 'running', scope, phase: 'stories', roles: id ? [id] : [],
          targets: 0, checked: 0, saved: 0, failed: 0, errors: [] as { error: string }[],
          started: new Date().toISOString(), pid: process.pid
        };
        writeStatus(root, initial);
        Promise.resolve().then(async () => {
          const state = { ...initial };
          const save = (patch: any) => { Object.assign(state, patch); writeStatus(root, state); };
          try {
            let catalog = readCatalog(root);
            if (!Array.isArray(catalog.stories) || !catalog.stories.length) throw new Error('剧情目录为空，请先使用「更新目录」同步目录（需会话参数）。');
            const session = parseSessionInput(payload?.sessionJson || { userId: payload?.userId, token: payload?.token });
            if (session && payload?.refreshCatalog) {
              save({ phase: 'catalog' });
              const fresh = await fetchFullCatalog(fetchResource, session, { root, knownCatalog: catalog, onProgress: (patch: any) => save({ ...patch, state: 'running' }) });
              catalog = { ...catalog, characters: fresh.characters, stories: fresh.stories, updatedAt: new Date().toISOString() };
              saveCatalog(root, catalog);
            }
            const result = await collectResources({
              root, catalog, fetchResource,
              charaIds: id ? [id] : undefined,
              ids: ids || undefined,
              scope,
              onProgress: (patch: any) => save({ ...patch, state: 'running', roles: id ? [id] : state.roles })
            });
            save({ phase: 'extracting' });
            const extracted = await extractLibrary(root, (patch: any) => save({ ...patch, state: 'running' }));
            const failed = Number(result.failed || 0);
            save({
              state: failed ? 'partial' : 'ready', phase: 'done', stats: extracted.stats,
              error: failed ? `${failed} 项资源下载失败（已跳过，可稍后重试补齐）。` : undefined,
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
      let payload: any = {};
      try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }

      const session = parseSessionInput({
        userId: payload.userId || payload.session?.userId || '',
        token: payload.token || payload.session?.token || ''
      }) || parseSessionInput(payload.sessionJson || payload.ids || '');
      if (!session) {
        return jsonResponse({ error: '请提供有效的会话参数（user_id 与 login_token）。可点击对话框中的「复制控制台代码」在已登录游戏页提取。' }, 400);
      }

      try {
        const uid = encodeURIComponent(String(session.userId));
        await apiPost(fetchResource, session, `album/card/${uid}/`, { page: 1, get_flag: '', attribute: '', selector: '' });
      } catch (error: any) {
        return jsonResponse({ error: `会话参数验证未通过：${error?.message || error}` }, 400);
      }

      let release: () => void;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等当前任务完成后再更新目录。' }, 409); }
      const state: any = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [] as { error: string }[],
        started: new Date().toISOString(), pid: process.pid
      };
      writeStatus(root, state);

      Promise.resolve().then(async () => {
        const save = (patch: any) => { Object.assign(state, patch); writeStatus(root, state); };
        try {
          const before = readCatalog(root);
          const knownIds = new Set<string>((before.characters || []).map((c: any) => String(c.id)));
          const knownStories = new Set<string>((before.stories || []).map((s: any) => String(s.id)));
          const fresh = await fetchFullCatalog(fetchResource, session, { root, knownCatalog: before, onProgress: (patch: any) => save({ ...patch, state: 'running' }) });
          saveCatalog(root, fresh.catalog);
          save({ phase: 'extracting' });
          const extracted = await extractLibrary(root, (patch: any) => save({ ...patch, state: 'running' }));
          const addedIds = (extracted.characters || []).map((c: any) => String(c.id)).filter((cid: string) => !knownIds.has(cid));
          const newStories = (extracted.stories || []).filter((s: any) => !knownStories.has(String(s.id))).length;
          save({
            state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done',
            targets: fresh.catalog.characters.length, checked: fresh.catalog.characters.length,
            failed: 0, errors: [], addedIds, added: addedIds.length,
            newStories, warnings: fresh.warnings || [], missingIds: [],
            stats: extracted.stats, finished: new Date().toISOString()
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', type: 'catalog', scope: 'catalog', phase: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release();
        }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse({ ...state }, 202);
    }
  };
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const cb = progress || (() => {});
  const index = await extractLibrary(root, cb);
  return { state: 'ready', stats: index.stats, issues: index.issues || [] };
}

function initializeData(root: string) {
  const gameRoot = path.resolve(__dirname, '..');
  const meta = readJson(path.join(gameRoot, 'game.json'), { id: 'jyogakuen', name: '巨乳学園〜おっぱい狩り〜', label: '巨乳学園' });
  fs.mkdirSync(root, { recursive: true });
  initializeGameData({
    id: meta.id, name: meta.name, label: meta.label, root: gameRoot, revision: '', stylesheet: fs.existsSync(path.join(gameRoot, 'viewer/styles.css'))
  }, root);
}

export { createService, createDiscoveryService, extract, initializeData };
