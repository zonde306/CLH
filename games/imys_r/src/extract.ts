import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { readCatalog, canonicalId, backgroundAsset } from './catalog.ts';
import { decryptedPath, readJson } from './source.ts';
import { storyBackgroundIds, storyVoiceEntries } from './story.ts';
import { runPython } from './unity.ts';

const SPRITE_LABELS: Record<string, string> = {
  stand: '立ち絵', default: '通常', smile: '微笑み', shy: '照れ', ang: '怒り', gag: 'ギャグ',
  option: '表情 6', option2: '表情 7', option3: '表情 8', option4: '表情 9', option5: '表情 10'
};
const SPRITE_ORDER: Record<string, number> = { stand: 0, default: 1, smile: 2, shy: 3, ang: 4, gag: 5, option: 6, option2: 7, option3: 8, option4: 9, option5: 10 };

function spritePhase(name: string, index: number) {
  const clean = name.replace(/[^0-9A-Za-z_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean ? `sprite-${clean}` : `sprite-${index + 1}`;
}

function spriteLabel(name: string) {
  return SPRITE_LABELS[name] || name || '立ち絵';
}

function referenced(output: string, file: unknown) {
  return typeof file === 'string' && !file.includes('..') && fs.existsSync(path.join(output, file));
}

function existingArray(output: string, items: any[]) {
  return (Array.isArray(items) ? items : []).filter((item: any) => item && referenced(output, item.file));
}

function baseRole(role: any) {
  return {
    id: role.id,
    name: role.name,
    nameAliases: role.nameAliases || [role.name],
    kind: role.kind || 'character',
    base: role.base || null,
    outfit: role.outfit || null,
    rarityId: null,
    rarityLabel: '',
    icon: null,
    portraits: [],
    cg: [],
    motions: [],
    voices: [],
    stories: [],
    portraitTotal: role.tati ? 1 : 0,
    cgAvailable: false,
    voiceAvailable: false,
    storyAvailable: role.kind === 'story',
    voiceSaved: 0,
    hasDynamicCg: false,
    collected: role.id === 'main',
    profile: ''
  };
}

function readStoryFiles(output: string, issues: any[], bucket: string) {
  const directory = path.join(output, 'stories', bucket);
  const stories: any[] = [];
  if (!fs.existsSync(directory)) return { stories };
  for (const file of fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort((a, b) => a.localeCompare(b))) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
      if (!data || !data.id || !Array.isArray(data.steps)) continue;
      stories.push(data);
    } catch (error) {
      issues.push({ resource: `stories/${bucket}/${file}`, error: error?.message || String(error) });
    }
  }
  stories.sort((a, b) => String(a.order || a.id).localeCompare(String(b.order || b.id)));
  return { stories };
}

