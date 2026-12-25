import { SPINE_BASE_ANIMS, VOICE_SITUATION } from './config.ts';
import { compactScene, compileScenesToFrames, expandCompactScene, sceneNext } from './scene-codec.ts';
import { toNum } from './msgpack-lz4.ts';

const FRIENDLY: Record<string, string> = {
  spines_assets_spines: 'spine',
  spineslight_assets_spineslight: 'spinelight',
  charactericons_assets_charactericons: 'icon',
  charactericonslight_assets_charactericonslight: 'iconlight',
  battlecharactersicons_assets_battlecharactersicons: 'battleicon',
  monstericons_assets_monstericons: 'monstericon',
  stills_assets_stills: 'still',
  backgrounds_assets_backgrounds: 'cg_bg',
};
const HERO_DIR_RE = /(?:3dmodels_assets_3dmodels|spines_assets_spines|charactericons_assets_charactericons|monstericons_assets_monstericons|battlecharactersicons_assets_battlecharactersicons)\/(\d{8})_/;
const BUNDLE_REL_RE = /^PariPari(?:Public)?Remote\/(.+\.bundle)$/;
const HASH_END = '[0-9a-f]{32}\\.bundle$';

export interface BuiltIndexes {
  spineById: Record<string, string>;
  iconById: Record<string, string>;
  sceneAssets: Record<string, string>;
  thumbAssets: Record<string, string>;
  itemIndex: Record<string, string>;
  voiceAdventure: Record<string, string>;
  voiceCharacter: Record<string, string>;
  allRels: string[];
}

const shortRel = (rel: string) => rel.split('/').pop() || rel;

export function buildIndexesFromCatalogs(catalogs: any[]): BuiltIndexes {
  const relSet = new Set<string>();
  for (const cat of catalogs) {
    for (const id of cat?.m_InternalIds || []) {
      if (typeof id !== 'string') continue;
      const m = id.match(BUNDLE_REL_RE);
      if (m) relSet.add(m[1]);
    }
  }
  const allRels = [...relSet].sort();
  const heroSet = new Set<string>();
  for (const rel of allRels) {
    const m = rel.match(HERO_DIR_RE);
    if (m) heroSet.add(m[1]);
  }

  const rawAssetIndex: Record<string, Record<string, string[]>> = {};
  const sceneAssets: Record<string, string> = {};
  const thumbAssets: Record<string, string> = {};
  const itemIndex: Record<string, string> = {};
  const voiceAdventure: Record<string, string> = {};
  const voiceCharacter: Record<string, string> = {};

  const rules: [RegExp, (m: RegExpMatchArray, rel: string) => void][] = [
    [new RegExp(`^backgrounds_assets_backgrounds/(.+)_${HASH_END}`), (m, rel) => { sceneAssets[m[1]] = rel; }],
    [new RegExp(`^stills_assets_stills/(.+)_${HASH_END}`), (m, rel) => { sceneAssets[m[1]] = rel; }],
    [new RegExp(`^bgm_assets_bgm/(.+)_${HASH_END}`), (m, rel) => { sceneAssets[m[1]] = rel; }],
    [new RegExp(`^se_assets_se/(.+)_${HASH_END}`), (m, rel) => { sceneAssets[`se:${m[1].toLowerCase()}`] = rel; }],
    [new RegExp(`^itemicons_assets_itemicons/(\\d+)_${HASH_END}`), (m, rel) => { itemIndex[m[1]] = rel; }],
    [new RegExp(`^itemicons_assets_itemicons/([^/]+)_${HASH_END}`), (m, rel) => { thumbAssets[m[1]] = rel; }],
    [new RegExp(`^adventurevoice_assets_adventurevoice/(\\d+)_${HASH_END}`), (m, rel) => { voiceAdventure[m[1]] = rel; }],
    [new RegExp(`^charactervoices_assets_charactervoices/(\\d+)_${HASH_END}`), (m, rel) => { voiceCharacter[m[1]] = rel; }],
  ];

  for (const rel of allRels) {
    const friendly = FRIENDLY[rel.split('/')[0]];
    if (friendly) {
      for (const m of rel.matchAll(/\d{8}/g)) {
        const id = m[0];
        if (!heroSet.has(id)) continue;
        let bucket = rawAssetIndex[id];
        if (!bucket) { bucket = {}; rawAssetIndex[id] = bucket; }
        let list = bucket[friendly];
        if (!list) { list = []; bucket[friendly] = list; }
        list.push(rel);
      }
    }
    for (const [re, fn] of rules) {
      const m = rel.match(re);
      if (m) { fn(m, rel); break; }
    }
  }

  // Keep the bundle list for each character so we can enumerate all portraits & static CGs.
  const assetBundles: Record<string, { spine: string[]; cg_bg: string[]; still: string[]; icon: string[] }> = {};
  for (const [id, bucket] of Object.entries(rawAssetIndex)) {
    assetBundles[id] = { spine: bucket.spine || [], cg_bg: bucket.cg_bg || [], still: bucket.still || [], icon: bucket.icon || [] };
  }

  const spineById: Record<string, string> = {};
  const iconById: Record<string, string> = {};
  for (const [id, b] of Object.entries(assetBundles)) {
    if (b.spine[0]) spineById[id] = b.spine[0];
    if (b.icon[0]) iconById[id] = b.icon[0];
  }

  return { spineById, iconById, sceneAssets, thumbAssets, itemIndex, voiceAdventure, voiceCharacter, allRels };
}

