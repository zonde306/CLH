import fs from 'node:fs';
import path from 'node:path';
import { apiCall, mapPool } from './api.ts';
import { buildCatalogMeta, saveCatalogMeta, loadCatalogMeta, rebuildLibraryIndex, type CatalogMeta } from './catalog.ts';
import { writeJsonFile } from './source.ts';
import { writeStatus } from './status.ts';
import { refreshBundleMap, applyRuntimeConfig } from './bundle-refresh.ts';

type Dict = Record<string, unknown>;

/** Load raw scripts already saved in library/stories keyed by their fetch advKey. */
export function loadExistingRawScripts(root: string, meta: CatalogMeta | null): Record<string, string> {
  const out: Record<string, string> = {};
  const libDir = path.join(root, 'library/stories');
  if (!fs.existsSync(libDir)) return out;
  const idToAdv = new Map<string, string>();
  if (meta) for (const st of meta.stories) idToAdv.set(st.id, st.advKey);
  for (const f of fs.readdirSync(libDir)) {
    if (!f.endsWith('.json') || f.includes('.source')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(libDir, f), 'utf8'));
      if (!data || typeof data.raw !== 'string' || !data.raw.includes('---Main')) continue;
      const id = f.slice(0, -5);
      const adv = data.advKey || idToAdv.get(id) || String(data.advId || '');
      if (adv) out[adv] = data.raw;
    } catch { /* ignore broken file */ }
  }
  return out;
}

/** Collect all script lookup ids from TheaterRoom episodes, trust content, and memory table. */
export function collectWantedScriptKeys(
  masterData: Dict,
  episodesByCat: Record<string, Dict[]>,
): string[] {
  const keys = new Set<string>();
  const epOnly = new Set<string>();
  for (const eps of Object.values(episodesByCat)) {
    for (const ep of eps || []) {
      if (ep?.adv_id) keys.add(String(ep.adv_id));
      else if (ep?.episode_id) epOnly.add(String(ep.episode_id));
    }
  }
  const trustRows = masterData['MstEpisodeTrustContent'] as Dict[] | Record<string, Dict> | undefined;
  const trows = Array.isArray(trustRows) ? trustRows : Object.values(trustRows || {});
  for (const row of trows as Dict[]) {
    if (row.level_up_adv_id) keys.add(String(row.level_up_adv_id));
    if (row.episode_id) epOnly.add(String(row.episode_id));
  }
  for (const e of epOnly) keys.add(e);
  return [...keys];
}

