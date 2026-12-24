import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { localAudioRel, localImageRel, readJson, emotionRect, PortraitLayout } from './source.ts';
import { bodyCocosPath, emotionCocosPath } from './script.ts';
import { GameCatalog, readCatalog } from './catalog.ts';
import type { StoryDocument } from './collect.ts';

function readJsonArray(file: string): any[] {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}

export function extractLibrary(root: string, progress: (state: any) => void = () => {}) {
  progress({ phase: 'indexing', state: 'running' });
  const library = path.join(root, 'library');
  fs.mkdirSync(path.join(library, 'stories'), { recursive: true });
  const exists = (rel: string) => {
    try { return fs.statSync(path.join(library, rel)).size > 0; } catch { return false; }
  };
  const layoutFor = (asset: string): PortraitLayout | null =>
    readJson<PortraitLayout | null>(path.join(root, 'metadata/layouts', `${asset}.json`), null);

  let catalog: GameCatalog | null = null;
  try { catalog = readCatalog(root); } catch { catalog = readJson<GameCatalog | null>(path.join(root, 'metadata/catalog.json'), null); }

  const catalogStories = catalog?.stories || [];
  const catalogChars = catalog?.characters || [];

  const storyDocs = new Map<string, StoryDocument>();
  const storyEntries: any[] = [];
  for (const s of catalogStories) {
    const file = `stories/${s.id}.json`;
    const downloaded = exists(file);
    let doc: StoryDocument | null = null;
    if (downloaded) {
      doc = readJson<StoryDocument | null>(path.join(library, file), null);
      if (doc) storyDocs.set(s.id, doc);
    }
    storyEntries.push({
      id: s.id,
      path: s.id,
      title: doc?.title || s.title || s.id,
      storyTitle: s.title || s.id,
      kind: s.kind,
      kindLabel: s.kindLabel,
      role: s.character,
      character: s.character,
      category: s.category || '',
      categoryLabel: s.categoryLabel || '',
      order: s.order || 0,
      file,
      format: 'koihimetaisen-story',
      downloaded: !!(downloaded && doc),
      complete: !!(doc && doc.voiceSaved >= doc.voiceTotal),
      adult: !!(doc?.adult),
      dialogue: doc?.dialogue || 0,
      episodes: 1,
      voiceTotal: doc?.voiceTotal || 0,
      voiceSaved: doc?.voiceSaved || 0,
      cast: doc?.cast || [],
      tags: [s.categoryLabel || s.kindLabel, doc?.adult ? '成人' : ''].filter(Boolean)
    });
  }
  storyEntries.sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
  const storiesByChar = new Map<string, any[]>();
  for (const st of storyEntries) {
    if (!storiesByChar.has(st.character)) storiesByChar.set(st.character, []);
    storiesByChar.get(st.character)!.push(st);
  }

  // Preload story docs by character for voice & CG lists.
  const docsByChar = new Map<string, { id: string; title: string; doc: StoryDocument }[]>();
  for (const [id, doc] of storyDocs) {
    const arr = docsByChar.get(doc.character) || [];
    arr.push({ id, title: doc.title || id, doc });
    docsByChar.set(doc.character, arr);
  }

  const images: any[] = [];
  const characters = catalogChars.map(c => {
    const portraits: any[] = [];
    for (const asset of c.assets || []) {
      const layout = layoutFor(asset);
      const emotionIds = c.emotionsByAsset?.[asset] || [];
      const emotionOptions = emotionIds
        .map(eid => ({ emotionId: eid, file: localImageRel(emotionCocosPath(asset, eid)), rect: emotionRect(layout, eid) }))
        .filter(opt => exists(opt.file));
      for (const bodyId of c.bodiesByAsset?.[asset] || ['1']) {
        const bodyFile = localImageRel(bodyCocosPath(asset, bodyId));
        if (!exists(bodyFile)) continue;
        let emotionId = '';
        const preferred = emotionOptions.find(o => o.emotionId === '1') || emotionOptions[0];
        if (preferred) emotionId = preferred.emotionId;
        const defaultRect = emotionId ? (emotionOptions.find(o => o.emotionId === emotionId)?.rect || null) : null;
        portraits.push({
          id: `${asset}-b${bodyId}`,
          label: `${asset} · 体型${bodyId}`,
          phase: `p-${asset}-${bodyId}-${emotionId || '0'}`,
          file: bodyFile,
          asset, bodyId, emotionId,
          rect: defaultRect,
          emotions: emotionOptions,
          downloaded: true
        });
      }
    }
    for (const p of portraits) images.push({ id: p.id, character: c.id, category: 'portrait', file: p.file, resource: c.id });

    const icon = c.iconCocosPath && exists(localImageRel(c.iconCocosPath)) ? localImageRel(c.iconCocosPath) : '';
    if (icon) images.push({ id: `${c.id}-icon`, character: c.id, category: 'icon', file: icon, resource: c.id });

    const voices: any[] = [];
    const voiceSeen = new Set<string>();
    for (const item of readJsonArray(path.join(root, 'metadata/voices', `${c.id}.json`))) {
      const file = String(item.file || (item.path ? localAudioRel(item.path) : ''));
      if (!file || !exists(file) || voiceSeen.has(file)) continue;
      voiceSeen.add(file);
      const base = file.split('/').pop()?.replace(/\.mp3$/, '') || file;
      const folderMatch = String(item.path || '').match(/sound\/voice\/(?:adv\/)?([^/]+)\//);
      voices.push({ id: `voice-${file}`, label: base, group: folderMatch ? `语音分组 ${folderMatch[1]}` : '剧情语音', file, kind: 'library' });
    }
    // Enrich labels/groups from downloaded story docs.
    const cgMap = new Map<string, any>();
    for (const item of readJsonArray(path.join(root, 'metadata/cgs', `${c.id}.json`))) {
      if (item.file && exists(item.file) && !cgMap.has(item.file)) cgMap.set(item.file, { id: item.id, label: item.label, file: item.file, downloaded: true });
    }
    for (const entry of docsByChar.get(c.id) || []) {
      const doc = entry.doc;
      for (const line of doc.lines || []) {
        if (line.voice && exists(line.voice) && !voiceSeen.has(line.voice)) {
          voiceSeen.add(line.voice);
          const snippet = (line.text || '').replace(/\n/g, ' ').slice(0, 22);
          voices.push({
            id: `voice-${line.voice}`, file: line.voice,
            label: `${line.speaker || '旁白'}${snippet ? '：' + snippet : ''}`,
            group: entry.title || '剧情语音', kind: 'library'
          });
        }
        for (const bg of line.bgs || []) {
          if (bg.file && exists(bg.file) && (bg.file.startsWith('images/adv/stillAnim/') || bg.file.startsWith('images/adv/bg/')) && !cgMap.has(bg.file)) {
            const base = bg.file.split('/').pop()?.replace('.webp', '') || bg.file;
            const label = bg.file.startsWith('images/adv/stillAnim/') ? `CG ${base}` : `背景 ${base}`;
            cgMap.set(bg.file, { id: `cg-${bg.file}`, label, file: bg.file, downloaded: true });
          }
        }
      }
    }
    const cg = [...cgMap.values()];
    for (const item of cg) images.push({ id: item.id, character: c.id, category: 'cg', file: item.file, resource: c.id });

    const charStories = storiesByChar.get(c.id) || [];
    const downloadedStoryIds = charStories.filter(s => s.downloaded).map(s => s.id);

    return {
      id: c.id,
      name: c.name,
      nameAliases: c.nameAliases || [],
      historicalName: c.historicalName || '',
      cv: c.cv || '',
      kind: c.kind || 'character',
      kindLabel: c.kindLabel || '角色',
      rarityId: null, rarityLabel: '',
      crownName: '', words: '', comment: c.comment || c.detail || '',
      detail: c.detail || '',
      icon,
      portraits,
      cg,
      motions: [],
      voices,
      stories: downloadedStoryIds,
      storyIds: charStories.map(s => s.id),
      faces: [], faceLayout: null,
      hasDynamicCg: false,
      collected: portraits.length > 0 || !!icon || voices.length > 0 || downloadedStoryIds.length > 0 || cg.length > 0,
      voiceAvailable: voices.length > 0,
      storyAvailable: charStories.length > 0,
      cgAvailable: cg.length > 0
    };
  });

  const savedStories = storyEntries.filter(s => s.downloaded).length;
  const stats = {
    characters: characters.length,
    collected: characters.filter(c => c.collected).length,
    icons: characters.filter(c => c.icon).length,
    portraits: characters.reduce((s, c) => s + c.portraits.length, 0),
    stories: storyEntries.length,
    savedStories,
    voices: characters.reduce((s, c) => s + c.voices.length, 0),
    cg: images.filter(i => i.category === 'cg').length,
    cgs: images.filter(i => i.category === 'cg').length,
    backgrounds: 0,
    motions: 0,
    audio: 0
  };
  const index = {
    format: 'koihimetaisen-library',
    formatVersion: 1,
    generated: new Date().toISOString(),
    version: catalog?.version || '',
    stats,
    characters,
    stories: storyEntries,
    cgs: images.filter(i => i.category === 'cg'),
    cg: images.filter(i => i.category === 'cg'),
    backgrounds: [],
    audio: [],
    images,
    skeletons: [],
    issues: []
  };
  writeAtomicFileSync(path.join(library, 'index.json'), JSON.stringify(index));
  progress({ phase: 'indexing', stats });
  return index;
}
