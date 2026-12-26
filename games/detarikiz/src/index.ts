import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePackLock } from '../../../app/projects.ts';
import { fetchModuleResource } from '../../../app/public-fetch.ts';
import { collectionScope, collect, readStatus, statusPath, syncCatalogData } from './collect.ts';
import { DtkClient, loadStoredSession, parseSessionInput, saveStoredSession, sessionStatusView } from './session.ts';
import { isDiscoveryRunning, startCatalogUpdateBackground } from './update.ts';
import { ModelBuilder } from './model3d.ts';
import { getSource, readJson, type FetchFn, type Source } from './source.ts';
import { RESOLVE_KINDS, type ResolveKind } from './constants.ts';
import type { GameAdapter, ServiceOptions } from '../../../app/module.ts';

export { collect, syncCatalogData };
export { closeUnityWorkers } from './unity.ts';

const GAME_ID = 'detarikiz';
const MODULE_DIR = path.resolve(__dirname, '..');
const initializedRoots = new Set<string>();
const SEED_REL_RE = /^(?:metadata\/[a-z0-9-]+\.json|library\/index\.json|library\/stories\/[a-z0-9-]+\.json)$/;

interface SeedFile { version: number; game: string; files: Record<string, unknown> }

let facialsCache: { morphNames: string[]; facials: Record<string, Record<string, number[]>> } | null = null;
function getFacials() {
  if (!facialsCache) {
    const raw = fs.readFileSync(path.join(MODULE_DIR, 'seed_data', 'facials.json.gz'));
    facialsCache = JSON.parse(gunzipSync(raw).toString('utf8'));
  }
  return facialsCache!;
}

const charSeedList: Array<{ charId: number; defaultCostumeKey?: string }> = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'seed_data', 'characters.json'), 'utf8')); } catch { return []; }
})();

const seedCharById = new Map<number, { charId: number; defaultCostumeKey?: string }>(charSeedList.map(c => [Number(c.charId), c]));
function allCharacterSeeds(root: string): Array<Record<string, unknown> & { charId?: number }> {
  const extra = readJson<Array<Record<string, unknown>>>(path.join(root, 'state', 'characters_extra.json'), []);
  const byId = new Map<string, Record<string, unknown>>();
  for (const c of charSeedList) byId.set(String(c.charId), { ...c });
  for (const c of extra) if (c && c.charId != null) byId.set(String(c.charId), c);
  return [...byId.values()] as Array<Record<string, unknown> & { charId?: number }>;
}

function defaultCostumeFor(charId: number, root?: string): string {
  if (root) {
    const extra = readJson<Array<{ charId?: number; defaultCostumeKey?: string }>>(path.join(root, 'state', 'characters_extra.json'), []);
    const hit = extra.find(c => Number(c.charId) === charId);
    if (hit?.defaultCostumeKey) return hit.defaultCostumeKey;
  }
  const hit = seedCharById.get(charId);
  return hit?.defaultCostumeKey || '10000_1';
}

export function restoreSeed(root: string): boolean {
  const seedFile = path.join(MODULE_DIR, 'seed', 'catalog.json.gz');
  if (!fs.existsSync(seedFile)) return false;
  const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile), { maxOutputLength: 256 * 1024 ** 2 }).toString('utf8')) as SeedFile;
  if (payload?.game !== GAME_ID || !payload.files) return false;
  let wrote = 0;
  for (const [rel, data] of Object.entries(payload.files)) {
    if (!SEED_REL_RE.test(rel)) continue;
    const target = path.join(root, rel);
    if (fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, JSON.stringify(data));
      wrote++;
    } catch { /* ignore */ }
  }
  return wrote > 0;
}

function refreshSeedStoriesIfStale(root: string, seedFile: string, payload: SeedFile): void {
  try {
    const stamp = String(fs.statSync(seedFile).mtimeMs);
    const markerPath = path.join(root, 'state', 'seed-story-refresh.json');
    const prev = readJson<{ stamp?: string }>(markerPath, {});
    if (prev.stamp === stamp) return;
    const seedMtime = fs.statSync(seedFile).mtimeMs;
    for (const [rel, data] of Object.entries(payload.files)) {
      if (!/^library\/stories\/[a-z0-9-]+\.json$/.test(rel) && rel !== 'library/index.json') continue;
      const target = path.join(root, rel);
      // Only replace files written by an older bundled seed, never stories recompiled/downloaded after it.
      if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= seedMtime) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(data));
    }
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ stamp }));
  } catch { /* non-fatal */ }
}

