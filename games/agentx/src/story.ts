import type { AssetMaps } from './media.ts';

export type Row = Record<string, unknown>;

export interface SlotState {
  slot: number;
  modelKey: string;
  stem: string;
  x: number;      // center x in 1920-wide reference stage
  scale: number;  // multiplier over default portrait height
  depth: number;
}

export interface StepData {
  t: string;
  c?: string;
  spk?: string;
  spkZh?: string;
  spkChar?: string;
  bg?: string;
  bgm?: string;
  voice?: string;
  slots?: SlotState[];
  order?: number[];
  video?: { key: string; loop: boolean } | { stop: true };
  dur?: number;
  silent?: boolean;
}

export interface ChatChoice { text: string; textZh?: string; next: number }

export interface ChatNode {
  id: number;
  side: number; // 1 = character, 2 = player choice point
  text: string;
  textZh?: string;
  gallery?: string;
  next?: number;
  choices?: ChatChoice[];
}

export interface StoryDoc {
  version: 1;
  kind: 'avg' | 'chat';
  id: string;
  title: string;
  titleZh: string;
  category: string;
  categoryLabel: string;
  character: string;
  characters: string[];
  charId?: string;
  rewardCgs?: string[];
  steps?: StepData[];
  nodes?: ChatNode[];
}

export interface StoryMeta {
  id: string;
  title: string;
  titleZh: string;
  file: string;
  downloaded: boolean;
  builtIn: boolean;
  complete: boolean;
  character: string;
  characters: string[];
  category: string;
  categoryLabel: string;
  tags: string[];
  dialogue: number;
  voiceTotal: number;
  adult?: boolean;
  kind: 'avg' | 'chat';
}

export interface MasterTables {
  character_info?: Row[];
  only_sex_group_info?: Row[];
  only_sex_info?: Row[];
  [k: string]: unknown;
}

