import fs from 'node:fs';
import path from 'node:path';
import { BUNDLES, libraryDir } from './config.ts';
import { getBundleConfig, findPackKeyForPath, fetchPackJson, findClassInstances, findAsset } from './bundles.ts';
import { fetchTable, type TableRow } from './tables.ts';
import { allStandNames, modelInfo, skeletonDescriptor, ensureStandModel } from './models.ts';
import { iconRelForResHead, bgRelForName, voiceRelForPath, cgRelForId, ensureImage, ensureVoice } from './media.ts';
import { writeJsonAtomic, mapLimit } from './source.ts';

export interface CompiledActorSlot {
  key: string;
  model: string; // skeleton id ('m<name>')
  modelName: string;
  anim: string;
  pos: number; // -1 left, 0 center, 1 right
  scale: number;
}

export interface CompiledLine {
  id: number;
  speaker: string;
  text: string;
  narration: boolean;
  bg: string;
  voice: string;
  zoom: number;
  camX: number;
  camY: number;
  models: CompiledActorSlot[];
  primaryCharId?: string;
}

export interface StoryFile {
  id: string;
  title: string;
  subtitle: string;
  kind: 'h' | 'prologue' | 'side';
  category: string;
  lines: CompiledLine[];
}

export interface ImageJob { path: string; rel: string }
export interface StoryJobRef { rawPath: string }

interface PlanCharacter {
  id: string;
  name: string;
  jpName: string;
  bio: string;
  icon: string;
  collected: boolean;
  portraits: Array<{ phase: string; label: string; model: string }>;
  cg: Array<{ file: string; label?: string }>;
  motions: Array<Record<string, unknown>>;
  voices: Array<{ file: string; label: string; group: string }>;
  _voiceRel: string[];
}

export interface CatalogPlan {
  storiesMeta: Array<Record<string, unknown>>;
  storyFiles: Map<string, StoryFile>; // key = story metadata id
  characters: PlanCharacter[];
  skeletons: Array<Record<string, unknown>>;
  modelJobs: string[];
  imageJobs: ImageJob[];
  voiceJobs: string[]; // full Voice/... paths
}

const SLOT_POS: number[][] = [[0], [-1, 1], [-1, 0, 1]];

function str(v: unknown): string { return v == null ? '' : String(v); }
function num(v: unknown, def = 0): number { const n = Number(v); return Number.isFinite(n) ? n : def; }

