import path from 'node:path';
import fs from 'node:fs';
import {
  NORMAL_ROOT, R18_ROOT, CONFIG_LIST_URL, TABLE_ROOT, NEEDED_TABLES,
} from './config.ts';
import { requestBuffer, requestJson, mapLimit, readJson, writeJsonAtomic } from './source.ts';

export interface FileEntry {
  key: string;
  url: string;
  bytes?: number;
  sha256?: string;
  rootUrl: string;
}

export interface SpinePkg {
  key: string; // logical key e.g. spine/role_spine/skin_.../skeleton.json
  packageHash: string;
  skelUrl: string;
  atlasUrl: string;
  backgroundUrl?: string;
  rootUrl: string;
}

export interface SourceBundle {
  normalRoot: string;
  r18Root: string;
  assets: Map<string, FileEntry>;
  images: Map<string, FileEntry>;
  spines: Map<string, SpinePkg>;
  tables: Record<string, any[]>;
  roleById: Map<number, { name?: string; skinresource?: string; head?: string }>;
  lang: Map<string, string>;
  releases: { normalReleaseId?: string; r18ReleaseId?: string };
}

interface ModuleRef { name: string; sha256: string; url: string; rootUrl: string }

async function fetchCurrentAndIndex(root: string, opts: { fresh?: boolean } = {}): Promise<{ root: string; indexUrl: string; releaseId?: string; modules: ModuleRef[]; current: any }> {
  const curUrl = `${root}current.json`;
  const cur = await requestJson<any>(curUrl, { retries: 3 });
  const idxRef = cur.index || cur.base?.index;
  if (!idxRef?.url) throw new Error(`${curUrl} 缺少 index 信息`);
  const indexUrl = new URL(idxRef.url, root).href;
  const indexJson = await requestJson<any>(indexUrl, { retries: 3 });
  const modulesObj = indexJson.modules || {};
  const modules: ModuleRef[] = Object.entries(modulesObj).map(([name, m]: [string, any]) => ({
    name,
    sha256: String(m?.sha256 || ''),
    url: String(m?.url || ''),
    rootUrl: root,
  })).filter(m => m.url);
  void opts;
  return { root, indexUrl, releaseId: cur.releaseId || cur.base?.releaseId, modules, current: cur };
}

function projectCacheDir(root: string): string {
  return path.join(root, 'cache');
}

