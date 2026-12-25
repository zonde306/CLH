import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { collectResources, VALID_SCOPES } from './collect.ts';
import { readCatalog, saveCatalog, extractLibrary } from './catalog.ts';
import { fetchFullCatalog } from './discovery.ts';
import { parseSessionInput, GAME_SITE_URL } from './session.ts';
import { ensureUrlMedia, resolveHarem, flushAssetMaps } from './harem.ts';
import { ensureKsStory } from './ks-story.ts';
import { readJson, localLibraryFile } from './source.ts';

function statusPath(root: string): string {
  return path.join(root, 'state/kamipror-status.json');
}

function writeStatus(root: string, data: unknown) {
  writeAtomicFileSync(statusPath(root), JSON.stringify(data));
}

function jsonResponse(data: unknown, status = 200): Response {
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
        const state = readJson(statusPath(root), { state: 'idle' });
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
          state.state = 'interrupted';
          state.error = state.error || '上次任务被中断，请重新开始。';
        }
        return jsonResponse(state);
      }

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const k = url.searchParams.get('k') || 'url';
        const u = url.searchParams.get('u') || '';
        if (!u) return jsonResponse({ error: '缺少资源参数 u。' }, 400);
        try {
          if (k === 'harem') {
            const desc = await resolveHarem(root, fetchResource, u);
            flushAssetMaps();
            return jsonResponse(desc);
          }
          if (k === 'ks') {
            const s = url.searchParams.get('s') || '';
            const catalog = readCatalog(root);
            const st = catalog.stories.find(x => x.id === s && x.kind === 'ks');
            if (!st || st.dir6 !== u) return jsonResponse({ error: '未找到对应剧本目录项。' }, 404);
            const result = await ensureKsStory(root, fetchResource, {
              id: st.id, title: st.title, scenarioId: st.scenarioId, dir6: st.dir6,
              character: st.character, characters: st.characters, isR18: st.isR18, file: st.file
            });
            void localLibraryFile;
            return jsonResponse({ file: result.file });
          }
          const rel = await ensureUrlMedia(root, fetchResource, u);
          if (!rel) return jsonResponse({ error: '资源下载失败或域名不在允许列表。', file: '' }, 404);
          flushAssetMaps();
          return jsonResponse({ file: rel });
        } catch (error: any) {
          return jsonResponse({ error: error?.message || String(error) }, 500);
        }
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any = {};
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const scope = String(payload?.scope || 'all');
        if (!(VALID_SCOPES as readonly string[]).includes(scope)) return jsonResponse({ error: '资源范围无效。' }, 400);

        const id = String(payload?.id || '').trim();
        const ids = String(payload?.ids || '').trim();
        const all = payload?.all === true || id === 'all';
        if (!id && !ids && !all) return jsonResponse({ error: '缺少角色编号。' }, 400);

        let release: () => void;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等当前任务完成。' }, 409); }

        let roleIds: string[] = ['all'];
        if (id) roleIds = [id];
        else if (ids) roleIds = ids.split(/[\s,，]+/);
        const initial: any = {
          state: 'running', scope, phase: 'stories',
          roles: roleIds,
          targets: 0, checked: 0, saved: 0, failed: 0, errors: [] as { error: string }[],
          started: new Date().toISOString(), pid: process.pid
        };
        writeStatus(root, initial);

        Promise.resolve().then(async () => {
          const state: any = { ...initial };
          const save = (patch: any) => { Object.assign(state, patch); writeStatus(root, state); };
          try {
            const result = await collectResources({
              root, fetchResource, scope,
              charaIds: id && id !== 'all' ? [id] : undefined,
              ids: ids || undefined,
              all,
              onProgress: (patch: any) => save({ ...patch, state: 'running' })
            });
            save({ phase: 'extracting' });
            const index = extractLibrary(root);
            const failed = Number(result.failed || 0);
            save({
              state: failed ? 'partial' : 'ready', phase: 'done', saved: result.saved, failed,
              stats: index.stats, roles: result.roles,
              errors: result.errors.slice(0, 5).map(error => ({ error })),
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

      const explicit = payload.sessionJson || payload.session || payload.ids || payload.token || payload.sessionId
        || (typeof payload === 'string' ? payload : null);
      let session = parseSessionInput(explicit || payload)
        || parseSessionInput({ sessionId: payload.sessionId, token: payload.token });
      const cacheFile = path.join(root, 'state/kamipror-session.json');
      if (!session) {
        const cached = readJson(cacheFile, null);
        session = parseSessionInput(cached?.sessionId || '');
      }
      if (!session) {
        return jsonResponse({
          error: '请提供有效的会话参数（X-KH-Session / sessionId）。可点击对话框中的「复制控制台代码」在已登录游戏页执行后粘贴结果。'
        }, 400);
      }

      // Verify session token before starting long background discovery.
      try {
        const probe = await fetchResource('https://r.kamihimeproject.net/v1/characters/1', {
          headers: { 'X-KH-Session': session.sessionId, 'KH-client-type': 'pc' },
          signal: AbortSignal.timeout(20000)
        });
        let code = 0;
        try {
          const body = await probe.json();
          code = Number(body?.errors?.[0]?.code || body?.code || 0);
        } catch { /* non-json body */ }
        if ([401, 403, 419, 440].includes(probe.status) || [40100, 40101, 20001, 44001].includes(code)) {
          return jsonResponse({ error: '会话参数验证未通过（已失效或被拒绝），请重新在游戏页 Console 的 r.kamihimeproject.net 框架上下文提取。' }, 400);
        }
        if (!probe.ok && probe.status !== 404) {
          return jsonResponse({ error: `会话验证请求返回异常状态（HTTP ${probe.status}），请确认本机能访问游戏服务器。` }, 400);
        }
      } catch (error: any) {
        return jsonResponse({ error: `会话验证请求失败：${error?.message || error}` }, 400);
      }
      try {
        writeAtomicFileSync(cacheFile, JSON.stringify({ sessionId: session.sessionId, savedAt: new Date().toISOString() }));
      } catch { /* non-fatal cache write */ }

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
          const before = readJson(path.join(root, 'library/index.json'), { characters: [], stories: [] });
          const knownIds = new Set<string>((before.characters || []).map((c: any) => String(c.id)));
          const knownStories = new Set<string>((before.stories || []).map((s: any) => String(s.id)));

          const fresh = await fetchFullCatalog(fetchResource, session, root, (patch: any) => save({ ...patch, state: 'running', type: 'catalog' }));
          const catalog = { version: 1 as const, game: 'kamipror' as const, updatedAt: fresh.updatedAt, characters: fresh.characters, stories: fresh.stories };
          saveCatalog(root, catalog);

          save({ phase: 'extracting' });
          const index = extractLibrary(root);
          const addedIds = (index.characters || []).map((c: any) => String(c.id)).filter(cid => !knownIds.has(cid));
          const newStories = (index.stories || []).filter((s: any) => !knownStories.has(String(s.id))).length;

          save({
            state: 'ready', type: 'catalog', scope: 'catalog', phase: 'done',
            targets: catalog.characters.length, checked: catalog.characters.length,
            failed: 0, errors: [], addedIds, added: addedIds.length, newStories,
            warnings: (fresh.warnings || []).slice(0, 10), missingIds: [],
            stats: index.stats, finished: new Date().toISOString()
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
  const index = extractLibrary(root, cb);
  return { state: 'ready', stats: index.stats, issues: [] as string[] };
}

export { createService, createDiscoveryService, extract, GAME_SITE_URL, readCatalog };
