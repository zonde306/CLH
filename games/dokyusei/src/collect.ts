import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_DATA_ROOT, DEFAULT_PROXY, RESOURCE_VERSION,
  readJson, resolvePaths, writeJsonAtomic, writeSeedArchive,
} from './config.ts';
import {
  buildRowMap, compileEpisode, findRootStarts, resolveAnimFrames, traceChain,
  type CompiledStory, type CompilerContext, type ScriptRow,
} from './story-compiler.ts';

export interface MasterChar {
  m_chara_id: number;
  m_chara_name?: string;
  m_chara_full_name?: string;
  m_chara_text?: string;
  intro_scenario_id?: number;
  h_scenario_id?: number;
  active_flag?: number;
}

export interface MasterCard {
  m_chara_id: number;
  rarity?: number;
  cutin_res_path?: string;
  icon_res_path?: string;
}

export interface MasterScenario {
  m_scenario_id: number;
  scenario_start_id: number;
  scenario_res_path: string;
}

export interface MasterCharaEvent {
  m_chara_id: number;
  event_id: number;
  event_like_count: number;
}

export interface MasterVoice {
  m_chara_id: number;
  voice_id?: number;
  voice_res_path?: string;
  [key: string]: unknown;
}

interface MediaIndex {
  images: Record<string, { file: string; width?: number; height?: number }>;
  voices: Record<string, Array<{ clip: string; file: string }>>;
  extraVoices?: Array<{ clip: string; file: string }>;
  bgm: Record<string, string>;
  se: Record<string, string>;
  scriptIndex?: Record<string, { file: string; size: number }>;
}

export interface StoryMetaOut {
  id: string;
  title: string;
  file: string;
  category: string;
  categoryLabel: string;
  tags: string[];
  adult: boolean;
  characters: string[];
  character: string;
  dialogue: string;
  downloaded: boolean;
  complete: boolean;
  builtIn: true;
  voiceTotal: number;
  voiceSaved: number;
  sortOrder: number;
  sourceBundle: string;
  startId: number;
}

export interface MotionItem {
  id: string;
  file: string;
  label: string;
  kind: 'frames';
  frames: string[];
  fps: number;
  animations: string[];
}

export interface CharacterOut {
  id: string;
  name: string;
  shortName: string;
  desc: string;
  icon: string;
  collected: boolean;
  hasDynamicCg: boolean;
  portraits: Array<{ phase: string; label: string; file: string }>;
  cg: Array<{ file: string; label: string }>;
  motions: MotionItem[];
  voices: Array<{ file: string; label: string; group: string }>;
  storyIds: string[];
}

export interface LibraryIndex {
  version: number;
  game: string;
  updatedAt: string;
  characters: CharacterOut[];
  stories: StoryMetaOut[];
  stats: Record<string, number>;
}

export function cleanMasterText(raw: unknown): string {
  return String(raw ?? '').replace(/<[^>]+>/g, '').replace(/\\n/g, '\n').trim();
}

function storyIdForExtra(bundleBase: string, startId: number): string {
  const b = bundleBase.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `x-${b}-${startId}`;
}

function motionAnimations(): string[] {
  return ['标准速度 (12fps)', '慢速 (8fps)', '快速 (20fps)'];
}

export function stripStory(c: CompiledStory): Omit<CompiledStory, 'referencedImages' | 'animeKeys' | 'hStillCount'> {
  return {
    id: c.id,
    title: c.title,
    category: c.category,
    categoryLabel: c.categoryLabel,
    adult: c.adult,
    characterId: c.characterId,
    charIds: c.charIds,
    anims: c.anims,
    steps: c.steps,
  };
}

interface ScenarioClassify {
  category: string;
  categoryLabel: string;
  adult: boolean;
  sortOrder: number;
  title: string;
  ownerCid: number | null;
}

