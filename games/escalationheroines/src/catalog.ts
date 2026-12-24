import path from 'node:path';
import {
  fetchManifest, ManifestData, readJson, writeJson, pad, parseStandToken, resolveCg,
  StandToken
} from './source.ts';
import { extractScriptBundles, readScriptBundle, scenarioBundles } from './scripts.ts';

export interface CatalogProgress {
  phase: string;
  targets?: number;
  checked?: number;
  [key: string]: unknown;
}

const SYNTHETIC = [
  { id: 'main', label: '主线剧情', category: '主线剧情' },
  { id: 'event', label: '活动剧情', category: '活动剧情' },
  { id: 'other', label: '其他剧情', category: '其他剧情' },
  { id: 'op', label: '开场剧情', category: '开场剧情' },
  { id: 'tutorial', label: '教程剧情', category: '教程剧情' }
];
const CATEGORY_LABELS: Record<string, string> = {
  char: '角色剧情', main: '主线剧情', event: '活动剧情', other: '其他剧情', op: '开场剧情', tutorial: '教程剧情'
};

export function catalogFile(root: string) { return path.join(root, 'metadata/catalog.json'); }
export function tryReadCatalog(root: string): any {
  return readJson(catalogFile(root), null);
}
export function readCatalog(root: string): any {
  const catalog = tryReadCatalog(root);
  if (!catalog?.characters?.length) throw new Error('escalationheroines 目录尚未建立，请先更新目录。');
  return catalog;
}

function parseStoryName(fileName: string) {
  const charMatch = /^adv_char_(\d+)_(\d+)$/.exec(fileName);
  if (charMatch) return { kind: 'char', group: Number(charMatch[1]), part: charMatch[2], role: String(Number(charMatch[1])) };
  const match = /^adv_(main|event|other|op|tutorial)_(\d+)_(.+)$/.exec(fileName);
  if (match) return { kind: match[1], group: Number(match[2]), part: match[3], role: match[1] };
  return { kind: 'other', group: 0, part: '0', role: 'other' };
}

function storyTitle(kind: string, group: number, part: string) {
  const numeric = Number(part);
  const label = Number.isFinite(numeric) ? `第${numeric + 1}话` : part;
  if (kind === 'char') return label;
  const prefix = SYNTHETIC.find(item => item.id === kind)?.label || '剧情';
  return `${prefix} ${group} · ${label}`;
}

function voiceClip(value: any) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function nameText(value: any) {
  return typeof value === 'string' ? value.trim() : '';
}

export async function syncCatalog(
  root: string,
  fetchResource: (url: string, options?: RequestInit) => Promise<Response>,
  onProgress: (progress: CatalogProgress) => void = () => {},
  options: { forceManifest?: boolean } = {}
) {
  onProgress({ phase: 'catalog', targets: 0, checked: 0 });
  const manifest = await fetchManifest(root, fetchResource, options.forceManifest);
  const bundles = scenarioBundles(manifest);
  onProgress({ phase: 'scripts', targets: bundles.length, checked: 0 });
  await extractScriptBundles(root, manifest, bundles, fetchResource, (done, total) => {
    onProgress({ phase: 'scripts', targets: total, checked: done });
  });
  const records: Array<{ bundle: string; scripts: Array<{ name: string; data: any }> }> = [];
  for (const bundle of bundles) {
    const record = readScriptBundle(root, bundle);
    if (!record) continue;
    const scripts = record.scripts.filter((script: any) => script && script.data && Array.isArray(script.data.Methods));
    if (scripts.length) records.push({ bundle, scripts });
  }
  const catalog = buildCatalog(manifest, records);
  writeJson(catalogFile(root), catalog);
  onProgress({ phase: 'catalog', targets: catalog.characters.length, checked: catalog.characters.length, catalog: true });
  return catalog;
}

