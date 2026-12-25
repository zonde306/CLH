import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { encodeSteps, normSpeaker, parseScript, storyIdForScript } from './story.ts';
import { readJsonFile, writeJsonFile } from './source.ts';

export function canonicalId(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  return id === 'main' || /^ch\d{1,5}$/.test(id) ? id : null;
}

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  if (!['all', 'portraits', 'cg', 'stories', 'voices'].includes(s)) throw new Error('不支持的下载范围：' + s);
  return s;
}

export function readCatalog(root: string): any {
  return readJsonFile(path.join(root, 'metadata/catalog.json'), { version: 1, characters: [], stories: [] })!;
}

export function writeCatalog(root: string, catalog: any) {
  writeJsonFile(path.join(root, 'metadata/catalog.json'), catalog);
}

export function storyIndexEntry(compiled: any, meta: any, charIds: string[]) {
  const id = storyIdForScript(meta.name);
  const tags: string[] = [];
  if (meta.name) tags.push(meta.name);
  if (compiled.spineCount > 0) tags.push('动态演出');
  if (meta.adult) tags.push('成人');
  return {
    id,
    title: meta.title || compiled.commentTitle || meta.name,
    scriptName: meta.name,
    file: `stories/${id}.json`,
    script: `stories/${id}.json`,
    scriptFormat: 'json',
    scriptFormatLabel: '编译脚本 JSON',
    builtIn: true,
    category: meta.category || 'other',
    categoryLabel: meta.categoryLabel || '特别剧情',
    character: charIds[0] || 'main',
    characters: charIds,
    adult: !!meta.adult,
    tags,
    dialogue: compiled.dialogueCount,
    voiceTotal: compiled.voiceTags.length,
    voiceSaved: compiled.voiceTags.length,
    downloaded: true,
    complete: true,
  };
}

export function buildStoryDocument(compiled: any, entry: any, refs: any) {
  return {
    version: 1,
    game: 'taimanin_rpgx',
    id: entry.id,
    name: entry.title,
    scriptName: entry.scriptName,
    title: entry.title,
    category: entry.category,
    categoryLabel: entry.categoryLabel,
    adult: entry.adult,
    character: entry.character,
    characters: entry.characters,
    refs,
    steps: encodeSteps(compiled.steps),
  };
}

const hash28 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 28);
// Matches Source.resolve('actor') / ('ev') / ('voice') cache keys.
const portraitHash = (actor: string, variant = '') => hash28(`actor|${actor.toLowerCase()}|${variant.toLowerCase()}`);
const evHash = (ev: string) => hash28(`ev|${ev.toLowerCase()}|`);
const voiceHash = (tag: string) => hash28(tag);

function findExistingFile(root: string, rel: string): string {
  return fs.existsSync(path.join(root, 'library', rel)) ? rel : '';
}

/**
 * Convert Python catalog output + extracted script texts into:
 * - metadata/adv-map.json
 * - metadata/catalog.json
 * - library/stories/<id>.json (all compiled scripts)
 * - library/index.json
 */
