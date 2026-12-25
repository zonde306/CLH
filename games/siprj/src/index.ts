import fs from 'node:fs';
import path from 'node:path';
import { getSource } from './source.ts';
import { rebuildLibraryIndex, loadCatalogMeta } from './catalog.ts';
import { readStatus, writeStatus } from './status.ts';
import { startCollect } from './collect.ts';
import { syncFullCatalog } from './sync.ts';
import { applyRuntimeConfig } from './bundle-refresh.ts';

const syncing = new Set<string>();
const warming = new Set<string>();

// Silently fetch small character icons & default standing portraits after seed install so
// the catalog grid and static portrait tab populate without any user action.
function warmIconsOnce(root: string, fetchResource: any) {
  if (warming.has(root)) return;
  const meta = loadCatalogMeta(root);
  if (!meta) return;
  warming.add(root);
  setTimeout(async () => {
    try {
      const keys = [...new Set(meta.characters.flatMap(c => [c.iconKey, c.defaultFullKey]).filter(Boolean))];
      if (!keys.length) return;
      await getSource(root, fetchResource).resolveMany(keys.map(key => ({ kind: 'image' as const, key })));
      rebuildLibraryIndex(root);
    } catch (e) {
      console.warn('[siprj] icon warm-up failed:', e);
    }
  }, 1500).unref?.();
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function normalizeKind(k: string): 'image' | 'audio' | 'l2d' | null {
  if (k === 'image' || k === 'img' || k === 'bg' || k === 'chara' || k === 'texture') return 'image';
  if (k === 'audio' || k === 'voice' || k === 'bgm' || k === 'se') return 'audio';
  if (k === 'l2d' || k === 'model' || k === 'live2d') return 'l2d';
  return null;
}

function createServiceImpl({ root, fetchResource }: { root: string; origin?: string; fetchResource: any }) {
  applyRuntimeConfig(root);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      const p = url.pathname;
      if (!p.includes('/api/')) return null;
      const endpoint = p.slice(p.lastIndexOf('/api/') + 5).replace(/\/+$/, '');

      if (endpoint === 'status' && request.method === 'GET') {
        warmIconsOnce(root, fetchResource);
        return jsonResponse(readStatus(root));
      }

      if (endpoint === 'media-resolve') {
        const source = getSource(root, fetchResource);
        const batchParam = url.searchParams.get('items');
        if (batchParam) {
          let list: Array<{ kind?: string; key?: string }> = [];
          try { list = JSON.parse(batchParam); } catch { return jsonResponse({ ok: false, error: 'items JSON 无效' }, 400); }
          if (!Array.isArray(list) || list.length > 60) return jsonResponse({ ok: false, error: '批量解析数量超限' }, 400);
          const reqs = [];
          for (const item of list) {
            const k = normalizeKind(String(item?.kind || ''));
            const key = String(item?.key || '');
            if (!k || !key || key.length > 300) continue;
            reqs.push({ kind: k, key });
          }
          const results = await source.resolveMany(reqs);
          return jsonResponse({ ok: true, results });
        }
        const kind = normalizeKind(String(url.searchParams.get('k') || ''));
        const key = String(url.searchParams.get('u') || '');
        if (!kind || !key || key.length > 300) return jsonResponse({ ok: false, error: '参数无效（需要 k 和 u）' }, 400);
        try {
          const r = await source.resolve(kind, key);
          return jsonResponse({ ok: true, ...r });
        } catch (e: any) {
          return jsonResponse({ ok: false, error: String(e?.message || e) }, 502);
        }
      }

      if (endpoint === 'collect' && request.method === 'POST') {
        let body: Record<string, unknown> = {};
        try { body = await request.json(); } catch { /* empty body */ }
        const r = startCollect(root, fetchResource, body);
        return jsonResponse(r, r.ok ? 202 : 400);
      }

      if ((endpoint === 'library' || endpoint === 'rebuild-index') && request.method === 'POST') {
        const index = rebuildLibraryIndex(root);
        return jsonResponse({ ok: true, stats: index.stats });
      }

      return null;
    },
  };
}

export function createService(options: { root: string; origin: string; fetchResource: any }) {
  return createServiceImpl(options);
}

export function createDiscoveryService(options: { root: string; origin: string; fetchResource: any }) {
  const { root, fetchResource } = options;
  applyRuntimeConfig(root);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname.endsWith('/status')) {
        return jsonResponse(readStatus(root));
      }
      if (request.method !== 'POST') return null;
      if (!syncing.has(root)) {
        syncing.add(root);
        void syncFullCatalog(root, fetchResource)
          .catch(err => writeStatus(root, { state: 'failed', phase: 'error', message: String(err?.message || err), finished: new Date().toISOString() }))
          .finally(() => syncing.delete(root));
      }
      return jsonResponse({ ok: true, state: 'running' }, 202);
    },
  };
}

export async function extract(root: string, progress?: (patch: Record<string, unknown>) => void) {
  progress?.({ phase: 'indexing', state: 'running' });
  const index = rebuildLibraryIndex(root);
  progress?.({ phase: 'done', state: 'ready' });
  return { state: 'ready', files: index.stats.stories, characters: index.stats.characters };
}

export function initializeData(root: string) {
  const meta = loadCatalogMeta(root);
  if (meta) {
    const idxPath = path.join(root, 'library/index.json');
    if (!fs.existsSync(idxPath)) rebuildLibraryIndex(root);
  }
}

export default {
  createService,
  createDiscoveryService,
  extract,
  initializeData,
};