export function buildCatalog(manifest: ManifestData, records: Array<{ bundle: string; scripts: Array<{ name: string; data: any }> }>) {
  const nameCounts = new Map<string, Map<string, number>>();
  const roleAgg = new Map<string, {
    kind: string;
    standTokens: Set<string>;
    cgTokens: Set<string>;
    voices: Map<string, { clip: string; source: string }>;
    storyIds: string[];
  }>();
  const ensureRole = (role: string, kind: string) => {
    let item = roleAgg.get(role);
    if (!item) {
      item = { kind, standTokens: new Set(), cgTokens: new Set(), voices: new Map(), storyIds: [] };
      roleAgg.set(role, item);
    }
    return item;
  };
  const addName = (token: StandToken, groupId: any) => {
    const name = nameText(groupId);
    if (!name) return;
    const counts = nameCounts.get(token.rawId) || new Map<string, number>();
    counts.set(name, (counts.get(name) || 0) + 1);
    nameCounts.set(token.rawId, counts);
  };

  const stories: any[] = [];
  let order = 0;
  for (const record of records) {
    for (const entry of record.scripts) {
      const data = entry.data;
      const fileName = String(entry.name || data.FileName || '');
      if (!fileName) continue;
      const parsed = parseStoryName(fileName);
      const role = ensureRole(parsed.role, parsed.kind);
      const methods: any[] = Array.isArray(data.Methods) ? data.Methods : [];
      const voiceRefs = new Map<string, { clip: string; source: string }>();
      const cgTokens = new Set<string>();
      const standTokens = new Set<string>();
      const cast = new Set<string>();
      let dialogue = 0;
      const addVoice = (value: any) => {
        const clip = voiceClip(value);
        if (!clip) return;
        voiceRefs.set(clip, { clip, source: fileName });
        role.voices.set(clip, { clip, source: fileName });
      };
      const addCg = (value: any) => {
        const token = String(value || '').trim();
        if (!token) return;
        cgTokens.add(token);
        role.cgTokens.add(token);
      };
      const addStand = (tokenText: any, groupId: any) => {
        const token = parseStandToken(String(tokenText || ''));
        if (!token) return;
        standTokens.add(token.token);
        role.standTokens.add(token.token);
        addName(token, groupId);
        const group = nameText(groupId);
        if (group) cast.add(group);
      };
      for (const method of methods) {
        if (!method || typeof method !== 'object') continue;
        const kind = String(method.Method || '');
        if (kind === 'ShowMessageWindow') {
          const name = nameText(method.Name);
          const name2 = nameText(method.Name2);
          if (name) cast.add(name);
          if (name2) cast.add(name2);
          const voice = voiceClip(method.Voice);
          if (voice) addVoice(voice);
        } else if (kind === 'ShowMessage') {
          dialogue++;
        } else if (kind === 'VOICE' || kind === 'PlayVoice') {
          addVoice(method.Voice);
        } else if (kind === 'ShowEventCg') {
          addCg(method.EventImage);
        } else if (kind === 'ShowStand' || kind === 'ShowStandAndSit') {
          addStand(method.StandImage, method.GroupId);
        } else if (kind === 'PlayMusic' || kind === 'PlaySound' || kind === 'PlayLoopSound') {
          // Not needed in catalog; story collection resolves these from the script.
        }
      }
      for (const token of Array.isArray(data.EventImages) ? data.EventImages : []) addCg(token);
      for (const tokenText of Array.isArray(data.StandImages) ? data.StandImages : []) {
        const token = parseStandToken(String(tokenText || ''));
        if (!token) continue;
        standTokens.add(token.token);
        role.standTokens.add(token.token);
      }
      for (const clip of Array.isArray(data.Voices) ? data.Voices : []) addVoice(clip);
      const category = CATEGORY_LABELS[parsed.kind] || '其他剧情';
      const title = storyTitle(parsed.kind, parsed.group, parsed.part);
      const storyId = fileName;
      role.storyIds.push(storyId);
      stories.push({
        id: storyId, path: storyId, kind: parsed.kind, role: parsed.role, character: parsed.role,
        title, storyTitle: title, chapter: `adv_${parsed.kind}_${parsed.group}`,
        category, categoryLabel: category, order: ++order,
        file: `stories/${storyId}.json`, format: 'escalationheroines-story',
        sourceBundle: record.bundle, fileName,
        dialogue, episodes: 1, parts: 1,
        voiceTotal: voiceRefs.size, voiceSaved: 0,
        cast: [...cast].sort((a, b) => a.localeCompare(b, 'ja')),
        tags: [category], adult: false, downloaded: false, complete: false
      });
    }
  }
  stories.sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));

  const iconIds = new Set<string>();
  for (const bundle of manifest.byName.keys()) {
    const match = /^bundle_miniicons_character_mini_(\d{5})$/.exec(bundle);
    if (match) iconIds.add(String(Number(match[1])));
  }
  const scriptCharIds = new Set<string>();
  for (const role of roleAgg.keys()) if (/^\d+$/.test(role)) scriptCharIds.add(role);
  const characterIds = [...new Set([...iconIds, ...scriptCharIds])].sort((a, b) => Number(a) - Number(b));

  const standBundlesByChar = new Map<string, any[]>();
  for (const bundle of manifest.byName.keys()) {
    const match = /^bundle_standimage_stand_([^_]+)_([0-9a-fA-F]+)$/.exec(bundle);
    if (!match || !/^\d+$/.test(match[1])) continue;
    const key = String(Number(match[1]));
    const list = standBundlesByChar.get(key) || [];
    list.push({
      id: `stand_${match[1]}_${match[2].toLowerCase()}`,
      label: bestName(match[1], nameCounts) || match[1],
      phase: 'base',
      key: bundle,
      rawId: match[1],
      bodyLower: match[2].toLowerCase(),
      file: `portraits/${match[1]}_${match[2].toLowerCase()}.png`
    });
    standBundlesByChar.set(key, list);
  }
  for (const list of standBundlesByChar.values()) {
    list.sort((a, b) => a.rawId.localeCompare(b.rawId, undefined, { numeric: true }) || a.bodyLower.localeCompare(b.bodyLower));
  }

  const characters: any[] = [];
  for (const id of characterIds) {
    const role = roleAgg.get(id);
    const aliasNames = new Set<string>();
    for (const [rawId, counts] of nameCounts) {
      if (/^\d+$/.test(rawId) && String(Number(rawId)) === id) {
        for (const name of counts.keys()) aliasNames.add(name);
      }
    }
    const name = bestName(id, nameCounts) || [...aliasNames][0] || `角色 ${id}`;
    aliasNames.add(name);
    const iconKey = `bundle_miniicons_character_mini_${pad(id, 5)}`;
    const icon = manifest.byName.has(iconKey)
      ? { key: iconKey, object: `character_mini_${pad(id, 5)}`, file: `icons/${id}.png` }
      : null;
    const portraits = (standBundlesByChar.get(id) || []).map((item, index) => ({ ...item, phase: `portrait-${index}` }));
    const cg = [...new Set(role?.cgTokens || [])].map(token => resolveCg(manifest, token)).filter(Boolean)
      .map(ref => ({ id: ref!.token, label: ref!.label, token: ref!.token, file: ref!.file, key: ref!.key, object: ref!.object }));
    const voices = [...(role?.voices?.values() || [])].sort((a, b) => a.clip.localeCompare(b.clip, undefined, { numeric: true }))
      .map(item => ({ id: item.clip, label: item.clip, kind: 'library', group: '剧情语音', file: `voice/${item.clip}.m4a`, source: item.source }));
    const owned = role?.storyIds || [];
    characters.push({
      id, name, nameAliases: [...aliasNames].sort((a, b) => a.localeCompare(b, 'ja')),
      kind: 'character', kindLabel: '角色', rarityId: null, rarityLabel: '',
      resourceId: pad(id, 5), crownName: '', words: '', comment: '',
      icon, portraits, cg, voices,
      stories: owned, storyIds: owned,
      motions: [], faces: [], faceLayout: null, hasDynamicCg: false,
      collected: false, portraitTotal: portraits.length,
      storyAvailable: owned.length > 0, voiceAvailable: voices.length > 0, cgAvailable: cg.length > 0
    });
  }

  for (const synthetic of SYNTHETIC) {
    const role = roleAgg.get(synthetic.id);
    if (!role?.storyIds?.length) continue;
    const owned = role.storyIds;
    const cg = [...role.cgTokens].map(token => resolveCg(manifest, token)).filter(Boolean)
      .map(ref => ({ id: ref!.token, label: ref!.label, token: ref!.token, file: ref!.file, key: ref!.key, object: ref!.object }));
    const voices = [...role.voices.values()].sort((a, b) => a.clip.localeCompare(b.clip, undefined, { numeric: true }))
      .map(item => ({ id: item.clip, label: item.clip, kind: 'library', group: '剧情语音', file: `voice/${item.clip}.m4a`, source: item.source }));
    characters.push({
      id: synthetic.id, name: synthetic.label, nameAliases: [synthetic.label, synthetic.id],
      kind: 'story', kindLabel: '剧情', rarityId: null, rarityLabel: '',
      resourceId: synthetic.id, crownName: '', words: '', comment: '',
      icon: null, portraits: [], cg, voices,
      stories: owned, storyIds: owned,
      motions: [], faces: [], faceLayout: null, hasDynamicCg: false,
      collected: false, portraitTotal: 0,
      storyAvailable: true, voiceAvailable: voices.length > 0, cgAvailable: cg.length > 0
    });
  }

  const uniqueCgs = new Map<string, any>();
  for (const character of characters) {
    for (const item of character.cg || []) if (!uniqueCgs.has(item.token)) uniqueCgs.set(item.token, item);
  }
  const uniqueVoices = new Set<string>();
  for (const character of characters) for (const item of character.voices || []) uniqueVoices.add(item.id);
  return {
    format: 'escalationheroines-catalog', formatVersion: 1,
    version: manifest.version, generated: new Date().toISOString(),
    manifest: manifest.version,
    characters, stories,
    cgs: [...uniqueCgs.values()].map(item => ({ ...item })),
    stats: {
      characters: characters.length,
      stories: stories.length,
      cgs: uniqueCgs.size,
      voices: uniqueVoices.size,
      scenarioBundles: manifest.entries.length
    }
  };
}

function bestName(rawId: string, nameCounts: Map<string, Map<string, number>>) {
  const counts = nameCounts.get(rawId);
  if (!counts?.size) return '';
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}
