import fs from 'node:fs';
import path from 'node:path';
import {
  fetchBundle, ManifestData, mapLimit, parseStandToken, resolveCg, bgKey,
  musicKey, soundKey, writeJson
} from './source.ts';
import { ensureScript } from './scripts.ts';
import { runPython } from './unity.ts';
import { buildStoryDoc } from './story.ts';

interface CollectInput {
  root: string;
  characterId: string;
  scope: string;
  manifest: ManifestData;
  catalog: any;
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>;
  onProgress?: (state: any) => void;
}

interface ImageItem { bundle: string; object: string; out: string; fallback: boolean; kind: string; label: string; }
interface ImageJob { bundle: string; rawId: string; bodyLower: string; }
interface AudioJob { key: string; bundle: string; dir: string; singleName?: string; kind: string; token?: string; }

function fileExists(file: string) {
  return fs.existsSync(file) && fs.statSync(file).size > 0;
}

export async function collectCharacter(input: CollectInput) {
  const { root, characterId, scope, manifest, catalog, fetchResource, onProgress = () => {} } = input;
  const library = path.join(root, 'library');
  for (const dir of ['portraits', 'portraits/base', 'faces', 'icons', 'cg', 'backgrounds', 'voice', 'audio/bgm', 'audio/se', 'stories']) {
    fs.mkdirSync(path.join(library, dir), { recursive: true });
  }
  const character = (catalog.characters || []).find((item: any) => String(item.id) === String(characterId));
  if (!character) throw new Error(`角色未被索引：${characterId}`);
  const role = String(character.id);
  const storiesById = new Map<string, any>((catalog.stories || []).map((story: any) => [String(story.id), story]));
  const scopeId = String(scope || 'all');
  const wantPortraits = scopeId === 'all' || scopeId === 'portraits';
  const wantVoices = scopeId === 'all' || scopeId === 'voices';
  const wantCg = scopeId === 'all' || scopeId === 'cg';
  const wantStories = scopeId === 'all' || scopeId === 'stories';

  const state: any = {
    state: 'running', phase: 'prepare', scope: scopeId, roles: [role], characterId: role,
    targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [],
    portraitTargets: 0, portraitChecked: 0, mediaTargets: 0, mediaChecked: 0,
    voiceTargets: 0, voiceChecked: 0, bytes: 0,
    started: new Date().toISOString(), pid: process.pid
  };
  const save = (patch: any = {}) => {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    onProgress({ ...state });
  };
  const addError = (error: any, context: any = {}) => {
    const message = error?.message || String(error || '资源处理失败。');
    state.failed = (state.failed || 0) + 1;
    if (state.errors.length < 200) state.errors.push({ ...context, error: message });
  };
  save();

  const imageItems = new Map<string, ImageItem>();
  const addImage = (item: ImageItem) => {
    if (!item.bundle || !item.out || imageItems.has(item.out)) return;
    if (!manifest.byName.has(item.bundle)) return;
    imageItems.set(item.out, item);
  };
  const standJobs = new Map<string, ImageJob>();
  const addStandJob = (bundle: string, rawId: string, bodyLower: string) => {
    if (!bundle || !manifest.byName.has(bundle) || standJobs.has(bundle)) return;
    standJobs.set(bundle, { bundle, rawId, bodyLower });
  };
  const addStandToken = (tokenText: string) => {
    const token = parseStandToken(tokenText);
    if (!token) return null;
    if (!manifest.byName.has(token.key)) return null;
    addStandJob(token.key, token.rawId, token.bodyLower);
    return token;
  };
  const audioJobs = new Map<string, AudioJob>();
  const addAudioJob = (job: AudioJob) => {
    if (!job.bundle || !manifest.byName.has(job.bundle)) return;
    if (!audioJobs.has(job.key)) audioJobs.set(job.key, job);
  };

  if (wantPortraits) {
    if (character.icon) addImage({
      bundle: character.icon.key, object: character.icon.object, out: character.icon.file,
      fallback: true, kind: 'icon', label: '头像'
    });
    for (const portrait of character.portraits || []) {
      if (portrait.key && portrait.rawId && portrait.bodyLower) addStandJob(portrait.key, portrait.rawId, portrait.bodyLower);
    }
  }
  if (wantVoices) {
    for (const voice of character.voices || []) {
      const source = String(voice.source || '');
      const bundle = source ? `bundle_voice_${source}` : '';
      if (!bundle || !manifest.byName.has(bundle)) continue;
      addAudioJob({ key: `voice:${bundle}`, bundle, dir: 'voice', kind: 'voice' });
    }
  }
  if (wantCg) {
    for (const cg of character.cg || []) {
      if (!cg.key || !cg.object || !cg.file) continue;
      addImage({ bundle: cg.key, object: cg.object, out: cg.file, fallback: false, kind: 'cg', label: cg.label || cg.id });
    }
  }

  const ownedStories: any[] = [];
  if (wantStories) {
    const ids = new Set<string>(Array.isArray(character.stories) ? character.stories.map(String) : []);
    for (const id of ids) {
      const story = storiesById.get(id);
      if (story && (String(story.character || story.role || '') === role || String(story.role || '') === role)) ownedStories.push(story);
    }
    if (!ownedStories.length) {
      for (const story of catalog.stories || []) {
        if (String(story.character || '') === role || String(story.role || '') === role) ownedStories.push(story);
      }
    }
  }
  save({ phase: wantStories ? 'scripts' : 'prepare', targets: ownedStories.length, checked: 0 });

  const scripts = new Map<string, any>();
  if (wantStories) {
    await mapLimit(ownedStories, 4, async story => {
      try {
        const data = await ensureScript(root, manifest, story, fetchResource);
        scripts.set(String(story.id), data);
      } catch (error) {
        addError(error, { id: String(story.id), kind: 'script' });
      }
      state.checked = (state.checked || 0) + 1;
      save();
    });
    for (const story of ownedStories) {
      const data = scripts.get(String(story.id));
      if (!data) continue;
      const methods: any[] = Array.isArray(data.Methods) ? data.Methods : [];
      let hasVoice = false;
      for (const method of methods) {
        if (!method || typeof method !== 'object') continue;
        const kind = String(method.Method || '');
        if (kind === 'ShowStand' || kind === 'ShowStandAndSit') {
          addStandToken(String(method.StandImage || ''));
        } else if (kind === 'ShowEventCg') {
          const token = String(method.EventImage || '');
          const ref = resolveCg(manifest, token);
          if (ref) addImage({ bundle: ref.key, object: ref.object, out: ref.file, fallback: false, kind: 'cg', label: ref.label });
        } else if (kind === 'ShowBackground') {
          const token = String(method.BackImage || '');
          if (token) addImage({
            bundle: bgKey(token), object: token, out: `backgrounds/${token.toLowerCase()}.png`,
            fallback: true, kind: 'bg', label: token
          });
        } else if (kind === 'ShowDoubleBackgroundOffset') {
          for (const token of [method.LBackImage, method.RBackImage]) {
            if (!token) continue;
            addImage({
              bundle: bgKey(token), object: token, out: `backgrounds/${String(token).toLowerCase()}.png`,
              fallback: true, kind: 'bg', label: token
            });
          }
        } else if (kind === 'PlayMusic') {
          const token = String(method.Music || '').trim();
          if (!token) continue;
          const lower = token.toLowerCase();
          addAudioJob({
            key: `bgm:${musicKey(token)}`, bundle: musicKey(token), dir: 'audio/bgm',
            singleName: `${lower}.m4a`, kind: 'bgm', token: lower
          });
        } else if (kind === 'PlaySound' || kind === 'PlayLoopSound') {
          const token = String(method.Sound || '').trim();
          if (!token) continue;
          const lower = token.toLowerCase();
          addAudioJob({
            key: `se:${soundKey(token)}`, bundle: soundKey(token), dir: 'audio/se',
            singleName: `${lower}.m4a`, kind: 'se', token: lower
          });
        } else if (kind === 'VOICE' || kind === 'PlayVoice' || kind === 'ShowMessageWindow') {
          const clip = String(method.Voice || '').trim();
          if (!clip) continue;
          hasVoice = true;
          const bundle = `bundle_voice_${story.id}`;
          addAudioJob({ key: `voice:${bundle}`, bundle, dir: 'voice', kind: 'voice' });
        }
      }
      if (hasVoice) {
        const bundle = `bundle_voice_${story.id}`;
        if (manifest.byName.has(bundle)) addAudioJob({ key: `voice:${bundle}`, bundle, dir: 'voice', kind: 'voice' });
      }
    }
  }

  const iconItems = [...imageItems.values()].filter(item => item.kind === 'icon');
  const mediaItems = [...imageItems.values()].filter(item => item.kind !== 'icon');
  const iconGroups = new Map<string, ImageItem[]>();
  const mediaGroups = new Map<string, ImageItem[]>();
  for (const item of iconItems) {
    const list = iconGroups.get(item.bundle) || [];
    list.push(item);
    iconGroups.set(item.bundle, list);
  }
  for (const item of mediaItems) {
    const list = mediaGroups.get(item.bundle) || [];
    list.push(item);
    mediaGroups.set(item.bundle, list);
  }
  state.portraitTargets = standJobs.size + iconItems.length;
  state.mediaTargets = mediaItems.length;
  state.voiceTargets = audioJobs.size;
  state.targets = state.portraitTargets + state.mediaTargets + state.voiceTargets;
  state.checked = 0;
  state.portraitChecked = 0;
  state.mediaChecked = 0;
  state.voiceChecked = 0;
  save({ phase: 'portraits' });

  const standResults = new Map<string, any>();
  const incrementPortrait = () => { state.portraitChecked++; state.checked++; };

  await mapLimit([...standJobs.values()], 3, async job => {
    try {
      const fetched = await fetchBundle(root, manifest, job.bundle, fetchResource);
      const result = await runPython('unity_export.py', {
        action: 'stand', file: fetched.file, libraryRoot: library,
        rawId: job.rawId, bodyLower: job.bodyLower
      }, { timeoutMs: 300000 });
      if (result?.error) throw new Error(result.error);
      standResults.set(job.bundle, result);
    } catch (error) {
      addError(error, { id: job.bundle, kind: 'stand' });
    }
    incrementPortrait();
    save();
  });

  const runImageGroups = async (groups: Map<string, ImageItem[]>, update: (item: ImageItem, ok: boolean) => void) => {
    await mapLimit([...groups.entries()], 3, async ([bundle, items]) => {
      let ok = false;
      let groupError: any = null;
      try {
        const fetched = await fetchBundle(root, manifest, bundle, fetchResource);
        const result = await runPython('unity_export.py', {
          action: 'images', file: fetched.file, libraryRoot: library,
          items: items.map(item => ({ object: item.object, out: item.out, fallback: item.fallback }))
        }, { timeoutMs: 300000 });
        if (result?.error) throw new Error(result.error);
        const results: any[] = Array.isArray(result.items) ? result.items : [];
        items.forEach((item, index) => {
          const entry = results[index];
          if (entry?.ok) update(item, true);
          else {
            addError(entry?.error || '图像导出失败。', { id: item.out, kind: item.kind });
            update(item, false);
          }
        });
        ok = true;
      } catch (error) {
        groupError = error;
        addError(error, { id: bundle, kind: 'image' });
        for (const item of items) update(item, false);
      }
      void ok;
      void groupError;
    });
  };

  if (iconGroups.size) {
    await runImageGroups(iconGroups, () => {
      state.portraitChecked++;
      state.checked++;
      save();
    });
  }
  if (mediaGroups.size) {
    save({ phase: 'cg' });
    await runImageGroups(mediaGroups, () => {
      state.mediaChecked++;
      state.checked++;
      save();
    });
  }

  const audioClips = new Map<string, string>();
  const musicFiles = new Map<string, string>();
  const soundFiles = new Map<string, string>();
  if (audioJobs.size) {
    save({ phase: 'voices' });
    await mapLimit([...audioJobs.values()], 3, async job => {
      try {
        const fetched = await fetchBundle(root, manifest, job.bundle, fetchResource);
        const result = await runPython('unity_export.py', {
          action: 'audio', file: fetched.file, libraryRoot: library,
          dir: job.dir, singleName: job.singleName
        }, { timeoutMs: 300000 });
        if (result?.error) throw new Error(result.error);
        const clips: any[] = Array.isArray(result.clips) ? result.clips : [];
        for (const clip of clips) {
          if (clip?.file) audioClips.set(String(clip.name), String(clip.file));
        }
        const firstFile = clips[0]?.file ? String(clips[0].file) : '';
        if (job.kind === 'bgm' && job.token && firstFile) musicFiles.set(job.token, firstFile);
        if (job.kind === 'se' && job.token && firstFile) soundFiles.set(job.token, firstFile);
      } catch (error) {
        addError(error, { id: job.bundle, kind: job.kind });
      }
      state.voiceChecked++;
      state.checked++;
      save();
    });
  }

  if (wantStories && scripts.size) {
    save({ phase: 'extracting' });
    for (const story of ownedStories) {
      const data = scripts.get(String(story.id));
      if (!data) continue;
      const storyId = String(story.id);
      const doc = buildStoryDoc(data, {
        id: storyId,
        title: story.title || storyId,
        role,
        kind: story.kind || 'char',
        category: story.category || '',
        chapter: story.chapter || '',
        bgFile: token => {
          const lower = String(token || '').toLowerCase();
          const relative = `backgrounds/${lower}.png`;
          return imageItems.has(relative) && fileExists(path.join(library, relative)) ? relative : null;
        },
        cgFile: token => {
          const lower = String(token || '').toLowerCase();
          const ref = resolveCg(manifest, token);
          const relative = ref?.file || `cg/${lower}.png`;
          return fileExists(path.join(library, relative)) ? relative : null;
        },
        stand: token => {
          const parsed = parseStandToken(token);
          if (!parsed) return null;
          const result = standResults.get(parsed.key);
          if (!result) return null;
          const lower = parsed.token.toLowerCase();
          const faceFile = result.faceFiles?.[lower] || `faces/${lower}.png`;
          if (!fileExists(path.join(library, result.baseFile))) return null;
          return {
            baseFile: result.baseFile,
            faceFile: fileExists(path.join(library, faceFile)) ? faceFile : '',
            layout: result.layout || null,
            baseWidth: result.width,
            baseHeight: result.height
          };
        },
        musicFile: token => {
          const lower = String(token || '').toLowerCase();
          const file = musicFiles.get(lower) || '';
          return file && fileExists(path.join(library, file)) ? file : null;
        },
        soundFile: token => {
          const lower = String(token || '').toLowerCase();
          const file = soundFiles.get(lower) || '';
          return file && fileExists(path.join(library, file)) ? file : null;
        },
        voiceFile: clip => {
          const file = audioClips.get(String(clip)) || `voice/${clip}.m4a`;
          return fileExists(path.join(library, file)) ? file : null;
        }
      });
      writeJson(path.join(library, 'stories', `${storyId}.json`), doc);
    }
  }

  state.state = 'running';
  return state;
}