function classifyScenario(
  s: MasterScenario,
  bundleLower: string,
  chain: ScriptRow[],
  ctxMaps: {
    likeByScenario: Map<number, number>;
    charByLikeScenario: Map<number, number>;
    introToChar: Map<number, number>;
    hToChar: Map<number, number>;
    charaById: Map<number, MasterChar>;
  },
): ScenarioClassify {
  const { likeByScenario, charByLikeScenario, introToChar, hToChar, charaById } = ctxMaps;
  const mChr = /^chr(\d{5})_script$/.exec(bundleLower);
  const mMin = /^min(\d{5})_script$/.exec(bundleLower);
  const mEvt = /^evt(\d{5})_script$/.exec(bundleLower);
  const scId = Number(s.m_scenario_id);
  const startId = Number(s.scenario_start_id);

  let ownerCid: number | null = mChr ? Number(mChr[1]) : mMin ? Number(mMin[1]) : null;
  if (likeByScenario.has(scId)) ownerCid = charByLikeScenario.get(scId) || ownerCid;
  if (introToChar.has(scId)) ownerCid = introToChar.get(scId)!;
  if (hToChar.has(scId)) ownerCid = hToChar.get(scId)!;
  if (ownerCid && !charaById.has(ownerCid)) ownerCid = null;

  if (mEvt && ownerCid === null) {
    const cand = Number(mEvt[1]);
    const mc = charaById.get(cand);
    if (mc) {
      const norm = (str: string) => str.replace(/[\s　]+/g, '');
      const cname = norm(String(mc.m_chara_name || ''));
      const speakers = new Set(chain.filter(r => String(r.ADVENT_TYPE).toUpperCase() === 'TALK').map(r => norm(String(r.CHARA_NAME || ''))));
      if (cname && speakers.has(cname)) ownerCid = cand;
    }
  }

  const charName = ownerCid ? (charaById.get(ownerCid)?.m_chara_name || String(ownerCid)) : '';
  if (introToChar.has(scId)) {
    return { category: 'intro', categoryLabel: '初见剧情', adult: false, sortOrder: 100, title: `${charName}・初见剧情`, ownerCid };
  }
  if (likeByScenario.has(scId)) {
    const lv = likeByScenario.get(scId)!;
    return { category: 'affection', categoryLabel: '好感度剧情', adult: false, sortOrder: 200 + lv, title: `${charName}・好感度 ${lv}`, ownerCid };
  }
  if (hToChar.has(scId)) {
    return { category: 'h', categoryLabel: 'H 场景', adult: true, sortOrder: 600, title: `${charName}・H 场景`, ownerCid };
  }
  if (mChr) {
    return { category: 'bond', categoryLabel: '角色剧情', adult: false, sortOrder: 900 + (startId % 10000), title: `${charName}・剧情 ${startId}`, ownerCid };
  }
  if (mMin) {
    return { category: 'mini', categoryLabel: '迷你剧情', adult: false, sortOrder: 1200 + (startId % 10000), title: `${charName}・迷你剧情 ${startId}`, ownerCid };
  }
  if (bundleLower.startsWith('tut')) {
    return { category: 'main', categoryLabel: '教学剧情', adult: false, sortOrder: 10 + scId, title: `教学剧情 ${scId}`, ownerCid: null };
  }
  return { category: 'event', categoryLabel: '活动剧情', adult: false, sortOrder: 2000 + (scId % 1000000), title: `${charName ? `${charName}・` : ''}活动剧情 ${scId}`, ownerCid };
}

