import path from 'node:path';
import fs from 'node:fs';
import { readJson, writeJson } from './source.ts';
import { readCatalog } from './catalog.ts';

function libraryFile(root: string, rel: string): string {
  return path.join(root, 'library', rel);
}

function hasFile(root: string, rel: string): boolean {
  return Boolean(rel) && fs.existsSync(libraryFile(root, rel));
}

function buildMotionMeta(catalog: any): Map<string, any> {
  const meta = new Map<string, any>();
  for (const character of catalog.characters || []) {
    for (const portrait of character.portraits || []) {
      if (!portrait.chLogical) continue;
      const model = portrait.motionModel || `ch_${character.id}_${portrait.skin ?? 0}`;
      meta.set(model, { kind: 'motion', character: character.id, label: portrait.label || model, skin: portrait.skin ?? 0 });
    }
    for (const stage of character.stageModels || []) {
      if (!stage.id) continue;
      meta.set(stage.id, { kind: 'stage', character: character.id, label: stage.label || stage.name || stage.id, skin: 0 });
    }
  }
  return meta;
}

function buildLibrary(root: string, catalog: any) {
  const libraryRoot = path.join(root, 'library');
  fs.mkdirSync(libraryRoot, { recursive: true });
  const skeletons: any[] = [];
  const motionMeta = buildMotionMeta(catalog);
  const spineRoot = path.join(libraryRoot, 'spine');
  if (fs.existsSync(spineRoot)) {
    for (const entry of fs.readdirSync(spineRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const skelFile = ['skeleton.skel', 'skeleton.json'].find(name => fs.existsSync(path.join(spineRoot, id, name)));
      if (!skelFile || !fs.existsSync(path.join(spineRoot, id, 'skeleton.atlas'))) continue;
      const meta = motionMeta.get(id);
      const skeleton: any = {
        id,
        name: meta?.label || id,
        kind: meta?.kind || 'portrait',
        file: `spine/${id}/${skelFile}`,
        atlas: `spine/${id}/skeleton.atlas`
      };
      if (meta) {
        skeleton.character = meta.character;
        skeleton.label = meta.label;
        skeleton.skin = meta.skin;
      }
      if (skelFile.endsWith('.json')) {
        try {
          const payload = JSON.parse(fs.readFileSync(path.join(spineRoot, id, skelFile), 'utf8'));
          const names = Object.keys(payload.animations || {});
          skeleton.animations = names.includes('wait') ? ['wait', ...names.filter((name: string) => name !== 'wait')] : names;
          skeleton.defaultAnimation = skeleton.animations[0] || '';
        } catch { /* keep index usable if a skeleton json is malformed */ }
      }
      skeletons.push(skeleton);
    }
  }

  const savedCgs = (catalog.cgs || []).filter((item: any) => hasFile(root, item.file)).map((item: any) => ({
    id: item.id, label: item.label, file: item.file
  }));
  const cgById = new Map(savedCgs.map((item: any) => [item.id, item]));
  const downloadedStoryRoles = new Set((catalog.stories || []).filter((story: any) => hasFile(root, story.file)).map((story: any) => story.role));

  const characters = (catalog.characters || []).map((character: any) => {
    const portraits: any[] = [];
    for (const portrait of character.portraits || []) {
      if (hasFile(root, portrait.file)) {
        portraits.push({
          phase: portrait.phase,
          label: portrait.label,
          kind: 'spine',
          model: portrait.model,
          file: portrait.file,
          skin: portrait.skin
        });
      } else if (portrait.skin === 0 && hasFile(root, character.thumbFile)) {
        portraits.push({ phase: portrait.phase, label: portrait.label, file: character.thumbFile, skin: 0 });
      }
    }
    const voices = (character.voices || []).filter((voice: any) => hasFile(root, voice.file)).map((voice: any) => ({
      id: voice.id, label: voice.label, group: voice.group, file: voice.file, logical: voice.logical
    }));
    const cg = (character.cg || []).map((id: string) => cgById.get(id)).filter(Boolean);
    return {
      id: character.id,
      name: character.name,
      nameAliases: character.nameAliases || [],
      kind: character.kind,
      base: character.base,
      rarityId: character.rarityId,
      rarityLabel: character.rarityLabel,
      icon: hasFile(root, character.iconFile) ? character.iconFile : '',
      thumb: hasFile(root, character.thumbFile) ? character.thumbFile : '',
      portraits,
      motions: skeletons.filter((item: any) => (item.kind === 'motion' || item.kind === 'stage') && item.character === character.id),
      voices,
      cg,
      storyIds: character.storyIds || [],
      collected: Boolean(portraits.length || voices.length || cg.length || downloadedStoryRoles.has(character.id))
    };
  });

  const stories = (catalog.stories || []).map((story: any) => {
    const file = story.file;
    const downloaded = hasFile(root, file);
    let data: any = null;
    if (downloaded) data = readJson(libraryFile(root, file), null);
    const steps = Array.isArray(data?.steps) ? data.steps : [];
    const voiceTotal = steps.filter((step: any) => step.voice).length;
    const voiceSaved = steps.filter((step: any) => step.voiceFile).length;
    return {
      id: story.id,
      scenario: story.scenario,
      title: story.title,
      chapter: story.chapter,
      category: story.category,
      categoryLabel: story.categoryLabel,
      role: story.role,
      character: story.role,
      r18: story.r18 || 0,
      tags: story.tags || [],
      logical: story.logical,
      file,
      downloaded,
      dialogue: data?.dialogue || steps.filter((step: any) => step.text).length,
      voiceTotal,
      voiceSaved,
      complete: downloaded && (voiceTotal === 0 || voiceSaved === voiceTotal)
    };
  });

  const backgrounds = (catalog.backgrounds || []).filter((item: any) => hasFile(root, item.file)).map((item: any) => ({
    id: item.id, label: item.label, file: item.file
  }));
  const audio = (catalog.audio || []).filter((item: any) => hasFile(root, item.file)).map((item: any) => ({
    id: item.id, label: item.label, title: item.title, group: item.group, file: item.file, logical: item.logical
  }));

  const stats = {
    characters: characters.length,
    collected: characters.filter((character: any) => character.collected).length,
    stories: stories.length,
    savedStories: stories.filter((story: any) => story.downloaded).length,
    voices: characters.reduce((sum: number, character: any) => sum + character.voices.length, 0),
    cgs: savedCgs.length,
    cg: savedCgs.length,
    portraits: skeletons.filter((item: any) => item.kind === 'portrait').length,
    motions: skeletons.filter((item: any) => item.kind === 'motion' || item.kind === 'stage').length,
    backgrounds: backgrounds.length,
    audio: audio.length
  };
  const index = {
    format: 'rlyeh-library',
    formatVersion: 1,
    generated: new Date().toISOString(),
    version: catalog.version || '',
    baseVersion: catalog.baseVersion || '',
    rarities: catalog.rarities || [],
    stats,
    characters,
    stories,
    backgrounds,
    cgs: savedCgs,
    cg: savedCgs,
    audio,
    skeletons
  };
  writeJson(path.join(libraryRoot, 'index.json'), index);
  return index;
}

async function extract(root: string, progress: (state: any) => void = () => {}) {
  const catalog = readCatalog(root);
  progress({ phase: 'index', message: '更新内容库索引…' });
  const library = buildLibrary(root, catalog);
  const stats = {
    characters: library.characters.length,
    stories: library.stories.length,
    savedStories: library.stories.filter((story: any) => story.downloaded).length,
    voices: library.characters.reduce((sum: number, character: any) => sum + character.voices.length, 0),
    cgs: library.cgs.length,
    portraits: library.skeletons.filter((item: any) => item.kind === 'portrait').length,
    motions: library.skeletons.filter((item: any) => item.kind === 'motion' || item.kind === 'stage').length,
    backgrounds: library.backgrounds.length,
    audio: library.audio.length
  };
  return { stats, issues: [] as any[], library };
}

export { extract, buildLibrary, hasFile };
