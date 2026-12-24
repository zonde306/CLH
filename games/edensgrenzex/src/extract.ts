import fs from 'node:fs';
import path from 'node:path';
import { readCatalog, canonicalId, readChainsForRole, storyCategory, storyMetaFromSummary } from './catalog.ts';
import { readJson, writeJson } from './source.ts';
import { runPython } from './unity.ts';

const FACE_LABELS: Record<string, string> = {
  '1': '通常', '2': '笑顔', '3': '怒り', '4': '悲しみ', '5': '焦り',
  '6': '特殊 1', '7': '特殊 2', '8': '特殊 3', '9': '特殊 4', '10': '特殊 5'
};

function referenced(output: string, file: unknown) {
  return typeof file === 'string' && !file.includes('..') && fs.existsSync(path.join(output, file));
}

function existingArray(output: string, items: any[]) {
  return (Array.isArray(items) ? items : []).filter(item => item && referenced(output, item.file));
}

function readDirSafe(dir: string) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

async function exportLocalBundles(root: string, output: string, catalog: any, progress: (state: unknown) => void, issues: any[]) {
  const bundleDir = path.join(root, 'cache/bundles');
  const manifestFile = path.join(root, 'cache/export-manifest.json');
  const exportState = readJson(manifestFile, { items: {} });
  exportState.items = exportState.items || {};
  const bundleFiles = readDirSafe(bundleDir).filter(name => name.endsWith('.unityfs')).sort((a, b) => a.localeCompare(b));
  const catalogIds = new Set<string>((catalog.characters || []).map((c: any) => c.id));

  const dirty: Record<string, Array<{ file: string, slug: string, key: string }>> = { portrait: [], image: [], voice: [], bgm: [] };
  for (const name of bundleFiles) {
    const file = path.join(bundleDir, name);
    const slug = name.slice(0, -'.unityfs'.length);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { continue; }
    const prev = exportState.items[slug];
    let kind = '';
    let code = '';
    if (slug.startsWith('merc_pic_')) { kind = 'portrait'; code = slug.slice('merc_pic_'.length); }
    else if (slug.startsWith('bg_dialogbg_') || slug.startsWith('bg_battlebg_')) { kind = 'image'; code = slug.includes('bg_dialogbg_') ? slug.slice('bg_dialogbg_'.length) : slug.slice('bg_battlebg_'.length); }
    else if (slug.startsWith('voice_')) { kind = 'voice'; code = slug.slice('voice_'.length); }
    else if (slug.startsWith('bgm_')) { kind = 'bgm'; code = slug.slice('bgm_'.length); }
    if (!kind || !code) continue;
    const prevOutputs = prev?.outputs || [];
    const outputsIntact = prevOutputs.length > 0 && prevOutputs.every((rel: string) => referenced(output, rel));
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size && prev.kind === kind && outputsIntact) continue;
    dirty[kind].push({ file, slug, key: code });
  }

  const batches = async (items: any[], size: number, fn: (batch: any[]) => Promise<void>) => {
    for (let i = 0; i < items.length; i += size) {
      await fn(items.slice(i, i + size));
    }
  };

  const totalDirty = Object.values(dirty).reduce((sum, list) => sum + list.length, 0);
  let doneDirty = 0;
  const recordProgress = (phase: string) => {
    progress({ phase, targets: totalDirty, checked: doneDirty });
  };

  await batches(dirty.portrait, 16, async batch => {
    const items = batch.map(item => ({
      id: item.key,
      source: item.file,
      outputDir: path.join(output, catalogIds.has(item.key) ? 'images' : 'stage', item.key)
    }));
    const result = await runPython('unity_export.py', { command: 'portraits', items }, { timeoutMs: 15 * 60 * 1000 });
    for (const item of batch) {
      const res = (result?.items || []).find((r: any) => r.id === item.key);
      if (!res || res.error) {
        issues.push({ resource: item.key, error: res?.error || '立绘解包失败。' });
        continue;
      }
      const isChar = catalogIds.has(item.key);
      const relDir = `${isChar ? 'images' : 'stage'}/${item.key}`;
      const faces = Object.entries(res.faces || {}).map(([face, fname]) => ({ face, file: `${relDir}/${fname}` }));
      const outputs = [...faces.map(f => f.file), `${relDir}/${res.icon}`];
      const stat = fs.statSync(item.file);
      exportState.items[item.slug] = { kind: 'portrait', key: item.key, mtimeMs: stat.mtimeMs, size: stat.size, outputs, faces, icon: `${relDir}/${res.icon}` };
    }
    doneDirty += batch.length;
    recordProgress('portraits');
  });

  await batches(dirty.image, 48, async batch => {
    const items = batch.map(item => ({ id: item.key, source: item.file, name: item.key, outputDir: path.join(output, 'backgrounds') }));
    const result = await runPython('unity_export.py', { command: 'images', items }, { timeoutMs: 15 * 60 * 1000 });
    for (const item of batch) {
      const res = (result?.items || []).find((r: any) => r.id === item.key);
      if (!res || res.error || !res.file) {
        issues.push({ resource: item.key, error: res?.error || '背景/CG 解包失败。' });
        continue;
      }
      const relFile = `backgrounds/${res.file}`;
      const stat = fs.statSync(item.file);
      exportState.items[item.slug] = { kind: 'image', key: item.key, mtimeMs: stat.mtimeMs, size: stat.size, outputs: [relFile], width: res.width, height: res.height };
    }
    doneDirty += batch.length;
    recordProgress('images');
  });

  await batches([...dirty.voice.map(v => ({ ...v, sub: 'audio' })), ...dirty.bgm.map(v => ({ ...v, sub: 'bgm' }))], 12, async batch => {
    const items = batch.map(item => ({ id: item.key, source: item.file, outputDir: path.join(output, item.sub, item.key) }));
    const result = await runPython('unity_export.py', { command: 'audio', items }, { timeoutMs: 15 * 60 * 1000 });
    for (const item of batch) {
      const res = (result?.items || []).find((r: any) => r.id === item.key);
      if (!res || res.error) {
        issues.push({ resource: item.key, error: res?.error || '音频解包失败。' });
        continue;
      }
      const files = (res.files || []).map((f: any) => ({ name: f.name, file: `${item.sub}/${item.key}/${f.file}` }));
      const stat = fs.statSync(item.file);
      exportState.items[item.slug] = { kind: item.sub === 'bgm' ? 'bgm' : 'voice', key: item.key, mtimeMs: stat.mtimeMs, size: stat.size, outputs: files.map((f: any) => f.file), files };
    }
    doneDirty += batch.length;
    recordProgress('audio');
  });

  writeJson(manifestFile, exportState);

  // Rebuild lookup maps from the persisted export manifest and existing library files.
  const portraitsByCode = new Map<string, any[]>();
  const iconByCode = new Map<string, string>();
  const backgroundsByName = new Map<string, any>();
  const voiceMap = new Map<string, string>();
  const bgmMap = new Map<string, string>();

  for (const entry of Object.values<any>(exportState.items)) {
    if (!entry) continue;
    if (entry.kind === 'portrait') {
      const faces = (entry.faces || []).filter((f: any) => referenced(output, f.file));
      if (faces.length) portraitsByCode.set(entry.key, faces);
      if (entry.icon && referenced(output, entry.icon)) iconByCode.set(entry.key, entry.icon);
    } else if (entry.kind === 'image') {
      for (const rel of entry.outputs || []) {
        if (!referenced(output, rel)) continue;
        backgroundsByName.set(entry.key, { id: entry.key, file: rel, width: entry.width || 0, height: entry.height || 0 });
      }
    } else if (entry.kind === 'voice') {
      for (const f of entry.files || []) {
        if (!referenced(output, f.file)) continue;
        voiceMap.set(`${entry.key}/${f.name}`, f.file);
        voiceMap.set(`${entry.key}/${String(f.file).split('/').pop().replace(/\.[^.]+$/, '')}`, f.file);
      }
    } else if (entry.kind === 'bgm') {
      const valid = (entry.files || []).filter((f: any) => referenced(output, f.file));
      if (valid.length) {
        const exact = valid.find((f: any) => String(f.name).toLowerCase() === String(entry.key).toLowerCase());
        bgmMap.set(entry.key, (exact || valid[0]).file);
      }
    }
  }

  return { portraitsByCode, iconByCode, backgroundsByName, voiceMap, bgmMap, exportState };
}

