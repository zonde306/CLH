import path from 'node:path';
import { getBundleMap, readJsonFile, writeJsonFile, findLocalFile, findLocalModel, shortHash } from './source.ts';
import { compileScript, extractScriptAssets } from '../shared/script-parser.ts';
import { GAME_ID } from './constants.ts';

export interface CharacterSeed {
  id: string;
  characterId: number;
  code: string;
  name: string;
  cv: string;
  iconKey: string;
  defaultFullKey: string;
  fullKeys: string[];
  iconKeys: string[];
  defaultL2dKey: string;
  l2dKeys: string[];
  stillL2dKeys: string[];
  memoryL2dKeys: string[];
}

export interface CollectionSeed {
  id: string;          // 'cat_<category>' or 'main'
  kind: 'collection';
  category: number;
  pageId: number;
  name: string;
  subTitle: string;
  iconKey: string;
  characterId?: string;
}

export interface StorySeed {
  id: string;          // [a-z0-9-]+
  advKey: string;      // id passed to getAdvData
  title: string;
  subtitle: string;
  category: string;    // filter group key
  categoryLabel: string;
  character: string;   // primary owner id (real char id or collection id)
  characters: string[]; // linked card ids
  tags: string[];
  adult: boolean;
  unlocked: boolean;
  cgThumbKey: string;
}

export interface CharResources {
  cgKeys: string[];                      // story BG/CG image keys for this character
  voices: Record<string, string>;        // voice src key -> label (speaker + part)
}

export interface CatalogMeta {
  version: number;
  updatedAt: string;
  characters: CharacterSeed[];
  collections: CollectionSeed[];
  stories: StorySeed[];
  charResources: Record<string, CharResources>;
}

const cleanName = (s: unknown) => String(s || '').replace(/[\u200b\ufeff]/g, '').replace(/<[^>]+>/g, '').trim();
const stripParen = (s: string) => s.replace(/[（(][^）)]*[）)]/g, '').trim();

export function safeStoryId(key: string): string {
  if (/^[0-9]+$/.test(key) && key.length <= 18) return key;
  let h = 0;
  for (let i = 0; i < key.length; i++) h = ((h << 5) - h + key.charCodeAt(i)) >>> 0;
  return `s${h.toString(36)}`;
}

export function loadCatalogMeta(root: string): CatalogMeta | null {
  return readJsonFile<CatalogMeta>(path.join(root, 'metadata/catalog-meta.json'), null);
}

export function saveCatalogMeta(root: string, meta: CatalogMeta) {
  writeJsonFile(path.join(root, 'metadata/catalog-meta.json'), meta);
}

type Dict = Record<string, unknown>;
const rowsOf = (v: unknown): Dict[] => {
  if (!v) return [];
  if (Array.isArray(v)) return v as Dict[];
  if (typeof v === 'object') return Object.values(v) as Dict[];
  return [];
};

