import { METHOD_TABLE } from './method-table.ts';

export const CAST_SPINE_PREFIX = 'Adv/Cast/';
export const DEFAULT_CAST_SPINE = 'Adv/Cast/cast00001/iroha_3';
export const HORIZONTAL_CAST_SCALE = 0.9;
export const GRAY_COLOR = [188, 188, 188];

export interface RawRecord {
  rawName: string;
  method: string;
  line: number;
  args: string[];
  text: string;
  fileName: string;
  fileType: string;
}

const EXACT_MAP = new Map<string, string>();
const LOWER_MAP = new Map<string, string>();
for (const entry of METHOD_TABLE) {
  for (const key of [entry.symbol, ...(entry.aliases || [])]) {
    if (!key) continue;
    EXACT_MAP.set(key, entry.symbol);
    const low = key.toLowerCase();
    if (!LOWER_MAP.has(low)) LOWER_MAP.set(low, entry.symbol);
  }
}
// Known script typos / casing variants seen in the 2,422 official scripts.
LOWER_MAP.set('playbgm', 'PlayBgm');
LOWER_MAP.set('playse', 'PlaySe');
LOWER_MAP.set('waitmethod', 'WaitMethod');
LOWER_MAP.set('endkit', 'EndSkit');
EXACT_MAP.set('EndSKit', 'EndSkit');
EXACT_MAP.set('EndSki', 'EndSkit');
EXACT_MAP.set('StratSkit', 'StartSkit');

export function canonicalMethod(rawName: string): string {
  const name = String(rawName || '').trim();
  return EXACT_MAP.get(name) || LOWER_MAP.get(name.toLowerCase()) || name;
}

export function parseScript(input: string): RawRecord[] {
  const text = String(input || '').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/);
  const records: RawRecord[] = [];
  let pending: RawRecord | null = null;

  const flush = () => {
    if (pending === null) return;
    let body = pending.text;
    if (body.endsWith('\n')) body = body.slice(0, -1);
    pending.text = body;
    records.push(pending);
    pending = null;
  };

  lines.forEach((line, index) => {
    if (!line) return;
    const trimmedLeft = line.replace(/^[\s]+/, '');
    if (trimmedLeft.startsWith('//')) return;
    if (line.startsWith('@')) {
      flush();
      const parts = line.split(/,(?![^\[]*\])/);
      const rawName = String(parts[0] || '').slice(1).trim();
      pending = {
        rawName,
        method: canonicalMethod(rawName),
        line: index + 1,
        args: parts.slice(1, 8).map(v => (v === undefined ? '' : String(v).trim())),
        text: '',
        fileName: parts.length > 8 ? String(parts[8] || '').trim() : '',
        fileType: parts.length > 9 ? String(parts[9] || '').trim() : ''
      };
    } else if (line.startsWith('$$')) {
      if (pending === null) return;
      const parts = line.slice(2).split(',');
      pending.fileName = String(parts[0] || '').trim();
      pending.fileType = parts.length > 1 ? String(parts[1] || '').trim() : '';
    } else if (pending) {
      pending.text = `${pending.text}${line}\n`;
    }
  });
  flush();
  return records;
}

export interface CastTableEntry {
  symbol: string;
  skitId?: string;
  spineFile?: string;
  alias?: string[];
  horizontalPosition?: { x: number; y: number };
  varticalPosition?: { x: number; y: number };
  animationTable?: Array<{ symbol: string; alias?: string[]; tracks: Array<{ animation: string | null; mix?: number }> }>;
}

export interface AdvConfig {
  setting?: { horizontalCastScale?: number; grayingCastColor?: number[] };
  castPositionTable?: Array<{ symbol: string; x: number; y: number; alias?: string[] }>;
  castTable?: CastTableEntry[];
  defaultCastAnimationTable?: Array<{ symbol: string; alias?: string[]; tracks: Array<{ animation: string | null; mix?: number }> }>;
}

export interface CastLookup {
  byAlias: Map<string, CastTableEntry>;
  posMap: Map<string, { x: number; y: number }>;
  animationMaps: Map<string, Map<string, Array<{ animation: string | null; mix?: number }>>>;
}

function mapEntries<T extends { symbol: string; alias?: string[] }>(items: T[]): Map<string, T> {
  const out = new Map<string, T>();
  for (const item of items || []) {
    out.set(item.symbol, item);
    for (const a of item.alias || []) if (!out.has(a)) out.set(a, item);
  }
  return out;
}

