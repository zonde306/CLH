import fs from 'node:fs';
import path from 'node:path';
import { MediaSource } from './source.ts';
import { COLLECT_SCOPES, collectCharacterPack, statusPath } from './collect.ts';
import { defaultImportDir, importScenesWithUrls, importUploadedFiles, importStatus } from './import-scenes.ts';
import { ensureStoryFiles, readJson } from './stories.ts';
import { refreshCatalogFromCdn } from './catalog-sync.ts';
import { acquirePackLock } from '../../../app/projects.ts';
import type { GameService, ServiceOptions } from '../../../app/module.ts';

function json(data: unknown, status = 200, cacheSeconds = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
    },
  });
}

function packLockHeld(root: string): boolean {
  const lockFile = path.join(root, 'state', 'pack.lock');
  if (!fs.existsSync(lockFile)) {
    return false;
  }
  try {
    const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (typeof info?.pid === 'number' && info.pid !== process.pid) {
      try {
        process.kill(info.pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export async function extract(root: string, progress?: (state: unknown) => void) {
  const indexFile = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexFile)) {
    throw new Error('索引文件不存在，请确认种子已初始化或使用「同步最新目录」。');
  }
  progress?.({ phase: 'stories', checked: 0, targets: 1 });
  const res = ensureStoryFiles(root, { force: false });
  progress?.({ phase: 'done', checked: 1, targets: 1 });
  return { state: 'ready', stats: res, issues: [] as string[] };
}

const initializedRoots = new Set<string>();

export function initializeData(root: string) {
  if (initializedRoots.has(root)) return;
  if (fs.existsSync(path.join(root, 'metadata', 'catalog.json'))) {
    ensureStoryFiles(root, { force: false });
  }
  const dropDir = defaultImportDir(root);
  fs.mkdirSync(dropDir, { recursive: true });
  initializedRoots.add(root);
}

export function createService({ root, origin, fetchResource }: ServiceOptions): GameService {
  const source = new MediaSource(root, fetchResource);

  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;
      if (!url.pathname.startsWith('/api/')) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const result = await source.resolveRequest(url.searchParams);
        return json(result.body, result.status, result.status === 200 ? 3600 : 0);
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson<Record<string, unknown> | null>(statusPath(root), null);
        if (state && state.state === 'running' && !packLockHeld(root)) {
          state.state = 'interrupted';
        }
        return json(state);
      }

      if (url.pathname === '/api/import-scenes') {
        if (request.method === 'GET') return json(importStatus(root));
        if (request.method !== 'POST') return json({ error: '请求方式有误。' }, 405);
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = await request.json();
          if (isRecord(parsed)) body = parsed;
        } catch {
          /* empty body -> use default dir */
        }
        let release: (() => void) | undefined;
        try {
          release = acquirePackLock(root);
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : '资源正在处理中，请稍候' }, 409);
        }
        try {
          const uploads = Array.isArray(body.files) ? body.files.filter(isRecord) as Array<{ name: string; data: string }> : [];
          if (uploads.length) {
            const result = await importUploadedFiles(root, uploads, fetchResource);
            return json(result);
          }
          const inputPath = typeof body.path === 'string' ? body.path.slice(0, 1000) : '';
          const scanDefault = body.dir !== false;
          const result = await importScenesWithUrls(root, inputPath, scanDefault, fetchResource);
          return json(result);
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : String(e) }, 400);
        } finally {
          release?.();
        }
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: Record<string, unknown>;
        try {
          const parsed: unknown = await request.json();
          payload = isRecord(parsed) ? parsed : {};
        } catch {
          return json({ error: '请求格式有误。' }, 400);
        }
        const id = String(payload.id ?? '');
        const scope = String(payload.scope ?? 'all');
        if (!COLLECT_SCOPES.includes(scope as (typeof COLLECT_SCOPES)[number])) {
          return json({ error: `不支持的下载范围: ${scope}` }, 400);
        }
        const index = readJson<{ characters?: Array<{ id: string }> }>(path.join(root, 'library', 'index.json'), { characters: [] });
        if (!index?.characters?.some(c => c.id === id)) return json({ error: `角色不存在: ${id}` }, 404);
        let release: (() => void) | undefined;
        try {
          release = acquirePackLock(root);
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : '该游戏资源正在处理中，请等当前任务完成。' }, 409);
        }
        const initial = {
          state: 'running',
          phase: scope,
          scope,
          roles: [id],
          targets: 0,
          checked: 0,
          saved: 0,
          skipped: 0,
          failed: 0,
          errors: [] as unknown[],
          started: new Date().toISOString(),
          pid: process.pid,
        };
        Promise.resolve()
          .then(() => collectCharacterPack(root, source, { id, scope }))
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error('[tenkeiprdx collect]', message);
          })
          .finally(() => {
            release?.();
          });
        return json(initial, 202);
      }

      return json({ error: '接口不存在。' }, 404);
    },
  };
}

export function createDiscoveryService({ root, origin, fetchResource }: ServiceOptions): GameService {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return json({ error: '请求方式有误。' }, 405);
      let release: (() => void) | undefined;
      try {
        release = acquirePackLock(root);
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : '当前游戏正在处理资源。' }, 409);
      }
      const state: Record<string, unknown> = {
        state: 'running',
        type: 'catalog',
        scope: 'catalog',
        phase: 'catalog',
        roles: [],
        targets: 0,
        checked: 0,
        failed: 0,
        errors: [],
        message: '开始同步公开目录…',
        started: new Date().toISOString(),
        pid: process.pid,
      };
      const persist = () => fs.writeFileSync(statusPath(root), JSON.stringify(state, null, 2), 'utf8');
      fs.mkdirSync(path.dirname(statusPath(root)), { recursive: true });
      persist();
      const initial = { ...state };
      Promise.resolve()
        .then(() =>
          refreshCatalogFromCdn(root, fetchResource, msg => {
            state.message = msg;
            persist();
          }),
        )
        .then(res => {
          Object.assign(state, {
            state: 'ready',
            phase: 'done',
            checked: res.stats.stories,
            targets: res.stats.stories,
            stats: res.stats,
            message: `目录同步完成：${res.stats.stories} 篇剧本（${res.stats.playableStories} 篇可直接观看）`,
            finished: new Date().toISOString(),
          });
          persist();
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          Object.assign(state, {
            state: 'failed',
            error: message,
            errors: [{ error: message }],
            finished: new Date().toISOString(),
          });
          persist();
        })
        .finally(() => {
          release?.();
        });
      return json(initial, 202);
    },
  };
}
