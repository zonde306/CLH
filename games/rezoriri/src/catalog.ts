// Catalog assembly for Rezoriri (レゾナンスリリウム).
import { compileStory, scanTagAttrs, type CompiledStory } from './story.ts';
import { safeName } from './source.ts';

export interface GroupRecord {
  id: string;
  name: string;
  fullName: string;
  picId: string;
  picOrder: string;
  offsets: Record<string, number>;
  rarity?: string;
}

export interface SpineModelMeta {
  skel: string;
  atlas: string;
  animations: string[];
  width?: number;
  height?: number;
}

export interface ScriptSource { show: string; text: string }

export interface BuildInput {
  xml: Record<string, string>;
  manifestNames: string[];
  manifestHashes?: Record<string, string>;
  manifestDeps?: Record<string, string[]>;
  scripts: Record<string, ScriptSource>;
  spineModels: Record<string, SpineModelMeta>;
}

export interface BuildOutput {
  index: any;
  groupsFile: { groups: Record<string, GroupRecord> };
  stories: Record<string, CompiledStory>;
}

export function canonicalId(id: unknown): string | null {
  const s = String(id ?? '').trim();
  if (s === 'main' || /^\d{2,8}$/.test(s)) return s;
  return null;
}

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  return ['all', 'portraits', 'cg', 'motions', 'stories', 'voices'].includes(s) ? s : 'all';
}

