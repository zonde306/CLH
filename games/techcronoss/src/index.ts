import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';

import { busy } from '../../../app/download-lock.ts';
import { getSource, readJsonFile, writeJsonFile } from './source.ts';
import { canonicalId, collectionScope, buildCatalogFiles } from './catalog.ts';
import { collect, statusPath, validRoleIds } from './collect.ts';
import { parseCatalogKeys, CATALOG_URL, criWrapperUrls, criBankUrlMap } from './addressables.ts';
import { runUnity } from './unity.ts';

export { buildSeedFiles };

function jsonResponse(data: unknown, status = 200, cacheSeconds = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
    },
  });
}

function buildSeedFiles(root: string): Record<string, unknown> {
  const files: Record<string, unknown> = {
    'metadata/catalog.json': readJsonFile(path.join(root, 'metadata/catalog.json')),
    'metadata/keys.json': readJsonFile(path.join(root, 'metadata/keys.json')),
    'metadata/sounds.json': readJsonFile(path.join(root, 'metadata/sounds.json')),
    'library/index.json': readJsonFile(path.join(root, 'library/index.json')),
  };
  const storyDir = path.join(root, 'library/stories');
  if (fs.existsSync(storyDir)) {
    for (const name of fs.readdirSync(storyDir)) {
      if (name.endsWith('.json')) files[`library/stories/${name}`] = readJsonFile(path.join(storyDir, name));
    }
  }
  return files;
}

/** Download latest catalog + all script/sound bundles and rebuild local library metadata (no login required). */
export async function syncCatalog(
  root: string,
  fetchResource: any,
  options: { localCatalog?: string; localBundlesDir?: string; onProgress?: (msg: string) => void } = {},
) {
  const { onProgress } = options;
  onProgress?.('正在拉取公开 Addressables 资源目录…');
  let catBuf: Buffer;
  if (options.localCatalog && fs.existsSync(options.localCatalog)) {
    catBuf = fs.readFileSync(options.localCatalog);
  } else {
    const res = await fetchResource(CATALOG_URL, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`资源目录下载失败（HTTP ${res.status}）。`);
    catBuf = Buffer.from(await res.arrayBuffer());
  }
  const keysMap = parseCatalogKeys(catBuf);
  const scripts: Record<string, string> = {};
  const scriptEntries = Object.entries(keysMap).filter(([k]) => k.startsWith('Novel/Script/') && !k.includes('.aa/'));

  const bundleFiles: string[] = [];
  const bundleItems: Array<{ file: string; key: string }> = [];
  let cursor = 0;
  const fetchWorker = async () => {
    while (cursor < scriptEntries.length) {
      const [key, urls] = scriptEntries[cursor++];
      try {
        const urlsList = urls.filter(u => u.includes('/ServerData/'));
        if (!urlsList.length) continue;
        // Reuse cached bundle by URL hash if present via source.ensureBundle
        const { ensureBundle } = await import('./source.ts');
        const fp = await ensureBundle(root, urlsList[0], fetchResource, 'unity');
        bundleItems.push({ file: fp, key });
        bundleFiles.push(fp);
      } catch { /* continue */ }
    }
  };
  await Promise.all(Array.from({ length: 10 }, () => fetchWorker()));
  onProgress?.(`已下载 ${bundleItems.length}/${scriptEntries.length} 个剧本 bundle，正在解析…`);

  // Extract script TextAssets in chunks via Python pool
  for (let i = 0; i < bundleItems.length; i += 80) {
    const chunk = bundleItems.slice(i, i + 80);
    const res = await runUnity(root, { op: 'scripts', items: chunk }, 300000);
    Object.assign(scripts, res.scripts || {});
  }

  onProgress?.('正在解析声音 cue 表（Sound CSV）…');
  const soundUrls: Array<{ key: string; url: string }> = [];
  const seenSoundUrls = new Set<string>();
  for (const [k, urls] of Object.entries(keysMap)) {
    if (k.startsWith('Sound/') && !k.includes('.aa/')) {
      const ordered = [...urls].sort((a, b) => (a.includes('/ServerData/') ? 0 : 1) - (b.includes('/ServerData/') ? 0 : 1));
      for (const u of ordered) {
        if (u.endsWith('.bundle') && !seenSoundUrls.has(u)) { seenSoundUrls.add(u); soundUrls.push({ key: k, url: u }); }
      }
    }
  }
  // Python CSV parse via a dedicated call: download sound bundles concurrently first
  const { ensureBundle } = await import('./source.ts');
  let sCursor = 0;
  const soundFiles: Array<{ key: string; file: string }> = [];
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (sCursor < soundUrls.length) {
      const item = soundUrls[sCursor++];
      try { soundFiles.push({ key: item.key, file: await ensureBundle(root, item.url, fetchResource, 'unity') }); }
      catch { /* ignore */ }
    }
  }));
  const soundRows: Record<string, { type: string; sheet: string; cue: string; path: string; comment: string }> = {};
  for (let i = 0; i < soundFiles.length; i += 60) {
    const res = await runUnity(root, { op: 'sound-csv', items: soundFiles.slice(i, i + 60) }, 300000);
    Object.assign(soundRows, res.rows || {});
  }
  onProgress?.(`正在解析 CRI 声音 bank 索引…`);
  const bankUrls: Record<string, string> = {};
  try {
    const catRes = await fetchResource(CATALOG_URL, {});
    const catBuf = Buffer.from(await catRes.arrayBuffer());
    const wrapperUrls = criWrapperUrls(catBuf);
    let wCursor = 0;
    const wrapperFiles: string[] = [];
    await Promise.all(Array.from({ length: 10 }, async () => {
      while (wCursor < wrapperUrls.length) {
        const u = wrapperUrls[wCursor++];
        try { wrapperFiles.push(await ensureBundle(root, u, fetchResource, 'unity')); } catch { /* ignore */ }
      }
    }));
    const allBanks: Record<string, string> = {};
    for (let i = 0; i < wrapperFiles.length; i += 40) {
      const res = await runUnity(root, { op: 'cri-resolve', files: wrapperFiles.slice(i, i + 40) }, 300000);
      Object.assign(allBanks, res?.banks || {});
    }
    Object.assign(bankUrls, criBankUrlMap(catBuf, allBanks));
  } catch { /* bankUrls fallback */ }

  onProgress?.(`已获取 ${Object.keys(scripts).length} 篇剧本、${Object.keys(soundRows).length} 条声音映射，正在编译…`);
  const built = buildCatalogFiles({ keysMap, scripts, soundRows, bankUrls });
  for (const [rel, data] of Object.entries(built.files)) {
    writeJsonFile(path.join(root, rel), data);
  }
  getSource(root, fetchResource).reloadMetadata();
  return { stats: built.stats };
}