export async function compileAll(
  root = DEFAULT_DATA_ROOT,
  opts: { onProgress?: (message: string, done?: number, total?: number) => void } = {},
): Promise<{ state: string; stories: number; characters: number; images: number; voices: number; bgm: number }> {
  const paths = resolvePaths(root);
  const progress = opts.onProgress || (() => {});
  progress('读取导出媒体与主数据表…', 0, 1);

  const media = readJson<MediaIndex>(paths.mediaIndexFile);
  const chara = readJson<MasterChar[]>(path.join(paths.masterCacheDir, 'M_chara.json'), []);
  const cards = readJson<MasterCard[]>(path.join(paths.masterCacheDir, 'M_card.json'), []);
  const scenarios = readJson<MasterScenario[]>(path.join(paths.masterCacheDir, 'M_scenario.json'), []);
  const charaEvents = readJson<MasterCharaEvent[]>(path.join(paths.masterCacheDir, 'M_chara_event.json'), []);
  const masterVoices = readJson<MasterVoice[]>(path.join(paths.masterCacheDir, 'M_voice.json'), []);

  const charaById = new Map<number, MasterChar>();
  for (const c of chara) {
    const id = Number(c.m_chara_id);
    if (Number.isFinite(id) && id > 0 && !charaById.has(id)) charaById.set(id, c);
  }

  const likeByScenario = new Map<number, number>();
  const charByLikeScenario = new Map<number, number>();
  for (const e of charaEvents) {
    likeByScenario.set(Number(e.event_id), Number(e.event_like_count));
    charByLikeScenario.set(Number(e.event_id), Number(e.m_chara_id));
  }

  const introToChar = new Map<number, number>();
  const hToChar = new Map<number, number>();
  for (const c of charaById.values()) {
    if (Number(c.intro_scenario_id) > 0) introToChar.set(Number(c.intro_scenario_id), c.m_chara_id);
    if (Number(c.h_scenario_id) > 0) hToChar.set(Number(c.h_scenario_id), c.m_chara_id);
  }

  // Index images by prefixes once for fast CG/motion association
  const animeBases: string[] = [];
  const hStlByCode = new Map<string, string[]>();
  for (const k of Object.keys(media.images)) {
    if (/^anime_[a-z0-9_]+1$/.test(k)) animeBases.push(k.slice(0, -1));
    if (k.startsWith('h_stl_')) {
      const m = /^h_stl_(\d{5})/.exec(k);
      if (m) {
        const arr = hStlByCode.get(m[1]) || [];
        arr.push(media.images[k].file);
        hStlByCode.set(m[1], arr);
      }
    }
  }
  animeBases.sort();
  const animeByCharCode = new Map<string, string[]>();
  for (const base of animeBases) {
    const m = /^anime_(\d{5})/.exec(base);
    if (!m) continue;
    const arr = animeByCharCode.get(m[1]) || [];
    arr.push(base);
    animeByCharCode.set(m[1], arr);
  }

  // Group cutins and icons per character from M_card (sorted by rarity ascending)
  const cutinsByChar = new Map<number, string[]>();
  const iconsByChar = new Map<number, string[]>();
  const cardMap = new Map<number, MasterCard[]>();
  for (const c of cards) {
    const cid = Number(c.m_chara_id);
    const arr = cardMap.get(cid) || [];
    arr.push(c);
    cardMap.set(cid, arr);
  }
  for (const [cid, list] of cardMap) {
    const sorted = [...list].sort((a, b) => Number(a.rarity || 0) - Number(b.rarity || 0));
    const seenCut = new Set<string>();
    const seenIcon = new Set<string>();
    const cuts: string[] = [];
    const icons: string[] = [];
    for (const c of sorted) {
      const cut = String(c.cutin_res_path || '').trim().toLowerCase();
      if (cut && !seenCut.has(cut) && media.images[cut]) { seenCut.add(cut); cuts.push(media.images[cut].file); }
      const ic = String(c.icon_res_path || '').trim().toLowerCase();
      if (ic && !seenIcon.has(ic) && media.images[ic]) { seenIcon.add(ic); icons.push(media.images[ic].file); }
    }
    cutinsByChar.set(cid, cuts);
    iconsByChar.set(cid, icons);
  }

  // Group M_voice by character once
  const voicesByCharId = new Map<number, MasterVoice[]>();
  for (const v of masterVoices) {
    const cid = Number(v.m_chara_id);
    const arr = voicesByCharId.get(cid) || [];
    arr.push(v);
    voicesByCharId.set(cid, arr);
  }

  const ctx: CompilerContext = { media: { images: media.images, bgm: media.bgm, se: media.se } };
  const classifyMaps = { likeByScenario, charByLikeScenario, introToChar, hToChar, charaById };

  const scenariosByBundle = new Map<string, MasterScenario[]>();
  for (const s of scenarios) {
    const b = String(s.scenario_res_path || '').trim();
    if (!b) continue;
    const list = scenariosByBundle.get(b) || [];
    list.push(s);
    scenariosByBundle.set(b, list);
  }

  const allStoryMeta: StoryMetaOut[] = [];
  const storiesByChar = new Map<string, StoryMetaOut[]>();
  const mainStories: StoryMetaOut[] = [];
  const cgSetByChar = new Map<string, Set<string>>();
  const motionSetByChar = new Map<string, Set<string>>();
  const getCgSet = (key: string): Set<string> => {
    let s = cgSetByChar.get(key);
    if (!s) { s = new Set<string>(); cgSetByChar.set(key, s); }
    return s;
  };
  const getMotionSet = (key: string): Set<string> => {
    let s = motionSetByChar.get(key);
    if (!s) { s = new Set<string>(); motionSetByChar.set(key, s); }
    return s;
  };
  const usedStoryIds = new Set<string>();

  const scriptBundles = Object.keys(media.scriptIndex || {}).sort();
  const bundlesToProcess: Array<{ bundle: string; relFile: string }> = scriptBundles.length
    ? scriptBundles.map(b => ({ bundle: b, relFile: media.scriptIndex![b].file }))
    : (fs.existsSync(paths.scriptCacheDir) ? fs.readdirSync(paths.scriptCacheDir).filter(f => f.endsWith('.json')).sort().map(f => ({
      bundle: f.slice(0, -5),
      relFile: `cache/scripts/${f}`,
    })) : []);

  let compiledCount = 0;
  let fileWriteBatch: Array<{ file: string; data: unknown }> = [];

  const flushBatch = async () => {
    const batch = fileWriteBatch;
    fileWriteBatch = [];
    let idx = 0;
    const worker = async () => {
      while (idx < batch.length) {
        const item = batch[idx++];
        await writeFileAtomicAsync(item.file, item.data);
      }
    };
    await Promise.all(Array.from({ length: Math.min(24, batch.length) }, () => worker()));
  };

  for (let bi = 0; bi < bundlesToProcess.length; bi++) {
    const { bundle, relFile } = bundlesToProcess[bi];
    const rows = readJson<ScriptRow[]>(path.join(paths.root, relFile), []);
    if (!rows.length) continue;
    const map = buildRowMap(rows);
    const bundleLower = bundle.toLowerCase();
    const mChr = /^chr(\d{5})_script$/.exec(bundleLower);
    const mMin = /^min(\d{5})_script$/.exec(bundleLower);

    const scenList = (scenariosByBundle.get(bundle) || scenariosByBundle.get(bundleLower) || [])
      .slice()
      .sort((a, b) => Number(a.scenario_start_id) - Number(b.scenario_start_id) || Number(a.m_scenario_id) - Number(b.m_scenario_id));
    const coveredStarts = new Set<number>();
    const usedInBundle = new Set<string>();

    const emit = (compiled: CompiledStory, startId: number, meta: { id?: string; sortOrder: number }, ownerCid: number | null, sourceBundle: string) => {
      if (compiled.steps.length === 0) return;
      const sig = compiled.steps.map(s => `${s.sourceId}:${s.text.slice(0, 6)}`).join(',');
      if (usedInBundle.has(sig)) return;
      usedInBundle.add(sig);
      let sid = meta.id || storyIdForExtra(sourceBundle, startId);
      if (usedStoryIds.has(sid)) sid = `${sid}-${sourceBundle.replace(/[^a-z0-9]/g, '').slice(-6)}`;
      if (usedStoryIds.has(sid)) return;
      usedStoryIds.add(sid);
      compiled.id = sid;
      const ownerStr = ownerCid && ownerCid > 0 ? String(ownerCid) : 'main';
      const outMeta: StoryMetaOut = {
        id: sid,
        title: compiled.title,
        file: `stories/${sid}.json`,
        category: compiled.category,
        categoryLabel: compiled.categoryLabel,
        tags: compiled.adult && compiled.category === 'h' ? ['H 场景', '成人'] : [compiled.categoryLabel],
        adult: compiled.adult,
        characters: ownerCid && ownerCid > 0 ? [ownerStr] : [],
        character: ownerCid && ownerCid > 0 ? ownerStr : '',
        dialogue: String(compiled.steps.filter(s => s.text.trim().length > 0).length),
        downloaded: true,
        complete: true,
        builtIn: true,
        voiceTotal: 0,
        voiceSaved: 0,
        sortOrder: meta.sortOrder,
        sourceBundle: sourceBundle.toLowerCase(),
        startId,
      };
      allStoryMeta.push(outMeta);
      if (ownerCid && ownerCid > 0) {
        const arr = storiesByChar.get(ownerStr) || [];
        arr.push(outMeta);
        storiesByChar.set(ownerStr, arr);
      } else {
        mainStories.push(outMeta);
      }

      const code = ownerCid ? String(ownerCid).padStart(5, '0') : '';
      const cgSet = getCgSet(ownerStr);
      for (const rf of compiled.referencedImages) {
        if (rf.includes('cutin_') || /bg\d+\.webp$/i.test(rf)) continue;
        cgSet.add(rf);
      }
      for (const f of hStlByCode.get(code) || []) cgSet.add(f);
      const mSet = getMotionSet(ownerStr);
      for (const ak of compiled.animeKeys) mSet.add(ak);

      compiledCount++;
      fileWriteBatch.push({ file: path.join(paths.storiesDir, `${sid}.json`), data: stripStory(compiled) });
    };

    for (const s of scenList) {
      const startId = Number(s.scenario_start_id);
      coveredStarts.add(startId);
      const chain = traceChain(map, startId);
      const cl = classifyScenario(s, bundleLower, chain, classifyMaps);
      const compiled = compileEpisode(String(s.m_scenario_id), chain, {
        category: cl.category,
        categoryLabel: cl.categoryLabel,
        adult: cl.adult,
        title: cl.title,
        characterId: cl.ownerCid ? String(cl.ownerCid) : undefined,
      }, ctx);
      emit(compiled, startId, { id: String(s.m_scenario_id), sortOrder: cl.sortOrder }, cl.ownerCid, bundleLower);
    }

    if (!mChr || scenList.length === 0 || scenList.length < 6) {
      const roots = findRootStarts(map).filter(id => !coveredStarts.has(id)).sort((a, b) => a - b);
      let extraN = 0;
      for (const startId of roots) {
        if (extraN >= 40) break;
        const chain = traceChain(map, startId);
        const talkCount = chain.reduce((acc, r) => acc + (String(r.ADVENT_TYPE).toUpperCase() === 'TALK' ? 1 : 0), 0);
        if (talkCount < 8) continue;
        extraN++;
        const ownerCid = mChr && charaById.has(Number(mChr[1])) ? Number(mChr[1]) : mMin && charaById.has(Number(mMin[1])) ? Number(mMin[1]) : null;
        const charName = ownerCid ? (charaById.get(ownerCid)?.m_chara_name || '') : '';
        const categoryLabel = ownerCid ? '角色本篇' : '本篇剧情';
        const title = charName ? `${charName}・本篇 ${startId}` : `本篇剧情 ${bundleLower.replace(/_script$/, '')}-${startId}`;
        const compiled = compileEpisode('', chain, { category: 'main', categoryLabel, title, adult: false, characterId: ownerCid ? String(ownerCid) : undefined }, ctx);
        emit(compiled, startId, { sortOrder: 800 + extraN }, ownerCid, bundleLower);
      }
    }

    if (fileWriteBatch.length >= 160) await flushBatch();
    if (bi % 40 === 0 || bi === bundlesToProcess.length - 1) {
      progress(`编译剧情链：${bi + 1}/${bundlesToProcess.length} 个剧本包（已生成 ${compiledCount} 篇）`, bi + 1, bundlesToProcess.length);
      await new Promise<void>(r => setImmediate(r));
    }
  }

  await flushBatch();

  if (fs.existsSync(paths.storiesDir)) {
    const valid = new Set(allStoryMeta.map(s => `${s.id}.json`));
    for (const f of fs.readdirSync(paths.storiesDir)) {
      if (f.endsWith('.json') && !valid.has(f)) {
        try { fs.unlinkSync(path.join(paths.storiesDir, f)); } catch { /* ignore */ }
      }
    }
  }

  progress('组装角色卡、语音、动态 CG 与立绘目录…', 0, 1);

  const characters: CharacterOut[] = [];
  for (const cid of [...charaById.keys()].sort((a, b) => a - b)) {
    const mc = charaById.get(cid)!;
    const idStr = String(cid);
    const ownedStories = (storiesByChar.get(idStr) || []).sort((a, b) => a.sortOrder - b.sortOrder || Number(a.id) - Number(b.id));
    if (ownedStories.length === 0 && !cutinsByChar.get(cid)?.length) continue;
    const fullName = cleanMasterText(mc.m_chara_full_name) || cleanMasterText(mc.m_chara_name) || idStr;
    const shortName = cleanMasterText(mc.m_chara_name) || fullName;
    const icons = iconsByChar.get(cid) || [];
    const cutins = (cutinsByChar.get(cid) || []).slice(0, 12);
    const portraits: CharacterOut['portraits'] = cutins.map((file, i) => ({
      phase: `cut-${i}`, label: i === 0 ? '默认立绘' : `立绘服装/差分 ${i + 1}`, file,
    }));
    if (icons[0]) portraits.push({ phase: 'icon', label: '角色头像', file: icons[0] });

    const code = String(cid).padStart(5, '0');
    const cgFiles = [...getCgSet(idStr)];
    cgFiles.sort((a, b) => {
      const ah = a.includes('h_stl_') ? 0 : 1;
      const bh = b.includes('h_stl_') ? 0 : 1;
      return ah - bh || a.localeCompare(b);
    });
    const cg = cgFiles.slice(0, 90).map((file, i) => ({ file, label: `${file.includes('h_stl_') ? 'H CG' : 'CG'} ${i + 1}` }));

    const mSet = getMotionSet(idStr);
    for (const base of animeByCharCode.get(code) || []) mSet.add(base);
    const motions: MotionItem[] = [];
    for (const base of [...mSet].sort().slice(0, 48)) {
      const frames = resolveAnimFrames(ctx, base);
      if (frames.length < 2) continue;
      motions.push({
        id: `anim-${base}`,
        file: `anim-${base}`,
        label: `${base}（${frames.length} 帧）`,
        kind: 'frames',
        frames,
        fps: 12,
        animations: motionAnimations(),
      });
    }

    const voices: CharacterOut['voices'] = [];
    const seenVoice = new Set<string>();
    for (const v of voicesByCharId.get(cid) || []) {
      const vb = String(v.voice_res_path || '').trim().toLowerCase();
      const items = media.voices[vb] || [];
      for (let j = 0; j < items.length; j++) {
        const item = items[j];
        if (seenVoice.has(item.file)) continue;
        seenVoice.add(item.file);
        const num = v.voice_id != null ? String(v.voice_id) : vb;
        voices.push({ file: item.file, label: `语音 ${String(num).padStart(2, '0')}${items.length > 1 ? `-${j + 1}` : ''}`, group: '角色语音' });
      }
    }
    if (!voices.length) {
      for (const [vb, items] of Object.entries(media.voices)) {
        if (vb.startsWith(`vo${code}_`) || vb.startsWith(`vo_${code}`)) {
          for (const item of items) {
            if (!seenVoice.has(item.file)) { seenVoice.add(item.file); voices.push({ file: item.file, label: `语音 ${voices.length + 1}`, group: vb }); }
          }
        }
      }
    }
    voices.sort((a, b) => a.label.localeCompare(b.label, 'ja'));

    characters.push({
      id: idStr,
      name: fullName,
      shortName,
      desc: cleanMasterText(mc.m_chara_text).slice(0, 120),
      icon: icons[0] || '',
      collected: true,
      hasDynamicCg: motions.length > 0,
      portraits,
      cg,
      motions,
      voices: voices.slice(0, 160),
      storyIds: ownedStories.map(s => s.id),
    });
  }

  const mainSorted = mainStories.sort((a, b) => a.sortOrder - b.sortOrder);
  const mainIcon = characters.find(c => c.icon)?.icon || '';
  characters.push({
    id: 'main',
    name: '总览 · 活动与本篇剧情',
    shortName: '总览',
    desc: '未归属于单一角色的活动剧情、教学剧情与本篇剧情总览',
    icon: mainIcon,
    collected: true,
    hasDynamicCg: false,
    portraits: mainIcon ? [{ phase: 'cut-0', label: '默认立绘', file: mainIcon }] : [],
    cg: [],
    motions: [],
    voices: [],
    storyIds: mainSorted.map(s => s.id),
  });

  const catalogStories = [...allStoryMeta].sort((a, b) => {
    const ca = a.characters[0] || '';
    const cb = b.characters[0] || '';
    if (ca !== cb) {
      if (!ca) return 1;
      if (!cb) return -1;
      return Number(ca) - Number(cb) || ca.localeCompare(cb);
    }
    return a.sortOrder - b.sortOrder || Number(a.id) - Number(b.id) || a.id.localeCompare(b.id);
  });

  const indexData: LibraryIndex = {
    version: 1,
    game: 'dokyusei',
    updatedAt: new Date().toISOString(),
    characters,
    stories: catalogStories,
    stats: {
      characters: characters.length - 1,
      stories: catalogStories.length,
      images: Object.keys(media.images).length,
      voiceClips: Object.values(media.voices).reduce((n, arr) => n + arr.length, 0),
      bgm: Object.keys(media.bgm).length,
    },
  };
  writeJsonAtomic(paths.indexFile, indexData);
  writeJsonAtomic(paths.metaCatalogFile, { version: 1, game: 'dokyusei', stories: catalogStories });
  writeJsonAtomic(paths.projectFile, { version: 1, id: 'dokyusei', adapter: 'dokyusei', name: '同級生 あわい' });

  const gameRoot = path.resolve(__dirname, '..');
  writeSeedArchive(gameRoot, {
    'library/index.json': indexData,
    'metadata/catalog.json': { version: 1, game: 'dokyusei', stories: catalogStories },
  });
  linkSharedLibrary(paths.root, DEFAULT_DATA_ROOT);

  progress(`完成：${indexData.stats.characters} 位角色、${indexData.stats.stories} 篇剧本、${indexData.stats.images} 张图片、${indexData.stats.voiceClips} 条语音`, 1, 1);
  return {
    state: 'done',
    stories: indexData.stats.stories,
    characters: indexData.stats.characters,
    images: indexData.stats.images,
    voices: indexData.stats.voiceClips,
    bgm: Object.keys(media.bgm).length,
  };
}

