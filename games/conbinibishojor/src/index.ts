import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { SCOPES, DEFAULT_CATALOG_URL, mapsPath, statusPath } from './config.ts';
import { readJson, requestBuffer, writeJsonAtomic } from './source.ts';
import { resolveMedia, ensureStaticMedia, getStaticPrepareState, loadMaps } from './media.ts';
import { collectScope, getCollectState } from './collect.ts';
import { closeUnityWorkers } from './unity.ts';

interface ServiceOptions {
  root: string;
  origin: string;
}

const SUPPORTED_MEDIA_KINDS = ['portrait', 'storySpine', 'r18', 'motion', 'cg', 'icon'];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function seedArchivePath(): string {
  return path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
}

function ensureSeedFiles(root: string): void {
  const seedPath = seedArchivePath();
  if (!fs.existsSync(seedPath)) return;
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 128 * 1024 * 1024 }).toString('utf8')) as { files?: Record<string, unknown> };
  for (const [rel, data] of Object.entries(payload.files || {})) {
    if (!/^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/.test(rel)) continue;
    const dest = path.join(root, rel);
    if (!fs.existsSync(dest)) writeJsonAtomic(dest, data);
  }
}

export function createService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!SUPPORTED_MEDIA_KINDS.includes(kind)) return jsonResponse({ error: `不支持的资源类型：${kind}` }, 400);
        try {
          ensureSeedFiles(root);
          const res = await resolveMedia(root, kind, u);
          return jsonResponse(res);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: message }, 500);
        }
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse({ ...getCollectState(root), media: getStaticPrepareState() });
      }

      if (url.pathname === '/api/collect' && (request.method === 'GET' || request.method === 'POST')) {
        let bodyScope = '';
        if (request.method === 'POST') {
          try {
            const b = (await request.json()) as { scope?: string } | null;
            bodyScope = b?.scope || '';
          } catch { /* ignore bad body */ }
        }
        const scope = url.searchParams.get('scope') || bodyScope || 'all';
        if (!(scope in SCOPES)) return jsonResponse({ error: `未知的收集范围：${scope}` }, 400);
        ensureSeedFiles(root);
        const res = await collectScope(root, scope);
        const code = !res.ok ? 409 : (res.started || res.state === 'running' ? 202 : 200);
        return jsonResponse(res, code);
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
      ensureSeedFiles(root);
      try {
        // Verify public CDN catalog is reachable; asset bundles carry content hashes.
        const r = await requestBuffer(DEFAULT_CATALOG_URL, { timeoutMs: 60000, maxBytes: 16 * 1024 * 1024 });
        if (r.status !== 200) throw new Error(`catalog 请求返回 HTTP ${r.status}`);
        const cat = JSON.parse(r.body.toString('utf8')) as { m_InternalIds?: string[] };
        const maps = loadMaps(root);
        writeJsonAtomic(statusPath(root), {
          state: 'ready', phase: 'done', finished: new Date().toISOString(),
          message: `在线目录检查完成（${cat.m_InternalIds?.length || 0} 条内部路径；本地已映射 ${(maps.bundles || []).length} 个 bundle）。`,
        });
        ensureStaticMedia(root).catch(() => { /* background */ });
        return jsonResponse({ state: 'ready', ok: true, bundles: cat.m_InternalIds?.length || 0 });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        writeJsonAtomic(statusPath(root), { state: 'failed', finished: new Date().toISOString(), error: message, message });
        return jsonResponse({ error: `在线目录同步失败（本地内置剧本与已缓存资产不受影响）：${message}` }, 502);
      }
    },
  };
}

export function initializeData(root: string): void {
  ensureSeedFiles(root);
  if (fs.existsSync(mapsPath(root))) {
    ensureStaticMedia(root).catch(err => {
      console.warn('[conbinibishojor] 后台静态媒体解包警告:', err?.message || err);
    });
  }
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  ensureSeedFiles(root);
  try {
    progress?.({ phase: 'media', message: '正在从本地缓存/CDN 解出角色头像、静态 CG、语音与 BGM…' });
    const result = await ensureStaticMedia(root);
    const lib = readJson<{ stats?: Record<string, number> }>(path.join(root, 'library', 'index.json'), {});
    return { state: 'ready', stats: { ...(lib.stats || {}), ...result.stats }, issues: [] as string[] };
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

process.once('exit', () => closeUnityWorkers());

const adapter = { createService, createDiscoveryService, extract, initializeData };

export default adapter;