export function initializeData(root: string): void {
  const key = path.resolve(root);
  if (initializedRoots.has(key)) return;
  const seedFile = path.join(MODULE_DIR, 'seed', 'catalog.json.gz');
  const indexFile = path.join(root, 'library', 'index.json');
  if (!fs.existsSync(indexFile)) {
    restoreSeed(root);
  } else if (fs.existsSync(seedFile)) {
    const payload = JSON.parse(gunzipSync(fs.readFileSync(seedFile), { maxOutputLength: 256 * 1024 ** 2 }).toString('utf8')) as SeedFile;
    if (payload?.game === GAME_ID && payload.files) refreshSeedStoriesIfStale(root, seedFile, payload);
  }
  initializedRoots.add(key);
}

export function buildSeedFiles(root: string): SeedFile {
  const files: Record<string, unknown> = {};
  for (const rel of ['metadata/catalog.json', 'library/index.json']) {
    const p = path.join(root, rel);
    if (fs.existsSync(p)) files[rel] = readJson(p, {});
  }
  const storiesDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storiesDir)) {
    for (const name of fs.readdirSync(storiesDir)) {
      if (!name.endsWith('.json')) continue;
      const rel = `library/stories/${name}`;
      if (SEED_REL_RE.test(rel)) files[rel] = readJson(path.join(storiesDir, name), {});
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

function binaryResponse(buf: Buffer, mime: string): Response {
  const body = new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
  return new Response(body, {
    status: 200,
    headers: { 'content-type': mime, 'content-length': String(buf.byteLength), 'cache-control': 'public, max-age=86400' },
  });
}

function resolveFetch(fn?: FetchFn): FetchFn {
  // SAFETY: fetchModuleResource and FetchFn share the standard (url, init?) => Promise<Response> signature.
  return fn || (fetchModuleResource as unknown as FetchFn);
}

const builderMap = new Map<string, { source: Source; models: ModelBuilder }>();
function getBuilder(root: string, fetcher: FetchFn) {
  const k = path.resolve(root);
  let entry = builderMap.get(k);
  if (!entry) {
    const source = getSource(root, fetcher);
    entry = { source, models: new ModelBuilder(root, source) };
    builderMap.set(k, entry);
  }
  return entry;
}

export function createService({ root, origin, fetchResource }: ServiceOptions) {
  initializeData(root);
  const fetcher = resolveFetch(fetchResource);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      try {
        if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
          const kind = url.searchParams.get('k') || '';
          const u = url.searchParams.get('u') || '';
          if (!(RESOLVE_KINDS as readonly string[]).includes(kind)) return jsonResponse({ error: '不支持的资源类型。' }, 400);
          const { source } = getBuilder(root, fetcher);
          const result = await source.resolve(kind as ResolveKind, u);
          return jsonResponse({ ...result, url: `library/${result.file}` }, 200);
        }

        if (url.pathname === '/api/model3d' && request.method === 'GET') {
          const k = url.searchParams.get('k') || 'char';
          const { models } = getBuilder(root, fetcher);
          let buf: Buffer;
          if (k === 'char') {
            const cos = url.searchParams.get('cos') || '';
            const c = Number(url.searchParams.get('c') || '0') || 0;
            if (cos.startsWith('blue:')) {
              const parts = cos.split(':');
              const btex = Number(parts[1]) || 3;
              buf = await models.buildMaleGlb(btex, parts[2] || undefined, parts[3] || undefined);
            } else {
              buf = await models.buildCharacterGlb(cos || defaultCostumeFor(c, root), c, defaultCostumeFor(c, root));
            }
          } else if (k === 'male') {
            buf = await models.buildMaleGlb(Number(url.searchParams.get('tex') || '3') || 3, url.searchParams.get('b') || undefined, url.searchParams.get('p') || undefined);
          } else if (k === 'room') {
            buf = await models.buildRoomGlb(url.searchParams.get('u') || '17');
          } else if (k === 'unique') {
            buf = await models.buildUniqueGlb(Number(url.searchParams.get('u') || '1000') || 1000);
          } else {
            return jsonResponse({ error: '未知模型类型。' }, 400);
          }
          return binaryResponse(buf, 'model/gltf-binary');
        }

        if (url.pathname === '/api/motion3d' && request.method === 'GET') {
          const m = url.searchParams.get('m') || 'm_standup_idle_1';
          const rig = url.searchParams.get('rig') === 'blue' ? 'blue' : 'std';
          const { models } = getBuilder(root, fetcher);
          const data = await models.getMotionData(m, rig);
          return jsonResponse(data, 200);
        }

        if (url.pathname === '/api/char3dmeta' && request.method === 'GET') {
          const c = Number(url.searchParams.get('c') || '0') || 0;
          const allChars = allCharacterSeeds(root);
          const ch = allChars.find(x => Number(x.charId) === c) || null;
          const fc = getFacials();
          const extraFacials = readJson<Record<string, Record<string, number[]>>>(path.join(root, 'state', 'facials_extra.json'), {});
          return jsonResponse({
            morphNames: fc.morphNames,
            facials: fc.facials[String(c)] || extraFacials[String(c)] || {},
            character: ch ? {
              charId: ch.charId, name: ch.name, defaultCostumeKey: ch.defaultCostumeKey,
              costumeList: ch.costumeList || [], motions: ch.motions || [],
            } : null,
          }, 200);
        }

        if (url.pathname === '/api/session') {
          if (request.method === 'GET') return jsonResponse({ ...sessionStatusView(root), running: isDiscoveryRunning() }, 200);
          if (request.method === 'POST') {
            let body: { sessionJson?: unknown; dmm_id?: unknown } = {};
            try { body = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
            const raw = body.sessionJson ?? body.dmm_id;
            const parsed = parseSessionInput(raw);
            if (!parsed) return jsonResponse({ error: '无法识别会话参数：请提供包含 dmm_id 的 JSON 或纯数字 dmm_id。' }, 400);
            const cached = loadStoredSession(root);
            const apiFetch: FetchFn = (u, init) => fetch(u, init);
            const client = new DtkClient(parsed, apiFetch, cached);
            try {
              const auth = await client.ensureAuth();
              saveStoredSession(root, client.toStored());
              return jsonResponse({ ok: true, reusedSession: auth.reusedSession, session: sessionStatusView(root) }, 200);
            } catch (err) {
              return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502);
            }
          }
          return jsonResponse({ error: '请求方式有误。' }, 405);
        }
      } catch (error) {
        const status = Number((error as { status?: number })?.status) || 404;
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, status >= 400 && status < 600 ? status : 404);
      }

      if (url.pathname === '/api/status' && request.method === 'GET') {
        return jsonResponse(readStatus(root) || { state: 'idle' });
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: { id?: string; ids?: string[]; scope?: string; all?: boolean } = {};
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        let ids: string[] = [];
        if (payload.id) ids = [String(payload.id)];
        else if (Array.isArray(payload.ids)) ids = payload.ids.map(String).filter(Boolean);
        if (payload.all) ids = [];
        if (!ids.length && !payload.all) return jsonResponse({ error: '请指定角色编号。' }, 400);
        const catalog = readJson<{ characters?: Array<{ id: string }> }>(path.join(root, 'library', 'index.json'), {});
        const known = new Set((catalog.characters || []).map(ch => String(ch.id)));
        for (const id of ids) if (!known.has(id)) return jsonResponse({ error: `角色未被索引：${id}` }, 404);
        let scope: string;
        try { scope = collectionScope(payload.scope || 'all'); } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }

        const initial = {
          state: 'running', phase: scope, scope, roles: ids, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [] as string[], started: new Date().toISOString(), pid: process.pid,
        };
        writeJsonAtomicLocal(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: ids, scope, fetchResource: fetcher });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonAtomicLocal(statusPath(root), { ...initial, state: 'failed', phase: 'done', error: message, errors: [message], finished: new Date().toISOString() });
          } finally {
            release?.();
          }
        }).catch(error => console.error(error?.message || error));

        return jsonResponse(initial, 202);
      }

      return jsonResponse({ error: '接口不存在。' }, 404);
    },
  };
}

function writeJsonAtomicLocal(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function createDiscoveryService({ root, origin, fetchResource }: ServiceOptions) {
  const fetcher = resolveFetch(fetchResource);
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      initializeData(root);
      if (request.method === 'GET') {
        return jsonResponse(readStatus(root) || { state: 'idle' }, 200);
      }
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let payload: { sessionJson?: unknown; ids?: unknown } = {};
      try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
      try {
        const initial = startCatalogUpdateBackground({
          root, sessionJson: payload.sessionJson, ids: payload.ids, fetcher,
        });
        return jsonResponse(initial, 202);
      } catch (err) {
        const status = Number((err as { status?: number })?.status) || 500;
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
      }
    },
  };
}

export async function extract(root: string, progress?: (patch: unknown) => void) {
  initializeData(root);
  const indexPath = path.join(root, 'library', 'index.json');
  const index = readJson<{ stats?: Record<string, number> }>(indexPath, {});
  progress?.({ phase: 'done', checked: 1, targets: 1 });
  return { state: 'ready', stats: index.stats || {}, issues: [] as string[] };
}

const adapter: GameAdapter = {
  createService,
  createDiscoveryService,
  extract,
  initializeData,
};

export default adapter;
