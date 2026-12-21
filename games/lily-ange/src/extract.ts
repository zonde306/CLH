import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../../../app/pack.ts';
import { Resources, readJson, writeJson } from './resources.ts';
import { readCatalog } from './catalog.ts';
import { runUnity } from './unity.ts';
import { programFromScripts, scriptAssetId, scriptNamesFromLines } from './story.ts';

export const hasFile = (root: string, file: string) => typeof file === 'string' && !file.includes('..') && fs.existsSync(path.join(root, 'library', file));
export function readExports(root: string) { return readJson(path.join(root, 'metadata/exports.json'), {}); }
export function selectScopes(root: string, roles: string[], scope: string) {
  const file = path.join(root, 'state/selection.json'), data = readJson(file, {});
  for (const id of roles) data[id] = [...new Set([...(data[id] || []), scope])]; writeJson(file, data);
}
export function roleAssetIds(role: any, scope: string) {
  const ids: string[] = [];
  if (role.iconAsset) ids.push(role.iconAsset);
  if (['all', 'portraits'].includes(scope)) ids.push(...(role.portraitAssets || []).map((p: any) => p.asset));
  if (['all', 'cg', 'motions'].includes(scope)) ids.push(...(role.cgAssets || []).map((c: any) => c.asset));
  if (['all', 'voices'].includes(scope)) ids.push(...(role.voiceAssets || []).map((v: any) => v.asset));
  if (['all', 'stories'].includes(scope)) ids.push(...(role.stories || []).map((s: any) => s.scriptAsset));
  return ids.filter(Boolean);
}
export async function exportAssets(root: string, ids: string[], resources: Resources, catalog = readCatalog(root)) {
  const saved = readExports(root), requests: any[] = [], issues: any[] = []; let metadataChanged = false;
  for (const id of new Set(ids)) {
    const asset = catalog.assets[id]; if (!asset) continue;
    const files = asset.bundles.map((b: string) => resources.file(b)); if (!files.length || files.some((f: string | null) => !f)) continue;
    const prefix = asset.kind === 'image' ? 'sprite-canvas-v2\n' : asset.kind === 'script' ? 'naninovel-script-v1\n' : 'audio-v1\n';
    const fingerprint = sha256(Buffer.from(prefix + id + '\n' + files.join('\n'))).slice(0, 24);
    const previous = saved[id], products = [previous?.image?.file || previous?.audio?.file || previous?.script].filter(Boolean);
    if (previous?.fingerprint === fingerprint && products.every((f: string) => hasFile(root, f))) continue;
    requests.push({ ...asset, files, fingerprint });
  }
  requests.sort((a, b) => a.files.join().localeCompare(b.files.join()));
  if (requests.length) {
    const results = await runUnity({ command: 'export', requests, output: path.join(root, 'library') });
    for (const result of results) {
      const request = requests.find(r => r.id === result.id);
      if (result.error) { issues.push({ asset: result.id, error: result.error }); continue; }
      if (!request) continue;
      try {
        const product = result.image?.file || result.audio?.file || result.script;
        if (!product || !hasFile(root, product)) throw new Error('导出文件缺失。');
        saved[result.id] = { ...result, fingerprint: request.fingerprint };
      } catch (error) { issues.push({ asset: result.id, error: error.message }); }
    }
    metadataChanged = true;
  }
  if (metadataChanged) writeJson(path.join(root, 'metadata/exports.json'), saved);
  return { saved, issues };
}
function linesFromScriptFile(root: string, file: string) {
  const data = readJson(path.join(root, 'library', file));
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.lines) ? data.lines : [];
}
export async function exportScriptClosure(root: string, startNames: string[], resources: Resources, catalog: any, saved: any, issues: any[]) {
  const linesByScript = new Map<string, any[]>(), processed = new Set<string>();
  let queue = [...new Set(startNames.filter(Boolean))];
  while (queue.length) {
    const names = [...new Set(queue.filter(name => !processed.has(name)))]; queue = [];
    if (!names.length) break;
    const ids: string[] = [];
    for (const name of names) {
      processed.add(name);
      const id = scriptAssetId(catalog, name);
      if (!id) { issues.push({ asset: 'script:' + name, error: '剧情脚本不存在。' }); continue; }
      ids.push(id);
    }
    const result = await exportAssets(root, ids, resources, catalog);
    issues.push(...result.issues);
    Object.assign(saved, result.saved);
    for (const name of names) {
      const id = scriptAssetId(catalog, name); if (!id) continue;
      const file = saved[id]?.script;
      if (!file || !hasFile(root, file)) { issues.push({ asset: 'script:' + name, error: '剧情脚本未导出，请下载剧情资源。' }); continue; }
      const lines = linesFromScriptFile(root, file);
      linesByScript.set(name, lines);
      for (const ref of scriptNamesFromLines(lines)) if (!processed.has(ref) && !queue.includes(ref)) queue.push(ref);
    }
  }
  return linesByScript;
}
function reachableScripts(start: string, linesByScript: Map<string, any[]>) {
  const result: Record<string, any[]> = {}, seen = new Set<string>(), queue = [start];
  while (queue.length) {
    const name = queue.shift()!; if (seen.has(name)) continue; seen.add(name);
    const lines = linesByScript.get(name); if (!lines) continue;
    result[name] = lines;
    for (const ref of scriptNamesFromLines(lines)) if (!seen.has(ref)) queue.push(ref);
  }
  return result;
}

