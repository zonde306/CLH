import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  BUNDLE_MAP_LOGICAL_NAMES, GAME_ID, cgSpineLogical,
} from './config.ts';
import {
  downloadMasterData, ensureBundle, readJson, runWorker, writeFileAtomic, writeJson,
} from './source.ts';

export type Row = unknown[];

export interface IcgState {
  AnimationName?: string;
  IsLoop?: number | boolean;
  SpineSpeedFactor?: number;
  SpeakerName?: string;
  DialogueKey?: string;
  AudioBundle?: number;
  AudioKey?: string;
  VOLoopAudio?: string;
  SFXLoopAudio?: string[];
  SFXLoopAudioSpeedFactor?: number;
  speakerText?: string;
  dialogueText?: string;
}

export interface IcgItem {
  infoId: number;
  m_InfoId: number;
  m_Name?: string;
  CGIndex: number;
  MessageDisplayType?: number;
  ClicksToFinish?: number;
  ClickDecayDelay?: number;
  ClickDecayPerSecond?: number;
  ClicksToActiveState?: number;
  ClicksToIntenseState?: number;
  States: IcgState[];
  EndingStates: IcgState[];
  charId: number;
  spineCharId: number;
  spineCgIndex: number;
  voiceKeys?: string[];
}

export interface MediaMaps {
  vo: Record<string, string>;
  bg: Record<string, string>;
  bgm: Record<string, string>;
  sfx: Record<string, string>;
  icon: Record<string, string>;
}

export interface StepData {
  slots: number[][];
  name: string;
  nameEn?: string;
  spkChar?: number;
  t: string;
  c?: string;
  bg?: string;
  bgm?: string;
  mode: number;
  anim?: number[][];
  animMap?: Record<string, string>;
  voice?: string;
  voices?: string[];
  sfx?: Array<{ k: string; loop?: boolean; d?: number }>;
}

export interface StoryMeta {
  id: string;
  title: string;
  file: string;
  downloaded: boolean;
  builtIn: boolean;
  character: string;
  characters: string[];
  category: string;
  categoryLabel: string;
  tags: string[];
  dialogue: number;
  voiceTotal: number;
}

interface StoryDoc {
  id: string;
  title: string;
  titleZh: string;
  storyId: number;
  category: string;
  categoryLabel: string;
  isH: boolean;
  characters: number[];
  primaryChar: number | null;
  steps: StepData[];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function trJa(row: Row | undefined): string {
  if (!row || !Array.isArray(row)) return '';
  return str(row[3]) || str(row[1]) || str(row[4]) || str(row[2]);
}

function trZh(row: Row | undefined): string {
  if (!row || !Array.isArray(row)) return '';
  return str(row[4]) || str(row[1]) || str(row[3]);
}

export function canonicalId(id: unknown): string | null {
  const s = String(id ?? '').trim();
  if (s === 'main') return s;
  return /^\d{1,5}$/.test(s) ? s : null;
}

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  if (!['all', 'portraits', 'motions', 'cg', 'stories', 'voices'].includes(s)) {
    throw new Error(`不支持的下载范围：${s}`);
  }
  return s;
}

export function mediaMapsPath(root: string): string {
  return path.join(root, 'metadata', 'zn-asset-maps.json');
}

export function icgMetaPath(root: string): string {
  return path.join(root, 'metadata', 'zn-icg.json');
}

export function readMediaMaps(root: string): MediaMaps {
  return readJson<MediaMaps>(mediaMapsPath(root), { vo: {}, bg: {}, bgm: {}, sfx: {}, icon: {} });
}

export function readIcgMeta(root: string): IcgItem[] {
  return readJson<IcgItem[]>(icgMetaPath(root), []);
}

export interface SyncResult {
  stats: Record<string, number>;
  index: Record<string, unknown>;
}

