import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy } from '../../../app/download-lock.ts';
import { CdnClient, extractTextAsset, mapPool, readJson, writeJson } from './cocos.ts';
import { MediaStore } from './resources.ts';
import type { MediaKind } from './resources.ts';
import type { AdvConfig } from './script.ts';
import { compileScript, parseStoryTitle } from './script.ts';
import type { CatalogStoryMeta } from './catalog.ts';
import { buildCatalogCharacters, canonicalId, collectionScope, readCatalog, storyIdFromRel, writeCatalog } from './catalog.ts';
import { buildLibraryIndex, buildStoryJsonFromText, storyFilePath } from './library.ts';
import { collect, statusPath } from './collect.ts';

const sharedStores = new Map<string, { cdn: CdnClient; store: MediaStore }>();

function getSharedStore(root: string, fetchResource: any) {
  let entry = sharedStores.get(root);
  if (!entry) {
    const cdn = new CdnClient(root, fetchResource);
    entry = { cdn, store: new MediaStore(root, cdn) };
    sharedStores.set(root, entry);
  } else if (fetchResource) {
    entry.cdn.fetchResource = fetchResource;
  }
  return entry;
}

function jsonResponse(data: unknown, status = 200, cacheSeconds = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store'
    }
  });
}

export async function syncCatalogFromCdn(root: string, fetchResource: any, options: { reuseLocalScriptsDir?: string; progress?: (msg: string) => void } = {}) {
  const cdn = new CdnClient(root, fetchResource);
  const log = options.progress || (() => {});
  const buildBase = await cdn.getBuildBase();

  const cfgEntries = await cdn.listBundleEntries('AdvConfig');
  const cfgEntry = cfgEntries.find(e => e.type === 'cc.JsonAsset') || cfgEntries[0];
  const rawConfig = await cdn.fetchImportJson('AdvConfig', cfgEntry);
  const adv = (rawConfig?.[5]?.[0]?.[2] || {}) as AdvConfig;
  if (!adv.castTable?.length) throw new Error('AdvConfig 解析失败（缺少 castTable）。');
  writeJson(path.join(root, 'metadata/advconfig.json'), adv);
  log('已读取 AdvConfig');

  const storyEntries = (await cdn.listBundleEntries('AdvStory')).filter(e => e.type === 'cc.TextAsset');
  log(`发现 ${storyEntries.length} 个剧本文本`);

  const characterSet = new Set(buildCatalogCharacters(adv).map(c => c.id));
  const scripts: CatalogStoryMeta[] = [];
  let done = 0;
  await mapPool(storyEntries, 16, async entry => {
    const rel = entry.path;
    const category = rel.includes('/') ? rel.split('/')[0] : 'Other';
    try {
      let text: string | null = null;
      if (options.reuseLocalScriptsDir) {
        const localFile = path.join(options.reuseLocalScriptsDir, `${rel.replace(/\//g, '__')}.txt`);
        if (fs.existsSync(localFile)) text = fs.readFileSync(localFile, 'utf8');
      }
      if (text === null) text = extractTextAsset(await cdn.fetchImportJson('AdvStory', entry));
      const id = storyIdFromRel(rel);
      const title = parseStoryTitle(text, rel.split('/').pop() || rel);
      const compiled = compileScript(text, adv);
      const characterIds = compiled.charKeys.filter(k => k !== 'main' && characterSet.has(k));
      const storyJson = buildStoryJsonFromText(text, adv, { id, title, rel, category, characterIds });
      writeJson(storyFilePath(root, id), storyJson);
      scripts.push({ id, title, rel, category, categoryLabel: category, characterIds, dialogue: compiled.frames.length, voiceTotal: compiled.voices.length } as CatalogStoryMeta);
    } catch (error: any) {
      log(`剧本 ${rel} 编译失败：${error?.message || error}`);
    }
    done++;
    if (done % 200 === 0) log(`已编译剧本 ${done}/${storyEntries.length}`);
  });

  scripts.sort((a, b) => a.rel.localeCompare(b.rel, 'en', { numeric: true }));
  writeCatalog(root, {
    version: 1,
    buildBase,
    updatedAt: new Date().toISOString(),
    characters: buildCatalogCharacters(adv),
    scripts
  });
  return readCatalog(root);
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const catalog = readCatalog(root);
  const index = buildLibraryIndex(root, catalog);
  progress?.({ phase: 'done', checked: 1, targets: 1 });
  return { stats: index.stats, issues: [] as string[] };
}

