import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import {
  CocosIndex, downloadNativeTo, fetchScenarioText, getPortraitLayout, loadIndex,
  localAudioRel, localImageRel, mapLimit, emotionRect
} from './source.ts';
import { bodyCocosPath, emotionCocosPath, parseScript, ParsedScript } from './script.ts';
import type { ScriptLine } from './script.ts';
import { CatalogCharacter, CatalogStory, GameCatalog, readBgmMap, readCatalog } from './catalog.ts';

function existsInLibrary(root: string, rel: string): boolean {
  try { return fs.statSync(path.join(root, 'library', rel)).size > 0; } catch { return false; }
}

export interface PlaybackStand {
  slot: string; asset: string; bodyId: string; emotionId: string;
  body: string; emotion: string; rect: { x: number; y: number; w: number; h: number };
  x: number; y: number; scaleX: number; scaleY: number; alpha: number; dim: number; order: number;
}

export interface PlaybackLine {
  speaker: string; text: string; voice: string;
  bgm: string; bgmTitle: string; sounds: string[];
  bgs: { key: string; kind: string; layer: string; file: string; alpha: number; x?: number; y?: number }[];
  anims: { slot: string; frames: string[]; alpha: number; loop: boolean; playing: boolean; startOffset: number; motionSeq?: number }[];
  stands: PlaybackStand[];
  speakerFace: { body: string; emotion: string; rect: { x: number; y: number; w: number; h: number }; x: number; y: number; scale: number } | null;
  fade: number; fadeColor: string; mesVisible: boolean; camZoom: number; camX: number; camY: number; caption: string;
  titleCard: boolean; titleCardTransient?: boolean; cine: boolean; shakeId: number;
}

export interface StoryDocument {
  format: 'koihimetaisen-story';
  id: string;
  title: string;
  storyTitle: string;
  kind: string;
  kindLabel: string;
  category: string;
  categoryLabel: string;
  character: string;
  adult: boolean;
  cast: string[];
  dialogue: number;
  voiceTotal: number;
  voiceSaved: number;
  layouts: Record<string, { canvasW: number; canvasH: number; elements: Record<string, { x: number; y: number; w: number; h: number }> }>;
  lines: PlaybackLine[];
}

function makeLocalFinder(root: string) {
  return {
    image: (cocosPath: string) => {
      const rel = localImageRel(cocosPath);
      return existsInLibrary(root, rel) ? rel : '';
    },
    audio: (cocosPath: string) => {
      const rel = localAudioRel(cocosPath);
      return existsInLibrary(root, rel) ? rel : '';
    }
  };
}