export async function extract(root: string, progress = (_state: any) => {}, { resources = new Resources(root) } = {}) {
  const catalog = readCatalog(root), selection = readJson(path.join(root, 'state/selection.json'), {});
  const ids = catalog.characters.map((c: any) => c.iconAsset).filter(Boolean);
  for (const role of catalog.characters) for (const scope of selection[role.id] || []) ids.push(...roleAssetIds(role, scope));
  let { saved, issues } = await exportAssets(root, ids, resources, catalog);

  const storyDefs: any[] = [];
  for (const role of catalog.characters) {
    const scopes = selection[role.id] || []; if (!scopes.some((s: string) => ['all', 'stories'].includes(s))) continue;
    for (const story of role.stories || []) if (story.scriptAsset) storyDefs.push({ roleId: role.id, story });
  }
  const allStartNames = storyDefs.map(d => d.story.scriptName);
  const linesByScript = allStartNames.length ? await exportScriptClosure(root, allStartNames, resources, catalog, saved, issues) : new Map<string, any[]>();

  const programs = storyDefs.map(def => {
    const scripts = reachableScripts(def.story.scriptName, linesByScript);
    return { ...def, scripts, program: programFromScripts(scripts, catalog, def.story.scriptName) };
  });
  const mediaIds = programs.flatMap(p => p.program.resources);
  const extras = await exportAssets(root, mediaIds, resources, catalog);
  saved = extras.saved; issues.push(...extras.issues);

  const audio: any[] = [], stories: any[] = [];
  const exported = (id: string) => saved[id]?.image || saved[id]?.audio;
  for (const item of programs) {
    const { story, roleId, scripts, program } = item;
    const media: Record<string, { file: string; width?: number; height?: number }> = {}, missing = [...program.unresolved];
    for (const assetId of program.resources) {
      const file = exported(assetId);
      if (file && hasFile(root, file.file)) media[assetId] = { file: file.file, width: file.width, height: file.height };
      else missing.push(assetId);
    }
    const id = story.id, file = `stories/${id}.json`, script = `stories/${id}.source.json`;
    writeJson(path.join(root, 'library', file), { ...program, media });
    writeJson(path.join(root, 'library', script), { start: story.scriptName, scripts });
    stories.push({ id, character: roleId, title: story.title || ('剧情 ' + id), file, script, scriptFormat: 'json', segments: 1, expectedSegments: 1,
      complete: !missing.length, missingAssets: missing.length, unsupported: program.unsupported });
  }
  const characters = catalog.characters.map((role: any) => {
    const scopes = selection[role.id] || [], wanted = (scope: string) => scopes.includes('all') || scopes.includes(scope);
    const portraits: any[] = [], cg: any[] = [];
    if (wanted('portraits')) for (const p of role.portraitAssets || []) {
      const image = saved[p.asset]?.image; if (!image || !hasFile(root, image.file)) continue;
      portraits.push({ phase: p.phase, label: p.label, file: image.file });
    }
    if (wanted('cg') || wanted('motions')) for (const c of role.cgAssets || []) {
      const image = saved[c.asset]?.image; if (image && hasFile(root, image.file)) cg.push({ file: image.file, label: c.label });
    }
    if (wanted('voices')) for (const v of role.voiceAssets || []) {
      const item = saved[v.asset]?.audio; if (item && hasFile(root, item.file)) audio.push({ ...item, character: role.id, context: 'character', category: 'character-voice', group: v.group || '角色语音', label: v.label });
    }
    const voiceSaved = audio.filter(a => a.character === role.id).length, chapters = stories.filter(s => s.character === role.id);
    const icon = saved[role.iconAsset]?.image?.file;
    return { id: role.id, name: role.name, nameAliases: role.nameAliases || [], rarityId: role.rarityId ?? null, rarityLabel: role.rarityLabel || '',
      hasDynamicCg: false, cgAvailable: !!role.cgAvailable, voiceAvailable: !!role.voiceAvailable, storyAvailable: !!role.storyAvailable,
      icon: hasFile(root, icon) ? icon : null, portraits, cg, stories: chapters, voiceSaved,
      collected: !!(portraits.length || voiceSaved || chapters.length || cg.length) };
  });
  const index = { version: 1, game: 'lily-ange', characters, skeletons: [], audio, stories, images: [], issues, storyUi: null,
    stats: { characters: characters.length, icons: characters.filter((c: any) => c.icon).length, portraits: characters.reduce((n: number, c: any) => n + c.portraits.length, 0),
      cg: characters.reduce((n: number, c: any) => n + c.cg.length, 0), audio: audio.length, characterVoices: audio.length, stories: stories.length,
      collected: characters.filter((c: any) => c.collected).length, issues: issues.length } };
  writeJson(path.join(root, 'library/index.json'), index); progress({ state: 'ready', stats: index.stats }); return index;
}
if (require.main === module) extract(process.env.RESOURCE_PROJECT_DIR || path.resolve(__dirname, '../../../parsed-data/lily-ange')).then(index => console.log(JSON.stringify(index.stats))).catch(error => { console.error(error.message); process.exitCode = 1; });
