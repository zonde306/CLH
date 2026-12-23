import fs from 'node:fs';
import path from 'node:path';
import { Resources, eachLimit, readJson, writeJson, MASTER_BUNDLES } from './resources.ts';
import { readCatalog } from './catalog.ts';
import { runUnity } from './unity.ts';
import { spineMetadata, pickDefaultAnimation } from './spine.ts';

const hasFile = (root: string, file: string | null | undefined) =>
  typeof file === 'string' && !file.includes('..') && fs.existsSync(path.join(root, 'library', file));
const readExports = (root: string) => readJson(path.join(root, 'metadata/exports.json'), {});
const readBookCache = (root: string) => readJson(path.join(root, 'metadata/books.json'), {});
const BOOK_CACHE_VERSION = 4;

export async function extract(
  root: string,
  progress = (_state: any) => {},
  { resources = new Resources(root), allowDownload = false, roles, scope = 'all' }: any = {}
) {
  await resources.ensureAblist();
  const catalog = readCatalog(root);
  const selectedRoles = new Set<string>(allowDownload
    ? (Array.isArray(roles) ? roles : catalog.characters.map((role: any) => role.id))
    : []);
  const scopeDownloads = (kind: string) => {
    if (scope === 'all') return true;
    if (kind === 'icon') return scope === 'portraits';
    if (kind === 'pose') return scope === 'portraits';
    if (kind === 'motion') return scope === 'motions';
    if (kind === 'voice') return scope === 'voices';
    if (kind === 'story') return scope === 'stories' || scope === 'voices' || scope === 'cg';
    return false;
  };
  const canDownload = (roleId: string, kind: string) =>
    allowDownload && selectedRoles.has(roleId) && scopeDownloads(kind);
  const previous = readJson(path.join(root, 'library/index.json'), {});
  const previousRoles = new Map<string, any>((previous.characters || []).map((c: any) => [c.id, c]));
  const exports = readExports(root);
  const books = readBookCache(root);
  const issues: any[] = [];

  let configFile: string | null = null;
  try {
    configFile = resources.file(MASTER_BUNDLES.config);
    if (!configFile && allowDownload) configFile = await resources.get(MASTER_BUNDLES.config);
  } catch (error) {
    issues.push({ asset: 'config', error: error.message });
  }

  const ensureFile = async (bundle: string | null | undefined, download = true) => {
    if (!bundle || !resources.exists(bundle)) return null;
    const md5 = resources.md5Of(bundle);
    let file = resources.file(md5);
    if (!file && download && allowDownload) {
      try { file = await resources.get(md5); }
      catch (error) { issues.push({ asset: bundle, error: error.message }); return null; }
    }
    return file;
  };

  const savedEntry = (id: string, source: string) => {
    const saved = exports[id];
    if (!saved || saved.source !== source || !hasFile(root, saved.file)) return null;
    if (saved.atlas && !hasFile(root, saved.atlas)) return null;
    return saved;
  };

  const requests: any[] = [];
  const requestIds = new Set<string>();
  const addRequest = (request: any) => {
    if (requestIds.has(request.id)) return;
    requestIds.add(request.id);
    requests.push(request);
  };
  const skeletonMeta = new Map<string, { kind: string; label: string; source: string }>();
  const planSkeleton = (id: string, kind: string, label: string, source: string, file: string | null) => {
    if (!file) return false;
    if (!skeletonMeta.has(id)) skeletonMeta.set(id, { kind, label, source });
    if (!savedEntry(id, source)) addRequest({ id, kind: 'skeleton', files: [file], source });
    return true;
  };

  // Parse story scripts that are already available locally.
  const pendingBooks: any[] = [];
  const storyPlans: any[] = [];
  for (const role of catalog.characters) {
    for (const story of role.stories || []) {
      const file = resources.file(story.bundle);
      if (!file) continue;
      const cacheKey = `${BOOK_CACHE_VERSION}:${story.id}:${story.bundle}`;
      if (books[cacheKey]) storyPlans.push({ role, story, parsed: books[cacheKey], cacheKey });
      else pendingBooks.push({ role, story, file, cacheKey });
    }
  }
  const debug = process.env.MONMUSUTDX_DEBUG === '1';
  const debugStart = (label: string, size: number) => { if (debug) console.error(`[monmusutdx] ${label}: ${size} request(s)`); };
  if (pendingBooks.length) {
    try {
      debugStart('parse books', pendingBooks.length);
      const result = await runUnity({
        command: 'books', files: pendingBooks.map(item => item.file), config: configFile || undefined
      });
      if (debug) console.error('[monmusutdx] books parsed');
      for (const [index, item] of pendingBooks.entries()) {
        const entry = result.books?.[index];
        if (entry?.book) {
          books[item.cacheKey] = entry.book;
          storyPlans.push({ ...item, parsed: entry.book });
        } else {
          issues.push({ story: item.story.id, error: entry?.error || '剧情解析失败。' });
        }
      }
    } catch (error) {
      issues.push({ stories: true, error: error.message });
    }
  }

  // Static role assets: icons, portrait skeletons, dynamic CG skeletons, character voices.
  const rolePlans = new Map<string, { icons: any[]; poses: any[]; motions: any[]; voices: any[] }>();
  for (const role of catalog.characters) {
    const plan = { icons: [], poses: [], motions: [], voices: [] };
    for (const portrait of role.portraits || []) {
      const file = await ensureFile(portrait.bundle, canDownload(role.id, 'icon'));
      if (!file) continue;
      const id = `icon:${role.id}:${portrait.phase}`;
      if (!savedEntry(id, portrait.bundle)) {
        addRequest({ id, kind: 'image', files: [file], source: portrait.bundle, roleId: role.id, label: portrait.label, phase: portrait.phase });
      }
      plan.icons.push({ id, source: portrait.bundle, label: portrait.label, phase: portrait.phase });
    }
    for (const pose of role.poses || []) {
      const file = await ensureFile(pose.bundle, canDownload(role.id, 'pose'));
      if (!file) continue;
      const id = `pose:${pose.stem}`;
      planSkeleton(id, 'portrait', pose.label, pose.bundle, file);
      plan.poses.push({ id, stem: pose.stem, label: pose.label, source: pose.bundle });
    }
    for (const motion of role.motions || []) {
      const file = await ensureFile(motion.bundle, canDownload(role.id, 'motion'));
      if (!file) continue;
      const id = `motion:${motion.stem}`;
      planSkeleton(id, 'cg', motion.label, motion.bundle, file);
      plan.motions.push({ id, stem: motion.stem, label: motion.label, source: motion.bundle });
    }
    for (const voice of role.voices || []) {
      const file = await ensureFile(voice.bundle, canDownload(role.id, 'voice'));
      if (!file) continue;
      const id = `voice:${role.id}:${voice.resource}:${voice.fileId}`;
      if (!savedEntry(id, voice.bundle)) {
        addRequest({ id, kind: 'audio', files: [file], source: voice.bundle });
      }
      plan.voices.push({ id, source: voice.bundle, label: voice.label });
    }
    rolePlans.set(role.id, plan);
  }

  // Prefetch story media bundles concurrently; script parsing was sequential and
  // one role can reference hundreds of scene, sound and voice bundles.
  const storyBundles = new Set<string>();
  for (const plan of storyPlans) {
    if (!canDownload(plan.role.id, 'story')) continue;
    for (const step of plan.parsed.steps || []) {
      if ((step.op === 'bg' || step.op === 'sprite' || step.op === 'bgm' || step.op === 'se') && step.bundle) storyBundles.add(step.bundle);
      else if (step.op === 'text') {
        if (step.voiceBundle) storyBundles.add(step.voiceBundle);
        if (step.pose) storyBundles.add(`Pose/${step.pose}`);
      } else if (step.op === 'character' && step.pose) {
        storyBundles.add(`Pose/${step.pose}`);
      }
    }
  }
  debugStart('prefetch media', storyBundles.size);
  await eachLimit([...storyBundles], async (bundle: string) => { await ensureFile(bundle); }, 8);
  resources.save();

  // Story media: images, audio, voices and any extra pose skeletons used in scripts.
  const mediaRequests = new Map<string, { kind: string; source: string }>();
  const mediaFile = async (kind: string, bundle: string | null | undefined, download = true) => {
    const file = await ensureFile(bundle, download);
    if (!file || !bundle) return null;
    const source = resources.md5Of(bundle);
    const id = `media:${kind}:${source}`;
    mediaRequests.set(id, { kind, source });
    if (!savedEntry(id, source)) addRequest({ id, kind, files: [file], source });
    return id;
  };
  const storyPlans2: any[] = [];
  for (const plan of storyPlans) {
    const media: any = { bg: {}, sprites: {}, bgm: {}, se: {}, voices: {}, poses: {} };
    const poseStems = new Set<string>();
    const storyDownload = canDownload(plan.role.id, 'story');
    const addPose = async (stem: string | undefined) => {
      if (!stem || poseStems.has(stem)) return;
      const bundle = `Pose/${stem}`;
      const file = await ensureFile(bundle, storyDownload);
      if (!file) return;
      const r18 = stem.startsWith('r18_');
      const motionId = `motion:${stem}`;
      const id = r18 && skeletonMeta.has(motionId) ? motionId : `pose:${stem}`;
      const kind = r18 ? 'cg' : 'portrait';
      const label = skeletonMeta.get(id)?.label || stem;
      if (planSkeleton(id, kind, label, bundle, file)) {
        poseStems.add(stem);
        media.poses[stem] = id;
      }
    };
    for (const step of plan.parsed.steps || []) {
      if (step.op === 'bg' || step.op === 'sprite') {
        const label = step.label;
        const bucket = step.op === 'bg' ? 'bg' : 'sprites';
        if (!label || media[bucket][label]) continue;
        const id = await mediaFile('image', step.bundle, storyDownload);
        if (id) media[bucket][label] = id;
      } else if (step.op === 'bgm' || step.op === 'se') {
        const label = step.op === 'bgm' ? step.name : step.label;
        const bucket = step.op;
        if (!label || media[bucket][label]) continue;
        const id = await mediaFile('audio', step.bundle, storyDownload);
        if (id) media[bucket][label] = id;
      } else if (step.op === 'text') {
        if (step.voice && !media.voices[step.voice]) {
          const id = await mediaFile('audio', step.voiceBundle, storyDownload);
          if (id) media.voices[step.voice] = id;
        }
        if (step.pose) await addPose(step.pose);
      } else if (step.op === 'character') {
        if (step.pose) await addPose(step.pose);
      }
    }
    storyPlans2.push({ ...plan, media });
  }

  if (requests.length) {
    debugStart('export assets', requests.length);
    const results = await runUnity({ command: 'export', requests, output: path.join(root, 'library') });
    for (const result of results) {
      if (result.error) { issues.push({ asset: result.id, error: result.error }); continue; }
      const request = requests.find(item => item.id === result.id);
      if (!request) continue;
      if (request.kind === 'skeleton') {
        const model = result.model;
        if (!model || !hasFile(root, model.file)) { issues.push({ asset: result.id, error: '导出文件缺失。' }); continue; }
        try {
          const meta = spineMetadata(path.join(root, 'library', model.file), model.format);
          exports[result.id] = {
            source: request.source, kind: 'skeleton', file: model.file, atlas: model.atlas,
            format: model.format, animations: meta.animations,
            defaultAnimation: pickDefaultAnimation(meta.animations, request.id.startsWith('motion:') ? 'cg' : 'portrait')
          };
        } catch (error) {
          issues.push({ asset: result.id, error: error.message });
        }
        continue;
      }
      const product = request.kind === 'image' ? result.image : result.audio;
      if (!product || !hasFile(root, product.file)) { issues.push({ asset: result.id, error: '导出文件缺失。' }); continue; }
      exports[result.id] = { ...product, source: request.source };
    }
  }
  writeJson(path.join(root, 'metadata/exports.json'), exports);
  writeJson(path.join(root, 'metadata/books.json'), books);

  const exportEntry = (id: string | null | undefined) => {
    if (!id) return null;
    const saved = exports[id];
    return saved && hasFile(root, saved.file) ? saved : null;
  };
  const skeletons = new Map<string, any>();
  const skeletonModel = (id: string, characterId?: string) => {
    const saved = exportEntry(id);
    if (!saved) return null;
    const meta = skeletonMeta.get(id) || {
      kind: id.startsWith('motion:') ? 'cg' : 'portrait', label: id, source: saved.source
    };
    let model = skeletons.get(id);
    if (!model) {
      model = {
        id, kind: meta.kind, label: meta.label, file: saved.file,
        animations: saved.animations || [],
        defaultAnimation: saved.defaultAnimation || pickDefaultAnimation(saved.animations || [], meta.kind),
        characters: []
      };
      skeletons.set(id, model);
    }
    if (characterId) {
      if (!model.character) model.character = characterId;
      if (!model.characters.includes(characterId)) model.characters.push(characterId);
    }
    return model;
  };

  const audioMap = new Map<string, any>();
  const addAudio = (item: any) => { if (!audioMap.has(item.id)) audioMap.set(item.id, item); };

  const roleStories = new Map<string, any[]>();
  const roleCg = new Map<string, any[]>();
  const stories: any[] = [];
  for (const plan of storyPlans2) {
    const role = plan.role;
    const story = plan.story;
    const parsed = plan.parsed;
    const media: any = { bg: {}, sprites: {}, bgm: {}, se: {}, voices: {}, poses: {} };
    let missingAssets = 0;
    for (const bucket of ['bg', 'sprites', 'bgm', 'se', 'voices']) {
      for (const [label, id] of Object.entries<any>(plan.media[bucket])) {
        const saved = exportEntry(id);
        if (saved?.file) media[bucket][label] = saved.file;
        else missingAssets++;
      }
    }
    let voiceSaved = 0;
    for (const step of parsed.steps || []) {
      if (step.op === 'text' && step.voice && media.voices[step.voice]) voiceSaved++;
      if (step.op === 'bg' && step.kind === 'Event' && step.label) {
        const id = plan.media.bg[step.label];
        const saved = exportEntry(id);
        if (saved?.file) {
          const list = roleCg.get(role.id) || [];
          if (!list.some(item => item.file === saved.file)) list.push({ file: saved.file, label: step.label });
          roleCg.set(role.id, list);
        }
      }
    }
    for (const [stem, id] of Object.entries<any>(plan.media.poses)) {
      const model = skeletonModel(id, role.id);
      if (model) media.poses[stem] = id;
    }
    for (const bucket of ['bgm', 'se', 'voices']) {
      for (const [label, id] of Object.entries<any>(plan.media[bucket])) {
        const saved = exportEntry(id);
        if (!saved?.file) continue;
        if (bucket === 'bgm') {
          addAudio({
            id, character: null, context: 'bgm', category: 'bgm', group: '剧情音乐',
            label, file: saved.file
          });
        } else if (bucket === 'se') {
          addAudio({
            id, character: null, context: 'se', category: 'se', group: '剧情音效',
            label, file: saved.file
          });
        } else {
          addAudio({
            id, character: role.id, context: 'story', category: 'story-voice', group: '剧情配音',
            label, file: saved.file
          });
        }
      }
    }
    const file = `stories/${story.id}.json`;
    writeJson(path.join(root, 'library', file), {
      version: 2, id: story.id, title: story.title, adult: !!story.adult, scenario: story.scenarioName,
      steps: parsed.steps || [], media, dialogue: parsed.dialogue || 0, voiceTotal: parsed.voiceTotal || 0
    });
    const meta = {
      id: story.id, character: role.id, title: story.title, adult: !!story.adult, kind: 'character',
      file, scriptFormat: 'json', segments: 1, expectedSegments: 1, complete: true,
      missingAssets, unsupported: 0, dialogue: parsed.dialogue || 0, voiceTotal: parsed.voiceTotal || 0,
      voiceSaved, downloaded: true,
      category: story.adult ? 'adult' : 'all-ages',
      categoryLabel: story.adult ? '含成人内容' : '全年龄',
      tags: [story.adult ? '含成人内容' : '全年龄']
    };
    const list = roleStories.get(role.id) || [];
    list.push(meta);
    roleStories.set(role.id, list);
    stories.push(meta);
  }

  // Static role voice audio items.
  for (const role of catalog.characters) {
    const plan = rolePlans.get(role.id);
    for (const voice of plan?.voices || []) {
      const saved = exportEntry(voice.id);
      if (!saved?.file) continue;
      addAudio({
        id: voice.id, character: role.id, context: 'character', category: 'voice',
        group: '角色语音', label: voice.label, file: saved.file
      });
    }
  }
  const audio = [...audioMap.values()];

  const characters: any[] = [];
  for (const role of catalog.characters) {
    const plan = rolePlans.get(role.id);
    const previousRole = previousRoles.get(role.id);
    const portraitSlots: any[] = [];
    for (const pose of plan?.poses || []) {
      const model = skeletonModel(pose.id, role.id);
      if (model) portraitSlots.push({ phase: 'pose:' + pose.stem, label: pose.label, model: pose.id });
    }
    for (const icon of plan?.icons || []) {
      const saved = exportEntry(icon.id);
      if (saved?.file) portraitSlots.push({ phase: icon.phase, label: icon.label, file: saved.file });
    }
    let portraits = portraitSlots;
    if (!portraits.length) {
      portraits = (previousRole?.portraits || []).filter((item: any) =>
        hasFile(root, item.file) || (item.model && skeletons.has(item.model) && hasFile(root, skeletons.get(item.model)?.file)));
    }
    const motionIds: string[] = [];
    for (const motion of plan?.motions || []) {
      const model = skeletonModel(motion.id, role.id);
      if (model) motionIds.push(motion.id);
    }
    const cg = roleCg.get(role.id) || (previousRole?.cg || []).filter((item: any) => hasFile(root, item.file));
    let storiesForRole = roleStories.get(role.id) || [];
    if (!storiesForRole.length) {
      for (const old of previous.stories || []) {
        if (old.character === role.id && hasFile(root, old.file)) {
          storiesForRole.push(old);
          if (!stories.some(item => item.id === old.id)) stories.push(old);
        }
      }
    }
    const voices = audio.filter(item => item.character === role.id && item.context === 'character');
    const icon = portraitSlots.find(item => item.file)?.file || (hasFile(root, previousRole?.icon) ? previousRole.icon : null);
    characters.push({
      id: role.id, name: role.name, nameAliases: role.nameAliases || [role.name],
      rarityId: role.rarityId ?? null, rarityLabel: role.rarityLabel || '', kind: 'character',
      resources: role.resources || [],
      hasDynamicCg: motionIds.length > 0 || (role.motions || []).length > 0,
      cgAvailable: cg.length > 0 || (role.stories || []).length > 0,
      voiceAvailable: voices.length > 0 || (role.voices || []).length > 0,
      storyAvailable: storiesForRole.length > 0,
      icon, portraits, cg, motions: motionIds, voices: voices.map(item => item.id),
      stories: storiesForRole.map(item => item.id), voiceSaved: voices.length,
      collected: !!(icon || portraits.length || cg.length || motionIds.length || voices.length || storiesForRole.length)
    });
  }

  const skeletonsOut = [...skeletons.values()].filter(model => hasFile(root, model.file));
  for (const old of previous.skeletons || []) {
    if (!skeletons.has(old.id) && hasFile(root, old.file)) skeletonsOut.push(old);
  }
  for (const old of previous.audio || []) {
    if (!audioMap.has(old.id) && hasFile(root, old.file)) audio.push(old);
  }

  const stats = {
    characters: characters.length,
    icons: characters.filter(c => c.icon).length,
    portraits: characters.reduce((n, c) => n + c.portraits.length, 0),
    cg: characters.reduce((n, c) => n + c.cg.length, 0),
    audio: audio.length,
    characterVoices: audio.filter(a => a.context === 'character').length,
    stories: stories.length,
    collected: characters.filter(c => c.collected).length,
    issues: issues.length
  };
  const index = {
    version: 2, game: 'monmusutdx', characters, stories, audio, images: [], skeletons: skeletonsOut, issues, stats
  };
  writeJson(path.join(root, 'library/index.json'), index);
  progress({ state: 'ready', stats });
  return index;
}

if (require.main === module) {
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/monmusutdx');
  require('../../../app/projects.ts').withPackLock(root, () => extract(root))
    .then((index: any) => console.log(JSON.stringify(index.stats)))
    .catch((error: any) => { console.error(error.message); process.exitCode = 1; });
}

export { extract as extractLibrary };