export function buildBaseCharacters(masterData: Dict): {
  characters: CharacterSeed[];
  shortToChar: Map<string, string>;
  unitToChar: Map<number, string>;
} {
  const bm = getBundleMap();
  const keys = Object.keys(bm);
  const byPrefix = (re: RegExp) => keys.filter(k => re.test(k)).sort();

  const characters: CharacterSeed[] = [];
  const shortToChar = new Map<string, string>();
  const unitToChar = new Map<number, string>();

  for (const row of rowsOf(masterData['MstCharacter'])) {
    const characterId = Number(row.character_id);
    if (!characterId) continue;
    const id = String(characterId);
    const code = String(characterId).padStart(3, '0');
    const name = cleanName(row.short_name) || `角色${id}`;
    const defaultUnit = Number(row.default_unit_id) || characterId * 1000 + 1;
    unitToChar.set(defaultUnit, id);

    const icons = byPrefix(new RegExp(`^unit_icon/unit_icon_${code}\\d{3}\\.png$`));
    const fulls = byPrefix(new RegExp(`^UnitIllust/unit_full/unit_full_${code}\\d{3}\\.png$`));
    const l2ds = byPrefix(new RegExp(`^UnitLive2D/unit_live2d_${code}\\d{3}/unit_live2d_${code}\\d{3}\\.prefab$`));
    const stills = byPrefix(new RegExp(`^UnitStill/live2d_anim_unit_${code}\\d{3}/live2d_anim_unit_${code}\\d{3}\\.prefab$`));
    const defaultSuffix = `_${code}001`;
    const pickDef = (list: string[]) => list.find(k => k.includes(defaultSuffix)) || list[0] || '';

    characters.push({
      id, characterId, code, name,
      cv: cleanName(row.cv),
      iconKey: pickDef(icons),
      defaultFullKey: pickDef(fulls),
      fullKeys: fulls,
      iconKeys: icons,
      defaultL2dKey: pickDef(l2ds),
      l2dKeys: l2ds,
      stillL2dKeys: stills,
      memoryL2dKeys: [],
    });
    shortToChar.set(name, id);
    const tail = name.slice(-2);
    if (name.length >= 3 && !shortToChar.has(tail)) shortToChar.set(tail, id);
    const m = name.match(/(.{1,3})$/);
    if (m && !shortToChar.has(m[1])) shortToChar.set(m[1], id);
  }

  const charById = new Map(characters.map(c => [c.id, c]));
  for (const r of rowsOf(masterData['MstMemory'])) {
    const cid = String(r.character_id || '');
    const seriesId = r.series_id;
    const ch = charById.get(cid);
    if (!ch || !seriesId) continue;
    const prefab = `UnitStill/live2d_anim_memory_${seriesId}/live2d_anim_memory_${seriesId}.prefab`;
    if (bm[prefab] && !ch.memoryL2dKeys.includes(prefab)) ch.memoryL2dKeys.push(prefab);
  }

  for (const row of rowsOf(masterData['MstUnit'])) {
    const u = Number(row.unit_id);
    const cid = String(row.character_id || '');
    if (u && charById.has(cid)) unitToChar.set(u, cid);
  }

  return { characters, shortToChar, unitToChar };
}

export function categoryFilter(pageId: number): { key: string; label: string } {
  switch (pageId) {
    case 1: return { key: 'main-chapter', label: '主线剧情' };
    case 2: return { key: 'event', label: '活动剧情' };
    case 3: return { key: 'trust', label: '角色信赖' };
    case 4: return { key: 'memory', label: 'Memory' };
    case 5: return { key: 'special', label: '特别故事' };
    case 6: return { key: 'diary', label: '偶像日记' };
    case 7: return { key: 'galge', label: 'Galge' };
    default: return { key: `page-${pageId}`, label: `第${pageId}类` };
  }
}

