import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { parseAddressables } from './addressables.ts';
import { Resources, CATALOG_URL, readJson, writeJson, validBundle } from './resources.ts';

export function readCatalog(root: string) {
  return readJson(path.join(root, 'metadata/catalog.json'), { version: 2, game: 'lily-ange', characters: [], assets: {}, aliases: {}, scripts: {} });
}
export function bundleNames(locations: any[], entry: any) {
  const result = new Set<string>(), visiting = new Set<number>();
  function visit(id: number, depth = 0) {
    const item = locations[id]; if (!item || depth > 64 || visiting.has(id)) throw new Error('资源目录依赖无效。');
    const name = item.internalId.replace(/^(?:\{UnityEngine\.AddressableAssets\.Addressables\.RuntimePath\}\/|DefineResourcesURLAddressable\/)/, '');
    if (validBundle(name)) { result.add(name); return; }
    visiting.add(id); item.dependencies.forEach((n: number) => visit(n, depth + 1)); visiting.delete(id);
  }
  entry.dependencies.forEach((id: number) => visit(id)); return [...result];
}
const scriptInternalId = (name: string) => `Assets/Naninovel/Scripts/${name}.nani`;

export function catalogFromEntries(entries: any[], characterIndex: any, storyIndex: any) {
  const assets: Record<string, { id: string; kind: string; internalId: string; type: string; bundles: string[]; keys: string[] }> = {}, aliases: Record<string, string> = {}, scripts: Record<string, string> = {};
  for (const item of entries) {
    let kind = '';
    if (item.type === 'Naninovel.Script' && /^Assets\/Naninovel\/Scripts\/[^/]+\.nani$/.test(item.internalId)) kind = 'script';
    else if (item.type === 'UnityEngine.Sprite' && /^Assets\/Naninovel\/(?:Backgrounds\/MainBackground|Characters|CharacterAvatars)\//.test(item.internalId)) kind = 'image';
    else if (item.type === 'UnityEngine.AudioClip' && /^Assets\/Naninovel\/(?:Audio|Voice)\//.test(item.internalId)) kind = 'audio';
    if (!kind) continue;
    const bundles = bundleNames(entries, item);
    if (!bundles.length) continue;
    assets[item.internalId] = { id: item.internalId, internalId: item.internalId, type: item.type, kind, bundles, keys: item.keys || [] };
    for (const key of item.keys || []) {
      if (typeof key === 'string' && key.startsWith('Naninovel/')) {
        const previous = aliases[key];
        // Prefer Sprite over duplicate/alternate entries for the same address.
        if (!previous || assets[previous]?.kind !== 'image') aliases[key] = item.internalId;
      }
    }
    const scriptName = /^Assets\/Naninovel\/Scripts\/([^/]+)\.nani$/.exec(item.internalId)?.[1];
    if (kind === 'script' && scriptName) scripts[scriptName] = item.internalId;
  }
  const roles: any[] = [];

  const mainStories = (storyIndex?.story_list || []).map((story: any) => {
    const adv = String(story.adv_id ?? story.id);
    const scriptId = scripts[adv] || null;
    return { id: adv, scriptName: adv, scriptAsset: scriptId, title: story.story_name || ('主线 ' + adv), kind: 'main' };
  }).sort((a, b) => Number(a.id) - Number(b.id));
  roles.push({
    id: 'main', name: '主线剧情', nameAliases: ['主线', 'Main', 'main'], rarityId: null, rarityLabel: '',
    iconAsset: null, portraitAssets: [], cgAssets: [], voiceAssets: [], stories: mainStories,
    hasDynamicCg: false, cgAvailable: false, voiceAvailable: false, storyAvailable: mainStories.some(s => s.scriptAsset)
  });

  for (const item of characterIndex?.character_list || []) {
    const id = String(item.id ?? item.m_character_id ?? item.character_id);
    if (!id) continue;
    const name = item.chara_name || item.name || id;
    const rarity = Number.isFinite(Number(item.rarity)) && item.rarity != null ? Number(item.rarity) : null;
    const ownerNames = new Set<string>([name]);
    const iconAsset = assets[`Assets/Naninovel/CharacterAvatars/chara${id}_icon.png`]?.kind === 'image' ? `Assets/Naninovel/CharacterAvatars/chara${id}_icon.png` : null;
    const portraitPattern = new RegExp(`(?:^|/)chara${id}_adv_[^/]+\\.png$`, 'i');
    const portraitItems = Object.values<any>(assets).filter(a => a.kind === 'image' && portraitPattern.test(a.id)).map((asset, index) => {
      const key = (asset.keys || []).find((k: string) => k.startsWith('Naninovel/Characters/') && k.split('/').length >= 4);
      const parts = key ? key.split('/') : [];
      const owner = parts[2];
      const label = parts.length >= 4 ? parts.slice(3).join('/') : asset.id.split('/').pop().replace(/\.png$/i, '');
      if (owner) ownerNames.add(owner);
      const expression = asset.id.split('/').pop().replace(/\.png$/i, '').replace(new RegExp(`^chara${id}_adv_`, 'i'), '');
      return { asset: asset.id, label: label || expression, expression, phase: `p${index}` };
    }).sort((a, b) => Number(/_normal$/i.test(a.expression)) ? -1 : Number(/_normal$/i.test(b.expression)) ? 1 : a.label.localeCompare(b.label, 'ja'));
    portraitItems.forEach((p, i) => { p.phase = `p${i}`; });

    const cgPattern = new RegExp(`(?:^|/)chara${id}_cg_[^/]+\\.png$`, 'i');
    const cgAssets = Object.values<any>(assets).filter(a => a.kind === 'image' && /\/Backgrounds\/MainBackground\/Event\//.test(a.id) && cgPattern.test(a.id)).map(asset => {
      const key = (asset.keys || []).find((k: string) => k.startsWith('Naninovel/Backgrounds/MainBackground/'));
      const label = key ? key.split('/').slice(-1)[0] : asset.id.split('/').pop().replace(/\.png$/i, '');
      return { asset: asset.id, label };
    }).sort((a, b) => a.asset.localeCompare(b.asset));
    const voiceAssets = Object.values<any>(assets).filter(a => a.kind === 'audio' && a.id.startsWith(`Assets/Naninovel/Voice/${id}/`)).map(asset => {
      const base = asset.id.split('/').pop().replace(/\.ogg$/i, '');
      const match = new RegExp(`^voice_${id}_(\\d+)_(\\d+)`).exec(base);
      return { asset: asset.id, label: match ? `语音 ${match[1]} · ${match[2]}` : base, group: '角色语音' };
    }).sort((a, b) => a.asset.localeCompare(b.asset));

    const stories = (Array.isArray(item.story) ? item.story : []).map((story: any) => {
      const adv = String(story.adv_id ?? story.id);
      const scriptName = `chara${id}_${adv}`;
      const scriptAsset = scripts[scriptName] || (assets[scriptInternalId(scriptName)] ? scriptInternalId(scriptName) : null);
      return { id: scriptName, scriptName, scriptAsset, title: story.story_name || (`${name} 剧情 ${adv}`), kind: 'character', advId: adv };
    }).sort((a, b) => Number(a.advId) - Number(b.advId));

    roles.push({
      id, name, nameAliases: [...ownerNames], rarityId: rarity,
      rarityLabel: rarity == null ? '' : rarity + '★',
      iconAsset, portraitAssets: portraitItems, cgAssets, voiceAssets, stories,
      hasDynamicCg: false, cgAvailable: cgAssets.length > 0, voiceAvailable: voiceAssets.length > 0, storyAvailable: stories.some(s => s.scriptAsset)
    });
  }
  roles.sort((a, b) => a.id === 'main' ? -1 : b.id === 'main' ? 1 : Number(a.id) - Number(b.id));
  return { version: 2, game: 'lily-ange', characters: roles, assets, aliases, scripts };
}

async function fetchCatalog(root: string, resources: Resources, refresh: boolean) {
  const file = path.join(root, 'metadata/addressables-catalog.json');
  if (!refresh) { const cached = readJson(file); if (cached?.m_InternalIds) return cached; }
  const response = await resources.fetchResource(CATALOG_URL, { signal: AbortSignal.timeout(120000) });
  if (response.status !== 200) { await response.body?.cancel(); throw new Error(`资源目录下载失败（HTTP ${response.status}）。`); }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 96 * 1024 ** 2) throw new Error('资源目录超过大小限制。');
  const raw = JSON.parse(bytes.toString('utf8'));
  writeAtomicFileSync(file, bytes);
  return raw;
}

export async function prepareCatalog(root: string, { resources = new Resources(root), refresh = false } = {}) {
  const metadata = path.join(root, 'metadata');
  const raw = await fetchCatalog(root, resources, refresh);
  const entries = parseAddressables(raw);
  const characterIndex = readJson(path.join(metadata, 'character-story-index.json'));
  const storyIndex = readJson(path.join(metadata, 'story-index.json'));
  if (!characterIndex || !storyIndex) throw new Error('缺少角色与剧情索引，请重新初始化项目。');
  const catalog = catalogFromEntries(entries, characterIndex, storyIndex);
  if (!catalog.characters.some(c => c.id !== 'main')) throw new Error('资源目录中没有可识别的角色。');
  writeJson(path.join(metadata, 'catalog.json'), catalog);
  resources.save();
  return catalog;
}