export async function extract(root: string, progress: (state: unknown) => void = () => {}, { roles, scope: _scope = 'all' }: any = {}) {
  const catalog = readCatalog(root);
  const output = path.join(root, 'library');
  const previous = readJson(path.join(output, 'index.json'), {});
  const selectedRoles = Array.isArray(roles) && roles.length ? new Set<string>(roles.map(id => canonicalId(id)).filter(Boolean) as string[]) : null;
  const previousCharacters = new Map<string, any>((previous.characters || []).map((character: any) => [character.id, character]));
  const issues: any[] = (previous.issues || []).filter((issue: any) => !selectedRoles || !issue.character || !selectedRoles.has(issue.character));

  const mainStoryData = readStoryFiles(output, issues, 'main');
  const favoriteStoryData = readStoryFiles(output, issues, 'favorite');
  const roleIdsForBase = (base: string) => catalog.characters
    .filter((character: any) => character.kind === 'character' && character.base === base)
    .map((character: any) => character.id);
  const storyMetas: any[] = mainStoryData.stories.map(story => ({
    id: story.id,
    character: 'main',
    characters: ['main', ...(story.cast || [])],
    title: story.title || story.id,
    file: `stories/main/${story.id}.json`,
    format: 'imys-r-story',
    downloaded: true,
    complete: true,
    adult: false,
    dialogue: story.dialogue || (story.steps || []).filter((step: any) => step.kind === 'dialogue').length,
    episodes: 1,
    chapter: story.chapter || '',
    cast: story.cast || [],
    tags: [story.chapter, '主线'].filter(Boolean),
    order: story.order || ''
  }));
  for (const story of favoriteStoryData.stories) {
    const match = /^sin_(\d{3})/.exec(story.id);
    const ids = match ? roleIdsForBase(match[1]) : [];
    if (!ids.length) continue;
    storyMetas.push({
      id: story.id, character: ids[0], characters: ids, title: story.title || story.id,
      file: `stories/favorite/${story.id}.json`, format: 'imys-r-story', downloaded: true, complete: true,
      adult: false, dialogue: story.dialogue || (story.steps || []).filter((step: any) => step.kind === 'dialogue').length,
      episodes: 1, chapter: story.chapter || '親愛度ストーリー', cast: story.cast || [],
      tags: ['親愛度', story.chapter || ''].filter(Boolean), order: story.order || `favorite-${story.id}`
    });
  }
  const voicesByRole = new Map<string, any[]>();
  const voiceFiles = new Set<string>();
  const addRoleVoice = (roleId: string, story: any, entry: any) => {
    const list = voicesByRole.get(roleId) || [];
    if (!list.some(item => item.file === entry.file)) {
      list.push({
        file: entry.file,
        name: entry.voice,
        label: entry.speaker ? `${entry.speaker} · ${story.storyTitle || story.title || story.id}` : entry.voice,
        group: story.storyTitle || story.title || '剧情语音'
      });
      voicesByRole.set(roleId, list);
    }
    voiceFiles.add(entry.file);
  };
  for (const story of [...mainStoryData.stories, ...favoriteStoryData.stories]) {
    const entries = storyVoiceEntries(story).filter((entry: any) => referenced(output, entry.file));
    if (!entries.length) continue;
    let roleIds = ['main'];
    const favoriteMatch = /^sin_(\d{3})/.exec(story.id);
    if (favoriteMatch) roleIds = roleIdsForBase(favoriteMatch[1]);
    for (const entry of entries) for (const roleId of roleIds) addRoleVoice(roleId, story, entry);
  }
  const knownStories = new Set(storyMetas.map(story => story.id));
  const catalogMain = catalog.characters.find((character: any) => character.id === 'main');
  for (const story of catalogMain?.stories || []) {
    if (!story?.id || knownStories.has(story.id)) continue;
    knownStories.add(story.id);
    storyMetas.push({
      id: story.id, character: 'main', characters: ['main'], title: story.title || story.id,
      file: `stories/main/${story.id}.json`, format: 'imys-r-story', downloaded: false, complete: false,
      adult: false, dialogue: 0, episodes: 1, chapter: story.chapter || '', cast: [],
      tags: [story.chapter, '主线'].filter(Boolean), order: story.order || ''
    });
  }
  for (const role of catalog.characters) {
    if (role.kind !== 'character') continue;
    for (const story of role.stories || []) {
      if (!story?.id || knownStories.has(story.id)) continue;
      knownStories.add(story.id);
      const match = /^sin_(\d{3})/.exec(story.id);
      const ids = match ? roleIdsForBase(match[1]) : [];
      if (!ids.length) continue;
      storyMetas.push({
        id: story.id, character: ids[0], characters: ids,
        title: [story.chapter, story.storyTitle].filter(Boolean).join(' ') || story.title || story.id,
        file: `stories/favorite/${story.id}.json`, format: 'imys-r-story', downloaded: false, complete: false,
        adult: false, dialogue: 0, episodes: 1, chapter: story.chapter || '親愛度ストーリー', cast: [],
        tags: ['親愛度', story.chapter || ''].filter(Boolean), order: story.order || `favorite-${story.id}`
      });
    }
  }
  storyMetas.sort((a, b) => String(a.order || a.id).localeCompare(String(b.order || b.id)));
  const storiesByCharacter = new Map<string, string[]>();
  for (const story of storyMetas) {
    for (const id of story.characters) {
      const list = storiesByCharacter.get(id) || [];
      list.push(story.id);
      storiesByCharacter.set(id, list);
    }
  }

  // Build export jobs only for roles that have decrypted bundles on disk.
  const jobs: any[] = [];
  const backgroundIds = new Set<string>();
  for (const story of [...mainStoryData.stories, ...favoriteStoryData.stories]) {
    for (const id of storyBackgroundIds(story)) backgroundIds.add(id);
  }
  for (const id of backgroundIds) {
    const asset = backgroundAsset(catalog, id);
    if (!asset?.name || !asset?.hash) continue;
    const source = decryptedPath(root, asset.name, asset.hash);
    if (fs.existsSync(source)) jobs.push({ kind: 'background', id: `bg:${id}`, name: id, source, outputDir: path.join(output, 'backgrounds') });
  }
  for (const role of catalog.characters) {
    if (role.id === 'main') continue;
    if (selectedRoles && !selectedRoles.has(role.id)) continue;
    const images = path.join(output, 'images', role.id);
    if (role.tati) {
      const source = decryptedPath(root, role.tati.name, role.tati.hash);
      if (fs.existsSync(source)) jobs.push({ kind: 'tati', id: `tati:${role.id}`, source, outputDir: images });
    }
    if (role.icon) {
      const source = decryptedPath(root, role.icon.name, role.icon.hash);
      if (fs.existsSync(source)) jobs.push({ kind: 'icon', id: `icon:${role.id}`, source, outputDir: images });
    }
    for (const cg of role.cg || []) {
      if (!cg?.name || !cg?.hash) continue;
      const source = decryptedPath(root, cg.name, cg.hash);
      if (fs.existsSync(source)) jobs.push({ kind: 'cg', id: `cg:${role.id}:${cg.name}`, source, outputDir: images });
    }
  }
  const exportResults = new Map<string, any>();
  const chunkSize = 24;
  for (let start = 0; start < jobs.length; start += chunkSize) {
    const chunk = jobs.slice(start, start + chunkSize);
    progress({ phase: 'extracting', targets: jobs.length, checked: Math.min(start, jobs.length), message: '正在解包角色立绘…' });
    const result = await runPython('unity_export.py', { command: 'export', items: chunk }, { timeoutMs: 15 * 60 * 1000 });
    for (const item of result?.items || []) {
      if (item.error) issues.push({ character: String(item.id || '').split(':')[1], resource: item.id, error: item.error });
      else exportResults.set(item.id, item);
    }
  }
  progress({ phase: 'extracting', targets: jobs.length, checked: jobs.length, message: '正在整理角色资料…' });

  const characters: any[] = [];
  for (const role of catalog.characters) {
    const previousRole = previousCharacters.get(role.id);
    const selected = !selectedRoles || selectedRoles.has(role.id);
    const entry = baseRole(role);
    entry.voices = voicesByRole.get(role.id) || [];
    entry.voiceSaved = entry.voices.length;
    entry.voiceAvailable = entry.voices.length > 0;
    const matchingStories = storiesByCharacter.get(role.id) || [];
    entry.stories = matchingStories;
    entry.storyAvailable = role.id === 'main' || matchingStories.length > 0;

    if (role.id === 'main') {
      entry.icon = null;
      entry.portraits = [];
      entry.collected = true;
      entry.storyAvailable = true;
      characters.push(entry);
      continue;
    }

    if (!selected) {
      entry.icon = previousRole?.icon && referenced(output, previousRole.icon) ? previousRole.icon : null;
      entry.portraits = existingArray(output, previousRole?.portraits);
      entry.cg = existingArray(output, previousRole?.cg);
      entry.cgAvailable = Boolean((role.cg || []).length || entry.cg.length);
      entry.collected = Boolean(entry.icon || entry.portraits.length || entry.cg.length || entry.voices.length);
      characters.push(entry);
      continue;
    }

    const tati = exportResults.get(`tati:${role.id}`);
    const icon = exportResults.get(`icon:${role.id}`);
    const portraits: any[] = [];
    if (Array.isArray(tati?.sprites)) {
      const sprites = tati.sprites
        .filter((sprite: any) => sprite && sprite.file && fs.existsSync(path.join(output, 'images', role.id, sprite.file)))
        .sort((a: any, b: any) => (SPRITE_ORDER[a.name] ?? 9) - (SPRITE_ORDER[b.name] ?? 9) || String(a.name).localeCompare(String(b.name)));
      for (const [index, sprite] of sprites.entries()) {
        portraits.push({
          phase: spritePhase(sprite.name, index),
          label: spriteLabel(sprite.name),
          file: `images/${role.id}/${sprite.file}`,
          ...(sprite.face ? { face: sprite.name } : {})
        });
      }
    }
    const iconFile = icon?.file && fs.existsSync(path.join(output, 'images', role.id, icon.file))
      ? `images/${role.id}/${icon.file}` : null;
    const cg: any[] = [];
    for (const asset of role.cg || []) {
      const exported = exportResults.get(`cg:${role.id}:${asset.name}`);
      if (!Array.isArray(exported?.images)) continue;
      for (const item of exported.images) {
        if (!item?.file || !fs.existsSync(path.join(output, 'images', role.id, item.file))) continue;
        cg.push({ file: `images/${role.id}/${item.file}`, label: `CG ${cg.length + 1}` });
      }
    }
    entry.icon = iconFile || (previousRole?.icon && referenced(output, previousRole.icon) ? previousRole.icon : null);
    entry.portraits = portraits.length ? portraits : existingArray(output, previousRole?.portraits);
    entry.cg = cg.length ? cg : existingArray(output, previousRole?.cg);
    entry.cgAvailable = Boolean((role.cg || []).length || entry.cg.length);
    entry.collected = Boolean(entry.icon || entry.portraits.length || entry.cg.length || entry.voices.length);
    characters.push(entry);
  }

  const backgrounds: any[] = [];
  for (const id of backgroundIds) {
    const exported = exportResults.get(`bg:${id}`);
    if (!exported?.file || !fs.existsSync(path.join(output, 'backgrounds', exported.file))) continue;
    backgrounds.push({ id, file: `backgrounds/${exported.file}`, width: exported.width, height: exported.height });
  }

  const images: any[] = [];
  for (const character of characters) {
    if (character.icon) {
      images.push({
        id: createHash('sha256').update(`icon:${character.id}:${character.icon}`).digest('hex').slice(0, 24),
        character: character.id, category: 'icon', file: character.icon, resource: character.id
      });
    }
    for (const portrait of character.portraits) {
      images.push({
        id: createHash('sha256').update(`portrait:${character.id}:${portrait.file}`).digest('hex').slice(0, 24),
        character: character.id, category: 'portrait', file: portrait.file, resource: portrait.label
      });
    }
    for (const item of character.cg || []) {
      images.push({
        id: createHash('sha256').update(`cg:${character.id}:${item.file}`).digest('hex').slice(0, 24),
        character: character.id, category: 'cg', file: item.file, resource: item.label
      });
    }
  }

  const stats = {
    characters: characters.length,
    icons: characters.filter(character => character.icon).length,
    portraits: characters.reduce((sum, character) => sum + character.portraits.length, 0),
    cg: characters.reduce((sum, character) => sum + (character.cg || []).length, 0),
    dynamicCg: 0,
    audio: voiceFiles.size,
    characterVoices: voiceFiles.size,
    stories: storyMetas.length,
    mainStoryEpisodes: storyMetas.filter(story => String(story.file || '').startsWith('stories/main/')).length,
    collected: characters.filter(character => character.collected).length,
    issues: issues.length
  };
  const index = {
    version: 1,
    game: 'imys_r',
    generated: new Date().toISOString(),
    characters,
    images,
    backgrounds,
    audio: [],
    skeletons: {},
    stories: storyMetas,
    stats,
    issues
  };
  fs.mkdirSync(output, { recursive: true });
  writeAtomicFileSync(path.join(output, 'index.json'), JSON.stringify(index));
  progress({ state: 'ready', message: 'imys_r 资源库已更新。', stats });
  return index;
}

if (require.main === module) {
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/imys_r');
  require('../../../app/projects.ts').withPackLock(root, () => extract(root)).then((index: any) => {
    console.log(JSON.stringify(index.stats));
  }).catch((error: any) => {
    console.error(error.stack);
    process.exitCode = 1;
  });
}