export interface AssetBundlesMap {
  [id: string]: { spine: string[]; cg_bg: string[]; still: string[]; icon: string[] };
}

export function extractCharacterAssets(catalogs: any[]): AssetBundlesMap {
  const relSet = new Set<string>();
  for (const cat of catalogs) {
    for (const id of cat?.m_InternalIds || []) {
      if (typeof id !== 'string') continue;
      const m = id.match(BUNDLE_REL_RE);
      if (m) relSet.add(m[1]);
    }
  }
  const heroSet = new Set<string>();
  for (const rel of relSet) {
    const m = rel.match(HERO_DIR_RE);
    if (m) heroSet.add(m[1]);
  }
  const out: AssetBundlesMap = {};
  for (const rel of relSet) {
    const dir = rel.split('/')[0];
    const friendly = FRIENDLY[dir];
    if (!friendly) continue;
    for (const m of rel.matchAll(/\d{8}/g)) {
      const id = m[0];
      if (!heroSet.has(id)) continue;
      if (!out[id]) out[id] = { spine: [], cg_bg: [], still: [], icon: [] };
      const bucket = out[id][friendly as 'spine'] || (out[id][friendly as 'spine'] = []);
      bucket.push(rel);
    }
  }
  for (const v of Object.values(out)) {
    for (const k of Object.keys(v) as (keyof typeof v)[]) v[k].sort();
  }
  return out;
}

const mapGet = (raw: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (raw instanceof Map) {
    for (const [k, v] of raw) if (v != null && String(v).trim()) out[String(Number(k))] = String(v);
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (v != null && String(v).trim()) out[String(Number(k))] = String(v);
  }
  return out;
};

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const int = (v: unknown) => (v == null || v === '' ? 0 : toNum(v));
const numId = (v: unknown) => String(toNum(v));

export interface OfflineSceneStore { [sid: string]: any[] }

export const isCompactTuple = (sc: any): boolean => Array.isArray(sc) && sc.length === 3 && typeof sc[0] === 'string' && Array.isArray(sc[2]);
export const resolveSceneTuple = (sc: any): any[] => (isCompactTuple(sc) ? expandCompactScene(sc) : sc);

export function compactScenesMap(rows: any[][]): OfflineSceneStore {
  const out: OfflineSceneStore = {};
  for (const [tag, p] of rows) {
    if (tag !== 32 || !Array.isArray(p?.[16])) continue;
    for (const sc of p[16]) {
      if (Array.isArray(sc)) out[String(sc[0])] = compactScene(sc);
    }
  }
  return out;
}

export function chainScenesForBins(binIds: string[], getScene: (sid: string) => any[] | null | undefined): string[] {
  const queue = binIds.filter(b => getScene(b) != null);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const sid = queue[i];
    if (seen.has(sid)) continue;
    const sc = getScene(sid);
    if (!sc) continue;
    seen.add(sid);
    out.push(sid);
    const next = sceneNext([resolveSceneTuple(sc)]);
    if (next && !seen.has(next) && !queue.includes(next) && getScene(next)) queue.push(next);
  }
  return out;
}

