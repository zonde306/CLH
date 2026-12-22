'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { loadPack, routeKey, sha256 } = require('../../../app/pack.ts');
const { writeAtomicFileSync } = require('../../../app/atomic-file.ts');
const { readCatalog, readJson, allowedAssetUrl } = require('./catalog.ts');

function ascii(bytes: Buffer, start: number, end: number) { return bytes.subarray(start, end).toString('latin1'); }
function extensionFromUrl(url: string) {
  try {
    const match = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname);
    return match ? '.' + match[1].toLowerCase() : '';
  } catch { return ''; }
}
function sniffImage(bytes: Buffer, url: string) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  if (bytes.length >= 6 && ascii(bytes, 0, 4) === 'GIF8') return '.gif';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return '.webp';
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(bytes, 8, 12))) return '.avif';
  const ext = extensionFromUrl(url);
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'].includes(ext) ? (ext === '.jpeg' ? '.jpg' : ext) : '.bin';
}
function sniffAudio(bytes: Buffer, url: string) {
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') return '.wav';
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'OggS') return '.ogg';
  if (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') return '.mp3';
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') return '.m4a';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return '.webm';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return '.mp3';
  if (bytes.length >= 2 && ascii(bytes, 0, 2) === 'fLaC') return '.flac';
  const ext = extensionFromUrl(url);
  return ['.mp3', '.ogg', '.wav', '.m4a', '.webm', '.aac', '.opus', '.flac'].includes(ext) ? ext : '.asset';
}