export function buildLibrary(root: string, pyCatalog: any, options: { scriptTexts?: Record<string, string>; scriptDir?: string; progress?: (msg: string) => void } = {}) {
  const advMap = pyCatalog.advMap;
  writeJsonFile(path.join(root, 'metadata/adv-map.json'), advMap);

  interface ScriptDbMeta { charIds?: string[]; title?: string; category?: string; categoryLabel?: string; repEv?: string; adult?: boolean }
  const rawChars: any[] = pyCatalog.characters || [];
  const scriptDb: Record<string, ScriptDbMeta> = pyCatalog.scriptDb || {};
  const nameToCharId: Record<string, string> = pyCatalog.nameToCharId || {};
  const charById = new Map<string, any>();
  const characters = rawChars.map((c: any) => {
    const entry = {
      id: c.id,
      name: c.name,
      cv: c.cv || '',
      artists: c.artists || [],
      bio: c.profile || '',
      titles: c.titles || [],
      uniBases: c.uniBases || [],
      portraitActors: [] as string[],
      pScore: new Map<string, number>(),
      evNames: [] as string[],
      voiceTags: [] as string[],
    };
    charById.set(c.id, entry);
    return entry;
  });

  const scriptList: Array<{ name: string; file: string }> = pyCatalog.scripts || [];
  const stories: any[] = [];
  const storyFiles: Record<string, unknown> = {};
  const charStoryCount = new Map<string, number>();
  const speakerVotesGlobal = new Map<string, number>();

  const addUnique = (arr: string[], value: string, max: number) => {
    if (value && !arr.includes(value) && arr.length < max) arr.push(value);
  };

  for (let i = 0; i < scriptList.length; i++) {
    const { name } = scriptList[i];
    const text = options.scriptTexts?.[name] ?? (options.scriptDir ? fs.readFileSync(path.join(options.scriptDir, name + '.txt'), 'utf8') : '');
    if (!text) continue;
    const compiled = parseScript(name, text);
    const meta = { ...(scriptDb[name] || {}), name };
    const dbCharIds: string[] = Array.isArray(meta.charIds) ? meta.charIds.filter((id: string) => charById.has(id)) : [];
    const votes = new Map<string, number>();
    for (const step of compiled.steps) {
      if (step.k !== 'say' || !step.speaker) continue;
      let sp = step.speaker.replace(/[（(].*?[)）]/g, '').trim();
      const id = nameToCharId[normSpeaker(sp)] || nameToCharId[normSpeaker(step.speaker)];
      if (id) votes.set(id, (votes.get(id) || 0) + 1);
    }
    const speakerIds = [...votes.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, 4);
    const charIds = [...new Set([...dbCharIds, ...speakerIds])];
    if (meta.repEv) addUnique(compiled.refs.evs, meta.repEv, 999);

    const entry = storyIndexEntry(compiled, meta, charIds);
    stories.push(entry);
    const doc = buildStoryDocument(compiled, entry, compiled.refs);
    storyFiles[`library/stories/${entry.id}.json`] = doc;
    writeJsonFile(path.join(root, 'library/stories', entry.id + '.json'), doc);

    const targetIds = charIds.length ? charIds : ['main'];
    for (const cid of targetIds) {
      const c = charById.get(cid);
      if (!c) continue;
      charStoryCount.set(cid, (charStoryCount.get(cid) || 0) + 1);
      const isDb = dbCharIds.includes(cid);
      for (const a of compiled.refs.actors) {
        c.pScore.set(a, (c.pScore.get(a) || 0) + (isDb ? 5 : 1));
      }
      for (const ev of compiled.refs.evs) addUnique(c.evNames, ev, 110);
      for (const v of compiled.refs.voices) addUnique(c.voiceTags, v, 60);
    }
    for (const [cid, count] of votes) speakerVotesGlobal.set(cid, (speakerVotesGlobal.get(cid) || 0) + count);
    if (options.progress && (i + 1) % 500 === 0) options.progress(`已编译 ${i + 1}/${scriptList.length} 篇剧本`);
  }

  const collectState = readJsonFile<Record<string, { collected?: boolean }>>(path.join(root, 'metadata/collect-state.json'), {}) || {};
  const folderOfActor = (actor: string): string => {
    const nl = actor.toLowerCase();
    let best = nl.replace(/[a-z]$/i, '').replace(/_r18$/, '');
    for (const pool of [advMap.chrFolders || {}, advMap.chrFoldersR18 || {}]) {
      for (const k of Object.keys(pool)) if (nl.startsWith(k) && k.length > best.length) best = k;
    }
    return best;
  };

  const toLibraryCharacter = (c: any) => {
    const id = c.id;
    const uniBases = c.uniBases || [];
    // Group by costume folder, pick round-robin so each character gets varied outfits.
    const groups = new Map<string, string[]>();
    const ranked = [...(c.pScore as Map<string, number>).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [actor] of ranked) {
      const g = folderOfActor(actor);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(actor);
    }
    const diversified: string[] = [];
    const groupLists = [...groups.values()];
    for (let depth = 0; diversified.length < 60 && groupLists.some(l => l.length > 0); depth++) {
      if (depth >= 4) break;
      for (const list of groupLists) {
        if (list[depth] && diversified.length < 60) diversified.push(list[depth]);
      }
    }
    const portraits = diversified.map((actor: string, idx: number) => {
      const rel = `media/portrait/${portraitHash(actor, '')}.png`;
      return {
        phase: `p${idx + 1}`,
        label: actor,
        kind: 'actor',
        actor,
        variant: '',
        file: findExistingFile(root, rel) || '',
      };
    });
    const cg: any[] = c.evNames.map((ev: string) => ({
      label: ev,
      kind: 'ev',
      ev,
      file: findExistingFile(root, `media/ev/${evHash(ev)}.png`),
    }));
    // Append a few card illustrations per character for visual variety.
    const cardKeys: string[] = [];
    for (const base of uniBases.slice(0, 4)) {
      const u = base.includes('_') ? base : base.replace(/^uni/i, 'uni_');
      for (const key of [`Image/Chr/L/${u}_l_1.png`, `Image/Chr/L/${u}_r18_l_1.png`]) {
        if (advMap.images[key] && cardKeys.length < 8) cardKeys.push(key);
      }
    }
    for (const key of cardKeys) {
      const hash = hash28(key);
      cg.push({ label: key.split('/').pop().replace('.png', ''), kind: 'sprite', spriteKey: key, file: findExistingFile(root, `media/sprite/${hash}.png`) });
    }

    const voices = c.voiceTags.map((tag: string, idx: number) => ({
      tag,
      label: tag,
      group: '剧情配音',
      file: findExistingFile(root, `media/voice/${voiceHash(tag)}.ogg`),
      name: tag || `voice-${idx}`,
    }));
    const state = collectState[id];
    const storyCount = charStoryCount.get(id) || 0;
    return {
      id,
      name: c.name,
      cv: c.cv || '',
      artists: c.artists || [],
      bio: c.bio || '',
      iconUni: uniBases[0] || '',
      uniBases: uniBases.slice(0, 8),
      icon: '',
      collected: !!state?.collected,
      storyCount,
      voiceAvailable: voices.length > 0,
      cgAvailable: cg.length > 0,
      portraits,
      cg,
      voices,
    };
  };

  const libCharacters = characters.map(toLibraryCharacter);
  libCharacters.sort((a, b) => {
    const na = a.id === 'main' ? -1 : 0, nb = b.id === 'main' ? -1 : 0;
    return na - nb || Number(a.id.slice(2)) - Number(b.id.slice(2));
  });
  // Aggregate "main" pseudo-character: all scripts & shared voice sample, no standee gallery needed.
  libCharacters.unshift({
    id: 'main',
    name: '全部剧情',
    cv: '',
    artists: [],
    bio: `对魔忍RPGX 全量剧情索引，共 ${stories.length} 篇编译剧本（含主线、活动、角色剧情与回想）。`,
    iconUni: 'uni00001',
    uniBases: [],
    icon: '',
    collected: false,
    storyCount: stories.length,
    voiceAvailable: false,
    cgAvailable: false,
    portraits: [],
    cg: [],
    voices: [],
  });

  const index = {
    game: 'taimanin_rpgx',
    characters: libCharacters,
    images: [],
    audio: [],
    skeletons: [],
    stories,
    stats: {
      characters: characters.length,
      stories: stories.length,
      dialogues: stories.reduce((n, s) => n + (s.dialogue || 0), 0),
      voices: stories.reduce((n, s) => n + (s.voiceTotal || 0), 0),
    },
  };
  writeJsonFile(path.join(root, 'library/index.json'), index);
  writeCatalog(root, { version: 1, game: 'taimanin_rpgx', builtAt: new Date().toISOString(), stats: index.stats, characters: libCharacters.map(c => ({ id: c.id, name: c.name, cv: c.cv, artists: c.artists })), stories });
  return { index, storyFiles, stats: index.stats };
}

/** Seed bundle for initializeGameData (files under 128MB uncompressed JSON). */
export function buildSeedFiles(root: string): Record<string, unknown> {
  const files: Record<string, unknown> = {
    'metadata/catalog.json': readJsonFile(path.join(root, 'metadata/catalog.json')),
    'library/index.json': readJsonFile(path.join(root, 'library/index.json')),
  };
  const storyDir = path.join(root, 'library/stories');
  if (fs.existsSync(storyDir)) {
    for (const name of fs.readdirSync(storyDir)) {
      if (name.endsWith('.json')) {
        files[`library/stories/${name}`] = readJsonFile(path.join(storyDir, name));
      }
    }
  }
  return files;
}
