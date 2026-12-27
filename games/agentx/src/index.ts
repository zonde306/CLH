import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';
import { collectionScope, syncCatalog } from './catalog.ts';
import { canonicalId } from './story.ts';
import { collect, statusPath } from './collect.ts';
import { copyViewerMetadata, resolveMedia, SUPPORTED_MEDIA_KINDS, type MediaKind } from './media.ts';
import { readJson, writeFileAtomic, writeJson } from './source.ts';
import { closeUnityWorkers } from './unity.ts';

export { buildSeedFiles, syncCatalog, writeSeedArchive } from './catalog.ts';
export { closeUnityWorkers };

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function readStatus(root: string): Record<string, unknown> {
  const st = readJson<Record<string, unknown> | null>(statusPath(root), null);
  if (st && st.state === 'running') {
    const pid = Number(st.pid || 0);
    const packLockBusy = busy(path.join(root, 'state', 'pack.lock'));
    let alive = false;
    if (pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    }
    if (!alive && !packLockBusy) {
      st.state = 'interrupted';
      writeJson(statusPath(root), st);
    }
  }
  return st || { state: 'idle' };
}

function normalizeIds(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  let raw: unknown[] = ['main'];
  if (body.id !== undefined) raw = [body.id];
  if (Array.isArray(body.ids)) raw = body.ids;
  for (const item of raw) {
    const cid = canonicalId(item);
    if (cid && !out.includes(cid)) out.push(cid);
  }
  return out;
}

export function createService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root));
      }

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!SUPPORTED_MEDIA_KINDS.includes(kind as MediaKind)) {
          return jsonResponse({ error: `不支持的资源类型：${kind}` }, 400);
        }
        try {
          const result = await resolveMedia(root, kind as MediaKind, u);
          return jsonResponse(result, 200);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const status = /未找到|无效|尚未生成/.test(msg) ? 404 : 502;
          return jsonResponse({ error: msg }, status);
        }
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try { body = (await request.json()) as Record<string, unknown>; } catch { return jsonResponse({ error: '请求格式有误' }, 400); }
        const ids = normalizeIds(body);
        if (!ids.length) return jsonResponse({ error: '角色 ID 无效' }, 400);
        let scope: string;
        try { scope = collectionScope(body.scope); } catch (e) { return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400); }
        let release: (() => void) | null = null;
        try { release = acquirePackLock(root); } catch (e) {
          return jsonResponse({ error: `其它任务正在运行：${e instanceof Error ? e.message : String(e)}` }, 409);
        }
        const started = new Date().toISOString();
        writeJson(statusPath(root), {
          state: 'running', scope, roles: ids, phase: 'catalog', targets: 0, checked: 0, failed: 0,
          errors: [], started, pid: process.pid,
        });
        runCollectJob(root, ids, scope, release).catch(err => console.error('[agentx] collect error', err));
        return jsonResponse({ state: 'running', scope, roles: ids, started }, 202);
      }

      return null;
    },
  };
}

async function runCollectJob(root: string, ids: string[], scope: string, release: () => void): Promise<void> {
  try {
    await collect(root, { roles: ids, scope });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const st = readJson<Record<string, unknown>>(statusPath(root), {});
    writeJson(statusPath(root), {
      ...st, state: 'failed', error: message, errors: [{ item: 'collect', error: message }], finished: new Date().toISOString(),
    });
  } finally {
    try { release(); } catch { /* ignore */ }
  }
}

export function createDiscoveryService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误' }, 405);
      let release: (() => void) | null = null;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '已有任务正在运行' }, 409); }
      const state: Record<string, unknown> = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: Record<string, unknown>) => { Object.assign(state, patch); writeJson(statusPath(root), state); };
      save({});
      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalog(root, undefined, {
            force: true,
            progress: msg => save({ phase: 'catalog', message: msg }),
          });
          save({
            state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories,
            failed: 0, stats: result.stats, finished: new Date().toISOString(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release?.();
        }
      }).catch(err => console.error('[agentx] discover error', err));
      return jsonResponse(state, 202);
    },
  };
}

export function initializeData(root: string): void {
  const seedPath = path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
  const indexPath = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexPath) && fs.existsSync(seedPath)) {
    const payload = JSON.parse(gunzipSync(fs.readFileSync(seedPath)).toString('utf8')) as { files?: Record<string, unknown> };
    for (const [rel, content] of Object.entries(payload.files || {})) {
      if (!/^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/.test(rel)) continue;
      const dest = path.join(root, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) writeJson(dest, content);
    }
    const project = path.join(root, 'project.json');
    try { writeFileAtomic(project, JSON.stringify({ version: 1, id: 'agentx', adapter: 'agentx', name: 'AgentX' })); } catch { /* ignore */ }
  }
  copyViewerMetadata(root);
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  const indexPath = path.join(root, 'library', 'index.json');
  try {
    const result = await syncCatalog(root, undefined, {
      force: false,
      progress: msg => progress?.({ phase: 'scripts', message: msg }),
    });
    return { state: 'ready', stats: result.stats, issues: [] as string[] };
  } catch (error) {
    if (fs.existsSync(indexPath)) {
      const index = readJson<{ stats?: Record<string, number> }>(indexPath, {});
      return { state: 'ready', stats: index.stats || {}, issues: [`在线同步失败，使用本地已有目录：${error instanceof Error ? error.message : String(error)}`] };
    }
    throw error;
  }
}

const adapter: GameAdapter = {
  createService,
  createDiscoveryService,
  extract,
  initializeData,
};

export default adapter;
