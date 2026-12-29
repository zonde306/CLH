export interface ScriptRow {
  ADVENT_ID?: number;
  ADVENT_NEXT_ID?: number;
  ADVENT_TYPE?: string;
  LOAD_FILE?: string;
  TARGET?: string;
  POSTION?: string | number;
  EMOTION_ID?: number | string;
  CHARA_NAME?: string;
  TALK_TEXT?: string;
  TONE_TYPE?: number | string;
  WIDTH?: number;
  HEIGHT?: number;
  X?: number;
  Y?: number;
  ANIME_TIME?: number | string;
  REVERSE_TYPE?: number | string;
}

export interface PortraitSlot {
  slot: string;
  image: string;
  pos: string;
  scale: number;
  flip: boolean;
}

export interface StepEffect {
  type: string;
  target?: string;
}

export interface StoryStep {
  index: number;
  sourceId: number;
  speaker: string;
  text: string;
  bg: string;
  cg: string;
  anim: string;
  bgm: string;
  portraits: PortraitSlot[];
  sfx: string[];
  effects: StepEffect[];
}

export interface StoryAnim {
  frames: string[];
  fps: number;
}

export interface CompiledStory {
  id: string;
  title: string;
  category: string;
  categoryLabel: string;
  adult: boolean;
  characterId?: string;
  charIds: string[];
  anims: Record<string, StoryAnim>;
  steps: StoryStep[];
  referencedImages: string[];
  animeKeys: string[];
  hStillCount: number;
}

export interface EpisodeMeta {
  category: string;
  categoryLabel: string;
  title: string;
  adult: boolean;
  characterId?: string;
}

export interface MediaIndexLike {
  images: Record<string, { file: string }>;
  bgm: Record<string, string>;
  se: Record<string, string>;
}

export interface CompilerContext {
  media: MediaIndexLike;
  imageFramesCache?: Map<string, string[]>;
}

export function cleanText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

export function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function buildRowMap(rows: ScriptRow[]): Map<number, ScriptRow> {
  const map = new Map<number, ScriptRow>();
  for (const r of rows) {
    const id = toNum(r.ADVENT_ID);
    const type = String(r.ADVENT_TYPE || '').trim();
    if (id <= 0 || !type) continue;
    map.set(id, r);
  }
  return map;
}

export function traceChain(map: Map<number, ScriptRow>, startId: number): ScriptRow[] {
  const chain: ScriptRow[] = [];
  const seen = new Set<number>();
  let curId = startId;
  for (let guard = 0; guard < 20000 && curId > 0; guard++) {
    if (seen.has(curId)) break;
    seen.add(curId);
    const row = map.get(curId);
    if (!row) break;
    chain.push(row);
    if (String(row.ADVENT_TYPE || '').toUpperCase() === 'END') break;
    curId = toNum(row.ADVENT_NEXT_ID);
  }
  return chain;
}

export function findRootStarts(map: Map<number, ScriptRow>): number[] {
  const referenced = new Set<number>();
  for (const r of map.values()) {
    const nxt = toNum(r.ADVENT_NEXT_ID);
    if (nxt > 0) referenced.add(nxt);
  }
  const roots: number[] = [];
  for (const [id, r] of map) {
    if (!referenced.has(id) && String(r.ADVENT_TYPE || '').toUpperCase() !== 'END') roots.push(id);
  }
  return roots.sort((a, b) => a - b);
}

export function resolveAnimFrames(ctx: CompilerContext, baseLower: string): string[] {
  const cached = ctx.imageFramesCache?.get(baseLower);
  if (cached) return cached;
  const frames: string[] = [];
  for (let i = 1; i <= 200; i++) {
    const hit = ctx.media.images[`${baseLower}${i}`];
    if (!hit) break;
    frames.push(hit.file);
  }
  ctx.imageFramesCache?.set(baseLower, frames);
  return frames;
}

export function resolveBgmFile(raw: unknown, media: MediaIndexLike): string {
  const s = String(raw ?? '').trim();
  if (!s || s.toUpperCase() === 'NONE') return '';
  const m = /^BGM_?(\d+)$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    const key = `bgm${String(n).padStart(2, '0')}_loop`;
    if (media.bgm[key]) return media.bgm[key];
  }
  const low = s.toLowerCase();
  return media.bgm[low] || '';
}