export function buildStoryDocument(
  root: string,
  meta: CatalogStory,
  parsed: ParsedScript,
  layouts: Map<string, any>
): StoryDocument {
  const finder = makeLocalFinder(root);
  const layoutPlain: StoryDocument['layouts'] = {};
  for (const [asset, l] of layouts) {
    if (!l) continue;
    layoutPlain[asset] = { canvasW: l.canvasW || 2000, canvasH: l.canvasH || 2000, elements: l.elements || {} };
  }
  const rectFor = (asset: string, emotionId: string) => emotionRect(layouts.get(asset) || null, emotionId);

  const lines: PlaybackLine[] = parsed.lines.map((l: ScriptLine) => ({
    speaker: l.speaker,
    text: l.text,
    voice: l.voice ? finder.audio(l.voice) : '',
    bgm: l.bgm ? finder.audio(l.bgm) : '',
    bgmTitle: l.bgmTitle,
    sounds: l.sounds.map(s => finder.audio(s)).filter(Boolean),
    bgs: l.bgs.map(b => ({ key: b.key, kind: b.kind, layer: b.layer, file: finder.image(b.path), alpha: b.alpha, x: b.x || 0, y: b.y || 0 })).filter(b => b.file),
    anims: l.anims.map(a => {
      const frames: string[] = [];
      for (let n = a.start; n <= a.end && frames.length < 300; n++) {
        const f = finder.image(`${a.prefix}${String(n).padStart(5, '0')}`);
        if (f) frames.push(f);
      }
      return { slot: a.slot, frames, alpha: a.alpha, loop: a.loop, playing: a.playing, startOffset: a.startOffset, motionSeq: a.motionSeq || 0 };
    }).filter(a => a.frames.length > 0),
    stands: l.stands.map(s => ({
      slot: s.slot, asset: s.asset, bodyId: s.bodyId, emotionId: s.emotionId,
      body: finder.image(bodyCocosPath(s.asset, s.bodyId)),
      emotion: finder.image(emotionCocosPath(s.asset, s.emotionId)),
      rect: rectFor(s.asset, s.emotionId),
      x: s.x, y: s.y, scaleX: s.scaleX, scaleY: s.scaleY, alpha: s.alpha, dim: s.dim, order: s.order
    })).filter(s => s.body),
    speakerFace: l.speakerFace ? (() => {
      const body = finder.image(bodyCocosPath(l.speakerFace.asset, l.speakerFace.bodyId));
      const emotion = finder.image(emotionCocosPath(l.speakerFace.asset, l.speakerFace.emotionId));
      return body ? {
        body, emotion, rect: rectFor(l.speakerFace.asset, l.speakerFace.emotionId),
        x: l.speakerFace.x, y: l.speakerFace.y, scale: l.speakerFace.scale
      } : null;
    })() : null,
    fade: l.fade, fadeColor: l.fadeColor, mesVisible: l.mesVisible,
    camZoom: l.camZoom, camX: l.camX, camY: l.camY, caption: l.caption,
    titleCard: l.titleCard, titleCardTransient: Boolean(l.titleCardTransient), cine: l.cine, shakeId: l.shakeId
  }));

  const voiceTotal = parsed.lines.filter(l => l.voice).length;
  const voiceSaved = lines.filter(l => l.voice).length;
  return {
    format: 'koihimetaisen-story',
    id: meta.id,
    title: (meta.kind === 'main' ? meta.title : (parsed.titleComment || meta.title)) || meta.id,
    storyTitle: meta.title || meta.id,
    kind: meta.kind, kindLabel: meta.kindLabel,
    category: meta.category, categoryLabel: meta.categoryLabel,
    character: meta.character,
    adult: parsed.adult,
    cast: parsed.cast,
    dialogue: lines.length,
    voiceTotal, voiceSaved,
    layouts: layoutPlain,
    lines
  };
}

export interface CollectOptions {
  root: string;
  characterId: string;
  scope: string;
  catalog: GameCatalog;
  index: CocosIndex;
  fetchResource: any;
  onProgress?: (state: any) => void;
}

