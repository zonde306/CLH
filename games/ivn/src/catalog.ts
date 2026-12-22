import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { parseAddressables } from './addressables.ts';
import { Resources, CATALOG_URL, readJson, writeJson, validBundle } from './resources.ts';

type Asset = { id: string; kind: string; internalId: string; type: string; bundles: string[]; keys: string[] };
type RoleOverride = { name: string; rarity: number | null; actor?: string; aliases?: string[] };

const NEW_ROLES: Record<string, RoleOverride> = {
  '201005': { name: 'リコッテ【クリスマス】', rarity: 2, actor: 'RicotteXmas', aliases: ['RicotteXmas', 'クリスマス'] },
  '300029': { name: 'ルミア', rarity: 3, actor: 'Rumia', aliases: ['Rumia'] },
  '300030': { name: 'レフィーナ', rarity: 3, actor: 'Refina', aliases: ['レフィナ', 'Refina'] },
  '301004': { name: 'スズ【バニー】', rarity: 3, actor: 'SuzuBunny', aliases: ['SuzuBunny'] },
  '301009': { name: 'ラティーニ【ギャル】', rarity: 2, actor: 'LatiniGal', aliases: ['LatiniGal'] },
  '301013': { name: 'ghost【バニー】', rarity: 2, actor: 'GhostBunny', aliases: ['GhostBunny', 'ゴースト'] },
  '301019': { name: 'スピカ【キョンシー】', rarity: 3, actor: 'SpicaJiangshi', aliases: ['SpicaJiangshi', 'ジャンシー'] },
  '301021': { name: 'カエデ【魔法使い】', rarity: 3, actor: 'Kaede_Wizard', aliases: ['Kaede_Wizard', 'カエデ魔法使い'] },
};

const CHARACTER_ID = /^[1-5]\d{5}$/;
const CHARACTER_SCRIPT = /^(\d{6})(?:_|$)/;

