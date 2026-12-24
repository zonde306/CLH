import fs from 'node:fs';
import path from 'node:path';
import { CdnClient, extractTextAsset, readJson, writeJson } from './cocos.ts';
import type { AdvConfig } from './script.ts';
import { MediaStore } from './resources.ts';
import { MAIN_CHARACTER_ID, collectionScope, readCatalog } from './catalog.ts';
import { buildLibraryIndex, buildStoryJsonFromText, storyFilePath } from './library.ts';

export function statusPath(root: string): string { return path.join(root, 'state/shm-status.json'); }

async function fetchScriptText(cdn: CdnClient, rel: string): Promise<string> {
  const entries = await cdn.listBundleEntries('AdvStory');
  const entry = entries.find(e => e.path === rel) || entries.find(e => e.path === rel.replace(/^Adv\/Story\//, ''));
  if (!entry) throw new Error(`未找到剧本 TextAsset：${rel}`);
  const json = await cdn.fetchImportJson('AdvStory', entry);
  return extractTextAsset(json);
}

export async function ensureStoryJson(root: string, cdn: CdnClient, advConfig: AdvConfig, meta: any) {
  const file = storyFilePath(root, meta.id);
  if (fs.existsSync(file)) return readJson<any | null>(file, null);
  const text = await fetchScriptText(cdn, meta.rel);
  const json = buildStoryJsonFromText(text, advConfig, meta);
  writeJson(file, json);
  return json;
}

export async function collect(root: string, opts: { roles: string[]; scope: string; retryMissing?: boolean; fetchResource: any; onProgress?: (patch: any) => void }) {
  const scope = collectionScope(opts.scope);
  const cdn = new CdnClient(root, opts.fetchResource);
  const store = new MediaStore(root, cdn);
  const catalog = readCatalog(root);
  if (!catalog.scripts.length) throw new Error('目录尚未初始化（缺少 catalog.json）。');
  const advConfig = readJson<AdvConfig>(path.join(root, 'metadata/advconfig.json'), {});
  const statusFile = statusPath(root);

  const targetIds = new Set(opts.roles || []);
  const targetChars = catalog.characters.filter(c => targetIds.has(c.id));
  const isMainOnly = targetIds.has(MAIN_CHARACTER_ID) || targetChars.some(c => c.id === MAIN_CHARACTER_ID);

  const targetScripts = catalog.scripts.filter(s =>
    (isMainOnly && s.category === 'Main') || (s.characterIds || []).some(cid => targetIds.has(cid))
  );

  const state: any = {
    state: 'running', phase: scope, scope, roles: [...targetIds], targets: 0, checked: 0,
    saved: 0, skipped: 0, failed: 0, errors: [],
    started: new Date().toISOString(), pid: process.pid
  };
  const persist = (patch: any = {}) => {
    Object.assign(state, patch);
    try { writeJson(statusFile, state); } catch { /* ignore */ }
    opts.onProgress?.(state);
  };
  persist({});

  const tasks: Array<() => Promise<void>> = [];
  const seenTask = new Set<string>();
  const addTask = (key: string, fn: () => Promise<void>) => {
    if (seenTask.has(key)) return;
    seenTask.add(key);
    tasks.push(fn);
  };

  const needPortraits = scope === 'all' || scope === 'portraits';
  const needStories = scope === 'all' || scope === 'stories';
  const needCg = scope === 'all' || scope === 'cg';
  const needVoices = scope === 'all' || scope === 'voices';

  if (needPortraits) {
    for (const c of targetChars) {
      for (const v of c.variants) {
        addTask(`model:${v.modelPath}`, async () => { await store.resolve('model', v.modelPath); });
      }
    }
  }

  // Load target story JSONs (fetch missing from CDN).
  const storyJsons: any[] = [];
  for (const meta of targetScripts) {
    try {
      const j = await ensureStoryJson(root, cdn, advConfig, meta);
      if (j) storyJsons.push(j);
    } catch (error: any) {
      state.failed++;
      state.errors.push({ id: meta.id, error: error?.message || String(error) });
    }
  }

  for (const j of storyJsons) {
    const refs = j.refs || {};
    if (needStories || scope === 'all') {
      for (const bg of refs.bgPaths || []) addTask(`image:${bg}`, async () => { await store.resolve('image', bg); });
      addTask('image:Adv/Bg/Bg_9999_01', async () => { await store.resolve('image', 'Adv/Bg/Bg_9999_01'); });
      for (const st of refs.stills || []) addTask(`still:${st.path}|${st.type}`, async () => { await store.downloadStill(st.path, st.type); });
      for (const m of refs.modelPaths || []) addTask(`model:${m}`, async () => { await store.resolve('model', m); });
      for (const b of refs.bgmPaths || []) addTask(`audio:${b}`, async () => { await store.resolve('audio', b); });
      for (const s of refs.sePaths || []) addTask(`audio:${s}`, async () => { await store.resolve('audio', s); });
      for (const v of refs.bgVoices || []) addTask(`audio:${v}`, async () => { await store.resolve('audio', v); });
    }
    if (needStories || needVoices || scope === 'all') {
      for (const v of refs.voices || []) addTask(`audio:${v}`, async () => { await store.resolve('audio', v); });
    }
    if (needCg || scope === 'all') {
      for (const st of refs.stills || []) {
        const type = st.type || 'Image';
        addTask(`still:${st.path}|${type}`, async () => { await store.downloadStill(st.path, type); });
      }
    }
  }

  state.targets = tasks.length;
  persist({});
  let cursor = 0;
  const workers = Array.from({ length: 10 }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= tasks.length) return;
      try {
        await tasks[i]();
        state.saved++;
      } catch (error: any) {
        state.failed++;
        if (state.errors.length < 30) state.errors.push({ task: i, error: error?.message || String(error) });
      }
      state.checked++;
      if (state.checked % 20 === 0 || state.checked === state.targets) persist({});
    }
  });
  await Promise.all(workers);

  buildLibraryIndex(root, catalog);
  let finalStatus = 'ready';
  if (state.failed > 0) finalStatus = state.saved > 0 ? 'partial' : 'failed';
  const finalState = {
    ...state,
    state: finalStatus,
    finished: new Date().toISOString()
  };
  writeJson(statusFile, finalState);
  return finalState;
}
