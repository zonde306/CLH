import { SPINE_BASE_ANIMS } from './config.ts';
import { toNum } from './msgpack-lz4.ts';

const FACE_ANIM: readonly string[] = SPINE_BASE_ANIMS;
const SPKFLAG = [0, 1, 2, 4, 8, 16];
const CAST_POS_X: Record<number, number> = { 0: 0, 1: -0.29, 2: -0.175, 3: 0, 4: 0.175, 5: 0.29 };

const skinName = (skin: number | null): string | null => {
  if (skin === 1) return 'Base';
  if (skin === 2) return 'UR';
  return null;
};

function castDto(e: any, maps: SceneMaps, dim: number, animOverride?: string) {
  const face = e.face >= 0 && e.face < FACE_ANIM.length ? e.face : 0;
  return {
    id: String(e.id),
    rel: maps.castSpine(e.id),
    anim: animOverride || FACE_ANIM[face] || 'idle_normal',
    posX: CAST_POS_X[e.pos] ?? 0,
    pos: e.pos,
    flip: !!e.flip,
    skin: skinName(e.skin == null ? null : e.skin),
    dim,
  };
}

function bgmFrame(raw: unknown, maps: SceneMaps) {
  const s = String(raw == null ? '' : raw);
  const name = s.replace(/[{｛][^}｝]*[}｝]/g, '').replace(/[{｛].*$/, '').trim();
  if (!name || /nobgm/i.test(name)) return { name, stop: true, rel: null, introRel: null };
  const sa = maps.bgmMap || maps.sceneAssets;
  const loop = sa[`${name}_loop`] || null;
  const intro = sa[`${name}_intro`] || null;
  const plain = sa[name] || null;
  const rel = loop || plain;
  if (!rel) return { name, stop: false, rel: null, introRel: null };
  return { name, stop: false, rel, introRel: intro, split: !!(loop && intro) };
}

export interface DecodedCmd {
  order: number;
  effect: number | null;
  effectDur: unknown;
  bg: unknown;
  bgFlip: boolean;
  bgFade: unknown;
  still: unknown;
  stillAnim: unknown;
  stillSpeed: unknown;
  speaker: unknown;
  text: unknown;
  fontSize: unknown;
  center: unknown;
  insert: unknown;
  insertEffect: unknown;
  insertX: unknown;
  insertY: unknown;
  bgm: unknown;
  se: unknown;
  voice: unknown;
  speakerPos: unknown;
  cast: any[] | null;
}

export function decodeSceneCommands(decoded: any[]): DecodedCmd[] {
  const scene = Array.isArray(decoded) ? decoded[0] : null;
  const cmds = Array.isArray(scene) ? scene[4] : null;
  if (!Array.isArray(cmds)) return [];
  return cmds.map((c: any[]) => ({
    order: toNum(c[0]),
    effect: c[1] == null ? null : Number(c[1]),
    effectDur: c[2],
    bg: c[3],
    bgFlip: c[5],
    bgFade: c[6],
    still: c[7],
    stillAnim: c[8],
    stillSpeed: c[9],
    speaker: c[10],
    text: c[12],
    fontSize: c[13],
    center: c[15],
    insert: c[23],
    insertEffect: c[24],
    insertX: c[25],
    insertY: c[26],
    bgm: c[27],
    se: c[28],
    voice: c[29],
    speakerPos: c[30],
    cast: Array.isArray(c[31])
      ? c[31]
          .filter((e: any) => Array.isArray(e))
          .map((e: any[]) => ({
            id: toNum(e[0]),
            app: toNum(e[1]),
            pos: toNum(e[2]),
            act: toNum(e[3]),
            emo: toNum(e[4]),
            face: toNum(e[5]),
            flip: !!e[6],
            skin: e[7] == null ? null : toNum(e[7]),
          }))
      : null,
  }));
}

export function sceneNext(decoded: any[]): string | null {
  const s = Array.isArray(decoded) ? decoded[0] : null;
  const n = Array.isArray(s) ? s[6] : null;
  return n != null && String(n) !== '0' ? String(n) : null;
}

/** Compact scene tuple to `[sid, next, nonNullCommands]` for small seed JSON. */
const CMD_KEYS = ['o', 'e', 'ed', 'bg', 'bf', 'bfd', 'st', 'sa', 'ss', 'spk', 't', 'fs', 'ctr', 'ins', 'ie', 'ix', 'iy', 'bgm', 'se', 'v', 'face', 'cast'];
const CMD_IDX = [0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 12, 13, 15, 23, 24, 25, 26, 27, 28, 29, 30, 31];

export function compactScene(scene: any[]): any[] {
  const cmds = Array.isArray(scene?.[4]) ? scene[4] : [];
  const compactCmds = cmds.map((c: any[]) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < CMD_IDX.length; i++) {
      const v = c[CMD_IDX[i]];
      if (v != null && v !== '' && v !== false) out[CMD_KEYS[i]] = v;
    }
    return out;
  });
  return [String(scene?.[0] ?? ''), scene?.[6] != null ? String(scene[6]) : null, compactCmds];
}

