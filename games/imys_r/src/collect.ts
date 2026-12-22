import fs from 'node:fs';
import path from 'node:path';
import { downloadUrls } from '../../../app/download.ts';
import { loadPack, routeKey } from '../../../app/pack.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import {
  applyNamesToCatalog, backgroundAsset, canonicalId, collectionScope, readCatalog, readNames, readStoryMeta,
  scopeForRole, storyDisplayTitle, writeCatalog, writeNames, writeStoryMeta
} from './catalog.ts';
import { syncCatalog } from './catalog-sync.ts';
import {
  assetUrl, decryptBundle, decryptedPath, readJson, resolveAssetVersion, soundAssetUrl,
  soundManifestUrl, storySortKey, storySoundPath, writeJson
} from './source.ts';
import { parseStory, storyBackgroundIds, storyStageCodes, storyVoiceIds } from './story.ts';
import { runPython } from './unity.ts';
import { extract } from './extract.ts';

function validDecrypted(file: string) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < 16) return false;
    const handle = fs.openSync(file, 'r');
    const head = Buffer.alloc(7);
    try { fs.readSync(handle, head, 0, 7, 0); } finally { fs.closeSync(handle); }
    return head.toString('latin1') === 'UnityFS';
  } catch { return false; }
}

export async function collect(root: string, { roles, scope = 'all', fetchResource, extractResources = extract }: any = {}) {
  scope = collectionScope(scope);
  let catalog = readCatalog(root);
  if (!Array.isArray(roles) || !roles.length || roles.some(id => !canonicalId(id))) throw new Error('请指定 imys_r 角色编号。');
  roles = [...new Set(roles.map(id => canonicalId(id)))];
  if (roles.some(id => !catalog.characters.some((character: any) => character.id === id))) throw new Error('角色未被索引。');

  const statusFile = path.join(root, 'state/imys-status.json');
  const state: any = {
    state: 'running', phase: scope, scope, roles, targets: 0, checked: 0, saved: 0, skipped: 0,
    failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid
  };
  const persist = () => writeJson(statusFile, state);
  persist();

  try {
    // Keep the catalog in step with the public asset version before downloading.
    const latest = await resolveAssetVersion(fetchResource, catalog.version || '');
    if (latest && latest !== catalog.version) {
      state.phase = 'version';
      persist();
      await syncCatalog(root, { fetchResource, version: latest, onProgress: (patch: any) => {
        if (patch.phase) state.phase = patch.phase;
        persist();
      } });
      catalog = readCatalog(root);
      if (roles.some(id => !catalog.characters.some((character: any) => character.id === id))) throw new Error('角色未被索引。');
    }
    if (!catalog.backgrounds) {
      state.phase = 'catalog';
      persist();
      await syncCatalog(root, { fetchResource, version: catalog.version, onProgress: (patch: any) => {
        if (patch.phase) state.phase = patch.phase;
        persist();
      } });
      catalog = readCatalog(root);
    }

    const tasks: any[] = [];
    const addTask = (task: any) => tasks.push({
      ...task,
      url: assetUrl(catalog.version, task.asset.name, task.asset.hash),
      decrypted: decryptedPath(root, task.asset.name, task.asset.hash)
    });
    for (const role of catalog.characters.filter((character: any) => roles.includes(character.id))) {
      const resolvedScope = scopeForRole(role, scope);
      if (role.id === 'main') {
        for (const story of role.stories || []) {
          if (!story || !story.asset || !story.hash) continue;
          addTask({
            kind: 'story', id: story.id, storyId: story.id, bucket: 'main', roleId: 'main', label: story.id,
            asset: { name: story.asset, hash: story.hash }, scope: resolvedScope
          });
        }
        continue;
      }
      if (scope !== 'stories' && scope !== 'cg') {
        if (role.tati) addTask({ kind: 'tati', id: role.id, roleId: role.id, label: role.tati.name, asset: role.tati, scope: resolvedScope });
        if (role.icon) addTask({ kind: 'icon', id: role.id, roleId: role.id, label: role.icon.name, asset: role.icon, scope: resolvedScope });
      }
      if (scope === 'all' || scope === 'cg') {
        for (const cg of role.cg || []) {
          if (!cg || !cg.name || !cg.hash) continue;
          addTask({
            kind: 'cg', id: `cg:${role.id}:${cg.name}`, roleId: role.id, label: cg.name,
            asset: cg, scope: resolvedScope
          });
        }
      }
      if (scope === 'all' || scope === 'stories') {
        for (const story of role.stories || []) {
          if (!story || !story.asset || !story.hash) continue;
          addTask({
            kind: 'story', id: story.id, storyId: story.id, bucket: 'favorite', roleId: role.id, label: story.id,
            asset: { name: story.asset, hash: story.hash }, scope: resolvedScope
          });
        }
      }
    }
    const uniqueTasks = [...new Map(tasks.map(task => [task.decrypted, task])).values()];
    const cachedTasks = uniqueTasks.filter(task => validDecrypted(task.decrypted));
    const pendingTasks = uniqueTasks.filter(task => !validDecrypted(task.decrypted));
    const cachedCount = cachedTasks.length;
    state.phase = uniqueTasks.some(task => task.kind === 'story') ? 'stories' : 'portraits';
    Object.assign(state, { targets: uniqueTasks.length, checked: cachedCount, saved: 0, skipped: cachedCount, failed: 0, errors: [] });
    persist();

    const result: any = { done: 0, saved: 0, skipped: 0, failed: 0, errors: [] };
    if (pendingTasks.length) {
      const downloadResult = await downloadUrls(root, pendingTasks.map(task => ({ url: task.url })), {
        fetchResource,
        maxBytes: 160 * 1024 * 1024,
        concurrency: pendingTasks.some(task => task.kind === 'story') ? 4 : 2,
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
      });
      Object.assign(result, downloadResult);
    }

    const errors: any[] = [];
    const failedUrls = new Set<string>((result.errors || []).map((item: any) => item.url).filter(Boolean));
    const taskByUrl = new Map<string, any>(pendingTasks.map(task => [task.url, task]));
    for (const item of result.errors || []) {
      const task = taskByUrl.get(item.url);
      errors.push({ character: task?.roleId, resource: task?.label || item.url, error: item.error || '下载失败。' });
    }
    const pack = loadPack(path.join(root, 'cache'));
    const recordFor = (url: string) => (pack.manifest.routes[routeKey('GET', url)] || []).findLast((record: any) =>
      record && record.status === 200 && /^[a-f0-9]{64}$/.test(record.body || ''));
    for (const task of pendingTasks) {
      if (failedUrls.has(task.url)) continue;
      const record = recordFor(task.url);
      if (!record) {
        errors.push({ character: task.roleId, resource: task.label, error: '加密资源缓存缺失。' });
        continue;
      }
      try {
        const encrypted = fs.readFileSync(path.join(pack.root, 'bodies', record.body));
        const decrypted = decryptBundle(encrypted);
        fs.mkdirSync(path.dirname(task.decrypted), { recursive: true });
        writeAtomicFileSync(task.decrypted, decrypted);
      } catch (error) {
        errors.push({ character: task.roleId, resource: task.label, error: error?.message || String(error) });
      }
    }

    const storyTasks = uniqueTasks.filter(task => task.kind === 'story');
    if (storyTasks.length) {
      state.phase = 'stories';
      state.checked = state.targets;
      state.errors = errors.slice(0, 40);
      state.failed = errors.length;
      persist();
      const storyMeta = readStoryMeta(root);
      const names = readNames(root);
      const storyRoot = path.join(root, 'library/stories');
      const scriptDir = path.join(root, 'cache/scripts');
      fs.mkdirSync(storyRoot, { recursive: true });
      fs.mkdirSync(scriptDir, { recursive: true });
      const needsParse = storyTasks.filter((task: any) => {
        const storyFile = path.join(storyRoot, task.bucket || 'main', `${task.id}.json`);
        if (!validDecrypted(task.decrypted)) return false;
        if (!fs.existsSync(storyFile)) return true;
        if (fs.statSync(storyFile).mtimeMs < fs.statSync(task.decrypted).mtimeMs) return true;
        const existingStory = readJson(storyFile, null);
        if (!existingStory || existingStory.formatVersion !== 2) return true;
        const meta = storyMeta[task.id];
        return !meta || !meta.chapter;
      });
      const voteTotals: Record<string, Record<string, number>> = {};
      const parsedUpdates = new Map<string, any>();
      const chunkSize = 48;
      for (let start = 0; start < needsParse.length; start += chunkSize) {
        const chunk = needsParse.slice(start, start + chunkSize);
        const items = chunk.map((task: any) => ({
          id: task.id,
          source: task.decrypted,
          output: path.join(scriptDir, `${task.id}-${task.asset.hash}.txt`)
        }));
        const textResult = await runPython('unity_export.py', { command: 'scenario', items }, { timeoutMs: 5 * 60 * 1000 });
        const byId = new Map<string, any>((textResult?.items || []).map((item: any) => [item.id, item]));
        for (const task of chunk) {
          const item = byId.get(task.id);
          if (!item || item.error || !item.file || !fs.existsSync(item.file)) {
            errors.push({ character: 'main', resource: task.id, error: item?.error || '剧本文本提取失败。' });
            continue;
          }
          try {
            const text = fs.readFileSync(item.file, 'utf8');
            const parsed = parseStory(text, task.asset.name);
            const previous = storyMeta[task.id] || {};
            const sibling = storyMeta[task.id.replace(/_(\d+)$/, '_1')] || {};
            const chapter = parsed.chapter || previous.chapter || sibling.chapter || '';
            const storyTitle = parsed.storyTitle || previous.title || sibling.title || '';
            const story = {
              ...parsed,
              chapter,
              storyTitle,
              title: [chapter, storyTitle].filter(Boolean).join(' ') || task.id,
              order: storySortKey(task.asset.name, chapter)
            };
            writeJson(path.join(storyRoot, task.bucket || 'main', `${task.id}.json`), story);
            storyMeta[task.id] = { title: storyTitle, chapter };
            parsedUpdates.set(task.id, story);
            for (const [code, votes] of Object.entries(parsed.speakerVotes || {})) {
              voteTotals[code] = voteTotals[code] || {};
              for (const [speaker, count] of Object.entries(votes as Record<string, number>)) {
                voteTotals[code][speaker] = (voteTotals[code][speaker] || 0) + count;
              }
            }
          } catch (error) {
            errors.push({ character: 'main', resource: task.id, error: error?.message || String(error) });
          }
        }
        state.phase = 'stories';
        state.checked = state.targets;
        state.errors = errors.slice(0, 40);
        state.failed = errors.length;
        persist();
      }
      for (const [code, votes] of Object.entries(voteTotals)) {
        const sorted = Object.entries(votes).sort((a, b) => b[1] - a[1]);
        const speaker = sorted[0]?.[0];
        if (!speaker) continue;
        if (!names.code[code]) names.code[code] = speaker;
        const base = code.slice(0, 3);
        if (!names.base[base]) names.base[base] = speaker;
      }
      writeNames(root, names);
      writeStoryMeta(root, storyMeta);
      const current = readCatalog(root);
      const main = current.characters.find((character: any) => character.id === 'main');
      if (main) {
        for (const story of main.stories || []) {
          const parsed = parsedUpdates.get(story.id);
          const meta = storyMeta[story.id];
          story.chapter = parsed?.chapter || meta?.chapter || story.chapter || '';
          story.storyTitle = parsed?.storyTitle || meta?.title || story.storyTitle || '';
          story.title = storyDisplayTitle(story.id, { title: story.storyTitle, chapter: story.chapter });
          story.order = storySortKey(story.asset, story.chapter);
        }
        (main.stories || []).sort((a: any, b: any) => String(a.order || '').localeCompare(String(b.order || '')));
      }
      for (const role of current.characters) {
        if (role.kind !== 'character' || !(role.stories || []).length) continue;
        for (const story of role.stories) {
          const parsed = parsedUpdates.get(story.id);
          const meta = storyMeta[story.id];
          if (!parsed && !meta) continue;
          story.chapter = parsed?.chapter || meta?.chapter || story.chapter || '';
          story.storyTitle = parsed?.storyTitle || meta?.title || story.storyTitle || '';
          story.title = storyDisplayTitle(story.id, { title: story.storyTitle, chapter: story.chapter });
        }
        role.stories.sort((a: any, b: any) => String(a.order || '').localeCompare(String(b.order || '')));
      }
      applyNamesToCatalog(current, names);
      writeCatalog(root, current);
    } else if (errors.some((item: any) => item.character !== 'main')) {
      const names = readNames(root);
      const current = readCatalog(root);
      applyNamesToCatalog(current, names);
      writeCatalog(root, current);
    }

    catalog = readCatalog(root);
    const storyRecords: any[] = [];
    const seenStories = new Set<string>();
    const addStoryRecord = (bucket: string, id: string, roleId: string) => {
      if (!id || seenStories.has(id)) return;
      const file = path.join(root, 'library/stories', bucket, `${id}.json`);
      const story = readJson(file, null);
      if (!story || !Array.isArray(story.steps)) return;
      seenStories.add(id);
      storyRecords.push({ id, bucket, roleId, file, story });
    };
    for (const role of catalog.characters.filter((character: any) => roles.includes(character.id))) {
      if (role.id === 'main') {
        const directory = path.join(root, 'library/stories/main');
        if (fs.existsSync(directory)) {
          for (const name of fs.readdirSync(directory).filter((item: string) => item.endsWith('.json')).sort()) {
            addStoryRecord('main', name.replace(/\.json$/, ''), 'main');
          }
        }
      } else {
        for (const story of role.stories || []) addStoryRecord('favorite', story.id, role.id);
      }
    }

    const downloadExtra = async (items: any[], phase: string, concurrency = 3) => {
      const pending = items.filter((item: any) => !fs.existsSync(item.local || item.decrypted));
      if (!pending.length) return;
      state.phase = phase;
      persist();
      const resultExtra = await downloadUrls(root, pending.map((item: any) => ({ url: item.url })), {
        fetchResource,
        maxBytes: 160 * 1024 * 1024,
        concurrency,
        timeoutMs: 300000,
        onProgress: (progress: any) => { state.bytes = progress.bytes; persist(); }
      });
      const failed = new Set<string>((resultExtra.errors || []).map((item: any) => item.url).filter(Boolean));
      const freshPack = loadPack(path.join(root, 'cache'));
      const freshBody = (url: string) => {
        const record = (freshPack.manifest.routes[routeKey('GET', url)] || []).findLast((item: any) =>
          item && item.status === 200 && /^[a-f0-9]{64}$/.test(item.body || ''));
        return record ? path.join(freshPack.root, 'bodies', record.body) : '';
      };
      for (const item of pending) {
        if (failed.has(item.url)) {
          errors.push({ character: item.roleId || 'background', resource: item.label || item.id, error: '下载失败。' });
          continue;
        }
        try {
          const body = freshBody(item.url);
          if (!body) throw new Error('资源缓存缺失。');
          const encrypted = fs.readFileSync(body);
          const output = item.decrypted ? decryptBundle(encrypted) : encrypted;
          fs.mkdirSync(path.dirname(item.local || item.decrypted), { recursive: true });
          writeAtomicFileSync(item.local || item.decrypted, output);
        } catch (error) {
          errors.push({ character: item.roleId || 'background', resource: item.label || item.id, error: error?.message || String(error) });
        }
      }
    };

    // Favorite stories often reference the same character's other outfit bundles;
    // fetch those tati bundles as well so story playback shows the exact costume.
    let extractRoles = [...roles];
    if (scope === 'all' || scope === 'stories') {
      const selectedBases = new Set(roles.filter((id: string) => id !== 'main').map((id: string) => id.slice(0, 3)));
      const referenced = new Set<string>();
      for (const record of storyRecords) {
        for (const code of storyStageCodes(record.story)) {
          if (selectedBases.has(code.slice(0, 3))) referenced.add(code);
        }
      }
      const extraRoles = catalog.characters.filter((role: any) =>
        referenced.has(role.id) && !roles.includes(role.id) && role.tati?.name && role.tati?.hash
      );
      if (extraRoles.length) {
        const extraTasks = extraRoles.map((role: any) => ({
          kind: 'tati', id: role.id, roleId: role.id, label: role.tati.name, asset: role.tati,
          url: assetUrl(catalog.version, role.tati.name, role.tati.hash),
          decrypted: decryptedPath(root, role.tati.name, role.tati.hash)
        })).filter((item: any) => !validDecrypted(item.decrypted));
        if (extraTasks.length) await downloadExtra(extraTasks, 'portraits', 2);
        extractRoles = [...new Set([...extractRoles, ...extraRoles.map((role: any) => role.id)])];
      }
    }

    const backgroundIds = new Set<string>();
    for (const record of storyRecords) for (const id of storyBackgroundIds(record.story)) backgroundIds.add(id);
    const backgroundTasks = [...backgroundIds].map(id => {
      const asset = backgroundAsset(catalog, id);
      if (!asset?.name || !asset?.hash) return null;
      const decrypted = decryptedPath(root, asset.name, asset.hash);
      return { kind: 'background', id, roleId: 'background', label: asset.name, asset, decrypted, url: assetUrl(catalog.version, asset.name, asset.hash) };
    }).filter((item: any) => item && !validDecrypted(item.decrypted)) as any[];
    if (backgroundTasks.length) {
      const uniqueBackgrounds = [...new Map(backgroundTasks.map((item: any) => [item.decrypted, item])).values()];
      await downloadExtra(uniqueBackgrounds, 'backgrounds', 4);
    }

    const soundManifest = new Map<string, any>();
    const soundItems = storyRecords.filter(record => storyVoiceIds(record.story).length && storySoundPath(record.story.asset || '')).map(record => {
      const soundPath = storySoundPath(record.story.asset || '');
      const names = storyVoiceIds(record.story);
      return { record, soundPath, names };
    });
    if (soundItems.length) {
      try {
        const response = await fetchResource(soundManifestUrl(catalog.version), { signal: AbortSignal.timeout(120000) });
        if (response.status === 200) {
          const manifest = await response.json();
          for (const entry of manifest?.entries || []) if (entry?.path) soundManifest.set(String(entry.path), entry);
        }
      } catch (error) {
        errors.push({ character: 'main', resource: 'sound-manifest', error: error?.message || String(error) });
      }
    }
    const voiceJobs = soundItems.map(item => {
      const entry = soundManifest.get(item.soundPath);
      if (!entry?.hash) return null;
      const local = path.join(root, 'cache/audio', `${item.record.id}-${entry.hash}.acb`);
      return { ...item, local, url: soundAssetUrl(catalog.version, item.soundPath, entry.hash) };
    }).filter((item: any) => item) as any[];
    if (voiceJobs.length) {
      const missingAudio = voiceJobs.filter(item => !fs.existsSync(item.local));
      if (missingAudio.length) await downloadExtra(missingAudio, 'voices', 3);
      const voiceChunkSize = 12;
      for (let start = 0; start < voiceJobs.length; start += voiceChunkSize) {
        const chunk = voiceJobs.slice(start, start + voiceChunkSize);
        const items = chunk.map(item => ({ id: item.record.id, source: item.local, outputDir: path.join(root, 'library/audio', item.record.id), names: item.names }));
        state.phase = 'voices';
        state.checked = state.targets;
        state.errors = errors.slice(0, 40);
        state.failed = errors.length;
        persist();
        try {
          const voiceResult = await runPython('unity_export.py', { command: 'voices', items }, { timeoutMs: 10 * 60 * 1000 });
          const byId = new Map<string, any>((voiceResult?.items || []).map((item: any) => [item.id, item]));
          for (const item of chunk) {
            const resultVoice = byId.get(item.record.id);
            if (resultVoice?.error) {
              errors.push({ character: item.record.roleId, resource: `${item.record.id}.acb`, error: resultVoice.error });
              continue;
            }
            const files = new Map<string, string>((resultVoice?.files || []).map((file: any) => [file.name, file.file]));
            const patchSteps = (steps: any[]) => {
              for (const step of steps || []) {
                if (step?.voice && files.has(String(step.voice))) {
                  step.voiceFile = `audio/${item.record.id}/${files.get(String(step.voice))}`;
                }
                if (step?.choices) for (const choice of step.choices) patchSteps(choice?.steps || []);
              }
            };
            patchSteps(item.record.story.steps);
            writeJson(item.record.file, item.record.story);
          }
        } catch (error) {
          errors.push({ character: chunk[0]?.record?.roleId, resource: 'voices', error: error?.message || String(error) });
        }
      }
    }

    state.phase = 'extracting';
    state.checked = state.targets;
    state.saved = result.saved ?? state.saved;
    state.skipped = cachedCount + (result.skipped || 0);
    state.errors = errors.slice(0, 40);
    state.failed = errors.length;
    persist();
    const index = await extractResources(root, undefined, { roles: extractRoles, scope });
    const issues = (index.issues || []).filter((issue: any) => !issue.character || roles.includes(issue.character));
    const allErrors = [...errors, ...issues];
    Object.assign(state, {
      state: allErrors.length ? 'partial' : 'ready',
      phase: 'done',
      errors: allErrors.slice(0, 40),
      failed: allErrors.length,
      stats: index.stats,
      finished: new Date().toISOString()
    });
    persist();
    return state;
  } catch (error) {
    Object.assign(state, { state: 'failed', error: error?.message || String(error), finished: new Date().toISOString() });
    persist();
    throw error;
  }
}

if (require.main === module) {
  const option = (flag: string) => {
    const index = process.argv.indexOf(flag);
    return index < 0 ? undefined : process.argv[index + 1];
  };
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/imys_r');
  require('../../../app/projects.ts').withPackLock(root, () => collect(root, {
    roles: option('--roles')?.split(','),
    scope: option('--scope') || 'all',
    fetchResource: require('../../../app/public-fetch.ts').fetchPublicResource
  })).then((state: any) => {
    console.log(JSON.stringify(state));
    if (state.failed) process.exitCode = 1;
  }).catch((error: any) => {
    console.error(error.stack);
    process.exitCode = 1;
  });
}