async function extract(root: string, progress: (...args: any[]) => any = () => {}, { roles, scope: _scope = 'all' }: any = {}) {
  const catalog = readCatalog(root);
  const pack = loadPack(path.join(root, 'cache'));
  const output = path.join(root, 'library');
  const previous = readJson(path.join(output, 'index.json'), {});
  const selectedRoles = Array.isArray(roles) && roles.length ? new Set<string>(roles) : null;
  const previousCharacters = new Map<any, any>((previous.characters || []).map((character: any) => [character.id, character]));
  const issues: any[] = (previous.issues || []).filter((issue: any) => !selectedRoles || !issue.character || !selectedRoles.has(issue.character));
  const images: any[] = Array.isArray(previous.images) ? previous.images.slice() : [];
  let audio: any[] = Array.isArray(previous.audio) ? previous.audio.slice() : [];
  const materialCache = new Map<string, any>();
  const verifiedBodies = new Set<string>();

  const recordFor = (url: string) => (pack.manifest.routes[routeKey('GET', url)] || []).findLast((record: any) =>
    record && record.status === 200 && /^[a-f0-9]{64}$/.test(record.body || ''));
  const referenced = (file: unknown) => typeof file === 'string' && !file.includes('..') && fs.existsSync(path.join(output, file));
  function materialize(spec: any, character: string) {
    if (!spec || !allowedAssetUrl(spec.url)) return null;
    if (materialCache.has(spec.url)) return materialCache.get(spec.url);
    const record = recordFor(spec.url);
    if (!record) { materialCache.set(spec.url, null); return null; }
    const bodyFile = path.join(pack.root, 'bodies', record.body);
    if (!fs.existsSync(bodyFile)) {
      issues.push({ character, resource: spec.name || spec.url, error: '缓存正文缺失。' });
      materialCache.set(spec.url, null);
      return null;
    }
    try {
      const bytes = fs.readFileSync(bodyFile);
      if (!verifiedBodies.has(record.body)) {
        if (sha256(bytes) !== record.body) throw new Error('资源正文校验失败。');
        verifiedBodies.add(record.body);
      }
      const kind = spec.kind === 'audio' ? 'audio' : 'image';
      const ext = kind === 'audio' ? sniffAudio(bytes, spec.url) : sniffImage(bytes, spec.url);
      const relative = path.join(kind === 'audio' ? 'audio' : 'images', record.body + ext).replace(/\\/g, '/');
      const target = path.join(output, relative);
      if (!fs.existsSync(target) || fs.statSync(target).size !== bytes.length) writeAtomicFileSync(target, bytes);
      const item = { file: relative, kind, body: record.body };
      materialCache.set(spec.url, item);
      return item;
    } catch (error) {
      issues.push({ character, resource: spec.name || spec.url, error: error?.message || String(error) });
      materialCache.set(spec.url, null);
      return null;
    }
  }

  function baseRole(role: any) {
    return {
      id: role.id, name: role.name, nameAliases: role.nameAliases || [role.name], kind: role.kind || 'character',
      rarityId: role.rarityId ?? null, rarityLabel: role.rarityLabel || '未标注',
      icon: null, portraits: [], cg: [], motions: [], voices: [],
      stories: role.id === 'main' ? ['main'] : [],
      portraitTotal: (role.portraits || []).length,
      cgAvailable: (role.cg || []).length > 0, voiceAvailable: (role.voices || []).length > 0,
      storyAvailable: role.id === 'main' || role.kind === 'story',
      voiceSaved: 0, hasDynamicCg: false, collected: role.id === 'main',
      profile: role.profile || ''
    };
  }
  function existingArray(items: any[]) { return (Array.isArray(items) ? items : []).filter((item: any) => item && referenced(item.file)); }
  function putById(items: any[], item: any) {
    const index = items.findIndex(existing => existing.id === item.id);
    if (index < 0) items.push(item); else items[index] = item;
  }

  let mainMeta: any = null;
  const storyFile = path.join(output, 'stories/main.json');
  if (fs.existsSync(storyFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(storyFile, 'utf8'));
      const groups = Array.isArray(data.groups) ? data.groups : [];
      const episodes = groups.reduce((sum: number, group: any) => sum + (Array.isArray(group.episodes) ? group.episodes.length : 0), 0);
      mainMeta = {
        id: 'main', character: 'main', characters: ['main'], title: data.title || '主线与活动剧情',
        file: 'stories/main.json', format: 'miss-midnight-story-index', downloaded: true, complete: true,
        adult: false, dialogue: 0, episodes
      };
    } catch (error) { issues.push({ resource: 'stories/main.json', error: error?.message || String(error) }); }
  }
  let stories: any[] = Array.isArray(previous.stories) ? previous.stories.slice() : [];
  if (mainMeta && !stories.some(story => story && story.id === 'main')) stories.unshift(mainMeta);
  const mainStories = stories.filter(story => story && story.character === 'main').map(story => story.id);
  if (!mainStories.length && mainMeta) mainStories.push('main');
  if (!mainStories.length) mainStories.push('main');

  const characters: any[] = [];
  for (const role of catalog.characters) {
    const previousRole = previousCharacters.get(role.id);
    const selected = !selectedRoles || selectedRoles.has(role.id);
    if (!selected) {
      const entry = baseRole(role);
      if (previousRole) {
        entry.icon = previousRole.icon || null;
        entry.portraits = existingArray(previousRole.portraits);
        entry.cg = existingArray(previousRole.cg);
        entry.motions = existingArray(previousRole.motions);
        entry.voices = existingArray(previousRole.voices);
        entry.stories = Array.isArray(previousRole.stories) ? previousRole.stories : entry.stories;
        entry.collected = Boolean(previousRole.collected || entry.stories.length);
        entry.voiceSaved = typeof previousRole.voiceSaved === 'number' ? previousRole.voiceSaved : entry.voices.length;
      }
      characters.push(entry);
      continue;
    }
    if (role.id === 'main') {
      const entry = baseRole(role);
      entry.icon = null; entry.portraits = []; entry.cg = []; entry.voices = [];
      entry.stories = Array.isArray(previousRole?.stories) && previousRole.stories.length ? previousRole.stories : mainStories;
      entry.collected = true; entry.storyAvailable = true;
      characters.push(entry);
      continue;
    }

    const iconMat = role.icon ? materialize(role.icon, role.id) : null;
    const icon = iconMat?.file || (previousRole?.icon && referenced(previousRole.icon) ? previousRole.icon : null);
    const portraits: any[] = [];
    const roleImages: any[] = [];
    if (iconMat && role.icon) {
      putById(roleImages, {
        id: sha256(Buffer.from(role.id + ':icon:' + role.icon.url)), character: role.id, category: 'icon',
        file: iconMat.file, resource: role.icon.name || '', archiveBody: iconMat.body
      });
    }
    for (const spec of (role.portraits || [])) {
      const mat = materialize(spec, role.id);
      if (!mat) continue;
      portraits.push({ phase: spec.phase || 'portrait', label: spec.label || '', file: mat.file });
      putById(roleImages, {
        id: sha256(Buffer.from(role.id + ':portrait:' + spec.url)), character: role.id, category: 'portrait',
        file: mat.file, resource: spec.name || '', archiveBody: mat.body
      });
    }
    const cg: any[] = [];
    for (const spec of (role.cg || [])) {
      const mat = materialize(spec, role.id);
      if (!mat) continue;
      cg.push({ file: mat.file, label: spec.label || '', title: spec.title || '', description: spec.description || '' });
      putById(roleImages, {
        id: sha256(Buffer.from(role.id + ':cg:' + spec.url)), character: role.id, category: 'cg',
        file: mat.file, resource: spec.name || '', archiveBody: mat.body
      });
    }
    const voices: any[] = [];
    const roleAudio: any[] = [];
    for (const spec of (role.voices || [])) {
      const mat = materialize(spec, role.id);
      if (!mat) continue;
      voices.push({ file: mat.file, label: spec.label || '角色语音', group: spec.group || '角色语音' });
      putById(roleAudio, {
        id: sha256(Buffer.from(role.id + ':voice:' + (spec.code || spec.url))), character: role.id,
        context: 'character', group: spec.group || '角色语音', label: spec.label || '角色语音',
        file: mat.file, resource: spec.name || '', scene: spec.code || '', archiveBody: mat.body
      });
    }

    const entry = baseRole(role);
    entry.icon = icon;
    entry.portraits = portraits.length ? portraits : existingArray(previousRole?.portraits);
    entry.cg = cg.length ? cg : existingArray(previousRole?.cg);
    entry.motions = existingArray(previousRole?.motions);
    entry.voices = voices.length ? voices : existingArray(previousRole?.voices);
    entry.collected = Boolean(role.id === 'main' || entry.portraits.length || entry.cg.length || entry.voices.length);
    entry.voiceSaved = entry.voices.length;
    entry.stories = [];
    entry.storyAvailable = Boolean(role.kind === 'story');
    for (const image of roleImages) putById(images, image);
    if (roleAudio.length) {
      audio = audio.filter(item => item.character !== role.id);
      audio.push(...roleAudio);
    } else if (!entry.voices.length) {
      audio = audio.filter(item => item.character !== role.id);
    }
    characters.push(entry);
  }

  const stats = {
    characters: characters.length,
    icons: characters.filter(character => character.icon).length,
    portraits: characters.reduce((sum, character) => sum + character.portraits.length, 0),
    cg: characters.reduce((sum, character) => sum + character.cg.length, 0),
    dynamicCg: 0,
    audio: audio.length,
    characterVoices: audio.filter(item => item.context === 'character').length,
    stories: stories.length,
    mainStoryEpisodes: mainMeta?.episodes || Number(stories.find(story => story.id === 'main')?.episodes) || 0,
    collected: characters.filter(character => character.collected).length,
    issues: issues.length
  };
  const index = {
    version: 1, game: 'miss-midnight', generated: new Date().toISOString(),
    characters, images, audio, skeletons: previous.skeletons || {}, stories, stats, issues
  };
  fs.mkdirSync(output, { recursive: true });
  writeAtomicFileSync(path.join(output, 'index.json'), JSON.stringify(index));
  progress({ state: 'ready', message: '午夜少女R 资源库已更新。', stats });
  return index;
}

if (require.main === module) {
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/miss-midnight');
  require('../../../app/projects.ts').withPackLock(root, () => extract(root)).then((index: any) => {
    console.log(JSON.stringify(index.stats));
  }).catch((error: any) => {
    console.error(error.stack);
    process.exitCode = 1;
  });
}

export { extract };