export async function loadSourceBundle(root: string, opts: { fresh?: boolean } = {}): Promise<SourceBundle> {
  const [normalRes, r18Res, cfgList] = await Promise.all([
    fetchCurrentAndIndex(NORMAL_ROOT, opts),
    fetchCurrentAndIndex(R18_ROOT, opts).catch(() => null),
    requestJson<any>(CONFIG_LIST_URL, { retries: 3 }),
  ]);

  const allModuleRefs: ModuleRef[] = [...normalRes.modules, ...(r18Res?.modules || [])];
  const manifestCacheDir = path.join(projectCacheDir(root), 'manifests');
  fs.mkdirSync(manifestCacheDir, { recursive: true });

  const manifests = await mapLimit(allModuleRefs, 24, async m => {
    const cacheFile = path.join(manifestCacheDir, `${m.sha256 || 'nohash'}.json`);
    if (!opts.fresh) {
      const cached = readJson<any>(cacheFile, null);
      if (cached && typeof cached === 'object') return cached;
    }
    const fullUrl = new URL(m.url, m.rootUrl).href;
    const data = await requestJson<any>(fullUrl, { retries: 3 });
    writeJsonAtomic(cacheFile, data);
    return data;
  });

  const assets = new Map<string, FileEntry>();
  const images = new Map<string, FileEntry>();
  const spines = new Map<string, SpinePkg>();
  allModuleRefs.forEach((m, idx) => {
    const data = manifests[idx] || {};
    const objAssets = data.assets || {};
    for (const [key, v] of Object.entries<any>(objAssets)) {
      if (!v || !v.url) continue;
      assets.set(key, {
        key,
        url: new URL(v.url, m.rootUrl).href,
        bytes: v.bytes !== undefined ? Number(v.bytes) : undefined,
        sha256: v.sha256 ? String(v.sha256) : undefined,
        rootUrl: m.rootUrl,
      });
    }
    const objImages = data.images || {};
    for (const [key, wrap] of Object.entries<any>(objImages)) {
      const v = wrap?.primary || wrap || {};
      if (!v.url) continue;
      images.set(key, {
        key,
        url: new URL(v.url, m.rootUrl).href,
        bytes: v.bytes !== undefined ? Number(v.bytes) : undefined,
        sha256: v.sha256 ? String(v.sha256) : undefined,
        rootUrl: m.rootUrl,
      });
    }
    const objSpines = data.spines || {};
    for (const [key, s] of Object.entries<any>(objSpines)) {
      const p = s?.primary || s || {};
      if (!p.skelUrl || !p.atlasUrl) continue;
      spines.set(key, {
        key,
        packageHash: String(s?.packageHash || p.packageHash || m.sha256),
        skelUrl: new URL(p.skelUrl, m.rootUrl).href,
        atlasUrl: new URL(p.atlasUrl, m.rootUrl).href,
        backgroundUrl: p.backgroundUrl ? new URL(p.backgroundUrl, m.rootUrl).href : undefined,
        rootUrl: m.rootUrl,
      });
    }
  });

  // Config tables (public JSON behind .xlsx.vN filename)
  const cfgData = (cfgList && cfgList.data && typeof cfgList.data === 'object') ? cfgList.data : {};
  const fileByLowerName = new Map<string, string>();
  for (const [k, v] of Object.entries<string>(cfgData)) {
    fileByLowerName.set(k.replace(/\.json$/i, '').toLowerCase(), String(v));
  }
  const tableCacheDir = path.join(projectCacheDir(root), 'config');
  const tables: Record<string, any[]> = {};
  await mapLimit([...NEEDED_TABLES] as string[], 8, async tableName => {
    const fname = fileByLowerName.get(tableName.toLowerCase());
    if (!fname) throw new Error(`config_list 中未找到配置表 ${tableName}`);
    const cacheFile = path.join(tableCacheDir, fname);
    let rows: any[] | null = null;
    if (!opts.fresh) rows = readJson<any[]>(cacheFile, null);
    if (!rows || !Array.isArray(rows) || !rows.length) {
      rows = await requestJson<any[]>(`${TABLE_ROOT}${fname}`, { retries: 3 });
      writeJsonAtomic(cacheFile, rows);
    }
    tables[tableName.toLowerCase()] = rows;
  });

  const lang = new Map<string, string>();
  for (const r of tables.language || []) {
    if (r && r.name != null && r.JP != null) lang.set(String(r.name), String(r.JP));
  }
  const roleById = new Map<number, { name?: string; skinresource?: string; head?: string }>();
  for (const r of tables.roles || []) {
    if (r && r.id !== undefined) roleById.set(Number(r.id), { name: r.name, skinresource: r.skinresource, head: r.head });
  }

  return {
    normalRoot: NORMAL_ROOT,
    r18Root: R18_ROOT,
    assets,
    images,
    spines,
    tables,
    roleById,
    lang,
    releases: {
      normalReleaseId: normalRes.releaseId,
      r18ReleaseId: r18Res?.releaseId,
    },
  };
}

export async function loadRawScripts(root: string, bundle: SourceBundle, scriptNames: string[], opts: { fresh?: boolean } = {}): Promise<Map<string, any[]>> {
  const dir = path.join(projectCacheDir(root), 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  const out = new Map<string, any[]>();
  await mapLimit(scriptNames, 20, async name => {
    const safe = name.replace(/[^A-Za-z0-9_-]/g, '');
    const cacheFile = path.join(dir, `${safe}.json`);
    if (!opts.fresh) {
      const cached = readJson<any[]>(cacheFile, null);
      if (Array.isArray(cached) && cached.length) { out.set(name, cached); return; }
    }
    const entry = bundle.assets.get(`doc/story/${safe}.json`);
    if (!entry) throw new Error(`manifest 中缺少剧本文件 doc/story/${safe}.json`);
    const r = await requestBuffer(entry.url, { timeoutMs: 60000 });
    if (r.status !== 200) throw new Error(`剧本 ${safe} 下载失败 HTTP ${r.status}`);
    const parsed = JSON.parse(r.body.toString('utf8'));
    if (!Array.isArray(parsed)) throw new Error(`剧本 ${safe} 格式不是数组`);
    writeJsonAtomic(cacheFile, parsed);
    out.set(name, parsed);
  });
  return out;
}