export async function syncFullCatalog(root: string, fetchResource: any, options: { force?: boolean; onProgress?: (p: any) => void } = {}): Promise<CatalogMeta> {
  const { force = false, onProgress } = options;
  const notify = (patch: any) => { onProgress?.(patch); writeStatus(root, patch); };

  notify({ state: 'running', phase: 'catalog', type: 'catalog', targets: 0, checked: 0, saved: 0, failed: 0, started: new Date().toISOString(), errors: [] });
  // Apply saved CDN version override (if a previous refresh wrote one), then refresh Addressables bundle map if changed.
  applyRuntimeConfig(root);
  try {
    const br = await refreshBundleMap(root, { fetchResource });
    if (br.updated) notify({ message: `Addressables 目录已更新（bundle 映射 ${br.keys} 条，版本 ${br.appRv}）` });
  } catch (e: any) {
    console.warn('[siprj] bundle map refresh skipped, using local/shipped map:', e?.message || e);
  }
  const mstRes = await apiCall(fetchResource, 'Title', 'getMst', {}, { retries: 4 });
  const masterData: Dict = mstRes.MasterData || {};

  const categoriesByPage: Record<number, Dict[]> = {};
  for (let p = 1; p <= 7; p++) {
    const r = await apiCall(fetchResource, 'TheaterRoom', 'getCategories', { page_id: p });
    categoriesByPage[p] = (r.Categories || []) as Dict[];
  }

  const allCats = Object.values(categoriesByPage).flat();
  notify({ phase: 'indexing', message: `正在同步 ${allCats.length} 个剧情分类的剧集列表…` });
  const episodesByCat: Record<string, Dict[]> = {};
  let catDone = 0;
  await mapPool(allCats, 6, async cat => {
    try {
      const r = await apiCall(fetchResource, 'TheaterRoom', 'getEpisodeDetails', { category_id: cat.category });
      episodesByCat[String(cat.category)] = (r.Episodes || []) as Dict[];
    } catch {
      episodesByCat[String(cat.category)] = [];
    }
    catDone++;
    if (catDone % 15 === 0 || catDone === allCats.length) notify({ phase: 'indexing', targets: allCats.length, checked: catDone, message: `剧集列表 ${catDone}/${allCats.length}` });
  });

  const wanted = collectWantedScriptKeys(masterData, episodesByCat);
  const oldMeta = loadCatalogMeta(root);
  const existing = force ? {} : loadExistingRawScripts(root, oldMeta);
  const missing = wanted.filter(k => !existing[k]);

  const scripts: Record<string, string> = { ...existing };
  let sDone = 0, sFailed = 0;
  if (missing.length) notify({ phase: 'scripts', targets: missing.length, checked: 0, saved: 0, failed: 0, message: `正在拉取剧本 0/${missing.length}` });
  await mapPool(missing, 6, async key => {
    try {
      const r = await apiCall(fetchResource, 'Galge', 'getAdvData', { adv_id: key });
      const txt = typeof r.AdvScript === 'string' ? r.AdvScript : '';
      if (txt && txt.includes('---Main')) scripts[key] = txt;
    } catch {
      sFailed++;
    }
    sDone++;
    if (sDone % 25 === 0 || sDone === missing.length) {
      notify({ phase: 'scripts', targets: missing.length, checked: sDone, saved: Object.keys(scripts).length, failed: sFailed, message: `剧本 ${sDone}/${missing.length}` });
    }
  });

  notify({ phase: 'indexing', message: '正在构建目录与索引…' });
  const { meta, storyFiles } = buildCatalogMeta({ masterData, categoriesByPage, episodesByCat, scripts });
  saveCatalogMeta(root, meta);

  // Merge old meta stories that may have been dropped only because a transient script fetch failed
  if (oldMeta) {
    const have = new Set(meta.stories.map(s => s.id));
    const haveAdv = new Set(meta.stories.map(s => s.advKey));
    for (const oldSt of oldMeta.stories) {
      if (!have.has(oldSt.id) && !haveAdv.has(oldSt.advKey)) {
        const raw = existing[oldSt.advKey];
        if (raw) {
          meta.stories.push(oldSt);
          storyFiles[oldSt.id] = { raw };
        }
      }
    }
  }
  saveCatalogMeta(root, meta);

  fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
  for (const st of meta.stories) {
    const rawObj = storyFiles[st.id];
    if (!rawObj) continue;
    writeJsonFile(path.join(root, `library/stories/${st.id}.json`), {
      id: st.id,
      title: st.title,
      advId: st.advKey,
      scriptFormat: 'json',
      raw: rawObj.raw,
    });
  }

  // Pre-fetch collection thumbnails & character icons so the directory page looks alive
  const iconKeys = new Set<string>();
  for (const ch of meta.characters) if (ch.iconKey) iconKeys.add(ch.iconKey);
  for (const col of meta.collections) if (col.iconKey && iconKeys.size < 200) iconKeys.add(col.iconKey);
  try {
    const { getSource } = await import('./source.ts');
    const source = getSource(root, fetchResource);
    const list = [...iconKeys].map(key => ({ kind: 'image' as const, key }));
    await source.resolveMany(list);
  } catch { /* icons best-effort */ }

  rebuildLibraryIndex(root);
  writeStatus(root, { state: 'ready', phase: 'done', finished: new Date().toISOString(), saved: meta.stories.length, message: `目录同步完成：${meta.characters.length} 名角色、${meta.stories.length} 篇剧本。` });
  return meta;
}
