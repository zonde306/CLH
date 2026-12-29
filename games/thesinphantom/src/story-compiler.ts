export interface ModelAssets {
  kind: 'portrait' | 'cg';
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
  animations: string[];
  defaultAnimation: string;
}

export interface SeedRow {
  o: number;
  c2: Array<[number, number, number, number]>;
  sp: string;
  scid: number;
  tx: string;
  bgm: string;
  bg: string;
  c11: Array<[number, number, number, number]>;
  c12: Array<[number, number, number, number, string, number]>;
  sfx: string[];
  vo: string[];
}

export interface SeedScene {
  id: number;
  key: string;
  kind: 'main' | 'event' | 'h';
  adult: boolean;
  title: string;
  hOwner: number | null;
  cast: number[];
  speakers: number[];
  rows: SeedRow[];
}

export interface CompiledModel {
  slot: number;
  kind: 'portrait' | 'cg';
  charId: number;
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
  animations: string[];
  defaultAnimation: string;
  x: number;
  y: number;
  scale: number;
  anim: string;
  loop: boolean;
  dim: boolean;
}

export interface StoryStep {
  speaker: string;
  speakerCharId: number;
  text: string;
  bg?: string | null;
  bgm?: string | null;
  sfx?: string[];
  voice?: string[];
  models: CompiledModel[];
}

export interface CompilerContext {
  models: Record<string, ModelAssets>;
  bgFiles: Record<string, string>;
  bgmFiles: Record<string, string>;
  voFiles: Record<string, string>;
  sfxFiles: Record<string, string>;
}

export const CATEGORY_LABELS: Record<string, string> = {
  main: '主线剧情',
  event: '活动剧情',
  h: '角色H剧情',
};

function uniqStrings(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of list || []) {
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function resolveModelKey(key: string, models: Record<string, ModelAssets>): string | null {
  if (models[key]) return key;
  // 5001 only shipped cg/3 Spine; fall back to it for cg/1 and cg/2 requests.
  if (key === 'cg:5001:1' || key === 'cg:5001:2') {
    if (models['cg:5001:3']) return 'cg:5001:3';
  }
  if (key.startsWith('portrait:')) {
    const cid = key.slice('portrait:'.length);
    if (models[`portrait:${cid}`]) return `portrait:${cid}`;
  }
  return null;
}

export function resolveBgFile(bgKey: string, bgFiles: Record<string, string>): string | null {
  const low = bgKey.toLowerCase();
  if (bgFiles[low]) return bgFiles[low];
  if (low === 'cs_5001_cg_1_bg' || low === 'cs_5001_cg_2_bg') {
    return bgFiles['cs_5001_cg_3_bg'] || null;
  }
  return null;
}

export function compileScene(scene: SeedScene, ctx: CompilerContext): StoryStep[] {
  const slots = new Map<number, { x: number; y: number; scale: number; anim: string; loop: boolean }>();
  let prevBg: string | null = null;
  let prevBgm: string | null = null;
  const steps: StoryStep[] = [];

  for (const row of scene.rows) {
    for (const c of row.c12 || []) {
      const idx = c[0];
      const prev = slots.get(idx) || { x: c[1], y: c[2], scale: c[3] || 1.5, anim: '', loop: true };
      prev.x = Number.isFinite(c[1]) ? c[1] : prev.x;
      prev.y = Number.isFinite(c[2]) ? c[2] : prev.y;
      if (c[3] > 0) prev.scale = c[3];
      if (c[4]) {
        prev.anim = c[4];
        prev.loop = c[5] !== 0;
      }
      slots.set(idx, prev);
    }

    const models: CompiledModel[] = [];
    for (const item of row.c11 || []) {
      const idx = item[0];
      const entry = (row.c2 || []).find(e => e[0] === idx) || row.c2[idx];
      if (!entry) continue;
      const charId = entry[1];
      const isCg = entry[2] === 2;
      const cgGroup = entry[3] || 1;
      const wantKey = isCg ? `cg:${charId}:${cgGroup}` : `portrait:${charId}`;
      const rk = resolveModelKey(wantKey, ctx.models);
      if (!rk) continue;
      const m = ctx.models[rk];
      const st = slots.get(idx);
      const defaultPos = isCg ? { x: 0, y: 0, scale: 1.0 } : { x: 0, y: -350, scale: 1.5 };
      const x = st ? st.x : defaultPos.x;
      const y = st ? st.y : defaultPos.y;
      const scale = st && st.scale > 0 ? st.scale : defaultPos.scale;
      let anim = st && st.anim ? st.anim : '';
      if (isCg && (!anim || anim.startsWith('1_'))) anim = m.defaultAnimation || '1';
      if (!isCg && (!anim || /^\d$/.test(anim))) anim = m.defaultAnimation || '1_idle';
      models.push({
        slot: idx,
        kind: isCg ? 'cg' : 'portrait',
        charId,
        skel: m.skel,
        atlas: m.atlas,
        pages: m.pages,
        animations: m.animations,
        defaultAnimation: m.defaultAnimation,
        x, y, scale,
        anim,
        loop: st ? st.loop : true,
        dim: Boolean(item[3]) && !isCg,
      });
    }
    // Stable draw order: lower slot index on top (drawn last -> later in array is on top).
    models.sort((a, b) => b.slot - a.slot);

    const step: StoryStep = {
      speaker: row.sp || '',
      speakerCharId: row.scid || 0,
      text: row.tx || '',
      models,
    };

    const bgKey = (row.bg || '').toLowerCase();
    if (bgKey !== prevBg) {
      step.bg = bgKey ? resolveBgFile(bgKey, ctx.bgFiles) : null;
      prevBg = bgKey;
    }
    const bgmKey = (row.bgm || '').toLowerCase();
    if (bgmKey !== prevBgm) {
      if (bgmKey) {
        const file = ctx.bgmFiles[bgmKey];
        if (file) step.bgm = file;
      } else if (prevBgm !== null) {
        step.bgm = null;
      }
      prevBgm = bgmKey;
    }

    const sfxFiles = uniqStrings(row.sfx).map(k => ctx.sfxFiles[k.toLowerCase()]).filter((v): v is string => Boolean(v));
    if (sfxFiles.length) step.sfx = sfxFiles;
    const voFiles = uniqStrings(row.vo).map(k => ctx.voFiles[k]).filter((v): v is string => Boolean(v));
    if (voFiles.length) step.voice = voFiles;

    steps.push(step);
  }
  return steps;
}