function writeStoryFile(output: string, role: any, chain: any, voiceMap: Map<string, string>, bgmMap: Map<string, string>) {
  const steps = (chain.steps || []).map((source: any) => {
    const step: any = { speaker: source.speaker || '', text: source.text || '', stage: Array.isArray(source.stage) ? source.stage : [] };
    if (source.background) step.background = source.background;
    if (source.bgm) step.bgm = source.bgm;
    if (source.effect) step.effect = source.effect;
    if (source.voice && source.voicePack) {
      const pack = String(source.voicePack).toLowerCase();
      const clip = String(source.voice);
      const found = voiceMap.get(`${pack}/${clip}`) || voiceMap.get(`${pack}/${clip.toLowerCase()}`);
      step.voice = clip;
      if (found) step.voiceFile = found;
    }
    if (source.bgm) {
      const bgmFile = bgmMap.get(String(source.bgm).toLowerCase());
      if (bgmFile) step.bgmFile = bgmFile;
    }
    return step;
  });
  const payload = {
    id: chain.key,
    format: 'eg-story',
    formatVersion: 1,
    title: chain.title || chain.key,
    category: storyCategory(chain),
    categoryLabel: chain.categoryLabel,
    tags: chain.tags || [],
    character: role.id,
    cast: chain.cast || [],
    dialogue: chain.dialogue || 0,
    complete: chain.complete !== false,
    steps
  };
  writeJson(path.join(output, 'stories', `${chain.key}.json`), payload);
}