export function expandCompactScene(cc: any[]): any[] {
  const cmds = (Array.isArray(cc?.[2]) ? cc[2] : []).map((o: Record<string, unknown>) => {
    const c = new Array(33).fill(null);
    for (let i = 0; i < CMD_IDX.length; i++) if (o[CMD_KEYS[i]] !== undefined) c[CMD_IDX[i]] = o[CMD_KEYS[i]];
    return c;
  });
  return [cc[0], null, null, null, cmds, null, cc[1]];
}

export interface SceneMaps {
  sceneAssets: Record<string, string>;
  itemIndex: Record<string, string>;
  castSpine: (id: number) => string | null;
  voiceMap?: Record<string, string>;
  bgmMap?: Record<string, string>;
}

export function compileScenesToFrames(scenes: { sid: string; data: any[] }[], maps: SceneMaps) {
  let bg: string | null = null;
  let bgFlip = false;
  let bgFade: number | null = null;
  let bgm: any = null;
  let still: string | null = null;
  let stillAnim: string | null = null;
  let cast: any[] = [];
  let insert: any = null;
  const frames: any[] = [];
  const castIds = new Set<string>();
  const usedRel = new Set<string>();
  let voiceLines = 0;
  let voiceTaggedLines = 0;

  for (const { sid, data } of scenes) {
    const cmds = decodeSceneCommands(data);
    const pendingBgVia: any[] = [];
    const pendingFx: any[] = [];
    let pendingSe: string | null = null;

    for (const cmd of cmds) {
      if (cmd.effect != null && cmd.effect !== 1) pendingFx.push({ code: cmd.effect, dur: Number(cmd.effectDur) || 0 });

      if (cmd.insert != null && cmd.insert !== '') {
        insert = Number(cmd.insertEffect) === 1
          ? null
          : { id: String(cmd.insert), rel: maps.itemIndex[String(cmd.insert)] || null, x: toNum(cmd.insertX), y: toNum(cmd.insertY) };
      }
      if (cmd.bg) {
        bg = String(cmd.bg);
        bgFlip = !!cmd.bgFlip;
        bgFade = cmd.bgFade == null ? null : Number(cmd.bgFade);
      }
      if (typeof cmd.still === 'string' && cmd.still) still = cmd.still;
      if (typeof cmd.stillAnim === 'string' && cmd.stillAnim) stillAnim = cmd.stillAnim;
      if (cmd.bgm) bgm = bgmFrame(cmd.bgm, maps);
      if (typeof cmd.se === 'string' && cmd.se && !/^no_?se$/i.test(cmd.se)) pendingSe = cmd.se;
      if (cmd.cast) {
        cast = cmd.cast.filter((e: any) => e.id > 0);
        for (const c of cast) castIds.add(String(c.id));
      }

      if (cmd.text || cmd.voice || cmd.speaker) {
        const spFlag = SPKFLAG[toNum(cmd.speakerPos)] || 0;
        const castOut = cast.map(e => {
          const spk = SPKFLAG[e.pos] || 0;
          const isSpeaking = spFlag !== 0 ? (spFlag & spk) === spk : e.pos === 0 || e.pos === 3;
          const dto = castDto(e, maps, isSpeaking ? 1 : 0.6);
          if (dto.rel) usedRel.add(dto.rel);
          return dto;
        });
        const voice = cmd.voice ? String(cmd.voice) : null;
        if (voice) voiceTaggedLines++;
        const voiceRel = voice && maps.voiceMap ? maps.voiceMap[sid] || null : null;
        if (voiceRel) voiceLines++;
        const bgRel = bg ? maps.sceneAssets[bg] || null : null;
        if (bgRel) usedRel.add(bgRel);
        if (insert?.rel) usedRel.add(insert.rel);
        const seRel = pendingSe ? maps.sceneAssets[`se:${pendingSe.toLowerCase()}`] || maps.sceneAssets[pendingSe] || null : null;
        if (seRel) usedRel.add(seRel);
        const stillRel = still && bg && !/^bg_/.test(String(bg)) ? maps.sceneAssets[still] || null : null;
        frames.push({
          sid,
          speaker: cmd.speaker ? String(cmd.speaker) : null,
          text: cmd.text ? String(cmd.text).replace(/\\n/g, '\n') : null,
          center: !!cmd.center,
          fontSize: toNum(cmd.fontSize) || 0,
          voice,
          voiceRel,
          bg: bgRel ? { name: bg, rel: bgRel, flip: bgFlip, fade: bgFade, via: pendingBgVia.splice(0) } : null,
          still: stillRel ? { name: still, rel: stillRel, anim: stillAnim } : null,
          cast: castOut,
          insert: insert?.rel ? { rel: insert.rel, x: insert.x, y: insert.y, name: insert.id } : null,
          bgm: bgm ? { name: bgm.name, stop: bgm.stop, rel: bgm.rel, introRel: bgm.introRel, split: bgm.split } : null,
          se: seRel,
          effects: pendingFx.splice(0),
        });
        pendingSe = null;
      } else if (cmd.bg) {
        const r = maps.sceneAssets[String(cmd.bg)] || null;
        pendingBgVia.push({ bg: String(cmd.bg), rel: r, flip: bgFlip, fade: bgFade });
      }
    }
  }

  return { frames, castIds: [...castIds], voiceLines, voiceTaggedLines, assetRels: [...usedRel] };
}
