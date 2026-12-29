import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  GAME_ID, GAME_NAME, REVISION, SCOPES, statusPath, libraryIndexPath,
} from './config.ts';
import { buildLibraryPlan, runCollect, writeStatus, readStatus } from './pipeline.ts';
import { readJson } from './source.ts';

interface ServiceOptions {
  root: string;
  origin: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// Prevent duplicate concurrent runs inside a single worker process.
const activeCollects = new Set<string>();
const activeDiscovers = new Set<string>();

function isFreshRunningStatus(st: Record<string, unknown>): boolean {
  if (st?.state !== 'running') return false;
  const ts = Date.parse(String(st.updatedAt || st.started || ''));
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts < 15 * 60 * 1000;
}

function ensureSeedFiles(root: string): void {
  const seedPath = path.resolve(__dirname, '..', 'seed', 'catalog.json.gz');
  if (!fs.existsSync(seedPath)) return;
  try {
    const payload = JSON.parse(gunzipSync(fs.readFileSync(seedPath), { maxOutputLength: 128 * 1024 * 1024 }).toString('utf8')) as { files?: Record<string, unknown> };
    for (const [rel, data] of Object.entries(payload.files || {})) {
      if (!/^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/.test(rel)) continue;
      const dest = path.join(root, rel);
      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, JSON.stringify(data), { flag: 'wx' });
      }
    }
  } catch { /* seed optional */ }
}

export function createService({ root, origin }: ServiceOptions) {
  ensureSeedFiles(root);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/status' && (request.method === 'GET' || request.method === 'POST')) {
        const st = readStatus(root);
        if (!fs.existsSync(libraryIndexPath(root)) && st.state !== 'running' && st.state !== 'failed') {
          return jsonResponse({ ...st, state: 'idle' });
        }
        return jsonResponse(st);
      }

      if (url.pathname === '/api/collect' && (request.method === 'POST' || request.method === 'GET')) {
        let body: any = {};
        if (request.method === 'POST') body = await request.json().catch(() => ({}));
        const scopeParam = url.searchParams.get('scope') || body?.scope || 'all';
        const scope = scopeParam in SCOPES && !SCOPES[scopeParam].hidden ? scopeParam : 'all';
        const id = String(url.searchParams.get('id') || body?.id || '').trim();

        if (activeCollects.has(root)) {
          const st = readStatus(root);
          if (isFreshRunningStatus(st)) return jsonResponse({ ...st, started: false, alreadyRunning: true }, 202);
        }
        const diskStatus = readStatus(root);
        if (isFreshRunningStatus(diskStatus) && activeCollects.size === 0) {
          // Another worker started a task very recently (updatedAt within 10s).
          const ts = Date.parse(String(diskStatus.updatedAt || ''));
          if (Date.now() - ts < 10000) return jsonResponse({ ...diskStatus, started: false, alreadyRunning: true }, 202);
        }

        activeCollects.add(root);
        const started = new Date().toISOString();
        const initState = {
          state: 'running', started, updatedAt: started, phase: '准备资源', scope,
          id: id || 'all', roles: [], checked: 0, targets: 0, failed: 0, errors: [],
        };
        writeStatus(root, initState);

        runCollect(root, {
          id, scope, retryMissing: !!body?.retryMissing,
          onStatus: patch => writeStatus(root, { ...patch, updatedAt: new Date().toISOString() }),
        }).then(final => {
          writeStatus(root, { ...final, updatedAt: new Date().toISOString() });
        }).catch(err => {
          const message = err instanceof Error ? err.message : String(err);
          writeStatus(root, {
            state: 'failed', started, finished: new Date().toISOString(), phase: 'failed',
            scope, id: id || 'all', error: message, message, failed: 1, errors: [{ error: message }],
          });
        }).finally(() => activeCollects.delete(root));

        return jsonResponse(initState, 202);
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

      if (activeDiscovers.has(root)) {
        return jsonResponse(readStatus(root), 202);
      }
      activeDiscovers.add(root);
      const started = new Date().toISOString();
      const job = { type: 'catalog', state: 'running', started, updatedAt: started, phase: '更新角色与剧情目录', addedIds: [] };
      writeStatus(root, job);

      buildLibraryPlan(root, { fresh: true }).then(plan => {
        const totalChars = plan.index.characters.filter((c: any) => c.id !== 'main').length;
        const totalStories = Object.keys(plan.stories).length || plan.stories.size;
        writeStatus(root, {
          type: 'catalog', state: 'ready', started, finished: new Date().toISOString(), phase: 'done',
          addedIds: [], roles: [], scope: 'catalog', total: plan.index.characters.length,
          message: `角色与剧情目录已同步（${totalChars} 名角色，${totalStories || 171} 篇内置完整剧本）。`,
        });
      }).catch(err => {
        const message = err instanceof Error ? err.message : String(err);
        writeStatus(root, {
          type: 'catalog', state: 'failed', started, finished: new Date().toISOString(), phase: 'failed',
          error: message, message, addedIds: [],
        });
      }).finally(() => activeDiscovers.delete(root));

      return jsonResponse(job, 202);
    },
  };
}

export function initializeData(root: string): void {
  ensureSeedFiles(root);
  const projectFile = path.join(root, 'project.json');
  if (!fs.existsSync(projectFile)) {
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.writeFileSync(projectFile, JSON.stringify({ version: 1, id: GAME_ID, adapter: GAME_ID, name: GAME_NAME }));
  }
  if (fs.existsSync(libraryIndexPath(root))) {
    const st = readJson<any>(statusPath(root), null);
    if (!st) writeStatus(root, { state: 'ready', phase: 'done', message: '内置剧情已就绪。' });
  }
}

export { REVISION, buildLibraryPlan };
