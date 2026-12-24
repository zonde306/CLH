import fs from 'node:fs';
import path from 'node:path';
import { downloadUrls } from '../../../app/download.ts';
import { renameFileSync } from '../../../app/atomic-file.ts';
import { canonicalId, collectionScope, readCatalog, readChainsForRole } from './catalog.ts';
import { syncCatalog, ensureAssetMap } from './catalog-sync.ts';
import { bundleUrlFor, fetchAssetVersions, packBodyPath, writeAssetVersions, writeJson, wrapFetchWithUa } from './source.ts';
import { extract } from './extract.ts';

export function bundleSlug(assetKey: string) {
  return assetKey.toLowerCase().replace(/^patchres\//, '').replace(/\//g, '_').replace(/[^a-z0-9_.-]+/g, '_');
}

export function backgroundAssetKey(versions: Record<string, string>, name: string) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  for (const prefix of ['PatchRes/BG/DialogBG/', 'PatchRes/BG/BattleBG/']) {
    const key = prefix + clean;
    if (bundleUrlFor(versions, key)) return key;
  }
  return null;
}

export async function collect(root: string, { roles, scope = 'all', fetchResource, extractResources = extract }: any = {}) {
  scope = collectionScope(scope);
  let catalog = readCatalog(root);
  if (!Array.isArray(roles) || !roles.length || roles.some((id: any) => !canonicalId(id))) throw new Error('请指定 edensgrenzex 角色编号。');
  roles = [...new Set(roles.map(id => canonicalId(id)))];
  if (!catalog.characters?.length) {
    catalog = await syncCatalog(root, { fetchResource });
  }
  if (roles.some(id => !catalog.characters.some((character: any) => character.id === id))) throw new Error('角色未被索引。');

  const statusFile = path.join(root, 'state/eg-status.json');
  const state: any = {
    state: 'running', phase: scope, scope, roles, targets: 0, checked: 0, saved: 0, skipped: 0,
    failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid
  };
  const persist = () => writeJson(statusFile, state);
  persist();

  try {
    state.phase = 'version';
    persist();
    const fetchImpl = wrapFetchWithUa(fetchResource);
    let versions: Record<string, string>;
    try {
      versions = await fetchAssetVersions(fetchImpl);
      writeAssetVersions(root, versions);
    } catch {
      versions = await ensureAssetMap(root, fetchResource);
    }
    if (String(versions['setting/tw'] || '') !== String(catalog.settingVer || '') || !fs.existsSync(path.join(root, 'cache/tables/chains-summary.json'))) {
      catalog = await syncCatalog(root, { fetchResource: fetchImpl });
      if (roles.some(id => !catalog.characters.some((character: any) => character.id === id))) throw new Error('角色未被索引。');
    }

    const tasks: any[] = [];
    const addTask = (kind: string, assetKey: string, label: string, roleId: string) => {
      const url = bundleUrlFor(versions, assetKey);
      if (!url) return false;
      tasks.push({ kind, assetKey, slug: bundleSlug(assetKey), url, label, roleId });
      return true;
    };

    const chainsByRole = new Map<string, any[]>();
    for (const role of catalog.characters.filter((item: any) => roles.includes(item.id))) {
      const resolvedScope = role.id === 'main' && scope === 'portraits' ? 'stories' : scope;
      if (resolvedScope === 'all' || resolvedScope === 'portraits') {
        if (role.portraitKey) addTask('portrait', role.portraitKey, `${role.name} 立绘`, role.id);
      }
      if (resolvedScope === 'all' || resolvedScope === 'cg') {
        for (const item of role.cg || []) addTask('image', item.key, item.label || item.name, role.id);
      }
      if (resolvedScope === 'all' || resolvedScope === 'stories') {
        const chains = readChainsForRole(root, role.id);
        chainsByRole.set(role.id, chains);
        const cast = new Set<string>();
        const bgs = new Set<string>();
        const voicePacks = new Set<string>();
        const bgms = new Set<string>();
        for (const chain of chains) {
          for (const code of chain.cast || []) cast.add(String(code));
          for (const bg of chain.bgIds || []) bgs.add(String(bg));
          for (const pack of chain.voicePacks || []) voicePacks.add(String(pack));
          if (chain.voiceRefs) for (const pack of Object.keys(chain.voiceRefs)) voicePacks.add(pack);
          for (const bgm of chain.bgmIds || []) bgms.add(String(bgm));
        }
        // Story scripts are generated locally from cached chains; download the visuals shown on stage.
        for (const code of cast) {
          if (/^\d{3,8}$/.test(code)) addTask('portrait', `PatchRes/MERC/PIC/${code}`, `出场立绘 ${code}`, role.id);
        }
        for (const bg of bgs) {
          const key = backgroundAssetKey(versions, bg);
          if (key) addTask('image', key, bg, role.id);
        }
        if (resolvedScope === 'all') {
          for (const pack of voicePacks) addTask('voice', `PatchRes/VOICE/${pack}`, `语音包 ${pack}`, role.id);
          for (const bgm of bgms) addTask('bgm', `PatchRes/BGM/${bgm}`, `BGM ${bgm}`, role.id);
        }
      }
    }

    const uniqueTasks = [...new Map(tasks.map(task => [task.slug, task])).values()];
    const bundleDir = path.join(root, 'cache/bundles');
    fs.mkdirSync(bundleDir, { recursive: true });
    const alreadyMirrored = (task: any, url: string) => {
      const dest = path.join(bundleDir, `${task.slug}.unityfs`);
      if (!fs.existsSync(dest)) return false;
      const cached = packBodyPath(root, url);
      if (!cached) return false;
      try { return fs.statSync(dest).size === fs.statSync(cached).size; } catch { return false; }
    };

    const pending = uniqueTasks.filter(task => !alreadyMirrored(task, task.url));
    const cachedCount = uniqueTasks.length - pending.length;
    state.phase = pending.length ? (scope === 'all' ? 'all' : scope) : 'extract';
    Object.assign(state, { targets: uniqueTasks.length, checked: cachedCount, saved: 0, skipped: cachedCount, failed: 0, errors: [] });
    persist();

    const result = pending.length ? await downloadUrls(root, pending.map(task => ({ url: task.url })), {
      fetchResource: fetchImpl,
      maxBytes: 200 * 1024 * 1024,
      concurrency: 4,
      timeoutMs: 300000,
      onProgress: (progress: any) => {
        Object.assign(state, {
          checked: cachedCount + progress.done,
          saved: progress.saved,
          skipped: cachedCount + progress.skipped,
          failed: progress.failed,
          bytes: progress.bytes
        });
        persist();
      }
    }) : { done: 0, saved: 0, skipped: 0, failed: 0, errors: [] };

    const errors: any[] = (result.errors || []).map((item: any) => {
      const task = pending.find(entry => entry.url === item.url);
      return { character: task?.roleId, resource: task?.label || item.url, error: item.error || '下载失败。' };
    });

    for (const task of uniqueTasks) {
      const bodyFile = packBodyPath(root, task.url);
      if (!bodyFile) continue; // Already reported by downloadUrls if this run failed.
      const dest = path.join(bundleDir, `${task.slug}.unityfs`);
      try {
        if (!alreadyMirrored(task, task.url)) {
          const size = fs.statSync(bodyFile).size;
          if (fs.existsSync(dest) && fs.statSync(dest).size === size) continue;
          const tmp = `${dest}.tmp-${process.pid}`;
          fs.copyFileSync(bodyFile, tmp);
          renameFileSync(tmp, dest);
        }
      } catch (error: any) {
        errors.push({ character: task.roleId, resource: task.label, error: error?.message || String(error) });
      }
    }

    state.phase = 'extract';
    state.checked = state.targets;
    state.errors = errors.slice(0, 40);
    state.failed = errors.length;
    persist();

    const library = await extractResources(root, (progress: any) => {
      Object.assign(state, { phase: progress.phase || state.phase, checked: progress.checked ?? state.checked, targets: progress.targets || state.targets });
      persist();
    }, { roles, scope });

    Object.assign(state, {
      state: errors.length ? 'partial' : 'ready',
      phase: 'done',
      errors: errors.slice(0, 40),
      failed: errors.length,
      saved: result.saved || 0,
      skipped: result.skipped || 0,
      stats: library.stats,
      finished: new Date().toISOString()
    });
    persist();
    return state;
  } catch (error: any) {
    const message = error?.message || String(error);
    persistError(statusFile, state, message);
    throw error;
  }
}

function persistError(statusFile: string, state: any, message: string) {
  try { writeJson(statusFile, { ...state, state: 'failed', error: message, finished: new Date().toISOString() }); }
  catch { /* Best-effort status write. */ }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const id = args[0] || '101001';
  const scope = args[1] || 'all';
  const root = path.resolve(__dirname, '..');
  collect(root, { roles: [id], scope, fetchResource: fetch })
    .then(result => console.log(JSON.stringify({ state: result.state, failed: result.failed, stats: result.stats }, null, 2)))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