export async function collectCharacter(opts: CollectOptions) {
  const { root, characterId, scope, catalog, index, fetchResource } = opts;
  const onProgress = opts.onProgress || (() => {});
  const bgmMap = readBgmMap(root, catalog);
  const character: CatalogCharacter | undefined = catalog.characters.find(c => c.id === characterId);
  if (!character) throw new Error(`未找到角色：${characterId}`);

  const stats = { targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [] as { path: string; error: string }[] };
  const recordError = (p: string, error: any) => {
    stats.failed += 1;
    if (stats.errors.length < 40) stats.errors.push({ path: p, error: String(error?.message || error) });
  };
  const emit = (phase: string, extra: any = {}) => onProgress({ phase, scope, roles: [characterId], ...extra });

  const checker = {
    voice: (p: string) => index.has(p, 'cc.AudioClip'),
    image: (p: string) => index.has(p, 'cc.ImageAsset'),
    audio: (p: string) => index.has(p, 'cc.AudioClip')
  };

  // Resolve story list for the role.
  let stories: CatalogStory[] = [];
  if (character.kind === 'story-group') stories = catalog.stories.filter(s => s.character === character.id);
  else stories = catalog.stories.filter(s => s.character === character.id || (character.kind === 'npc' && s.kind === 'char' && s.id.startsWith(`char_${character.id}`)));

  const wantStories = scope === 'all' || scope === 'stories';
  const wantPortraits = scope === 'all' || scope === 'portraits';
  const wantVoices = scope === 'all' || scope === 'voices';
  const wantCg = scope === 'all' || scope === 'cg';
  const needScripts = wantStories || wantVoices || wantCg;

  // 1) Portraits scope (standalone or part of all): download body/emotion icons & layouts.
  if (wantPortraits) {
    const portraitTasks: { url: string | null; rel: string; key: string }[] = [];
    for (const asset of character.assets) {
      for (const b of character.bodiesByAsset[asset] || ['1']) {
        const p = bodyCocosPath(asset, b);
        if (index.has(p, 'cc.ImageAsset')) portraitTasks.push({ url: index.imageUrl(p), rel: localImageRel(p), key: p });
      }
      for (const e of character.emotionsByAsset[asset] || []) {
        const p = emotionCocosPath(asset, e);
        if (index.has(p, 'cc.ImageAsset')) portraitTasks.push({ url: index.imageUrl(p), rel: localImageRel(p), key: p });
      }
    }
    if (character.iconCocosPath) {
      portraitTasks.push({ url: index.imageUrl(character.iconCocosPath), rel: localImageRel(character.iconCocosPath), key: character.iconCocosPath });
    }
    emit('portraits', { portraitTargets: portraitTasks.length, portraitChecked: 0, targets: portraitTasks.length, checked: 0 });
    let done = 0;
    await mapLimit(portraitTasks, 10, async t => {
      try {
        const r = await downloadNativeTo(root, fetchResource, t.url, t.rel);
        if (r === 'saved') stats.saved++; else stats.skipped++;
      } catch (err) { recordError(t.key, err); }
      done++;
      stats.checked++;
      if (done % 5 === 0 || done === portraitTasks.length) {
        emit('portraits', { portraitTargets: portraitTasks.length, portraitChecked: done, targets: portraitTasks.length, checked: done, saved: stats.saved, skipped: stats.skipped, failed: stats.failed, errors: stats.errors });
      }
    });
    emit('indexing', {});
    await mapLimit(character.assets, 4, async asset => {
      await getPortraitLayout(root, fetchResource, index, asset);
    });
  }

  // 2) Parse scripts needed for stories, CG, voices.
  const parsedById = new Map<string, { meta: CatalogStory; parsed: ParsedScript }>();
  if (needScripts) {
    emit('scripts', { targets: stories.length, checked: 0 });
    let done = 0;
    await mapLimit(stories, 8, async meta => {
      try {
        const raw = await fetchScenarioText(root, fetchResource, index, meta.fileNm);
        parsedById.set(meta.id, { meta, parsed: parseScript(raw, bgmMap, checker) });
      } catch (err) { recordError(meta.id, err); }
      done++;
      emit('scripts', { targets: stories.length, checked: done, failed: stats.failed });
    });
  }

  // 3) Collect file sets per category.
  const imageTargets = new Map<string, string | null>(); // key cocosPath -> url
  const audioTargets = new Map<string, string | null>();
  const assetsForLayout = new Set<string>();
  if (wantPortraits) for (const a of character.assets) assetsForLayout.add(a);

  const addImg = (p: string) => {
    if (!imageTargets.has(p) && index.has(p, 'cc.ImageAsset')) imageTargets.set(p, index.imageUrl(p));
  };
  const addAudio = (p: string) => {
    if (!audioTargets.has(p) && index.has(p, 'cc.AudioClip')) audioTargets.set(p, index.audioUrl(p));
  };

  for (const { parsed } of parsedById.values()) {
    for (const asset of parsed.assets) assetsForLayout.add(asset);
    for (const p of parsed.bodies) if (index.has(p, 'cc.ImageAsset')) imageTargets.set(p, index.imageUrl(p));
    for (const p of parsed.emotions) if (index.has(p, 'cc.ImageAsset')) imageTargets.set(p, index.imageUrl(p));

    if (wantStories) {
      for (const p of parsed.images) addImg(p);
      for (const p of parsed.animFrames) addImg(p);
      for (const p of parsed.bgms) addAudio(p);
      for (const p of parsed.ses) addAudio(p);
    }
    if (wantStories || wantVoices) {
      for (const p of parsed.voices) addAudio(p);
    }
    if (wantStories || wantCg) {
      for (const p of parsed.images) {
        if (p.startsWith('adv/stillAnim/') || p.startsWith('adv/bg/')) addImg(p);
      }
      // Also grab the 6 static stage CGs for every animated CG sequence referenced.
      for (const a of parsed.lines.flatMap(l => l.anims)) {
        for (let k = 0; k <= 5; k++) addImg(`${a.prefix}${String(k).padStart(5, '0')}`);
      }
    }
  }
  // Remove items outside story/CG scope that were pre-added (bodies/emotions only belong to story or portrait scope).
  if (!wantStories && !wantPortraits) {
    for (const { parsed } of parsedById.values()) {
      // Remove body/emotion only if not an explicit background/CG image.
      for (const p of parsed.bodies) if (imageTargets.get(p) && p.includes('/body')) imageTargets.delete(p);
      for (const p of parsed.emotions) if (imageTargets.get(p) && p.includes('/emotion')) imageTargets.delete(p);
    }
  }

  if (assetsForLayout.size) {
    emit('indexing', { targets: imageTargets.size + audioTargets.size });
    await mapLimit(assetsForLayout, 4, async asset => { await getPortraitLayout(root, fetchResource, index, asset); });
  }

  // 4) Download image & audio resources.
  const imgList = [...imageTargets.entries()];
  const audList = [...audioTargets.entries()];
  const totalAll = imgList.length + audList.length;
  stats.targets = Math.max(stats.targets, portraitScopeTargetCount(wantPortraits, character) + totalAll);
  let imgDone = 0, audDone = 0;
  emit('cg', { mediaTargets: imgList.length, mediaChecked: 0, targets: totalAll, checked: 0 });
  await mapLimit(imgList, 10, async ([p, url]) => {
    try {
      const r = await downloadNativeTo(root, fetchResource, url, localImageRel(p));
      if (r === 'saved') stats.saved++; else stats.skipped++;
    } catch (err) { recordError(p, err); }
    imgDone++;
    emit('cg', { mediaTargets: imgList.length, mediaChecked: imgDone, portraitTargets: 0, targets: totalAll, checked: imgDone + audDone, saved: stats.saved, skipped: stats.skipped, failed: stats.failed, errors: stats.errors });
  });

  emit('voices', { voiceTargets: audList.length, voiceChecked: 0, targets: totalAll, checked: imgDone + audDone });
  await mapLimit(audList, 12, async ([p, url]) => {
    try {
      const r = await downloadNativeTo(root, fetchResource, url, localAudioRel(p));
      if (r === 'saved') stats.saved++; else stats.skipped++;
    } catch (err) { recordError(p, err); }
    audDone++;
    if (audDone % 10 === 0 || audDone === audList.length) {
      emit('voices', { voiceTargets: audList.length, voiceChecked: audDone, targets: totalAll, checked: imgDone + audDone, saved: stats.saved, skipped: stats.skipped, failed: stats.failed, errors: stats.errors });
    }
  });

  // 4.5) Persist role voice & CG manifests so standalone voice/cg downloads appear in extract.
  if (audList.length) {
    const prev = readJsonManifest(path.join(root, 'metadata/voices', `${characterId}.json`));
    const map = new Map<string, any>(prev.map((v: any) => [v.id, v]));
    for (const [p] of audList) {
      if (!p.startsWith('sound/voice/')) continue;
      const file = localAudioRel(p);
      map.set(file, { id: file, file, path: p });
    }
    writeAtomicFileSync(path.join(root, 'metadata/voices', `${characterId}.json`), JSON.stringify([...map.values()]));
  }
  if (imgList.length) {
    const prev = readJsonManifest(path.join(root, 'metadata/cgs', `${characterId}.json`));
    const map = new Map<string, any>(prev.map((v: any) => [v.file, v]));
    for (const [p] of imgList) {
      if (!p.startsWith('adv/stillAnim/') && !p.startsWith('adv/bg/')) continue;
      const file = localImageRel(p);
      if (map.has(file)) continue;
      const base = p.split('/').pop() || p;
      map.set(file, { id: `cg-${file}`, file, label: p.startsWith('adv/stillAnim/') ? `CG ${base}` : `背景 ${base}` });
    }
    writeAtomicFileSync(path.join(root, 'metadata/cgs', `${characterId}.json`), JSON.stringify([...map.values()]));
  }

  // 5) Write playable story documents.
  if (wantStories) {
    emit('extracting', { targets: parsedById.size, checked: 0 });
    let done = 0;
    for (const { meta, parsed } of parsedById.values()) {
      const layouts = new Map<string, any>();
      for (const asset of new Set(parsed.assets)) {
        layouts.set(asset, await getPortraitLayout(root, fetchResource, index, asset));
      }
      const doc = buildStoryDocument(root, meta, parsed, layouts);
      writeAtomicFileSync(path.join(root, 'library/stories', `${meta.id}.json`), JSON.stringify(doc));
      done++;
      emit('extracting', { targets: parsedById.size, checked: done });
    }
  }

  return {
    targets: stats.targets,
    checked: stats.checked,
    saved: stats.saved,
    skipped: stats.skipped,
    failed: stats.failed,
    errors: stats.errors,
    stories: wantStories ? parsedById.size : 0,
    roleIds: [characterId]
  };
}

