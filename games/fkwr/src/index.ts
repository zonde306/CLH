import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { ServiceOptions } from '../../../app/module.ts';
import { busy as lockBusy } from '../../../app/download-lock.ts';
import { createDiscoveryService, refreshCatalog } from './discovery.ts';

export const GAME_ID = 'fkwr';
export const GAME_NAME = '騎士と翼のフロンティアR';
export const CDN_BASE = 'https://fkwjp-cdn.ingame.jp/';
export const SCOPES = ['all', 'portraits', 'cg', 'motions', 'stories', 'voices'] as const;

const SEED_REL_RE = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

interface SeedFile {
  version: 1;
  game: string;
  files: Record<string, unknown>;
}

export function readJsonFile<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function seedFilePath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed/catalog.json.gz');
}

function assetManifest(root: string): Record<string, string> {
  return readJsonFile<{ files?: Record<string, string> }>(path.join(root, 'metadata', 'assets.json'), {}).files || {};
}

export function verifyAssets(root: string): { total: number; missing: string[] } {
  const files = assetManifest(root);
  const missing: string[] = [];
  for (const logical of Object.keys(files)) {
    if (!logical || logical.includes('..')) continue;
    const local = path.join(root, 'library', 'media', logical);
    try {
      if (fs.statSync(local).size > 0) continue;
    } catch { /* missing */ }
    missing.push(logical);
  }
  return { total: Object.keys(files).length, missing };
}

export function restoreSeed(root: string): boolean {
  const file = seedFilePath();
  if (!fs.existsSync(file)) return false;
  try {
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
  } catch { return false; }
}

export function initializeData(root: string): void {
  const indexFile = path.join(root, 'library', 'index.json');
  const catalogFile = path.join(root, 'metadata', 'catalog.json');
  if (!fs.existsSync(indexFile) || !fs.existsSync(catalogFile)) restoreSeed(root);
  const projectFile = path.join(root, 'project.json');
  try {
    if (fs.existsSync(projectFile)) {
      const cur = readJsonFile<any>(projectFile, {});
      if (!cur.adapter) writeJsonFile(projectFile, { ...cur, adapter: GAME_ID });
    } else {
      writeJsonFile(projectFile, {
        version: 1, id: GAME_ID, adapter: GAME_ID, name: GAME_NAME, createdAt: new Date().toISOString(),
      });
    }
  } catch { /* ignore */ }
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'collect-status.json');
}

export function readStatus(root: string) {
  const saved = readJsonFile<any | null>(statusPath(root), null);
  const check = verifyAssets(root);
  const total = check.total;
  if (saved?.type === 'catalog') {
    const state = saved.state === 'running' && !lockBusy(path.join(root, 'state', 'pack.lock'))
      ? { ...saved, state: 'interrupted', phase: 'done', error: '拉取任务已中断，请重试。', finished: new Date().toISOString() }
      : saved;
    return { ...state, targetAssets: total, missingAssets: check.missing.length };
  }
  if (!check.missing.length) {
    return {
      state: 'ready',
      phase: 'done',
      scope: 'all',
      roles: [],
      targets: total,
      checked: total,
      saved: total,
      skipped: 0,
      failed: 0,
      errors: [],
      ...(saved?.finished ? { finished: saved.finished } : {}),
    };
  }
  return {
    state: 'partial',
    phase: 'done',
    scope: 'all',
    roles: [],
    targets: total,
    checked: total - check.missing.length,
    saved: total - check.missing.length,
    skipped: 0,
    failed: check.missing.length,
    errors: [{ error: `缺少 ${check.missing.length} 项资源，例如：${check.missing[0]}` }],
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function createService({ root, origin }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root));
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any = {};
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const scope = String(payload.scope || 'all');
        if (!(SCOPES as readonly string[]).includes(scope)) {
          return jsonResponse({ error: `不支持收集范围：${scope}` }, 400);
        }
        // Core assets are pre-downloaded and seeded; verify and report ready synchronously.
        const status = readStatus(root);
        const roles = payload.id ? [String(payload.id)] : [];
        writeJsonFile(statusPath(root), { ...status, roles, scope, finished: new Date().toISOString() });
        return jsonResponse({ ...status, roles, scope }, 200);
      }

      return null;
    },
  };
}

export { createDiscoveryService, refreshCatalog };
export default { createService, createDiscoveryService, initializeData };