export async function extract(root: string, progress: (state: unknown) => void = () => {}, { roles, scope: _scope = 'all' }: any = {}) {
  const catalog = readCatalog(root);
  const output = path.join(root, 'library');
  fs.mkdirSync(output, { recursive: true });
  const previous = readJson(path.join(output, 'index.json'), {});
  const selectedRoles = Array.isArray(roles) && roles.length
    ? new Set<string>(roles.map(id => canonicalId(id)).filter((id): id is string => Boolean(id)))
    : null;
  const previousCharacters = new Map<string, any>((previous.characters || []).map((c: any) => [c.id, c]));
  const issues: any[] = (Array.isArray(previous.issues) ? previous.issues : []).filter((issue: any) => !selectedRoles || !issue.character || !selectedRoles.has(issue.character));

  const exported = await exportLocalBundles(root, output, catalog, progress, issues);

  const storyMetas: any[] = [];
  const roleVoices = new Map<string, any[]>();
  const roleStoryWritten = new Set<string>();

  for (const role of catalog.characters || []) {
    let chains: any[] | null = null;
    const loadChains = () => {
      if (!chains) chains = readChainsForRole(root, role.id);
      return chains;
    };

    if (selectedRoles?.has(role.id)) {
      const list = loadChains();
      for (const chain of list) {
        try {
          writeStoryFile(output, role, chain, exported.voiceMap, exported.bgmMap);
          roleStoryWritten.add(role.id);
        } catch (error: any) {
          issues.push({ character: role.id, resource: chain.key, error: error?.message || String(error) });
        }
      }
      const voiceEntries: any[] = [];
      for (const chain of list) {
        for (const [packRaw, clips] of Object.entries(chain.voiceRefs || {})) {
          const pack = String(packRaw).toLowerCase();
          for (const clip of clips as string[]) {
            const file = exported.voiceMap.get(`${pack}/${clip}`) || exported.voiceMap.get(`${pack}/${String(clip).toLowerCase()}`);
            if (!file || !referenced(output, file)) continue;
            if (!voiceEntries.some(item => item.file === file)) {
              voiceEntries.push({
                file,
                name: clip,
                label: `${chain.title || chain.key}`,
                group: chain.categoryLabel || chain.title || '剧情语音'
              });
            }
          }
        }
      }
      roleVoices.set(role.id, voiceEntries);
    }

    const itemByKey = new Map<string, any>((role.stories || []).map((s: any) => [s.key || s.id, s]));
    for (const item of role.stories || []) {
      const summary = itemByKey.get(item.key || item.id) || item;
      const rel = `stories/${summary.key || summary.id}.json`;
      const downloaded = referenced(output, rel);
      const meta: any = storyMetaFromSummary(role, { ...summary, key: summary.key || summary.id }, downloaded);
      meta.order = storyMetas.length;
      storyMetas.push(meta);
    }
  }

  const characters: any[] = [];
  const images: any[] = [];
  const stagePortraits: any[] = [];
  const allCodes = new Set<string>([...exported.portraitsByCode.keys()]);
  for (const dir of [...readDirSafe(path.join(output, 'images')), ...readDirSafe(path.join(output, 'stage'))]) {
    if (/^\d+$/.test(dir)) allCodes.add(dir);
  }

  for (const code of allCodes) {
    let portraits = exported.portraitsByCode.get(code) || [];
    let icon = exported.iconByCode.get(code) || '';
    if (!portraits.length && fs.existsSync(path.join(output, 'images', code))) {
      portraits = readDirSafe(path.join(output, 'images', code))
        .filter(name => /^face-\d+\.png$/.test(name))
        .map(name => ({ face: name.replace(/^face-|\.png$/g, ''), file: `images/${code}/${name}` }));
      if (!icon && fs.existsSync(path.join(output, 'images', code, 'icon.png'))) icon = `images/${code}/icon.png`;
    }
    portraits.sort((a, b) => Number(a.face) - Number(b.face));
    void icon;
    for (const p of portraits) stagePortraits.push({ code, face: String(p.face), file: p.file });
  }

  for (const role of catalog.characters || []) {
    const prev = previousCharacters.get(role.id) || {};
    const rawPortraits = exported.portraitsByCode.get(role.id) || [];
    const portraits = rawPortraits.length
      ? rawPortraits.map(p => ({ phase: `face-${p.face}`, label: FACE_LABELS[String(p.face)] || `表情 ${p.face}`, file: p.file, face: String(p.face) }))
      : existingArray(output, prev.portraits || []);
    const icon = portraits.length
      ? (exported.iconByCode.get(role.id) || (referenced(output, `images/${role.id}/icon.png`) ? `images/${role.id}/icon.png` : null))
      : (prev.icon && referenced(output, prev.icon) ? prev.icon : null);

    const cg = (role.cg || []).map((entry: any) => {
      const fromMap = exported.backgroundsByName.get(String(entry.name).toLowerCase());
      if (fromMap && referenced(output, fromMap.file)) return { file: fromMap.file, label: entry.label || 'CG' };
      const direct = `backgrounds/${String(entry.name).toLowerCase()}.jpg`;
      if (referenced(output, direct)) return { file: direct, label: entry.label || 'CG' };
      return null;
    }).filter(Boolean);

    const voices = roleVoices.get(role.id) || existingArray(output, prev.voices || []);
    const storyIds = (role.stories || []).map((s: any) => s.id);
    const storySavedCount = (role.stories || []).filter((s: any) => referenced(output, `stories/${s.key || s.id}.json`)).length;

    characters.push({
      id: role.id,
      name: role.name,
      nameAliases: role.nameAliases || [role.name, role.id],
      kind: role.kind || 'character',
      base: null,
      outfit: null,
      rarityId: null,
      rarityLabel: '',
      cv: role.cv || '',
      artists: role.artists || [],
      icon,
      portraits,
      cg,
      motions: [],
      voices,
      stories: storyIds,
      portraitTotal: role.portraitKey ? 1 : portraits.length,
      cgAvailable: (role.cg || []).length > 0 || cg.length > 0,
      voiceAvailable: voices.length > 0 || (role.stories || []).some((s: any) => s.category === 'memory' || s.category === 'skin-h' || role.kind === 'story'),
      storyAvailable: storyIds.length > 0,
      voiceSaved: voices.length,
      hasDynamicCg: false,
      collected: role.id === 'main' || portraits.length > 0 || cg.length > 0 || roleStoryWritten.has(role.id) || storySavedCount > 0,
      profile: role.introl || ''
    });
  }

  for (const character of characters) {
    for (const p of character.portraits) images.push({ id: `${character.id}-${p.phase}`, character: character.id, category: 'portrait', file: p.file, label: p.label });
    for (const [index, c] of character.cg.entries()) images.push({ id: `${character.id}-cg-${index}`, character: character.id, category: 'cg', file: c.file, label: c.label });
  }

  const backgrounds = [...exported.backgroundsByName.values()].sort((a: any, b: any) => a.id.localeCompare(b.id));
  const stats = {
    characters: characters.length,
    portraits: characters.reduce((sum, c) => sum + c.portraits.length, 0),
    cg: images.filter(i => i.category === 'cg').length,
    backgrounds: backgrounds.length,
    stories: storyMetas.length,
    storiesDownloaded: storyMetas.filter(s => s.downloaded).length
  };
  const library = {
    version: 1,
    game: 'edensgrenzex',
    generated: new Date().toISOString(),
    characters,
    images,
    backgrounds,
    stagePortraits,
    audio: [],
    skeletons: {},
    stories: storyMetas,
    stats,
    issues: issues.slice(0, 200)
  };
  writeJson(path.join(output, 'index.json'), library);
  return library;
}
