import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalId, collectionScope, readCatalog, scopeForRole, writeCatalog
} from './catalog.ts';
import { syncCatalog } from './catalog-sync.ts';
import { parseStory, storyAnimeAddresses, storyBackgroundIds, storyBgmLabels, storyCgAddresses, storyVoiceNames } from './story.ts';
import { bundleUrl, downloadBundles, readJson, resolveVersion, safeName, writeJson } from './source.ts';
import { runPython } from './unity.ts';
import { extract } from './extract.ts';

const STORY_PREFIX = 'Assets/Scone/Bundle/Adventure/';

function exists(file: string) {
  try { return fs.existsSync(file) && fs.statSync(file).isFile(); } catch { return false; }
}

function relLibrary(root: string, abs: string) {
  return path.relative(path.join(root, 'library'), abs).split(path.sep).join('/');
}

function findAudioOutput(dir: string, fileBase: string) {
  try {
    const found = fs.readdirSync(dir).find(name => name === fileBase || name.startsWith(fileBase + '.'));
    return found ? path.join(dir, found) : '';
  } catch { return ''; }
}

function basenameNoExt(key: string) {
  return String(key || '').split('/').pop()!.replace(/\.[^.]+$/, '');
}

function baseName(key: string) {
  return String(key || '').split('/').pop()!;
}

