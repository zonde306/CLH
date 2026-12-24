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

function audioIndex(dir: string) {
  const map = new Map<string, string>();
  if (!fs.existsSync(dir)) return map;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) map.set(name.replace(/\.[^.]+$/, ''), name);
  }
  return map;
}

export async function extract(root: string, progress: (state: unknown) => void = () => {}) {
  const catalog = tryReadCatalog(root);
  if (!catalog) throw new Error('Escalation Heroines 目录尚未建立，请先更新目录。');
  const library = path.join(root, 'library');
  const existsCache = new Map<string, boolean>();
  const exists = (rel: string) => {
    if (!rel) return false;
    let value = existsCache.get(rel);
    if (value === undefined) {
      const full = path.join(library, rel);
      value = fs.existsSync(full) && fs.statSync(full).size > 0;
      existsCache.set(rel, value);
    }
    return value;
  };
  const voiceFiles = audioIndex(path.join(library, 'voice'));

  const storyDocs = new Map<string, any>();
  for (const file of listFiles(path.join(library, 'stories'), ['.json'])) {
    const doc = readJson(path.join(library, 'stories', file), null);
    if (doc && doc.id) storyDocs.set(String(doc.id), doc);
  }

  const storyCgs = new Map<string, Map<string, any>>();
  for (const [storyId, doc] of storyDocs) {
    const role = String(doc.character || doc.role || storyId);
    const map = storyCgs.get(role) || new Map<string, any>();
    for (const line of Array.isArray(doc.lines) ? doc.lines : []) {
      if (!line?.cgFile || !exists(line.cgFile) || map.has(line.cgFile)) continue;
      const base = path.basename(line.cgFile).replace(/\.[^.]+$/, '');
      map.set(line.cgFile, { id: base, label: base, file: line.cgFile, downloaded: true });
    }
    storyCgs.set(role, map);
  }

  const catalogCgs = Array.isArray(catalog.cgs) ? catalog.cgs : [];
  const downloadedGalleryCgs = catalogCgs.filter((cg: any) => exists(cg.file)).map((cg: any) => ({ ...cg, downloaded: true }));
  const cgDir = path.join(library, 'cg');
  for (const file of listFiles(cgDir, ['.png', '.webp', '.jpg'])) {
    if (downloadedGalleryCgs.some((item: any) => item.file === `cg/${file}`)) continue;
    const base = file.replace(/\.[^.]+$/, '');
    downloadedGalleryCgs.push({ id: base, label: base, file: `cg/${file}`, downloaded: true });
  }

  const storyEntries: any[] = [];
  for (const story of catalog.stories || []) {
    const id = String(story.id);
    const doc = storyDocs.get(id);
    if (doc) {
      const lines = Array.isArray(doc.lines) ? doc.lines : [];
      storyEntries.push({
        id, path: id, title: doc.title || story.title || id, storyTitle: doc.storyTitle || doc.title || story.title || id,
        kind: doc.kind || story.kind || 'char', role: doc.role || story.role || '', character: doc.character || story.character || '',
        chapter: doc.chapter || story.chapter || '', category: doc.category || story.category || '', categoryLabel: story.categoryLabel || doc.category || '',
        order: story.order ?? 0, file: `stories/${id}.json`, format: 'escalationheroines-story',
        downloaded: true, complete: true, adult: false,
        dialogue: Number(doc.dialogue ?? lines.length),
        episodes: 1,
        voiceTotal: Number(doc.voiceTotal ?? lines.filter((line: any) => line.voiceFile).length),
        voiceSaved: lines.filter((line: any) => line.voiceFile).length,
        cast: Array.isArray(doc.cast) ? doc.cast : [],
        tags: [story.categoryLabel || story.category || ''].filter(Boolean)
      });
    } else {
      storyEntries.push({
        id, path: id, title: story.title || id, storyTitle: story.storyTitle || story.title || id,
        kind: story.kind || 'char', role: story.role || '', character: story.character || '',
        chapter: story.chapter || '', category: story.category || '', categoryLabel: story.categoryLabel || '',
        order: story.order ?? 0, file: `stories/${id}.json`, format: 'escalationheroines-story',
        downloaded: false, complete: false, adult: false,
        dialogue: Number(story.dialogue || 0), episodes: 1,
        voiceTotal: Number(story.voiceTotal || 0), voiceSaved: 0,
        cast: Array.isArray(story.cast) ? story.cast : [],
        tags: [story.categoryLabel || story.category || ''].filter(Boolean)
      });
    }
  }
  storyEntries.sort((a, b) => (Number(a.order) - Number(b.order)) || a.id.localeCompare(b.id));

  const images: any[] = [];
  const characters = (catalog.characters || []).map((character: any) => {
    const portraits = (character.portraits || []).filter((item: any) => exists(item.file)).map((item: any) => ({
      id: item.id, label: item.label, phase: item.phase || 'base', file: item.file, rawId: item.rawId
    }));
    for (const portrait of portraits) {
      images.push({ id: portrait.id, character: character.id, category: 'portrait', file: portrait.file, resource: character.id });
    }
    const icon = character.icon && exists(character.icon.file) ? character.icon.file : '';
    if (icon) images.push({ id: `${character.id}-icon`, character: character.id, category: 'icon', file: icon, resource: character.id });
    const voices: any[] = [];
    for (const voice of character.voices || []) {
      const file = voiceFiles.get(String(voice.id));
      if (!file) continue;
      voices.push({
        id: voice.id, label: voice.label || String(voice.id), group: voice.group || '剧情语音',
        file: `voice/${file}`, kind: voice.kind || 'library'
      });
    }
    const storyIds = (character.stories || []).map(String).filter((id: string) => storyDocs.has(id));
    const cg: any[] = [];
    for (const item of character.cg || []) if (exists(item.file)) cg.push({ ...item, downloaded: true });
    const mapped = storyCgs.get(String(character.id));
    if (mapped) {
      const known = new Set(cg.map((item: any) => item.file));
      for (const item of mapped.values()) if (!known.has(item.file)) cg.push(item);
    }
    for (const item of cg) images.push({ id: `cg-${item.id}`, character: character.id, category: 'cg', file: item.file, resource: item.id });
    const resourceId = String(character.resourceId || '');
    return {
      id: character.id, name: character.name, nameAliases: character.nameAliases || [],
      kind: character.kind || 'character', kindLabel: character.kindLabel || '角色',
      rarityId: character.rarityId ?? null, rarityLabel: character.rarityLabel || '',
      crownName: character.crownName || '', words: character.words || '', comment: character.comment || '',
      resourceId, icon: icon || '', portraits, cg, motions: [], voices,
      stories: storyIds, storyIds,
      faces: [], faceLayout: null,
      hasDynamicCg: false,
      collected: portraits.length > 0 || !!icon || voices.length > 0 || storyIds.length > 0 || cg.length > 0,
      voiceAvailable: (character.voices || []).length > 0 || voices.length > 0,
      storyAvailable: (character.stories || []).length > 0 || storyIds.length > 0,
      cgAvailable: (character.cg || []).length > 0 || cg.length > 0
    };
  });

  const backgrounds = listFiles(path.join(library, 'backgrounds'), ['.png', '.webp', '.jpg'])
    .map(file => ({ id: file.replace(/\.[^.]+$/, ''), label: file.replace(/\.[^.]+$/, ''), name: file.replace(/\.[^.]+$/, ''), file: `backgrounds/${file}` }));
  const audio = [
    ...listFiles(path.join(library, 'audio', 'bgm'), ['.m4a', '.mp3', '.ogg', '.wav'])
      .map(file => ({ id: `bgm-${file.replace(/\.[^.]+$/, '')}`, label: file.replace(/\.[^.]+$/, ''), title: file.replace(/\.[^.]+$/, ''), group: 'BGM', file: `audio/bgm/${file}` })),
    ...listFiles(path.join(library, 'audio', 'se'), ['.m4a', '.mp3', '.ogg', '.wav'])
      .map(file => ({ id: `se-${file.replace(/\.[^.]+$/, '')}`, label: file.replace(/\.[^.]+$/, ''), title: file.replace(/\.[^.]+$/, ''), group: 'SE', file: `audio/se/${file}` }))
  ];
  const savedStories = storyEntries.filter(story => story.downloaded).length;
  const stats = {
    characters: characters.length,
    collected: characters.filter((character: any) => character.collected).length,
    icons: characters.filter((character: any) => character.icon).length,
    portraits: characters.reduce((sum: number, character: any) => sum + character.portraits.length, 0),
    stories: storyEntries.length,
    savedStories,
    voices: characters.reduce((sum: number, character: any) => sum + character.voices.length, 0),
    cg: downloadedGalleryCgs.length, cgs: downloadedGalleryCgs.length,
    backgrounds: backgrounds.length,
    motions: 0,
    audio: audio.length
  };
  const index = {
    format: 'escalationheroines-library', formatVersion: 1,
    generated: new Date().toISOString(), version: catalog.version,
    stats, characters, stories: storyEntries,
    cgs: downloadedGalleryCgs, cg: downloadedGalleryCgs,
    backgrounds, audio, images, skeletons: [], issues: []
  };
  fs.mkdirSync(library, { recursive: true });
  writeAtomicFileSync(path.join(library, 'index.json'), JSON.stringify(index));
  progress({ phase: 'indexing', stats });
  return index;
}