export function readCatalog(root: string) {
  return readJson(path.join(root, 'metadata/catalog.json'), {
    version: 2, game: 'ivn', characters: [], assets: {}, aliases: {}, scripts: {}, actors: {}, actorAssets: {}, actorNames: {},
  });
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

const imagePath = (folder: string, prefix: string, id: string) => `Assets/DMM_eventight/Texture_NoAutoImporter/${folder}/${prefix}${id}.png`;
const iconPath = (id: string) => imagePath('character_icon_image', 'CharaIcon_', id);
const closeupPath = (id: string) => imagePath('character_closeup_image', 'CharaUP_', id);
const gachaPath = (id: string) => imagePath('character_gacha_image', 'CharacterGachaImage_', id);
const actorOfAtlas = (internalId: string) => /\/Characters\/([^/]+)\/[^/]+DicedSprite\.asset$/.exec(internalId)?.[1] || '';
const suffixTitle = (suffix: string, name: string) => {
  const known: Record<string, string> = { '01001': 'デートシナリオ①', '01002': 'デートシナリオ②', '01003': 'デートシナリオ③', '02001': 'Hシナリオ', '03001': '追加剧情' };
  return known[suffix] || `${name} 剧情 ${suffix}`;
};

function assetKinds(item: any): string {
  if (item.type === 'Naninovel.Script' && /^Assets\/Naninovel\/Scripts\/[^/]+\.nani$/.test(item.internalId)) return 'script';
  if ((item.type === 'UnityEngine.Texture2D' || item.type === 'UnityEngine.Sprite')
    && (/^Assets\/Naninovel\/Backgrounds\//.test(item.internalId)
      || /^Assets\/DMM_eventight\/Texture_NoAutoImporter\/(?:character_icon_image|character_closeup_image|character_gacha_image|character_image|character_sadness_image)\/[^/]+\.png$/i.test(item.internalId))) return 'image';
  if (item.type === 'UnityEngine.AudioClip'
    && /^Assets\/(?:Naninovel\/(?:Audio|Voice)|DMM_eventight\/character_system_voice)\//.test(item.internalId)) return 'audio';
  return '';
}

function charactersFromCatalog(catalog: any) {
  const entries = Object.values<any>(catalog.assets);
  const roles = new Map<string, any>();
  for (const item of entries) {
    if (item.kind !== 'image') continue;
    const match = /\/(?:CharaIcon|CharaUP|CharacterGachaImage)_([0-9]{6})\.png$/.exec(item.internalId);
    if (match && CHARACTER_ID.test(match[1]) && match[1] !== '100000') roles.set(match[1], true);
  }
  return [...roles.keys()].sort((a, b) => Number(a) - Number(b));
}

export function catalogFromEntries(entries: any[], characterIndex: any, storyIndex: any) {
  const assets: Record<string, Asset> = {}, aliases: Record<string, string> = {}, scripts: Record<string, string> = {};

  for (const item of entries) {
    const kind = assetKinds(item);
    if (!kind) continue;
    const bundles = bundleNames(entries, item);
    if (!bundles.length) continue;
    const previous = assets[item.internalId];
    if (previous && previous.kind === 'image' && item.type === 'UnityEngine.Sprite' && previous.type === 'UnityEngine.Texture2D') continue;
    const aliasKeys = (item.keys || []).filter((key: any) => typeof key === 'string' && key.startsWith('Naninovel/'));
    assets[item.internalId] = { id: item.internalId, internalId: item.internalId, type: item.type, kind, bundles, keys: aliasKeys };
    for (const key of aliasKeys) {
      const prior = aliases[key];
      if (!prior || kind === 'image' && assets[prior]?.kind !== 'image') aliases[key] = item.internalId;
    }
    const scriptName = /^Assets\/Naninovel\/Scripts\/([^/]+)\.nani$/.exec(item.internalId)?.[1];
    if (kind === 'script' && scriptName) scripts[scriptName] = item.internalId;
  }

  // DicedSprite atlases are not downloadable resources themselves; their
  // scenario keys are used to map Naninovel actor names to character entries.
  const atlases = entries.filter(item => item.type === 'SpriteDicing.DicedSpriteAtlas' && actorOfAtlas(item.internalId)).map(item => {
    const actor = actorOfAtlas(item.internalId);
    const keys: string[] = (item.keys || []).filter((key: any) => typeof key === 'string');
    const ids = new Set<string>();
    for (const key of keys) { const match = /^(?:Naninovel_Scenario_|Scripts\/)(\d{6})(?:_|$)/.exec(key); if (match) ids.add(match[1]); }
    return { actor, keys, ids: [...ids] };
  });
  const characterIds = charactersFromCatalog({ assets });
  const primaryActor = new Map<string, string>();
  for (const id of characterIds) {
    if (NEW_ROLES[id]?.actor) { primaryActor.set(id, NEW_ROLES[id].actor!); continue; }
    const marker = new RegExp(`^(?:Naninovel_Scenario_|Scripts/)${id}_`);
    const candidates = atlases.filter(atlas => atlas.actor !== 'Player')
      .map(atlas => { const count = atlas.keys.filter(key => marker.test(key)).length; return { actor: atlas.actor, count, spread: atlas.ids.length }; })
      .filter(item => item.count > 0)
      .sort((a, b) => b.count - a.count || a.spread - b.spread || a.actor.localeCompare(b.actor));
    if (candidates[0]) primaryActor.set(id, candidates[0].actor);
  }

  const bestPortrait = (role: any) => role.portraitAssets?.[0]?.asset || role.iconAsset || null;
  const actorAssets: Record<string, string> = {}, actorNames: Record<string, string> = {};
  function addActor(actor: string, role: any) {
    if (!actor || actor === 'Player') return;
    const asset = bestPortrait(role);
    if (asset) actorAssets[actor] = asset;
    actorNames[actor] = role.name;
  }

  const oldItems = new Map<string, any>();
  for (const item of characterIndex?.character_list || []) {
    const id = String(item.id ?? item.m_character_id ?? item.character_id);
    if (!id || id === '100000') continue;
    oldItems.set(id, item);
  }
  for (const id of characterIds) {
    if (!oldItems.has(id)) oldItems.set(id, null);
  }

  const roles: any[] = [];
  const scriptNames = Object.keys(scripts);
  for (const [id, old] of oldItems) {
    if (!CHARACTER_ID.test(id)) continue;
    const override = NEW_ROLES[id];
    const actor = primaryActor.get(id);
    const name = old?.chara_name || override?.name || `角色 ${id}`;
    const rarityValue = old?.rarity ?? override?.rarity;
    const rarity = rarityValue != null && Number.isFinite(Number(rarityValue)) ? Number(rarityValue) : null;
    const ownerNames = new Set<string>([name, ...(override?.aliases || [])]);
    if (actor) ownerNames.add(actor);
    const iconAsset = assets[iconPath(id)]?.kind === 'image' ? iconPath(id) : null;
    const portraitAssets: any[] = [];
    if (assets[gachaPath(id)]?.kind === 'image') portraitAssets.push({ asset: gachaPath(id), label: '立绘', expression: 'standing', phase: 'standing' });
    if (assets[closeupPath(id)]?.kind === 'image') portraitAssets.push({ asset: closeupPath(id), label: '特写', expression: 'closeup', phase: 'closeup' });
    if (!portraitAssets.length) {
      const fallbackId = imagePath('character_image', 'iv_chara_', id);
      if (assets[fallbackId]?.kind === 'image') portraitAssets.push({ asset: fallbackId, label: '立绘', expression: 'normal', phase: 'standing' });
    }
    const cgPattern = new RegExp(`^Assets/Naninovel/Backgrounds/(?:Still/Character|Still|HScene)/(?:back_)?${id}(?:_|/)`);
    const cgAssets = Object.values(assets).filter(asset => asset.kind === 'image' && cgPattern.test(asset.internalId)).map(asset => {
      const filename = asset.internalId.split('/').pop()?.replace(/\.png$/i, '') || asset.internalId;
      const label = asset.internalId.includes('/HScene/') ? 'H场景背景' : `CG ${filename}`;
      return { asset: asset.id, label };
    }).sort((a, b) => a.asset.localeCompare(b.asset));
    const voiceAssets = Object.values(assets).filter(asset => asset.kind === 'audio' && asset.internalId.startsWith(`Assets/DMM_eventight/character_system_voice/${id}/`)).map(asset => {
      const base = asset.internalId.split('/').pop()?.replace(/\.(?:ogg|mp3|wav)$/i, '') || '';
      const match = new RegExp(`^voice_${id}_s_(\\d+)`).exec(base);
      return { asset: asset.id, label: match ? `语音 ${match[1]}` : base, group: '角色语音' };
    }).sort((a, b) => a.asset.localeCompare(b.asset));

    const storyMap = new Map<string, any>();
    for (const story of Array.isArray(old?.story) ? old.story : []) {
      const adv = String(story.adv_id ?? story.id ?? '');
      if (!adv) continue;
      const suffix = adv.padStart(5, '0');
      const scriptName = `${id}_${suffix}`;
      storyMap.set(scriptName, {
        id: scriptName, scriptName, scriptAsset: scriptAssetIdIn(scripts, scriptName),
        title: String(story.story_name || suffixTitle(suffix, name)).trim(), kind: 'character', advId: suffix,
      });
    }
    for (const scriptName of scriptNames) {
      const match = new RegExp(`^${id}_(\\d{5})$`).exec(scriptName);
      if (!match || storyMap.has(scriptName)) continue;
      storyMap.set(scriptName, {
        id: scriptName, scriptName, scriptAsset: scriptAssetIdIn(scripts, scriptName),
        title: suffixTitle(match[1], name), kind: 'character', advId: match[1],
      });
    }
    const stories = [...storyMap.values()].sort((a, b) => String(a.advId).localeCompare(String(b.advId)));
    const role = {
      id, name, nameAliases: [...ownerNames], rarityId: rarity,
      rarityLabel: rarity == null ? '' : rarity + '★',
      iconAsset, portraitAssets, cgAssets, voiceAssets, stories,
      hasDynamicCg: false, cgAvailable: cgAssets.length > 0, voiceAvailable: voiceAssets.length > 0, storyAvailable: stories.some(s => s.scriptAsset),
    };
    roles.push(role);
    addActor(actor || '', role);
  }

  // Invert atlas → owner for secondary actors that never became a primary actor
  // (for example a base costume sharing a skin's scripts).
  for (const atlas of atlases) {
    if (atlas.actor === 'Player' || actorAssets[atlas.actor]) continue;
    let best: { role: any; count: number } | null = null;
    for (const role of roles) {
      const marker = new RegExp(`^(?:Naninovel_Scenario_|Scripts/)${role.id}_`);
      const count = atlas.keys.filter(key => marker.test(key)).length;
      if (count && (!best || count > best.count)) best = { role, count };
    }
    if (best) addActor(atlas.actor, best.role);
  }
  actorNames.Player ||= '主人公';

  const mainStories: any[] = [];
  const oldMain = new Map<string, any>();
  for (const story of storyIndex?.story_list || []) {
    const adv = String(story.adv_id ?? story.id ?? '');
    const scriptName = adv;
    oldMain.set(scriptName, story);
    if (!scripts[scriptName]) continue;
    mainStories.push({ id: scriptName, scriptName, scriptAsset: scriptAssetIdIn(scripts, scriptName), title: String(story.story_name || `主线 ${scriptName}`).trim(), kind: 'main' });
  }
  for (const scriptName of scriptNames) {
    if (oldMain.has(scriptName) || CHARACTER_SCRIPT.test(scriptName) || /^(?:Test|0000)/.test(scriptName)) continue;
    mainStories.push({ id: scriptName, scriptName, scriptAsset: scriptAssetIdIn(scripts, scriptName), title: `主线剧情 ${scriptName}`, kind: 'main' });
  }
  mainStories.sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
  roles.unshift({
    id: 'main', name: '主线剧情', nameAliases: ['主线', 'Main', 'main'], rarityId: null, rarityLabel: '',
    iconAsset: null, portraitAssets: [], cgAssets: [], voiceAssets: [], stories: mainStories,
    hasDynamicCg: false, cgAvailable: false, voiceAvailable: false, storyAvailable: mainStories.some(s => s.scriptAsset),
  });
  roles.sort((a, b) => a.id === 'main' ? -1 : b.id === 'main' ? 1 : Number(a.id) - Number(b.id));

  const actors = Object.fromEntries([...primaryActor.entries()]);
  return { version: 2, game: 'ivn', characters: roles, assets, aliases, scripts, actors, actorAssets, actorNames };
}

function scriptAssetIdIn(scripts: Record<string, string>, name: string) {
  return scripts[name] || null;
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
