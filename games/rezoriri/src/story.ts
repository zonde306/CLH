// Pure story script compiler for Rezoriri (レゾナンスリリウム).
// No Node imports: safe to import types/helpers in browser bundles too.

export interface ActorSnap {
  u: string;
  group: string;
  expr: string;
  pos: number;
  dx: number;
  dy: number;
  flip: boolean;
  dim: boolean;
  scale: number;
}

export interface DcgSnap {
  id: string;
  action: string;
  speed: number;
  loop: boolean;
  seq: number;
}

export interface StageSnap {
  bg: string;
  bgColor: { color: string; alpha: number } | null;
  curtain: string | null;
  weather: string;
  bgScale: number;
  actors: ActorSnap[];
  dcg: DcgSnap | null;
  bgm: { tag: string; volume: number } | null;
  bgv: { tag: string; volume: number } | null;
}

export interface StoryFrame {
  i: number;
  text: string;
  speaker: string;
  mode: 'talk' | 'aside' | 'narration' | 'silent';
  group?: string;
  voice?: string;
  se?: Array<{ tag: string; volume: number }>;
  flash?: { color: string; alpha: number; duration: number };
  shake?: boolean;
  shakeActors?: string[];
  reveal?: string; // fade-in color from scene enter
  emoticons?: Array<{ u: string; emoji: string }>;
  titleCard?: { main: string; sub: string } | null;
  state: StageSnap;
}

export interface CompiledStory {
  id: string;
  frames: StoryFrame[];
  groups: string[];
  cgIds: string[];
  voices: Array<{ tag: string; text: string; speaker: string }>;
  refs: {
    bg: string[];
    bgm: string[];
    se: string[];
    bgv: string[];
    voice: string[];
    dcg: string[];
  };
}

export interface GroupNameInfo { name?: string; picId?: string }

function decodeEntities(s: string): string {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function cleanText(s: unknown): string {
  const stripped = String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:color|size|b|i|u|font|ruby)[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\[USER\]/gi, '主人公')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return decodeEntities(stripped);
}

/** Find opening tags of given tagName and return their attributes (quote-aware end of tag). */
function scanTagAttrs(xml: string, tagName: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const needle = `<${tagName}`;
  let pos = 0;
  while (true) {
    const idx = xml.indexOf(needle, pos);
    if (idx === -1) break;
    const after = idx + needle.length;
    const ch = xml[after];
    if (ch && !/[\s/>]/.test(ch)) { pos = after; continue; }
    let j = after, quote = '';
    while (j < xml.length) {
      const c = xml[j];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      j++;
    }
    const inner = xml.slice(after, j);
    const attrs: Record<string, string> = {};
    const re = /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    for (const m of inner.matchAll(re)) {
      const val = m[3] === undefined ? m[4] : m[3];
      attrs[m[1]] = decodeEntities(val);
    }
    out.push(attrs);
    pos = j + 1;
  }
  return out;
}

const num = (v: unknown, def = 0): number => {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : def;
};
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const validOverride = (s: unknown): string => {
  const v = String(s || '').trim();
  return v && v !== '?' && v !== '？' && v !== 'None' ? v : '';
};

const EMOTES: Record<number, string> = {
  1: '❤️', 2: '💢', 3: '😄', 4: '😅', 5: '😲', 6: '❓', 7: '😱', 8: '💡', 9: '✨', 10: '💧',
  11: '⚡', 12: '😞', 13: '😊', 14: '🎵', 15: '💤', 16: '💭', 17: '💫', 18: '🎉', 19: '😭', 20: '💨', 21: '😓', 22: '👀',
};

const DIST_SCALE: Record<number, number> = { 1: 0.85, 2: 1, 3: 1.15, 4: 1.3 };

function pickExpr(isEnter: boolean, prev: ActorSnap | undefined, group: string): string {
  if (!isEnter) return prev?.expr || 'face01';
  if (prev && prev.group === group) return prev.expr;
  return 'face01';
}

function spkMode(sp: string): 'talk' | 'aside' | 'narration' {
  if (sp === '1') return 'aside';
  if (sp === '3') return 'narration';
  return 'talk';
}