async function writeFileAtomicAsync(file: string, data: unknown): Promise<void> {
  const fsp = fs.promises;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await fsp.writeFile(tmp, JSON.stringify(data));
  await fsp.rename(tmp, file);
}

function linkDirMissing(srcDir: string, dstDir: string): void {
  try {
    if (!fs.existsSync(srcDir) || path.resolve(srcDir) === path.resolve(dstDir)) return;
    fs.mkdirSync(dstDir, { recursive: true });
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, ent.name);
      const d = path.join(dstDir, ent.name);
      if (ent.isDirectory()) linkDirMissing(s, d);
      else if (ent.isFile() && !fs.existsSync(d)) {
        try { fs.linkSync(s, d); } catch {
          try { fs.copyFileSync(s, d); } catch { /* ignore */ }
        }
      }
    }
  } catch { /* ignore */ }
}

export function linkSharedLibrary(targetRoot: string, canonicalRoot: string): void {
  if (path.resolve(targetRoot) === path.resolve(canonicalRoot)) return;
  for (const sub of ['library/images', 'library/audio', 'library/stories']) {
    linkDirMissing(path.join(canonicalRoot, sub), path.join(targetRoot, sub));
  }
}

export async function runPythonPipeline(
  root: string,
  opts: { proxy?: string; workers?: number; onProgress?: (message: string, done?: number, total?: number) => void } = {},
): Promise<void> {
  const scriptPath = path.resolve(__dirname, '..', 'python', 'pipeline.py');
  const progressLog = path.join(resolvePaths(root).stateDir, 'pipeline_progress.jsonl');
  const stderrLog = path.join(resolvePaths(root).stateDir, 'pipeline_stderr.log');
  fs.mkdirSync(path.dirname(progressLog), { recursive: true });
  const py = process.env.VAULT_PYTHON || process.env.PYTHON || 'python';
  const args = [
    scriptPath, '--root', root, '--proxy', opts.proxy || DEFAULT_PROXY,
    '--resource', RESOURCE_VERSION, '--workers', String(opts.workers || 28),
    '--progress-log', progressLog, '--stderr-log', stderrLog,
  ];
  const child = spawn(py, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let lastPos = 0;
  const reportFromLog = () => {
    try {
      const content = fs.readFileSync(progressLog, 'utf8');
      if (content.length <= lastPos) return;
      lastPos = content.length;
      const lines = content.trim().split(/\r?\n/).filter(Boolean);
      for (const line of lines.slice(-3)) {
        try {
          const obj = JSON.parse(line) as { message?: string; checked?: number; targets?: number };
          if (obj.message) opts.onProgress?.(obj.message, obj.checked, obj.targets);
        } catch { /* partial line */ }
      }
    } catch { /* ignore */ }
  };
  const timer = setInterval(reportFromLog, 1500);
  await new Promise<void>((resolve, reject) => {
    let errTail = '';
    child.stderr?.on('data', d => { errTail = (errTail + String(d)).slice(-800); });
    child.on('error', err => { clearInterval(timer); reject(err); });
    child.on('close', code => {
      clearInterval(timer);
      reportFromLog();
      if (code === 0) resolve();
      else reject(new Error(`资产下载/导出脚本退出码 ${code}：${errTail}`));
    });
  });
}

export async function collect(
  root = DEFAULT_DATA_ROOT,
  opts: { proxy?: string; workers?: number; skipDownload?: boolean; onProgress?: (message: string, done?: number, total?: number) => void } = {},
): Promise<{ state: string; stories: number; characters: number; images: number; voices: number; bgm: number }> {
  const paths = resolvePaths(root);
  if (!opts.skipDownload) await runPythonPipeline(paths.root, opts);
  const r = await compileAll(paths.root, { onProgress: opts.onProgress });
  linkSharedLibrary(paths.root, DEFAULT_DATA_ROOT);
  return r;
}