const sePrefixCache = new WeakMap<MediaIndexLike, Map<string, string>>();

export function resolveSeFile(raw: unknown, media: MediaIndexLike): string {
  const s = String(raw ?? '').trim();
  if (!s || s.toUpperCase() === 'NONE') return '';
  const low = s.toLowerCase();
  if (media.se[low]) return media.se[low];
  let prefixes = sePrefixCache.get(media);
  if (!prefixes) {
    prefixes = new Map<string, string>();
    for (const [k, file] of Object.entries(media.se)) {
      const code = k.slice(0, 5);
      if (/^\d{2}_\d{2}$/.test(code) && !prefixes.has(code)) prefixes.set(code, file);
    }
    sePrefixCache.set(media, prefixes);
  }
  const codeMatch = /^(?:se[_-]?)?(\d{2})[_-]?(\d{2})/i.exec(low);
  if (codeMatch) {
    const code = `${codeMatch[1]}_${codeMatch[2]}`;
    const hit = prefixes.get(code);
    if (hit) return hit;
  }
  return '';
}

export function resolvePos(rawPos: unknown, target: string): string {
  const p = String(rawPos ?? '').trim().toUpperCase();
  if (p) {
    if (p.startsWith('L')) return 'LEFT';
    if (p.startsWith('R')) return 'RIGHT';
    if (p.startsWith('C')) return 'CENTER';
  }
  const t = String(target || '').toUpperCase();
  if (t === 'TARGET_A') return 'LEFT';
  if (t === 'TARGET_C') return 'RIGHT';
  return 'CENTER';
}

