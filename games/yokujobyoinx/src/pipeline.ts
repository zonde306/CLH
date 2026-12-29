import fs from 'node:fs';
import path from 'node:path';
import {
  GAME_NAME, localMediaRel, storySlug, statusPath, libraryIndexPath, SCOPES,
} from './config.ts';
import { loadSourceBundle, loadRawScripts, type SourceBundle, type SpinePkg } from './manifest.ts';
import { compileStory, type CompiledStory } from './story.ts';
import {
  readJson, writeJsonAtomic, downloadFile, mapLimit, isFileComplete,
  type DownloadTarget,
} from './source.ts';

export interface StoryMeta {
  id: string;
  title: string;
  file: string;
  script: string;
  scriptFormat: string;
  builtIn: boolean;
  downloaded: boolean;
  complete: boolean;
  category?: string;
  categoryLabel?: string;
  adult?: boolean;
  character?: string;
  characters?: string[];
  tags?: string[];
  dialogue: number;
  voiceTotal: number;
  voiceSaved: number;
  scriptName?: string;
}

export interface AssetSets {
  spines: Set<string>;   // spine logical skeleton keys
  images: Set<string>;   // image/bg logical keys
  voices: Set<string>;   // voice logical wav keys (audio/voice/...)
  music: Set<string>;    // bgm logical mp3 keys
  sounds: Set<string>;   // se logical wav keys
}

function emptySets(): AssetSets {
  return { spines: new Set(), images: new Set(), voices: new Set(), music: new Set(), sounds: new Set() };
}

function mergeSets(...all: AssetSets[]): AssetSets {
  const out = emptySets();
  for (const s of all) {
    for (const v of s.spines) out.spines.add(v);
    for (const v of s.images) out.images.add(v);
    for (const v of s.voices) out.voices.add(v);
    for (const v of s.music) out.music.add(v);
    for (const v of s.sounds) out.sounds.add(v);
  }
  return out;
}

export interface LibraryPlan {
  index: { characters: any[]; skeletons: any[]; stories: StoryMeta[]; [k: string]: unknown };
  stories: Map<string, CompiledStory & { title: string }>;
  // scope -> global sets
  globalScopeSets: Record<string, AssetSets>;
  // characterId -> scope -> sets
  charScopeSets: Map<string, Record<string, AssetSets>>;
  bundle: SourceBundle;
}

function spineDirRel(spineKey: string): string {
  // spine/role_spine/skin_x/skeleton.json -> media/spine/role_spine/skin_x
  const dir = spineKey.replace(/\/skeleton\.json$/i, '');
  return `media/${dir}`;
}

function spineLocalFiles(spineKey: string): { skel: string; atlas: string } {
  const base = spineDirRel(spineKey);
  return { skel: `${base}/skeleton.json`, atlas: `${base}/skeleton.atlas` };
}

function readAnimsFromLocalSkeleton(absPath: string): string[] | null {
  const j = readJson<any>(absPath, null);
  if (j && j.animations && typeof j.animations === 'object') return Object.keys(j.animations);
  return null;
}

export function writeStatus(root: string, data: Record<string, unknown>): void {
  writeJsonAtomic(statusPath(root), { updatedAt: new Date().toISOString(), ...data });
}

export function readStatus(root: string): Record<string, unknown> {
  const st = readJson<Record<string, unknown> | null>(statusPath(root), null);
  if (st && typeof st === 'object') return st;
  const hasIndex = fs.existsSync(libraryIndexPath(root));
  return {
    state: hasIndex ? 'ready' : 'idle',
    message: hasIndex ? '本地资源库已就绪' : '尚未收集资源',
  };
}

