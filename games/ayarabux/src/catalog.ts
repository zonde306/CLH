import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { ManifestData, pad, readJson, readMasterTable, tableObjects } from './source.ts';
import { evscKey, strdKey } from './story.ts';

export const VALID_SCOPES = ['all', 'portraits', 'voices', 'cg', 'motions', 'stories'];
export const SYNTHETIC_IDS = ['main', 'event', 'gallery'];

export function canonicalId(value: unknown) {
  if (typeof value !== 'string') return null;
  if (SYNTHETIC_IDS.includes(value)) return value;
  return /^[0-9]{4,7}$/.test(value) ? value : null;
}

export function collectionScope(value: unknown) {
  const scope = typeof value === 'string' && value ? value : 'all';
  if (!VALID_SCOPES.includes(scope)) throw new Error('未知的资源范围。');
  return scope;
}

export function catalogPath(root: string) { return path.join(root, 'metadata/catalog.json'); }

export function tryReadCatalog(root: string) {
  return readJson(catalogPath(root), null);
}

export const CATALOG_FORMAT_VERSION = 2;

export function readCatalog(root: string) {
  const catalog = tryReadCatalog(root);
  if (!catalog || !Array.isArray(catalog.characters)) throw new Error('ayarabux 目录尚未建立，请先更新目录。');
  return catalog;
}

export function writeCatalog(root: string, catalog: any) {
  fs.mkdirSync(path.dirname(catalogPath(root)), { recursive: true });
  writeAtomicFileSync(catalogPath(root), JSON.stringify(catalog));
}

export function rarityLabel(id: any) {
  const n = Number(id);
  return Number.isFinite(n) && n >= 1 && n <= 5 ? '★'.repeat(n) : '';
}