export function storyFileId(scriptId: string): string {
  return `s${safeName(scriptId).toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

export function safeFilePart(s: string): string {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

/** Predict local relative path for a background / CG sprite path. */
export function bgRelFile(u: string): string {
  const p = String(u || '').trim().replace(/\\/g, '/').replace(/\.png$/i, '');
  const parts = p.split('/').filter(Boolean);
  let folder = '', sprite = '';
  if (parts[0]?.toLowerCase() === 'dialogbackground' && parts.length >= 2) {
    folder = `assets-bundles-background-dialogbackground-${parts[1].toLowerCase()}`;
    sprite = parts[2] || parts[1];
  } else if (parts[0]?.toLowerCase() === 'cg' && parts.length >= 2) {
    folder = `assets-bundles-background-cg-${parts[1].toLowerCase()}`;
    sprite = parts[2] || parts[1];
  } else {
    sprite = parts[parts.length - 1] || 'bg';
    folder = `assets-bundles-background-${sprite.toLowerCase()}`;
  }
  return `media/bg/${safeFilePart(folder)}/${safeFilePart(sprite)}.png`;
}

export function voiceLocalFile(tag: string): string {
  const parts = String(tag || '').split('/').filter(Boolean);
  const stem = parts[parts.length - 1] || 'voice';
  return `media/voice/${safeFilePart(stem)}.m4a`;
}

export function cgIconFile(cgId: string): string {
  return `media/cgicon/${safeFilePart(cgId)}.png`;
}

const FACE_SLOTS = [
  { face: 'face01', label: '默认立绘' },
  { face: 'face02', label: '表情 2' },
  { face: 'face03', label: '表情 3' },
  { face: 'face04', label: '表情 4' },
  { face: 'face05', label: '表情 5' },
  { face: 'face06', label: '表情 6' },
  { face: 'face07', label: '表情 7' },
  { face: 'face08', label: '表情 8' },
];

function defaultAnimation(anims: string[], cgId: string): string {
  if (anims.includes('act1')) return 'act1';
  if (anims.includes('fp1')) return 'fp1';
  if (anims.length) return anims[0];
  return cgId.length === 4 ? 'fp1' : 'act1';
}

function parseGroups(heroGroupXml: string, hero1Xml: string): Record<string, GroupRecord> {
  const rarityRank: Record<string, number> = { SSR: 3, SR: 2, R: 1 };
  const rarityMap: Record<string, string> = {};
  for (const r of scanTagAttrs(hero1Xml, 'hero_1')) {
    const g = (r.group || '').trim();
    const rare = (r.rare || '').trim().toUpperCase();
    if (!g || !rare) continue;
    if (!rarityMap[g] || (rarityRank[rare] || 0) > (rarityRank[rarityMap[g]] || 0)) rarityMap[g] = rare;
  }

  const groups: Record<string, GroupRecord> = {};
  for (const r of scanTagAttrs(heroGroupXml, 'hero_group')) {
    const id = (r.id || '').trim();
    if (!id || id === '0') continue;
    const name = (r.name || '').trim() || (r.full_name || '').trim() || (id === '100' ? '主人公' : `角色 ${id}`);
    const offsets: Record<string, number> = {};
    for (const k of ['body_x', 'body_y', 'face_x', 'face_y', 'weapon_x', 'weapon_y', 'elf_x', 'elf_y', 'other_x', 'other_y', 'part_x', 'part_y']) {
      offsets[k] = Number.parseFloat(r[k] || '0') || 0;
    }
    groups[id] = {
      id,
      name,
      fullName: (r.full_name || '').trim() || name,
      picId: (r.pic_id || '').trim() || id,
      picOrder: (r.pic_order || '').trim(),
      offsets,
      rarity: rarityMap[id] || undefined,
    };
  }
  return groups;
}

interface ScriptMeta {
  id: string;
  title: string;
  chapter: string;
  kind: 'main' | 'bond' | 'interact';
  categoryLabel: string;
  group?: string; // owner hero_group for bond / interact
  haveHcg?: boolean;
  tags: string[];
  adult?: boolean;
  order: number;
}

function buildScriptMetas(xml: Record<string, string>, jpIds: Set<string>, groups: Record<string, GroupRecord> = {}): Map<string, ScriptMeta> {
  const metas = new Map<string, ScriptMeta>();

  // story_new chapter blocks
  const snXml = xml.story_new || '';
  const re = /<story_new\b([^>]*)>([\s\S]*?)<\/story_new>/g;
  let curType = '', curChapter = '';
  let orderIdx = 0;
  for (const m of snXml.matchAll(re)) {
    const headAttrs: Record<string, string> = {};
    for (const hm of m[1].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) headAttrs[hm[1]] = hm[2];
    const gf = headAttrs.group_func || '';
    const params = [...m[2].matchAll(/<param>([\s\S]*?)<\/param>/g)].map(x => (x[1] || '').trim());
    if (gf === '標題設定') {
      curType = params[0] || '';
      curChapter = params[1] || '';
    } else if (gf === '章節設定' && params[4] && jpIds.has(params[4])) {
      const sid = params[4];
      const secTitle = params[0] || `剧情 ${sid}`;
      const chapFull = curChapter && curType && curType !== '主線' ? `${curType} ${curChapter}` : (curChapter || curType || '主线');
      const fullTitle = curChapter && curChapter !== secTitle ? `${curChapter} · ${secTitle}` : secTitle;
      metas.set(sid, { id: sid, title: fullTitle, chapter: chapFull, kind: 'main', categoryLabel: chapFull, tags: ['主线'], order: orderIdx++ });
    }
  }

  // stage_site_1 before_dialog fills other main scripts
  for (const r of scanTagAttrs(xml.stage_site_1 || '', 'stage_site_1')) {
    const sid = (r.before_dialog || '').trim();
    if (!sid || !jpIds.has(sid) || metas.has(sid)) continue;
    const chap = (r.chapter || r.name || '主线').trim();
    const sec = (r.name || chap).trim();
    metas.set(sid, {
      id: sid, title: sec === chap ? sec : `${chap} · ${sec}`, chapter: chap,
      kind: 'main', categoryLabel: '主线 / 关卡', tags: ['主线'], order: 10000 + Number.parseInt(sid, 10) % 100000,
    });
  }

  // story_hero bond stories (authoritative per-character title)
  for (const r of scanTagAttrs(xml.story_hero || '', 'story_hero')) {
    const sid = (r.dialog_id || '').trim();
    const gid = (r.id || '').trim();
    if (!sid || !jpIds.has(sid) || !gid) continue;
    const haveHcg = (r.have_hcg || '').toLowerCase() === 'true';
    const tags = ['角色羁绊'];
    if (haveHcg) tags.push('HCG');
    const rawTitle = (r.title || '').trim() || `絆${r.serial_no || ''}`;
    const gName = groups[gid]?.name || `角色 ${gid}`;
    const title = /^Hなストーリー/.test(rawTitle) ? `${gName} · ${rawTitle}` : rawTitle;
    metas.set(sid, {
      id: sid, title,
      chapter: '角色羁绊', kind: 'bond', categoryLabel: '角色羁绊',
      group: gid, haveHcg, tags, adult: haveHcg, order: 20000 + (Number.parseInt(gid, 10) || 0) * 100 + (Number.parseInt(r.serial_no || '0', 10) || 0),
    });
  }

  // hero_interact stories
  for (const r of scanTagAttrs(xml.hero_interact || '', 'hero_interact')) {
    const gid = (r.talk_hero_group || r.id || '').trim();
    for (const [dk, tk] of [['init_dialog', 'init_title'], ['h_dialog', 'h_title']]) {
      const sid = (r[dk] || '').trim();
      if (!sid || !jpIds.has(sid) || metas.has(sid)) continue;
      const isH = dk === 'h_dialog';
      const tags = ['交流剧情'];
      if (isH) tags.push('HCG');
      metas.set(sid, {
        id: sid, title: (r[tk] || '').trim() || (isH ? '亲密交流' : '角色交流'),
        chapter: '交流剧情', kind: 'interact', categoryLabel: '交流剧情',
        group: gid, haveHcg: isH, tags, adult: isH, order: 30000 + (Number.parseInt(sid, 10) || 0),
      });
    }
  }

  // Remaining published bundles
  for (const sid of jpIds) {
    if (metas.has(sid)) continue;
    metas.set(sid, {
      id: sid, title: `剧情 ${sid}`, chapter: '其他剧情', kind: 'main', categoryLabel: '其他剧情', tags: ['剧情'],
      order: 40000 + (Number.parseInt(sid, 10) || 0),
    });
  }
  return metas;
}

/** Associate dynamic CG (hcg) ids with hero groups using scripts and main_page_hcg. */
function mapCgToGroups(
  cgIdsByScript: Map<string, string[]>,
  metas: Map<string, ScriptMeta>,
  mainPageHcgXml: string,
  groups: Record<string, GroupRecord>,
  hcgBundleIds: Set<string>,
): { byGroup: Map<string, Set<string>>; cgNames: Map<string, string> } {
  const byGroup = new Map<string, Set<string>>();
  const add = (g: string, cid: string) => {
    if (!g || !cid) return;
    if (!byGroup.has(g)) byGroup.set(g, new Set());
    byGroup.get(g)!.add(cid);
  };

  for (const [sid, cgIds] of cgIdsByScript) {
    const meta = metas.get(sid);
    if (!meta?.group) continue;
    for (const cid of cgIds) add(meta.group, cid);
  }

  // main_page_hcg fallback: icon like 'mainset-HCGicon001/2041_1' and ani_path '204101/204101' or '2041_01a/...'
  for (const r of scanTagAttrs(mainPageHcgXml, 'main_page_hcg')) {
    const g = (r.hero_group || '').trim();
    const ani = (r.ani_path || '').split('/')[0] || '';
    if (/^\d{6}$/.test(ani) && hcgBundleIds.has(ani)) add(g, ani);
  }
  // Prefix fallback: any hcg bundle whose first 4 digits match group id
  for (const cid of hcgBundleIds) {
    const g4 = cid.slice(0, 4);
    if (groups[g4] && (cid.length === 4 || cid.length === 6 || cid.startsWith(`${g4}-`))) {
      // Only add by prefix if this group has no script-assigned CG or cid starts with a known bond id prefix
      const existing = byGroup.get(g4);
      if (!existing || existing.size === 0) add(g4, cid);
    }
  }

  return { byGroup, cgNames: new Map() };
}

export function buildCatalog(input: BuildInput): BuildOutput {
  const { xml, manifestNames } = input;
  const jpIds = new Set<string>();
  for (const n of manifestNames) {
    if (n.startsWith('assets-dialogxml-jp-')) jpIds.add(n.slice('assets-dialogxml-jp-'.length));
  }

  const groups = parseGroups(xml.hero_group || '', xml.hero_1 || '');
  const groupNameMap: Record<string, { name?: string; picId?: string }> = {};
  for (const [id, g] of Object.entries(groups)) groupNameMap[id] = { name: g.name, picId: g.picId };

  const metas = buildScriptMetas(xml, jpIds, groups);
  const storiesByScript: Record<string, CompiledStory> = {};
  const cgIdsByScript = new Map<string, string[]>();

  const sortedIds = [...jpIds].sort((a, b) => {
    const ma: any = metas.get(a), mb: any = metas.get(b);
    return ((ma?.order || 0) - (mb?.order || 0)) || (Number(a) - Number(b));
  });

  for (const sid of sortedIds) {
    const src = input.scripts[sid];
    if (!src) continue;
    const compiled = compileStory(sid, src.show, src.text, groupNameMap);
    storiesByScript[sid] = compiled;
    if (compiled.cgIds.length) cgIdsByScript.set(sid, compiled.cgIds);
  }

  const hcgBundleIds = new Set<string>();
  for (const n of manifestNames) {
    if (n.startsWith('assets-bundles-hcg-')) hcgBundleIds.add(n.slice('assets-bundles-hcg-'.length));
  }
  for (const cid of Object.keys(input.spineModels || {})) hcgBundleIds.add(cid);
  const { byGroup: cgByGroup } = mapCgToGroups(cgIdsByScript, metas, xml.main_page_hcg || '', groups, hcgBundleIds);

  const skeletons: any[] = [];
  const storyEntries: any[] = [];
  const storyIdsByChar = new Map<string, string[]>();
  const voiceMapByChar = new Map<string, Map<string, any>>();
  const cgPathsByChar = new Map<string, Set<string>>();

  const pushCharStory = (cid: string, storyId: string) => {
    if (!storyIdsByChar.has(cid)) storyIdsByChar.set(cid, []);
    const arr = storyIdsByChar.get(cid)!;
    if (!arr.includes(storyId)) arr.push(storyId);
  };
  const pushCharVoice = (cid: string, f: CompiledStory['frames'][number]) => {
    if (!f.voice || f.group !== cid) return;
    const map = voiceMapByChar.get(cid) || new Map();
    voiceMapByChar.set(cid, map);
    if (map.has(f.voice)) return;
    const cleanText = f.text.replace(/\n/g, ' ').slice(0, 34);
    const label = f.speaker ? `${f.speaker}：${cleanText}` : cleanText;
    map.set(f.voice, {
      file: voiceLocalFile(f.voice),
      tag: f.voice,
      label: label || f.voice,
      group: f.mode === 'aside' ? '心声与独白' : '角色语音',
      kind: 'dialog',
    });
  };
  const pushCharCgPath = (cid: string, bg: string) => {
    if (!bg.startsWith('CG/')) return;
    if (!cgPathsByChar.has(cid)) cgPathsByChar.set(cid, new Set());
    cgPathsByChar.get(cid)!.add(bg);
  };

  for (const [sid, compiled] of Object.entries(storiesByScript)) {
    const meta: any = metas.get(sid)!;
    const fileId = storyFileId(sid);
    const file = `stories/${fileId}.json`;
    const groupsIn = [...new Set(compiled.groups.filter(g => groups[g]))];
    const characters = meta.group ? [...new Set([meta.group, ...groupsIn])] : groupsIn;
    const primary = meta.group || characters[0] || '';
    storyEntries.push({
      id: fileId,
      scriptId: sid,
      title: meta.title,
      chapter: meta.chapter,
      category: meta.kind,
      categoryLabel: meta.categoryLabel,
      tags: meta.tags,
      adult: !!meta.adult,
      character: primary,
      characters,
      file,
      builtIn: true,
      downloaded: true,
      complete: true,
      dialogue: compiled.frames.filter(f => f.text).length,
      segments: compiled.frames.length,
      voiceTotal: compiled.refs.voice.length,
      voiceSaved: 0,
    });

    const involvedChars = meta.group ? [...new Set([meta.group, ...groupsIn])] : groupsIn;
    for (const cid of involvedChars) pushCharStory(cid, fileId);
    for (const f of compiled.frames) {
      if (f.group) pushCharVoice(f.group, f);
      for (const cid of involvedChars) pushCharCgPath(cid, f.state.bg);
    }
  }

  const allCharIds = new Set<string>();
  for (const [gid, list] of storyIdsByChar) if (list.length) allCharIds.add(gid);
  for (const gid of cgByGroup.keys()) if (cgByGroup.get(gid)!.size) allCharIds.add(gid);
  // Include playable hero_group characters that have a standing portrait bundle in the manifest.
  for (const [gid, g] of Object.entries(groups)) {
    if (gid !== '100' && manifestNames.includes(`assets-bundles-hero-pic-${g.picId}`)) allCharIds.add(gid);
  }

  const npcNameVotes = new Map<string, Map<string, number>>();
  for (const compiled of Object.values(storiesByScript)) {
    for (const f of compiled.frames) {
      const spk = f.speaker;
      if (!f.group || !spk || spk.startsWith('？') || spk.startsWith('角色 ') || spk === '主人公') continue;
      if (!npcNameVotes.has(f.group)) npcNameVotes.set(f.group, new Map());
      const votes = npcNameVotes.get(f.group)!;
      votes.set(spk, (votes.get(spk) || 0) + 1);
    }
  }
  const bestNpcName = (gid: string): string => {
    const votes = [...(npcNameVotes.get(gid)?.entries() || [])].sort((a, b) => b[1] - a[1]);
    return votes[0]?.[0] || `配角 ${gid}`;
  };

  const sortedCharIds = [...allCharIds].filter(gid => groups[gid]).sort((a, b) => {
    const na = Number(a), nb = Number(b);
    return (Number.isFinite(na) && Number.isFinite(nb)) ? na - nb : a.localeCompare(b);
  });

  const characters: any[] = sortedCharIds.map(gid => {
    const g = groups[gid];
    const portraits = FACE_SLOTS.map(fs => {
      const modelId = `p-${safeFilePart(gid)}-${fs.face}`;
      skeletons.push({
        id: modelId, kind: 'portrait', group: gid, face: fs.face,
        defaultAnimation: fs.face, animations: FACE_SLOTS.map(x => x.face),
      });
      return { phase: fs.face, label: fs.label, model: modelId, file: `media/portrait/g${gid}/${fs.face}.png` };
    });

    const cgSet = cgByGroup.get(gid) || new Set<string>();
    const motions = [...cgSet].sort().map(cid => {
      const sm = input.spineModels?.[cid];
      const anims = sm?.animations || [];
      return {
        id: `hcg-${safeFilePart(cid)}`,
        kind: 'spine',
        cgId: cid,
        file: sm?.skel || `hcg:${cid}`,
        skel: sm?.skel || '',
        atlas: sm?.atlas || '',
        label: `HCG ${cid}`,
        animations: anims.length ? anims : [defaultAnimation([], cid)],
        defaultAnimation: defaultAnimation(anims, cid),
        downloaded: false,
      };
    });

    const cgList: any[] = [];
    for (const cid of [...cgSet].sort()) {
      cgList.push({ file: cgIconFile(cid), kind: 'cgicon', tag: cid, label: `动态 CG ${cid} 预览` });
    }
    for (const p of [...(cgPathsByChar.get(gid) || [])].sort()) {
      cgList.push({ file: bgRelFile(p), kind: 'bg', tag: p, label: '剧情 CG' });
    }

    const voices = [...(voiceMapByChar.get(gid)?.values() || [])];
    const storyIds = storyIdsByChar.get(gid) || [];
    return {
      id: gid,
      name: g.name && !g.name.startsWith('角色 ') ? g.name : bestNpcName(gid),
      npc: !g.name || g.name.startsWith('角色 ') || undefined,
      rarityId: g.rarity || null,
      rarityLabel: g.rarity || '',
      icon: `media/icon/${safeFilePart(gid)}.png`,
      iconKey: gid,
      bio: g.fullName && g.fullName !== g.name ? g.fullName : '',
      portraits,
      motions,
      cg: cgList,
      voices,
      stories: storyIds,
      storyAvailable: storyIds.length > 0,
      cgAvailable: true,
      voiceAvailable: voices.length > 0 || true,
      hasDynamicCg: motions.length > 0,
      hasPortrait: true,
      collected: false,
      _voiceTotal: voices.length,
    };
  });

  // Special overview entry holding every script (main + side).
  characters.push({
    id: 'main',
    name: '剧情总览（主线 / 关卡 / 全部剧本）',
    rarityId: null,
    rarityLabel: '',
    icon: '',
    iconKey: '',
    bio: '包含全部 264 篇已发布剧本的入口',
    portraits: [],
    motions: [],
    cg: [],
    voices: [],
    stories: storyEntries.map(s => s.id),
    storyAvailable: true,
    cgAvailable: false,
    voiceAvailable: false,
    hasDynamicCg: false,
    hasPortrait: false,
    collected: true,
  });

  const skeletonMap = new Map<string, any>();
  for (const s of skeletons) skeletonMap.set(s.id, s);
  const index = {
    version: 1,
    game: 'rezoriri',
    title: 'レゾナンスリリウム',
    characters,
    stories: storyEntries,
    skeletons: [...skeletonMap.values()],
    images: [],
    audio: [],
    stats: {
      characters: characters.length - 1,
      stories: storyEntries.length,
      portraits: characters.reduce((t, c) => t + c.portraits.length, 0),
      cg: characters.reduce((t, c) => t + c.cg.length, 0),
    },
    meta: {
      bundledManifestAt: new Date().toISOString(),
      bundleCount: manifestNames.length,
      scriptCount: storyEntries.length,
      cgSpineCount: Object.keys(input.spineModels || {}).length,
    },
  };
  // Re-key compiled stories by library story id so callers can write library/stories/<fileId>.json directly.
  const byFileId: Record<string, CompiledStory> = {};
  for (const [sid, c] of Object.entries(storiesByScript)) byFileId[storyFileId(sid)] = c;

  return {
    index,
    groupsFile: { groups },
    stories: byFileId,
  };
}

/** Refresh portrait slots & character download flags in a library index using local state. */
export function refreshLibraryFlags(index: any, hasLocalFile: (relFile: string) => boolean): void {
  for (const c of index.characters || []) {
    if (c.id === 'main') continue;
    for (const p of c.portraits || []) {
      if (p.file) p.downloaded = hasLocalFile(p.file);
    }
    for (const m of c.motions || []) {
      m.downloaded = !!(m.skel && hasLocalFile(m.skel) && m.atlas && hasLocalFile(m.atlas));
    }
    for (const cg of c.cg || []) {
      cg.downloaded = hasLocalFile(cg.file);
    }
    for (const v of c.voices || []) {
      v.downloaded = hasLocalFile(v.file);
    }
    c.collected = c.portraits.some((p: any) => p.downloaded) && (c.cg.length === 0 || c.cg.some((x: any) => x.downloaded));
    for (const s of index.stories || []) {
      if (s.character === c.id || (s.characters || []).includes(c.id)) {
        // voiceSaved updated by collect
        if (s.voiceTotal > 0 && s.voiceSaved === undefined) s.voiceSaved = 0;
      }
    }
  }
}
