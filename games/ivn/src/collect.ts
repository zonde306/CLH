import path from 'node:path';
import { Resources, eachLimit, readJson, writeJson, validId } from './resources.ts';
import { readCatalog, prepareCatalog } from './catalog.ts';
import { extract, exportAssets, roleAssetIds, selectScopes } from './extract.ts';
import { programFromScripts, scriptAssetId, scriptNamesFromLines } from './story.ts';

export function collectionScope(value: unknown = 'all') {
  if (typeof value !== 'string' || !['all', 'catalog', 'portraits', 'cg', 'motions', 'stories', 'voices'].includes(value)) throw new Error('下载分类无效。');
  return value;
}
export async function collect(root: string, options: any = {}) {
  const resources = new Resources(root, options.fetchResource), scope = collectionScope(options.scope), roles: string[] = options.roles || [];
  const state: any = { state: 'running', scope, roles, pid: process.pid, targets: 0, checked: 0, failed: 0, errors: [] };
  const publish = () => writeJson(path.join(root, 'state/ivn-status.json'), state); publish();
  try {
    let catalog = readCatalog(root);
    if (catalog.version !== 2 && scope !== 'catalog') {
      state.phase = 'catalog'; publish(); catalog = await prepareCatalog(root, { resources });
    }
    if (scope === 'catalog') {
      state.type = 'catalog'; state.phase = 'catalog'; publish();
      const known = new Set(catalog.characters.map((c: any) => c.id));
      catalog = await prepareCatalog(root, { resources, refresh: true });
      state.addedIds = catalog.characters.filter((c: any) => !known.has(c.id)).map((c: any) => c.id);
      state.added = state.addedIds.length;
    } else if (!roles.length || roles.some(id => !validId(id) || !catalog.characters.some((c: any) => c.id === id))) throw new Error('角色未被索引。');
    const selected = scope === 'catalog' ? catalog.characters : catalog.characters.filter((c: any) => roles.includes(c.id));
    const visited = new Set<string>();
    async function download(assetIds: string[], phase: string) {
      const bundles = [...new Set<string>(assetIds.filter(Boolean).flatMap((id: string) => catalog.assets[id]?.bundles || []))].filter(b => !visited.has(b));
      if (!bundles.length) return;
      state.phase = phase; state.targets += bundles.length; publish();
      await eachLimit(bundles, async name => {
        visited.add(name);
        try { await resources.get(name); }
        catch (error) { state.failed++; state.errors.push({ bundle: name, error: error.message }); }
        finally { state.checked++; publish(); }
      }, 2); resources.save();
    }
    const initialIds = scope === 'catalog' ? selected.map((c: any) => c.iconAsset) : selected.flatMap((c: any) => roleAssetIds(c, scope));
    await download(initialIds, scope === 'catalog' ? 'icons' : scope);
    if (['all', 'stories'].includes(scope)) {
      const linesByScript = new Map<string, any[]>(), processed = new Set<string>();
      let queue = [...new Set<string>(selected.flatMap((c: any) => (c.stories || []).map((s: any) => s.scriptName).filter(Boolean)))];
      while (queue.length) {
        const names = queue.filter(name => !processed.has(name)); queue = [];
        if (!names.length) break;
        const ids = names.map(name => { processed.add(name); return scriptAssetId(catalog, name); }).filter(Boolean);
        await download(ids, 'stories');
        const result = await exportAssets(root, ids, resources, catalog);
        for (const name of names) {
          const id = scriptAssetId(catalog, name); if (!id) continue;
          const file = result.saved[id]?.script;
          if (!file) continue;
          const data = readJson(path.join(root, 'library', file));
          const lines = Array.isArray(data) ? data : (data?.lines || []);
          if (!Array.isArray(lines)) continue;
          linesByScript.set(name, lines);
          for (const ref of scriptNamesFromLines(lines)) if (!processed.has(ref) && !queue.includes(ref)) queue.push(ref);
        }
      }
      const mediaIds = new Set<string>();
      for (const role of selected) for (const story of role.stories || []) {
        if (!story.scriptAsset) continue;
        const scripts: Record<string, any[]> = {}, seen = new Set<string>(), pending = [story.scriptName];
        while (pending.length) {
          const name = pending.shift()!; if (seen.has(name)) continue; seen.add(name);
          const lines = linesByScript.get(name); if (!lines) continue;
          scripts[name] = lines;
          for (const ref of scriptNamesFromLines(lines)) if (!seen.has(ref)) pending.push(ref);
        }
        const program = programFromScripts(scripts, catalog, story.scriptName, role.id);
        for (const id of program.resources) mediaIds.add(id);
      }
      await download([...mediaIds], 'stories');
    }
    if (scope !== 'catalog') selectScopes(root, roles, scope);
    state.phase = 'extracting'; publish();
    const index = await extract(root, () => {}, { resources });
    state.failed += index.issues.length; state.errors.push(...index.issues); state.stats = index.stats;
    state.state = state.failed ? 'partial' : 'ready'; state.finished = new Date().toISOString(); publish(); return state;
  } catch (error) { state.state = 'failed'; state.error = error.message; publish(); throw error; }
  finally { resources.save(); }
}
if (require.main === module) {
  const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/ivn');
  require('../../../app/projects.ts').withPackLock(root, () => collect(root, { roles: (arg('--roles') || '').split(',').filter(Boolean), scope: arg('--scope') })).then((result: any) => { console.log(JSON.stringify(result)); if (result.failed) process.exitCode = 1; }).catch((error: any) => { console.error(error.message); process.exitCode = 1; });
}