export function buildCatalog(version: string, root: string, manifest: ManifestData) {
  const exists = (key: string) => manifest.byName.has(key);
  const units = tableObjects(readMasterTable(root, 1));
  const harem = tableObjects(readMasterTable(root, 71));
  const mainEpisodes = tableObjects(readMasterTable(root, 21));
  const mainChapters = new Map(tableObjects(readMasterTable(root, 18)).map(row => [String(row.mainQuestChapterId), row]));
  const eventStories = tableObjects(readMasterTable(root, 128));
  const libraryVoices = tableObjects(readMasterTable(root, 58));
  const mypageVoices = tableObjects(readMasterTable(root, 78));
  const gallery = tableObjects(readMasterTable(root, 314));

  const moviesByResource = new Map<string, Array<{ scene: number; key: string }>>();
  const moviePattern = /^movie\/harem\/chara(\d{4})\/movie\1_scene(\d{2})\.mp4\.assetbundle$/;
  for (const name of manifest.byName.keys()) {
    const match = moviePattern.exec(name);
    if (!match) continue;
    const list = moviesByResource.get(match[1]) || [];
    list.push({ scene: Number(match[2]), key: name });
    moviesByResource.set(match[1], list);
  }
  for (const list of moviesByResource.values()) list.sort((left, right) => left.scene - right.scene);
  const motionEntries = (resourceId: string) => (moviesByResource.get(resourceId) || []).map(movie => ({
    id: `motion-${resourceId}-${movie.scene}`,
    label: `动态 CG ${movie.scene}`,
    kind: 'video',
    scene: movie.scene,
    key: movie.key,
    file: `motion/${resourceId}_scene${pad(movie.scene, 2)}.mp4`
  }));

  const haremByUnit = new Map<string, any[]>();
  for (const row of harem) {
    const unitId = String(row.unitId);
    const list = haremByUnit.get(unitId) || [];
    list.push(row);
    haremByUnit.set(unitId, list);
  }
  const voicesByResource = new Map<string, Array<{ id: string; label: string; source: string }>>();
  for (const row of libraryVoices) {
    const resource = String(row.unitResourceId);
    const list = voicesByResource.get(resource) || [];
    list.push({ id: String(row.soundVoiceId), label: String(row.words || '语音'), source: 'library' });
    voicesByResource.set(resource, list);
  }
  const seenVoicePerResource = new Set<string>();
  for (const [resource, list] of voicesByResource) {
    for (const item of list) seenVoicePerResource.add(`${resource}:${item.id}`);
  }
  for (const row of mypageVoices) {
    const resource = String(row.unitResourceId);
    const id = String(row.soundVoiceId || '');
    if (!id || seenVoicePerResource.has(`${resource}:${id}`)) continue;
    seenVoicePerResource.add(`${resource}:${id}`);
    const list = voicesByResource.get(resource) || [];
    list.push({ id, label: `主页语音 ${row.myPageStandingReactionId || ''}`.trim(), source: 'mypage' });
    voicesByResource.set(resource, list);
  }

  const stories: any[] = [];
  const haremIdsByUnit = new Map<string, string[]>();

  for (const unit of units) {
    const unitId = String(unit.unitId);
    const rows = (haremByUnit.get(unitId) || []).slice().sort((a, b) => Number(a.haremEpisodeId) - Number(b.haremEpisodeId));
    const ids: string[] = [];
    for (const row of rows) {
      const adventureId = Number(row.adventureId);
      const evsc = evscKey(adventureId);
      const strd = strdKey(adventureId);
      if (!exists(evsc)) continue;
      const id = `harem-${row.haremId}`;
      ids.push(id);
      stories.push({
        id, kind: 'harem', role: unitId, character: unitId,
        title: `${row.haremEpisodeId || ''} ${row.title || ''}`.trim(),
        adventureId, evscKey: evsc, strdKey: exists(strd) ? strd : '',
        order: Number(row.haremEpisodeId) || 0,
        chapter: '', category: '角色剧情', categoryLabel: '角色剧情'
      });
    }
    haremIdsByUnit.set(unitId, ids);
  }

  const seenMain = new Set<number>();
  for (const row of mainEpisodes) {
    const adventureId = Number(row.openingAdventureId);
    if (!adventureId || seenMain.has(adventureId)) continue;
    const evsc = evscKey(adventureId);
    if (!exists(evsc)) continue;
    seenMain.add(adventureId);
    const chapter = mainChapters.get(String(row.mainQuestChapterId));
    const chapterText = [chapter?.caption, chapter?.name].filter(Boolean).join(' ');
    const strd = strdKey(adventureId);
    stories.push({
      id: `main-${adventureId}`, kind: 'main', role: 'main', character: 'main',
      title: `${chapterText ? chapterText + ' ' : ''}${row.name || ''}`.trim() || `主线 ${adventureId}`,
      adventureId, evscKey: evsc, strdKey: exists(strd) ? strd : '',
      order: Number(row.showingOrder) || Number(row.mainQuestEpisodeId) || 0,
      chapter: chapterText, category: '主线剧情', categoryLabel: '主线剧情'
    });
  }

  const seenEvent = new Set<number>();
  for (const row of eventStories) {
    const adventureId = Number(row.openingAdventureId);
    if (!adventureId || seenEvent.has(adventureId)) continue;
    const evsc = evscKey(adventureId);
    if (!exists(evsc)) continue;
    seenEvent.add(adventureId);
    const strd = strdKey(adventureId);
    stories.push({
      id: `event-${adventureId}`, kind: 'event', role: 'event', character: 'event',
      title: `${row.name || ''}`.trim() || `活动 ${adventureId}`,
      adventureId, evscKey: evsc, strdKey: exists(strd) ? strd : '',
      order: Number(row.raidEventStoryId) || 0,
      chapter: '', category: '活动剧情', categoryLabel: '活动剧情'
    });
  }

  const cgs: any[] = [];
  const seenCg = new Set<string>();
  for (const row of gallery) {
    const resourceId = String(row.resourceId || '');
    if (!resourceId || seenCg.has(resourceId)) continue;
    const key = `ui/gallery/still_resource/still${resourceId}.assetbundle`;
    if (!exists(key)) continue;
    seenCg.add(resourceId);
    cgs.push({
      id: resourceId, label: String(row.name || `CG ${resourceId}`),
      key, object: `still${resourceId}`, file: `cg/cg${resourceId}.png`,
      category: String(row.category || ''), animationId: String(row.animationId || '0'),
      motions: motionEntries(resourceId)
    });
  }

  const characters: any[] = units.map(unit => {
    const unitId = String(unit.unitId);
    const resourceId = pad(unit.unitResourceId, 4);
    const portraits: any[] = [];
    const standingKey = `ui/standing_chara/base/chara${resourceId}.assetbundle`;
    if (exists(standingKey)) {
      portraits.push({ id: `${unitId}-base`, label: '立绘', phase: 'base', key: standingKey, object: `myp_chara${resourceId}_base`, file: `portraits/${unitId}_base.png` });
    }
    const cutinKey = `battle/cutin/unit/btl_chara_cutin${resourceId}.assetbundle`;
    if (exists(cutinKey)) {
      portraits.push({ id: `${unitId}-cutin`, label: '必杀', phase: 'cutin', key: cutinKey, object: `btl_chara_cutin${resourceId}`, file: `portraits/${unitId}_cutin.png` });
    }
    const brokenKey = `battle/cutin/unit_broken/btl_chara_broken${resourceId}.assetbundle`;
    if (exists(brokenKey)) {
      portraits.push({ id: `${unitId}-broken`, label: '破衣', phase: 'broken', key: brokenKey, object: `btl_chara_broken${resourceId}`, file: `portraits/${unitId}_broken.png` });
    }
    const cardKey = `ui/card/unit/chara_card_${resourceId}.assetbundle`;
    const userIconKey = `ui/card/user_icon/chara_prf_${resourceId}_01.assetbundle`;
    const icon = exists(cardKey)
      ? { key: cardKey, object: `chara_card_${resourceId}`, file: `cards/${unitId}.png` }
      : exists(userIconKey) ? { key: userIconKey, object: `chara_prf_${resourceId}_01`, file: `cards/${unitId}.png` } : null;
    const voices = (voicesByResource.get(String(unit.unitResourceId)) || []).map(item => ({
      id: item.id, label: item.label, kind: item.source, file: `voice/${item.id}.m4a`
    }));
    const motions = motionEntries(resourceId);
    return {
      id: unitId, name: String(unit.name || ''), nameAliases: [String(unit.crownName || ''), String(unit.phoneticName || '')].filter(Boolean),
      kind: 'unit', rarityId: String(unit.unitRarityId || ''), rarityLabel: rarityLabel(unit.unitRarityId),
      resourceId,
      crownName: String(unit.crownName || ''), words: String(unit.words || ''), comment: String(unit.comment || ''),
      icon, portraits, voices, cg: [], motions,
      hasDynamicCg: motions.length > 0,
      stories: haremIdsByUnit.get(unitId) || [],
      voiceAvailable: voices.length > 0, storyAvailable: (haremIdsByUnit.get(unitId) || []).length > 0
    };
  });

  const galleryMotions = cgs.flatMap(cg => cg.motions || []).filter((motion, index, list) => list.findIndex(item => item.id === motion.id) === index);
  characters.push(
    { id: 'main', name: '主线剧情', nameAliases: [], kind: 'main', rarityId: '', rarityLabel: '', resourceId: '', crownName: '', words: '', comment: '主线剧情章节。', icon: null, portraits: [], voices: [], cg: [], motions: [], hasDynamicCg: false, stories: stories.filter(story => story.role === 'main').map(story => story.id), voiceAvailable: false, storyAvailable: true },
    { id: 'event', name: '活动剧情', nameAliases: [], kind: 'event', rarityId: '', rarityLabel: '', resourceId: '', crownName: '', words: '', comment: '活动剧情章节。', icon: null, portraits: [], voices: [], cg: [], motions: [], hasDynamicCg: false, stories: stories.filter(story => story.role === 'event').map(story => story.id), voiceAvailable: false, storyAvailable: true },
    { id: 'gallery', name: 'CG鉴赏', nameAliases: [], kind: 'gallery', rarityId: '', rarityLabel: '', resourceId: '', crownName: '', words: '', comment: '画廊 CG。', icon: null, portraits: [], voices: [], cg: cgs.map(cg => ({ ...cg })), motions: galleryMotions, hasDynamicCg: galleryMotions.length > 0, stories: [], voiceAvailable: false, storyAvailable: false }
  );

  const catalog = {
    format: 'ayarabux-catalog',
    formatVersion: CATALOG_FORMAT_VERSION,
    version,
    generated: new Date().toISOString(),
    characters, stories, cgs,
    stats: {
      characters: units.length,
      stories: stories.length,
      cgs: cgs.length,
      voices: characters.reduce((sum, character) => sum + character.voices.length, 0)
    }
  };
  return catalog;
}
