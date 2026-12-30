// Catalog assembly for 巨乳ファンタジー バーストX (kyonyuburstx).
import { compileScript, computeEmotionMap, normFaceNum, cleanText, scanRows } from './story.ts';
import type { CompiledScript, StoryFrame, ScriptAssetRefs } from './story.ts';
import { safeName } from './source.ts';

export interface GroupRecord {
  id: string;
  name: string;
  picId: string;
  fx: number;
  fy: number;
  emotions: Record<string, string>;
  defaultFace: string;
}

export interface SpineModelMeta {
  animations: string[];
  width?: number;
  height?: number;
}

export interface BuildInput {
  xml: Record<string, string>;
  manifestNames: string[];
  scripts: Record<string, string>;   // scriptId -> dialog_text XML
  spineModels: Record<string, SpineModelMeta>; // hcgId or 'sp:<5digit>' -> meta
}

export interface BuildOutput {
  index: any;
  groupsFile: { groups: Record<string, GroupRecord> };
  stories: Record<string, { id: string; title: string; file: string; frames: StoryFrame[]; assets: ScriptAssetRefs; cgIds: string[]; hcgIds: string[]; characters: string[]; category: string; adult: boolean }>;
}

export function canonicalId(id: unknown): string | null {
  const s = String(id ?? '').trim();
  if (s === 'main' || /^\d{4,9}$/.test(s)) return s;
  return null;
}

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  return ['all', 'portraits', 'cg', 'motions', 'stories', 'voices', 'story-ui'].includes(s) ? s : 'all';
}