function str(v: unknown): string {
  return v == null ? '' : String(v);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function tr(lang: Record<string, string>, keyOrText: string): string {
  if (!keyOrText) return '';
  const hit = lang[keyOrText];
  if (typeof hit === 'string' && hit) return hit;
  // Lang sometimes differs only in case for keys (AVGDES_ vs AVGDes_).
  return '';
}

function makeTr(lang: Record<string, string>): (keyOrText: string) => string {
  const lower = new Map<string, string>();
  return (keyOrText: string) => {
    const direct = tr(lang, keyOrText);
    if (direct) return direct;
    const lk = keyOrText.toLowerCase();
    let hit = lower.get(lk);
    if (hit === undefined) {
      hit = Object.keys(lang).find(k => k.toLowerCase() === lk);
      lower.set(lk, hit || '');
      if (hit) return lang[hit] || '';
      return '';
    }
    return hit ? (lang[hit] || '') : '';
  };
}

export function canonicalId(id: unknown): string | null {
  const s = String(id ?? '').trim();
  if (s === 'main' || s === 'all') return s === 'all' ? 'main' : s;
  return /^\d{1,5}$/.test(s) ? s : null;
}

const VALID_SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories', 'ui', 'story-ui', 'catalog'];

export function collectionScope(scope: unknown): string {
  const s = String(scope || 'all');
  if (!VALID_SCOPES.includes(s)) throw new Error(`不支持的下载范围：${s}`);
  return s;
}

export interface CompileInput {
  avgRows: Row[];
  langJPN: Record<string, string>;
  langCHS: Record<string, string>;
  maps: AssetMaps;
  master: MasterTables;
}

export interface CompileResult {
  storyMetas: StoryMeta[];
  storyDocs: Record<string, StoryDoc>;
  charNames: Record<string, { ja: string; zh: string; isPlayable: boolean }>;
  characterIds: string[];
  counts: { avg: number; chat: number; h: number; main: number };
}

interface ActiveSlot { modelKey: string; stem: string; x: number; scale: number; visible: boolean; depth: number }

function stageX(toX: number): number {
  // Unity reference positions: -480 (left), 120 (center), 720 (right) on 1920-wide canvas.
  return Math.round(960 + (toX - 120));
}

function dedupeInts(arr: unknown): number[] | undefined {
  if (!Array.isArray(arr) || !arr.length) return undefined;
  const seen = new Set<number>();
  const out: number[] = [];
  for (const v of arr) {
    const n = num(v, NaN);
    if (!Number.isFinite(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out.length ? out : undefined;
}

export function compileStories(input: CompileInput): CompileResult {
  const { avgRows, maps, master } = input;
  const trJa = makeTr(input.langJPN);
  const trZh = makeTr(input.langCHS);

  const charInfo = new Map<string, Row>();
  for (const r of master.character_info || []) {
    const cid = str(r.Id);
    if (cid && cid !== '0') charInfo.set(cid, r);
  }
  // Character 4028 (初穂) and any other roster characters present in Spine/Lang but missing from character_info.
  for (const modelKey of Object.keys(maps.spine)) {
    const cid = modelKey.split('_')[0];
    if (!/^\d+$/.test(cid) || Number(cid) < 3000) continue;
    if (modelKey !== `${cid}_1` || charInfo.has(cid)) continue;
    charInfo.set(cid, { Id: Number(cid), IsPlayable: 1 });
  }

  const charNames: CompileResult['charNames'] = {};
  for (const [cid, r] of charInfo) {
    const ja = trJa(`charName_${cid}`) || trJa(`AvgName_${cid}`) || str(r.Remarks) || cid;
    const zh = trZh(`charName_${cid}`) || trZh(`AvgName_${cid}`) || ja;
    charNames[cid] = { ja, zh, isPlayable: num(r.IsPlayable, 1) === 1 };
  }
  const characterIds = Array.from(charInfo.keys()).filter(c => Number(c) >= 3000 && !!maps.spine[`${c}_1`]).sort((a, b) => Number(a) - Number(b));

  const nameJa = (cid: string) => charNames[cid]?.ja || trJa(`AvgName_${cid}`) || cid;
  const nameZh = (cid: string) => charNames[cid]?.zh || trZh(`AvgName_${cid}`) || nameJa(cid);

  // Resolve BGM key: AVG MusicKey values (AVGNormal etc.) match BGMBundleInfo keys.
  const hasBgm = (k: string) => !!(k && maps.bgm[k]);
  const hasBg = (k: string) => !!(k && (maps.bg[k] || maps.hcg[k]));
  const hasVoice = (k: string) => !!(k && k !== '0' && maps.vo[k]);

  // Group AVG rows by GroupId preserving original Id order inside each group.
  const groups = new Map<number, Row[]>();
  for (const r of avgRows) {
    const g = num(r.GroupId, -1);
    if (g < 0) continue;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(r);
  }
  for (const rows of groups.values()) rows.sort((a, b) => num(a.Id) - num(b.Id));

  const storyMetas: StoryMeta[] = [];
  const storyDocs: Record<string, StoryDoc> = {};
  const counts = { avg: 0, chat: 0, h: 0, main: 0 };

  const speakerInfo = (rawCharName: unknown): { spk?: string; spkZh?: string; spkChar?: string } => {
    const cn = str(rawCharName).trim();
    if (!cn) return {};
    if (cn === 'AVG_USERNAME' || cn === 'AvgName_1') {
      return { spk: trJa('AvgName_1') || 'あなた', spkZh: trZh('AvgName_1') || '你', spkChar: 'player' };
    }
    const m = /^(?:AvgName_|charName_)(\d+)$/.exec(cn);
    if (m) {
      const cid = m[1];
      return { spk: nameJa(cid) || trJa(cn) || cn, spkZh: nameZh(cid) || trZh(cn), spkChar: cid };
    }
    const ja = trJa(cn) || cn;
    const zh = trZh(cn) || ja;
    return { spk: ja, spkZh: zh };
  };

  for (const [gid, rows] of Array.from(groups.entries()).sort((a, b) => a[0] - b[0])) {
    const activeSlots = new Map<number, ActiveSlot>();
    let curBg = '';
    let curBgm = '';
    const seenChars = new Set<string>();
    const charMentions = new Map<string, number>();

    const steps: StepData[] = [];
    let voiceTotal = 0;
    let dialogueCount = 0;

    for (const r of rows) {
      const dlgKey = str(r.Dialogue).trim();
      const t = trJa(dlgKey) || (dlgKey.startsWith('AVG') ? '' : dlgKey);
      const c = trZh(dlgKey) || (trJa(dlgKey) ? t : '');
      const sp = speakerInfo(r.CharName);
      const voice = str(r.VoiceKey).trim();
      const hasV = hasVoice(voice);
      if (hasV) voiceTotal++;
      if (t) dialogueCount++;
      if (sp.spkChar && charInfo.has(sp.spkChar)) {
        charMentions.set(sp.spkChar, (charMentions.get(sp.spkChar) || 0) + 1);
      }

      const bg = str(r.Background).trim();
      const stepBg = bg && hasBg(bg) ? bg : '';
      if (stepBg) curBg = stepBg;

      const mk = str(r.MusicKey).trim();
      if (mk && mk !== '0' && hasBgm(mk) && mk !== curBgm) curBgm = mk;

      const trans = Array.isArray(r.Transitions) ? (r.Transitions as unknown[]) : [];
      let slotsSnap: SlotState[] | undefined;
      let dur = 0;
      if (trans.length) {
        for (const item of trans) {
          if (!Array.isArray(item) || item.length < 18) continue;
          const t = item as unknown[];
          const slotId = num(t[0], -1);
          const modelKey = str(t[17]).trim();
          const fromPos = Array.isArray(t[2]) ? (t[2] as unknown[]) : [0, 50];
          const toPos = Array.isArray(t[3]) ? (t[3] as unknown[]) : [120, 50];
          const toX = num(toPos[0], 120);
          const scale = num(t[4], 1) || 1;
          const sec = Math.max(0, num(t[9], 0.35));
          dur = Math.max(dur, Math.min(sec, 2.0));
          const vis = toX > -1500 && modelKey !== '';
          const prev = activeSlots.get(slotId);
          if (!vis) {
            activeSlots.delete(slotId);
            continue;
          }
          const stem = modelKey.split('_')[0];
          if (charInfo.has(stem)) charMentions.set(stem, (charMentions.get(stem) || 0) + 1);
          activeSlots.set(slotId, {
            modelKey,
            stem,
            x: stageX(toX),
            scale,
            visible: vis,
            depth: num(t[1], slotId),
          });
          if (!prev || prev.modelKey !== modelKey) {
            // model appears
          }
          void fromPos;
        }
        slotsSnap = Array.from(activeSlots.entries())
          .sort((a, b) => a[1].depth - b[1].depth || a[0] - b[0])
          .map(([slot, s]) => ({ slot, modelKey: s.modelKey, stem: s.stem, x: s.x, scale: s.scale, depth: s.depth }));
      }

      let video: StepData['video'];
      const ck = str(r.ClipKey).trim();
      if (ck && ck !== '0') {
        if (ck === '-1') {
          video = { stop: true };
        } else if (ck === 'introFinal') {
          video = { key: 'introFinal', loop: false };
        } else {
          video = { key: ck, loop: num(r.LoopClip, 0) === 1 };
        }
      }

      const order = dedupeInts(r.ModelOrderList);
      const st: StepData = {
        t,
        ...(c && c !== t ? { c } : {}),
        ...sp,
        ...(curBg ? { bg: curBg } : {}),
        ...(curBgm ? { bgm: curBgm } : {}),
        ...(hasV ? { voice } : {}),
        ...(slotsSnap ? { slots: slotsSnap } : {}),
        ...(order ? { order } : {}),
        ...(video ? { video } : {}),
        ...(dur > 0.01 ? { dur: Math.min(dur, 0.8) } : {}),
      };
      if (!t) st.silent = true;
      steps.push(st);
    }

    const sortedChars = Array.from(charMentions.keys()).filter(c => charInfo.has(c)).sort((a, b) => (charMentions.get(b) || 0) - (charMentions.get(a) || 0));
    seenChars.clear();

    let category = 'main';
    let categoryLabel = '主线剧情';
    let title = `主线 ${gid}`;
    let titleZh = `主线 ${gid}`;
    let character = 'main';
    let characters: string[] = sortedChars;
    let tags: string[] = ['内置'];
    let adult = false;

    if (gid === 0 || gid === 997) {
      category = 'prologue'; categoryLabel = '序章';
      const ct = str(rows[0].ChapterTitle);
      const jaTitle = (ct && trJa(ct)) || (gid === 0 ? '序章' : `序章 ${gid}`);
      const zhTitle = (ct && trZh(ct)) || jaTitle;
      title = jaTitle; titleZh = zhTitle;
      character = 'main';
      tags = ['内置', '序章'];
    } else if (gid >= 20000 && gid < 30000) {
      const ch = Math.floor(gid / 100) - 200;
      const ep = gid % 100;
      title = `第${ch}章 第${ep}话`;
      titleZh = title;
      character = 'main';
      tags = ['内置', '主线'];
      counts.main++;
    } else if (gid >= 9100000 && gid < 9200000) {
      category = 'bond'; categoryLabel = '好感与羁绊';
      const top = sortedChars[0];
      const label = top ? nameZh(top) : '角色';
      const labelJa = top ? nameJa(top) : 'キャラ';
      title = `${labelJa} · 羁绊剧情 ${gid}`;
      titleZh = `${label} · 羁绊剧情 ${gid}`;
      character = top || 'main';
      tags = ['内置', '羁绊'];
    } else if (gid >= 920000 && gid < 930000) {
      category = 'side'; categoryLabel = '角色支线';
      const top = sortedChars[0];
      const label = top ? nameZh(top) : '角色';
      const labelJa = top ? nameJa(top) : 'キャラ';
      title = `${labelJa} · 支线 ${gid}`;
      titleZh = `${label} · 支线 ${gid}`;
      character = top || 'main';
      tags = ['内置', '支线'];
    } else {
      const baseCid = Math.floor(gid / 100);
      const sub = gid % 100;
      if ((sub === 1 || sub === 2) && charInfo.has(String(baseCid))) {
        const cid = String(baseCid);
        category = 'h'; categoryLabel = '成人剧情';
        adult = true;
        title = `${nameJa(cid)} · 秘密剧情 ${sub === 1 ? 'Ⅰ' : 'Ⅱ'}`;
        titleZh = `${nameZh(cid)} · 秘密剧情 ${sub === 1 ? 'Ⅰ' : 'Ⅱ'}`;
        character = cid;
        characters = Array.from(new Set([cid, ...sortedChars]));
        tags = ['内置', '成人'];
        counts.h++;
      } else {
        category = 'bond'; categoryLabel = '好感与羁绊';
        title = `剧情 ${gid}`; titleZh = `剧情 ${gid}`;
      }
    }

    const id = `g-${gid}`;
    const file = `stories/${id}.json`;
    const doc: StoryDoc = {
      version: 1, kind: 'avg', id, title, titleZh, category, categoryLabel, character, characters,
      steps,
    };
    storyDocs[id] = doc;
    storyMetas.push({
      id, title, titleZh, file, downloaded: true, builtIn: true, complete: true,
      character, characters, category, categoryLabel, tags, dialogue: dialogueCount, voiceTotal,
      ...(adult ? { adult: true } : {}), kind: 'avg',
    });
    counts.avg++;
  }

  // Branching chat groups (only_sex_group_info + only_sex_info).
  const chatRowsByGroup = new Map<number, Row[]>();
  for (const r of master.only_sex_info || []) {
    const g = num(r.GroupId, -1);
    if (g <= 0) continue;
    if (!chatRowsByGroup.has(g)) chatRowsByGroup.set(g, []);
    chatRowsByGroup.get(g)!.push(r);
  }

  const chatGroups = (master.only_sex_group_info || []).slice().sort((a, b) => num(a.Id) - num(b.Id));
  for (const cg of chatGroups) {
    const gid = num(cg.Id, 0);
    const cid = str(cg.ChapterId);
    if (!gid || !charInfo.has(cid)) continue;
    const rawRows = (chatRowsByGroup.get(gid) || []).slice().sort((a, b) => num(a.StepIndex) - num(b.StepIndex));
    if (!rawRows.length) continue;
    const stepSet = new Set(rawRows.map(r => num(r.StepIndex)));
    const nodes: ChatNode[] = [];
    let dlg = 0;
    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      const stepId = num(r.StepIndex);
      const nextSeq = i + 1 < rawRows.length ? num(rawRows[i + 1].StepIndex) : undefined;
      const rawNext = Array.isArray(r.NextSteps) ? (r.NextSteps as unknown[]).map(x => num(x, -1)).filter(x => stepSet.has(x)) : [];
      const side = num(r.SpeakerSide, 1);
      const key = str(r.DialogueText);
      const text = trJa(key) || (key.startsWith('OSDes_') ? '' : key);
      const textZh = trZh(key) || (text && trJa(key) ? text : '');
      if (text) dlg++;
      const gk = str(r.GalleryKey);
      const gallery = gk && gk !== '0' && maps.hubcg[gk] ? gk : undefined;
      const choices = side === 2 && Array.isArray(r.Choices)
        ? (r.Choices as unknown[]).map((ck, idx) => {
            const ckStr = str(ck);
            const ct = trJa(ckStr) || ckStr;
            const cz = trZh(ckStr) || ct;
            let target = nextSeq === undefined ? -1 : nextSeq;
            if (rawNext[idx] !== undefined) target = rawNext[idx];
            return { text: ct, textZh: cz, next: target };
          }).filter(ch => ch.next >= 0)
        : undefined;
      let nextStep: number | undefined = rawNext[0];
      if (nextStep === undefined && nextSeq !== undefined && stepSet.has(nextSeq)) nextStep = nextSeq;
      nodes.push({
        id: stepId,
        side,
        text,
        ...(textZh && textZh !== text ? { textZh } : {}),
        ...(gallery ? { gallery } : {}),
        ...(nextStep === undefined ? {} : { next: nextStep }),
        ...(choices && choices.length ? { choices } : {}),
      });
    }
    const id = `c-${gid}`;
    const headerKey = str(cg.ChatHeader);
    const title = trJa(headerKey) || `${nameJa(cid)} · 私密聊天`;
    const titleZh = trZh(headerKey) || `${nameZh(cid)} · 私密聊天`;
    const rewardCgs = Array.isArray(cg.GalleryKeys) ? (cg.GalleryKeys as unknown[]).map(String).filter(k => maps.hubcg[k]) : [];
    const doc: StoryDoc = {
      version: 1, kind: 'chat', id, title, titleZh, category: 'chat', categoryLabel: '私密聊天',
      character: cid, characters: [cid], charId: cid, rewardCgs, nodes,
    };
    storyDocs[id] = doc;
    storyMetas.push({
      id, title, titleZh, file: `stories/${id}.json`, downloaded: true, builtIn: true, complete: true,
      character: cid, characters: [cid], category: 'chat', categoryLabel: '私密聊天',
      tags: ['内置', '成人'], dialogue: dlg, voiceTotal: 0, adult: true, kind: 'chat',
    });
    counts.chat++;
  }

  return { storyMetas, storyDocs, charNames, characterIds, counts };
}