function createService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin) return null;

      if (url.pathname === '/api/media-resolve' && request.method === 'GET') {
        const kindRaw = url.searchParams.get('k') || 'image';
        const kind: MediaKind = (['image', 'audio', 'model', 'still'] as string[]).includes(kindRaw) ? kindRaw as MediaKind : 'image';
        const u = url.searchParams.get('u') || '';
        const t = url.searchParams.get('t') || 'Spine';
        if (!u || u.length > 400) return jsonResponse({ error: '无效的资源路径。' }, 400);
        try {
          const { store } = getSharedStore(root, fetchResource);
          const file = kind === 'still' ? await store.downloadStill(u, t) : await store.resolve(kind, u);
          return jsonResponse({ file }, 200, 86400);
        } catch (error: any) {
          return jsonResponse({ error: error?.message || String(error) }, 404);
        }
      }

      if (!url.pathname.startsWith('/api/')) return null;
      if (url.pathname === '/api/status' && request.method === 'GET') {
        const state = readJson(statusPath(root), null);
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) state.state = 'interrupted';
        return jsonResponse(state);
      }
      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any;
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const catalog = readCatalog(root);
        const id = canonicalId(payload?.id);
        if (!id) return jsonResponse({ error: '角色编号有误。' }, 400);
        if (id !== 'main' && !catalog.characters.some(c => c.id === id)) return jsonResponse({ error: '角色未被索引。' }, 404);
        let scope: string;
        try { scope = collectionScope(payload?.scope); } catch (error: any) { return jsonResponse({ error: error.message }, 400); }
        let release: (() => void) | undefined;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '该游戏资源正在处理中，请等当前任务完成。' }, 409); }
        const initial = {
          state: 'running', phase: scope, scope, roles: [id], targets: 0, checked: 0,
          saved: 0, skipped: 0, failed: 0, errors: [],
          started: new Date().toISOString(), pid: process.pid
        };
        writeJson(statusPath(root), initial);
        Promise.resolve().then(async () => {
          try {
            await collect(root, { roles: [id], scope, retryMissing: payload.retryMissing === true, fetchResource });
          } catch (error: any) {
            writeJson(statusPath(root), { ...initial, state: 'failed', error: error?.message || String(error), finished: new Date().toISOString() });
          } finally {
            release();
          }
        }).catch(error => console.error(error?.message || error));
        return jsonResponse(initial, 202);
      }
      return jsonResponse({ error: '接口不存在。' }, 404);
    }
  };
}

function createDiscoveryService({ root, origin, fetchResource }: any) {
  return {
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let release: (() => void) | undefined;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源。' }, 409); }
      const state: any = { state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog', roles: [], targets: 0, checked: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid };
      const save = (patch: any) => { Object.assign(state, patch); writeJson(statusPath(root), state); };
      try { save({}); } catch (error) { release(); throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const cdn = new CdnClient(root, fetchResource);
          await cdn.getBuildBase(true);
          sharedStores.delete(root);
          const before = readCatalog(root);
          const known = new Set(before.scripts.map(s => s.id));
          await syncCatalogFromCdn(root, fetchResource);
          const after = readCatalog(root);
          const added = after.scripts.filter(s => !known.has(s.id));
          const addedIds = [...new Set(added.flatMap(s => s.characterIds))];
          const result = await extract(root);
          save({
            state: 'ready', phase: 'done', targets: after.scripts.length, checked: after.scripts.length,
            failed: 0, stats: result.stats, addedIds, added: addedIds.length, newStories: added.length,
            missingIds: [], warnings: [], finished: new Date().toISOString()
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release();
        }
      }).catch(error => console.error(error?.message || error));
      return jsonResponse(initial, 202);
    }
  };
}

export { createService, createDiscoveryService, extract };