export function storyFileId(scriptId: string): string {
  return `s${safeName(scriptId).toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

const CATEGORY_LABELS: Record<string, string> = {
  main: '主线',
  hero: '角色羁绊',
  h: 'H 剧情',
  event: '活动剧情',
  harem: '后宫剧情',
  chapter: '章节剧情',
  other: '其他',
};

function defaultHcgAnimation(anims: string[], preferred?: string): string {
  if (preferred && anims.includes(preferred)) return preferred;
  for (const cand of ['act0', 'act1', 'fp1', 'loop', 'idle']) {
    if (anims.includes(cand)) return cand;
  }
  const act = anims.find(a => /act|loop|idle|fp/i.test(a));
  return act || anims[0] || 'act0';
}

function numSort(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return Number(a) - Number(b);
  return a.localeCompare(b);
}

export function buildCatalog(input: BuildInput): BuildOutput {
  const nameSet = new Set(input.manifestNames || []);
  const xml = input.xml || {};

  // 1. Parse hero_group
  const rawGroups = new Map<string, Record<string, string>>();
  for (const a of scanRows(xml.hero_group || '', 'hero_group').map(r => r.attrs)) {
    const id = (a.id || '').trim();
    if (id && id !== '0' && !rawGroups.has(id)) rawGroups.set(id, a);
  }

  // 2. Parse hero_talk: voice list + talk_face per talk_type
  const talkFaceCounts = new Map<string, Map<string, Map<string, number>>>();
  const talkFacesByGroup = new Map<string, Record<string, string>>();
  const voicesByGroup = new Map<string, Array<{ tag: string; label: string; text: string; face: string }>>();
  const seenVoiceTag = new Map<string, Set<string>>();
  for (const r of scanRows(xml.hero_talk || '', 'hero_talk')) {
    const a = r.attrs;
    const gid = (a.id || '').trim();
    if (!gid) continue;
    const face = normFaceNum(a.talk_face);
    const ttype = (a.talk_type || '').trim();
    if (ttype && face && face !== '00') {
      const gm = talkFaceCounts.get(gid) || (talkFaceCounts.set(gid, new Map()), talkFaceCounts.get(gid)!);
      const tc = gm.get(ttype) || (gm.set(ttype, new Map()), gm.get(ttype)!);
      tc.set(face, (tc.get(face) || 0) + 1);
      let bestFace = face, bestN = 0;
      for (const [f, n] of tc) if (n > bestN || (n === bestN && f < bestFace)) { bestFace = f; bestN = n; }
      const tf = talkFacesByGroup.get(gid) || (talkFacesByGroup.set(gid, {}), talkFacesByGroup.get(gid)!);
      tf[ttype] = bestFace;
    }
    const tv = (a.talk_voice || '').trim();
    if (tv && tv !== '0' && tv !== 'non' && tv.includes('/')) {
      const set = seenVoiceTag.get(gid) || (seenVoiceTag.set(gid, new Set()), seenVoiceTag.get(gid)!);
      if (!set.has(tv)) {
        set.add(tv);
        const list = voicesByGroup.get(gid) || (voicesByGroup.set(gid, []), voicesByGroup.get(gid)!);
        list.push({ tag: tv, label: ttype || tv, text: cleanText(a.talk_text || ''), face });
      }
    }
  }

  // 3. Compute group records & emotion maps (default face list 01..15 covers all merc-pic packs)
  const allFaceNums = Array.from({ length: 15 }, (_, i) => String(i + 1).padStart(2, '0'));
  const groupsFile: Record<string, GroupRecord> = {};
  const emotionsByGroup: Record<string, Record<string, string>> = {};
  for (const [gid, a] of rawGroups) {
    const picId = (a.pic_id || '').trim() || gid;
    const name = (a.name || '').trim();
    const emotions = computeEmotionMap(talkFacesByGroup.get(gid) || {}, allFaceNums);
    const defaultFace = emotions['通常'] || '01';
    groupsFile[gid] = {
      id: gid,
      name,
      picId,
      fx: Number(a.face_x || 0) || 0,
      fy: Number(a.face_y || 0) || 0,
      emotions,
      defaultFace,
    };
    emotionsByGroup[gid] = emotions;
  }

  // 4. Compile all scripts
  const compiledByScript = new Map<string, CompiledScript>();
  for (const [scriptId, xmlText] of Object.entries(input.scripts || {})) {
    if (typeof xmlText !== 'string' || !xmlText.includes('<dialog_text')) continue;
    try {
      compiledByScript.set(scriptId, compileScript(scriptId, xmlText, emotionsByGroup));
    } catch {
      // skip malformed scripts
    }
  }

  // First-row-id alias index so master-table dialog_id values resolve robustly
  const aliasToScript = new Map<string, string>();
  for (const sid of compiledByScript.keys()) aliasToScript.set(sid, sid);
  for (const [sid, c] of compiledByScript) {
    const firstId = c.frames[0]?.id || '';
    if (firstId.length >= 4) {
      for (const cut of [3, 2, 4]) {
        if (firstId.length - cut >= 2) {
          const p = firstId.slice(0, firstId.length - cut);
          if (!aliasToScript.has(p)) aliasToScript.set(p, sid);
        }
      }
    }
  }
  const lookupScript = (dialogId: string): string | null => {
    const d = String(dialogId || '').trim();
    if (!d) return null;
    if (aliasToScript.has(d)) return aliasToScript.get(d)!;
    for (const extra of [`${d}0`, `${d}00`]) if (aliasToScript.has(extra)) return aliasToScript.get(extra)!;
    return null;
  };

  // 5. Build story title/category/character hints from story, story_new, story_hero
  interface StoryHint { titles: string[]; category: string; chars: string[]; haveHcg?: boolean; order: number }
  const hints = new Map<string, StoryHint>(); // key: scriptId
  let orderCounter = 0;
  const addHint = (dialogId: string, patch: Partial<StoryHint> & { title?: string }) => {
    const sid = lookupScript(dialogId);
    if (!sid) return;
    let h = hints.get(sid);
    if (!h) { h = { titles: [], category: '', chars: [], order: orderCounter++ }; hints.set(sid, h); }
    if (patch.title && !h.titles.includes(patch.title)) h.titles.push(patch.title);
    if (patch.category && (!h.category || h.category === 'other')) h.category = patch.category;
    for (const c of patch.chars || []) if (c && !h.chars.includes(c)) h.chars.push(c);
    if (patch.haveHcg !== undefined) h.haveHcg = h.haveHcg || patch.haveHcg;
  };

  // story_hero first (character bond & H story titles are the cleanest)
  for (const r of scanRows(xml.story_hero || '', 'story_hero')) {
    const a = r.attrs;
    const did = (a.dialog_id || '').trim();
    if (!did) continue;
    const hgid = (a.id || '').trim();
    const gname = groupsFile[hgid]?.name || hgid;
    const stTitle = (a.title || '').trim() || '角色剧情';
    const haveHcg = String(a.have_hcg || '').toLowerCase() === 'true';
    addHint(did, {
      title: `${gname} · ${stTitle}`,
      category: haveHcg ? 'h' : 'hero',
      chars: hgid && hgid !== '0' ? [hgid] : [],
      haveHcg,
    });
  }

  // story table
  for (const r of scanRows(xml.story || '', 'story')) {
    const a = r.attrs;
    const did = (a.dialog_id || '').trim();
    if (!did || a.type === undefined) continue;
    const parts = [a.chapter, a.section, a.title].map(x => (x || '').trim()).filter(Boolean);
    const dedup: string[] = [];
    for (const p of parts) if (!dedup.includes(p)) dedup.push(p);
    const type = a.type || '';
    let category = 'other';
    if (type === '主線') category = 'main';
    else if (type === '活動') category = 'event';
    else if (type === '後宮') category = 'harem';
    addHint(did, { title: dedup.join(' · ') || did, category });
  }

  // story_new table: group_id -> 標題設定 (type + chapter name), then 章節設定 rows
  const chapterInfo = new Map<string, { typeStr: string; chapterName: string }>();
  const snRows = scanRows(xml.story_new || '', 'story_new');
  for (const r of snRows) {
    if ((r.attrs.group_func || '').trim() !== '標題設定') continue;
    const gid = (r.attrs.group_id || '').trim();
    const params = (r.children.param || []).map(x => x.trim());
    if (gid) chapterInfo.set(gid, { typeStr: params[0] || '', chapterName: params[1] || '' });
  }
  for (const r of snRows) {
    if ((r.attrs.group_func || '').trim() !== '章節設定') continue;
    const gid = (r.attrs.group_id || '').trim();
    const params = (r.children.param || []).map(x => x.trim());
    const did = params[4] || '';
    if (!did || did === '0') continue;
    const info = chapterInfo.get(gid);
    const titleParts: string[] = [];
    if (info?.chapterName) titleParts.push(info.chapterName);
    if (params[0]) titleParts.push(params[0]);
    const dedup: string[] = [];
    for (const p of titleParts) if (!dedup.includes(p)) dedup.push(p);
    let category = 'other';
    if (info?.typeStr === '主線') category = 'main';
    else if (info?.typeStr) category = 'chapter';
    addHint(did, { title: dedup.join(' · ') || did, category });
  }

  // 6. Select character gallery cards
  const characterGroups: string[] = [];
  for (const [gid, g] of Object.entries(groupsFile)) {
    const hasPicBundle = nameSet.has(`assets-bundles-merc-pic-${g.picId}`);
    const storyCharId = Array.from(hints.values()).some(h => h.chars.includes(gid));
    const hasVoices = (voicesByGroup.get(gid)?.length || 0) > 0;
    if (!hasPicBundle) continue;
    if (!g.name && !storyCharId && !hasVoices) continue;
    characterGroups.push(gid);
  }
  characterGroups.sort((a, b) => {
    const a4 = a.length === 4 ? 0 : 1, b4 = b.length === 4 ? 0 : 1;
    if (a4 !== b4) return a4 - b4;
    return numSort(a, b);
  });
  const galleryIds = new Set(characterGroups);

  // 7. Build story entries + per-character CG / HCG motion accumulators
  const cgByChar = new Map<string, Map<string, { tag: string; pack: string }>>();
  const hcgByChar = new Map<string, Set<string>>();
  const linkHcg = (gid: string, hcgId: string) => {
    if (!galleryIds.has(gid)) return;
    const set = hcgByChar.get(gid) || (hcgByChar.set(gid, new Set()), hcgByChar.get(gid)!);
    set.add(hcgId);
  };

  interface StoryMeta { id: string; title: string; file: string; category: string; categoryLabel: string; adult: boolean; character: string; characters: string[]; builtIn: boolean; complete: boolean; downloaded: boolean; storyAvailable: boolean; dialogue: number; voiceTotal: number; voiceSaved: number; cgCount: number; hcgCount: number; order: number; tags: string[] }
  const storyEntries: StoryMeta[] = [];
  const storyFiles: BuildOutput['stories'] = {};
  const sortedSids = [...compiledByScript.keys()].sort((a, b) => {
    const ha = hints.get(a), hb = hints.get(b);
    const oa = ha ? ha.order : 1e6, ob = hb ? hb.order : 1e6;
    if (oa !== ob) return oa - ob;
    return numSort(a, b);
  });

  let seq = 0;
  for (const sid of sortedSids) {
    const c = compiledByScript.get(sid)!;
    if (!c.frames.length) continue;
    const h = hints.get(sid);
    const charIds = h?.chars?.length ? h.chars : c.characterIds.slice(0, 6);
    const knownChars = Array.from(new Set(charIds.map(id => {
      if (groupsFile[id]) return id;
      return id.length > 4 ? id.slice(0, 4) : '';
    }).filter(Boolean)));
    const primary = (h?.chars?.[0] && groupsFile[h.chars[0]] ? h.chars[0] : knownChars[0]) || '';
    const category = h?.category || (c.adult ? 'h' : 'other');
    const title = h?.titles[0] || `${primary && groupsFile[primary]?.name ? `${groupsFile[primary].name} · ` : ''}剧情 ${sid}`;
    const fileId = storyFileId(sid);
    const file = `stories/${fileId}.json`;

    const isAdult = !!c.adult || !!h?.haveHcg;
    const catLabel = CATEGORY_LABELS[category] || '剧情';
    storyEntries.push({
      id: sid, title, file, category, categoryLabel: catLabel,
      adult: isAdult,
      character: primary, characters: knownChars,
      builtIn: true, complete: true, downloaded: true, storyAvailable: true,
      dialogue: c.frames.length, voiceTotal: c.voiceCount, voiceSaved: c.voiceCount,
      cgCount: c.cgIds.length, hcgCount: c.hcgIds.length,
      order: h ? h.order : 1e6 + seq,
      tags: [catLabel, isAdult ? '含成人内容' : '一般', '内置剧本'],
    });
    seq++;
    storyFiles[fileId] = { id: sid, title, file, frames: c.frames, assets: c.assets, cgIds: c.cgIds, hcgIds: c.hcgIds, characters: knownChars, category, adult: isAdult };

    // Link static CGs & HCG Spine models to characters
    const cgPacks = new Map<string, string>();
    for (const item of c.assets.cgs) cgPacks.set(item.tag, item.pack || item.tag.slice(0, 4));
    for (const gid of knownChars) {
      if (!galleryIds.has(gid)) continue;
      const m = cgByChar.get(gid) || (cgByChar.set(gid, new Map()), cgByChar.get(gid)!);
      for (const cgId of c.cgIds) if (!m.has(cgId)) m.set(cgId, { tag: cgId, pack: cgPacks.get(cgId) || cgId.slice(0, 4) });
      for (const hc of c.hcgIds) linkHcg(gid, hc);
    }
  }

  // Also link global HCG Spine bundles by their 4-digit prefix
  for (const b of input.manifestNames || []) {
    if (!b.startsWith('assets-bundles-hcg-')) continue;
    const hcgId = b.slice('assets-bundles-hcg-'.length);
    const prefix = hcgId.split('_')[0];
    if (galleryIds.has(prefix)) linkHcg(prefix, hcgId);
  }

  // Also link merc-spinepic standing Spine bundles by 4-digit prefix (sp:22045 -> group 2204)
  const standSpineByChar = new Map<string, Array<{ key: string; anims: string[] }>>();
  for (const b of input.manifestNames || []) {
    if (!b.startsWith('assets-bundles-merc-spinepic-')) continue;
    const sid5 = b.slice('assets-bundles-merc-spinepic-'.length);
    const gid4 = sid5.slice(0, 4);
    if (!galleryIds.has(gid4)) continue;
    const key = `sp:${sid5}`;
    const anims = input.spineModels?.[key]?.animations || [];
    if (!standSpineByChar.has(gid4)) standSpineByChar.set(gid4, []);
    standSpineByChar.get(gid4)!.push({ key, anims });
  }

  // 8. Assemble character cards
  const storyCounts = new Map<string, number>();
  for (const s of storyEntries) {
    const ids = new Set<string>([s.character, ...s.characters].filter(Boolean));
    for (const id of ids) storyCounts.set(id, (storyCounts.get(id) || 0) + 1);
  }

  const storiesByChar = new Map<string, string[]>();
  for (const s of storyEntries) {
    for (const id of new Set([s.character, ...s.characters].filter(Boolean))) {
      const arr = storiesByChar.get(id) || (storiesByChar.set(id, []), storiesByChar.get(id)!);
      arr.push(s.id);
    }
  }
  const characters: any[] = characterGroups.map(gid => {
    const g = groupsFile[gid];
    const a = rawGroups.get(gid) || {};
    const voices = voicesByGroup.get(gid) || [];
    const cg = [...(cgByChar.get(gid)?.values() || [])].slice(0, 120).map((c, i) => ({
      id: `cg-${i + 1}`, tag: c.tag, pack: c.pack, label: c.tag, file: `media/cg/${c.tag}.webp`,
    }));
    const motions: any[] = [];
    for (const hcgId of [...(hcgByChar.get(gid) || [])].sort()) {
      const meta = input.spineModels?.[hcgId];
      const animations = meta?.animations?.length ? meta.animations : ['act0'];
      motions.push({
        id: `hcg-${hcgId}`, kind: 'hcg', cgId: hcgId, spineKey: hcgId,
        file: `spine:${hcgId}`, label: `动态 HCG ${hcgId}`, animations,
        defaultAnimation: defaultHcgAnimation(animations),
      });
    }
    for (const sp of standSpineByChar.get(gid) || []) {
      const sid5 = sp.key.slice(3);
      const anims = input.spineModels?.[sp.key]?.animations || [];
      motions.push({
        id: `sp-${sid5}`, kind: 'standspine', cgId: sp.key, spineKey: sp.key,
        file: `spine:${sp.key}`, label: `动态立绘 ${sid5}`, animations: anims.length ? anims : ['idle'],
        defaultAnimation: anims[0] || 'idle',
      });
    }
    const voicer = (a.voicer || '').trim();
    return {
      id: gid, name: g.name || gid,
      nameJp: g.name || gid,
      voicer, cv: voicer,
      rarityLabel: '',
      iconKey: gid,
      groupId: gid,
      picId: g.picId,
      storyCount: storyCounts.get(gid) || 0,
      hasDynamicCg: motions.some(m => m.kind === 'hcg'),
      collected: false,
      portraits: [{ id: `p-${gid}`, phase: 'default', group: gid, face: g.defaultFace, label: '默认立绘', file: `media/stands/${gid}/default.webp` }],
      motions, cg, voices,
      stories: storiesByChar.get(gid) || [],
      storyAvailable: true,
    };
  });

  const mainCard = {
    id: 'main', name: '全剧情总览', nameJp: '全ストーリー',
    isMain: true, storyCount: storyEntries.length, collected: false,
    portraits: [], motions: [], cg: [], voices: [],
  };
  characters.unshift(mainCard);

  const index = {
    version: 1,
    game: 'kyonyuburstx',
    updatedAt: new Date().toISOString(),
    characters,
    stories: storyEntries,
    categories: Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label })),
    stats: { characters: characters.length, stories: storyEntries.length },
  };

  return { index, groupsFile: { groups: groupsFile }, stories: storyFiles };
}
