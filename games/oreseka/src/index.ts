import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';
import { statusPath } from './config.ts';
import { canonicalId, collectionScope, ensureStaticMedia, syncCatalog } from './catalog.ts';
import { collect } from './collect.ts';
import { SUPPORTED_MEDIA_KINDS, resolveMedia, type MediaKind } from './media.ts';
import { readJson, writeJsonAtomic } from './source.ts';
import { closeUnityWorkers } from './unity.ts';

export { buildOutputsFromData, canonicalId, collectionScope, syncCatalog } from './catalog.ts';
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
    if (!alive && !packLockBusy) st.state = 'interrupted';
  }
  return st || { state: 'idle' };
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
        if (!SUPPORTED_MEDIA_KINDS.includes(kind)) return jsonResponse({ error: `不支持的资源类型：${kind}` }, 400);
        try {
          const result = await resolveMedia(root, kind as MediaKind, u);
          return jsonResponse(result, 200);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const status = msg.includes('未找到') || msg.includes('无效') || msg.includes('尚未生成') || msg.includes('未识别') ? 404 : 502;
          return jsonResponse({ error: msg }, status);
        }
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let body: { id?: unknown; scope?: unknown };
        try { body = (await request.json()) as typeof body; } catch { return jsonResponse({ error: '请求格式有误' }, 400); }
        const id = canonicalId(body.id);
        if (!id) return jsonResponse({ error: '角色 ID 无效' }, 400);
        let scope: string;
        try { scope = collectionScope(body.scope); } catch (e) { return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400); }
        let release: (() => void) | null = null;
        try { release = acquirePackLock(root); } catch (e) {
          return jsonResponse({ error: `其它任务正在运行：${e instanceof Error ? e.message : String(e)}` }, 409);
        }
        const rel = release;
        const started = new Date().toISOString();
        const initial = { state: 'running', phase: 'starting', scope, roles: [id], targets: 1, checked: 0, saved: 0, failed: 0, errors: [], started, pid: process.pid };
        try { writeJsonAtomic(statusPath(root), initial); } catch { /* best effort */ }
        Promise.resolve().then(() => collect(root, { roles: [id], scope })).then(result => {
          const st = readJson<Record<string, unknown>>(statusPath(root), {});
          writeJsonAtomic(statusPath(root), { ...st, ...result, phase: 'done' });
        }).catch(error => {
          console.error('[oreseka] collect error', error);
          writeJsonAtomic(statusPath(root), { ...initial, state: 'failed', phase: 'done', error: String(error?.message || error), finished: new Date().toISOString() });
        }).finally(() => { try { rel(); } catch { /* ignore */ } });
        return jsonResponse(initial, 202);
      }

      return null;
    },
  };
}

export function createDiscoveryService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误' }, 405);
      let release: (() => void) | null = null;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '已有任务正在运行' }, 409); }
      const rel = release;
      const state: Record<string, unknown> = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: Record<string, unknown>) => {
        Object.assign(state, patch);
        writeJsonAtomic(statusPath(root), state);
      };
      save({});
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalog(root, { force: true, progress: message => save({ message }) });
          await ensureStaticMedia(root, undefined, { includeVoices: true });
          save({ state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories, failed: 0, stats: result.stats, finished: new Date().toISOString() });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          try { rel(); } catch { /* ignore */ }
        }
      }).catch(err => console.error('[oreseka] discover error', err));
      return jsonResponse(initial, 202);
    },
  };
}

export function initializeData(root: string): void {
  const seedPath = path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
  const indexPath = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexPath) && fs.existsSync(seedPath)) {
    const payload = JSON.parse(gunzipSync(fs.readFileSync(seedPath)).toString('utf8')) as { files?: Record<string, unknown> };
    for (const [rel, content] of Object.entries(payload.files || {})) {
      const dest = path.join(root, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, JSON.stringify(content));
    }
  }
  // Extract icons, CG stills and character voices asynchronously so static <img>/<audio> URLs resolve.
  ensureStaticMedia(root, undefined, { includeVoices: true }).catch(err => {
    console.warn('[oreseka] background static media prepare warning:', err?.message || err);
  });
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  const indexPath = path.join(root, 'library', 'index.json');
  try {
    const result = await syncCatalog(root, {
      force: false,
      progress: msg => progress?.({ phase: 'catalog', message: msg }),
    });
    progress?.({ phase: 'media', message: '正在解出角色头像、静态图与语音…' });
    await ensureStaticMedia(root, undefined, { includeVoices: true });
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
