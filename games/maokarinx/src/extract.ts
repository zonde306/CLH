import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readCatalog } from './catalog.ts';
import { readJson, safeName, writeJson } from './source.ts';

function has(root: string, rel: string) {
  return Boolean(rel) && fs.existsSync(path.join(root, 'library', rel));
}

function listFiles(dir: string, exts = /\.(ogg|wav|m4a|mp3)$/i) {
  if (!fs.existsSync(dir)) return [] as string[];
  const result: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (exts.test(entry.name)) result.push(full);
    }
  };
  walk(dir);
  return result;
}

function labelOf(file: string) {
  return path.basename(file).replace(/\.[^.]+$/, '');
}

function scanVoices(root: string, relDir: string, groupPrefix: string) {
  const base = path.join(root, 'library', relDir);
  return listFiles(base).map(file => {
    const rel = path.relative(base, file).split(path.sep).join('/');
    const sub = path.dirname(rel) === '.' ? '' : path.dirname(rel);
    const label = labelOf(file);
    return {
      id: `${groupPrefix}:${rel}`,
      label,
      group: sub ? `${groupPrefix} · ${sub}` : groupPrefix,
      file: `${relDir}/${rel}`
    };
  }).sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
}

export async function extract(root: string, progress: (state: any) => void = () => {}, { roles }: any = {}) {
  const catalog = readCatalog(root);
  const output = path.join(root, 'library');
  const selected = Array.isArray(roles) && roles.length ? new Set<string>(roles) : null;
  const issues: any[] = [];
  progress({ phase: 'index', message: '正在整理 maokarinx 内容库…' });

  const cgs: any[] = [];
  for (const cg of catalog.cgs || []) {
    const file = `cgs/${safeName(cg.id)}.png`;
    if (!has(root, file)) continue;
    cgs.push({ id: cg.id, label: cg.label || cg.id, file, character: cg.character || '' });
  }
  const cgById = new Map(cgs.map(cg => [cg.id, cg]));

  const backgrounds: any[] = [];
  for (const bg of Object.values(catalog.backgrounds || {}) as any[]) {
    const file = `backgrounds/${safeName(bg.filename)}.png`;
    if (!has(root, file)) continue;
    backgrounds.push({ id: bg.id, label: bg.id, name: bg.filename, file });
  }

  const audio: any[] = [];
  for (const [group, dir] of [['BGM', 'audio/bgm'], ['SE', 'audio/se']] as const) {
    for (const file of listFiles(path.join(output, dir))) {
      const rel = `${dir}/${path.basename(file)}`;
      const label = labelOf(file);
      audio.push({ id: `${group.toLowerCase()}:${label}`, label, title: label, group, file: rel });
    }
  }
  audio.sort((a, b) => String(a.group).localeCompare(String(b.group)) || a.label.localeCompare(b.label, 'en', { numeric: true }));

  const skeletons: any[] = [];
  const spineRoot = path.join(output, 'spine');
  if (fs.existsSync(spineRoot)) {
    for (const entry of fs.readdirSync(spineRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(spineRoot, entry.name);
      const skeletonFile = path.join(dir, 'skeleton.json');
      if (!fs.existsSync(skeletonFile)) continue;
      const model = readJson(path.join(dir, 'model.json'), null) || {};
      const fallbackName = entry.name.includes('__') ? entry.name.split('__').pop()! : entry.name;
      const fallbackStory = entry.name.includes('__') ? entry.name.split('__')[0] : '';
      let animations = Array.isArray(model.animations) ? model.animations : [];
      let version = typeof model.version === 'string' ? model.version : '';
      if (!animations.length || !version) {
        try {
          const skeleton = readJson(skeletonFile, null);
          animations = animations.length ? animations : Object.keys(skeleton?.animations || {});
          version = version || String(skeleton?.skeleton?.spine || '');
        } catch { /* ignore invalid skeleton metadata */ }
      }
      const characters = [...new Set([model.character, ...(Array.isArray(model.characters) ? model.characters : [])].filter(Boolean))];
      skeletons.push({
        id: model.id || `${fallbackStory || 'spine'}:${model.name || fallbackName}`,
        label: model.name || fallbackName,
        name: model.name || fallbackName,
        storyId: model.storyId || fallbackStory,
        character: model.character || '',
        characters,
        kind: model.kind || 'cg',
        file: `spine/${entry.name}/skeleton.json`,
        animations,
        version,
        fit: model.fit || 'bounds',
        defaultAnimation: model.defaultAnimation || animations[0] || 'animation01'
      });
    }
  }
  const motionsByStory = new Map<string, string[]>();
  for (const model of skeletons) {
    if (!model.storyId) continue;
    const list = motionsByStory.get(model.storyId) || [];
    list.push(model.id);
    motionsByStory.set(model.storyId, list);
  }
  const motionsByRole = new Map<string, any[]>();
  for (const model of skeletons) {
    const owners = new Set<string>([model.character, ...(model.characters || [])].filter(Boolean));
    for (const owner of owners) {
      const list = motionsByRole.get(owner) || [];
      list.push(model);
      motionsByRole.set(owner, list);
    }
  }

  const storyEntries: any[] = [];
  for (const story of catalog.stories || []) {
    const file = `stories/${safeName(story.id)}.json`;
    const downloaded = has(root, file);
    const data = downloaded ? readJson(path.join(output, file), null) : null;
    const steps = Array.isArray(data?.steps) ? data.steps : [];
    const voiceTotal = steps.filter((step: any) => step.voice).length;
    const voiceSaved = steps.filter((step: any) => step.voiceFile).length;
    storyEntries.push({
      id: story.id,
      path: story.path,
      title: data?.title || story.title || story.id,
      chapter: data?.chapter || story.chapter || '',
      category: story.category,
      categoryLabel: story.categoryLabel,
      role: story.role,
      character: story.role,
      file,
      format: 'maokarinx-story',
      downloaded,
      complete: downloaded && (voiceTotal === 0 || voiceSaved === voiceTotal),
      hasDynamicCg: Boolean(story.hasDynamicCg),
      motions: motionsByStory.get(story.id) || [],
      adult: false,
      dialogue: data?.dialogue || steps.filter((step: any) => step.text).length,
      episodes: 1,
      voiceTotal,
      voiceSaved,
      cast: data?.cast || story.characters || [],
      tags: [story.categoryLabel, data?.chapter || story.chapter].filter(Boolean),
      order: data?.order || story.order || story.path || story.id
    });
  }
  storyEntries.sort((a, b) => String(a.order).localeCompare(String(b.order), 'en', { numeric: true }));
  const storiesByRole = new Map<string, string[]>();
  for (const story of storyEntries) {
    const list = storiesByRole.get(story.role) || [];
    list.push(story.id);
    storiesByRole.set(story.role, list);
  }

  const characters: any[] = [];
  for (const role of catalog.characters || []) {
    if (selected && !selected.has(role.id)) continue;
    const base: any = {
      id: role.id,
      name: role.name,
      nameAliases: role.nameAliases || [role.name],
      kind: role.kind || 'character',
      slug: role.slug || '',
      icon: '',
      portraits: [],
      cg: [],
      motions: motionsByRole.get(role.id) || [],
      voices: [],
      stories: [],
      storyIds: [],
      collected: false,
      voiceAvailable: false,
      storyAvailable: false,
      cgAvailable: false,
      hasDynamicCg: role.id !== 'audio' && (Boolean(role.hasDynamicCg) || (motionsByRole.get(role.id) || []).length > 0),
      rarityId: null,
      rarityLabel: ''
    };
    if (role.kind === 'character') {
      const iconFile = `images/${role.id}/icon.png`;
      if (has(root, iconFile)) base.icon = iconFile;
      const portraits: any[] = [];
      const spec: Array<[string, string]> = [
        ['illust', '立ち絵'],
        ['cutin', 'カットイン'],
        ['icon', 'アイコン']
      ];
      for (const [name, label] of spec) {
        const file = `images/${role.id}/${name}.png`;
        if (has(root, file)) portraits.push({ phase: name, label, file });
      }
      base.portraits = portraits;
      base.cg = (role.cgs || []).map((cg: any) => cgById.get(cg.id)).filter(Boolean);
      base.voices = scanVoices(root, `audio/voice/${role.id}`, role.name);
      base.cgAvailable = (role.cgs || []).length > 0;
      base.voiceAvailable = (role.voices || []).length > 0;
      base.storyAvailable = (role.stories || []).length > 0;
    } else if (role.id === 'audio') {
      base.voices = [
        ...scanVoices(root, 'audio/bgm', 'BGM'),
        ...scanVoices(root, 'audio/se', 'SE')
      ].sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label, 'en', { numeric: true }));
      base.voiceAvailable = base.voices.length > 0;
    } else if (role.kind === 'story') {
      base.storyAvailable = true;
      base.cgAvailable = true;
      base.voices = [];
      // Expose BGM/SE on the audio role only; story voices are played in the reader.
    }
    const ids = role.kind === 'character'
      ? [...new Set([...(role.stories || []), ...(storiesByRole.get(role.id) || [])])]
      : [...new Set([...(role.stories || []), ...(storiesByRole.get(role.id) || [])])];
    base.storyIds = ids;
    base.stories = ids;
    base.collected = Boolean(base.icon || base.portraits.length || base.cg.length || base.motions.length || base.voices.length || ids.some((id: string) => has(root, `stories/${safeName(id)}.json`)));
    characters.push(base);
  }

  const images: any[] = [];
  for (const character of characters) {
    if (character.icon) {
      images.push({
        id: createHash('sha256').update(`icon:${character.id}:${character.icon}`).digest('hex').slice(0, 24),
        character: character.id, category: 'icon', file: character.icon, resource: character.id
      });
    }
    for (const portrait of character.portraits || []) {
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
    collected: characters.filter(character => character.collected).length,
    icons: characters.filter(character => character.icon).length,
    portraits: characters.reduce((sum, character) => sum + character.portraits.length, 0),
    stories: storyEntries.length,
    savedStories: storyEntries.filter(story => story.downloaded).length,
    voices: characters.reduce((sum, character) => sum + character.voices.length, 0),
    cg: cgs.length,
    cgs: cgs.length,
    backgrounds: backgrounds.length,
    audio: audio.length,
    dynamicCg: skeletons.length,
    dynamicStories: storyEntries.filter(story => story.hasDynamicCg).length
  };
  const index = {
    format: 'maokarinx-library',
    formatVersion: 1,
    generated: new Date().toISOString(),
    version: catalog.version || '',
    stats,
    characters,
    stories: storyEntries,
    backgrounds,
    cgs,
    cg: cgs,
    audio,
    images,
    skeletons,
    issues
  };
  writeJson(path.join(output, 'index.json'), index);
  return { stats, issues, library: index };
}

if (require.main === module) {
  const root = process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/maokarinx');
  require('../../../app/projects.ts').withPackLock(root, () => extract(root)).then((result: any) => {
    console.log(JSON.stringify(result.stats));
  }).catch((error: any) => {
    console.error(error.stack);
    process.exitCode = 1;
  });
}
