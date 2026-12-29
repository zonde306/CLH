import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BUNDLES } from './config.ts';
import { writeJsonAtomic } from './source.ts';
import { getBundleConfig } from './bundles.ts';
import { getCollectState, collectScope, runCollectNow, isValidScope } from './collect.ts';

interface ServiceOptions { root: string; origin: string }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function seedArchivePath(): string {
  return path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
}

const seededRoots = new Set<string>();
function ensureSeedFiles(root: string): void {
  if (seededRoots.has(root)) return;
  const seedPath = seedArchivePath();
  if (fs.existsSync(seedPath)) {
    try {
      const payload = JSON.parse(gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 128 * 1024 * 1024 }).toString('utf8')) as { files?: Record<string, unknown> };
      for (const [rel, data] of Object.entries(payload.files || {})) {
        if (!/^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/.test(rel)) continue;
        const dest = path.join(root, rel);
        if (!fs.existsSync(dest)) writeJsonAtomic(dest, data);
      }
    } catch (err) {
      console.warn('[eroticjourneyr] seed 解压失败:', err instanceof Error ? err.message : String(err));
    }
  }
  seededRoots.add(root);
}

export function createService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/status' && request.method === 'GET') {
        ensureSeedFiles(root);
        return jsonResponse(getCollectState(root));
      }

      if (url.pathname === '/api/collect' && (request.method === 'GET' || request.method === 'POST')) {
        let bodyScope = '';
        if (request.method === 'POST') {
          try {
            const b = (await request.json()) as { scope?: string } | null;
            bodyScope = b?.scope || '';
          } catch { bodyScope = ''; }
        }
        const scope = url.searchParams.get('scope') || bodyScope || 'all';
        if (!isValidScope(scope)) return jsonResponse({ error: `未知的收集范围：${scope}` }, 400);
        ensureSeedFiles(root);
        const res = collectScope(root, scope);
        const code = !res.ok ? 400 : res.started ? 202 : 200;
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
        // Force-fetch online bundle config to confirm public CDN availability without auth.
        const cfg = await getBundleConfig(root, BUNDLES.storyH, true);
        collectScope(root, 'all');
        return jsonResponse({
          state: 'ready', ok: true,
          message: `公开 CDN 连接正常（剧本包 ${Object.keys(cfg.paths || {}).length} 项资产）；已在后台核对并补齐本地模型、CG 与语音。`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: `在线资源目录检查失败（已内置剧情不受影响）：${message}` }, 502);
      }
    },
  };
}

export function initializeData(root: string): void {
  ensureSeedFiles(root);
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  ensureSeedFiles(root);
  progress?.({ phase: 'collect', message: '正在从公开 CDN 拉取 Spine 模型、立绘、CG、背景与语音…' });
  const result = await runCollectNow(root, 'all', p => {
    if (p.total > 0 && (p.done % 10 === 0 || p.done === p.total)) {
      progress?.({ phase: p.phase, message: `${p.message}（${p.done}/${p.total}）` });
    }
  });
  if (result.state !== 'ready') throw new Error(result.error || result.message || '资源收集失败');
  return { state: 'ready', stats: result.stats || {}, issues: [] as string[] };
}

const adapter = { createService, createDiscoveryService, extract, initializeData };
export default adapter;
