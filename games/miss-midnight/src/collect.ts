'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { downloadUrls } = require('../../../app/download.ts');
const { fetchPublicResource } = require('../../../app/public-fetch.ts');
const { readCatalog, readJson, writeJson, canonicalId, collectionScope, roleSpecs, allowedAssetUrl } = require('./catalog.ts');
const { extract } = require('./extract.ts');

async function collect(root: string, { roles, scope = 'all', retryMissing = false, fetchResource = fetchPublicResource, extractResources = extract }: any = {}) {
  scope = collectionScope(scope);
  const catalog = readCatalog(root);
  if (!Array.isArray(roles) || !roles.length || roles.some(id => !canonicalId(id))) throw new Error('请指定午夜少女R角色编号。');
  roles = [...new Set(roles.map(id => canonicalId(id)))];
  if (roles.some(id => !catalog.characters.some(character => character.id === id))) throw new Error('角色未被索引。');

  const library = readJson(path.join(root, 'library/index.json'), { characters: [] });
  const saved = new Map<any, any>((library.characters || []).map(character => [character.id, character]));
  const selected = catalog.characters.filter(character => roles.includes(character.id));
  const icons = selected.flatMap(character => {
    if (!character.icon) return [];
    const previous = saved.get(character.id);
    const missing = !previous?.icon || !fs.existsSync(path.join(root, 'library', previous.icon));
    return missing ? [character.icon] : [];
  });
  const iconUrls = new Set(icons.map(spec => spec.url));
  const queue = [...new Map([
    ...icons,
    ...selected.flatMap(character => roleSpecs(character, scope))
  ].filter(spec => spec && allowedAssetUrl(spec.url)).map(spec => [spec.url, spec])).values()];
  if (queue.some(spec => !['image', 'audio'].includes(spec.kind))) throw new Error('午夜少女R 资源类型无效。');

  const directory = path.join(root, 'state');
  fs.mkdirSync(directory, { recursive: true });
  const statusFile = path.join(directory, 'miss-midnight-status.json');
  const unavailableFile = path.join(directory, 'miss-midnight-unavailable.json');
  const unavailable = readJson(unavailableFile, {});
  const absent = new Set<string>();
  const targets = queue.filter(spec => iconUrls.has(spec.url) || retryMissing || !unavailable[spec.url]);
  const state: any = {
    state: 'running', phase: scope, scope, roles,
    targets: targets.length, checked: 0, saved: 0, skipped: 0, failed: 0,
    unavailable: queue.length - targets.length, errors: [],
    started: new Date().toISOString(), pid: process.pid
  };
  const persist = () => writeJson(statusFile, state);
  persist();
  try {
    const result = targets.length ? await downloadUrls(root, targets, {
      maxBytes: 128 * 1024 * 1024,
      concurrency: 2,
      fetchResource: async (url, options) => {
        const response = await fetchResource(url, options);
        if ([403, 404, 410].includes(response.status) && !iconUrls.has(url)) {
          absent.add(url);
          unavailable[url] = { status: response.status, checked: new Date().toISOString() };
        } else if (response.status === 200) delete unavailable[url];
        return response;
      },
      onProgress: (progress: any) => {
        Object.assign(state, { checked: progress.done, saved: progress.saved, skipped: progress.skipped, failed: progress.failed });
        persist();
      }
    }) : { saved: 0, skipped: 0, failed: 0, errors: [], done: 0 };
    writeJson(unavailableFile, unavailable);
    state.phase = 'extracting';
    persist();
    const index = await extractResources(root, undefined, { roles, scope });
    const issues = (index.issues || []).filter((issue: any) => !issue.character || roles.includes(issue.character));
    const errors = [...result.errors.filter((error: any) => !absent.has(error.url)), ...issues];
    Object.assign(state, {
      state: errors.length ? 'partial' : 'ready',
      checked: result.done,
      saved: result.saved,
      skipped: result.skipped,
      unavailable: state.unavailable + absent.size,
      failed: errors.length,
      errors,
      stats: index.stats,
      finished: new Date().toISOString()
    });
    persist();
    return state;
  } catch (error) {
    Object.assign(state, { state: 'failed', error: error.message, finished: new Date().toISOString() });
    persist();
    throw error;
  }
}

if (require.main === module) {
  const option = (flag: string) => {
    const index = process.argv.indexOf(flag);
    return index < 0 ? undefined : process.argv[index + 1];
  };
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/miss-midnight');
  require('../../../app/projects.ts').withPackLock(root, () => collect(root, {
    roles: option('--roles')?.split(','),
    scope: option('--scope'),
    retryMissing: process.argv.includes('--retry-missing')
  })).then((result: any) => {
    console.log(JSON.stringify(result));
    if (result.failed) process.exitCode = 1;
  }).catch((error: any) => {
    console.error(error.stack);
    process.exitCode = 1;
  });
}

export { collect, collectionScope };
