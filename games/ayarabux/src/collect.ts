import fs from 'node:fs';
import path from 'node:path';
import { canonicalId, collectionScope, readCatalog, tryReadCatalog } from './catalog.ts';
import { syncCatalog } from './catalog-sync.ts';
import { bundleCacheFile, fetchBundle, fetchManifest, pad } from './source.ts';
import { bgKey, buildSoundResolver, parseEvsc, stillKey } from './story.ts';
import { runPython } from './unity.ts';

function mapLimit<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>) {
  let cursor = 0;
  return Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index], index);
    }
  }));
}

function existingAudio(dir: string, base: string) {
  if (!fs.existsSync(dir)) return '';
  const match = fs.readdirSync(dir).find(name => name.startsWith(base + '.'));
  return match ? path.join(dir, match) : '';
}

function relative(root: string, file: string) {
  return path.relative(path.join(root, 'library'), file).split(path.sep).join('/');
}

export async function collect(root: string, { roles, scope = 'all', retryMissing: _retryMissing = false, fetchResource, onProgress = (_patch: any) => {} }: any) {
  let catalog = tryReadCatalog(root);
  if (!catalog || catalog.formatVersion !== undefined && catalog.formatVersion !== 2) {
    await syncCatalog(root, { fetchResource, onProgress });
    catalog = readCatalog(root);
  }
  const scopeId = collectionScope(scope);
  const roleIds = (Array.isArray(roles) ? roles : [roles]).map(canonicalId).filter(Boolean);
  const characters = new Map<string, any>(catalog.characters.map((character: any) => [character.id, character]));
  for (const id of roleIds) {
    if (!characters.has(id)) throw new Error(`角色未被索引：${id}`);
  }
  const storiesById = new Map<string, any>(catalog.stories.map((story: any) => [story.id, story]));
  const manifest = await fetchManifest(root, fetchResource);
  const resolver = buildSoundResolver(root, manifest);
  const library = path.join(root, 'library');
  for (const dir of ['portraits', 'cards', 'cg', 'bg', 'voice', 'audio/bgm', 'audio/se', 'stories', 'motion', 'faces']) {
    fs.mkdirSync(path.join(library, dir), { recursive: true });
  }

  const state: any = {
    state: 'running', phase: 'prepare', scope: scopeId, roles: roleIds,
    targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [],
    started: new Date().toISOString(), pid: process.pid, bytes: 0
  };
  const save = (patch: any) => { Object.assign(state, patch); onProgress({ ...state }); };
  save({});

  interface ImageJob { id: string; key: string; object?: string; output: string; label: string; faceDir?: string; faceMeta?: string; facePrefix?: string; }
  interface AudioJob { id: string; key: string; clip: string; base: string; label: string; }
  interface MotionJob { id: string; key: string; output: string; label: string; }
  const imageJobs = new Map<string, ImageJob>();
  const audioJobs = new Map<string, AudioJob>();
  const motionJobs = new Map<string, MotionJob>();
  const storyList: any[] = [];

  const addImage = (job: ImageJob) => imageJobs.set(job.output, job);
  const addAudio = (job: AudioJob) => audioJobs.set(`${job.key}|${job.clip}|${job.base}`, job);

  for (const roleId of roleIds) {
    const character = characters.get(roleId);
    if (!character) continue;
    const wantPortraits = scopeId === 'all' || scopeId === 'portraits';
    const wantVoices = scopeId === 'all' || scopeId === 'voices';
    const wantCg = scopeId === 'all' || scopeId === 'cg';
    const wantStories = scopeId === 'all' || scopeId === 'stories';
    const wantMotions = scopeId === 'all' || scopeId === 'motions';

    if (wantPortraits) {
      for (const portrait of character.portraits || []) {
        const composed = portrait.phase === 'base' && character.resourceId;
        addImage({
          id: portrait.id, key: portrait.key, object: portrait.object, output: path.join(library, portrait.file), label: portrait.label,
          faceDir: composed ? path.join(library, 'faces') : undefined,
          faceMeta: composed ? path.join(library, 'faces', `${character.resourceId}.json`) : undefined,
          facePrefix: composed ? character.resourceId : undefined
        });
      }
      if (character.icon) addImage({ id: `${roleId}-icon`, key: character.icon.key, object: character.icon.object, output: path.join(library, character.icon.file), label: '头像' });
    }
    if (wantVoices) {
      for (const voice of character.voices || []) {
        const sound = resolver.voice(Number(voice.id));
        if (!sound) continue;
        addAudio({ id: voice.id, key: sound.key, clip: sound.clip, base: path.join(library, 'voice', String(voice.id)), label: voice.label });
      }
    }
    if (wantCg && roleId === 'gallery') {
      for (const cg of catalog.cgs || []) {
        addImage({ id: cg.id, key: cg.key, object: cg.object, output: path.join(library, cg.file), label: cg.label });
      }
    }
    if (wantMotions) {
      for (const motion of character.motions || []) {
        motionJobs.set(motion.id, { id: motion.id, key: motion.key, output: path.join(library, 'motion', path.basename(motion.file)), label: motion.label });
      }
    }
    if (wantStories) {
      for (const storyId of character.stories || []) {
        const story = storiesById.get(storyId);
        if (story) storyList.push(story);
      }
    }
  }

  const uniqueStories = [...new Map(storyList.map(story => [story.id, story])).values()];
  save({ phase: 'stories', targets: imageJobs.size + audioJobs.size + motionJobs.size + uniqueStories.length });

  // --- Story step 1: fetch and extract EVSC/STRD text ---------------------
  const parsed: Array<{ story: any; steps: any[]; synopsis: string; deps: any }> = [];
  const textItems: Array<{ id: string; source: string; output: string }> = [];
  const textSource = new Map<string, string>();
  const tempDir = path.join(root, 'cache/text');
  fs.mkdirSync(tempDir, { recursive: true });

  await mapLimit(uniqueStories, 8, async story => {
    try {
      const keyList: Array<{ field: 'evsc' | 'strd'; key: string; suffix: string }> = [
        { field: 'evsc', key: story.evscKey, suffix: 'evsc' }
      ];
      if (story.strdKey) keyList.push({ field: 'strd', key: story.strdKey, suffix: 'strd' });
      for (const item of keyList) {
        const bundle = await fetchBundle(root, manifest, item.key, fetchResource);
        const output = path.join(tempDir, `${story.id}.${item.suffix}`);
        textSource.set(output, bundle.file);
        if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
          textItems.push({ id: story.id, source: bundle.file, output });
        }
      }
      state.checked++;
    } catch (error: any) {
      state.failed++;
      state.errors.push({ id: story.id, error: error.message || String(error) });
    }
  });
  for (let i = 0; i < textItems.length; i += 24) {
    const chunk = textItems.slice(i, i + 24);
    const result = await runPython('unity_export.py', { command: 'text', items: chunk });
    for (const item of result.items || []) {
      if (!item.ok) {
        state.failed++;
        state.errors.push({ id: item.id, error: item.error || '剧情文本解析失败。' });
      }
    }
  }
  for (const story of uniqueStories) {
    try {
      const evscFile = path.join(tempDir, `${story.id}.evsc`);
      if (!fs.existsSync(evscFile)) continue;
      const parsedEvsc = parseEvsc(fs.readFileSync(evscFile));
      const strdFile = path.join(tempDir, `${story.id}.strd`);
      const synopsis = story.strdKey && fs.existsSync(strdFile) ? fs.readFileSync(strdFile, 'utf8').replace(/\0+$/g, '') : '';
      parsed.push({ story, steps: parsedEvsc.steps, synopsis, deps: parsedEvsc.deps });
    } catch (error: any) {
      state.failed++;
      state.errors.push({ id: story.id, error: error.message || String(error) });
    }
  }

  // --- Story step 2: collect dependencies -------------------------------
  const bgImages = new Map<number, string>();
  const cgImages = new Map<string, string>();
  const storyVoiceFiles = new Map<number, string>();
  const storyBgmFiles = new Map<number, string>();
  const storySeFiles = new Map<number, string>();
  for (const entry of parsed) {
    for (const bgId of entry.deps.bgIds) {
      const key = bgKey(Number(bgId));
      if (!manifest.byName.has(key)) continue;
      addImage({ id: `bg-${bgId}`, key, object: `advbg${pad(bgId, 4)}`, output: path.join(library, 'bg', `bg${bgId}.png`), label: `背景 ${bgId}` });
      bgImages.set(Number(bgId), `bg/bg${bgId}.png`);
    }
    for (const ref of entry.deps.cgRefs) {
      const key = stillKey(Number(ref.still), Number(ref.scene));
      if (!manifest.byName.has(key)) continue;
      const file = `cg/still${pad(ref.still, 4)}_${pad(ref.scene, 2)}.png`;
      addImage({ id: `still-${ref.still}-${ref.scene}`, key, object: `still${pad(ref.still, 4)}_scene${pad(ref.scene, 2)}`, output: path.join(library, file), label: `CG ${ref.still}-${ref.scene}` });
      cgImages.set(`${ref.still}:${ref.scene}`, file);
    }
    for (const voiceId of entry.deps.voiceIds) {
      const sound = resolver.voice(Number(voiceId));
      if (!sound) continue;
      addAudio({ id: String(voiceId), key: sound.key, clip: sound.clip, base: path.join(library, 'voice', String(voiceId)), label: `剧情语音 ${voiceId}` });
      storyVoiceFiles.set(Number(voiceId), '');
    }
    for (const bgmId of entry.deps.bgmIds) {
      const sound = resolver.bgm(Number(bgmId));
      if (!sound) continue;
      addAudio({ id: `bgm-${bgmId}`, key: sound.key, clip: sound.clip, base: path.join(library, 'audio', 'bgm', `bgm${bgmId}`), label: `BGM ${bgmId}` });
      storyBgmFiles.set(Number(bgmId), '');
    }
    for (const seId of entry.deps.seIds) {
      const sound = resolver.se(Number(seId));
      if (!sound) continue;
      addAudio({ id: `se-${seId}`, key: sound.key, clip: sound.clip, base: path.join(library, 'audio', 'se', `se${seId}`), label: `SE ${seId}` });
      storySeFiles.set(Number(seId), '');
    }
    for (const movie of entry.deps.movies || []) {
      const key = `movie/harem/chara${movie.resourceId}/movie${movie.resourceId}_scene${pad(movie.scene, 2)}.mp4.assetbundle`;
      if (!manifest.byName.has(key)) continue;
      motionJobs.set(`motion-${movie.resourceId}-${movie.scene}`, {
        id: `motion-${movie.resourceId}-${movie.scene}`, key,
        output: path.join(library, movie.file), label: `动态 CG ${movie.scene}`
      });
    }
  }

  // --- Story step 3: download all unique bundles ------------------------
  save({ phase: 'download', targets: imageJobs.size + audioJobs.size + motionJobs.size + uniqueStories.length });
  const bundleKeys = new Set<string>();
  for (const job of imageJobs.values()) bundleKeys.add(job.key);
  for (const job of audioJobs.values()) bundleKeys.add(job.key);
  for (const job of motionJobs.values()) bundleKeys.add(job.key);
  const keys = [...bundleKeys];
  let downloaded = 0;
  await mapLimit(keys, 8, async key => {
    try {
      const result = await fetchBundle(root, manifest, key, fetchResource);
      state.bytes += result.bytes || 0;
      if (result.cached) state.skipped++; else state.saved++;
    } catch (error: any) {
      state.failed++;
      state.errors.push({ resource: key, error: error.message || String(error) });
    }
    downloaded++;
    if (downloaded % 25 === 0 || downloaded === keys.length) save({ phase: 'download', checked: downloaded });
  });

  // --- Story step 4: extract images --------------------------------------
  save({ phase: 'extract', message: '导出图像…' });
  const pendingImages = [...imageJobs.values()].filter(job => !fs.existsSync(job.output) || fs.statSync(job.output).size === 0 || (job.faceMeta && !fs.existsSync(job.faceMeta)));
  for (let i = 0; i < pendingImages.length; i += 12) {
    const chunk = pendingImages.slice(i, i + 12);
    const items = chunk.map(job => ({
      id: job.id, source: bundleCacheFile(root, job.key), object: job.object, output: job.output,
      faceDir: job.faceDir, faceMeta: job.faceMeta, facePrefix: job.facePrefix
    }));
    const result = await runPython('unity_export.py', { command: 'image', items }, { timeoutMs: 900000 });
    for (const item of result.items || []) {
      if (!item.ok) { state.failed++; state.errors.push({ id: item.id, error: item.error || '图像导出失败。' }); }
    }
    save({ phase: 'extract', checked: Math.min(imageJobs.size, i + chunk.length) });
  }

  // --- Story step 5: extract audio ---------------------------------------
  save({ phase: 'extract', message: '导出音频…' });
  const audioBaseFromBundle = new Map<string, string>();
  const pendingAudio: Array<{ job: AudioJob; output: string; source: string }> = [];
  for (const job of audioJobs.values()) {
    const existing = existingAudio(path.dirname(job.base), path.basename(job.base));
    if (existing && fs.statSync(existing).size > 0) continue;
    pendingAudio.push({ job, output: job.base, source: bundleCacheFile(root, job.key) });
  }
  for (let i = 0; i < pendingAudio.length; i += 24) {
    const chunk = pendingAudio.slice(i, i + 24);
    const items = chunk.map(entry => ({ id: entry.job.id, source: entry.source, clip: entry.job.clip, output: entry.output }));
    const result = await runPython('unity_export.py', { command: 'audio', items }, { timeoutMs: 900000 });
    for (const item of result.items || []) {
      if (!item.ok) { state.failed++; state.errors.push({ id: item.id, error: item.error || '音频导出失败。' }); }
      else if (item.file) {
        const entry = chunk.find(part => String(part.job.id) === String(item.id));
        if (entry) audioBaseFromBundle.set(entry.job.base, relative(root, item.file));
      }
    }
    save({ phase: 'extract', checked: Math.min(audioJobs.size, i + chunk.length) });
  }
  // Resolve actual audio relative paths (already existing files included).
  const audioFileFor = (base: string) => {
    const known = audioBaseFromBundle.get(base);
    if (known) return known;
    const found = existingAudio(path.dirname(base), path.basename(base));
    return found ? relative(root, found) : '';
  };
  for (const voiceId of storyVoiceFiles.keys()) storyVoiceFiles.set(voiceId, audioFileFor(path.join(library, 'voice', String(voiceId))));
  for (const bgmId of storyBgmFiles.keys()) storyBgmFiles.set(bgmId, audioFileFor(path.join(library, 'audio', 'bgm', `bgm${bgmId}`)));
  for (const seId of storySeFiles.keys()) storySeFiles.set(seId, audioFileFor(path.join(library, 'audio', 'se', `se${seId}`)));

  // --- Motion step: extract dynamic CG mp4 files -------------------------
  save({ phase: 'motion', message: '导出动态 CG…', targets: imageJobs.size + audioJobs.size + motionJobs.size + uniqueStories.length });
  const pendingMotions = [...motionJobs.values()].filter(job => !fs.existsSync(job.output) || fs.statSync(job.output).size === 0);
  for (let i = 0; i < pendingMotions.length; i += 8) {
    const chunk = pendingMotions.slice(i, i + 8);
    const items = chunk.map(job => ({ id: job.id, source: bundleCacheFile(root, job.key), output: job.output }));
    const result = await runPython('unity_export.py', { command: 'movie', items }, { timeoutMs: 900000 });
    for (const item of result.items || []) {
      if (!item.ok) { state.failed++; state.errors.push({ id: item.id, error: item.error || '动态 CG 导出失败。' }); }
    }
    save({ phase: 'motion', checked: Math.min(motionJobs.size, i + chunk.length) });
  }

  // --- Story step 6: write parsed story JSON -----------------------------
  save({ phase: 'stories', message: '写入剧情文件…' });
  for (const entry of parsed) {
    const steps = entry.steps.map(step => ({
      kind: step.kind,
      speaker: step.speaker,
      text: step.text,
      voiceFile: step.voiceId ? storyVoiceFiles.get(step.voiceId) || '' : '',
      backgroundFile: step.backgroundId ? bgImages.get(step.backgroundId) || '' : '',
      cgFile: step.cgStill ? cgImages.get(`${step.cgStill}:${step.cgScene}`) || '' : '',
      bgmFile: step.bgmId ? storyBgmFiles.get(step.bgmId) || '' : '',
      seFile: step.seId ? storySeFiles.get(step.seId) || '' : '',
      movieFile: step.movieFile || '',
      stage: step.stage || []
    }));
    const { story } = entry;
    const doc = {
      format: 'ayarabux-story', formatVersion: 1,
      id: story.id, path: story.id, title: story.title, storyTitle: story.title,
      kind: story.kind, role: story.role, character: story.character,
      adventureId: story.adventureId, chapter: story.chapter || '',
      category: story.category, categoryLabel: story.categoryLabel,
      synopsis: entry.synopsis,
      cast: [...new Set(steps.map(step => step.speaker).filter(Boolean))],
      dialogue: steps.filter(step => step.kind === 'dialogue').length,
      episodes: 1,
      voiceTotal: steps.filter(step => step.voiceFile).length,
      steps
    };
    const outFile = path.join(library, 'stories', `${story.id}.json`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(doc));
  }

  save({ phase: 'done', state: 'ready', targets: imageJobs.size + audioJobs.size + motionJobs.size + uniqueStories.length, finished: new Date().toISOString() });
  return state;
}