export async function buildCatalogPlan(root: string, onProgress?: (msg: string) => void): Promise<CatalogPlan> {
  onProgress?.('正在读取日服配置表…');
  const [storyInfo, knightInfo, knightSkin, simpleInfo, talkInfo, thumbInfo] = await Promise.all([
    fetchTable(root, 'story_info'),
    fetchTable(root, 'knight_info'),
    fetchTable(root, 'knight_skin_info'),
    fetchTable(root, 'story_simple_info'),
    fetchTable(root, 'story_talk_simple'),
    fetchTable(root, 'story_thumbnail_info'),
  ]);

  const imageCfg = await getBundleConfig(root, BUNDLES.images);
  const voiceMainCfg = await getBundleConfig(root, BUNDLES.voiceMain);
  const voiceSubCfg = await getBundleConfig(root, BUNDLES.voiceSub);
  const storyHCfg = await getBundleConfig(root, BUNDLES.storyH);
  const prologueCfg = await getBundleConfig(root, BUNDLES.storyPrologue);

  const modelNames = new Set(allStandNames());
  const modelNameSet = modelNames;
  const normalStands = allStandNames().filter(n => Number(n) < 1000000);

  const ksById = new Map<number, TableRow>();
  const ksByKId = new Map<number, TableRow>();
  const ksByRes = new Map<string, TableRow>();
  for (const r of knightSkin) {
    const id = num(r.id, -1);
    if (id >= 0 && !ksById.has(id)) ksById.set(id, r);
    const kid = num(r.knight_id, -1);
    if (kid >= 0 && !ksByKId.has(kid)) ksByKId.set(kid, r);
    const res = str(r.res_draw);
    if (res && !ksByRes.has(res)) ksByRes.set(res, r);
  }
  const kiBySkin = new Map<number, TableRow>();
  for (const r of knightInfo) {
    const sid = num(r.skin_id, -1);
    if (sid >= 0 && !kiBySkin.has(sid)) kiBySkin.set(sid, r);
  }

  const lookupSkin = (skinId: number): TableRow | undefined => ksById.get(skinId) || ksByKId.get(skinId);
  const modelForSkinRow = (r: TableRow | undefined): string => {
    if (!r) return '';
    const res = str(r.res_draw);
    if (modelNameSet.has(res)) return res;
    const idStr = str(r.id);
    if (modelNameSet.has(idStr)) return idStr;
    return '';
  };

  const hasVoiceCdn = (fullPath: string): boolean =>
    Boolean(findAsset(voiceMainCfg, BUNDLES.voiceMain, fullPath) || findAsset(voiceSubCfg, BUNDLES.voiceSub, fullPath));

  // Image paths index for StoryThumbnail
  const thumbPathById = new Map<string, string>();
  for (const v of Object.values(imageCfg.paths)) {
    const p = v[0];
    if (!p.includes('Thumbnail/') || p.includes('spriteFrame') || p.includes('texture')) continue;
    const seg = p.split('/').pop() || '';
    if (/^\d+$/.test(seg) && !thumbPathById.has(seg)) thumbPathById.set(seg, p);
  }

  const imageJobs = new Map<string, ImageJob>();
  const addImageJob = (bundlePath: string, rel: string) => { imageJobs.set(rel, { path: bundlePath, rel }); };
  const voiceJobs = new Set<string>();

  // Build character shells first
  const charMap = new Map<string, PlanCharacter>();
  for (const st of normalStands) {
    const ks = ksByRes.get(st);
    const resHead = str(ks?.res_head || st);
    const ki = ks ? kiBySkin.get(num(ks.id, -1)) : undefined;
    const name = str(ki?.name || ks?.name || st);
    const iconRel = iconRelForResHead(resHead);
    addImageJob(`icon/knight/${resHead}`, iconRel);
    const playerRel = cgRelForId(`player-${resHead}`);
    addImageJob(`Player/${resHead}`, playerRel);
    const mi = modelInfo(st);
    charMap.set('c' + st, {
      id: 'c' + st, name, jpName: str(ks?.name || name), bio: str(ki?.desc || ks?.desc || ''),
      icon: iconRel, collected: true,
      portraits: [{ phase: 'default', label: '动态立绘', model: 'm' + st }],
      cg: [{ file: playerRel, label: `${name} 立绘写真` }],
      motions: [{
        file: `motion-${st}`, label: '动态立绘动作', kind: 'portrait', model: 'm' + st,
        defaultAnimation: mi.defaultAnimation, animations: mi.animations,
        files: { skel: `models/${st}/skeleton.skel`, atlas: `models/${st}/atlas.atlas` },
      }],
      voices: [], _voiceRel: [],
    });
  }

  // Group H stories via story_thumbnail_info
  const groupMap = new Map<number, TableRow[]>();
  for (const r of thumbInfo) {
    const g = num(r.group, 0);
    if (!g) continue;
    if (!groupMap.has(g)) groupMap.set(g, []);
    groupMap.get(g)!.push(r);
  }
  const hModelToHeroId = new Map<string, string>();
  const storyToHeroId = new Map<string, string>();
  for (const [g, rows] of Array.from(groupMap.entries()).sort((a, b) => a[0] - b[0])) {
    rows.sort((a, b) => num(a.pre_id, 0) - num(b.pre_id, 0) || num(a.id, 0) - num(b.id, 0));
    const heroId = `h${g}`;
    const firstStoryId = str(rows[0].story_id);
    const firstKs = ksById.get(num(firstStoryId, -1));
    const hName = str(firstKs?.name || firstStoryId);
    const portraits: PlanCharacter['portraits'] = [];
    const motions: PlanCharacter['motions'] = [];
    const cg: PlanCharacter['cg'] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const sid = str(row.story_id);
      if (modelNameSet.has(sid)) {
        hModelToHeroId.set(sid, heroId);
        const mi = modelInfo(sid);
        portraits.push({ phase: sid, label: `立绘 ${i + 1}`, model: 'm' + sid });
        motions.push({
          file: `motion-${sid}`, label: `动态 H CG ${i + 1}`, kind: 'portrait', model: 'm' + sid,
          defaultAnimation: mi.defaultAnimation, animations: mi.animations,
          files: { skel: `models/${sid}/skeleton.skel`, atlas: `models/${sid}/atlas.atlas` },
        });
      }
      const thumbPath = thumbPathById.get(sid) || thumbPathById.get(str(row.id));
      if (thumbPath) {
        const rel = cgRelForId(sid);
        addImageJob(thumbPath, rel);
        cg.push({ file: rel, label: str(row.item_name) || undefined });
      }
      storyToHeroId.set(sid, heroId);
    }
    charMap.set(heroId, {
      id: heroId, name: hName, jpName: hName, bio: `${hName} · R18 动态剧情收录（共 ${rows.length} 篇）`,
      icon: portraits.length ? iconRelForResHead(str(ksById.get(num(rows[0].story_id, -1))?.res_head || '50501')) : '',
      collected: true, portraits, cg, motions, voices: [], _voiceRel: [],
    });
  }

  // Load all 31 H scripts from pack
  onProgress?.('正在解析 H 场景剧本…');
  const storyHScripts = new Map<string, Record<string, unknown>[]>();
  {
    const pk = findPackKeyForPath(storyHCfg, 'Story/1000010');
    if (!pk) throw new Error('找不到 H 剧本文本包（Story/1000010）');
    const pack = await fetchPackJson(root, BUNDLES.storyH, pk, storyHCfg);
    for (const ta of findClassInstances(pack, 'cc.TextAsset')) {
      const key = str(ta._name);
      if (!/^100\d{4}$/.test(key)) continue;
      try {
        const parsed = JSON.parse(str(ta.text)) as Record<string, unknown>[];
        if (Array.isArray(parsed)) storyHScripts.set(key, parsed);
      } catch (err) {
        console.warn('[eroticjourneyr] 剧本 JSON 解析跳过:', key, err instanceof Error ? err.message : String(err));
      }
    }
  }

  const prologueScripts = new Map<string, Record<string, unknown>[]>();
  {
    const pk = findPackKeyForPath(prologueCfg, 'Story/1000');
    if (pk) {
      const pack = await fetchPackJson(root, BUNDLES.storyPrologue, pk, prologueCfg);
      for (const ta of findClassInstances(pack, 'cc.TextAsset')) {
        const key = str(ta._name);
        if (key !== '1000' && key !== '1001') continue;
        try {
          const parsed = JSON.parse(str(ta.text)) as Record<string, unknown>[];
          if (Array.isArray(parsed)) prologueScripts.set(key, parsed);
        } catch (err) {
          console.warn('[eroticjourneyr] 序章解析跳过:', key, err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  const actorCharId = (modelName: string): string => {
    if (!modelName) return '';
    if (modelNameSet.has(modelName) && Number(modelName) < 1000000) return 'c' + modelName;
    return hModelToHeroId.get(modelName) || '';
  };

  const compileTimeline = (
    key: string, title: string, cmds: Record<string, unknown>[], kind: 'h' | 'prologue', primaryCharId: string,
  ): StoryFile => {
    const uidActors = new Map<number, { knightId: number; speaker: string; modelName: string; charId: string }>();
    const active = new Map<number, { modelName: string; anim: string }>();
    let bgRel = '';
    let zoom = 1, camX = 0, camY = 0;
    const lines: CompiledLine[] = [];
    const charIds = new Set<string>();
    if (primaryCharId) charIds.add(primaryCharId);

    const voiceRefCheck = (full: string) => hasVoiceCdn(full);

    for (const c of cmds) {
      const cid = num(c.cmdId, 0);
      if (cid === 1) {
        const uid = num(c.uid, 0);
        const knightId = num(c.knightId, 0);
        const ks = lookupSkin(knightId);
        const modelName = modelForSkinRow(ks) || (modelNameSet.has(String(knightId)) ? String(knightId) : '');
        let speaker = str(ks?.name || '');
        if (knightId === 1998 || speaker === '主人公の名前') speaker = '主人公';
        const cidChar = actorCharId(modelName);
        if (cidChar) charIds.add(cidChar);
        uidActors.set(uid, { knightId, speaker, modelName, charId: cidChar });
      } else if (cid === 14) {
        const p = str(c.path);
        if (p) {
          bgRel = bgRelForName(p);
          addImageJob(p.startsWith('Bg/') ? p : `Bg/${p}`, bgRel);
        }
      } else if (cid === 20) {
        const toDist = num(c.toDist, 10) || 10;
        zoom = Math.max(0.7, Math.min(2.4, 10 / toDist));
        const tp = c.toPos as { x?: number; y?: number } | undefined;
        camX = tp && typeof tp.x === 'number' ? tp.x : 0;
        camY = tp && typeof tp.y === 'number' ? tp.y : 0;
      } else if (cid === 11) {
        for (let slot = 1; slot <= 3; slot++) {
          const u = num(c[`uid_${slot}`], 0);
          if (!u) continue;
          const a = uidActors.get(u);
          if (!a || !a.modelName) continue;
          active.set(u, { modelName: a.modelName, anim: modelInfo(a.modelName).defaultAnimation });
        }
      } else if (cid === 12) {
        if (c.isHideAll) active.clear();
        else {
          for (const uk of ['uid_1', 'uid_2', 'uid_3']) {
            const u = num(c[uk], 0);
            if (u) active.delete(u);
          }
        }
      } else if (cid === 23) {
        const u = num(c.uid, 0);
        const cur = active.get(u);
        if (cur) {
          const nextAnim = str(c.animLoop) || str(c.animStart);
          const mname = modelInfo(cur.modelName).animations.includes(nextAnim) ? nextAnim : '';
          if (mname) cur.anim = mname;
        }
      } else if (cid === 13) {
        const text = str(c.content).replace(/\r\n?/g, '\n').trim();
        if (!text) continue;
        const u = num(c.uid, 0);
        const actor = uidActors.get(u);
        const rawSpeaker = actor?.speaker || '';
        const isNarr = !rawSpeaker || rawSpeaker === 'ナレーション';
        const spkModel = actor?.modelName || '';
        const cur = active.get(u);
        if (cur) {
          const loopAnim = str(c.animLoop);
          if (loopAnim && modelInfo(cur.modelName).animations.includes(loopAnim)) cur.anim = loopAnim;
        }
        const sound = str(c.sound).trim();
        let voiceRel = '';
        if (sound && sound !== '0') {
          const full = `Voice/${sound}`;
          if (voiceRefCheck(full)) {
            voiceRel = voiceRelForPath(full);
            voiceJobs.add(full);
          }
        }
        const activeList = Array.from(active.entries());
        const positions = SLOT_POS[Math.min(2, Math.max(0, activeList.length - 1))];
        const models: CompiledActorSlot[] = activeList.map(([au, st], i) => ({
          key: String(au), model: `m${st.modelName}`, modelName: st.modelName, anim: st.anim,
          pos: positions[i] ?? 0, scale: 1,
        }));
        // If single active H model and kind === 'h', ensure centered closeup
        const lineCharId = actor?.charId || primaryCharId || '';
        if (lineCharId && charMap.has(lineCharId)) {
          const ch = charMap.get(lineCharId)!;
          if (voiceRel && ch._voiceRel.length < 150 && !ch._voiceRel.includes(voiceRel)) {
            ch._voiceRel.push(voiceRel);
            ch.voices.push({ file: voiceRel, label: text.slice(0, 24) + (text.length > 24 ? '…' : ''), group: title });
          }
        }
        lines.push({
          id: lines.length, speaker: isNarr ? '' : rawSpeaker, text, narration: isNarr, bg: bgRel, voice: voiceRel,
          zoom: spkModel || kind === 'h' ? zoom : 1, camX: kind === 'h' ? camX : 0, camY: kind === 'h' ? camY : 0,
          models, primaryCharId: lineCharId || undefined,
        });
      }
    }
    const sub = lines.find(l => l.text)?.text.slice(0, 36) || '';
    return { id: key, title, subtitle: sub, kind, category: kind === 'h' ? 'h' : kind === 'prologue' ? 'prologue' : 'side', lines };
  };

  const storyFiles = new Map<string, StoryFile>();
  const storiesMeta: Array<Record<string, unknown>> = [];

  // 1. 31 H stories
  for (const [key, cmds] of Array.from(storyHScripts.entries()).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const thumb = thumbInfo.find(r => str(r.story_id) === key);
    const heroId = storyToHeroId.get(key) || '';
    const title = str(thumb?.item_name) || `R18 剧情 ${key}`;
    const sf = compileTimeline(key, title, cmds, 'h', heroId);
    storyFiles.set(key, sf);
    storiesMeta.push({
      id: key, title, subtitle: sf.subtitle, character: heroId, characters: heroId ? [heroId] : [],
      file: `stories/story-${key}.json`, category: 'h', categoryLabel: 'R18 动态剧情', adult: true,
      count: sf.lines.length, dialogue: sf.lines.length,
      voiceTotal: sf.lines.filter(l => l.voice).length, tags: ['内置', '完整', 'R18'], downloaded: true, complete: true,
    });
  }

  // 2. Prologue 1000 / 1001
  for (const key of ['1000', '1001']) {
    const cmds = prologueScripts.get(key);
    if (!cmds) continue;
    const skey = 'p' + key;
    const title = key === '1000' ? '天道の裂け目、真経は埃を被る（序章·上）' : '長安驚変、天命初醒（序章·下）';
    const sf = compileTimeline(skey, title, cmds, 'prologue', '');
    storyFiles.set(skey, sf);
    storiesMeta.push({
      id: skey, title, subtitle: sf.subtitle, character: 'main', characters: [],
      file: `stories/story-${skey}.json`, category: 'prologue', categoryLabel: '主线序章', adult: false,
      count: sf.lines.length, dialogue: sf.lines.length, voiceTotal: 0, tags: ['内置', '完整'], downloaded: true, complete: true,
    });
  }

  // 3. Simple & talk table stories
  const compileChain = (startId: number, tableRows: TableRow[]) => {
    const byId = new Map<number, TableRow>();
    for (const r of tableRows) byId.set(num(r.id, 0), r);
    const visited = new Set<number>();
    const rows: TableRow[] = [];
    let cur = startId;
    while (cur && byId.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      const r = byId.get(cur)!;
      rows.push(r);
      cur = num(r.next_id, 0);
    }
    return rows;
  };
  const chainToStory = (skey: string, title: string, rows: TableRow[], category: string, categoryLabel: string): StoryFile => {
    const lines: CompiledLine[] = [];
    const charIds = new Set<string>();
    for (const r of rows) {
      const sm = num(r.skin_main, 0);
      const speakSkin = sm === 1 ? num(r.skin_id_left, 0) : sm === 3 ? num(r.skin_id_right, 0) : num(r.skin_id_middle, 0);
      const spkRow = lookupSkin(speakSkin);
      let speaker = str(spkRow?.name || '');
      if (speakSkin === 1000 || speaker === 'ナレーション') speaker = '';
      const bgId = str(r.bg_id);
      let bgRel = '';
      if (bgId && bgId !== '0') {
        bgRel = bgRelForName('Bg/' + bgId);
        addImageJob('Bg/' + bgId, bgRel);
      }
      const slotDefs: Array<[number, number]> = [[-1, num(r.skin_id_left, 0)], [0, num(r.skin_id_middle, 0)], [1, num(r.skin_id_right, 0)]];
      const models: CompiledActorSlot[] = [];
      const seenModels = new Set<string>();
      for (const [pos, sid] of slotDefs) {
        if (!sid || sid === 1000) continue;
        const mname = modelForSkinRow(lookupSkin(sid));
        if (!mname || seenModels.has(mname)) continue;
        seenModels.add(mname);
        const ccid = actorCharId(mname);
        if (ccid) charIds.add(ccid);
        models.push({ key: `slot-${pos}`, model: 'm' + mname, modelName: mname, anim: modelInfo(mname).defaultAnimation, pos, scale: 1 });
      }
      const spkModel = modelForSkinRow(spkRow);
      const lineChar = spkModel ? actorCharId(spkModel) : '';
      if (lineChar) charIds.add(lineChar);
      lines.push({
        id: lines.length, speaker, text: str(r.talk_front).trim(), narration: !speaker, bg: bgRel, voice: '',
        zoom: 1, camX: 0, camY: 0, models, primaryCharId: lineChar || undefined,
      });
    }
    const primaryChar = Array.from(charIds).find(id => id.startsWith('h')) || Array.from(charIds)[0] || 'main';
    const sf: StoryFile = { id: skey, title, subtitle: lines[0]?.text.slice(0, 36) || '', kind: 'side', category, lines };
    storyFiles.set(skey, sf);
    const ids = Array.from(charIds).length ? Array.from(charIds) : (primaryChar !== 'main' ? [primaryChar] : []);
    storiesMeta.push({
      id: skey, title, subtitle: sf.subtitle, character: ids[0] || 'main', characters: ids,
      file: `stories/story-${skey}.json`, category, categoryLabel, adult: false,
      count: lines.length, dialogue: lines.length, voiceTotal: 0, tags: ['内置', '完整'], downloaded: true, complete: true,
    });
    return sf;
  };

  for (const r of storyInfo.filter(row => num(row.type, 0) === 2)) {
    const skey = `s2-${num(r.res_id, 0)}`;
    const chain = compileChain(num(r.res_id, 0), simpleInfo);
    chainToStory(skey, str(r.name) || `短篇剧情 ${num(r.res_id, 0)}`, chain, 'side', '角色短篇与物语');
  }
  for (const r of storyInfo.filter(row => num(row.type, 0) === 3)) {
    const skey = `s3-${num(r.res_id, 0)}`;
    const chain = compileChain(num(r.res_id, 0), talkInfo);
    chainToStory(skey, str(r.name) || `日常物语 ${num(r.res_id, 0)}`, chain, 'side', '角色短篇与物语');
  }

  // Collect ordered character list
  const characters: PlanCharacter[] = [
    {
      id: 'main', name: '总览 · 全作品剧情', jpName: '桃色西遊R 総覧', bio: '收录 31 篇 R18 Spine 动态剧情、2 篇主线序章与 15 篇角色短篇/日常物语，共 48 篇日文剧本。',
      icon: '', collected: true, portraits: [],
      cg: Array.from(charMap.values()).filter(c => c.id.startsWith('h')).flatMap(c => c.cg).slice(0, 31),
      motions: [], voices: [], _voiceRel: [],
    },
    ...Array.from(charMap.values()).filter(c => c.id.startsWith('h')).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true })),
    ...normalStands.map(st => charMap.get('c' + st)!).filter(Boolean),
  ];

  const modelJobs = allStandNames();
  const skeletons = allStandNames().map(skeletonDescriptor);
  return { storiesMeta, storyFiles, characters, skeletons, modelJobs, imageJobs: Array.from(imageJobs.values()), voiceJobs: Array.from(voiceJobs) };
}

export interface MediaProgress { message: string; done: number; total: number; phase: string }

export async function ensurePlanMedia(
  root: string, plan: CatalogPlan, scope: string, onProgress?: (p: MediaProgress) => void,
): Promise<void> {
  const wantModels = scope === 'all' || scope === 'portraits' || scope === 'motions' || scope === 'stories';
  if (wantModels) {
    const models = plan.modelJobs.filter(name => {
      if (scope === 'portraits') return Number(name) < 1000000;
      if (scope === 'motions') return Number(name) >= 1000000;
      return true;
    });
    // Skip models that already have all files
    let done = 0;
    await mapLimit(models, 8, async name => {
      await ensureStandModel(root, name).catch(err => {
        console.warn(`[eroticjourneyr] 模型下载失败 ${name}:`, err instanceof Error ? err.message : String(err));
      });
      done++;
      onProgress?.({ phase: 'models', message: `动态 Spine 模型 ${name}`, done, total: models.length });
    });
  }

  if (scope === 'all' || scope === 'cg' || scope === 'portraits' || scope === 'stories') {
    const images = plan.imageJobs.filter(j => {
      if (scope === 'stories') return j.rel.startsWith('media/bg/');
      if (scope === 'portraits') return j.rel.startsWith('media/icons/');
      return true;
    });
    let done = 0;
    await mapLimit(images, 10, async job => {
      await ensureImage(root, job.path, job.rel);
      done++;
      if (done % 5 === 0 || done === images.length) onProgress?.({ phase: 'images', message: `图片与背景 ${done}/${images.length}`, done, total: images.length });
    });
  }

  if (scope === 'all' || scope === 'voices' || scope === 'stories') {
    let done = 0;
    await mapLimit(plan.voiceJobs, 10, async vp => {
      await ensureVoice(root, vp);
      done++;
      if (done % 10 === 0 || done === plan.voiceJobs.length) onProgress?.({ phase: 'voices', message: `语音 ${done}/${plan.voiceJobs.length}`, done, total: plan.voiceJobs.length });
    });
  }
}

export function writeCatalogFiles(root: string, plan: CatalogPlan, scope = 'all'): { stories: number; characters: number; models: number; voices: number } {
  const existsRel = (rel: string) => Boolean(rel) && fs.existsSync(path.join(libraryDir(root), rel));
  let localVoices = 0;

  // Write per-story JSON files with only locally present assets
  for (const meta of plan.storiesMeta) {
    const id = str(meta.id);
    const sf = plan.storyFiles.get(id);
    if (!sf) continue;
    let voiced = 0;
    for (const line of sf.lines) {
      if (line.voice && !existsRel(line.voice)) line.voice = '';
      if (line.bg && !existsRel(line.bg)) line.bg = '';
      line.models = line.models.filter(m => existsRel(`models/${m.modelName}/skeleton.skel`) && existsRel(`models/${m.modelName}/atlas.atlas`));
      if (line.voice) { voiced++; localVoices++; }
    }
    meta.voiceSaved = voiced;
    meta.complete = true;
    meta.downloaded = true;
    writeJsonAtomic(path.join(libraryDir(root), `stories/story-${id}.json`), sf);
  }

  const cleanChar = (c: PlanCharacter): Record<string, unknown> => {
    const icon = existsRel(c.icon) ? c.icon : '';
    const cg = c.cg.filter(item => existsRel(item.file));
    const motions = c.motions.filter(m => {
      const f = m.files as { skel: string; atlas: string } | undefined;
      return f ? existsRel(f.skel) && existsRel(f.atlas) : false;
    });
    const voices = c.voices.filter(v => existsRel(v.file));
    const portraits = c.portraits.filter(p => existsRel(`models/${p.model.slice(1)}/skeleton.skel`));
    return {
      id: c.id, name: c.name, jpName: c.jpName, bio: c.bio, icon, collected: c.collected,
      portraits, cg, motions, voices,
      hasDynamicCg: motions.length > 0, cgAvailable: cg.length > 0, storyAvailable: true,
    };
  };

  const characters = plan.characters.map(cleanChar);
  const skeletons = plan.skeletons.filter(sk => {
    const files = sk.files as { skel: string; atlas: string };
    return existsRel(files.skel) && existsRel(files.atlas);
  });
  const stats = {
    stories: plan.storiesMeta.length,
    hStories: plan.storiesMeta.filter(s => s.category === 'h').length,
    characters: characters.length,
    models: skeletons.length,
    cg: characters.reduce((acc, c) => acc + ((c.cg as unknown[]).length), 0),
    motions: characters.reduce((acc, m) => acc + ((m.motions as unknown[]).length), 0),
    voiceRefs: localVoices,
    downloadedVoices: new Set(plan.characters.flatMap(c => c.voices.map(v => v.file)).filter(existsRel)).size,
    scope,
    updatedAt: new Date().toISOString(),
  };

  const indexData = {
    version: 1,
    name: '桃色西遊R（eroticjourneyr）',
    stats,
    stories: plan.storiesMeta,
    characters,
    skeletons,
  };
  writeJsonAtomic(path.join(libraryDir(root), 'index.json'), indexData);
  writeJsonAtomic(path.join(root, 'metadata', 'catalog.json'), {
    version: 1, game: 'eroticjourneyr', updatedAt: new Date().toISOString(), stats,
  });
  return { stories: stats.stories, characters: stats.characters, models: stats.models, voices: stats.downloadedVoices };
}