export function compileEpisode(id: string, chain: ScriptRow[], meta: EpisodeMeta, ctx: CompilerContext): CompiledStory {
  const media = ctx.media;
  const slots = new Map<string, PortraitSlot>();
  const anims: Record<string, StoryAnim> = {};
  const steps: StoryStep[] = [];
  const referencedImages = new Set<string>();
  const animeKeys = new Set<string>();
  const charIdSet = new Set<string>();
  if (meta.characterId) charIdSet.add(meta.characterId);

  let curBg = '';
  let curCg = '';
  let curAnim = '';
  let curBgm = '';
  let pendingSfx: string[] = [];
  let pendingEffects: StepEffect[] = [];
  let hStillCount = 0;

  curBg = media.images['bg01']?.file || media.images['bg00']?.file || '';

  const snapshotStep = (row: ScriptRow, text: string, speaker: string) => {
    steps.push({
      index: steps.length,
      sourceId: toNum(row.ADVENT_ID),
      speaker,
      text,
      bg: curBg,
      cg: curCg,
      anim: curAnim,
      bgm: curBgm,
      portraits: [...slots.values()].map(p => ({ ...p })),
      sfx: pendingSfx,
      effects: pendingEffects,
    });
    pendingSfx = [];
    pendingEffects = [];
  };

  for (const row of chain) {
    const type = String(row.ADVENT_TYPE || '').trim().toUpperCase();
    if (!type || type === 'END') continue;
    const load = String(row.LOAD_FILE ?? '').trim();
    const loadLow = load.toLowerCase();
    const target = String(row.TARGET ?? '').trim().toUpperCase();

    switch (type) {
      case 'TALK': {
        let speaker = cleanText(row.CHARA_NAME).replace(/\{0\}/g, 'あなた');
        const text = cleanText(row.TALK_TEXT).replace(/\{0\}/g, 'あなた');
        if (speaker === 'ナレーション' || speaker.toLowerCase() === 'narration') speaker = '';
        snapshotStep(row, text, speaker);
        break;
      }
      case 'CG': {
        if (!loadLow) {
          if (target === 'TARGET_BLACK' || target === 'TARGET_WHITE') {
            curCg = '';
            curAnim = '';
            pendingEffects.push({ type: target === 'TARGET_WHITE' ? 'flash-white' : 'flash-black' });
          }
          break;
        }
        if (/^bg\d+$/.test(loadLow)) {
          const bgFile = media.images[loadLow]?.file;
          if (bgFile) {
            curBg = bgFile;
            curCg = '';
            curAnim = '';
            referencedImages.add(bgFile);
          }
          break;
        }
        if (loadLow.startsWith('anime_')) {
          const hasTailDigits = /\d$/.test(loadLow);
          if (!hasTailDigits) {
            const frames = resolveAnimFrames(ctx, loadLow);
            if (frames.length >= 2) {
              const fps = Number(row.ANIME_TIME) > 0 ? Math.max(4, Math.min(30, Number(row.ANIME_TIME))) : 12;
              anims[loadLow] = { frames, fps };
              curAnim = loadLow;
              curCg = frames[0];
              animeKeys.add(loadLow);
              referencedImages.add(frames[0]);
              break;
            }
          }
          const exact = media.images[loadLow]?.file || '';
          if (exact) {
            curAnim = '';
            curCg = exact;
            referencedImages.add(exact);
          } else {
            const frames = resolveAnimFrames(ctx, loadLow.replace(/\d+$/, ''));
            if (frames.length) { curCg = frames[0]; curAnim = loadLow.replace(/\d+$/, ''); if (anims[curAnim]) referencedImages.add(frames[0]); }
          }
          break;
        }
        const stillFile = media.images[loadLow]?.file;
        if (stillFile) {
          curAnim = '';
          curCg = stillFile;
          referencedImages.add(stillFile);
          if (loadLow.startsWith('h_stl_')) hStillCount++;
        } else if (target === 'TARGET_BLACK') {
          curCg = '';
          curAnim = '';
        }
        break;
      }
      case 'IN_CHARA': {
        const file = media.images[loadLow]?.file;
        if (!file) break;
        const slotName = target || 'TARGET_B';
        const w = toNum(row.WIDTH) || 1024;
        const scale = Math.max(0.4, Math.min(2.0, w / 1024));
        slots.set(slotName, {
          slot: slotName,
          image: file,
          pos: resolvePos(row.POSTION, slotName),
          scale,
          flip: toNum(row.REVERSE_TYPE) !== 0,
        });
        referencedImages.add(file);
        break;
      }
      case 'OUT_CHARA': {
        if (!target || target === 'ALL' || target === 'TARGET_ALL') slots.clear();
        else slots.delete(target);
        break;
      }
      case 'PLAY_BGM':
        curBgm = resolveBgmFile(load, media);
        break;
      case 'PLAY_SE': {
        const seFile = resolveSeFile(load, media);
        if (seFile) pendingSfx.push(seFile);
        break;
      }
      case 'SHAKE':
        pendingEffects.push({ type: 'shake', target });
        break;
      case 'AMAZE':
      case 'FALL':
        pendingEffects.push({ type: 'amaze', target });
        break;
      case 'ROLLING':
      case 'PITCHING':
        pendingEffects.push({ type: 'roll', target });
        break;
      case 'FLASH':
        pendingEffects.push({ type: 'flash-white' });
        break;
      case 'EMOTION':
        pendingEffects.push({ type: 'amaze', target });
        break;
      case 'SCENE_FADE_OUT':
      case 'FADEOUT':
        pendingEffects.push({ type: 'fade-out' });
        break;
      case 'SCENE_FADE_IN':
      case 'FADEIN':
        pendingEffects.push({ type: 'fade-in' });
        break;
      default:
        break;
    }
  }

  // Preserve trailing visual/audio changes after last TALK
  if (pendingSfx.length || pendingEffects.length) {
    const lastRow = chain[chain.length - 1] || { ADVENT_ID: 0 };
    snapshotStep(lastRow, '', '');
  }

  // Filter pure duplicate no-op beats (same visuals, same text, no new audio/effects)
  const filtered: StoryStep[] = [];
  for (const st of steps) {
    const prev = filtered[filtered.length - 1];
    if (
      prev
      && st.text === prev.text
      && st.speaker === prev.speaker
      && st.bg === prev.bg
      && st.cg === prev.cg
      && st.anim === prev.anim
      && st.bgm === prev.bgm
      && !st.sfx.length
      && !st.effects.length
      && JSON.stringify(st.portraits) === JSON.stringify(prev.portraits)
    ) continue;
    st.index = filtered.length;
    filtered.push(st);
  }

  const adult = meta.adult || hStillCount > 0;
  return {
    id,
    title: meta.title,
    category: meta.category,
    categoryLabel: meta.categoryLabel,
    adult,
    characterId: meta.characterId,
    charIds: [...charIdSet],
    anims,
    steps: filtered,
    referencedImages: [...referencedImages],
    animeKeys: [...animeKeys],
    hStillCount,
  };
}
