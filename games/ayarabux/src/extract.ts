import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { tryReadCatalog } from './catalog.ts';
import { readJson } from './source.ts';

function listFiles(dir: string, exts: string[] = []) {
  if (!fs.existsSync(dir)) return [] as string[];
  return fs.readdirSync(dir).filter(name => {
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) return false;
    return !exts.length || exts.includes(path.extname(name).toLowerCase());
  }).sort();
}

function findAudio(dir: string, id: string) {
  if (!fs.existsSync(dir)) return '';
  const match = fs.readdirSync(dir).find(name => name.startsWith(id + '.') && fs.statSync(path.join(dir, name)).isFile());
  return match || '';
}

export async function extract(root: string, progress: (state: unknown) => void = () => {}, _options: any = {}) {
  const catalog = tryReadCatalog(root);
  if (!catalog) throw new Error('ayarabux 目录尚未建立，请先更新目录。');
  const library = path.join(root, 'library');
  const exists = (rel: string) => !!rel && fs.existsSync(path.join(library, rel)) && fs.statSync(path.join(library, rel)).size > 0;

  const storyDocs = new Map<string, any>();
  const storyDir = path.join(library, 'stories');
  for (const file of listFiles(storyDir, ['.json'])) {
    const doc = readJson(path.join(storyDir, file), null);
    if (doc && doc.id) storyDocs.set(String(doc.id), doc);
  }

  // Story CGs belong to the character/story role whose script references them.
  const storyCgs = new Map<string, Map<string, any>>();
  for (const [storyId, doc] of storyDocs) {
    const role = String(doc.character || doc.role || storyId);
    const map = storyCgs.get(role) || new Map<string, any>();
    for (const step of Array.isArray(doc.steps) ? doc.steps : []) {
      if (!step?.cgFile || !exists(step.cgFile) || map.has(step.cgFile)) continue;
      const base = path.basename(step.cgFile).replace(/\.[^.]+$/, '');
      map.set(step.cgFile, { id: base, label: base, file: step.cgFile, downloaded: true });
    }
    storyCgs.set(role, map);
  }

  // Face layouts and per-expression patches exported alongside the base portrait.
  const facesDir = path.join(library, 'faces');
  const facesByResource = new Map<string, { layout: any; files: Array<{ id: string; file: string }> }>();
  if (fs.existsSync(facesDir)) {
    for (const file of listFiles(facesDir, ['.json'])) {
      const resourceId = file.replace(/\.json$/i, '');
      const layout = readJson(path.join(facesDir, file), null);
      if (!layout) continue;
      const files = listFiles(facesDir, ['.png'])
        .filter(name => name.startsWith(`${resourceId}_face`))
        .map(name => ({ id: name.replace(/^.*_face(\d+)\.png$/i, '$1'), file: `faces/${name}` }));
      facesByResource.set(resourceId, { layout, files });
    }
  }

  const catalogCgs = Array.isArray(catalog.cgs) ? catalog.cgs : [];
  const downloadedGalleryCgs = catalogCgs.filter((cg: any) => exists(cg.file)).map((cg: any) => ({ ...cg, downloaded: true }));
  const galleryCgFiles = new Map<string, any>(downloadedGalleryCgs.map((cg: any) => [String(cg.id), cg]));

  const skeletons: any[] = [];
  const motionsByCharacter = new Map<string, string[]>();
  const seenMotionFiles = new Set<string>();
  for (const character of catalog.characters || []) {
    for (const motion of character.motions || []) {
      if (!motion?.file || !exists(motion.file) || seenMotionFiles.has(motion.file)) continue;
      seenMotionFiles.add(motion.file);
      const id = `${character.id}-${motion.id}`;
      skeletons.push({
        id, kind: 'video', character: character.id,
        label: motion.label || '动态 CG', file: motion.file, animations: [], downloaded: true
      });
      const list = motionsByCharacter.get(character.id) || [];
      list.push(id);
      motionsByCharacter.set(character.id, list);
    }
  }

  const storyEntries: any[] = [];
  const catalogStories = new Map<string, any>((catalog.stories || []).map((story: any) => [story.id, story]));
  for (const [id, doc] of storyDocs) {
    const meta = catalogStories.get(id) || {};
    const steps = Array.isArray(doc.steps) ? doc.steps : [];
    storyEntries.push({
      id, path: id, title: doc.title || meta.title || id, storyTitle: doc.storyTitle || doc.title || meta.title || id,
      kind: doc.kind || meta.kind || 'harem', role: doc.role || meta.role || '', character: doc.character || meta.character || '',
      chapter: doc.chapter || meta.chapter || '', category: doc.category || meta.category || '', categoryLabel: doc.categoryLabel || meta.categoryLabel || '',
      order: meta.order ?? 0,
      file: `stories/${id}.json`, format: 'ayarabux-story', downloaded: true, complete: true, adult: false,
      dialogue: Number(doc.dialogue || steps.filter((step: any) => step.kind === 'dialogue').length),
      episodes: 1,
      voiceTotal: Number(doc.voiceTotal || steps.filter((step: any) => step.voiceFile).length),
      voiceSaved: steps.filter((step: any) => step.voiceFile).length,
      cast: Array.isArray(doc.cast) ? doc.cast : [],
      tags: []
    });
  }
  storyEntries.sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));

  const images: any[] = [];
  const characters = (catalog.characters || []).map((character: any) => {
    const portraits = (character.portraits || []).filter((item: any) => exists(item.file)).map((item: any) => ({ id: item.id, label: item.label, phase: item.phase, file: item.file }));
    for (const portrait of portraits) images.push({ id: portrait.id, character: character.id, category: 'portrait', file: portrait.file, resource: character.id });
    const icon = character.icon && exists(character.icon.file) ? character.icon.file : '';
    if (icon) images.push({ id: `${character.id}-icon`, character: character.id, category: 'icon', file: icon, resource: character.id });
    const voices: any[] = [];
    for (const voice of character.voices || []) {
      const file = findAudio(path.join(library, 'voice'), String(voice.id));
      if (!file) continue;
      voices.push({ id: voice.id, label: voice.label, group: 'VOICE', file: `voice/${file}`, kind: voice.kind || 'library' });
    }
    const storyIds = (character.stories || []).filter((id: string) => storyDocs.has(id));
    const resourceId = String(character.resourceId || '');
    const faceInfo = facesByResource.get(resourceId);
    let cg: any[] = [];
    if (character.kind === 'gallery') cg = downloadedGalleryCgs;
    else {
      const unitCgs = storyCgs.get(character.id);
      if (unitCgs) cg.push(...unitCgs.values());
    }
    // Some titles attach CGs to synthetic story roles (main/event).
    if (character.kind === 'main' || character.kind === 'event') {
      const roleCgs = storyCgs.get(character.id);
      if (roleCgs) cg = [...new Map([...cg, ...roleCgs.values()].map(item => [item.file, item])).values()];
    }
    if (character.kind === 'gallery') {
      for (const item of cg) images.push({ id: `cg-${item.id}`, character: 'gallery', category: 'cg', file: item.file, resource: item.id });
    }
    const motions = motionsByCharacter.get(character.id) || [];
    return {
      id: character.id, name: character.name, nameAliases: character.nameAliases || [],
      kind: character.kind || 'unit', rarityId: character.rarityId || '', rarityLabel: character.rarityLabel || '',
      crownName: character.crownName || '', words: character.words || '', comment: character.comment || '',
      resourceId, icon, portraits, cg, motions, voices, stories: storyIds, storyIds,
      faces: faceInfo?.files || [], faceLayout: faceInfo?.layout || null,
      hasDynamicCg: !!character.hasDynamicCg,
      collected: portraits.length > 0 || voices.length > 0 || storyIds.length > 0 || cg.length > 0 || motions.length > 0,
      voiceAvailable: voices.length > 0, storyAvailable: storyIds.length > 0, cgAvailable: cg.length > 0 || !!character.hasDynamicCg
    };
  });

  const stats = {
    characters: characters.length,
    collected: characters.filter((character: any) => character.collected).length,
    icons: characters.filter((character: any) => character.icon).length,
    portraits: characters.reduce((sum: number, character: any) => sum + character.portraits.length, 0),
    stories: storyEntries.length,
    savedStories: storyEntries.length,
    voices: characters.reduce((sum: number, character: any) => sum + character.voices.length, 0),
    cg: downloadedGalleryCgs.length, cgs: downloadedGalleryCgs.length,
    backgrounds: listFiles(path.join(library, 'bg'), ['.png', '.webp', '.jpg']).length,
    motions: skeletons.length,
    audio: listFiles(path.join(library, 'audio', 'bgm'), ['.m4a', '.mp3', '.ogg', '.wav']).length + listFiles(path.join(library, 'audio', 'se'), ['.m4a', '.mp3', '.ogg', '.wav']).length
  };

  const backgrounds = listFiles(path.join(library, 'bg'), ['.png', '.webp', '.jpg']).map(file => ({ id: file.replace(/\.[^.]+$/, ''), label: file.replace(/\.[^.]+$/, ''), name: file.replace(/\.[^.]+$/, ''), file: `bg/${file}` }));
  const audio = [
    ...listFiles(path.join(library, 'audio', 'bgm'), ['.m4a', '.mp3', '.ogg', '.wav']).map(file => ({ id: `bgm-${file.replace(/\.[^.]+$/, '')}`, label: file.replace(/\.[^.]+$/, ''), title: file.replace(/\.[^.]+$/, ''), group: 'BGM', file: `audio/bgm/${file}` })),
    ...listFiles(path.join(library, 'audio', 'se'), ['.m4a', '.mp3', '.ogg', '.wav']).map(file => ({ id: `se-${file.replace(/\.[^.]+$/, '')}`, label: file.replace(/\.[^.]+$/, ''), title: file.replace(/\.[^.]+$/, ''), group: 'SE', file: `audio/se/${file}` }))
  ];

  const index = {
    format: 'ayarabux-library', formatVersion: 1,
    generated: new Date().toISOString(), version: catalog.version,
    stats, characters, stories: storyEntries,
    cgs: downloadedGalleryCgs, cg: downloadedGalleryCgs, backgrounds, audio, images,
    skeletons, issues: []
  };
  fs.mkdirSync(library, { recursive: true });
  writeAtomicFileSync(path.join(library, 'index.json'), JSON.stringify(index));
  progress({ phase: 'indexing', stats });
  void galleryCgFiles;
  return index;
}
