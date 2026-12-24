import path from 'node:path';
import {
  discoverEndpoints, getRemoteJson, getRemoteText, readJson, writeJson
} from './source.ts';

export const RARITY_LABELS: Record<number, string> = { 1: 'R', 2: 'SR', 3: 'LR', 4: 'SP' };
export const CATALOG_FILE = 'metadata/catalog.json';

export function readCatalog(root: string) {
  const catalog = readJson(path.join(root, CATALOG_FILE));
  if (!catalog?.characters?.length) throw new Error('転職魔王X 目录尚未建立，请先更新目录。');
  return catalog;
}

export function tryReadCatalog(root: string) {
  try { return readCatalog(root); }
  catch { return null; }
}

export function parseBgmMap(text: string) {
  const map: Record<string, string> = {};
  const re = /"name":"(BGM_\d{3})\.mp3","type":"audio","file":\{[^}]*?"url":"(files\/assets\/[^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) map[match[1]] = match[2];
  if (!Object.keys(map).length) {
    for (let i = 1; i <= 15; i++) {
      const name = `BGM_${String(i).padStart(3, '0')}`;
      const at = text.indexOf(`"${name}.mp3"`);
      if (at < 0) continue;
      const window = text.slice(Math.max(0, at - 800), at + 1600);
      const url = /"url":"(files\/assets\/[^"]+)"/.exec(window)?.[1];
      if (url) map[name] = url;
    }
  }
  return map;
}

function scriptsForCharacter(id: string, advRows: any[]) {
  const scripts = new Map<string, any>();
  for (const row of advRows) {
    if (String(row?.master_characters_id) !== id) continue;
    const script = String(row?.script_name || '');
    if (!script || scripts.has(script)) continue;
    const match = /_(\d+)$/.exec(script);
    const chapter = match ? Number(match[1]) : scripts.size + 1;
    scripts.set(script, {
      id: script, script, character: id, chapter,
      title: `第${chapter}話`, category: 'character', categoryLabel: '角色剧情', adult: true
    });
  }
  return [...scripts.values()].sort((a, b) => a.chapter - b.chapter || a.script.localeCompare(b.script));
}

export function buildCatalog(input: any) {
  const { masterdata, spriteCatalog, bgm, endpoints } = input;
  const characters: any[] = [];
  const stories: any[] = [];
  const advRows = Array.isArray(masterdata?.master_character_advs) ? masterdata.master_character_advs : [];
  const profiles = new Map<string, any>();
  for (const profile of masterdata?.master_character_profiles || []) profiles.set(String(profile?.id), profile);
  const keys = spriteCatalog?.m || {};
  const masterCharacters = Array.isArray(masterdata?.master_characters) ? masterdata.master_characters : [];
  for (const row of masterCharacters) {
    const id = String(row?.id ?? '');
    if (!id) continue;
    const resourceId = String(row?.resource_id ?? row?.id ?? id);
    const profileRow = profiles.get(id) || null;
    const characterStories = scriptsForCharacter(id, advRows);
    const rarityId = Number(row?.rarity);
    const character = {
      id, resourceId, name: String(row?.name ?? id),
      rarityId: Number.isFinite(rarityId) ? rarityId : null,
      rarityLabel: RARITY_LABELS[rarityId] || '未知',
      attribute: row?.attribute || null,
      profile: profileRow ? {
        name: profileRow.name || null, description: profileRow.description || null,
        species: profileRow.species || null, birthday: profileRow.birthday || null
      } : null,
      stories: characterStories,
      iconAvailable: !!keys[`thumb_chara/thumb_chara${resourceId}.png`],
      standingAvailable: !!keys[`charastanding/img_chara${resourceId}.png`] || !!keys[`charastanding/img_chara${resourceId}_base.png`]
    };
    characters.push(character);
    for (const story of characterStories) stories.push({ ...story });
  }
  stories.sort((a, b) => a.character.localeCompare(b.character) || a.chapter - b.chapter || a.script.localeCompare(b.script));
  return {
    format: 'tenshoku-maoux-catalog', version: 1, game: 'tenshoku-maoux',
    generated: new Date().toISOString(),
    masterdataId: endpoints.masterdataId, buildId: endpoints.buildId,
    urls: endpoints.urls, bgm,
    characters, stories,
    stats: {
      characters: characters.length,
      stories: stories.length,
      charactersWithStories: characters.filter(character => character.stories.length).length
    }
  };
}

export async function syncCatalog(root: string, { fetchResource, onProgress = (_patch: any) => {} }: any) {
  onProgress({ phase: 'version' });
  const endpoints = await discoverEndpoints(fetchResource, root);
  onProgress({ phase: 'masterdata', buildId: endpoints.buildId, masterdataId: endpoints.masterdataId });

  const masterUrl = `${endpoints.urls.masterdata}/${endpoints.masterdataId}.json`;
  const masterdata = await getRemoteJson(root, fetchResource, masterUrl, { readOnly: false, timeout: 120000 });
  if (!masterdata?.master_characters?.length) throw new Error('主数据中没有角色信息。');

  onProgress({ phase: 'catalog' });
  const catalogUrl = `${endpoints.urls.assets}/sprites/catalog.json`;
  const spriteCatalog = await getRemoteJson(root, fetchResource, catalogUrl, { fresh: true, readOnly: false, timeout: 120000 });
  if (!spriteCatalog?.m || !Array.isArray(spriteCatalog?.t)) throw new Error('游戏精灵目录格式无效。');

  const configUrl = `${endpoints.urls.buildBase}/config.json`;
  const configText = await getRemoteText(root, fetchResource, configUrl, { readOnly: false, timeout: 180000 });
  if (!configText) throw new Error('无法读取游戏资源配置。');
  const bgm = parseBgmMap(configText);
  if (!Object.keys(bgm).length) throw new Error('游戏资源配置中没有背景音乐信息。');

  const catalog = buildCatalog({ masterdata, spriteCatalog, bgm, endpoints });
  writeJson(path.join(root, CATALOG_FILE), catalog);
  onProgress({ phase: 'done', characters: catalog.characters.length, stories: catalog.stories.length });
  return { catalog, endpoints };
}
