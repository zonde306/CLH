// Pure XML scanning and dialog_text compilation for 巨乳ファンタジー バーストX.

export interface XmlRow {
  attrs: Record<string, string>;
  children: Record<string, string[]>;
}

export function decodeEntities(s: string): string {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttrs(attrText: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = re.exec(attrText); m !== null; m = re.exec(attrText)) {
    const val = m[2] === undefined ? (m[3] || '') : m[2];
    out[m[1]] = decodeEntities(val);
  }
  return out;
}

export function scanRows(xml: string, tag: string): XmlRow[] {
  const out: XmlRow[] = [];
  const safe = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${safe}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${safe}>)`, 'g');
  for (let m = re.exec(xml || ''); m !== null; m = re.exec(xml || '')) {
    const attrs = parseAttrs(m[1] || '');
    const inner = m[2] || '';
    const children: Record<string, string[]> = {};
    if (inner) {
      const cre = /<([\w:-]+)\s*>([\s\S]*?)<\/\1>/g;
      for (let cm = cre.exec(inner); cm !== null; cm = cre.exec(inner)) {
        const t = decodeEntities(cm[2]);
        if (!children[cm[1]]) children[cm[1]] = [];
        children[cm[1]].push(t);
      }
    }
    out.push({ attrs, children });
  }
  return out;
}

export function scanTagAttrs(xml: string, tag: string): Record<string, string>[] {
  return scanRows(xml, tag).map(r => r.attrs);
}

export function cleanSpeaker(name: string): string {
  const n = String(name || '').trim();
  if (!n || n === '-' || n === '－') return '';
  return n.replace(/^《(.*)》$/, '$1');
}

export function cleanText(text: string): string {
  return String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

/** pic_face emotion label -> preferred hero_talk talk_type chain (with character-specific talk_face lookup). */
export const EMOTION_RULES: Record<string, { types: string[]; fallback: string }> = {
  '通常': { types: ['肯定', '召喚自我介紹'], fallback: '01' },
  '微笑み': { types: ['一般強化3', '贈禮2'], fallback: '03' },
  '笑顔': { types: ['喜び', '一般強化3'], fallback: '13' },
  '驚き': { types: ['驚愕'], fallback: '08' },
  '焦り': { types: ['焦り'], fallback: '11' },
  '照れ': { types: ['照れ'], fallback: '12' },
  '怒り・真剣': { types: ['ムカッ', '怒る'], fallback: '05' },
  '激怒': { types: ['怒る', 'ムカッ'], fallback: '04' },
  '悲しみ': { types: ['ため息', '自責'], fallback: '06' },
};

export const EMOTION_LABELS: Record<string, string> = {
  '01': '通常',
  '03': '微笑み',
  '13': '笑顔',
  '08': '驚き',
  '11': '焦り',
  '12': '照れ',
  '05': '怒り・真剣',
  '04': '激怒',
  '06': '悲しみ',
};

export function normFaceNum(s: unknown): string {
  const v = String(s ?? '').trim();
  if (/^\d{1,2}$/.test(v)) return v.padStart(2, '0');
  return v;
}

/**
 * Compute pic_face label -> face patch number ('01'..'13') for a character.
 * `talkFaces` maps hero_talk `talk_type` -> `talk_face` for that character.
 */
export function computeEmotionMap(talkFaces: Record<string, string>, faceList: string[]): Record<string, string> {
  const list = faceList && faceList.length ? faceList : ['01', '03', '08', '11', '12', '05', '04', '06', '13'];
  const pick = (candidates: (string | undefined)[], fallback: string) => {
    for (const c of candidates) {
      const n = normFaceNum(c);
      if (n && list.includes(n)) return n;
    }
    if (list.includes(fallback)) return fallback;
    return list[0] || '01';
  };
  const out: Record<string, string> = {};
  for (const [label, rule] of Object.entries(EMOTION_RULES)) {
    out[label] = pick(rule.types.map(t => talkFaces?.[t]), rule.fallback);
  }
  out['通常'] = out['通常'] || '01';
  // Generic numeric fallback for 特殊1..15 (mapped to numeric face slots when available)
  return out;
}

export function resolvePicFace(picFace: string, emotionMap: Record<string, string> | undefined, faceList?: string[]): string {
  const pf = String(picFace || '').trim();
  const map = emotionMap || {};
  if (!pf) return map['通常'] || '01';
  if (map[pf]) return map[pf];
  const m = pf.match(/^特殊(\d+)$/);
  if (m) {
    const cand = String(parseInt(m[1], 10)).padStart(2, '0');
    if (!faceList || !faceList.length || faceList.includes(cand)) return cand;
  }
  if (/^\d{1,2}$/.test(pf)) return normFaceNum(pf);
  return map['通常'] || '01';
}

export interface StandState {
  g: string;        // hero_group id
  f: string;        // face patch number '01'..'13'
  pos: string;      // '左' | '中' | '右'
  size: number;     // 0.86 / 1 / 1.14
  anim?: string;    // pic_action if any (for enter effect)
}

export interface DcgState {
  id: string;
  ani: string;
  loop: boolean;
}

export interface StoryFrame {
  i: number;
  id: string;
  speaker?: string;
  text?: string;
  note?: string;
  voice?: string;
  voicePack?: string;
  se?: Array<{ tag: string; vol?: number }>;
  bgm?: string;             // changed bgm tag ('' means stopped)
  bg?: string;
  bgPack?: string;
  cg?: string;
  cgPack?: string;
  dcg?: DcgState | null;
  stands?: StandState[];    // full stand snapshot when stands change
  bgv?: { tag: string; pack: string } | null; // null -> stop ambient voice
  bgSe?: { tag: string; vol?: number } | null; // looping bg_sound ambient SE
  fx?: string;              // screen_effect
}

export interface ScriptAssetRefs {
  bgs: Array<{ tag: string; pack: string }>;
  cgs: Array<{ tag: string; pack: string }>;
  dcgs: string[];
  stands: string[];
  bgms: string[];
  se: string[];
}

export interface CompiledScript {
  scriptId: string;
  frames: StoryFrame[];
  cgIds: string[];
  hcgIds: string[];
  characterIds: string[];
  adult: boolean;
  voiceCount: number;
  assets: ScriptAssetRefs;
}

function sizeScale(s: string): number {
  const v = String(s || '').trim();
  if (v === '縮小') return 0.86;
  if (v === '拡大') return 1.14;
  return 1;
}

function parseSeTag(raw: string): { tag: string; vol?: number } | null {
  const s = String(raw || '').trim().replace(/[０-９Ａ-Ｚａ-ｚ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (!s || s === 'non') return null;
  const [base, volStr] = s.split('#');
  const tag = (base || '').trim();
  if (!tag) return null;
  if (volStr !== undefined) {
    const v = Number(volStr);
    if (Number.isFinite(v) && v > 0 && v <= 5) return { tag, vol: Math.min(1, v) };
  }
  return { tag };
}

function normPos(p: string, fallback: string): string {
  const v = String(p || '').trim();
  if (v === '左' || v === '中' || v === '右') return v;
  return fallback;
}

/** Compile a <dialog_text> XML document into ordered frames with full state snapshots. */
export function compileScript(
  scriptId: string,
  xmlText: string,
  emotionsByGroup: Record<string, Record<string, string>> = {},
  faceListByGroup: Record<string, string[]> = {},
): CompiledScript {
  const rows = scanRows(xmlText, 'dialog_text');
  const byId = new Map<string, XmlRow>();
  for (const r of rows) {
    const id = r.attrs.id || '';
    if (id && !byId.has(id)) byId.set(id, r);
  }
  const targeted = new Set<string>();
  for (const r of rows) {
    const nid = (r.attrs.next_id || '').trim();
    if (nid) targeted.add(nid);
  }
  // Start from the chain head with the smallest numeric id not targeted, else smallest id.
  const numericKey = (s: string) => (/^\d+$/.test(s) ? Number(s) : Number.MAX_SAFE_INTEGER);
  const orderedAll = [...byId.values()].sort((a, b) => numericKey(a.attrs.id || '') - numericKey(b.attrs.id || ''));
  const heads = orderedAll.filter(r => !targeted.has(r.attrs.id || ''));
  const startRow = heads[0] || orderedAll[0];

  const chain: XmlRow[] = [];
  const visited = new Set<string>();
  let cur = startRow;
  let guard = 0;
  while (cur && guard < 50000) {
    const id = cur.attrs.id || `__idx_${guard}`;
    if (visited.has(id)) break;
    visited.add(id);
    chain.push(cur);
    const next = (cur.attrs.next_id || '').trim();
    cur = next ? byId.get(next)! : undefined!;
    guard++;
  }
  for (const r of orderedAll) {
    const id = r.attrs.id || '';
    if (id && !visited.has(id)) chain.push(r);
  }

  // Standing portrait state
  const stands = new Map<string, StandState>();
  let curBg = '', curBgPack = '';
  let curCg = '', curCgPack = '';
  let curDcg: { id: string; ani: string; loop: boolean } | null = null;
  let curBgm = '';
  const cgIds = new Set<string>();
  const hcgIds = new Set<string>();
  const charCount = new Map<string, number>();
  const frames: StoryFrame[] = [];
  let voiceCount = 0;
  let curBgSe: { tag: string; vol?: number } | null = null;
  let prevBgSeKey = '';
  let prevBgv = '';
  let prevBg = '', prevBgPack = '', prevCg = '', prevCgPack = '', prevDcgKey = '', prevBgm = '', prevStandsSig = '[]';
  const bgRefs = new Map<string, string>();
  const cgRefs = new Map<string, string>();
  const standIds = new Set<string>();
  const bgmRefs = new Set<string>();
  const seRefs = new Set<string>();

  const applySlot = (hgRaw: string, faceRaw: string, posRaw: string, sizeRaw: string, actionRaw: string, slot: 1 | 2) => {
    const hg = String(hgRaw || '').trim();
    const act = String(actionRaw || '').trim();
    if (act === '立ち絵全消え' || act.includes('立ち絵全消') || act === '全消え') {
      stands.clear();
    } else {
      if (act.includes('左側') && act.includes('消')) {
        for (const g of Array.from(stands.keys())) if (stands.get(g)?.pos === '左') stands.delete(g);
      }
      if (act.includes('右側') && act.includes('消')) {
        for (const g of Array.from(stands.keys())) if (stands.get(g)?.pos === '右') stands.delete(g);
      }
    }
    if (!hg || hg === '0') return;
    const existing = stands.get(hg);
    let fallbackPos = existing?.pos || '中';
    if (!existing && slot === 2) fallbackPos = '右';
    else if (!existing && slot === 1 && stands.size > 0) fallbackPos = '左';
    const pos = normPos(posRaw, fallbackPos);
    const face = resolvePicFace(faceRaw, emotionsByGroup[hg], faceListByGroup[hg]);
    const st: StandState = { g: hg, f: face, pos, size: sizeRaw ? sizeScale(sizeRaw) : (existing?.size || 1) };
    if (act) st.anim = act;
    stands.set(hg, st);
  };

  let pendingNotes: string[] = [];
  for (const row of chain) {
    const a = row.attrs;
    const ch = row.children;
    const nonEmpty = (arr?: string[]) => (arr || []).map(x => String(x || '').trim()).filter(x => !!x && x !== 'non');

    // Background (empty attribute on a row keeps current background; explicit clear handled via 'non' if ever used)
    const bg = (a.background || '').trim();
    const bgPack = (a.background_pack || '').trim();
    if (bg && bg !== 'non') {
      // Official scripts rarely emit cg="non"/hcg_id="non": switching scene background ends the active CG/DCG scene.
      if (bg !== curBg) { curDcg = null; curCg = ''; curCgPack = ''; }
      curBg = bg; curBgPack = bgPack || curBgPack;
    } else if (bg === 'non') { curBg = ''; curBgPack = ''; curDcg = null; curCg = ''; }

    const cg = (a.cg || '').trim();
    const cgPack = (a.cg_pack || '').trim();
    if (cg && cg !== 'non') {
      curCg = cg; curCgPack = cgPack || curCgPack; curDcg = null;
      cgIds.add(cg);
    } else if (cg === 'non') {
      curCg = ''; curCgPack = '';
    }

    const hcgId = (a.hcg_id || '').trim();
    if (hcgId && hcgId !== 'non') {
      curDcg = { id: hcgId, ani: (a.hcg_ani || '').trim(), loop: (a.hcg_loop || '').trim() === '是' || (a.hcg_loop || '').trim().toLowerCase() === 'true' };
      curCg = ''; curCgPack = '';
      hcgIds.add(hcgId);
    } else if (hcgId === 'non') {
      curDcg = null;
    }

    let bgmChanged = false;
    const bgm = (a.bgm || '').trim();
    if (bgm) {
      bgmChanged = bgm !== curBgm;
      curBgm = bgm === 'non' ? '' : bgm;
    }

    applySlot(a.hero_group_id || '', a.pic_face || '', a.pic_pos || '', a.pic_size || '', a.pic_action || '', 1);
    if ((a.hero_group_id2 || '').trim() || (a.pic_action2 || '').trim()) {
      applySlot(a.hero_group_id2 || '', a.pic_face2 || '', a.pic_pos2 || '', a.pic_size2 || '', a.pic_action2 || '', 2);
    }

    const rawText = cleanText(a.text || '');
    const notes: string[] = [];
    const dialogueLines: string[] = [];
    const spkEarly = cleanSpeaker(a.name || '');
    for (const line of rawText ? rawText.split('\n') : []) {
      const t = line.trim();
      // Scenario memo lines embedded in official text: ';' author notes and b<room-id> scene bg labels.
      if (/^[;；]/.test(t) || (!spkEarly && /^b\d{3,4}[\u3000 ]+\S/.test(t))) notes.push(t.replace(/^[;；]\s*/, ''));
      else dialogueLines.push(line);
    }
    const text = dialogueLines.join('\n').trim();
    const voice = (a.voice || '').trim();
    const hasVoice = !!voice && voice !== 'non';
    const bgvList = nonEmpty(ch.back_voice);
    const bgvPacks = nonEmpty(ch.back_voice_pack);
    const bgvItem = bgvList.length
      ? { tag: bgvList[0], pack: bgvPacks[0] || (a.voice_pack || '').trim() || 'K0001' }
      : null;

    const seList = nonEmpty(ch.sound).map(parseSeTag).filter(Boolean) as Array<{ tag: string; vol?: number }>;
    const allSe = seList;
    const rawBgSound = (ch.bg_sound || []).map(x => String(x || '').trim()).filter(Boolean);
    if (rawBgSound.length) {
      if (rawBgSound[0] === 'non' || rawBgSound[0] === '0') curBgSe = null;
      else curBgSe = parseSeTag(rawBgSound[0]);
    }

    const standsArr = [...stands.values()].map(s => ({ g: s.g, f: s.f, pos: s.pos, size: s.size }));
    const standsSig = JSON.stringify(standsArr);
    const dcgKey = curDcg ? `${curDcg.id}|${curDcg.ani}|${curDcg.loop ? 1 : 0}` : '';
    const bgvTag = bgvItem ? `${bgvItem.pack}|${bgvItem.tag}` : '';
    const bgChanged = curBg !== prevBg || curBgPack !== prevBgPack;
    const cgChanged = curCg !== prevCg || curCgPack !== prevCgPack;
    const dcgChanged = dcgKey !== prevDcgKey;
    const standsChanged = standsSig !== prevStandsSig;

    const bgSeKey = curBgSe ? `${curBgSe.tag}|${curBgSe.vol ?? ''}` : '';
    const bgSeChanged = bgSeKey !== prevBgSeKey;

    // Skip pure stage-keeping rows that changed nothing visible/audible
    if (!text && !hasVoice && !allSe.length && !bgmChanged && !bgChanged && !cgChanged && !dcgChanged && !standsChanged && !bgvItem && !bgSeChanged) {
      if (notes.length) pendingNotes = [...pendingNotes, ...notes];
      continue;
    }

    for (const st of standsArr) {
      standIds.add(st.g);
      charCount.set(st.g, (charCount.get(st.g) || 0) + 1);
    }

    const f: StoryFrame = { i: frames.length, id: a.id || String(frames.length + 1) };
    if (spkEarly) f.speaker = spkEarly;
    if (text) f.text = text;
    if (pendingNotes.length || notes.length) {
      f.note = [...pendingNotes, ...notes].join('\n');
      pendingNotes = [];
    }
    if (hasVoice) {
      f.voice = voice;
      f.voicePack = (a.voice_pack || '').trim() || 'K0001';
      voiceCount++;
    }
    if (allSe.length) {
      f.se = allSe.map(x => x.vol !== undefined ? { tag: x.tag, vol: x.vol } : { tag: x.tag });
      for (const x of allSe) seRefs.add(x.tag);
    }
    if (bgSeChanged) {
      f.bgSe = curBgSe ? { tag: curBgSe.tag, vol: curBgSe.vol } : null;
      if (curBgSe) seRefs.add(curBgSe.tag);
      prevBgSeKey = bgSeKey;
    }
    if (bgChanged) { f.bg = curBg; f.bgPack = curBgPack; prevBg = curBg; prevBgPack = curBgPack; }
    if (curBg && curBg !== 'non') bgRefs.set(curBg, curBgPack);
    if (cgChanged) { f.cg = curCg; f.cgPack = curCgPack; prevCg = curCg; prevCgPack = curCgPack; }
    if (curCg && curCg !== 'non') cgRefs.set(curCg, curCgPack);
    if (dcgChanged) { f.dcg = curDcg ? { ...curDcg } : null; prevDcgKey = dcgKey; }
    if (standsChanged) { f.stands = standsArr; prevStandsSig = standsSig; }
    if (bgmChanged || curBgm !== prevBgm) {
      f.bgm = curBgm;
      if (curBgm) bgmRefs.add(curBgm);
      prevBgm = curBgm;
    }
    if (bgvTag !== prevBgv) {
      f.bgv = bgvItem ? { tag: bgvItem.tag, pack: bgvItem.pack } : null;
      prevBgv = bgvTag;
    }
    const fx = (a.screen_effect || '').trim();
    if (fx && fx !== 'non') f.fx = fx;
    frames.push(f);
  }

  const characterIds = [...charCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([g]) => g);

  return {
    scriptId,
    frames,
    cgIds: [...cgIds],
    hcgIds: [...hcgIds],
    characterIds,
    adult: hcgIds.size > 0 || /_H$|_BK$/i.test(String(chain[0]?.attrs.voice_pack || '')),
    voiceCount,
    assets: {
      bgs: [...bgRefs.entries()].map(([tag, pack]) => ({ tag, pack })),
      cgs: [...cgRefs.entries()].map(([tag, pack]) => ({ tag, pack })),
      dcgs: [...hcgIds],
      stands: [...standIds],
      bgms: [...bgmRefs],
      se: [...seRefs],
    },
  };
}

