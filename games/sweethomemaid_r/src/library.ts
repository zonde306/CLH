import fs from 'node:fs';
import path from 'node:path';
import { loadAssetMap, existsUnderRoot } from './resources.ts';
import type { GameCatalog } from './catalog.ts';
import { MAIN_CHARACTER_ID, readCatalog, storyIndexEntry } from './catalog.ts';
import { writeJson, readJson } from './cocos.ts';
import type { AdvConfig } from './script.ts';
import { compileScript, parseStoryTitle } from './script.ts';

export function storyFilePath(root: string, id: string): string {
  return path.join(root, 'library/stories', `${id}.json`);
}

export function buildStoryJsonFromText(text: string, advConfig: AdvConfig, meta: { id: string; title: string; rel: string; category: string; characterIds: string[] }) {
  const compiled = compileScript(text, advConfig);
  return {
    version: 1,
    id: meta.id,
    title: meta.title || parseStoryTitle(text, meta.rel),
    rel: meta.rel,
    category: meta.category,
    character: meta.characterIds[0] || MAIN_CHARACTER_ID,
    characters: meta.characterIds,
    stepCount: compiled.frames.length,
    frames: compiled.frames,
    refs: {
      bgPaths: compiled.bgPaths,
      stills: compiled.stills,
      voices: compiled.voices,
      bgmPaths: compiled.bgmPaths,
      sePaths: compiled.sePaths,
      bgVoices: compiled.bgVoices,
      modelPaths: compiled.modelPaths
    }
  };
}

/** Refresh library/index.json from catalog + currently cached media on disk. */
export function buildLibraryIndex(root: string, catalog: GameCatalog = readCatalog(root)) {
  const assetMap = loadAssetMap(root);
  const storyEntries = catalog.scripts.map(storyIndexEntry);
  const skeletons: any[] = [];

  // Index cached per-character voices and CGs in a single pass over local story files.
  const voicesByChar = new Map<string, any[]>();
  const cgByChar = new Map<string, any[]>();
  const seenVoiceByChar = new Map<string, Set<string>>();
  const seenCgByChar = new Map<string, Set<string>>();
  const localFile = (kind: string, logical: string) => {
    const rel = assetMap.entries[`${kind}:${logical}`];
    return rel && existsUnderRoot(root, rel) ? rel : '';
  };
  const pushVoice = (cid: string, file: string, label: string) => {
    if (!voicesByChar.has(cid)) { voicesByChar.set(cid, []); seenVoiceByChar.set(cid, new Set()); }
    const set = seenVoiceByChar.get(cid)!;
    const arr = voicesByChar.get(cid)!;
    if (set.has(file) || arr.length >= 400) return;
    set.add(file);
    arr.push({ file, label, group: '剧情配音' });
  };
  const pushCg = (cid: string, file: string, label: string) => {
    if (!cgByChar.has(cid)) { cgByChar.set(cid, []); seenCgByChar.set(cid, new Set()); }
    const set = seenCgByChar.get(cid)!;
    if (set.has(file)) return;
    set.add(file);
    cgByChar.get(cid)!.push({ file, label });
  };

  for (const s of catalog.scripts) {
    const p = storyFilePath(root, s.id);
    if (!fsExists(p)) continue;
    const refs = readJson<any | null>(p, null)?.refs;
    if (!refs) continue;
    const cids = s.characterIds || [];
    for (const v of refs.voices || []) {
      const rel = localFile('audio', v);
      if (rel) for (const cid of cids) pushVoice(cid, rel, `${s.title.slice(0, 14)} · ${v.split('/').pop()}`);
    }
    for (const st of refs.stills || []) {
      if (st.type !== 'Image') {
        const cover = localFile('cgcover', st.path);
        if (cover) for (const cid of cids) pushCg(cid, cover, s.title);
        continue;
      }
      const rel = localFile('image', st.path);
      if (rel) for (const cid of cids) pushCg(cid, rel, s.title);
    }
  }

  const characters: any[] = [{
    id: MAIN_CHARACTER_ID,
    name: '主线剧情',
    nameAliases: ['main', '主线', 'メイン'],
    icon: '',
    cv: '',
    portraits: [],
    voices: [],
    cg: [],
    styles: [],
    storyAvailable: true,
    cgAvailable: true,
    voiceAvailable: true,
    collected: false,
    special: 'main'
  }];

  const adv = readJson<{ castTable?: Array<{ symbol: string; animationTable?: Array<{ tracks?: Array<{ animation: string | null }> }> }> }>(path.join(root, 'metadata/advconfig.json'), {});
  const castBySymbol = new Map((adv.castTable || []).map(entry => [entry.symbol, entry]));

  for (const c of catalog.characters) {
    const portraits: any[] = [];
    for (const v of c.variants) {
      const modelRel = assetMap.entries[`model:${v.modelPath}`] || '';
      const hasLocal = modelRel && existsUnderRoot(root, modelRel);
      const modelId = `${c.id}_${v.symbol.toLowerCase()}`;
      const preset = castBySymbol.get(v.symbol)?.animationTable?.[0]?.tracks || [];
      skeletons.push({
        id: modelId,
        kind: 'portrait',
        character: c.id,
        label: v.label,
        logicalPath: v.modelPath,
        file: hasLocal ? modelRel : '',
        defaultAnimation: '',
        defaultTracks: preset.map(t => t.animation || '')
      });
      portraits.push({ phase: v.symbol, label: v.label, model: modelId });
    }
    const allModelsLocal = c.variants.length > 0 && c.variants.every(v => {
      const rel = assetMap.entries[`model:${v.modelPath}`];
      return rel && existsUnderRoot(root, rel);
    });
    characters.push({
      id: c.id,
      name: c.name,
      nameAliases: c.nameAliases,
      icon: '',
      cv: '',
      portraits,
      voices: voicesByChar.get(c.id) || [],
      cg: cgByChar.get(c.id) || [],
      styles: [],
      storyAvailable: true,
      cgAvailable: true,
      voiceAvailable: true,
      collected: allModelsLocal
    });
  }

  const stats = {
    characters: characters.length,
    portraits: skeletons.filter(s => Boolean(s.file)).length,
    stories: storyEntries.length,
    cg: characters.reduce((sum, c) => sum + c.cg.length, 0),
    voices: characters.reduce((sum, c) => sum + c.voices.length, 0)
  };
  const index = { characters, stories: storyEntries, skeletons, images: [], audio: [], stats };
  writeJson(path.join(root, 'library/index.json'), index);
  return index;
}

function fsExists(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}