export function buildCastLookup(config: AdvConfig): CastLookup {
  const castList = config.castTable || [];
  const byAlias = mapEntries(castList);
  const posMap = mapEntries(config.castPositionTable || []) as Map<string, { x: number; y: number }>;
  for (const [k, v] of mapEntries(config.castPositionTable || [])) posMap.set(k, { x: v.x, y: v.y });
  const defaultAnims = config.defaultCastAnimationTable || [];
  const defMap = new Map<string, Array<{ animation: string | null; mix?: number }>>();
  for (const row of defaultAnims) for (const k of [row.symbol, ...(row.alias || [])]) defMap.set(k, row.tracks);
  const animationMaps = new Map<string, Map<string, Array<{ animation: string | null; mix?: number }>>>();
  for (const cast of castList) {
    const m = new Map<string, Array<{ animation: string | null; mix?: number }>>();
    for (const row of cast.animationTable || []) {
      for (const k of [row.symbol, ...(row.alias || [])]) m.set(k, row.tracks);
    }
    for (const [k, tracks] of defMap) if (!m.has(k)) m.set(k, tracks);
    animationMaps.set(cast.symbol, m);
  }
  return { byAlias, posMap, animationMaps };
}

/** Special roman/group keys for non-heroine castTable rows sharing placeholder spine files. */
const SPECIAL_CAST_GROUP: Record<string, string> = {
  Cast000: 'protagonist',
  Cast009: 'grandfather',
  Object000: 'robot',
  Cast9903: 'kanon',
  Cast9905: 'scarlet'
};

export function characterGroupForCast(entry: CastTableEntry | undefined, fallbackKey = ''): string {
  if (!entry) return fallbackKey;
  if (SPECIAL_CAST_GROUP[entry.symbol]) return SPECIAL_CAST_GROUP[entry.symbol];
  const base = (entry.spineFile || '').split('/').pop() || '';
  const m = base.match(/^([a-zA-Z]+)_/);
  if (m) return m[1].toLowerCase();
  return entry.symbol.toLowerCase();
}

