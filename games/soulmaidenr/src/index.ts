import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';
import { statusPath } from './config.ts';
import { collectionScope, canonicalId, collect, readLibrary, ensureStaticMedia } from './collect.ts';
import { syncCatalogToDisk } from './catalog.ts';
import { SUPPORTED_MEDIA_KINDS, resolveMedia, resolveImageMedia, resolveAudioMedia } from './media.ts';
import { readJson, writeJsonAtomic } from './source.ts';
import { closeUnityWorkers } from './unity.ts';

export { closeUnityWorkers };
export { buildCatalog, buildRuntimeIndexFromManifests, cleanText, rowsToSteps, writeCatalogFromTexts } from './catalog.ts';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function sendLibraryBinary(root: string, rel: string, request: Request): Response {
  const libRoot = path.resolve(root, 'library');
  const full = path.resolve(libRoot, rel);
  if (!full.startsWith(libRoot + path.sep)) return jsonResponse({ error: 'forbidden' }, 403);
  if (!fs.existsSync(full)) return jsonResponse({ error: '文件尚未就绪' }, 404);
  const stat = fs.statSync(full);
  const ext = path.extname(full).toLowerCase();
  const mimes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };
  const ct = mimes[ext] || 'audio/mp4';
  const baseHeaders: Record<string, string> = { 'content-type': ct, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=3600' };
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
      const end = Math.min(m[2] ? Number(m[2]) : stat.size - 1, stat.size - 1);
      if (start >= 0 && start <= end) {
        const buf = fs.readFileSync(full);
        const slice = buf.subarray(start, end + 1);
        return new Response(new Uint8Array(slice), { status: 206, headers: { ...baseHeaders, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'content-length': String(slice.length) } });
      }
    }
  }
  return new Response(new Uint8Array(fs.readFileSync(full)), { status: 200, headers: { ...baseHeaders, 'content-length': String(stat.size) } });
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

      if (url.pathname === '/api/status' && request.method === 'GET') return jsonResponse(readStatus(root));

      // Lazy binary serving for static portraits / static CG / voices before full collect.
      // Token is double URI-encoded u; shell d() encodes once more and browser normalizes `library/../api/`.
      const lazyMatch = /^\/api\/media\/(image|image-h|audio)\/([^/]+)$/.exec(url.pathname);
      if (lazyMatch && request.method === 'GET') {
        let u = '';
        try { u = decodeURIComponent(decodeURIComponent(lazyMatch[2])); } catch { return jsonResponse({ error: '参数编码无效' }, 400); }
        if (!u || u.length > 300) return jsonResponse({ error: '资源标识无效' }, 400);
        try {
          const result = lazyMatch[1] === 'audio'
            ? await resolveAudioMedia(root, u)
            : await resolveImageMedia(root, u, lazyMatch[1] === 'image-h');
          return sendLibraryBinary(root, String(result.file || ''), request);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const status = msg.includes('未找到') || msg.includes('无效') ? 404 : 502;
          return jsonResponse({ error: msg }, status);
        }
      }

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        const resolvedKind = SUPPORTED_MEDIA_KINDS.find(k => k === kind);
        if (!resolvedKind) return jsonResponse({ error: `不支持的资源类型：${kind}` }, 400);
        try {
          const result = await resolveMedia(root, resolvedKind, u);
          return jsonResponse(result, 200);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const status = msg.includes('未找到') || msg.includes('无效') ? 404 : 502;
          return jsonResponse({ error: msg }, status);
        }
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let body: { id?: unknown; scope?: unknown };
        try { body = (await request.json()) as typeof body; } catch { return jsonResponse({ error: '请求格式有误' }, 400); }
        const id = canonicalId(body.id);
        if (!id) return jsonResponse({ error: '角色 ID 无效' }, 400);
        const scope = collectionScope(body.scope);
        let release: (() => void) | null = null;
        try { release = acquirePackLock(root); } catch (e) {
          return jsonResponse({ error: `其它任务正在运行：${e instanceof Error ? e.message : String(e)}` }, 409);
        }
        const rel = release;
        const initial = {
          state: 'running', phase: 'starting', scope, roles: id === 'all' ? ['all'] : [id],
          targets: 1, checked: 0, saved: 0, failed: 0, errors: [] as Array<{ error: string }>,
          started: new Date().toISOString(), pid: process.pid,
        };
        try { writeJsonAtomic(statusPath(root), initial); } catch { /* best effort */ }
        Promise.resolve().then(() => collect(root, { roles: id === 'all' ? ['all'] : [id], scope })).then(result => {
          const st = readJson<Record<string, unknown>>(statusPath(root), {});
          writeJsonAtomic(statusPath(root), { ...st, ...result, phase: 'done' });
        }).catch(error => {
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
        targets: 0, checked: 0, failed: 0, errors: [] as Array<{ error: string }>,
        started: new Date().toISOString(), pid: process.pid,
      };
      const save = (patch: Record<string, unknown>) => {
        Object.assign(state, patch);
        writeJsonAtomic(statusPath(root), state);
      };
      save({});
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const lib = await syncCatalogToDisk(root, (message, done, total) => {
            const patch: Record<string, unknown> = { message };
            if (done !== undefined) patch.checked = done;
            if (total !== undefined) patch.targets = total;
            save(patch);
          });
          const result = await collect(root, { roles: ['all'], scope: 'all' });
          save({ ...result, state: result.state === 'failed' ? 'partial' : result.state, phase: 'done', checked: lib.stories.length, targets: lib.stories.length, finished: new Date().toISOString() });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          try { rel(); } catch { /* ignore */ }
        }
      }).catch(() => { try { rel(); } catch { /* ignore */ } });
      return jsonResponse(initial, 202);
    },
  };
}

export function initializeData(root: string): void {
  const seedPath = path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
  const indexPath = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexPath) && fs.existsSync(seedPath)) {
    try {
      const payload = JSON.parse(gunzipSync(fs.readFileSync(seedPath)).toString('utf8')) as { files?: Record<string, unknown> };
      for (const [rel, content] of Object.entries(payload.files || {})) {
        const dest = path.join(root, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, JSON.stringify(content));
      }
    } catch { /* host also restores seed */ }
  }
  // Warm up character icon atlas and static images in background (non-blocking).
  ensureStaticMedia(root).catch(() => {});
  if (!readLibrary(root)) {
    syncCatalogToDisk(root).then(() => ensureStaticMedia(root)).catch(() => {});
  }
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  try {
    progress?.({ phase: 'catalog', message: '正在拉取最新 CSV 与剧本目录…' });
    await syncCatalogToDisk(root, message => progress?.({ phase: 'catalog', message }));
    const result = await collect(root, { roles: ['all'], scope: 'all' });
    return { ...result, issues: [] as string[] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (fs.existsSync(path.join(root, 'library', 'index.json'))) {
      ensureStaticMedia(root).catch(() => {});
      return { state: 'ready', issues: [`在线同步失败，使用本地已有目录：${message}`] };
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