export async function syncCatalog(
  root: string,
  _fetcher?: unknown,
  opts: { force?: boolean; progress?: (msg: string) => void; useSeedMaps?: boolean } = {},
): Promise<SyncResult> {
  const progress = opts.progress || (() => {});
  const force = opts.force === true;
  fs.mkdirSync(path.join(root, 'metadata'), { recursive: true });
  fs.mkdirSync(path.join(root, 'library', 'stories'), { recursive: true });

  progress('正在下载资源清单 version.json …');
  const versionFile = await ensureBundle(root, 'version.json', { force });
  const ver = await runWorker<{ version: number; bundleCount: number; keys: string[] }>({
    cmd: 'versionInfo', path: versionFile,
  });
  const bundleSet = new Set(ver.keys);

  progress('正在下载并解密主数据 master-data.bytes …');
  const mdFile = await downloadMasterData(root, force);
  const mdCache = path.join(root, 'metadata', 'zn-md-parsed.json');
  const mdOut = await runWorker<{ out: string; tableCount: number }>({
    cmd: 'parseMd', path: mdFile, out: mdCache,
  });
  const mdParsed = readJson<{ tables: Record<string, Row[]> }>(mdOut.out, { tables: {} });
  const mdTables = mdParsed.tables;

  progress('正在下载并解密 AVG 剧本数据 avgmasterdata …');
  const avgBundle = await ensureBundle(root, 'avgmasterdata', { force });
  const avgCache = path.join(root, 'metadata', 'zn-avg-parsed.json');
  const avgOut = await runWorker<{ out: string; viewRows: number; transRows: number }>({
    cmd: 'parseAvg', ab: avgBundle, out: avgCache,
  });
  const avgParsed = readJson<{ viewInfo: Row[]; translations: Row[] }>(avgOut.out, { viewInfo: [], translations: [] });

  // Resource maps (voice / background / bgm / sfx / icon).
  const mapsCache = readMediaMaps(root);
  const maps: MediaMaps = { vo: mapsCache.vo || {}, bg: mapsCache.bg || {}, bgm: mapsCache.bgm || {}, sfx: mapsCache.sfx || {}, icon: mapsCache.icon || {} };
  const mapKeys: Array<keyof MediaMaps> = ['vo', 'bg', 'bgm', 'sfx', 'icon'];
  const needMaps = force || Object.values(maps).some(obj => !obj || Object.keys(obj).length === 0);
  if (needMaps) {
    progress('正在解析语音/背景/BGM 资源映射包 …');
    for (let i = 0; i < BUNDLE_MAP_LOGICAL_NAMES.length; i++) {
      const logical = BUNDLE_MAP_LOGICAL_NAMES[i];
      try {
        const ab = await ensureBundle(root, logical, { force });
        const r = await runWorker<{ map: Record<string, string> }>({ cmd: 'assetMap', ab });
        if (r.map && Object.keys(r.map).length) maps[mapKeys[i]] = r.map;
      } catch (error) {
        console.warn(`资源映射包读取失败 ${logical}:`, error instanceof Error ? error.message : error);
      }
    }
  }
  writeJson(mediaMapsPath(root), maps);

  // Interactive CG settings.
  progress('正在提取互动 CG 配置 …');
  const icgAb = await ensureBundle(root, 'bundle/interactivecg', { force });
  const icgCache = path.join(root, 'metadata', 'zn-icg-raw.json');
  const icgOut = await runWorker<{ out: string; count: number }>({ cmd: 'parseIcg', ab: icgAb, out: icgCache });
  const icgRaw = readJson<IcgItem[]>(icgOut.out, []);

  // Translation lookup tables.
  const mdTr = new Map<string, Row>();
  const uiTr = new Map<string, Row>();
  for (const r of mdTables['translation_ds'] || []) if (Array.isArray(r) && str(r[0])) mdTr.set(r[0] as string, r);
  for (const tname of ['translation_ui', 'translation_uilabel']) {
    for (const r of mdTables[tname] || []) if (Array.isArray(r) && str(r[0])) uiTr.set(r[0] as string, r);
  }
  const avgTr = new Map<string, Row>();
  for (const r of avgParsed.translations) if (Array.isArray(r) && str(r[0])) avgTr.set(r[0] as string, r);

  const lookupText = (key: string): string => {
    if (!key) return '';
    const stripped = key
      .replace(/^TRANS_DS_/, '')
      .replace(/^TRANS_UILABEL_/, '')
      .replace(/^TRANS_UI_/, '')
      .replace(/^TRANS_AVG_/, '');
    return trJa(mdTr.get(key)) || trJa(mdTr.get(stripped))
      || trJa(uiTr.get(key)) || trJa(uiTr.get(stripped))
      || trJa(avgTr.get(key)) || trJa(avgTr.get(stripped));
  };
  const resolveSpeaker = (key: string): string => {
    if (!key) return '';
    if (key === 'AVG_USERNAME') return '隊長';
    return lookupText(key) || key;
  };

  const charIdsFromPortraitBundles: number[] = [];
  for (const k of bundleSet) {
    const m = /^prefab\/characterspine\/portrait\/(\d+)$/.exec(k);
    if (m) charIdsFromPortraitBundles.push(Number(m[1]));
  }
  charIdsFromPortraitBundles.sort((a, b) => a - b);
  const charSet = new Set(charIdsFromPortraitBundles);
  const charNames = new Map<number, { ja: string; zh: string }>();
  for (const cid of charIdsFromPortraitBundles) {
    const row = mdTr.get(`CHARACTER_NAME_${cid}`);
    charNames.set(cid, { ja: trJa(row) || `角色 ${cid}`, zh: trZh(row) || '' });
  }

  // ICG enrichment + per-character CG spine availability.
  const cgIndicesByChar = new Map<number, number[]>();
  for (const k of bundleSet) {
    const m = /^prefab\/characterspine\/cg\/(\d+)\/(\d+)$/.exec(k);
    if (!m) continue;
    const idx = Number(m[1]);
    const cid = Number(m[2]);
    const arr = cgIndicesByChar.get(cid) || [];
    if (!arr.includes(idx)) arr.push(idx);
    cgIndicesByChar.set(cid, arr);
  }
  for (const [, arr] of cgIndicesByChar) arr.sort((a, b) => a - b);

  const icgItems: IcgItem[] = [];
  for (const obj of icgRaw) {
    if (!obj || typeof obj !== 'object') continue;
    const infoId = Number(obj.m_InfoId ?? obj.infoId ?? 0);
    if (!infoId) continue;
    const allStates = [...(Array.isArray(obj.States) ? obj.States : []), ...(Array.isArray(obj.EndingStates) ? obj.EndingStates : [])];
    let charId = 0;
    for (const st of allStates) {
      const m = /CHARACTER_NAME_(\d+)/.exec(String(st?.SpeakerName || ''));
      if (m) { charId = Number(m[1]); break; }
    }
    if (!charId) charId = Math.floor(infoId / 10);
    let spineCharId = charSet.has(charId) ? charId : 0;
    if (!spineCharId) {
      for (const cid of charIdsFromPortraitBundles) {
        if (allStates.some(st => String(st?.VOLoopAudio || st?.AudioKey || '').startsWith(`${cid}_`))) { spineCharId = cid; break; }
      }
    }
    if (!spineCharId) continue;
    charId = spineCharId;
    const desiredCg = Number(obj.CGIndex || 1);
    const avail = cgIndicesByChar.get(charId) || [];
    const spineCgIndex = bundleSet.has(cgSpineLogical(charId, desiredCg))
      ? desiredCg
      : (avail[0] ?? desiredCg);
    const enrichStates = (list: IcgState[]): IcgState[] => (Array.isArray(list) ? list : []).map(st => ({
      ...st,
      speakerText: resolveSpeaker(String(st.SpeakerName || '')) || (charNames.get(charId)?.ja ?? ''),
      dialogueText: lookupText(String(st.DialogueKey || '')),
    }));
    const States = enrichStates(obj.States || []);
    const EndingStates = enrichStates(obj.EndingStates || []);
    const voiceKeys = Array.from(new Set(
      [...States, ...EndingStates].flatMap(st => [st.AudioKey || '', st.VOLoopAudio || '']).filter(Boolean),
    ));
    icgItems.push({
      infoId,
      m_InfoId: infoId,
      m_Name: obj.m_Name,
      CGIndex: Number(obj.CGIndex || 1),
      MessageDisplayType: obj.MessageDisplayType,
      ClicksToFinish: Number(obj.ClicksToFinish ?? 25),
      ClickDecayDelay: Number(obj.ClickDecayDelay ?? 600),
      ClickDecayPerSecond: Number(obj.ClickDecayPerSecond ?? 3),
      ClicksToActiveState: Number(obj.ClicksToActiveState ?? 5),
      ClicksToIntenseState: Number(obj.ClicksToIntenseState ?? 10),
      States,
      EndingStates,
      charId,
      spineCharId,
      spineCgIndex,
      voiceKeys,
    });
  }
  icgItems.sort((a, b) => a.infoId - b.infoId);
  writeJson(icgMetaPath(root), icgItems);

  // Build stories.
  const bySid = new Map<number, Row[]>();
  for (const r of avgParsed.viewInfo) {
    if (!Array.isArray(r) || typeof r[0] !== 'number') continue;
    const sid = r[0];
    const arr = bySid.get(sid) || [];
    arr.push(r);
    bySid.set(sid, arr);
  }

  const codexIds = new Set<number>();
  for (const r of mdTables['codex_avg_chapter_info'] || []) {
    if (!Array.isArray(r)) continue;
    const ids = r[2];
    if (Array.isArray(ids)) for (const v of ids) if (typeof v === 'number') codexIds.add(v);
  }

  const heartRe = /♡|♥|❤/;
  const moanRe = /moan|climax|_hscene|sex|fast_|slow_/i;
  const storyDocs: StoryDoc[] = [];
  const storyMetas: StoryMeta[] = [];
  const sortedSids = Array.from(bySid.keys()).sort((a, b) => a - b);

  for (const sid of sortedSids) {
    if (sid === 6810) { /* still keep test/unfinished rows below if they have text */ }
    const rows = (bySid.get(sid) || []).slice().sort((a, b) => Number(a[1] || 0) - Number(b[1] || 0));
    const steps: StepData[] = [];
    const charHits = new Map<number, number>();
    let heartLines = 0;
    let moanLines = 0;
    let cgRows = 0;
    let dialogueCount = 0;
    let voiceCount = 0;

    for (const r of rows) {
      const rawSlots = Array.isArray(r[2]) ? (r[2] as Row[]) : [];
      const slots: number[][] = [];
      for (const s of rawSlots) {
        if (!Array.isArray(s)) continue;
        const slot = Number(s[0] || 0);
        const cid = Number(s[1] || 0);
        const lt = Number(s[2] || 0);
        const cg = Number(s[3] || 0);
        if (!charSet.has(cid)) continue;
        slots.push([slot, cid, lt, cg]);
        charHits.set(cid, (charHits.get(cid) || 0) + 1);
        if (lt === 2) cgRows++;
      }
      const spkKey = str(r[3]);
      let spkChar: number | undefined;
      const cm = /CHARACTER_NAME_(\d+)/.exec(spkKey);
      if (cm && charSet.has(Number(cm[1]))) {
        spkChar = Number(cm[1]);
        charHits.set(spkChar, (charHits.get(spkChar) || 0) + 3);
      }
      const name = resolveSpeaker(spkKey);
      const textKey = str(r[4]);
      const tRow = avgTr.get(textKey) || mdTr.get(textKey);
      const text = trJa(tRow);
      const zh = trZh(tRow);
      if (text) dialogueCount++;
      if (heartRe.test(text)) heartLines++;

      const rawVoice = Array.isArray(r[16]) ? (r[16] as Row[]) : [];
      const vkeys: string[] = [];
      for (const v of rawVoice) {
        if (Array.isArray(v) && typeof v[2] === 'string' && v[2]) {
          vkeys.push(v[2]);
          if (moanRe.test(v[2])) moanLines++;
        }
      }
      const firstVoice = vkeys[0] || '';
      if (firstVoice) voiceCount += vkeys.length;

      const rawSfx = Array.isArray(r[15]) ? (r[15] as Row[]) : [];
      const sfxList: Array<{ k: string; loop?: boolean; d?: number }> = [];
      for (const sv of rawSfx) {
        if (Array.isArray(sv) && typeof sv[2] === 'string' && sv[2]) {
          sfxList.push({ k: sv[2], loop: Boolean(sv[1]), d: Number(sv[0] || 0) });
        }
      }

      const bgKey = str(r[8]);
      const bgmKey = str(r[7]);

      const animMap: Record<string, string> = {};
      const rawC12 = Array.isArray(r[12]) ? (r[12] as Row[]) : [];
      for (const a of rawC12) {
        if (Array.isArray(a) && typeof a[10] === 'string' && a[10]) animMap[String(Number(a[0] || 0))] = a[10];
      }
      // Fallback from col11 [slot, animIdx] if c12 had no explicit string animation name.
      const rawAnim = Array.isArray(r[11]) ? (r[11] as Row[]) : [];
      const animList: number[][] = [];
      for (const a of rawAnim) if (Array.isArray(a)) animList.push([Number(a[0] || 0), Number(a[1] || 0)]);

      steps.push({
        slots,
        name,
        spkChar,
        t: text,
        c: zh && zh !== text ? zh : undefined,
        bg: bgKey && bgKey !== 'AVGTestBackground' ? bgKey : undefined,
        bgm: bgmKey || undefined,
        mode: Number(r[6] || 0),
        animMap: Object.keys(animMap).length ? animMap : undefined,
        anim: animList.length ? animList : undefined,
        voice: firstVoice || undefined,
        voices: vkeys.length > 1 ? vkeys.slice(1) : undefined,
        sfx: sfxList.length ? sfxList : undefined,
      });
    }

    if (!steps.length) continue;
    const isH = heartLines >= 3 || moanLines >= 2 || cgRows >= 6;
    const rankedChars = Array.from(charHits.entries()).sort((a, b) => b[1] - a[1]).map(x => x[0]);
    let primaryChar: number | null = null;
    if (sid >= 40000 && sid < 50000) {
      const cid = Math.floor(sid / 10);
      if (charSet.has(cid)) primaryChar = cid;
    }
    if (primaryChar === null && rankedChars.length) primaryChar = rankedChars[0];

    const titleRow = avgTr.get(`AVGTitle_${sid}`);
    const titleJa = trJa(titleRow);
    const titleZh = trZh(titleRow);
    const mainCharName = primaryChar ? charNames.get(primaryChar)?.ja : '';
    const title = titleJa || (mainCharName ? `${mainCharName} 的剧情 ${sid}` : `剧情 ${sid}`);

    let category = 'story';
    let categoryLabel = '主线 / 角色剧情';
    if (isH) { category = 'h'; categoryLabel = 'H / 成人剧情'; }
    else if (codexIds.has(sid) || (sid >= 10000 && sid < 20000)) { category = 'main'; categoryLabel = '主线章节'; }
    else if (sid >= 80000 || sid >= 480000) { category = 'event'; categoryLabel = '活动 / 支线'; }

    const tags: string[] = ['内置'];
    if (isH) tags.push('成人');
    else if (category === 'main') tags.push('主线');
    if (!titleJa) tags.push('官方日文标题缺失');

    let rawChars = rankedChars;
    if (!rawChars.length) rawChars = primaryChar === null ? [] : [primaryChar];
    const charactersStr = rawChars.map(String);
    const id = String(sid);
    const meta: StoryMeta = {
      id,
      title,
      file: `stories/${id}.json`,
      downloaded: true,
      builtIn: true,
      character: primaryChar === null ? 'main' : String(primaryChar),
      characters: charactersStr,
      category,
      categoryLabel,
      tags,
      dialogue: dialogueCount,
      voiceTotal: voiceCount,
    };
    storyMetas.push(meta);
    storyDocs.push({
      id, title, titleZh, storyId: sid, category, categoryLabel, isH,
      characters: rankedChars, primaryChar, steps,
    });
  }

  // Write story JSONs and clean stale ones.
  const storyDir = path.join(root, 'library', 'stories');
  const keepFiles = new Set<string>();
  for (const doc of storyDocs) {
    const fn = `${doc.id}.json`;
    keepFiles.add(fn);
    writeFileAtomic(path.join(storyDir, fn), JSON.stringify(doc));
  }
  for (const f of fs.readdirSync(storyDir)) {
    if (f.endsWith('.json') && !keepFiles.has(f)) {
      try { fs.unlinkSync(path.join(storyDir, f)); } catch { /* ignore */ }
    }
  }

  // Character catalog entries + skeleton descriptors for shell portrait preview.
  const portraitAnims = ['1_idle', '1_hurt', '2_idle', '2_hurt', '3_idle', '3_hurt', '3_idle_ex', '3_hurt_ex'];
  const characters: Record<string, unknown>[] = [];
  const skeletons: Record<string, unknown>[] = [];
  const icgCountByChar = new Map<number, number>();
  for (const ic of icgItems) icgCountByChar.set(ic.charId, (icgCountByChar.get(ic.charId) || 0) + 1);

  characters.push({
    id: 'main',
    name: '剧情总览（全剧本）',
    nameJa: '全ストーリー',
    icon: '',
    bio: 'ZoneNova 全量内置剧情索引（主线 / 角色好感 / 活动 / 成人剧情），含未解锁剧本。',
    portraits: [],
    cg: [],
    voices: [],
  });

  for (const cid of charIdsFromPortraitBundles) {
    const info = charNames.get(cid) as { ja: string; zh: string };
    const skelId = `spine-${cid}`;
    const skelModel = {
      id: skelId,
      kind: 'portrait',
      label: '动态立绘',
      character: String(cid),
      spineKind: 'portrait',
      charId: cid,
      defaultAnimation: '1_idle',
      animations: portraitAnims,
      file: `zn-portrait-${cid}`,
    };
    skeletons.push(skelModel);
    const storyCount = storyMetas.filter(s => s.character === String(cid) || s.characters.includes(String(cid))).length;
    const cgIndices = cgIndicesByChar.get(cid) || [];
    const motions = cgIndices.map(cgi => ({
      id: `cgmotion-${cid}-${cgi}`,
      kind: 'portrait',
      label: `动态 CG ${cgi}`,
      character: String(cid),
      spineKind: 'cg',
      charId: cid,
      cgIndex: cgi,
      defaultAnimation: '1',
      animations: ['1', '2', '3', '4'],
      file: `zn-cg-${cid}-${cgi}`,
    }));
    characters.push({
      id: String(cid),
      name: info.ja,
      nameZh: info.zh,
      nameEn: info.zh,
      icon: '',
      iconKey: `CharIcon_${cid}`,
      bio: info.zh && info.zh !== info.ja ? `中文名：${info.zh}` : '',
      portraits: [{ phase: 'spine', label: '动态立绘', model: skelId }],
      cg: [],
      hasDynamicCg: cgIndices.length > 0,
      hasInteractiveCg: (icgCountByChar.get(cid) || 0) > 0,
      interactiveCgCount: icgCountByChar.get(cid) || 0,
      cgSpineCount: cgIndices.length,
      cgIndices,
      motions,
      cgAvailable: cgIndices.length > 0,
      storyCount,
      storyAvailable: true,
      voiceKeys: Object.keys(maps.vo || {})
        .filter(k => k.startsWith(`${cid}_`))
        .sort((a, b) => Number(/HCG|moan|dialogue/.test(a)) - Number(/HCG|moan|dialogue/.test(b)) || a.localeCompare(b))
        .slice(0, 160),
      collected: false,
    });
  }

  const stats = {
    characters: charIdsFromPortraitBundles.length,
    stories: storyMetas.length,
    storiesJa: storyMetas.filter(s => s.dialogue > 0).length,
    hStories: storyMetas.filter(s => s.category === 'h').length,
    icg: icgItems.length,
    bundles: bundleSet.size,
    version: ver.version,
  };
  const index = {
    version: 1,
    game: GAME_ID,
    updatedAt: new Date().toISOString(),
    masterVersion: ver.version,
    stats,
    characters,
    stories: storyMetas,
    skeletons,
    images: [],
    audio: [],
  };

  writeJson(path.join(root, 'metadata', 'catalog.json'), { stats, version: ver.version });
  writeJson(path.join(root, 'library', 'index.json'), index);
  progress(`完成：${stats.characters} 位角色，${stats.stories} 篇内置剧本（含 H 剧情 ${stats.hStories} 篇），${stats.icg} 组互动 CG 配置。`);
  return { stats, index };
}

export function buildSeedFiles(root: string): Record<string, unknown> {
  const files: Record<string, unknown> = {
    'library/index.json': readJson(path.join(root, 'library/index.json'), {}),
    'metadata/catalog.json': readJson(path.join(root, 'metadata/catalog.json'), {}),
    'metadata/zn-asset-maps.json': readJson(mediaMapsPath(root), {}),
    'metadata/zn-icg.json': readJson(icgMetaPath(root), []),
  };
  const storyDir = path.join(root, 'library', 'stories');
  if (fs.existsSync(storyDir)) {
    for (const name of fs.readdirSync(storyDir)) {
      if (name.endsWith('.json')) files[`library/stories/${name}`] = readJson(path.join(storyDir, name), {});
    }
  }
  return files;
}

export function writeSeedArchive(root: string, outFile: string): number {
  const payload = { version: 1, game: GAME_ID, files: buildSeedFiles(root) };
  const gz = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  writeFileAtomic(outFile, gz);
  return gz.length;
}
