import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchFullCatalog } from './catalog.ts';
import { collectResources, precacheScripts, readCatalog, saveCatalog, VALID_SCOPES } from './collect.ts';
import { extractLibrary } from './extract.ts';
import { CocosBundle } from './cocos.ts';
import { apiCall, fileExists, readJson } from './source.ts';
import { parseSessionInput } from './session.ts';

function statusPath(root: string) { return path.join(root, 'state/oenshinshix-status.json'); }
function namedServices() { return { createService, createDiscoveryService, extract, initializeData }; }
function writeStatus(root: string, data: unknown) { writeAtomicFileSync(statusPath(root), JSON.stringify(data)); }

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

export function initializeData(root: string): void {
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
  const indexFile = path.join(root, 'library/index.json');
  if (!fileExists(indexFile)) {
    writeAtomicFileSync(indexFile, JSON.stringify({
      version: 1, game: 'oenshinshix', updatedAt: new Date().toISOString(),
      characters: [], stories: [],
      stats: { characters: 0, stories: 0, downloadedStories: 0, completeStories: 0, portraits: 0, cg: 0 }
    }));
  }
  const catalogFile = path.join(root, 'metadata/catalog.json');
  const projectFile = path.join(root, 'project.json');
  if (!fileExists(projectFile)) {
    writeAtomicFileSync(projectFile, JSON.stringify({ version: 1, id: 'oenshinshix', adapter: 'oenshinshix', name: '戦国恋姫オンライン 奥宴新史' }, null, 2));
  }
  if (!fileExists(catalogFile)) {
    writeAtomicFileSync(catalogFile, JSON.stringify({
      version: 1, game: 'oenshinshix', updatedAt: '', bundleVer: '',
      characters: [], stories: [], stats: { units: 0, scriptsInBundle: 0, stories: 0 }
    }));
  }
}

async function runExtract(root: string, onProgress: (patch: Record<string, unknown>) => void = () => {}) {
  const result = await extractLibrary(root, onProgress);
  return result.stats;
}

export function extract(root: string, onProgress?: (patch: Record<string, unknown>) => void) {
  return runExtract(root, onProgress);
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
        if (!id && !ids && payload?.all !== true) {
          // 从角色页点击「获取资源」总是带 id；图鉴全局入口若不带 id 视为全量任务（除 portraits 外全量媒体体积巨大，需显式 all:true）
          if (scope !== 'portraits') return jsonResponse({ error: '请先选择要下载的角色卡片或勾选全量拉取（大剧情包媒体量大，建议按角色分页下载）。' }, 400);
        }

        let release: () => void;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等当前任务完成。' }, 409); }
        const initial = {
          state: 'running', scope, phase: scope === 'portraits' ? 'portraits' : 'stories',
          roles: id ? [id] : [],
          targets: 0, checked: 0, saved: 0, failed: 0, errors: [] as { error: string }[],
          started: new Date().toISOString(), pid: process.pid
        };
        writeStatus(root, initial);
        Promise.resolve().then(async () => {
          const state: any = { ...initial };
          const save = (patch: any) => { Object.assign(state, patch); writeStatus(root, state); };
          try {
            initializeData(root);
            const catalog = readCatalog(root);
            if (!catalog || !catalog.characters.length) throw new Error('目录为空，请先点击「拉取新角色 / 更新目录」输入会话参数同步全量剧本目录。');
            await collectResources({
              root, catalog, fetchResource,
              charaIds: id ? [id] : undefined,
              ids: ids || undefined,
              scope,
              retryMissing: payload?.retryMissing === true,
              onProgress: (patch: any) => save({ ...patch, state: 'running', roles: id ? [id] : state.roles })
            });
            save({ phase: 'extracting' });
            const stats = await runExtract(root, patch => save({ ...patch, state: 'running' }));
            save({
              state: failedState(state) ? 'partial' : 'ready', phase: 'done', stats,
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

function failedState(state: any): boolean {
  return Number(state.failed || 0) > 0;
}

function createDiscoveryService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let payload: any = {};
      try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }

      const session = parseSessionInput(payload.sessionJson || payload.session || { accessToken: payload.accessToken, gameToken: payload.gameToken });
      if (!session) {
        return jsonResponse({ error: '请提供有效的会话参数（accessToken 与 gameToken 的 JSON）。可点击「复制提取代码」在已登录游戏页执行，结果会在游戏页面的悬浮弹窗中显示并支持一键复制。' }, 400);
      }
      const mutableSession = { ...session };

      try {
        await apiCall(fetchResource, mutableSession, '/api/book/getQuestList', {}, { timeoutMs: 45000, retries: 1 });
      } catch (error: any) {
        const raw = error?.message || String(error);
        const detail = /Undefined offset/i.test(raw)
          ? `${raw}（该服务端报错通常是 accessToken 缺少「:」分段或与其他 gameToken 混配所致，并非单纯过期）`
          : raw;
        return jsonResponse({ error: `会话参数验证未通过：${detail}。请刷新 CLH 后重新复制最新提取代码（弹窗显示绿色「已验证 Token / code 1000」后再复制），粘贴最新参数重试。` }, 400);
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
          const prevCatalog = readCatalog(root);
          const prevIds = new Set((prevCatalog?.characters || []).map((c: any) => String(c.id)));
          const prevStoryIds = new Set(((prevCatalog as any)?.stories || []).map((s: any) => String(s.id || s.file || s)));
          const catalog = await fetchFullCatalog(fetchResource, mutableSession, root, (patch: any) => save({ ...patch, state: 'running' }));
          const addedCount = catalog.characters.filter((c: any) => !prevIds.has(String(c.id))).length;
          const newStories = Array.isArray((catalog as any).stories)
            ? (catalog as any).stories.filter((st: any) => !prevStoryIds.has(String(st?.id || st?.file || st))).length
            : 0;
          saveCatalog(root, catalog);
          save({ phase: 'scripts', note: `已同步角色卡 ${catalog.characters.length} 张，开始缓存全部剧本 JSON` });

          // 默认全量缓存所有未锁/未解锁剧本 JSON（公开 CDN 直读，与账号进度无关）；仅当用户在 ids 中显式限定剧本时才缩小预缓存范围
          const idsFilter = String(payload.ids || '').split(/[\s,，;]+/).map((v: string) => v.trim()).filter(Boolean);
          const onlySpecified = idsFilter.length > 0;
          await precacheScripts(new CocosBundle(root, fetchResource), root, catalog, {
            ids: onlySpecified ? idsFilter : undefined,
            onProgress: (patch: any) => save({ ...patch, state: 'running' })
          });
          // precacheScripts 更新 stats 后重新保存目录
          saveCatalog(root, catalog);

          save({ phase: 'extracting' });
          const stats = await runExtract(root, patch => save({ ...patch, state: 'running' }));
          save({
            state: 'ready', phase: 'done', added: addedCount, newStories, stats, finished: new Date().toISOString(),
            note: `目录更新完成：角色/篇章卡 ${catalog.characters.length} 个，剧本 ${stats.stories} 篇（已缓存 ${stats.downloadedStories} 篇）`
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', phase: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release();
        }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(state, 202);
    }
  };
}

export { createService, createDiscoveryService };
export default namedServices();
