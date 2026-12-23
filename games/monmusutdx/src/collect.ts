import path from 'node:path';
import { Resources, eachLimit, writeJson, validRoleId, STATUS_FILE } from './resources.ts';
import { readCatalog, prepareCatalog } from './catalog.ts';
import { extract } from './extract.ts';

export function collectionScope(value: unknown = 'all') {
  if (typeof value !== 'string' || !['all', 'catalog', 'portraits', 'cg', 'motions', 'voices', 'stories'].includes(value)) {
    throw new Error('下载分类无效。');
  }
  return value;
}

function bundlesFor(role: any, scope: string) {
  const keys: string[] = [];
  const add = (items: any[] | undefined) => {
    for (const item of items || []) if (item?.bundle) keys.push(item.bundle);
  };
  if (scope === 'catalog') {
    add(role.portraits);
    add(role.stories);
    return keys;
  }
  if (scope === 'all' || scope === 'portraits') {
    add(role.portraits);
    add(role.poses);
  }
  if (scope === 'all' || scope === 'motions') add(role.motions);
  if (scope === 'all' || scope === 'voices') add(role.voices);
  if (scope === 'all' || scope === 'stories' || scope === 'cg' || scope === 'voices') add(role.stories);
  return keys;
}

export async function collect(root: string, options: any = {}) {
  const resources = new Resources(root, options.fetchResource);
  const scope = collectionScope(options.scope);
  let roles: string[] = options.roles || [];
  const state: any = {
    state: 'running', scope, roles, pid: process.pid, targets: 0, checked: 0, failed: 0, errors: []
  };
  const publish = () => writeJson(path.join(root, STATUS_FILE), state);
  publish();
  try {
    await resources.ensureAblist(scope === 'catalog');
    let catalog = readCatalog(root);
    if (scope === 'catalog') {
      state.phase = 'catalog'; publish();
      const known = new Set((catalog.characters || []).map((c: any) => c.id));
      catalog = await prepareCatalog(root, { resources, refresh: true });
      const added = catalog.characters.filter((c: any) => !known.has(c.id)).map((c: any) => c.id);
      state.addedIds = added; state.added = added.length;
    } else {
      if (!catalog.characters?.length) {
        state.phase = 'catalog'; publish();
        catalog = await prepareCatalog(root, { resources });
      }
      if (!roles.length) roles = catalog.characters.map((c: any) => c.id);
      if (roles.some(id => !validRoleId(id) || !catalog.characters.some((c: any) => c.id === id))) {
        throw new Error('角色未被索引。');
      }
    }
    const selected = scope === 'catalog'
      ? catalog.characters
      : catalog.characters.filter((c: any) => roles.includes(c.id));
    const pending = [...new Set<string>(selected.flatMap((role: any) => bundlesFor(role, scope))
      .filter((key: string) => key && !resources.file(key)))];
    if (pending.length) {
      state.phase = scope === 'catalog' ? 'catalog' : scope;
      state.targets += pending.length; publish();
      await eachLimit(pending, async (key: string) => {
        try { await resources.get(key); }
        catch (error) { state.failed++; state.errors.push({ bundle: key, error: error.message }); }
        finally { state.checked++; publish(); }
      }, 3);
      resources.save();
    }
    state.phase = 'extracting'; publish();
    const index = await extract(root, () => {}, {
      resources, allowDownload: scope !== 'catalog',
      roles: selected.map((role: any) => role.id), scope
    });
    state.failed += index.issues.length;
    state.errors.push(...index.issues);
    state.stats = index.stats;
    state.state = state.failed ? 'partial' : 'ready';
    state.finished = new Date().toISOString();
    publish();
    return state;
  } catch (error) {
    state.state = 'failed'; state.error = error.message; publish();
    throw error;
  } finally {
    resources.save();
  }
}

if (require.main === module) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i < 0 ? undefined : process.argv[i + 1];
  };
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/monmusutdx');
  require('../../../app/projects.ts').withPackLock(root, () => collect(root, {
    roles: (arg('--roles') || '').split(',').filter(Boolean), scope: arg('--scope')
  })).then((result: any) => {
    console.log(JSON.stringify(result));
    if (result.failed) process.exitCode = 1;
  }).catch((error: any) => { console.error(error.message); process.exitCode = 1; });
}
