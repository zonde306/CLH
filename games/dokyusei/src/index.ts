import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { DEFAULT_DATA_ROOT, resolvePaths, readJson, writeJsonAtomic } from './config.ts';
import { collect, linkSharedLibrary } from './collect.ts';

interface ServiceOptions { root: string; origin: string }

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function readStatus(root: string): Record<string, unknown> {
  const p = resolvePaths(root || DEFAULT_DATA_ROOT);
  const st = readJson<Record<string, unknown> | null>(p.statusFile, null);
  if (st && st.state === 'running') {
    const pid = Number(st.pid || 0);
    let alive = false;
    if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    if (!alive) st.state = 'interrupted';
  }
  return st || { state: 'idle' };
}

function startBackgroundJob(root: string, scope: string, skipDownload: boolean) {
  let release: (() => void) | null = null;
  try { release = acquirePackLock(root); } catch (e) {
    throw new Error(`其它任务正在运行：${e instanceof Error ? e.message : String(e)}`);
  }
  const rel = release;
  const initial: Record<string, unknown> = {
    state: 'running', phase: 'starting', scope, roles: ['all'],
    targets: 0, checked: 0, saved: 0, failed: 0, errors: [],
    started: new Date().toISOString(), pid: process.pid,
  };
  writeJsonAtomic(resolvePaths(root).statusFile, initial);
  Promise.resolve().then(() => collect(root, {
    skipDownload,
    onProgress: (message, done, total) => {
      const prev = readJson<Record<string, unknown>>(resolvePaths(root).statusFile, {});
      const patch: Record<string, unknown> = { state: 'running', phase: 'extracting', message };
      if (done !== undefined) patch.checked = done;
      if (total !== undefined) patch.targets = total;
      writeJsonAtomic(resolvePaths(root).statusFile, { ...prev, ...patch });
    },
  })).then(result => {
    writeJsonAtomic(resolvePaths(root).statusFile, {
      ...initial, ...result, state: 'done', phase: 'done', finished: new Date().toISOString(),
    });
  }).catch(error => {
    writeJsonAtomic(resolvePaths(root).statusFile, {
      ...initial, state: 'failed', phase: 'failed',
      error: String(error?.message || error), finished: new Date().toISOString(),
    });
  }).finally(() => { try { rel(); } catch { /* ignore */ } });
  return initial;
}

export function createService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') return jsonResponse(readStatus(root));
      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let body: { scope?: unknown; compileOnly?: unknown } = {};
        try { body = await request.json() as typeof body; } catch { /* default body */ }
        try {
          const state = startBackgroundJob(root, String(body.scope || 'all'), Boolean(body.compileOnly));
          return jsonResponse(state, 202);
        } catch (e) {
          return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 409);
        }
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
      try {
        const state = startBackgroundJob(root, 'catalog', false);
        return jsonResponse(state, 202);
      } catch (e) {
        return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 409);
      }
    },
  };
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  const result = await collect(root, {
    onProgress: (message, done, total) => progress?.({ message, checked: done, targets: total }),
  });
  return { ...result, issues: [] as string[] };
}

export function initializeData(root: string): void {
  if (!fs.existsSync(path.join(root, 'project.json'))) {
    try {
      writeJsonAtomic(path.join(root, 'project.json'), { version: 1, id: 'dokyusei', adapter: 'dokyusei', name: '同級生 あわい' });
    } catch { /* ignore */ }
  }
  // Ensure stories / images / audio exist in non-default project roots (hardlink from canonical library)
  const canonical = DEFAULT_DATA_ROOT;
  if (path.resolve(root) !== path.resolve(canonical) && fs.existsSync(path.join(canonical, 'library'))) {
    linkSharedLibrary(root, canonical);
  }
}

const adapter = { createService, createDiscoveryService, extract, initializeData };
export default adapter;