export function compileStory(
  id: string,
  showXml: string,
  textXml: string,
  groups: Record<string, GroupNameInfo> = {},
): CompiledStory {
  const texts: Record<string, string> = {};
  for (const a of scanTagAttrs(textXml, 'dialog_text')) {
    if (a.id) texts[a.id] = cleanText(a.text || '');
  }

  const beats = new Map<string, Array<Record<string, string>>>();
  for (const a of scanTagAttrs(showXml, 'dialog_show')) {
    const key = a.id || '';
    if (!beats.has(key)) beats.set(key, []);
    beats.get(key)!.push(a);
  }

  const actors = new Map<string, ActorSnap>();
  const state: Omit<StageSnap, 'actors'> = {
    bg: '', bgColor: null, curtain: null, weather: '', bgScale: 1, dcg: null, bgm: null, bgv: null,
  };

  const upsertActor = (u: string, group: string, pos: number, expr: string, method: number) => {
    if (!u) return;
    if (method >= 21 && method < 30) { actors.delete(u); return; }
    if (method === 30) { actors.clear(); return; }
    if (!group && !u) return;
    const prev = actors.get(u);
    const isEnter = method >= 11 && method < 20;
    actors.set(u, {
      u,
      group: group || prev?.group || '',
      expr: expr || pickExpr(isEnter, prev, group),
      pos: pos > 0 ? pos : (prev?.pos || 7),
      dx: isEnter && !prev ? 0 : (prev?.dx || 0),
      dy: isEnter && !prev ? 0 : (prev?.dy || 0),
      flip: prev?.flip || false,
      dim: prev?.dim || false,
      scale: prev?.scale || 1,
    });
  };

  const snapshot = (): StageSnap => ({
    ...state,
    bgColor: state.bgColor ? { ...state.bgColor } : null,
    bgm: state.bgm ? { ...state.bgm } : null,
    bgv: state.bgv ? { ...state.bgv } : null,
    dcg: state.dcg ? { ...state.dcg } : null,
    actors: [...actors.values()].map(a => ({ ...a })),
  });

  let dcgSeq = 0;
  const frames: StoryFrame[] = [];
  const groupSet = new Set<string>();
  const cgSet = new Set<string>();
  const voices: Array<{ tag: string; text: string; speaker: string }> = [];

  const speakerLabel = (spkGroup: string, spkUnique: string, override: string, mode: string): string => {
    if (mode === 'narration') return '';
    if (mode === 'aside') return override || '';
    if (override) return override;
    if (spkGroup && groups[spkGroup]?.name) return groups[spkGroup].name!;
    if (spkUnique) {
      for (const a of actors.values()) {
        if (a.u === spkUnique && groups[a.group]?.name) return groups[a.group].name!;
      }
    }
    if (spkGroup === '100' || !spkGroup) return spkGroup === '100' ? '主人公' : '？？？';
    return groups[spkGroup]?.name || '？？？';
  };

  for (const rows of beats.values()) {
    let metaOverride = '';
    for (const r of rows) {
      if (!r.show_type) {
        const o = validOverride(r.parameter8) || validOverride(r.parameter21);
        if (o) metaOverride = o;
      }
    }

    interface Spoken { text: string; speaker: string; mode: 'talk' | 'aside' | 'narration'; voice: string; group: string }
    const spoken: Spoken[] = [];
    const seList: Array<{ tag: string; volume: number }> = [];
    const emoteList: Array<{ u: string; emoji: string }> = [];
    const shakeActors: string[] = [];
    let flash: StoryFrame['flash'];
    let doShake = false;
    let reveal = '';
    let titleCard: StoryFrame['titleCard'] = null;

    for (const r of rows) {
      const st = r.show_type || '';
      const p = (n: number) => (r[`parameter${n}`] ?? '').trim();
      switch (st) {
        case 'InsertHeroTemplate': {
          const methodA = Math.trunc(num(p(1), 0));
          const faceOnlyA = p(5).toLowerCase().startsWith('face');
          const faceOnlyB = p(12).toLowerCase().startsWith('face');
          if (methodA === 30) actors.clear();
          else if (p(3) || p(4)) upsertActor(p(3), p(4), faceOnlyA ? 0 : num(p(5)), faceOnlyA ? p(5) : p(6), methodA);
          const methodB = Math.trunc(num(p(8), 0));
          if (p(10) || p(11)) upsertActor(p(10), p(11), faceOnlyB ? 0 : num(p(12)), faceOnlyB ? p(12) : p(13), methodB);
          if (p(7)) emoteList.push({ u: p(3), emoji: EMOTES[num(p(7))] || '💬' });
          if (p(14)) emoteList.push({ u: p(10), emoji: EMOTES[num(p(14))] || '💬' });

          const tid = p(18);
          const txt = tid ? (texts[tid] ?? cleanText(r.parameter19)) : '';
          if (txt) {
            const sp = p(16) || '0';
            const mode = spkMode(sp);
            const grp = p(15);
            const override = validOverride(p(21)) || metaOverride;
            let spk = mode === 'talk' ? speakerLabel(grp, p(17), override, mode) : override;
            if (mode === 'talk' && sp === '2' && !override && (!grp || grp === '100')) spk = '主人公';
            const rawVoice = p(20);
            const voice = /^\d{2,8}\//.test(rawVoice) ? rawVoice : '';
            spoken.push({ text: txt, speaker: spk, mode, voice, group: grp });
            if (voice) voices.push({ tag: voice, text: txt, speaker: spk });
            if (grp) groupSet.add(grp);
          }
          break;
        }
        case 'InsertDialog': {
          const tid = p(4);
          const txt = tid ? (texts[tid] ?? cleanText(r.parameter5)) : cleanText(r.parameter5);
          if (txt) {
            const sp = p(2) || '0';
            const mode = spkMode(sp);
            const grp = p(1);
            const override = validOverride(p(8)) || metaOverride;
            let spk = mode === 'talk' ? speakerLabel(grp, p(3), override, mode) : override;
            if (mode === 'talk' && sp === '2' && !override && (!grp || grp === '100')) spk = '主人公';
            const rawVoice = p(6);
            const voice = /^\d{2,8}\//.test(rawVoice) ? rawVoice : '';
            spoken.push({ text: txt, speaker: spk, mode, voice, group: grp });
            if (voice) voices.push({ tag: voice, text: txt, speaker: spk });
            if (grp) groupSet.add(grp);
          }
          break;
        }
        case 'InsertHero':
          upsertActor(p(1), p(3), num(p(2)), p(4), 11);
          if (p(10) === '1') { const a = actors.get(p(1)); if (a) a.flip = true; }
          if (p(3)) groupSet.add(p(3));
          break;
        case 'RemoveHero': actors.delete(p(1)); break;
        case 'RemoveAllHero': actors.clear(); break;
        case 'HeroExpressionChange': {
          const a = actors.get(p(1)); if (a) a.expr = p(2) || 'face01';
          break;
        }
        case 'HeroPosition': {
          const a = actors.get(p(1));
          if (a) {
            if (num(p(2)) > 0) a.pos = num(p(2));
            a.dx = num(p(3), 0); a.dy = num(p(4), 0);
          }
          break;
        }
        case 'HeroFlip': {
          const a = actors.get(p(1));
          if (a) a.flip = p(2) === '' ? !a.flip : p(2) === '1';
          break;
        }
        case 'HeroColor': {
          const a = actors.get(p(1));
          if (a) a.dim = p(4) === '1';
          break;
        }
        case 'HeroDistance': {
          const a = actors.get(p(1));
          if (a && DIST_SCALE[num(p(2))]) a.scale = DIST_SCALE[num(p(2))];
          break;
        }
        case 'HeroEmoticon': emoteList.push({ u: p(1), emoji: EMOTES[num(p(2))] || '💬' }); break;
        case 'HeroShake': if (p(1)) shakeActors.push(p(1)); else doShake = true; break;
        case 'InsertBackground': if (p(1)) state.bg = p(1); break;
        case 'BackgroundColor': {
          const alpha = p(2) ? clamp(num(p(2), 0), 0, 1) : 0.3;
          state.bgColor = alpha > 0 ? { color: p(1) || '#000000', alpha } : null;
          break;
        }
        case 'BackgroundMove': state.bgScale = p(1) ? clamp(num(p(1), 1), 1, 1.35) : 1; break;
        case 'InsertBGM': state.bgm = { tag: p(1), volume: clamp(p(3) ? num(p(3), 0.7) : 0.7, 0, 1) }; break;
        case 'RemoveBGM': state.bgm = null; break;
        case 'InsertBackgroundVoice': state.bgv = { tag: p(1), volume: clamp(p(3) ? num(p(3), 0.6) : 0.6, 0, 1) }; break;
        case 'RemoveBackgroundVoice': state.bgv = null; break;
        case 'InsertSound': if (p(1)) seList.push({ tag: p(1), volume: clamp(p(3) ? num(p(3), 0.8) : 0.8, 0, 1) }); break;
        case 'InsertDynamicCG': {
          const cid = p(1);
          dcgSeq++;
          const fallbackAction = cid.length === 4 ? 'fp1' : 'act1';
          const keepAction = state.dcg && state.dcg.id === cid ? state.dcg.action : fallbackAction;
          state.dcg = {
            id: cid,
            action: p(2) || keepAction,
            speed: p(3) ? Math.max(0.1, num(p(3), 1)) : 1,
            loop: p(4) !== '0',
            seq: dcgSeq,
          };
          if (cid) cgSet.add(cid);
          break;
        }
        case 'DynamicCGChangeAction':
          if (state.dcg) {
            state.dcg = {
              ...state.dcg,
              action: p(1) || state.dcg.action,
              speed: p(2) ? Math.max(0.1, num(p(2), 1)) : 1,
              loop: p(3) !== '0',
              seq: ++dcgSeq,
            };
          }
          break;
        case 'RemoveDynamiceCG': state.dcg = null; break;
        case 'SceneEnter':
          state.curtain = null;
          reveal = p(2) === '12' ? '#ffffff' : '#000000';
          break;
        case 'SceneLeave':
          state.curtain = p(2) === '12' ? '#ffffff' : '#000000';
          break;
        case 'SceneShake': doShake = true; break;
        case 'SceneSituation': {
          const sit = num(p(1));
          state.weather = '';
          if (sit === 4 || sit === 3) state.weather = 'rain';
          else if (sit === 5) state.weather = 'snow';
          break;
        }
        case 'Flash': {
          let a = p(5) ? num(p(5), 70) : 70;
          if (a > 1) a /= 100;
          flash = { color: p(1) || '#ffffff', alpha: clamp(a, 0.1, 1), duration: clamp(num(p(3), 1) || 1, 0.3, 4) };
          break;
        }
        case 'InsertTitle': {
          const main = texts[p(1)] || cleanText(p(1));
          const sub = texts[p(3)] || texts[p(2)] || '';
          if (main || sub) titleCard = { main, sub };
          break;
        }
        default: break;
      }
    }

    const snap = snapshot();
    const baseFrame = (i: number): StoryFrame => ({
      i, text: '', speaker: '', mode: 'silent', state: snap,
    });

    if (spoken.length) {
      spoken.forEach((s, idx) => {
        const f = baseFrame(frames.length);
        f.text = s.text;
        f.speaker = s.speaker;
        f.mode = s.mode;
        if (s.group) f.group = s.group;
        if (s.voice) f.voice = s.voice;
        if (idx === 0) {
          if (seList.length) f.se = seList;
          if (flash) f.flash = flash;
          if (doShake) f.shake = true;
          if (shakeActors.length) f.shakeActors = shakeActors;
          if (reveal) f.reveal = reveal;
          if (emoteList.length) f.emoticons = emoteList;
          if (titleCard) f.titleCard = titleCard;
        }
        frames.push(f);
      });
    } else {
      const f = baseFrame(frames.length);
      if (seList.length) f.se = seList;
      if (flash) f.flash = flash;
      if (doShake) f.shake = true;
      if (shakeActors.length) f.shakeActors = shakeActors;
      if (reveal) f.reveal = reveal;
      if (emoteList.length) f.emoticons = emoteList;
      if (titleCard) f.titleCard = titleCard;
      frames.push(f);
    }
  }

  const uniquePush = (arr: string[], s: string) => { if (s && !arr.includes(s)) arr.push(s); };
  const refs = { bg: [] as string[], bgm: [] as string[], se: [] as string[], bgv: [] as string[], voice: [] as string[], dcg: [] as string[] };
  for (const f of frames) {
    if (f.state.bg) uniquePush(refs.bg, f.state.bg);
    if (f.state.bgm?.tag) uniquePush(refs.bgm, f.state.bgm.tag);
    if (f.state.bgv?.tag) uniquePush(refs.bgv, f.state.bgv.tag);
    if (f.state.dcg?.id) uniquePush(refs.dcg, f.state.dcg.id);
    if (f.voice) uniquePush(refs.voice, f.voice);
    for (const s of f.se || []) uniquePush(refs.se, s.tag);
  }

  return { id, frames, groups: [...groupSet], cgIds: [...cgSet], voices, refs };
}

export { scanTagAttrs };