export async function extract(root: string, progress?: (patch: any) => void) {
  progress?.({ phase: 'indexing', checked: 1, targets: 1 });
  const idx = readJsonFile<{ stats?: unknown }>(path.join(root, 'library/index.json'), null);
  return { state: 'ready', stats: idx?.stats || {}, issues: [] as string[] };
}

export function createService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kind = url.searchParams.get('k') || '';
        const u = url.searchParams.get('u') || '';
        if (!['spine', 'bg', 'ev', 'icon', 'bgm', 'se', 'voice', 'movie'].includes(kind)) {
          return jsonResponse({ error: '不支持的资源类型。' }, 400);
        }
        try {
          const source = getSource(root, fetchResource);
          const result = await source.resolve(kind, u);
          return jsonResponse(result, 200, 3600);
        } catch (error: any) {
          return jsonResponse({ error: error?.message || String(error) }, 404);
        }
      }

      if (!url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJsonFile(statusPath(root), null);
        if (state && state.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
          state.state = 'interrupted';
        }
        return jsonResponse(state);
      }
      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any;
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const catalog = readJsonFile(path.join(root, 'library/index.json'), { characters: [] });
        const single = payload?.id ? canonicalId(payload.id) : null;
        const roles = single && single !== 'main' ? [single] : validRoleIds(catalog, payload?.roles);
        if (!roles.length) return jsonResponse({ error: '角色编号有误。' }, 400);
        let scope: string;
        try { scope = collectionScope(payload?.scope); } catch (error: any) { return jsonResponse({ error: error.message }, 400); }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }
        const initial: any = {
          state: 'running', phase: scope, scope, roles, targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
        };
        writeJsonFile(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles, scope, retryMissing: payload.retryMissing === true, fetchResource });
          } catch (error: any) {
            writeJsonFile(statusPath(root), { ...initial, state: 'failed', error: error?.message || String(error), finished: new Date().toISOString() });
          } finally {
            release?.();
          }
        }).catch(err => console.error(err?.message || err));
        return jsonResponse(initial, 202);
      }
      return jsonResponse({ error: '接口不存在。' }, 404);
    },
  };
}

export function createDiscoveryService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源。' }, 409); }
      const state: any = { state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [], targets: 0, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid };
      const save = (patch: any) => { Object.assign(state, patch); writeJsonFile(statusPath(root), state); };
      try { save({}); } catch (error) { release?.(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const result = await syncCatalog(root, fetchResource, { onProgress: msg => save({ message: msg }) });
          save({ state: 'ready', phase: 'done', targets: result.stats.stories, checked: result.stats.stories, finished: new Date().toISOString() });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release?.();
        }
      }).catch(err => console.error(err?.message || err));
      return jsonResponse(initial, 202);
    },
  };
}