export function modelSlug(modelPath: string): string {
  return String(modelPath || '').replace(/^Adv\/Cast\//, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
}

export interface LogicalCast {
  key: string;
  modelPath: string;
  tracks: string[];
  pos: [number, number];
  basePos: [number, number];
  scale: number;
  alpha: number;
  gray: boolean;
  layer: number;
  shake: boolean;
}

export interface LogicalStill {
  path: string;
  type: string;
  anim: string;
  hold?: boolean;
}

export interface LogicalFrame {
  name: string;
  speakerKey: string;
  text: string;
  voice: string;
  bg: string;
  still: LogicalStill | null;
  screenBlack: boolean;
  screenHidden: boolean;
  flash: string;
  bgm: string;
  bgVoice: string[];
  se: string[];
  casts: LogicalCast[];
  charKeys: string[];
}

export interface CompiledScript {
  frames: LogicalFrame[];
  bgPaths: string[];
  stills: Array<{ path: string; type: string }>;
  voices: string[];
  bgmPaths: string[];
  sePaths: string[];
  bgVoices: string[];
  modelPaths: string[];
  charKeys: string[];
}

function makePosition(posMap: Map<string, { x: number; y: number }>, a?: string, b?: string): [number, number] {
  const found = posMap.get(String(a || '')) || { x: 0, y: 0 };
  const dx = parseInt(String(a || ''), 10);
  const dy = parseInt(String(b || ''), 10);
  return [found.x + (dx || 0), found.y + (dy || 0)];
}

function cloneTracks(tracks: Array<{ animation?: string | null }>): Array<{ animation: string | null }> {
  return (tracks || []).map(t => ({ animation: t && t.animation && t.animation !== 'none' ? t.animation : null }));
}

function parseTrackList(raw: string): Array<{ animation: string | null } | null> {
  const s = String(raw || '');
  if (s.charAt(0) === '[') {
    return s.slice(1, s.length - 1).split(',').map(a => {
      const v = a.trim();
      if (!v) return null;
      return { animation: v === 'none' ? null : v };
    });
  }
  return [{ animation: s && s !== 'none' ? s : null }];
}

export function compileScript(input: string | RawRecord[], config: AdvConfig, lookup?: CastLookup): CompiledScript {
  const records = Array.isArray(input) ? input : parseScript(input);
  const lk = lookup || buildCastLookup(config);
  const hScale = config.setting?.horizontalCastScale || 0.9;

  interface StageCast {
    key: string;
    entry?: CastTableEntry;
    modelPath: string;
    tracks: Array<{ animation: string | null }>;
    pos: [number, number];
    scale: number;
    gray: boolean;
    layer: number;
    shake: boolean;
  }

  const stage = new Map<string, StageCast>();
  let bg = '';
  let still: LogicalStill | null = null;
  let screenBlack = false;
  let screenHidden = false;
  let bgm = '';
  const bgVoiceMap = new Map<string, string>();
  let pendingSe: string[] = [];
  let pendingFlash = '';
  const frames: LogicalFrame[] = [];

  const makeAnimation = (key: string, alias?: string): Array<{ animation: string | null }> => {
    const entry = lk.byAlias.get(key);
    const animMap = entry ? lk.animationMaps.get(entry.symbol) : undefined;
    const symbolTracks = entry ? lk.animationMaps.get(entry.symbol) : undefined;
    const defaultTracks = symbolTracks ? (symbolTracks.get('animation_0') || symbolTracks.values().next().value) : undefined;
    const picked = (alias && animMap ? animMap.get(alias) : undefined) || defaultTracks;
    return cloneTracks(picked || []);
  };

  const relayer = (targetId?: string, targetLayer?: number) => {
    if (targetId !== undefined && targetLayer !== undefined) {
      for (const [k, c] of stage) if (k !== targetId && c.layer >= targetLayer) c.layer += 1;
    }
    const sorted = [...stage.values()].sort((a, b) => a.layer - b.layer);
    sorted.forEach((c, i) => { c.layer = i; });
  };

  const findOnStage = (key: string): StageCast | undefined => {
    if (stage.has(key)) return stage.get(key);
    const entry = lk.byAlias.get(key);
    if (!entry) return undefined;
    for (const c of stage.values()) if (c.entry?.symbol === entry.symbol) return c;
    return undefined;
  };

  const cleanBody = (raw: string) => {
    const lines = String(raw || '').split('\n');
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join('\n').trim();
  };

  const pushFrame = (name: string, speakerKey: string, body: string, voice: string) => {
    const text = cleanBody(body);
    if (!text && !voice) return;
    const sortedCasts = [...stage.values()].sort((a, b) => a.layer - b.layer);
    const casts: LogicalCast[] = sortedCasts.map(c => {
      const bp = c.entry?.horizontalPosition || { x: 0, y: 0 };
      return {
        key: c.key,
        modelPath: c.modelPath,
        tracks: c.tracks.map(t => t.animation || ''),
        pos: [c.pos[0], c.pos[1]],
        basePos: [bp.x || 0, bp.y || 0],
        scale: c.scale * hScale,
        alpha: 1,
        gray: c.gray,
        layer: c.layer,
        shake: c.shake
      };
    });
    const charKeys = new Set<string>();
    for (const c of sortedCasts) charKeys.add(characterGroupForCast(c.entry, c.key));
    const speakerEntry = lk.byAlias.get(speakerKey);
    if (speakerEntry) charKeys.add(characterGroupForCast(speakerEntry, speakerKey));
    frames.push({
      name,
      speakerKey,
      text,
      voice: voice || '',
      bg,
      still: still ? { ...still } : null,
      screenBlack,
      screenHidden,
      flash: pendingFlash,
      bgm,
      bgVoice: [...bgVoiceMap.values()].filter(Boolean),
      se: pendingSe.slice(),
      casts,
      charKeys: [...charKeys]
    });
    pendingSe = [];
    pendingFlash = '';
  };

  for (const r of records) {
    const m = r.method;
    if (/skit/i.test(m) || /skit/i.test(r.rawName)) continue;
    const a = r.args;
    switch (m) {
      case 'ShowBg': {
        const rawBg = r.fileName || a[0] || '';
        if (rawBg) bg = rawBg.startsWith('Adv/') ? rawBg : `Adv/Bg/${rawBg}`;
        else bg = '';
        break;
      }
      case 'HideBg':
        bg = '';
        break;
      case 'ShowStill':
        if ((r.fileName || a[0])) still = { path: r.fileName || a[0] || '', type: r.fileType || 'Image', anim: '' };
        break;
      case 'HideStill':
        still = null;
        break;
      case 'PlayStillAnimation':
        if (still) { still.anim = a[0] || 'still_01'; still.hold = false; }
        break;
      case 'StopStillAnimation':
        if (still) still.hold = true;
        break;
      case 'FadeOutScreen':
        screenBlack = true;
        break;
      case 'FadeInScreen':
        screenBlack = false;
        break;
      case 'HideScreen':
        screenHidden = true;
        break;
      case 'ShowScreen':
        screenHidden = false;
        break;
      case 'FlashScreen':
        pendingFlash = a[4] || '#FFFFFF';
        break;
      case 'PlayBgm':
        bgm = r.fileName || a[0] || '';
        break;
      case 'StopBgm':
        bgm = '';
        break;
      case 'PlaySe':
        if (r.fileName || a[0]) pendingSe.push(r.fileName || a[0] || '');
        break;
      case 'PlayBgVoice':
        bgVoiceMap.set(String(a[0] || '0'), r.fileName || '');
        break;
      case 'StopBgVoice':
        if (a[0] !== undefined && a[0] !== '') bgVoiceMap.delete(String(a[0]));
        else bgVoiceMap.clear();
        break;
      case 'ShowCast': {
        const key = a[0] || '';
        if (!key) break;
        const entry = lk.byAlias.get(key);
        const modelPath = entry?.spineFile ? CAST_SPINE_PREFIX + entry.spineFile : DEFAULT_CAST_SPINE;
        const sc = Number(a[6]);
        stage.set(key, {
          key,
          entry,
          modelPath,
          tracks: makeAnimation(key, a[2] || '通常'),
          pos: makePosition(lk.posMap, a[4], a[5]),
          scale: isNaN(sc) || !a[6] ? 1 : sc,
          gray: false,
          layer: Number(a[1]) || 0,
          shake: false
        });
        relayer(key, Number(a[1]) || 0);
        break;
      }
      case 'ChangeCast': {
        const key = a[0] || '';
        const cur = stage.get(key);
        if (cur) {
          const entry = lk.byAlias.get(key);
          cur.entry = entry || cur.entry;
          cur.modelPath = entry?.spineFile ? CAST_SPINE_PREFIX + entry.spineFile : cur.modelPath;
          cur.layer = Number(a[1]) || 0;
          cur.tracks = makeAnimation(key, a[2] || '');
          relayer(key, cur.layer);
        }
        break;
      }
      case 'ChangeCastLayer': {
        const cur = stage.get(a[0] || '');
        if (cur) { cur.layer = Number(a[1]) || 0; relayer(cur.key, cur.layer); }
        break;
      }
      case 'ChangeCastAnimation': {
        const cur = stage.get(a[0] || '');
        if (cur) { cur.tracks = makeAnimation(a[0] || '', a[1] || ''); relayer(cur.key, cur.layer); }
        break;
      }
      case 'ChangeCastAnimationTrack': {
        const cur = stage.get(a[0] || '');
        if (cur) {
          const start = Number(a[1]) || 0;
          const next = parseTrackList(a[2] || '');
          const merged = cur.tracks.map(t => ({ ...t }));
          for (let i = 0; i < merged.length - start && i < next.length; i++) if (next[i]) merged[i + start] = next[i]!;
          cur.tracks = merged;
          relayer(cur.key, cur.layer);
        }
        break;
      }
      case 'MoveCast': {
        const cur = stage.get(a[0] || '');
        if (cur) {
          cur.layer = Number(a[1]) || 0;
          cur.pos = makePosition(lk.posMap, a[3], a[4]);
          relayer(cur.key, cur.layer);
        }
        break;
      }
      case 'GrayCast':
      case 'StopGrayingCast': {
        const on = m === 'GrayCast';
        const targets = [a[0], a[1], a[2], a[3], a[4]].filter(Boolean);
        for (const t of targets) {
          if (t === '全部' || t.toLowerCase() === 'all') { for (const c of stage.values()) c.gray = on; }
          else {
            const cur = stage.get(t) || findOnStage(t);
            if (cur) cur.gray = on;
          }
        }
        break;
      }
      case 'HideCast': {
        const cur = stage.get(a[0] || '');
        if (cur) stage.delete(cur.key);
        break;
      }
      case 'ZoomCast': {
        const cur = stage.get(a[0] || '');
        const s = Number(a[1]);
        if (cur && !isNaN(s) && a[1] !== '') cur.scale = s;
        break;
      }
      case 'ShakeCastV':
      case 'ShakeCastH': {
        const cur = stage.get(a[0] || '');
        if (cur) cur.shake = true;
        break;
      }
      case 'StopShakingCastV':
      case 'StopShakingCastH': {
        const cur = stage.get(a[0] || '');
        if (cur) cur.shake = false;
        break;
      }
      case 'ShowCastMessage': {
        const key = a[0] || '';
        const speaker = findOnStage(key);
        for (const c of stage.values()) c.gray = speaker ? c !== speaker : true;
        if (speaker) { speaker.layer = 0; relayer(speaker.key, 0); }
        pushFrame(a[1] ? a[1] : key, key, r.text, r.fileName);
        break;
      }
      case 'ShowMessage':
        pushFrame(a[0] || '', a[0] || '', r.text, r.fileName);
        break;
      default:
        break;
    }
  }

  // Ensure trailing BGM / background / still that has no following dialogue is still referenced.
  const tailBg = frames.map(f => f.bg).concat(bg ? [bg] : []);
  const bgPaths = [...new Set(tailBg.filter(Boolean))];
  const stillMap = new Map<string, { path: string; type: string }>();
  for (const f of frames) if (f.still) stillMap.set(`${f.still.path}|${f.still.type}`, { path: f.still.path, type: f.still.type });
  if (still) stillMap.set(`${still.path}|${still.type}`, { path: still.path, type: still.type });
  const voices = [...new Set(frames.map(f => f.voice).filter(Boolean))];
  const tailBgm = frames.map(f => f.bgm).concat(bgm ? [bgm] : []);
  const bgmPaths = [...new Set(tailBgm.filter(Boolean))];
  const sePaths = [...new Set(frames.flatMap(f => f.se))];
  const bgVoices = [...new Set(frames.flatMap(f => f.bgVoice))];
  const modelPaths = [...new Set(frames.flatMap(f => f.casts.map(c => c.modelPath)))];
  const charKeySet = new Set<string>();
  for (const f of frames) for (const k of f.charKeys) charKeySet.add(k);

  return { frames, bgPaths, stills: [...stillMap.values()], voices, bgmPaths, sePaths, bgVoices, modelPaths, charKeys: [...charKeySet] };
}

export function parseStoryTitle(text: string, fallbackName: string): string {
  const head = String(text || '').slice(0, 1200).split(/\r?\n/).filter(l => l.includes('//') && !l.trim().startsWith('@'));
  for (const line of head) {
    const m = line.match(/タイトル[「『"]([^」』"\n]+)[」』"]/);
    if (m) {
      const part = line.match(/(好感度[A-Z0-9Ａ-Ｚ]+パート|パート[A-Z0-9Ａ-Ｚ]+)/);
      const core = m[1].replace(/^[「『"]+/, '').trim();
      return part ? `${core}（${part[1].replace(/[Ａ-Ｚ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))}）` : core;
    }
  }
  for (const line of head) {
    const m = line.match(/「([^」\n]+)」/);
    if (m) return m[1];
  }
  for (const line of head) {
    const raw = line.replace(/^\s*\/\/\s*/, '').replace(/-+/g, '').trim();
    if (!raw || raw === 'converted' || /^\[/.test(raw)) continue;
    const clean = raw
      .replace(/20\d{6}/g, '')
      .replace(/[\u4e00-\u9fa5ぁ-んァ-ン]{2,4}制作/g, '')
      .replace(/制作/g, '')
      .replace(/[★Ｒ]+\d*(パート)?/g, m2 => (m2.includes('パート') ? ' 好感度パート' : ''))
      .replace(/^【】/, '')
      .replace(/タイトル\s*[「『"][\s]*[」』"]/, '')
      .replace(/^「(?![^\n]*」)([^\n]*)$/, '$1')
      .replace(/[_\s]+/g, ' ')
      .trim();
    if (clean && clean.length <= 50) return clean;
  }
  const stem = String(fallbackName || '').split('/').pop() || String(fallbackName || '剧情');
  const idPart = stem.replace(/^story/i, '').replace(/_/g, '-');
  return `剧情 ${idPart}`;
}