function readJsonManifest(file: string): any[] {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}

function portraitScopeTargetCount(want: boolean, character: CatalogCharacter): number {
  if (!want) return 0;
  let n = 0;
  for (const asset of character.assets) n += (character.bodiesByAsset[asset]?.length || 0) + (character.emotionsByAsset[asset]?.length || 0);
  return n;
}

/**
 * 用当前解析器离线重建本地已有缓存剧本的播放 JSON（不访问网络），并刷新 library/index.json。
 * 只处理本地已存在 metadata/scripts/<fileNm>.txt 与对应 .layout 缓存的剧情。
 */
export async function rebuildLocalStories(root: string, opts: { onlyIds?: Iterable<string>; extract?: boolean } = {}): Promise<{ rebuilt: number; totalVoicesSaved: number }> {
  const catalog = readCatalog(root);
  const offline = (async () => { throw new Error('offline rebuild'); }) as any;
  const index = await loadIndex(root, offline);
  const bgmMap = readBgmMap(root, catalog);
  const checker = {
    voice: (p: string) => index.has(p, 'cc.AudioClip'),
    image: (p: string) => index.has(p, 'cc.ImageAsset'),
    audio: (p: string) => index.has(p, 'cc.AudioClip')
  };
  const only = opts.onlyIds ? new Set(opts.onlyIds) : null;
  let rebuilt = 0, totalVoicesSaved = 0;
  for (const meta of catalog.stories) {
    if (only && !only.has(meta.id)) continue;
    const safeScript = String(meta.fileNm).replace(/[^A-Za-z0-9_-]/g, '');
    const scriptFile = path.join(root, 'metadata/scripts', `${safeScript}.txt`);
    if (!fs.existsSync(scriptFile)) continue;
    const raw = fs.readFileSync(scriptFile, 'utf8');
    const parsed = parseScript(raw, bgmMap, checker);
    const layouts = new Map<string, any>();
    for (const asset of new Set(parsed.assets)) {
      const safe = String(asset).replace(/[^A-Za-z0-9_-]/g, '');
      if (!fs.existsSync(path.join(root, 'metadata/layouts', `${safe}.json`))) continue;
      layouts.set(asset, await getPortraitLayout(root, offline, index, asset));
    }
    const doc = buildStoryDocument(root, meta, parsed, layouts);
    fs.mkdirSync(path.join(root, 'library/stories'), { recursive: true });
    writeAtomicFileSync(path.join(root, 'library/stories', `${meta.id}.json`), JSON.stringify(doc));
    rebuilt++;
    totalVoicesSaved += doc.voiceSaved;
  }
  if (opts.extract !== false && rebuilt > 0) {
    const { extractLibrary } = await import('./extract.ts');
    extractLibrary(root);
  }
  return { rebuilt, totalVoicesSaved };
}