function computeStoryCharacterLinks(
  raw: string,
  primaryChar: string,
  shortToChar: Map<string, string>,
): string[] {
  const counts = new Map<string, number>();
  const re = /\[(?:voice|focus|load\s+voice)\s+([^\]\s=]+)/g;
  for (const m of raw.matchAll(re)) {
    const nm = stripParen(cleanName(m[1]));
    const cid = shortToChar.get(nm) || shortToChar.get(nm.slice(-2)) || '';
    if (cid) counts.set(cid, (counts.get(cid) || 0) + 1);
  }
  const l2dRe = /src=UnitLive2D\/unit_live2d_(\d{3})\d{3}\//g;
  for (const m of raw.matchAll(l2dRe)) {
    const cid = String(Number(m[1]));
    counts.set(cid, (counts.get(cid) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).filter(([, c]) => c >= 2).slice(0, 6).map(([id]) => id);
  return [...new Set([...(primaryChar ? [primaryChar] : []), ...top])];
}

export function buildCatalogMeta(opts: {
  masterData: Dict;
  categoriesByPage: Record<number, Dict[]>;
  episodesByCat: Record<string, Dict[]>;
  scripts: Record<string, string>;
}): { meta: CatalogMeta; storyFiles: Record<string, { raw: string }> } {
  const { masterData, categoriesByPage, episodesByCat, scripts } = opts;
  const { characters, shortToChar, unitToChar } = buildBaseCharacters(masterData);
  const charById = new Map(characters.map(c => [c.id, c]));
  const collections: CollectionSeed[] = [{ id: 'main', kind: 'collection', category: 0, pageId: 0, name: '全部剧情', subTitle: 'All Stories', iconKey: '' }];
  const stories: StorySeed[] = [];
  const storyByAdv = new Map<string, StorySeed>();
  const storyFiles: Record<string, { raw: string }> = {};
  const charResources: Record<string, CharResources> = {};
  const ensureRes = (cid: string) => {
    if (!charResources[cid]) charResources[cid] = { cgKeys: [], voices: {} };
    return charResources[cid];
  };

  const addVoicesAndCgToChar = (cid: string, raw: string) => {
    if (!charById.has(cid)) return;
    const res = ensureRes(cid);
    const parsed = compileScript(raw);
    for (const v of Object.values(parsed.setup.voiceByPart)) {
      if (!v.src) continue;
      const nm = stripParen(cleanName(v.name));
      // Only claim voice for its owning speaker; narrators / unnamed not attached
      const owner = nm ? (shortToChar.get(nm) || shortToChar.get(nm.slice(-2))) : '';
      if (owner === cid && !res.voices[v.src]) res.voices[v.src] = `${nm} · ${v.src.split('/').pop()}`;
    }
    for (const k of Object.keys(parsed.setup.bg)) {
      const src = parsed.setup.bg[k].src;
      if (/^Bg\//.test(src) && /\.png$/i.test(src) && !res.cgKeys.includes(src)) res.cgKeys.push(src);
    }
  };

  const mmRows = rowsOf(masterData['MstMemory']);
  const memBySeries = new Map<string, Dict[]>();
  const memByEpisode = new Map<string, Dict>();
  for (const r of mmRows) {
    const sid = String(r.series_id || '');
    if (!memBySeries.has(sid)) memBySeries.set(sid, []);
    memBySeries.get(sid)!.push(r);
    if (r.episode_id) memByEpisode.set(String(r.episode_id), r);
  }
  const seriesNameMap = new Map<string, string>();
  for (const r of rowsOf(masterData['MstMemorySeries'])) seriesNameMap.set(String(r.series_id), cleanName(r.name));

  for (const p of [1, 2, 3, 4, 5, 6, 7]) {
    const filter = categoryFilter(p);
    for (const cat of categoriesByPage[p] || []) {
      const catNum = Number(cat.category || 0);
      const catId = `cat_${catNum}`;
      const eps = episodesByCat[String(catNum)] || [];
      let title = cleanName(cat.title);
      const subTitle = cleanName(cat.sub_title);
      let primaryChar = '';
      const iconKey = cleanName(cat.thumbnail_src) || String(eps.find(e => e.thumbnail_src)?.thumbnail_src || '');

      if (p === 3) {
        const cid = String(cat.detail_id_1 || '');
        if (charById.has(cid)) primaryChar = cid;
      } else if (p === 6) {
        const cid = unitToChar.get(Number(cat.detail_id_1)) || '';
        if (charById.has(cid)) primaryChar = cid;
      } else if (p === 4) {
        const sid = String(cat.detail_id_1 || '');
        const cids = [...new Set((memBySeries.get(sid) || []).map(r => String(r.character_id)))].filter(id => charById.has(id));
        if (cids.length === 1) primaryChar = cids[0];
        const cname = primaryChar ? (charById.get(primaryChar)?.name || '') : '';
        const sname = seriesNameMap.get(sid) || '';
        title = title || [cname, sname].filter(Boolean).join('：') || `Memory ${sid}`;
      } else if (p === 7) {
        title = title || `Galge ${cat.detail_id_1}`;
      }

      collections.push({
        id: catId, kind: 'collection', category: catNum, pageId: p,
        name: title || `分类 ${catNum}`, subTitle: subTitle || filter.label,
        iconKey, ...(primaryChar ? { characterId: primaryChar } : {}),
      });

      for (const ep of eps) {
        const advKey = String(ep.adv_id || ep.episode_id || '');
        if (!advKey) continue;
        const raw = scripts[advKey] || scripts[String(ep.episode_id)] || '';
        if (!raw || !raw.includes('---Main')) continue;

        if (p === 4 && !primaryChar) {
          const memRow = memByEpisode.get(String(ep.episode_id));
          if (memRow && charById.has(String(memRow.character_id))) primaryChar = String(memRow.character_id);
        }

        let story = storyByAdv.get(advKey);
        if (story) {
          if (primaryChar) addVoicesAndCgToChar(primaryChar, raw);
          for (const extra of [...story.characters]) {
            if (!charById.has(extra)) continue;
            addVoicesAndCgToChar(extra, raw);
          }
          if (!story.characters.includes(catId)) story.characters.push(catId);
          if (primaryChar && !story.characters.includes(primaryChar)) story.characters.push(primaryChar);
          continue;
        }
        const epTitle = cleanName(ep.title);
        const epSub = cleanName(ep.sub_title);
        const fullTitle = epTitle && epSub ? `${epTitle} · ${epSub}` : (epTitle || epSub || `${title} #${ep.order}`);
        const isAdult = Boolean(ep.is_adult) || /R18/.test(String(ep.lock_message || '') + String(cat.detail_adult || ''));
        const tags = ['内置', filter.label];
        if (isAdult) tags.push('含成人内容');
        const linkedChars = computeStoryCharacterLinks(raw, primaryChar, shortToChar).filter(c => charById.has(c));
        for (const cid of linkedChars) addVoicesAndCgToChar(cid, raw);
        const id = safeStoryId(advKey);
        story = {
          id, advKey, title: fullTitle, subtitle: subTitle || title,
          category: filter.key, categoryLabel: filter.label,
          character: primaryChar || catId,
          characters: [...new Set([...(primaryChar ? [primaryChar] : []), catId, ...linkedChars])],
          tags, adult: isAdult, unlocked: Boolean(ep.is_unlocked),
          cgThumbKey: cleanName(ep.thumbnail_src),
        };
        storyByAdv.set(advKey, story);
        stories.push(story);
        storyFiles[id] = { raw };
      }
    }
  }

  // Trust extra content not in TheaterRoom
  for (const row of rowsOf(masterData['MstEpisodeTrustContent'])) {
    const cid = String(row.character_id || '');
    if (!charById.has(cid)) continue;
    const candidates: Array<{ key: string; label: string; adult: boolean }> = [];
    if (Number(row.level_up_adv_id)) candidates.push({ key: String(row.level_up_adv_id), label: '信赖度奖励', adult: false });
    if (Number(row.episode_id)) {
      const isAdult = /R18/.test(String(row.detail_adult || '')) || /R18/.test(String(row.detail || ''));
      candidates.push({ key: String(row.episode_id), label: isAdult ? '特别剧情' : '角色信赖', adult: isAdult });
    }
    for (const cand of candidates) {
      if (storyByAdv.has(cand.key)) continue;
      const raw = scripts[cand.key];
      if (!raw || !raw.includes('---Main')) continue;
      addVoicesAndCgToChar(cid, raw);
      const id = safeStoryId(cand.key);
      const tags = ['内置', cand.label];
      if (cand.adult) tags.push('含成人内容');
      const story: StorySeed = {
        id, advKey: cand.key,
        title: `${charById.get(cid)!.name} · ${cand.label}（Lv.${row.trust_level ?? ''}）`,
        subtitle: cleanName(row.detail),
        category: cand.adult ? 'trust-adult' : 'trust', categoryLabel: cand.label,
        character: cid,
        characters: [...new Set([cid, 'cat_trust'])].filter(x => x !== 'cat_trust'),
        tags, adult: cand.adult, unlocked: false,
        cgThumbKey: '',
      };
      storyByAdv.set(cand.key, story);
      stories.push(story);
      storyFiles[id] = { raw };
    }
  }

  return { meta: { version: 1, updatedAt: new Date().toISOString(), characters, collections, stories, charResources }, storyFiles };
}

function pickDefaultAnim(motions: Array<{ label: string }>): string {
  const order = ['idle', 'wait', 'wait1', 'loop01', 'loop'];
  for (const w of order) {
    const f = motions.find(m => m.label.toLowerCase() === w || m.label.toLowerCase().includes(w));
    if (f) return f.label;
  }
  return motions[0]?.label || '';
}

function outfitLabel(key: string): string {
  const m = key.match(/_(\d{6})\.(?:png|prefab)$/);
  if (m) {
    const sub = m[1].slice(3);
    if (sub !== '001') return `服装 ${sub}`;
  }
  return '差分';
}

export interface LibraryIndex {
  version: number;
  game: string;
  updatedAt: string;
  stats: { characters: number; collections: number; stories: number };
  stories: any[];
  characters: any[];
  skeletons: any[];
}

/** Rebuild library/index.json from catalog-meta.json + local exported files. */
function safeBundleMap(root?: string): Record<string, string[]> {
  try { return getBundleMap(root) || {}; } catch { return {}; }
}

export function trustL2dKeysFor(ch: { code: string }, bm: Record<string, string[]>): string[] {
  const re = new RegExp(`^UnitStill/live2d_anim_trust_${ch.code}_\\d+/live2d_anim_trust_${ch.code}_\\d+\\.prefab$`);
  return Object.keys(bm).filter(k => re.test(k)).sort();
}

/** Full-size static MemoryStill CG images belonging to this character (mapped via memory series ids). */
export function staticCgKeysFor(ch: { memoryL2dKeys?: string[]; id?: string }, bm: Record<string, string[]> = safeBundleMap()): string[] {
  const seriesIds = new Set<string>();
  for (const k of ch.memoryL2dKeys || []) {
    const m = k.match(/memory_([0-9]+)/);
    if (m) seriesIds.add(m[1]);
  }
  const out = new Set<string>();
  for (const k of Object.keys(bm)) {
    const m = k.match(/^MemoryStill\/still_memory_([0-9]+)\/still_memory_\1\.png$/);
    if (m && (seriesIds.has(m[1]) || !seriesIds.size)) out.add(k);
  }
  if (!out.size) {
    // Fallback if bundle map is unavailable: derive directly from series ids.
    for (const sid of seriesIds) out.add(`MemoryStill/still_memory_${sid}/still_memory_${sid}.png`);
  }
  return [...out].sort();
}

export function rebuildLibraryIndex(root: string): LibraryIndex {
  const meta = loadCatalogMeta(root);
  if (!meta) throw new Error('metadata/catalog-meta.json 不存在。');
  const oldIndex = readJsonFile(path.join(root, 'library/index.json'), null) || {};
  const prevDownloaded = new Set<string>((oldIndex.stories || []).filter((s: any) => s.downloaded !== false).map((s: any) => s.id));

  const skeletons: any[] = [];
  const skeletonByPrefab = new Map<string, any>();

  const ensureSkeleton = (prefabKey: string, cid: string, kind: 'portrait' | 'cg', label: string) => {
    if (!prefabKey) return null;
    const found = skeletonByPrefab.get(prefabKey);
    if (found) return found;
    const local = findLocalModel(root, prefabKey);
    const model: any = {
      id: `l2d_${shortHash(prefabKey)}`,
      kind,
      character: cid,
      label,
      prefabKey,
      file: local ? local.file : '',
      downloaded: Boolean(local),
      motions: local ? local.motions : [],
      expressions: local ? local.expressions : [],
      animations: local ? local.motions.map((m: any) => m.label) : [],
      defaultAnimation: local ? pickDefaultAnim(local.motions) : '',
    };
    skeletonByPrefab.set(prefabKey, model);
    skeletons.push(model);
    return model;
  };

  // Always register all dynamic-CG (UnitStill Live2D: unit + memory + trust) skeletons for the motions gallery.
  const bundleMap = safeBundleMap(root);
  for (const ch of meta.characters) {
    for (const sk of ch.stillL2dKeys) ensureSkeleton(sk, ch.id, 'cg', `${ch.name} · ${outfitLabel(sk)}`);
    for (const sk of ch.memoryL2dKeys) {
      const m = sk.match(/memory_(\d+)/);
      ensureSkeleton(sk, ch.id, 'cg', `${ch.name} · 记忆动画${m ? ` ${m[1]}` : ''}`);
    }
    for (const sk of trustL2dKeysFor(ch, bundleMap)) {
      const m = sk.match(/trust_(\d+_\d+)/);
      ensureSkeleton(sk, ch.id, 'cg', `${ch.name} · 信赖动态CG${m ? ` ${m[1]}` : ''}`);
    }
  }

  const charactersOut: any[] = [];
  const outfitCode = (key: string) => {
    const stem = key.split('/').pop()?.replace(/\.[^.]+$/, '') || key;
    return stem.match(/(\d+)$/)?.[1] || stem.replace(/[^a-zA-Z0-9]+/g, '-').slice(-12);
  };
  for (const ch of meta.characters) {
    const portraits: any[] = [];
    const usedPhases = new Set<string>();
    const addPortrait = (phase: string, item: any) => {
      let p = phase, n = 2;
      while (usedPhases.has(p)) p = `${phase}-${n++}`;
      usedPhases.add(p);
      portraits.push({ ...item, phase: p });
    };
    if (ch.defaultL2dKey) {
      const sk = ensureSkeleton(ch.defaultL2dKey, ch.id, 'portrait', `${ch.name}（默认 Live2D）`);
      if (sk) addPortrait(`l2d-${outfitCode(ch.defaultL2dKey)}`, { label: 'Live2D 立绘', model: sk.id });
    }
    const full0 = findLocalFile(root, 'image', ch.defaultFullKey);
    if (full0 && ch.defaultFullKey) addPortrait(`static-${outfitCode(ch.defaultFullKey)}`, { label: '默认服装', file: full0 });
    for (const fk of ch.fullKeys) {
      if (fk === ch.defaultFullKey) continue;
      const rel = findLocalFile(root, 'image', fk);
      if (rel) addPortrait(`static-${outfitCode(fk)}`, { label: outfitLabel(fk), file: rel });
    }
    for (const lk of ch.l2dKeys) {
      if (lk === ch.defaultL2dKey) continue;
      // List every outfit's Live2D from catalog even before local export: Player downloads on demand.
      const sk = ensureSkeleton(lk, ch.id, 'portrait', `${ch.name}（${outfitLabel(lk)} Live2D）`);
      if (sk) {
        const local = findLocalModel(root, lk);
        if (sk.motions?.length === 0 && local) sk.motions = local.motions;
        if ((!sk.animations || sk.animations.length === 0) && local) sk.animations = local.motions.map((m: any) => m.label);
        addPortrait(`l2d-${outfitCode(lk)}`, { label: `${outfitLabel(lk)} Live2D`, model: sk.id });
      }
    }
    const iconRel = findLocalFile(root, 'image', ch.iconKey) || '';
    const res = meta.charResources[ch.id] || { cgKeys: [], voices: {} };
    const cgKeys = [...new Set([...staticCgKeysFor(ch, bundleMap), ...res.cgKeys.filter(k => /^MemoryStill\//.test(k))])];
    const cg = cgKeys
      .map(k => ({ key: k, file: findLocalFile(root, 'image', k) || '' }))
      .filter(x => x.file)
      .map(x => ({ file: x.file, label: x.key.includes('MemoryStill') ? `记忆静态CG ${x.key.match(/still_memory_\d+/)?.[0]?.replace('still_', '') || ''}` : (x.key.split('/').pop()?.replace('.png', '') || 'CG'), downloaded: true }));
    // Cap individual portrait gallery items only by local file availability (already local-only above).
    const voices = Object.entries(res.voices)
      .map(([k, label]) => ({ k, label, file: findLocalFile(root, 'audio', k) || '' }))
      .filter(x => x.file)
      .slice(0, 400)
      .map(x => ({ file: x.file, label: x.label, group: '已下载语音', downloaded: true }));

    charactersOut.push({
      id: ch.id, name: ch.name, nickname: ch.cv ? `CV：${ch.cv}` : '', cv: ch.cv, characterId: ch.characterId,
      icon: iconRel || full0 || '',
      collected: Boolean(iconRel || full0 || (portraits.length > 1)),
      storyAvailable: true, cgAvailable: true, voiceAvailable: true,
      rarities: [], artists: [], portraits, cg, voices, stories: [] as string[], storyCount: 0,
    });
  }

  const finalStories: any[] = meta.stories.map(st => ({
    id: st.id, title: st.title, subtitle: st.subtitle || '',
    file: `stories/${st.id}.json`,
    category: st.category, categoryLabel: st.categoryLabel, tags: st.tags,
    character: st.character, characters: st.characters, adult: st.adult, unlocked: st.unlocked,
    downloaded: true, complete: true, builtIn: true,
  }));
  const known = new Set(finalStories.map(s => s.id));
  for (const s of (oldIndex.stories || [])) {
    if (!known.has(s.id) && (prevDownloaded.has(s.id) || s.builtIn === false)) { finalStories.push(s); known.add(s.id); }
  }
  // One consolidated story-catalog card (browsable via built-in category filter pills),
  // keeping the character roster clean with real idols + 全剧情目录.
  {
    const mainCol = meta.collections.find(c => c.id === 'main');
    const iconRel = (mainCol?.iconKey ? findLocalFile(root, 'image', mainCol.iconKey) : '') || '';
    const cStories = finalStories.map(s => s.id);
    charactersOut.push({
      id: 'main', name: '全剧情目录', nickname: mainCol?.subTitle || '主线 / 活动 / 角色信赖 / Memory / Galge 全部分类',
      icon: iconRel, collected: true,
      storyAvailable: true, cgAvailable: false, voiceAvailable: false,
      isCollection: true, rarities: [], artists: [], portraits: [], cg: [], voices: [],
      stories: cStories, storyCount: cStories.length,
    });
  }

  const charOutById = new Map<string, any>(charactersOut.map(c => [c.id, c]));
  for (const st of finalStories) {
    const linked = new Set<string>();
    if (st.character && charOutById.has(st.character)) linked.add(st.character);
    for (const cid of (st.characters || [])) if (charOutById.has(cid)) linked.add(cid);
    for (const cid of linked) {
      const co = charOutById.get(cid)!;
      if (!co.stories.includes(st.id)) co.stories.push(st.id);
    }
  }
  const mainEntry = charOutById.get('main');
  if (mainEntry) {
    mainEntry.stories = finalStories.map(s => s.id);
    mainEntry.storyCount = finalStories.length;
    mainEntry.icon = mainEntry.icon || charactersOut.find(c => !c.id.startsWith('cat_') && c.id !== 'main' && c.icon)?.icon || '';
  }
  for (const co of charactersOut) if (co.id !== 'main') co.storyCount = co.stories.length;

  const index = {
    version: 1,
    game: GAME_ID,
    updatedAt: new Date().toISOString(),
    stats: {
      characters: meta.characters.length,
      collections: meta.collections.length,
      stories: finalStories.length,
    },
    stories: finalStories,
    characters: charactersOut,
    skeletons,
  };
  writeJsonFile(path.join(root, 'library/index.json'), index);
  return index;
}

export function scriptAssetsSummary(raw: string) {
  return extractScriptAssets(raw);
}