export function compileStoryPayload(
  plan: { id: string; slug: string; title: string; categoryLabel: string; character: string; characters: string[]; binIds: string[] },
  getScene: (sid: string) => any[] | null | undefined,
  indexes: Pick<BuiltIndexes, 'sceneAssets' | 'itemIndex' | 'voiceAdventure'> & { castSpine: (id: number) => string | null },
) {
  const chain = chainScenesForBins(plan.binIds, getScene);
  const scenes = chain.map(sid => ({ sid, data: [resolveSceneTuple(getScene(sid))] }));
  const result = compileScenesToFrames(scenes, {
    sceneAssets: indexes.sceneAssets,
    itemIndex: indexes.itemIndex,
    voiceMap: indexes.voiceAdventure,
    castSpine: indexes.castSpine,
  });
  return {
    id: plan.id,
    slug: plan.slug,
    title: plan.title,
    categoryLabel: plan.categoryLabel,
    character: plan.character,
    characters: plan.characters,
    scenes: chain,
    stats: {
      frames: result.frames.length,
      voiced: result.voiceLines,
      voiceTagged: result.voiceTaggedLines,
      scenes: chain.length,
    },
    frames: result.frames,
  };
}

interface Plan {
  id: string;
  slug: string;
  title: string;
  cat: 'main' | 'event' | 'char' | 'special';
  category: string;
  categoryLabel: string;
  character: string;
  characters: string[];
  order: number;
  binIds: string[];
  charOrder?: number;
}

