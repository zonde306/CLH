import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';
import { canonicalId, collectionScope, readIcgMeta, readMediaMaps, syncCatalog } from './catalog.ts';
import { copyViewerMetadata, resolveMedia, SUPPORTED_MEDIA_KINDS } from './media.ts';
import { statusPath } from './collect.ts';
import { collect } from './collect.ts';
import { ensureBundle, readJson, writeJson } from './source.ts';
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
    if (!alive && !packLockBusy) st.state = 'interrupted';
  }
  return st || { state: 'idle' };
}

export function createService({ root, origin }: ServiceOptions) {
  let metaCopied = false;
  const ensureMetaCopied = () => {
    if (metaCopied) return;
    const mapsFile = path.join(root, 'metadata', 'zn-asset-maps.json');
    const icgFile = path.join(root, 'metadata', 'zn-icg.json');
    const libMeta = path.join(root, 'library', 'metadata');
    fs.mkdirSync(libMeta, { recursive: true });
    if (fs.existsSync(mapsFile)) fs.copyFileSync(mapsFile, path.join(libMeta, 'zn-asset-maps.json'));
    if (fs.existsSync(icgFile)) fs.copyFileSync(icgFile, path.join(libMeta, 'zn-icg.json'));
    metaCopied = true;
  };

  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root));
      }

      if (url.pathname === '/api/meta' && request.method === 'GET') {
        ensureMetaCopied();
        return jsonResponse({ icg: readIcgMeta(root), mapCounts: Object.fromEntries(Object.entries(readMediaMaps(root)).map(([k, v]) => [k, Object.keys(v).length])) });
      }

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        ensureMetaCopied();
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!SUPPORTED_MEDIA_KINDS.includes(kind)) return jsonResponse({ error: `不支持的资源类型：${kind}` }, 400);
        try {
          const result = await resolveMedia(root, kind as Parameters<typeof resolveMedia>[1], u);
          return jsonResponse(result, 200);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const status = msg.includes('未找到') || msg.includes('无效') ? 404 : 502;
          return jsonResponse({ error: msg }, status);
        }
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误' }, 405);
        let body: { id?: unknown; scope?: unknown };
        try { body = (await request.json()) as typeof body; } catch { return jsonResponse({ error: '请求格式有误' }, 400); }
        const id = canonicalId(body.id);
        if (!id) return jsonResponse({ error: '角色 ID 无效' }, 400);
        let scope: string;
        try { scope = collectionScope(body.scope); } catch (e) { return jsonResponse({ error: String(e) }, 400); }
        let release: (() => void) | null = null;
        try { release = acquirePackLock(root); } catch (e) {
          return jsonResponse({ error: `其它任务正在运行：${e instanceof Error ? e.message : String(e)}` }, 409);
        }
        runCollectJob(root, id, scope, release).catch(err => console.error('[zonenova] collect error', err));
        return jsonResponse({ state: 'running', scope, roles: id === 'main' ? ['main'] : [id], started: new Date().toISOString() }, 202);
      }

      return null;
    },
  };
}

async function runCollectJob(root: string, id: string, scope: string, release: () => void): Promise<void> {
  try {
    await collect(root, { roles: [id], scope });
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
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalog(root, undefined, { force: true, progress: msg => save({ message: msg }) });
          save({ state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories, failed: 0, stats: result.stats, finished: new Date().toISOString() });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release?.();
        }
      }).catch(err => console.error('[zonenova] discover error', err));
      return jsonResponse(initial, 202);
    },
  };
}

export function initializeData(root: string): void {
  // Fallback manual seed load if initializeGameData has not run yet (also safe when already present).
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
  if (fs.existsSync(path.join(root, 'metadata', 'zn-icg.json'))) copyViewerMetadata(root);
  // Expose seed JSONs inside library/ for runtime static fetch.
  for (const rel of ['zn-icg.json', 'zn-asset-maps.json']) {
    const src = path.join(root, 'metadata', rel);
    const dst = path.join(root, 'library', 'metadata', rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  // Warm cached bundle metadata if version.json already downloaded (non-fatal).
  if (fs.existsSync(path.join(root, 'cache', 'ab', 'version_json.ab'))) {
    void ensureBundle(root, 'version.json').catch(() => {});
  }
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  const indexPath = path.join(root, 'library', 'index.json');
  try {
    const result = await syncCatalog(root, undefined, {
      force: false,
      progress: msg => progress?.({ phase: 'catalog', message: msg }),
    });
    copyViewerMetadata(root);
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
