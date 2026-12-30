import fs from 'node:fs';
import path from 'node:path';
import {
  getSource, mapLimit, readJsonFile, writeJsonFile, safeName,
  MANIFEST_URL, DATA_URL, USER_AGENT,
  type FetchFn, type Source,
} from './source.ts';
import { runPython } from './unity.ts';
import { buildCatalog, collectionScope, type SpineModelMeta } from './catalog.ts';

export const TABLE_NAMES = ['hero_group', 'hero_talk', 'story', 'story_hero', 'story_new'];

export function statusPath(root: string): string {
  return path.join(root, 'state/status.json');
}

export async function fetchBuffer(url: string, fetcher: FetchFn): Promise<Buffer> {
  const res = await fetcher(url, { headers: { 'user-agent': USER_AGENT, accept: '*/*' }, signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function ensureManifest(root: string, fetcher: FetchFn, opts: { refresh?: boolean; progress?: (m: string) => void } = {}): Promise<Source> {
  const source = getSource(root, fetcher);
  const file = path.join(root, 'metadata/bundles.json');
  const cached = readJsonFile<any>(file, null);
  if (!opts.refresh && cached?.names?.length) {
    source.reloadManifest();
    return source;
  }
  opts.progress?.('正在拉取 AssetBundle 清单 webgl.bin…');
  const buf = await fetchBuffer(MANIFEST_URL, fetcher);
  const cacheFile = path.join(root, 'cache/webgl.bin');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, buf);
  const manifest = await runPython({ op: 'manifest', bundle: cacheFile }, { pool: false });
  writeJsonFile(file, { ...manifest, updatedAt: new Date().toISOString() });
  source.reloadManifest();
  return source;
}

export async function ensureTables(root: string, fetcher: FetchFn, opts: { refresh?: boolean } = {}): Promise<Record<string, string>> {
  const tableFile = path.join(root, 'metadata/tables.json');
  const cached = readJsonFile<Record<string, string>>(tableFile, {});
  if (!opts.refresh && TABLE_NAMES.every(t => typeof cached[t] === 'string' && cached[t].length > 0)) return cached;

  const dataFile = path.join(root, 'cache/webgl.data');
  if (opts.refresh || !fs.existsSync(dataFile) || fs.statSync(dataFile).size < 50 * 1024 * 1024) {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    const buf = await fetchBuffer(DATA_URL, fetcher);
    const tmp = `${dataFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dataFile);
  }
  const res = await runPython({ op: 'extract_xml', bundle: dataFile, names: TABLE_NAMES }, { pool: false, timeoutMs: 240000 });
  const xmls = res?.xmls || {};
  writeJsonFile(tableFile, xmls);
  return xmls;
}

async function loadBundleDialogXmls(source: Source, bundleName: string): Promise<Record<string, string>> {
  const cacheFile = path.join(source.root, 'cache/script-xml', `${safeName(bundleName)}.json`);
  const cached = readJsonFile<any>(cacheFile, null);
  if (cached && cached.xmls && typeof cached.xmls === 'object') return cached.xmls;
  const bundlePath = await source.ensureBundle(bundleName);
  const res = await runPython({ op: 'dialog_xmls', bundle: bundlePath });
  const xmls = res?.xmls || {};
  writeJsonFile(cacheFile, { xmls });
  return xmls;
}

export async function loadAllScripts(
  root: string, _fetcher: FetchFn, source: Source,
  opts: { refresh?: boolean; progress?: (done: number, total: number) => void } = {},
): Promise<Record<string, string>> {
  if (opts.refresh) {
    const dir = path.join(root, 'cache/script-xml');
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  const bundleNames = (source.manifest.names || [])
    .filter(n => n.startsWith('assets-dialogxml-jp-') || n.startsWith('assets-dialogxml-newjp-'))
    .sort();
  const out: Record<string, string> = {};
  let done = 0;
  await mapLimit(bundleNames, 8, async bundleName => {
    try {
      const xmls = await loadBundleDialogXmls(source, bundleName);
      const jpMatch = bundleName.startsWith('assets-dialogxml-jp-');
      const suffix = bundleName.replace(/^assets-dialogxml-(?:new)?jp-/, '');
      const entries = Object.entries(xmls);
      // Sort so deterministic primary m_Name comes first on collision
      entries.sort((a, b) => {
        if (a[0] === 'dialog_text') return -1;
        if (b[0] === 'dialog_text') return 1;
        return a[0].localeCompare(b[0]);
      });
      for (const [mName, xmlText] of entries) {
        let key = suffix;
        if (jpMatch && mName === 'dialog_text') key = suffix;
        else if (/^\d+$/.test(mName)) key = mName;
        if (out[key] && out[key] !== xmlText) {
          let candidate = `${key}-${mName}`;
          let n = 1;
          while (out[candidate] && out[candidate] !== xmlText) candidate = `${key}-${mName}-${++n}`;
          key = candidate;
        }
        out[key] = xmlText;
      }
    } catch (err) {
      console.warn(`[kyonyuburstx] 剧本包 ${bundleName} 读取失败:`, err instanceof Error ? err.message : err);
    } finally {
      done++;
      opts.progress?.(done, bundleNames.length);
    }
  });
  return out;
}

export async function ensureSpineModels(
  root: string, _fetcher: FetchFn, _source: Source, manifestNames: string[],
  _opts: { refresh?: boolean; progress?: (m: string) => void } = {},
): Promise<Record<string, SpineModelMeta>> {
  const file = path.join(root, 'metadata/spine-models.json');
  const map = readJsonFile<Record<string, SpineModelMeta>>(file, {});
  const targets: Array<{ key: string; bundle: string; kind: 'hcg' | 'standspine' }> = [];
  for (const n of manifestNames || []) {
    if (n.startsWith('assets-bundles-hcg-')) {
      const id = n.slice('assets-bundles-hcg-'.length);
      targets.push({ key: id, bundle: n, kind: 'hcg' });
    } else if (n.startsWith('assets-bundles-merc-spinepic-')) {
      const id = n.slice('assets-bundles-merc-spinepic-'.length);
      targets.push({ key: `sp:${id}`, bundle: n, kind: 'standspine' });
    }
  }
  // Do NOT download all Spine bundles during catalog build (each contains multi-MB textures).
  // The browser Spine player reads exact animation names from the skeleton at load time.
  const todo = targets.filter(t => !map[t.key]?.animations?.length);
  for (const t of todo) {
    map[t.key] = { animations: t.kind === 'hcg' ? ['act0', 'act1'] : ['idle'] };
  }
  writeJsonFile(file, map);
  return map;
}

export function refreshLibraryFlags(index: any, localExists: (rel: string) => boolean) {
  let portraitCount = 0, cgCount = 0, spineCount = 0;
  for (const c of index.characters || []) {
    const ok = c.id !== 'main' && localExists(`media/stands/${c.id}/default.webp`);
    c.collected = ok;
    if (ok) portraitCount++;
  }
  void spineCount;
  void cgCount;
  for (const s of index.stories || []) {
    s.downloaded = true;
    s.complete = true;
  }
  index.stats = { ...index.stats, characters: (index.characters || []).length, stories: (index.stories || []).length, portraits: portraitCount };
}

export interface RebuildResult {
  index: any;
  stats: { characters: number; stories: number };
  added: number;
  newStories: number;
}

export async function rebuildCatalogFiles(
  root: string, fetcher: FetchFn,
  opts: { refreshManifest?: boolean; refreshTables?: boolean; refreshScripts?: boolean; spineRefresh?: boolean; progress?: (m: string) => void } = {},
): Promise<RebuildResult> {
  const source = await ensureManifest(root, fetcher, { refresh: opts.refreshManifest, progress: opts.progress });
  const xml = await ensureTables(root, fetcher, { refresh: opts.refreshTables });
  source.reloadManifest();
  const manifestNames = source.manifest.names || [];

  opts.progress?.('正在拉取并解析全量剧本（jp + newjp）…');
  const scripts = await loadAllScripts(root, fetcher, source, {
    refresh: opts.refreshScripts,
    progress: (done, total) => {
      if (done % 40 === 0 || done === total) opts.progress?.(`剧本包拉取与解析 ${done}/${total}`);
    },
  });

  opts.progress?.('正在读取动态 Spine 动作列表…');
  const spineModels = await ensureSpineModels(root, fetcher, source, manifestNames, {
    refresh: opts.spineRefresh,
    progress: m => opts.progress?.(m),
  });

  opts.progress?.('正在编译剧情索引与角色列表…');
  const built = buildCatalog({ xml, manifestNames, scripts, spineModels });
  const localExists = (rel: string) => fs.existsSync(path.join(root, 'library', rel));
  refreshLibraryFlags(built.index, localExists);

  writeJsonFile(path.join(root, 'metadata/groups.json'), built.groupsFile);
  writeJsonFile(path.join(root, 'metadata/catalog.json'), { version: 1, game: 'kyonyuburstx', stats: built.index.stats, updatedAt: new Date().toISOString() });
  writeJsonFile(path.join(root, 'library/index.json'), built.index);
  const storiesDir = path.join(root, 'library/stories');
  if (fs.existsSync(storiesDir)) fs.rmSync(storiesDir, { recursive: true, force: true });
  fs.mkdirSync(storiesDir, { recursive: true });
  for (const [fileId, story] of Object.entries(built.stories)) {
    writeJsonFile(path.join(storiesDir, `${fileId}.json`), story);
  }

  const prevIndex = readJsonFile<any>(path.join(root, 'metadata/prev-index.json'), null);
  writeJsonFile(path.join(root, 'metadata/prev-index.json'), built.index);
  const prevIds = new Set((prevIndex?.stories || []).map((s: any) => s.id));
  const newStories = prevIndex ? built.index.stories.filter((s: any) => !prevIds.has(s.id)).length : built.index.stories.length;
  return {
    index: built.index,
    stats: { characters: built.index.characters.length, stories: built.index.stories.length },
    added: newStories,
    newStories,
  };
}

/** Collect local assets for a role (or 'main' for all stories). */
export async function collect(
  root: string,
  options: { roles: string[]; scope: string; retryMissing?: boolean; fetchResource: FetchFn },
): Promise<void> {
  const source = await ensureManifest(root, options.fetchResource);
  const indexPath = path.join(root, 'library/index.json');
  const index = readJsonFile<any>(indexPath, null);
  if (!index) throw new Error('内容库尚未初始化。');

  const scope = collectionScope(options.scope || 'all');
  const roles = (options.roles?.length ? options.roles : ['main']).map(String);
  const isAllRoles = roles.includes('main');

  interface CollectState {
    state: string; phase: string; scope: string; roles: string[];
    targets: number; checked: number; saved: number; skipped: number; failed: number; warnings: number;
    errors: Array<{ error: string }>; started: string; pid: number; finished?: string;
  }
  const statusFile = statusPath(root);
  const state: CollectState = {
    state: 'running', phase: scope, scope, roles, targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0,
    warnings: 0, errors: [] as Array<{ error: string }>, started: new Date().toISOString(), pid: process.pid,
  };
  const save = () => writeJsonFile(statusFile, state);
  save();

  const tasks: Array<{ label: string; run: () => Promise<any> }> = [];
  const seen = new Set<string>();
  const addTask = (key: string, label: string, fn: () => Promise<any>) => {
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push({ label, run: fn });
  };

  const wantPortrait = scope === 'all' || scope === 'portraits';
  const wantVoices = scope === 'all' || scope === 'voices';
  const wantStoryAssets = scope !== 'portraits' && scope !== 'motions' && scope !== 'cg';

  for (const c of index.characters || []) {
    if (c.id === 'main') continue;
    if (!isAllRoles && !roles.includes(c.id)) continue;
    if (wantPortrait) {
      addTask(`portrait|${c.id}`, `立绘 ${c.name || c.id}`, () => source.resolve('portrait', c.id));
      addTask(`icon|${c.id}`, `头像 ${c.name || c.id}`, () => source.resolve('icon', c.id));
    }
    if (wantVoices) {
      for (const v of c.voices || []) {
        addTask(`voice|${v.tag}`, `语音 ${v.tag}`, () => source.resolve('voice', v.tag));
      }
    }
    if (scope === 'all' || scope === 'motions' || scope === 'cg') {
      if (scope !== 'cg') {
        for (const m of c.motions || []) {
          const key = m.spineKey || m.cgId || m.id;
          addTask(`spine|${key}`, `动态模型 ${m.label || key}`, () => source.resolve('spine', key));
        }
      }
      if (scope !== 'motions') {
        for (const cg of c.cg || []) {
          addTask(`cg|${cg.tag}|${cg.pack || ''}`, `CG ${cg.label || cg.tag}`, () => source.resolve('cg', cg.tag, { variant: cg.pack || '' }));
        }
      }
    }
  }

  if (wantStoryAssets) {
    const storyTargets = (index.stories || []).filter((s: any) =>
      isAllRoles || s.character === roles[0] || roles.includes(s.character) || (s.characters || []).some((id: string) => roles.includes(id)),
    );
    for (const st of storyTargets) {
      const fileId = String(st.file || '').replace(/^stories\//, '').replace(/\.json$/i, '');
      const storyData = readJsonFile<any>(path.join(root, 'library', 'stories', `${fileId}.json`), null);
      if (!storyData?.assets) continue;
      const a = storyData.assets;
      if (scope === 'all' || scope === 'stories') {
        for (const b of a.bgs || []) {
          addTask(`bg|${b.tag}|${b.pack || ''}`, `背景 ${b.tag}`, () => source.resolve('bg', b.tag, { variant: b.pack || '' }));
        }
        for (const cg of a.cgs || []) {
          addTask(`cg|${cg.tag}|${cg.pack || ''}`, `CG ${cg.tag}`, () => source.resolve('cg', cg.tag, { variant: cg.pack || '' }));
        }
        for (const dc of a.dcgs || []) {
          addTask(`spine|${dc}`, `动态CG ${dc}`, () => source.resolve('spine', dc));
        }
        for (const g of a.stands || []) {
          addTask(`portrait|${g}`, `剧情立绘 ${g}`, () => source.resolve('portrait', g));
        }
        for (const bm of a.bgms || []) {
          addTask(`bgm|${bm}`, `BGM ${bm}`, () => source.resolve('bgm', bm));
        }
        for (const se of a.se || []) {
          addTask(`se|${se}`, `SE ${se}`, () => source.resolve('se', se));
        }
        for (const fr of storyData.frames || []) {
          if (fr.voice) addTask(`svoice|${fr.voicePack || ''}|${fr.voice}`, `剧情语音 ${fr.voice}`, () => source.resolve('voice', fr.voice, { variant: fr.voicePack || '' }));
          if (fr.bgv?.tag) addTask(`bgv|${fr.bgv.pack}|${fr.bgv.tag}`, `环境人声`, () => source.resolve('bgv', fr.bgv.tag, { variant: fr.bgv.pack }));
        }
      }
    }
  }

  state.targets = tasks.length;
  save();
  await mapLimit(tasks, 6, async t => {
    try {
      await t.run();
      state.saved++;
    } catch (err: any) {
      state.failed++;
      if (state.errors.length < 30) state.errors.push({ error: `${t.label}: ${err?.message || err}` });
    } finally {
      state.checked++;
      if (state.checked % 20 === 0 || state.checked === state.targets) save();
    }
  });

  // Refresh collected flags & counts in library/index.json
  const freshIndex = readJsonFile<any>(indexPath, index);
  refreshLibraryFlags(freshIndex, rel => fs.existsSync(path.join(root, 'library', rel)));
  let cgLocal = 0, spineLocal = 0;
  try {
    cgLocal = fs.readdirSync(path.join(root, 'library/media/cg')).filter(f => f.endsWith('.webp')).length;
  } catch { /* none */ }
  try {
    spineLocal = fs.readdirSync(path.join(root, 'library/media/spine'), { withFileTypes: true }).filter(d => d.isDirectory()).length;
  } catch { /* none */ }
  freshIndex.stats = { ...freshIndex.stats, cg: cgLocal, motions: spineLocal };
  writeJsonFile(indexPath, freshIndex);

  state.state = 'ready';
  if (state.failed > 0) state.state = state.saved > 0 ? 'partial' : 'failed';
  state.phase = 'done';
  state.finished = new Date().toISOString();
  save();
}