export function buildLibraryData(
  liveRows: any[][],
  offlineRows: any[][],
  catalogs: any[],
  cvTable: Record<string, string>,
  extraScenes: Record<string, any[]> = {},
) {
  const indexes = buildIndexesFromCatalogs(catalogs);
  const charAssets = extractCharacterAssets(catalogs);

  const eventMap: Record<number, { id: number; name: string; type: number; order: number }> = {};
  const locMap: Record<number, { id: number; eventId: number; name: string; groupOrder: number; inGroupOrder: number; short: string }> = {};
  const sceneMeta: Record<string, { label: string; title: string; binIds: string[]; order: number }> = {};
  const charBase: Record<string, { id: string; name: string; title: string; rarity: number; cv: string; intro: string; profile1: string; voiceMessages: Record<string, string> }> = {};

  for (const [tag, p] of liveRows) {
    if (tag === 4) {
      const id = numId(p[0]);
      charBase[id] = {
        id,
        name: str(p[3]) || id,
        title: str(p[4]),
        rarity: int(p[9]),
        cv: cvTable[str(p[3])] || '',
        intro: str(p[14]),
        profile1: str(p[23]),
        voiceMessages: mapGet(p[35]),
      };
    } else if (tag === 18) {
      const id = int(p[0]);
      eventMap[id] = { id, name: str(p[1]) || `イベント${id}`, type: int(p[2]), order: int(p[14]) || id };
    } else if (tag === 19) {
      const id = int(p[0]);
      locMap[id] = { id, eventId: int(p[1]), name: str(p[3]), groupOrder: int(p[4]), inGroupOrder: int(p[5]), short: str(p[15]) };
    } else if (tag === 32) {
      const id = numId(p[0]);
      const bins: string[] = [];
      for (const x of [...(Array.isArray(p[8]) ? p[8] : []), ...(Array.isArray(p[9]) ? p[9] : [])]) {
        const s = numId(x);
        if (s !== '0' && !bins.includes(s)) bins.push(s);
      }
      sceneMeta[id] = { label: str(p[1]), title: str(p[2]), binIds: bins, order: int(p[15]) };
    }
  }

  const officialOfflineScenes = compactScenesMap(offlineRows);
  // 官方离线版内嵌剧本优先，玩家公开存档剧本补全其余活动与角色剧情。
  const offlineScenes = { ...extraScenes, ...officialOfflineScenes };
  const getOffline = (sid: string) => offlineScenes[sid];

  const MAIN_TYPES = new Set([1, 24, 25]);
  const plans: Plan[] = [];
  const usedSlugs = new Set<string>();
  const uniqueSlug = (base: string) => {
    let s = base;
    let n = 2;
    while (usedSlugs.has(s)) s = `${base}-${n++}`;
    usedSlugs.add(s);
    return s;
  };

  // Event / main / side episodes (tag 20)
  const groups = new Map<number, any[]>();
  for (const [tag, p] of liveRows) {
    if (tag !== 20) continue;
    const smId = numId(p[5]);
    const sc = sceneMeta[smId];
    const loc = locMap[int(p[1])];
    if (!sc || !loc) continue;
    const ev = eventMap[loc.eventId];
    if (!ev) continue;
    let list = groups.get(ev.id);
    if (!list) { list = []; groups.set(ev.id, list); }
    list.push({
      episodeId: numId(p[0]),
      masterId: smId,
      locId: loc.id,
      locName: loc.name,
      locShort: loc.short,
      gOrder: loc.groupOrder,
      igOrder: loc.inGroupOrder,
      nOrder: int(p[2]),
      label: sc.label,
      title: sc.title,
      binIds: sc.binIds,
      ev,
    });
  }

  const chapterPlans: { key: string; name: string; cat: 'main' | 'event'; type: number; order: number; chapter: string; episodes: Plan[] }[] = [];
  const groupOrderSorted = [...groups.entries()].sort((a, b) => (a[1][0]?.ev?.order || a[0]) - (b[1][0]?.ev?.order || b[0]));
  for (const [eid, nodes] of groupOrderSorted) {
    nodes.sort((a, b) => a.gOrder - b.gOrder || a.igOrder - b.igOrder || a.nOrder - b.nOrder);
    // Group consecutive nodes by chapter gOrder and signature labels (simple & deterministic)
    const chapters: { gOrder: number; labels: string[]; nodes: any[] }[] = [];
    for (const n of nodes) {
      const last = chapters[chapters.length - 1];
      const lbl = n.locShort || n.locName || '';
      if (last && last.gOrder === n.gOrder) {
        last.nodes.push(n);
        if (!last.labels.includes(lbl)) last.labels.push(lbl);
      } else {
        chapters.push({ gOrder: n.gOrder, labels: [lbl], nodes: [n] });
      }
    }
    const cards: { gOrder: number; title: string; nodes: any[] }[] = [];
    for (const c of chapters) {
      let prefix = c.labels[0] || '';
      if (c.labels.length > 1) {
        for (const s of c.labels.slice(1)) {
          let i = 0;
          while (i < prefix.length && i < s.length && prefix[i] === s[i]) i++;
          prefix = prefix.slice(0, i);
        }
        prefix = prefix.replace(/[\s_\-・:：/(（【]+$/u, '');
      }
      const title = prefix || c.labels[0] || '';
      const last = cards[cards.length - 1];
      if (last && last.title === title && title) last.nodes.push(...c.nodes);
      else cards.push({ gOrder: c.gOrder, title, nodes: c.nodes });
    }
    const ev = nodes[0].ev;
    const many = cards.length > 1;
    cards.forEach((c, ci) => {
      const epPlans: Plan[] = c.nodes.map((n: any, i: number) => {
        const isMain = MAIN_TYPES.has(ev.type);
        const cat: 'main' | 'event' = isMain ? 'main' : 'event';
        let category = 'event';
        if (ev.type === 1) category = 'main';
        else if (ev.type === 24 || ev.type === 25) category = 'side';
        let categoryLabel = '活动剧情';
        if (category === 'main') categoryLabel = '主线剧情';
        else if (category === 'side') categoryLabel = '支线剧情';
        const head = n.label || `${n.locName || ''}`.trim();
        const mainTitle = n.title || head || `第${i + 1}话`;
        const chapterBit = many && c.title ? ` ${c.title}` : '';
        const title = isMain ? `${head ? `${head} ` : ''}${mainTitle}`.trim() : `【${ev.name}】${chapterBit ? `${c.title} ` : ''}${head || mainTitle}`;
        return {
          id: `${isMain ? 'q' : 'e'}${n.episodeId}`,
          slug: '',
          title: title || `剧情 ${n.episodeId}`,
          cat,
          category,
          categoryLabel,
          character: '',
          characters: [],
          order: ev.order * 100000 + ci * 1000 + i,
          binIds: n.binIds,
        };
      });
      for (const ep of epPlans) {
        ep.slug = uniqueSlug(`s${ep.id.slice(1)}`);
      }
      chapterPlans.push({ key: String(eid), name: ev.name, cat: isMainEvent(ev.type) ? 'main' : 'event', type: ev.type, order: ev.order, chapter: many ? c.title : '', episodes: epPlans });
      plans.push(...epPlans);
    });
  }

  // Character episodes (tag 33)
  const charLinks: Record<string, any[]> = {};
  for (const [tag, p] of liveRows) {
    if (tag !== 33) continue;
    const charId = numId(p[3]);
    const smId = numId(p[1]);
    const sc = sceneMeta[smId];
    if (!sc) continue;
    const list = charLinks[charId] || (charLinks[charId] = []);
    list.push({ episodeId: numId(p[0]), order: int(p[2]), label: sc.label, title: sc.title, binIds: sc.binIds });
  }
  for (const [charId, links] of Object.entries(charLinks)) {
    links.sort((a, b) => a.order - b.order);
    links.forEach((l, idx) => {
      const head = l.label || '';
      const title = l.title || `第${idx + 1}话`;
      plans.push({
        id: `c${l.episodeId}`,
        slug: uniqueSlug(`c${l.episodeId}`),
        title: `【${charBase[charId]?.name || charId}】${head ? `${head} ` : ''}${title}`.trim(),
        cat: 'char',
        category: 'char',
        categoryLabel: '角色剧情',
        character: charId,
        characters: [charId],
        order: int(l.order),
        binIds: l.binIds,
      });
    });
  }

  // Special episodes (tag 145)
  for (const [tag, p] of liveRows) {
    if (tag !== 145) continue;
    const smId = numId(p[1] || p[0]);
    const sc = sceneMeta[smId];
    if (!sc) continue;
    plans.push({
      id: `x${smId}`,
      slug: uniqueSlug(`x${smId}`),
      title: `${sc.label ? `${sc.label} ` : ''}${sc.title || '特别剧情'}`,
      cat: 'special',
      category: 'special',
      categoryLabel: '特别剧情',
      character: '',
      characters: [],
      order: int(p[3]),
      binIds: sc.binIds.length ? sc.binIds : [smId],
    });
  }

  // Compile story index entries & count offline dialogue/voices
  const stories: any[] = [];
  const storyByPlanKey = new Map<string, any>();
  for (const plan of plans) {
    const chain = chainScenesForBins(plan.binIds, getOffline);
    const playable = chain.length > 0;
    let dialogue = 0;
    let voices = 0;
    for (const sid of chain) {
      const cc = getOffline(sid);
      for (const c of cc?.[2] || []) {
        if (c.t || c.spk || c.v) dialogue++;
        if (c.v) voices++;
      }
    }
    const entry: any = {
      id: plan.id,
      slug: plan.slug,
      title: plan.title,
      file: playable ? `stories/${plan.slug}.json` : '',
      downloaded: playable,
      complete: playable && plan.binIds.every(b => chain.includes(b)),
      category: plan.category,
      categoryLabel: plan.categoryLabel,
      cat: plan.cat,
      character: plan.character || undefined,
      characters: plan.characters,
      tags: playable ? ['内置'] : ['需导入剧本'],
      binIds: plan.binIds,
      chain: playable ? chain : undefined,
      dialogue: playable ? dialogue : undefined,
      voiceTotal: playable ? voices : undefined,
    };
    if (entry.complete === false && playable) entry.tags = ['内置', '部分章节'];
    stories.push(entry);
    storyByPlanKey.set(plan.id, entry);
  }

  // Build character entries
  const skeletons: any[] = [];
  const characters: any[] = [];
  let portraitCount = 0;
  let cgCount = 0;
  const cvSorted = Object.values(charBase).sort((a, b) => Number(a.id) - Number(b.id));

  for (const cb of cvSorted) {
    const assets = charAssets[cb.id] || { spine: [], cg_bg: [], still: [], icon: [] };
    const portraits: any[] = [];
    assets.spine.forEach((rel, i) => {
      const mid = `p-${cb.id}-${i}`;
      portraits.push({ phase: mid, label: assets.spine.length > 1 ? `立绘 ${i + 1}` : '立绘', model: mid, downloaded: false });
      skeletons.push({ id: mid, kind: 'portrait', character: cb.id, label: portraits[i].label, rel, animations: [...SPINE_BASE_ANIMS], defaultAnimation: 'idle_normal' });
    });
    const motions: any[] = [];
    assets.still.forEach((rel, i) => {
      const mid = `m-${cb.id}-${i}`;
      motions.push({ id: mid, model: mid, kind: 'cg', label: `动态CG ${i + 1}`, character: cb.id, file: '' });
      skeletons.push({
        id: mid,
        kind: 'cg',
        character: cb.id,
        label: `动态CG ${i + 1}`,
        rel,
        animations: ['animation1', 'animation2', 'animation3', 'animation4', 'animation5'],
        defaultAnimation: 'animation1',
      });
    });
    const cg = assets.cg_bg.map((rel, i) => ({
      id: `cg-${cb.id}-${i}`,
      key: rel,
      rel,
      label: shortRel(rel).replace(/_[0-9a-f]{32}\.bundle$/, ''),
      file: '',
      downloaded: false,
    }));
    const msgKeys = Object.keys(cb.voiceMessages).map(Number).filter(n => n >= 1 && n <= 40).sort((a, b) => a - b);
    const voiceNos = msgKeys.length ? msgKeys : Array.from({ length: 22 }, (_, i) => i + 1);
    const voices = voiceNos.map(no => ({
      tag: `vo${cb.id}_${String(no).padStart(3, '0')}`,
      key: `vo${cb.id}_${String(no).padStart(3, '0')}`,
      label: VOICE_SITUATION[no] || `No.${String(no).padStart(3, '0')}`,
      text: cb.voiceMessages[no] || '',
      group: '角色语音',
      file: '',
      downloaded: false,
    }));

    const charStoryIds = stories.filter(s => s.character === cb.id || s.characters?.includes(cb.id)).map(s => s.id);
    const playableStories = stories.filter(s => (s.character === cb.id || s.characters?.includes(cb.id)) && s.downloaded);
    portraitCount += portraits.length;
    cgCount += cg.length;

    characters.push({
      id: cb.id,
      name: cb.name,
      title: cb.title,
      rarity: cb.rarity,
      rarityId: cb.rarity,
      rarityLabel: `★${cb.rarity}`,
      cv: cb.cv,
      intro: cb.intro,
      profile1: cb.profile1,
      icon: '',
      iconRel: assets.icon[0] || indexes.iconById[cb.id] || null,
      portraits,
      cg,
      motions,
      voices,
      hasDynamicCg: motions.length > 0,
      storyCount: playableStories.length,
      episodeTotal: charStoryIds.length,
      storyAvailable: playableStories.length > 0,
      stories: playableStories.map(s => s.id),
      collected: false,
    });
  }

  const mainPlayable = stories.filter(s => s.downloaded && s.cat !== 'event');
  const eventPlayable = stories.filter(s => s.downloaded && s.cat === 'event');
  characters.unshift(
    {
      id: 'main',
      name: '主线与支线剧情',
      title: '全游戏主线与支线（内置可播）',
      cv: '',
      icon: '',
      iconRel: null,
      portraits: [],
      cg: [],
      motions: [],
      voices: [],
      stories: mainPlayable.map(s => s.id),
      storyCount: mainPlayable.length,
      storyAvailable: mainPlayable.length > 0,
      collected: false,
    },
    {
      id: 'events',
      name: '活动剧情合集',
      title: '全游戏活动剧情（内置可播）',
      cv: '',
      icon: '',
      iconRel: null,
      portraits: [],
      cg: [],
      motions: [],
      voices: [],
      stories: eventPlayable.map(s => s.id),
      storyCount: eventPlayable.length,
      storyAvailable: eventPlayable.length > 0,
      collected: false,
    },
  );

  const stats = {
    characters: cvSorted.length,
    stories: stories.length,
    playableStories: stories.filter(s => s.downloaded).length,
    portraits: portraitCount,
    cg: cgCount,
    skeletons: skeletons.length,
    offlineScenes: Object.keys(offlineScenes).length,
  };

  const catalogMeta = {
    builtAt: new Date().toISOString(),
    spineById: indexes.spineById,
    sceneAssets: indexes.sceneAssets,
    thumbAssets: indexes.thumbAssets,
    itemIndex: indexes.itemIndex,
    voiceAdventure: indexes.voiceAdventure,
    voiceCharacter: indexes.voiceCharacter,
  };

  // Pre-computed offline story files only for playable ones (keep small by computing on demand on backend too)
  return {
    index: { version: 1, game: 'tenkeiprdx', characters, stories, skeletons, stats },
    catalogMeta,
    offlineScenes,
    officialOfflineScenes,
    plansMeta: plans.map(p => ({ id: p.id, slug: p.slug, title: p.title, categoryLabel: p.categoryLabel, character: p.character, characters: p.characters, binIds: p.binIds })),
  };
}

function isMainEvent(type: number) {
  return type === 1 || type === 24 || type === 25;
}