export async function collect(root: string, {
  roles, scope = 'all', fetchResource, extractResources = extract, onProgress
}: any = {}) {
  scope = collectionScope(scope);
  let catalog = readCatalog(root);
  if (!Array.isArray(roles) || !roles.length || roles.some((id: string) => !canonicalId(id))) {
    throw new Error('请指定 maokarinx 角色编号。');
  }
  roles = [...new Set(roles.map((id: string) => canonicalId(id)))];
  if (roles.some((id: string) => !catalog.characters.some((character: any) => character.id === id))) {
    throw new Error('角色未被索引。');
  }
  for (const role of catalog.characters.filter((character: any) => roles.includes(character.id))) {
    scopeForRole(role, scope);
  }

  const statusFile = path.join(root, 'state/maokarinx-status.json');
  const state: any = {
    state: 'running', phase: scope, scope, roles, targets: 0, checked: 0, saved: 0, skipped: 0,
    failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid
  };
  const persist = () => {
    writeJson(statusFile, state);
    if (typeof onProgress === 'function') onProgress({ ...state });
  };
  persist();

  try {
    const latest = await resolveVersion(fetchResource, catalog.version || '');
    if (latest && latest !== catalog.version) {
      state.phase = 'version';
      persist();
      await syncCatalog(root, { fetchResource, version: latest, onProgress: (patch: any) => {
        if (patch.phase) state.phase = patch.phase;
        persist();
      } });
      catalog = readCatalog(root);
      if (roles.some((id: string) => !catalog.characters.some((character: any) => character.id === id))) {
        throw new Error('角色未被索引。');
      }
    }
    if (!catalog.bgm || !catalog.backgrounds) {
      state.phase = 'catalog';
      persist();
      await syncCatalog(root, { fetchResource, version: catalog.version, onProgress: (patch: any) => {
        if (patch.phase) state.phase = patch.phase;
        persist();
      } });
      catalog = readCatalog(root);
    }

    const version = catalog.version;
    const storyById = new Map<string, any>((catalog.stories || []).map((story: any) => [story.id, story]));
    const imageJobs: any[] = [];
    const audioJobs: any[] = [];
    const storyTasks: any[] = [];
    const animeJobs: any[] = [];
    const seenImages = new Set<string>();
    const seenAudio = new Set<string>();
    const seenStories = new Set<string>();
    const seenAnime = new Set<string>();
    const errors: any[] = [];

    const addImage = (job: any) => {
      const id = String(job.id);
      if (seenImages.has(id)) return;
      seenImages.add(id);
      imageJobs.push({ ...job, url: bundleUrl(version, job.bundle) });
    };
    const addAudio = (job: any) => {
      const id = String(job.id);
      if (seenAudio.has(id)) return;
      seenAudio.add(id);
      audioJobs.push({ ...job, url: bundleUrl(version, job.bundle) });
    };
    const addStory = (story: any) => {
      if (!story || seenStories.has(story.id)) return;
      seenStories.add(story.id);
      storyTasks.push({
        kind: 'story', id: story.id, story, key: story.key, bundle: story.bundle,
        url: bundleUrl(version, story.bundle),
        output: path.join(root, 'cache/scripts', `${safeName(story.id)}.txt`)
      });
    };
    const addAnime = (story: any, name: string, roleId: string) => {
      const bundle = story?.animeBundles?.[name];
      if (!bundle) return;
      const id = `anime:${story.id}:${name}`;
      if (seenAnime.has(id)) return;
      seenAnime.add(id);
      const outputDir = path.join(root, 'library/spine', `${safeName(story.id)}__${safeName(name)}`);
      const modelFile = path.join(outputDir, 'model.json');
      if (exists(path.join(outputDir, 'skeleton.json')) && exists(modelFile)) {
        const existing = readJson(modelFile, null);
        if (Number(existing?.exportVersion || 0) >= 2) return;
      }
      animeJobs.push({
        id, kind: 'anime', roleId, storyId: story.id, name,
        characters: story.characters || [], bundle,
        url: bundleUrl(version, bundle), outputDir
      });
    };
    const addStoryAnime = (story: any, roleId: string) => {
      if (!story) return;
      for (const name of Object.keys(story.animeBundles || {})) addAnime(story, name, roleId);
    };
    const addCg = (cg: any) => {
      if (!cg) return;
      const out = path.join(root, 'library/cgs', `${safeName(cg.id)}.png`);
      addImage({
        id: `cg:${cg.id}`, kind: 'image', roleId: cg.character || '', label: cg.label || cg.id,
        key: cg.key, bundle: cg.bundle, name: baseName(cg.key), output: out
      });
    };
    const addBgm = (label: string) => {
      const item = (catalog.bgm || []).find((bgm: any) => bgm.label === label);
      if (!item) return;
      const outDir = path.join(root, 'library/audio/bgm');
      addAudio({
        id: `audio:${item.id}`, roleId: '', label: item.label, key: item.key, bundle: item.bundle,
        name: baseName(item.key), outputDir: outDir, fileBase: item.label
      });
    };
    const addSe = (item: any) => {
      if (!item) return;
      const outDir = path.join(root, 'library/audio/se');
      addAudio({
        id: `audio:${item.id}`, roleId: '', label: item.label, key: item.key, bundle: item.bundle,
        name: baseName(item.key), outputDir: outDir, fileBase: item.label
      });
    };

    for (const role of catalog.characters.filter((character: any) => roles.includes(character.id))) {
      const resolved = scopeForRole(role, scope);
      if (role.id === 'audio') {
        for (const group of role.voices || []) {
          for (const item of group.keys || []) {
            if (group.dir === 'BGM') addBgm(item.label);
            else if (group.dir === 'SE') addSe({ ...item, id: `se:${item.label}` });
          }
        }
        continue;
      }
      if (role.kind === 'story') {
        if (resolved === 'cg') {
          const prefixes = new Set((role.stories || []).map((id: string) => storyById.get(id)?.prefix).filter(Boolean));
          for (const cg of catalog.cgs || []) {
            if (prefixes.has(cg.storyPrefix)) addCg(cg);
          }
        } else if (resolved === 'motions') {
          for (const storyId of role.stories || []) addStoryAnime(storyById.get(storyId), role.id);
        } else {
          // Story text is required for story playback and for discovering story-only voices.
          for (const storyId of role.stories || []) {
            const story = storyById.get(storyId);
            addStory(story);
            if (resolved === 'all' || resolved === 'stories') addStoryAnime(story, role.id);
          }
        }
        continue;
      }

      const wantPortraits = resolved === 'all' || resolved === 'portraits';
      const wantCg = resolved === 'all' || resolved === 'cg';
      const wantMotions = resolved === 'all' || resolved === 'motions' || resolved === 'stories';
      const wantVoices = resolved === 'all' || resolved === 'voices';
      const wantStories = resolved === 'all' || resolved === 'stories';

      if (wantPortraits) {
        const dir = path.join(root, 'library/images', role.id);
        const assets = role.assets || {};
        const spec: Array<[string, string, string]> = [
          ['icon', 'icon.png', 'icon'],
          ['illust', 'illust.png', 'illust'],
          ['cutin', 'cutin.png', 'cutin'],
          ['battleIcon', 'battle_icon.png', 'battle_icon']
        ];
        for (const [field, file, label] of spec) {
          const asset = assets[field];
          if (!asset?.key || !asset?.bundle) continue;
          addImage({
            id: `${field}:${role.id}`, kind: 'image', roleId: role.id, label,
            key: asset.key, bundle: asset.bundle, name: baseName(asset.key),
            output: path.join(dir, file)
          });
        }
      }
      if (wantCg) for (const cg of role.cgs || []) addCg(cg);
      if (wantVoices) {
        for (const group of role.voices || []) {
          const outDir = path.join(root, 'library/audio/voice', role.id, safeName(group.dir));
          for (const asset of group.keys || []) {
            const label = basenameNoExt(asset.key);
            addAudio({
              id: `voice:${role.id}:${asset.key}`, roleId: role.id, label, group: group.dir,
              key: asset.key, bundle: asset.bundle, name: baseName(asset.key),
              outputDir: outDir, fileBase: label
            });
          }
        }
      }
      if (wantStories) for (const storyId of role.stories || []) addStory(storyById.get(storyId));
      if (wantMotions) for (const storyId of role.stories || []) addStoryAnime(storyById.get(storyId), role.id);
    }

    const pendingInitial = [...imageJobs, ...audioJobs, ...storyTasks, ...animeJobs];
    state.targets = pendingInitial.length;
    state.phase = 'download';
    persist();

    const download = async (tasks: any[], phase: string, concurrency = 3) => {
      if (!tasks.length) return;
      state.phase = phase;
      persist();
      const lookup = await downloadBundles(root, tasks.map((task: any) => ({ key: task.id, url: task.url })), {
        fetchResource, concurrency, onProgress: (progress: any) => {
          state.bytes = progress.bytes;
          persist();
        }
      });
      for (const task of tasks) {
        const item = lookup.byUrl.get(task.url);
        if (!item || item.error || !item.file) {
          task.source = '';
          task.error = item?.error || '资源下载失败。';
        } else {
          task.source = item.file;
          task.cached = Boolean(item.cached);
        }
      }
    };

    const mark = (count = 1) => {
      state.checked = Math.min(state.targets, state.checked + count);
      if (state.checked >= state.targets) state.phase = 'extract';
      persist();
    };
    const recordError = (error: any) => {
      const message = error?.message || String(error);
      errors.push({ role: error?.roleId || '', resource: error?.resource || '', error: message });
      state.failed = errors.length;
      state.errors = errors.slice(0, 40);
    };

    await download(pendingInitial, 'download', storyTasks.length ? 4 : 3);
    state.skipped = pendingInitial.filter((task: any) => task.cached).length;
    persist();

    const runImageJobs = async (jobs: any[]) => {
      const chunkSize = 16;
      for (let start = 0; start < jobs.length; start += chunkSize) {
        const chunk = jobs.slice(start, start + chunkSize).filter((job: any) => job.source);
        if (!chunk.length) { mark(jobs.slice(start, start + chunkSize).length); continue; }
        try {
          const result = await runPython('unity_export.py', {
            command: 'image',
            items: chunk.map((job: any) => ({ id: job.id, source: job.source, name: job.name, kind: job.kind, output: job.output }))
          }, { timeoutMs: 15 * 60 * 1000 });
          const byId = new Map<string, any>((result?.items || []).map((item: any) => [item.id, item]));
          for (const job of chunk) {
            const item = byId.get(job.id);
            if (!item || item.error || !exists(job.output)) {
              recordError({ roleId: job.roleId, resource: job.label || job.id, error: item?.error || '图片导出失败。' });
            } else {
              state.saved += 1;
            }
          }
        } catch (error: any) {
          for (const job of chunk) recordError({ roleId: job.roleId, resource: job.label || job.id, error: error?.message || String(error) });
        }
        mark(jobs.slice(start, start + chunkSize).length);
      }
    };

    const runAudioJobs = async (jobs: any[]) => {
      const chunkSize = 12;
      const results = new Map<string, string>();
      for (let start = 0; start < jobs.length; start += chunkSize) {
        const chunk = jobs.slice(start, start + chunkSize).filter((job: any) => job.source);
        if (!chunk.length) { mark(jobs.slice(start, start + chunkSize).length); continue; }
        try {
          const result = await runPython('unity_export.py', {
            command: 'audio',
            items: chunk.map((job: any) => ({
              id: job.id, source: job.source, name: job.name, outputDir: job.outputDir, fileBase: job.fileBase
            }))
          }, { timeoutMs: 15 * 60 * 1000 });
          const byId = new Map<string, any>((result?.items || []).map((item: any) => [item.id, item]));
          for (const job of chunk) {
            const item = byId.get(job.id);
            if (!item || item.error || !item.file || !exists(item.file)) {
              recordError({ roleId: job.roleId, resource: job.label || job.id, error: item?.error || '音频导出失败。' });
            } else {
              state.saved += 1;
              results.set(job.id, relLibrary(root, item.file));
            }
          }
        } catch (error: any) {
          for (const job of chunk) recordError({ roleId: job.roleId, resource: job.label || job.id, error: error?.message || String(error) });
        }
        mark(jobs.slice(start, start + chunkSize).length);
      }
      return results;
    };

    const runAnimeJobs = async (jobs: any[]) => {
      const chunkSize = 4;
      for (let start = 0; start < jobs.length; start += chunkSize) {
        const chunk = jobs.slice(start, start + chunkSize).filter((job: any) => job.source);
        if (!chunk.length) { mark(jobs.slice(start, start + chunkSize).length); continue; }
        try {
          const result = await runPython('unity_export.py', {
            command: 'spine',
            items: chunk.map((job: any) => ({
              id: job.id, source: job.source, outputDir: job.outputDir,
              skeletonName: 'animation', atlasName: 'animation.atlas'
            }))
          }, { timeoutMs: 20 * 60 * 1000 });
          const byId = new Map<string, any>((result?.items || []).map((item: any) => [item.id, item]));
          for (const job of chunk) {
            const item = byId.get(job.id);
            if (!item || item.error || !exists(path.join(job.outputDir, 'skeleton.json'))) {
              recordError({ roleId: job.roleId, resource: `动态 CG ${job.name}`, error: item?.error || '动态 CG 导出失败。' });
              continue;
            }
            const animations = Array.isArray(item.animations) ? item.animations : [];
            const model = {
              id: `${job.storyId}:${job.name}`,
              name: job.name,
              storyId: job.storyId,
              character: job.roleId || '',
              characters: [...new Set([job.roleId, ...(job.characters || [])].filter(Boolean))],
              kind: 'cg',
              file: `spine/${path.basename(job.outputDir)}/skeleton.json`,
              animations,
              version: item.version || '',
              fit: 'bounds',
              exportVersion: 2,
              defaultAnimation: animations[0] || 'animation01'
            };
            writeJson(path.join(job.outputDir, 'model.json'), model);
            state.saved += 1;
          }
        } catch (error: any) {
          for (const job of chunk) recordError({ roleId: job.roleId, resource: `动态 CG ${job.name}`, error: error?.message || String(error) });
        }
        mark(jobs.slice(start, start + chunkSize).length);
      }
    };

    const storyRoot = path.join(root, 'library/stories');
    fs.mkdirSync(storyRoot, { recursive: true });
    const parsedStories = new Map<string, any>();

    const runStoryJobs = async (tasks: any[]) => {
      const chunkSize = 16;
      for (let start = 0; start < tasks.length; start += chunkSize) {
        const chunk = tasks.slice(start, start + chunkSize);
        const ready = chunk.filter((task: any) => task.source);
        for (const task of chunk) {
          if (!task.source) recordError({ roleId: task.story?.role, resource: task.id, error: task.error || '剧本下载失败。' });
        }
        if (ready.length) {
          try {
            const result = await runPython('unity_export.py', {
              command: 'text',
              items: ready.map((task: any) => ({ id: task.id, source: task.source, name: 'script', output: task.output }))
            }, { timeoutMs: 10 * 60 * 1000 });
            const byId = new Map<string, any>((result?.items || []).map((item: any) => [item.id, item]));
            for (const task of ready) {
              const item = byId.get(task.id);
              if (!item || item.error || !exists(task.output)) {
                recordError({ roleId: task.story?.role, resource: task.id, error: item?.error || '剧本解析失败。' });
                continue;
              }
              try {
                const text = fs.readFileSync(task.output, 'utf8');
                const parsed = parseStory(text, task.story, catalog);
                const parsedAny: any = parsed;
                parsedAny.title = [parsedAny.chapter, parsedAny.storyTitle].filter(Boolean).join(' ') || parsedAny.title || task.story.path || task.id;
                parsedAny.order = task.story.path || task.id;
                // Update catalog title metadata for the library index.
                const catalogStory = storyById.get(task.story.id);
                if (catalogStory) {
                  catalogStory.chapter = parsed.chapter || '';
                  catalogStory.storyTitle = parsed.storyTitle || '';
                  catalogStory.title = parsedAny.title;
                  catalogStory.order = parsedAny.order;
                  catalogStory.dialogue = parsed.dialogue;
                  catalogStory.voiceTotal = parsed.voiceTotal;
                  const animeAddresses = storyAnimeAddresses(parsed);
                  if (animeAddresses.length) catalogStory.animeAddresses = animeAddresses;
                }
                parsedStories.set(task.id, parsed);
                writeJson(path.join(storyRoot, `${safeName(task.id)}.json`), parsed);
                state.saved += 1;
              } catch (error: any) {
                recordError({ roleId: task.story?.role, resource: task.id, error: error?.message || String(error) });
              }
            }
          } catch (error: any) {
            for (const task of ready) recordError({ roleId: task.story?.role, resource: task.id, error: error?.message || String(error) });
          }
        }
        mark(chunk.length);
      }
    };

    if (imageJobs.length) await runImageJobs(imageJobs);
    if (audioJobs.length) await runAudioJobs(audioJobs);
    if (storyTasks.length) await runStoryJobs(storyTasks);
    if (animeJobs.length) await runAnimeJobs(animeJobs);

    // Simpler story handling: re-read all parsed story files in this run (including pre-existing)
    // to discover voice/CG/background/BGM dependencies for the selected scopes.
    const selectedStoryIds = new Set<string>();
    for (const role of catalog.characters.filter((character: any) => roles.includes(character.id))) {
      const resolved = scopeForRole(role, scope);
      const needsStories = role.kind === 'story'
        ? resolved === 'stories' || resolved === 'voices'
        : resolved === 'all' || resolved === 'stories';
      if (needsStories) for (const id of role.stories || []) selectedStoryIds.add(id);
    }
    // Character stories in "all"/"stories" also need dependency assets.
    const depsImages: any[] = [];
    const depsAudio: any[] = [];
    const depSeenImage = new Set<string>();
    const depSeenAudio = new Set<string>();
    const addDepImage = (job: any) => {
      if (depSeenImage.has(job.id) || seenImages.has(job.id)) return;
      depSeenImage.add(job.id);
      if (job.output && exists(job.output)) return;
      depsImages.push({ ...job, url: bundleUrl(version, job.bundle) });
    };
    const addDepAudio = (job: any) => {
      if (depSeenAudio.has(job.id) || seenAudio.has(job.id)) return;
      depSeenAudio.add(job.id);
      if (job.outputDir && findAudioOutput(job.outputDir, job.fileBase)) return;
      depsAudio.push({ ...job, url: bundleUrl(version, job.bundle) });
    };
    const storyScopeFlags = new Map<string, { voices: boolean; cg: boolean; background: boolean; bgm: boolean }>();
    for (const role of catalog.characters.filter((character: any) => roles.includes(character.id))) {
      const resolved = scopeForRole(role, scope);
      const allowVoices = resolved === 'all' || resolved === 'stories' || resolved === 'voices';
      const allowCg = resolved === 'all' || resolved === 'stories' || resolved === 'cg';
      const allowBg = resolved === 'all' || resolved === 'stories';
      const allowBgm = resolved === 'all' || resolved === 'stories';
      const needsStories = role.kind === 'story'
        ? resolved === 'stories' || resolved === 'voices'
        : resolved === 'all' || resolved === 'stories';
      if (needsStories) {
        for (const id of role.stories || []) {
          const current = storyScopeFlags.get(id) || { voices: false, cg: false, background: false, bgm: false };
          current.voices ||= allowVoices;
          current.cg ||= allowCg;
          current.background ||= allowBg;
          current.bgm ||= allowBgm;
          storyScopeFlags.set(id, current);
        }
      }
    }
    const storyVoiceJobs: any[] = [];
    const storyVoiceKey = (storyId: string, name: string) => `${storyId}:${name}`;
    const storyVoiceFileMap = new Map<string, string>();
    const depStoryPatches: any[] = [];
    const stageCharacterNames = new Set<string>();

    for (const storyId of selectedStoryIds) {
      const story = parsedStories.get(storyId) || readJson(path.join(storyRoot, `${safeName(storyId)}.json`), null);
      if (!story) continue;
      const flags = storyScopeFlags.get(storyId) || { voices: false, cg: false, background: false, bgm: false };
      const meta = storyById.get(storyId);
      let patched = false;
      if (flags.voices) {
        for (const name of storyVoiceNames(story)) {
          const bundle = meta?.voiceBundles?.[name];
          if (!bundle) continue;
          const voiceKey = meta.prefix + 'voice/wav/' + name + '.ogg';
          const outDir = path.join(root, 'library/stories', safeName(storyId), 'voice');
          const existingVoice = findAudioOutput(outDir, name);
          if (existingVoice) {
            storyVoiceFileMap.set(storyVoiceKey(storyId, name), relLibrary(root, existingVoice));
            continue;
          }
          const job: any = {
            id: `storyvoice:${storyId}:${name}`, kind: 'storyvoice', roleId: meta?.role || '', label: name,
            key: voiceKey, bundle, name: name + '.ogg', outputDir: outDir, fileBase: name,
            url: bundleUrl(version, bundle)
          };
          storyVoiceJobs.push(job);
          addDepAudio(job);
        }
      }
      if (flags.cg) {
        for (const address of storyCgAddresses(story)) {
          const bundle = meta?.cgBundles?.[address];
          if (!bundle) continue;
          const rel = (meta.prefix + address).slice(STORY_PREFIX.length);
          addDepImage({
            id: `cg:${rel}`, kind: 'image', roleId: story.role || '', label: address.split('/').pop(),
            key: meta.prefix + address, bundle, name: address.split('/').pop(),
            output: path.join(root, 'library/cgs', `${safeName(rel)}.png`)
          });
        }
      }
      if (flags.background) for (const id of storyBackgroundIds(story)) {
        const bg = catalog.backgrounds?.[id];
        if (!bg) continue;
        addDepImage({
          id: `bg:${id}`, kind: 'image', roleId: '', label: bg.filename || id,
          key: bg.key, bundle: bg.bundle, name: `${bg.filename}.png`,
          output: path.join(root, 'library/backgrounds', `${safeName(bg.filename)}.png`)
        });
      }
      if (flags.bgm) for (const label of storyBgmLabels(story)) {
        const item = (catalog.bgm || []).find((bgm: any) => bgm.label === label);
        if (!item) continue;
        addDepAudio({
          id: `audio:${item.id}`, roleId: '', label: item.label, key: item.key, bundle: item.bundle,
          name: baseName(item.key), outputDir: path.join(root, 'library/audio/bgm'), fileBase: item.label
        });
      }
      if (flags.background) {
        for (const step of story.steps || []) {
          for (const slot of step.stage || []) {
            const name = String(slot?.chara || slot?.name || '').trim();
            if (name) stageCharacterNames.add(name);
          }
        }
      }
      // Patch cg ids and voice file references even if already on disk from previous runs.
      for (const step of story.steps || []) {
        if (step.cgAddress) {
          const rel = (meta.prefix + step.cgAddress).slice(STORY_PREFIX.length);
          if (step.cg !== rel) { step.cg = rel; patched = true; }
        }
      }
      depStoryPatches.push({ storyId, story });
      if (patched) writeJson(path.join(storyRoot, `${safeName(storyId)}.json`), story);
    }

    if (stageCharacterNames.size) {
      const normalize = (value: string) => value
        .replace(/[【\[（(][^】\]）)]*[】\]）)]/g, '')
        .replace(/[\s　]+/g, '')
        .toLowerCase();
      const candidates = catalog.characters.filter((character: any) => character.kind === 'character').map((character: any) => ({
        character,
        names: [character.name, ...(character.nameAliases || [])].filter(Boolean).map((value: any) => normalize(String(value)))
      }));
      for (const stageName of stageCharacterNames) {
        const target = normalize(stageName);
        if (!target) continue;
        const match = candidates.find(({ names }: any) => names.some((value: string) => value.length >= 2 && (value === target || target.includes(value) || value.includes(target))));
        const role = match?.character;
        if (!role) continue;
        const cutinFile = path.join(root, 'library/images', role.id, 'cutin.png');
        if (exists(cutinFile)) continue;
        const cutin = role.assets?.cutin;
        const illust = role.assets?.illust;
        const useCutin = Boolean(cutin?.key && cutin?.bundle);
        const asset = useCutin ? cutin : (illust?.key && illust?.bundle ? illust : null);
        if (!asset) continue;
        const file = useCutin ? 'cutin.png' : 'illust.png';
        addDepImage({
          id: `cutin:${role.id}`, kind: 'image', roleId: role.id, label: 'cutin',
          key: asset.key, bundle: asset.bundle, name: baseName(asset.key),
          output: path.join(root, 'library/images', role.id, file)
        });
      }
    }

    const pendingDeps = [...depsImages, ...depsAudio];
    if (pendingDeps.length) {
      state.targets += pendingDeps.length;
      persist();
      await download(pendingDeps, 'dependencies', pendingDeps.length > 100 ? 6 : 4);
      state.skipped += pendingDeps.filter((task: any) => task.cached).length;
      persist();
      if (depsAudio.length) {
        const results = await runAudioJobs(depsAudio);
        for (const job of depsAudio) {
          if (job.kind === 'storyvoice') {
            const rel = results.get(job.id);
            if (rel) storyVoiceFileMap.set(job.id.replace(/^storyvoice:/, ''), rel);
          }
        }
      }
      if (depsImages.length) await runImageJobs(depsImages);
    }

    for (const { storyId, story } of depStoryPatches) {
      let changed = false;
      for (const step of story.steps || []) {
        if (step.voice) {
          const file = storyVoiceFileMap.get(storyVoiceKey(storyId, step.voice));
          if (file && step.voiceFile !== file) { step.voiceFile = file; changed = true; }
        }
      }
      if (changed) writeJson(path.join(storyRoot, `${safeName(storyId)}.json`), story);
    }

    writeCatalog(root, catalog);

    state.phase = 'extract';
    state.errors = errors.slice(0, 40);
    state.failed = errors.length;
    persist();
    const index = await extractResources(root, (progress: any) => {
      if (progress?.phase) state.phase = progress.phase;
      persist();
    });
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
  } catch (error: any) {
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
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/maokarinx');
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