export async function buildLibraryPlan(root: string, opts: { fresh?: boolean } = {}): Promise<LibraryPlan> {
  const bundle = await loadSourceBundle(root, { fresh: opts.fresh });
  const T = bundle.tables;
  const heroRows = (T.hero || []).filter(h => h && h.id !== undefined);
  const skinById = new Map<number, any>();
  for (const s of T.skin || []) if (s && s.id !== undefined) skinById.set(Number(s.id), s);
  const heroSkinById = new Map<number, any>();
  for (const s of T.hero_skin || []) if (s && s.id !== undefined) heroSkinById.set(Number(s.id), s);
  const sectionById = new Map<number, any>();
  for (const s of T.story_section || []) if (s && s.id !== undefined) sectionById.set(Number(s.id), s);
  const heroVoiceRows = (T.hero_voice || []).filter(v => v && Number(v.export ?? 1) !== 0);

  // Static CG lookup by 7-digit hero id from cg_<9digits>.jpg
  const cgByHero = new Map<string, string[]>();
  const allBgKeys: string[] = [];
  const allMusicKeys: string[] = [];
  const allSoundKeys: string[] = [];
  const allVoiceKeys: string[] = [];
  for (const key of bundle.images.keys()) {
    if (/^bg\/story_bg\/[^/]+\.(jpg|png)$/i.test(key)) allBgKeys.push(key);
    const m = /^bg\/story_bg\/cg_(\d{7})(\d{2})\.(jpg|png)$/i.exec(key);
    if (m) {
      const arr = cgByHero.get(m[1]) || [];
      arr.push(key);
      cgByHero.set(m[1], arr);
    }
  }
  for (const key of bundle.assets.keys()) {
    if (/^audio\/music\/[^/]+\.mp3$/i.test(key)) allMusicKeys.push(key);
    if (/^audio\/sound\/[^/]+\.wav$/i.test(key)) allSoundKeys.push(key);
    if (/^audio\/voice\/[^/]+\/[^/]+\.wav$/i.test(key)) allVoiceKeys.push(key);
  }
  for (const arr of cgByHero.values()) arr.sort();

  // Basename -> logical image keys index for icon lookup
  const imageByBase = new Map<string, string[]>();
  for (const key of bundle.images.keys()) {
    if (!/\.(png|jpg)$/i.test(key)) continue;
    if (!key.startsWith('image/')) continue;
    const b = key.slice(key.lastIndexOf('/') + 1).toLowerCase();
    const arr = imageByBase.get(b) || [];
    arr.push(key);
    imageByBase.set(b, arr);
  }
  const iconKeysToDownload = new Set<string>();
  function resolveIcon(iconName: string, extraCandidates: string[] = []): { local: string; key: string } {
    const candidates = [iconName, ...extraCandidates].filter(Boolean).map(s => String(s).trim());
    for (const c of candidates) {
      const direct = `image/head/role/${c}.png`;
      if (bundle.images.has(direct)) { iconKeysToDownload.add(direct); return { local: localMediaRel(direct), key: direct }; }
      const byBase = imageByBase.get(`${c}.png`.toLowerCase());
      if (byBase && byBase.length) {
        const best = byBase.find(k => k.startsWith('image/head/role/')) || byBase.find(k => k.startsWith('image/head/')) || byBase[0];
        iconKeysToDownload.add(best);
        return { local: localMediaRel(best), key: best };
      }
    }
    return { local: '', key: '' };
  }

  // Build chapter -> section mapping
  const sectionAssignment = new Map<number, { charId: string; category: string; categoryLabel: string; sectionOrder: number }>();
  const mainChapters = (T.story_chapter || []).filter(c => Number(c.chapter_type) === 1).sort((a, b) => Number(a.id) - Number(b.id));
  const heroChapters = (T.story_chapter || []).filter(c => Number(c.chapter_type) === 3);
  for (const ch of mainChapters) {
    const ids: number[] = Array.isArray(ch.chapter_index) ? ch.chapter_index.map(Number) : [];
    const label = `${ch.chapter_title || ch.id + '章'} ${ch.chapter_name || ''}`.trim();
    ids.forEach((sid, i) => sectionAssignment.set(sid, { charId: 'main', category: `chapter-${ch.id}`, categoryLabel: label, sectionOrder: i }));
  }
  for (const ch of heroChapters) {
    const heroId = String(ch.chapter_adscription || '').trim();
    const ids: number[] = Array.isArray(ch.chapter_index) ? ch.chapter_index.map(Number) : [];
    ids.forEach((sid, i) => {
      const sec = sectionById.get(sid);
      const isAdult = /R18/i.test(sec?.performence_data || '') || /アダルト/.test(sec?.section_title || '') || i > 0;
      sectionAssignment.set(sid, {
        charId: heroId || 'main',
        category: isAdult ? 'adult' : 'normal',
        categoryLabel: isAdult ? 'アダルトシーン' : 'ノーマルシーン',
        sectionOrder: i,
      });
    });
  }

  // Collect all section rows (ordered) plus guide_r18
  interface PlannedStory {
    scriptName: string;
    title: string;
    charId: string;
    category?: string;
    categoryLabel?: string;
    tags: string[];
    orderKey: string;
  }
  const plannedStories: PlannedStory[] = [];
  for (const sec of T.story_section || []) {
    const scriptName = String(sec?.performence_data || '').trim();
    if (!scriptName) continue;
    const assign = sectionAssignment.get(Number(sec.id)) || { charId: 'main', category: 'other', categoryLabel: 'その他', sectionOrder: 0 };
    const isR18 = /R18/i.test(scriptName);
    plannedStories.push({
      scriptName,
      title: `${sec.section_title ? sec.section_title + '｜' : ''}${sec.section_name || scriptName}`,
      charId: assign.charId,
      category: assign.category,
      categoryLabel: assign.categoryLabel,
      tags: isR18 ? ['R18'] : [],
      orderKey: `${assign.sectionOrder === 0 ? '0' : '1'}_${String(Number(sec.id)).padStart(8, '0')}`,
    });
  }
  plannedStories.push({
    scriptName: 'guide_r18',
    title: 'アダルトシーン ガイド',
    charId: 'main',
    category: 'guide',
    categoryLabel: 'アダルトガイド',
    tags: ['R18'],
    orderKey: 'zz_guide',
  });

  // Sort main stories by chapter order then section order: plannedStories already has sectionOrder; sort cleanly
  const mainOrder = new Map<number, number>();
  mainChapters.forEach((ch, i) => mainOrder.set(Number(ch.id), i));
  const chapterOrderOfCategory = (cat?: string): number => {
    const m = /^chapter-(\d+)$/.exec(cat || '');
    return m ? (mainOrder.get(Number(m[1])) ?? 999) : 999;
  };

  const allScriptNames = [...new Set(plannedStories.map(s => s.scriptName))];
  const rawScripts = await loadRawScripts(root, bundle, allScriptNames, { fresh: opts.fresh });

  // Ensure skeleton.json of all CG models is present locally to read exact animation lists
  const cgModelKeys = [...bundle.spines.keys()].filter(k => k.startsWith('spine/cg/') && k.endsWith('/skeleton.json'));
  const cgAnimations = new Map<string, string[]>();
  await mapLimit(cgModelKeys, 20, async key => {
    const pkg = bundle.spines.get(key)!;
    const relDir = spineDirRel(key);
    const destSkel = path.join(root, 'library', relDir, 'skeleton.json');
    const res = await downloadFile({ url: pkg.skelUrl, dest: destSkel });
    if (res.ok) {
      const anims = readAnimsFromLocalSkeleton(destSkel);
      if (anims && anims.length) { cgAnimations.set(key, anims); return; }
    }
    cgAnimations.set(key, ['in', 'idle01', 'idle02', 'idle03']);
  });

  const cgModelRel = (key: string) => spineLocalFiles(`spine/cg/${key}/skeleton.json`);
  const knownCgAnims = (key: string) => cgAnimations.get(`spine/cg/${key}/skeleton.json`) || ['idle01', 'idle02', 'idle03'];

  const compiledByScript = new Map<string, CompiledStory & { title: string }>();
  const storyMediaById = new Map<string, AssetSets>();
  const storiesByChar = new Map<string, StoryMeta[]>();
  const plannedSorted = [...plannedStories].sort((a, b) => {
    const ca = chapterOrderOfCategory(a.category), cb = chapterOrderOfCategory(b.category);
    if (ca !== cb) return ca - cb;
    return a.orderKey.localeCompare(b.orderKey);
  });
  // Keep hero adult/normal ordering clean (normal first, adult second) while main uses chapter order
  const slugByScript = new Map<string, string>();
  const usedSlugs = new Set<string>();
  for (const p of plannedSorted) {
    let slug = storySlug(p.scriptName);
    while (usedSlugs.has(slug)) slug += '-x';
    usedSlugs.add(slug);
    slugByScript.set(p.scriptName, slug);
  }

  const storyFilesToWrite = new Map<string, unknown>();
  for (const p of plannedSorted) {
    const raw = rawScripts.get(p.scriptName) || [];
    const compiled = compileStory(p.scriptName, raw, { roleById: bundle.roleById, bgFileFor: name => {
      const k1 = `bg/story_bg/${name}.jpg`, k2 = `bg/story_bg/${name}.png`;
      if (bundle.images.has(k1)) return localMediaRel(k1);
      if (bundle.images.has(k2)) return localMediaRel(k2);
      return '';
    }, cgModelRel, knownCgAnims });
    const slug = slugByScript.get(p.scriptName)!;
    const file = `stories/${slug}.json`;
    const fullCompiled: CompiledStory & { title: string } = { ...compiled, title: p.title };
    compiledByScript.set(slug, fullCompiled);
    storyFilesToWrite.set(`stories/${slug}.json`, { id: slug, scriptName: p.scriptName, title: p.title, dialogueCount: compiled.dialogueCount, voiceTotal: compiled.voiceTotal, steps: compiled.steps });

    // Per-story asset dependencies
    const stSets = emptySets();
    for (const s of compiled.steps) {
      if (s.bg) {
        // map back local media/bg/story_bg/x.jpg -> logical key
        const logical = s.bg.replace(/^media\//, '');
        if (bundle.images.has(logical)) stSets.images.add(logical);
      }
      if (s.voiceFile) stSets.voices.add(s.voiceFile.replace(/^media\//, ''));
      for (const b of s.bgm) stSets.music.add(b.file.replace(/^media\//, ''));
      for (const se of s.ses) stSets.sounds.add(se.replace(/^media\//, ''));
      if (s.cg) stSets.spines.add(`spine/cg/${s.cg.key}/skeleton.json`);
      for (const pt of s.portraits) {
        if (pt.skin) {
          const sk = `spine/role_spine/${pt.skin}/skeleton.json`;
          if (bundle.spines.has(sk)) stSets.spines.add(sk);
        }
      }
    }
    storyMediaById.set(slug, stSets);

    const meta: StoryMeta = {
      id: slug,
      title: p.title,
      file,
      script: file,
      scriptFormat: 'json',
      builtIn: true,
      downloaded: true,
      complete: true,
      category: p.category,
      categoryLabel: p.categoryLabel,
      tags: p.tags.length ? p.tags : undefined,
      adult: p.category === 'adult',
      character: p.charId,
      characters: [p.charId],
      dialogue: compiled.dialogueCount,
      voiceTotal: compiled.voiceTotal,
      voiceSaved: compiled.voiceTotal,
      scriptName: p.scriptName,
    };
    const arr = storiesByChar.get(p.charId) || [];
    arr.push(meta);
    storiesByChar.set(p.charId, arr);
  }

  // Sort each character's stories: normal before adult (or chapter order already preserved for main)
  for (const [charId, list] of storiesByChar.entries()) {
    if (charId !== 'main') {
      const order = (m: StoryMeta) => (m.category === 'normal' ? 0 : m.category === 'adult' ? 1 : 2);
      list.sort((a, b) => order(a) - order(b));
    }
  }

  // Build skeletons catalog for portrait Spine models referenced by heroes
  const skeletons: any[] = [];
  const skeletonIds = new Set<string>();
  const portraitSpineKeys = new Set<string>();
  function ensurePortraitSkeleton(modelKey: string): string | null {
    const spineKey = `spine/role_spine/${modelKey}/skeleton.json`;
    if (!bundle.spines.has(spineKey)) return null;
    portraitSpineKeys.add(spineKey);
    const skelId = `role-spine-${modelKey}`;
    if (!skeletonIds.has(skelId)) {
      skeletonIds.add(skelId);
      const { skel, atlas } = spineLocalFiles(spineKey);
      const abs = path.join(root, 'library', skel);
      const localAnims = readAnimsFromLocalSkeleton(abs);
      const anims = localAnims?.length ? localAnims.filter(a => a !== 'idle') : ['Normal', 'Angry', 'Happy', 'Shy', 'Sad', 'Alluring'];
      skeletons.push({
        id: skelId, kind: 'portrait', skel, atlas,
        animations: anims.length ? anims : ['Normal'],
        defaultAnimation: 'Normal',
      });
    }
    return skelId;
  }

  const characters: any[] = [];
  const charScopeSets = new Map<string, Record<string, AssetSets>>();
  const globalCharacterSets = { all: emptySets(), portraits: emptySets(), cg: emptySets(), motions: emptySets(), voices: emptySets(), stories: emptySets() };

  function registerCharScopes(charId: string, per: Record<string, AssetSets>) {
    const full = { ...per, all: mergeSets(per.portraits, per.cg, per.motions, per.voices, per.stories) };
    charScopeSets.set(charId, full);
    for (const scope of Object.keys(globalCharacterSets) as Array<keyof typeof globalCharacterSets>) {
      if (full[scope]) {
        const merged = mergeSets(globalCharacterSets[scope], full[scope]);
        Object.assign(globalCharacterSets[scope], merged);
      }
    }
  }

  // Main overview character
  const mainStories = storiesByChar.get('main') || [];
  const firstHero = heroRows[0];
  const firstSkin = firstHero ? skinById.get(Number(Array.isArray(firstHero.skin_id) ? firstHero.skin_id[0] : 0)) : null;
  const mainIconInfo = resolveIcon(String(firstSkin?.icon || 'icon_9011001'), ['icon_9011001']);
  const mainIcon = mainIconInfo.local;
  const mainSetsPerScope: Record<string, AssetSets> = {
    portraits: emptySets(),
    cg: emptySets(),
    motions: emptySets(),
    voices: emptySets(),
    stories: mergeSets(...mainStories.map(m => storyMediaById.get(m.id) || emptySets())),
  };
  if (mainIconInfo.key) mainSetsPerScope.stories.images.add(mainIconInfo.key);
  registerCharScopes('main', mainSetsPerScope);
  characters.push({
    id: 'main',
    name: 'メインストーリー',
    icon: mainIcon,
    cv: '',
    hasDynamicCg: false,
    cgAvailable: mainStories.some(m => m.category === 'adult'),
    voiceAvailable: mainStories.some(m => (m.voiceTotal || 0) > 0),
    storyAvailable: mainStories.length > 0,
    portraits: [],
    cg: [],
    motions: [],
    voices: [],
    stories: mainStories.map(m => m.id),
  });

  for (const h of heroRows) {
    const heroId = String(h.id);
    const name = bundle.lang.get(String(h.name)) || String(h.name || heroId);
    const cv = h.hero_cv ? (bundle.lang.get(String(h.hero_cv)) || '') : '';
    const skinIds: number[] = Array.isArray(h.skin_id) ? h.skin_id.map(Number).filter(Boolean) : [];
    const skinsResolved: Array<{ skinId: number; modelKey: string; iconName: string; skelId: string; label: string }> = [];
    for (const sid of skinIds) {
      const s = skinById.get(sid);
      if (!s) continue;
      const modelKey = String(s.skin || '').trim();
      if (!modelKey) continue;
      const skelId = ensurePortraitSkeleton(modelKey);
      if (!skelId) continue;
      const hs = heroSkinById.get(sid);
      const rawName = hs && hs.skin_name && hs.skin_name !== '0' ? String(hs.skin_name) : '';
      const label = (rawName && (bundle.lang.get(rawName) || (rawName.startsWith('SkinName') ? '' : rawName))) || '';
      skinsResolved.push({ skinId: sid, modelKey, iconName: String(s.icon || ''), skelId, label });
    }
    const portraits = skinsResolved.map((s, i) => ({
      phase: i === 0 ? 'default' : `skin-${s.skinId}`,
      label: s.label || (i === 0 ? '默认立绘' : `衣装 ${i + 1}`),
      model: s.skelId,
    }));
    const iconCandidates = skinsResolved.flatMap(s => {
      const hs = heroSkinById.get(s.skinId);
      return [s.iconName, String(hs?.icon || ''), String(hs?.icon_round || '')].filter(Boolean);
    });
    const iconInfo = resolveIcon(iconCandidates[0] || '', iconCandidates.slice(1));
    const cgKeys = cgByHero.get(heroId) || [];
    const cg = cgKeys.map(k => localMediaRel(k));

    // Dynamic H model from story_free cg_resource or skin_<heroId>
    const sf = (T.story_free || []).find(r => Number(r.hero_id) === Number(h.id));
    const cgRes = String(sf?.cg_resource || `skin_${heroId}`).trim();
    const cgSpineKey = `spine/cg/${cgRes}/skeleton.json`;
    const motions: any[] = [];
    if (bundle.spines.has(cgSpineKey)) {
      const { skel, atlas } = spineLocalFiles(cgSpineKey);
      const anims = cgAnimations.get(cgSpineKey) || ['in', 'idle01', 'idle02', 'idle03'];
      const defaultAnim = anims.includes('idle01') ? 'idle01' : (anims[0] || 'idle01');
      motions.push({
        file: skel, skel, atlas, kind: 'cg', character: heroId,
        label: '动态 H 场景', animations: anims, defaultAnimation: defaultAnim,
      });
    }

    const voices = heroVoiceRows
      .filter(v => Number(v.hero_id) === Number(h.id))
      .map(v => {
        const sid = String(v.sound_id || '').trim();
        const key = `audio/voice/${sid.split('_')[0]}/${sid}.wav`;
        if (!bundle.assets.has(key)) return null;
        const subtitle = String(v.subtitle || '').trim();
        return {
          file: localMediaRel(key),
          label: subtitle || String(v.name || sid),
          group: String(v.name || '角色语音'),
          _sort: Number(v.sort ?? 9999),
        };
      })
      .filter(Boolean) as any[];
    voices.sort((a, b) => a._sort - b._sort || a.file.localeCompare(b.file));
    for (const v of voices) delete v._sort;

    const heroStories = storiesByChar.get(heroId) || [];
    const heroIconLocal = iconInfo.local || cg[0] || mainIcon || '';
    if (iconInfo.key) iconKeysToDownload.add(iconInfo.key);
    characters.push({
      id: heroId,
      name,
      cv,
      icon: heroIconLocal,
      hasDynamicCg: motions.length > 0,
      cgAvailable: cg.length > 0 || motions.length > 0,
      voiceAvailable: voices.length > 0,
      storyAvailable: heroStories.length > 0,
      portraits,
      cg: cg.map(file => ({ file })),
      motions,
      voices,
      stories: heroStories.map(m => m.id),
    });

    const per: Record<string, AssetSets> = {
      portraits: emptySets(),
      cg: emptySets(),
      motions: emptySets(),
      voices: emptySets(),
      stories: mergeSets(...heroStories.map(m => storyMediaById.get(m.id) || emptySets())),
    };
    for (const s of skinsResolved) per.portraits.spines.add(`spine/role_spine/${s.modelKey}/skeleton.json`);
    if (iconInfo.key) per.portraits.images.add(iconInfo.key);
    for (const k of cgKeys) per.cg.images.add(k);
    if (motions.length) per.motions.spines.add(cgSpineKey);
    for (const v of voices) per.voices.voices.add(v.file.replace(/^media\//, ''));
    registerCharScopes(heroId, per);
  }

  // Global scope sets: full library downloads everything referenced + all bg_ and audio files
  const globalAll = mergeSets(globalCharacterSets.all);
  for (const k of bundle.spines.keys()) {
    if (k.startsWith('spine/role_spine/') || k.startsWith('spine/cg/')) globalAll.spines.add(k);
  }
  for (const k of allBgKeys) globalAll.images.add(k);
  for (const k of iconKeysToDownload) globalAll.images.add(k);
  for (const k of allVoiceKeys) globalAll.voices.add(k);
  for (const k of allMusicKeys) globalAll.music.add(k);
  for (const k of allSoundKeys) globalAll.sounds.add(k);

  const globalScopeSets: Record<string, AssetSets> = {
    all: globalAll,
    portraits: globalCharacterSets.portraits,
    cg: globalCharacterSets.cg,
    motions: globalCharacterSets.motions,
    voices: globalCharacterSets.voices,
    stories: globalCharacterSets.stories,
  };

  const allStories = plannedSorted.map(p => storiesByChar.get(p.charId)?.find(m => m.id === slugByScript.get(p.scriptName))!).filter(Boolean);
  const index = {
    version: 1,
    game: GAME_NAME,
    updatedAt: new Date().toISOString(),
    stats: {
      characters: characters.length,
      portraits: characters.reduce((n, c) => n + c.portraits.length, 0),
      cg: characters.reduce((n, c) => n + c.cg.length, 0),
      stories: allStories.length,
    },
    stories: allStories,
    characters,
    skeletons,
  };
  writeJsonAtomic(libraryIndexPath(root), index);
  for (const [rel, data] of storyFilesToWrite) writeJsonAtomic(path.join(root, 'library', rel), data);
  // Also write metadata/catalog.json so host initializeGameData seed marker check is consistent
  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), { version: 1, game: 'yokujobyoinx', updatedAt: index.updatedAt, total: characters.length });

  return { index, stories: compiledByScript, globalScopeSets, charScopeSets, bundle };
}

export function spinePackageTargets(root: string, pkg: SpinePkg, atlasText?: string): DownloadTarget[] {
  const localDirAbs = path.join(root, 'library', spineDirRel(pkg.key));
  const list: DownloadTarget[] = [
    { url: pkg.skelUrl, dest: path.join(localDirAbs, 'skeleton.json') },
    { url: pkg.atlasUrl, dest: path.join(localDirAbs, 'skeleton.atlas') },
  ];
  if (atlasText) {
    for (const line of atlasText.split(/\r?\n/)) {
      if (!line || /^\s/.test(line)) continue;
      const name = line.trim();
      if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
      const safe = path.basename(name);
      list.push({ url: new URL(safe, pkg.atlasUrl).href, dest: path.join(localDirAbs, safe) });
    }
  }
  if (pkg.backgroundUrl) {
    const base = path.basename(new URL(pkg.backgroundUrl).pathname) || 'BG.jpg';
    list.push({ url: pkg.backgroundUrl, dest: path.join(localDirAbs, base) });
  }
  return list;
}

/** Ensure a single spine package is fully downloaded (skel + atlas + all atlas pages). */
export async function downloadSpinePackage(root: string, pkg: SpinePkg, progress?: () => void): Promise<{ ok: boolean; missing: number }> {
  const localDirAbs = path.join(root, 'library', spineDirRel(pkg.key));
  const skelDest = path.join(localDirAbs, 'skeleton.json');
  const atlasDest = path.join(localDirAbs, 'skeleton.atlas');
  const skelOk = await downloadFile({ url: pkg.skelUrl, dest: skelDest });
  const atlasOk = await downloadFile({ url: pkg.atlasUrl, dest: atlasDest });
  let missing = (skelOk.ok ? 0 : 1) + (atlasOk.ok ? 0 : 1);
  progress?.();
  if (!atlasOk.ok) { progress?.(); return { ok: false, missing: missing + 1 }; }
  const atlasText = fs.readFileSync(atlasDest, 'utf8');
  const pages: DownloadTarget[] = [];
  for (const line of atlasText.split(/\r?\n/)) {
    if (!line || /^\s/.test(line)) continue;
    const name = line.trim();
    if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
    const safe = path.basename(name);
    pages.push({ url: new URL(safe, pkg.atlasUrl).href, dest: path.join(localDirAbs, safe) });
  }
  await mapLimit(pages, 8, async p => {
    const r = await downloadFile(p);
    if (!r.ok) missing++;
    progress?.();
  });
  if (pkg.backgroundUrl) {
    const base = path.basename(new URL(pkg.backgroundUrl).pathname) || 'BG.jpg';
    // background image is optional extra; download without failing package if unavailable
    await downloadFile({ url: pkg.backgroundUrl, dest: path.join(localDirAbs, base) }, 1).catch(() => null);
  }
  return { ok: missing === 0, missing };
}

export async function runCollect(
  root: string,
  opts: { id?: string; scope?: string; retryMissing?: boolean; onStatus?: (patch: Record<string, unknown>) => void } = {},
): Promise<Record<string, unknown>> {
  const scope = opts.scope && SCOPES[opts.scope] && !SCOPES[opts.scope].hidden ? opts.scope : 'all';
  const charId = (opts.id || '').trim();
  const isGlobal = !charId || charId === 'all' || charId === 'catalog';
  const libPath = libraryIndexPath(root);
  let index = readJson<any>(libPath, null);
  let plan: LibraryPlan | null = null;
  if (!index || !index.characters?.length) {
    plan = await buildLibraryPlan(root);
    index = plan.index;
  }

  const selectedChars = isGlobal ? index.characters : index.characters.filter((c: any) => String(c.id) === charId);
  const rolesLabel = isGlobal ? ['全部角色'] : selectedChars.map((c: any) => c.name);

  // Make sure plan exists to get exact asset keys (index.json alone has local rels; bundle needed for spine URLs)
  if (!plan) plan = await buildLibraryPlan(root);

  let sets: AssetSets;
  if (isGlobal) {
    sets = scope === 'all' ? plan.globalScopeSets.all : (plan.globalScopeSets[scope] || plan.globalScopeSets.all);
  } else {
    const combined = emptySets();
    for (const c of selectedChars) {
      const csets = plan.charScopeSets.get(String(c.id));
      const s = csets?.[scope] || csets?.all;
      if (!s) continue;
      for (const v of s.spines) combined.spines.add(v);
      for (const v of s.images) combined.images.add(v);
      for (const v of s.voices) combined.voices.add(v);
      for (const v of s.music) combined.music.add(v);
      for (const v of s.sounds) combined.sounds.add(v);
    }
    sets = combined;
  }

  // Build flat download tasks
  interface Task { label: string; run: (bump: () => void) => Promise<boolean> }
  const tasks: Task[] = [];
  const spinePkgs = [...sets.spines].map(k => plan!.bundle.spines.get(k)).filter(Boolean) as SpinePkg[];
  for (const pkg of spinePkgs) {
    tasks.push({ label: pkg.key, run: bump => downloadSpinePackage(root, pkg, bump).then(r => r.ok) });
  }
  const otherKeys = [
    ...sets.images,
    ...sets.voices,
    ...sets.music,
    ...sets.sounds,
  ];
  for (const key of otherKeys) {
    const entry = plan.bundle.images.get(key) || plan.bundle.assets.get(key);
    if (!entry) continue;
    tasks.push({
      label: key,
      run: async bump => {
        const r = await downloadFile({ url: entry.url, dest: path.join(root, 'library', localMediaRel(key)), bytes: entry.bytes });
        bump();
        return r.ok;
      },
    });
  }

  // Estimate progress total: each spine ~ (2 skel/atlas + 1..2 texture pages)
  const estTotal = otherKeys.length + spinePkgs.length * 4;
  let checked = 0;
  let completedTargets = 0;
  let failed = 0;
  const errors: Array<{ asset: string; error?: string }> = [];
  const started = new Date().toISOString();
  let lastWrite = 0;
  const writeProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 400) return;
    lastWrite = now;
    opts.onStatus?.({
      state: 'running', started, phase: '下载资源', scope, id: charId || 'all', roles: rolesLabel,
      checked: Math.min(checked, estTotal), targets: estTotal,
      completedTargets, totalTargets: tasks.length, failed,
      errors: errors.slice(-20),
    });
  };
  writeProgress(true);
  const bump = () => { checked++; writeProgress(false); };

  const results = await mapLimit(tasks, 24, async t => {
    const ok = await t.run(bump);
    completedTargets++;
    if (!ok) { failed++; errors.push({ asset: t.label, error: '下载不完整' }); }
    writeProgress(false);
    return ok;
  });
  void results;
  // Also make sure index & stories are fresh on disk
  if (!isFileComplete(libPath, 1)) writeJsonAtomic(libPath, index);

  const doneState = failed === 0 ? 'ready' : 'partial';
  const finalStatus: Record<string, unknown> = {
    state: doneState,
    started,
    finished: new Date().toISOString(),
    phase: 'done',
    scope,
    id: charId || 'all',
    roles: rolesLabel,
    checked: completedTargets,
    targets: tasks.length,
    completedTargets,
    totalTargets: tasks.length,
    failed,
    missing: failed,
    errors,
    message: failed === 0 ? `已完成 ${rolesLabel.join('、')} 的「${SCOPES[scope].label}」下载（${tasks.length} 项资源均已就绪）。` : `${failed} 项资源下载失败，可在稍后重试。`,
  };
  writeStatus(root, finalStatus);
  return finalStatus;
}
