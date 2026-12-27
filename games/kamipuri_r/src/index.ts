import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { collectionScope, GAME_ID, GAME_NAME, RESOLVE_KINDS, SCOPES } from './constants.ts';
import { readJsonFile, writeJsonFile } from './fsutil.ts';
import { collect, resolveMedia, statusPath } from './media.ts';
import type { AnyMap, FetchFn } from './source.ts';
import type { ServiceOptions } from '../../../app/module.ts';

export { collect, resolveMedia, writeJsonFile, readJsonFile };
export { parseScript, figurePortraitSpec, parsePortraitSpec, voiceResPath } from './parse.ts';
export { portraitRelFile } from './portrait.ts';

const initializedRoots = new Set<string>();
const SEED_REL_RE = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

interface SeedFile {
  version: 1;
  game: string;
  files: Record<string, unknown>;
}

function seedFilePath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed/catalog.json.gz');
}

export function restoreSeed(root: string): boolean {
  const file = seedFilePath();
  if (!fs.existsSync(file)) return false;
  const payload = JSON.parse(gunzipSync(fs.readFileSync(file), { maxOutputLength: 256 * 1024 ** 2 }).toString('utf8')) as SeedFile;
  if (payload?.version !== 1 || payload.game !== GAME_ID || !payload.files) return false;
  let wrote = 0;
  for (const [rel, data] of Object.entries(payload.files)) {
    if (!SEED_REL_RE.test(rel)) continue;
    const target = path.join(root, rel);
    if (fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { writeJsonFile(target, data); wrote++; } catch { /* ignore */ }
  }
  return wrote > 0;
}

export function initializeData(root: string): void {
  const key = path.resolve(root);
  if (initializedRoots.has(key)) return;
  const indexFile = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexFile)) restoreSeed(root);
  const projectFile = path.join(root, 'project.json');
  try {
    if (!fs.existsSync(projectFile)) {
      writeJsonFile(projectFile, { version: 1, id: GAME_ID, adapter: GAME_ID, name: GAME_NAME, createdAt: new Date().toISOString() });
    } else {
      const cur = readJsonFile<AnyMap>(projectFile, {});
      if (!cur.adapter) writeJsonFile(projectFile, { ...cur, adapter: GAME_ID });
    }
  } catch { /* ignore */ }
  initializedRoots.add(key);
}

export function buildSeedFiles(root: string): SeedFile {
  const files: Record<string, unknown> = {};
  for (const rel of ['metadata/catalog.json', 'metadata/asset-map.json', 'metadata/stands.json', 'metadata/icons-data.json', 'library/index.json']) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) files[rel] = JSON.parse(fs.readFileSync(full, 'utf8'));
  }
  const storiesDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const name of fs.readdirSync(storiesDir)) {
      if (!name.endsWith('.json')) continue;
      const rel = `library/stories/${name}`;
      if (SEED_REL_RE.test(rel)) files[rel] = JSON.parse(fs.readFileSync(path.join(storiesDir, name), 'utf8'));
    }
  }
  return { version: 1, game: GAME_ID, files };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function readStatus(root: string): AnyMap {
  const state = readJsonFile<AnyMap | null>(statusPath(root), null);
  if (state && state.state === 'running' && !busy(path.join(root, 'state', 'pack.lock'))) {
    state.state = 'interrupted';
  }
  return state || { state: 'idle', scopes: SCOPES };
}

function resolveFetch(fn?: FetchFn): FetchFn {
  return fn || (fetchModuleResource as FetchFn);
}

export function createService({ root, origin, fetchResource }: ServiceOptions) {
  const fetcher = resolveFetch(fetchResource as FetchFn | undefined);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) {
          return jsonResponse({ error: '不支持的资源类型。' }, 400);
        }
        try {
          const result = await resolveMedia(root, kind, u, fetcher);
          return jsonResponse({ ...result, url: `library/${result.file}` }, 200);
        } catch (error) {
          const status = Number((error as AnyMap)?.status) || 500;
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, status >= 400 && status < 600 ? status : 500);
        }
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root));
      }

      if (url.pathname === '/api/icons' && request.method === 'GET') {
        return jsonResponse(readJsonFile(path.join(root, 'metadata', 'icons-data.json'), {}), 200);
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: AnyMap = {};
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        let ids: string[] = [];
        if (payload.id) ids = [String(payload.id)];
        else if (Array.isArray(payload.ids)) ids = payload.ids.map(String).filter(Boolean);
        if (typeof payload.ids === 'string' && payload.ids.trim()) {
          ids = payload.ids.split(/[\s,，、]+/).map(s => s.trim()).filter(Boolean);
        }
        if (!ids.length) ids = ['all'];
        let scope: string;
        try { scope = collectionScope(payload.scope || 'all'); } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
        const catalog = readJsonFile<AnyMap>(path.join(root, 'library', 'index.json'), { characters: [] });
        const known = new Set((catalog.characters || []).map((c: AnyMap) => String(c.id)));
        for (const id of ids) {
          if (id !== 'all' && !known.has(id)) return jsonResponse({ error: `角色未被索引：${id}` }, 404);
        }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial: AnyMap = {
          state: 'running', phase: scope, scope, roles: ids, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
        };
        try { writeJsonFile(statusPath(root), initial); } catch (error) { release(); throw error; }
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: ids, scope, fetchResource: fetcher });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', phase: 'done', error: message, errors: [message], finished: new Date().toISOString() });
          } finally {
            release?.();
          }
        }).catch(error => console.error(error?.message || error));
        return jsonResponse(initial, 202);
      }

      return null;
    },
  };
}

export default { createService, initializeData };
