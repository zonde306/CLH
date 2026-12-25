import type { StoryStep } from './steps-codec.ts';

export interface CharacterDecl { label: string; name: string; nickname: string; path: string; type: string; }
export interface ItemDecl { label: string; type: string; path: string; }
export interface MacroDef { label: string; body: string; }

export function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w]+)=("([^"]*)"|[^\s\]]+)/g)) {
    out[m[1]] = m[3] === undefined ? m[2] : m[3];
  }
  return out;
}

export function cleanText(s: string): string {
  return String(s || '')
    .replace(/\$\{[^}]*\}/g, '')
    .replace(/\{[^{}\n]{1,80}\}/g, '')
    .replace(/\$TEXT\$/g, '')
    .replace(/\\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

export function extractMacros(text: string): Record<string, MacroDef> {
  const out: Record<string, MacroDef> = {};
  for (const m of text.matchAll(/\[Macro\s+([^\]]+)\]([\s\S]*?)\[\/Macro\]/g)) {
    const label = parseAttrs(m[1]).Label;
    if (label) out[label] = { label, body: m[2] };
  }
  return out;
}

export function extractTweens(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const m of text.matchAll(/\[Tween\s+([^\]]+)\]/g)) {
    const attrs = parseAttrs(m[1]);
    if (attrs.Label) out[attrs.Label] = attrs;
  }
  return out;
}

interface UnitState {
  label: string;
  slot: number;
  kind: 'sp' | 'hs' | 'ac';
  unit: string;
  imagePath?: string;
  layer: number;
  alpha: number;
  x: number;
  face: string;
  skins: Set<string>;
  visible: boolean;
}

interface ParsedToken {
  tag: string;
  body: string;
  attrs: Record<string, string>;
}

function parseTagSegment(s: string): ParsedToken[] {
  const out: ParsedToken[] = [];
  let last = 0;
  for (const m of s.matchAll(/\[([^\[\]\n]+)\]/g)) {
    const before = s.slice(last, m.index).trim();
    if (before) out.push({ tag: 'RawText', body: before, attrs: {} });
    const inner = m[1].trim();
    const tag = inner.split(/\s+/)[0].replace(/\/$/, '');
    out.push({ tag, body: '', attrs: parseAttrs(inner.slice(tag.length)) });
    last = (m.index || 0) + m[0].length;
  }
  const tail = s.slice(last).trim();
  if (tail) out.push({ tag: 'RawText', body: tail, attrs: {} });
  return out;
}

/** Tokenize script into tags, block bodies and bare text segments. */
function tokenize(text: string): ParsedToken[] {
  const lines: string[] = [];
  for (const l of text.split(/\r?\n/)) {
    const t = l.trim();
    if (t.startsWith('#')) continue;
    lines.push(l);
  }
  const src = lines.join('\n');
  // NOTE: [+Macro ...] commands are single-line calls (closing [/+Macro] does not exist in game scripts).
  // Only [+Maxro ...] and the explicit block tags below have bodies.
  const blockRe = /\[(?:\+Maxro|Talk|Text|Profile|GachaInfo)\b[^\]]*\]/g;
  const raw: ParsedToken[] = [];
  let pos = 0;
  for (const m of src.matchAll(blockRe)) {
    const idx = m.index ?? 0;
    const before = src.slice(pos, idx).trim();
    if (before) raw.push({ tag: '__chunk__', body: before, attrs: {} });
    const head = m[0];
    const inner = head.slice(1, -1);
    const closeName = inner.split(/\s+/)[0];
    const attrs = parseAttrs(inner.slice(closeName.length));
    let end = src.length, closeLen = 0;
    if (/\s\/\]$/.test(head)) {
      end = idx + head.length; closeLen = 0;
      raw.push({ tag: closeName, body: '', attrs });
      pos = end;
      continue;
    }
    if (closeName === '+Maxro') {
      let depth = 1;
      const closeRe = /\[(?:\+Maxro|\/\+Maxro)\b[^\]]*\]/g;
      closeRe.lastIndex = idx + head.length;
      for (const cm of src.matchAll(closeRe)) {
        if ((cm.index ?? 0) < idx + head.length) continue;
        if (cm[0].startsWith('[+')) depth++;
        else depth--;
        if (depth === 0) { end = cm.index ?? idx; closeLen = cm[0].length; break; }
      }
    } else {
      const closing = `[/${closeName}]`;
      const found = src.indexOf(closing, idx + head.length);
      if (found >= 0) { end = found; closeLen = closing.length; }
      else { end = idx + head.length; closeLen = 0; }
    }
    raw.push({ tag: closeName, body: src.slice(idx + head.length, end), attrs });
    pos = end + closeLen;
  }
  const tail = src.slice(pos).trim();
  if (tail) raw.push({ tag: '__chunk__', body: tail, attrs: {} });

  const finalTokens: ParsedToken[] = [];
  for (const t of raw) {
    if (t.tag === '__chunk__') finalTokens.push(...parseTagSegment(t.body));
    else finalTokens.push(t);
  }
  return finalTokens;
}

const SAY_MACROS = new Set(['セリフ', 'セリフ2', 'セリフ3', 'セリフのみ', 'セリフ話者隠し', 'セリフ無言', 'セリフ口パクのみ']);
const CLEAR_BLACK_MACROS = new Set(['明転', '明転解除', '暗転解除', '白フェードイン解除', 'フェード解除']);
const DARKEN_BLACK_MACROS = new Set(['暗転', '黒フェードアウト', '黒フェードアウトR', '黒フェードアウトL', '暗転する']);

export interface CompiledStory {
  steps: any[];
  refs: {
    backgrounds: string[]; stills: string[]; spineKeys: string[];
    voices: string[]; bgms: string[]; ses: string[]; movies: string[];
  };
  /** Per-unit spoken voice lines collected during compilation (not persisted in story JSON). */
  unitVoices: Record<string, Array<{ tag: string; label: string; text: string }>>;
  dialogue: number;
  voiceTotal: number;
}

function encodeStepLite(s: StoryStep): any[] {
  switch (s.k) {
    case 'say': return [0, s.speaker || '', s.text || '', s.voice || ''];
    case 'actor': return [1, s.slot, s.unit, s.kind, s.x, s.face || ''];
    case 'out': return [2, s.slot];
    case 'bg': return [3, s.v || ''];
    case 'ev': return [4, s.v || ''];
    case 'bgm': return [5, s.v || ''];
    case 'se': return [6, s.v || ''];
    case 'ui': return [7, s.on ? 1 : 0];
    case 'fx': return [8, s.type, s.ms | 0];
    case 'movie': return [10, s.v || ''];
    case 'mspeed': return [12, s.v || 1];
    case 'blackout': return [13, s.v];
  }
}

export function compileStory(
  text: string,
  opts: {
    macros: Record<string, MacroDef>;
    tweens: Record<string, Record<string, string>>;
    sounds: Record<string, { type: string }>;
    defaultCharacter?: string;
  },
): CompiledStory {
  const charDecls: Record<string, CharacterDecl> = {};
  const itemDecls: Record<string, ItemDecl> = {};
  const initMatch = /\{Initialize\}([\s\S]*?)\{\/Initialize\}/.exec(text);
  const declSrc = initMatch ? initMatch[1] : text;
  for (const dm of declSrc.matchAll(/\[(Character|Item)\s+([^\]]+)\]/g)) {
    const a = parseAttrs(dm[2]);
    if (!a.Label) continue;
    if (dm[1] === 'Character') charDecls[a.Label] = { label: a.Label, name: a.Name || a.Label, nickname: a.Nickname || '', path: a.Path || '', type: a.Type || '' };
    else itemDecls[a.Label] = { label: a.Label, type: a.Type || '', path: a.Path || '' };
  }

  const bodyText = initMatch ? text.slice(0, initMatch.index) + text.slice((initMatch.index ?? 0) + initMatch[0].length) : text;
  const tokens = tokenize(bodyText);
  for (const t of tokens) {
    if (t.tag === 'Character' && t.attrs.Label) charDecls[t.attrs.Label] = { label: t.attrs.Label, name: t.attrs.Name || t.attrs.Label, nickname: t.attrs.Nickname || '', path: t.attrs.Path || '', type: t.attrs.Type || '' };
    if (t.tag === 'Item' && t.attrs.Label) itemDecls[t.attrs.Label] = { label: t.attrs.Label, type: t.attrs.Type || '', path: t.attrs.Path || '' };
  }

  const units = new Map<string, UnitState>();
  const labelSlots = new Map<string, number>();
  let nextSlot = 1;
  const slotForLabel = (label: string): number => {
    let s = labelSlots.get(label);
    if (!s) { s = Math.min(998, nextSlot++); labelSlots.set(label, s); }
    return s;
  };
  const unitVoices: Record<string, Array<{ tag: string; label: string; text: string }>> = {};
  const unitVoiceSeen = new Set<string>();
  const lastActorSig = new Map<number, string>();
  const refs = { backgrounds: new Set<string>(), stills: new Set<string>(), spineKeys: new Set<string>(), voices: new Set<string>(), bgms: new Set<string>(), ses: new Set<string>(), movies: new Set<string>() };
  const steps: StoryStep[] = [];
  let lastBg = '§none§', lastEv = '§none§', lastBgm = '§none§', lastMovie = '§none§', lastUi = true, lastBlack = -1, lastSpeed = 1;
  let dialogue = 0, voiceTotal = 0, movieBlockDepth = 0;
  const titles: string[] = [];

  const spineKeyForUnit = (u: UnitState): string | null => {
    if (u.kind === 'sp') return `Character/st/st_${u.unit}/st_${u.unit}.skel`;
    if (u.kind === 'hs') return `Character/hs/hs_${u.unit}/hs_${u.unit}.skel`;
    if (u.kind === 'ac') return `Character/ac/ac_${u.unit}/ac_${u.unit}.skel`;
    return null;
  };

  const emitStage = () => {
    const imgs = [...units.values()].filter(u => u.imagePath && u.visible && u.alpha > 0.05).sort((a, b) => a.layer - b.layer);
    let bg = '', ev = '', whiteAlpha = 0, blackOverlay = 0;
    for (const im of imgs) {
      const p = im.imagePath || '';
      const base = p.split('/').pop() || '';
      if (/^(black_image|black_fade|ab_997_black)$/i.test(base)) {
        if (im.layer >= 1 || imgs.length > 1) blackOverlay = Math.max(blackOverlay, im.alpha);
        if (!bg) bg = '#black';
        continue;
      }
      if (/^(white_image|white_fade)$/i.test(base)) { whiteAlpha = Math.max(whiteAlpha, im.alpha); if (!bg) bg = '#white'; continue; }
      if (/^jougeobi/i.test(base)) continue;
      if (p.startsWith('Novel/Still/')) ev = p;
      else if (p.startsWith('Novel/Background/')) bg = p;
      else bg = p;
    }
    if (!bg && whiteAlpha > 0.5) bg = '#white';
    if (bg !== lastBg) {
      steps.push({ k: 'bg', v: bg }); lastBg = bg;
      if (bg.startsWith('Novel/')) refs.backgrounds.add(bg);
    }
    if (ev !== lastEv) {
      steps.push({ k: 'ev', v: ev }); lastEv = ev;
      if (ev) refs.stills.add(ev);
    }
    const bk = Math.round(blackOverlay * 100) / 100;
    if (bk !== lastBlack) { steps.push({ k: 'blackout', v: bk }); lastBlack = bk; }

    const activeSlots = new Set<number>();
    for (const u of units.values()) {
      if (!u.imagePath && u.visible && u.alpha > 0.05) {
        activeSlots.add(u.slot);
        const xPct = Math.max(8, Math.min(92, Math.round((50 + u.x / 14) * 10) / 10));
        const sig = `${u.slot}|${u.unit}|${u.face}|${xPct}`;
        if (lastActorSig.get(u.slot) !== sig) {
          steps.push({ k: 'actor', slot: u.slot, unit: u.unit, kind: u.kind, x: xPct, face: u.face });
          lastActorSig.set(u.slot, sig);
          const sk = spineKeyForUnit(u);
          if (sk) refs.spineKeys.add(sk);
        }
      }
    }
    for (const slot of [...lastActorSig.keys()]) {
      if (!activeSlots.has(slot)) { steps.push({ k: 'out', slot }); lastActorSig.delete(slot); }
    }
  };

  const faceAnim = (f: string): string => {
    if (!f || f === 'default') return 'em_default';
    if (f.startsWith('em_') || f.startsWith('mo_') || /^\d/.test(f)) return f;
    return `em_${f}`;
  };

  const unitFromDecl = (label: string, layer: number): UnitState | null => {
    const ch = charDecls[label];
    if (ch && ch.path && ch.path !== 'none') {
      const isHs = ch.type === 'HS' || ch.path.startsWith('hs_');
      return { label, slot: slotForLabel(label), kind: isHs ? 'hs' : 'sp', unit: ch.path, layer, alpha: 1, x: 0, face: isHs ? '01' : 'em_default', skins: new Set(), visible: true };
    }
    const it = itemDecls[label];
    if (it && it.path) {
      if (it.type === 'Assist2D') return { label, slot: slotForLabel(label), kind: 'ac', unit: it.path, layer, alpha: 1, x: 0, face: '', skins: new Set(), visible: true };
      return { label, slot: slotForLabel(label), kind: 'sp', unit: '', imagePath: it.path, layer, alpha: 1, x: 0, face: '', skins: new Set(), visible: true };
    }
    if (/^[a-z0-9_]+_(?:mc|ac)$/.test(label)) return { label, slot: slotForLabel(label), kind: 'sp', unit: label, layer, alpha: 1, x: 0, face: 'em_default', skins: new Set(), visible: true };
    return null;
  };

  const applyTween = (tAttrs: Record<string, string>) => {
    const u = units.get(tAttrs.Unit || '');
    if (!u) return;
    const def = tAttrs.Label && opts.tweens[tAttrs.Label] ? opts.tweens[tAttrs.Label] : {};
    const merged = { ...def, ...tAttrs };
    if (merged.X !== undefined) u.x = Number(merged.X) || 0;
    if (merged.A !== undefined) u.alpha = Math.max(0, Math.min(1, Number(merged.A)));
  };

  const emitSay = (speaker: string, txt: string, voice: string) => {
    if (!txt) return;
    const cleanSpeaker = speaker.replace(/^（|）$/g, '').trim();
    steps.push({ k: 'say', speaker: cleanSpeaker, text: txt, voice });
    dialogue++;
    if (voice) { voiceTotal++; refs.voices.add(voice); }
  };

  const defaultSpeaker = (): string => {
    for (const u of units.values()) if (u.visible && u.kind === 'sp') return charDecls[u.label]?.name || u.label;
    return opts.defaultCharacter || '';
  };
  const resolveSpeakerLabel = (l: string): string => {
    if (!l) return '';
    if (charDecls[l]) return charDecls[l].name || l;
    return l === '（ナレーション）' || l === 'ナレーション' ? '' : l;
  };
  const setOverlayAlpha = (target: number) => {
    let found = false;
    for (const u of units.values()) {
      if (u.imagePath && /black_(?:image|fade)/i.test(u.imagePath) && u.layer >= 1) { u.alpha = target; u.visible = target > 0; found = true; }
    }
    if (found === false) {
      const k = '__black_fade_overlay__';
      const existing = units.get(k);
      if (existing === undefined) {
        units.set(k, { label: k, slot: 999, kind: 'sp', unit: '', imagePath: 'Novel/Background/black_fade', layer: 99, alpha: target, x: 0, face: '', skins: new Set(), visible: target > 0 });
      } else { existing.alpha = target; existing.visible = target > 0; }
    }
  };

  // Resolve forward LabelJump targets
  const labelPoints = new Map<string, number>();
  tokens.forEach((t, i) => { if (t.tag === 'LabelPoint' && t.attrs.Label) labelPoints.set(t.attrs.Label, i); });
  const jumpDests = new Map<number, number>();
  tokens.forEach((t, i) => {
    if (t.tag === 'LabelJump' && t.attrs.Label && labelPoints.has(t.attrs.Label)) {
      const dest = labelPoints.get(t.attrs.Label)!;
      if (dest > i && dest - i < 6000) jumpDests.set(i, dest);
    }
  });

  const processTokens = (list: ParsedToken[], depth: number) => {
    if (depth > 10) return;
    for (let idx = 0; idx < list.length; idx++) {
      if (depth === 0 && jumpDests.has(idx)) idx = jumpDests.get(idx)! - 1;
      if (depth === 0 && jumpDests.has(idx)) continue;
      const t = list[idx];
      const a = t.attrs;
      switch (t.tag) {
        case 'RawText': {
          const txt = cleanText(t.body.replace(/\$TEXT\$/g, ''));
          if (txt) emitSay(defaultSpeaker(), txt, '');
          break;
        }
        case 'Text': {
          const txt = cleanText(t.body.replace(/\$TEXT\$/g, ''));
          if (txt) emitSay(resolveSpeakerLabel(a.Label), txt, a.Voice || '');
          break;
        }
        case 'Talk': {
          const txt = cleanText(t.body);
          if (txt) emitSay(defaultSpeaker(), txt, a.Path || '');
          break;
        }
        case '+Maxro':
        case '+Macro': {
          const label = a.Label || '';
          const speakerRaw = a.V1 || '';
          if (t.tag === '+Maxro' && (label.startsWith('セリフ') || SAY_MACROS.has(label))) {
            const txt = cleanText(t.body.replace(/\$TEXT\$/g, ''));
            const isSilent = label.includes('無言');
            const voice = isSilent ? '' : (a.V3 || '');
            if (txt) emitSay(speakerRaw ? resolveSpeakerLabel(speakerRaw) : defaultSpeaker(), txt, voice);
            const face = faceAnim(a.V2 || 'default');
            const decl = speakerRaw ? charDecls[speakerRaw] : undefined;
            const vu = speakerRaw ? units.get(speakerRaw) : undefined;
            if (vu && vu.kind === 'sp') vu.face = face;
            else if (speakerRaw) {
              for (const u of units.values()) {
                if (!u.visible || u.kind !== 'sp') continue;
                if (u.label === speakerRaw || (decl && u.unit === decl.path) || charDecls[u.label]?.name === speakerRaw) u.face = face;
              }
            }
            if (voice && decl && decl.path) {
              const stem = decl.path.replace(/_(mc|ac)$/, '');
              const seenKey = `${stem}|${voice}`;
              if (!unitVoiceSeen.has(seenKey)) {
                unitVoiceSeen.add(seenKey);
                let list = unitVoices[stem];
                if (!list) { list = []; unitVoices[stem] = list; }
                list.push({ tag: voice, label: txt.replace(/\n/g, ' ').slice(0, 20), text: txt });
              }
            }
            break;
          }
          if (CLEAR_BLACK_MACROS.has(label)) { setOverlayAlpha(0); break; }
          if (DARKEN_BLACK_MACROS.has(label)) { setOverlayAlpha(1); break; }
          const macro = opts.macros[label];
          if (macro) {
            const sub = macro.body.replace(/\$V(\d+)\b/g, (_m, n) => String(a[`V${n}`] ?? '')).replace(/\$TEXT\$/g, () => t.body || '');
            processTokens(tokenize(sub), depth + 1);
          } else if (t.body.trim()) {
            emitSay(speakerRaw ? resolveSpeakerLabel(speakerRaw) : defaultSpeaker(), cleanText(t.body), a.V3 || '');
          }
          break;
        }
        case '+Unit': {
          const label = a.Label || '';
          const layer = Number(a.Layer || 0);
          let u = units.get(label);
          if (u) { u.visible = true; u.layer = layer; u.alpha = 1; }
          else {
            const nu = unitFromDecl(label, layer);
            if (nu) { units.set(label, nu); u = nu; }
          }
          break;
        }
        case '-Unit': {
          const u = units.get(a.Label || '');
          if (u) u.visible = false;
          break;
        }
        case '=Layer': {
          const u = units.get(a.Label || '');
          if (u) u.layer = Number(a.Layer || u.layer);
          break;
        }
        case '=Tween':
        case 'Tween':
          applyTween(a);
          break;
        case '+Emote':
          if (a.Unit && a.Name) { const u = units.get(a.Unit); if (u) u.face = faceAnim(a.Name); }
          break;
        case '+Sound':
        case 'Sound': {
          const tag = a.Path || a.Name || '';
          const row = opts.sounds[tag];
          const isBgm = row ? String(row.type).toLowerCase() === 'bgm' : /^bgm_/i.test(tag);
          if (isBgm) {
            if (tag !== lastBgm) { steps.push({ k: 'bgm', v: tag }); lastBgm = tag; if (tag) refs.bgms.add(tag); }
          } else if (tag) { steps.push({ k: 'se', v: tag }); refs.ses.add(tag); }
          break;
        }
        case '-Sound':
          if (lastBgm !== '') { steps.push({ k: 'bgm', v: '' }); lastBgm = ''; }
          break;
        case '+TextUI':
          if (!lastUi) { steps.push({ k: 'ui', on: true }); lastUi = true; }
          break;
        case '-TextUI':
          if (lastUi) { steps.push({ k: 'ui', on: false }); lastUi = false; }
          break;
        case '+Movie':
          movieBlockDepth++;
          break;
        case '/+Movie':
          movieBlockDepth = Math.max(0, movieBlockDepth - 1);
          break;
        case '-Movie':
          movieBlockDepth = 0;
          if (lastMovie !== '') { steps.push({ k: 'movie', v: '' }); lastMovie = ''; }
          break;
        case 'MoviePath': {
          const p = a.Path || '';
          if (p && p !== lastMovie) { steps.push({ k: 'movie', v: p }); lastMovie = p; refs.movies.add(p); }
          break;
        }
        case 'MovieSpeed': {
          const s = Number(a.Speed || 1);
          if (s !== lastSpeed) { steps.push({ k: 'mspeed', v: s }); lastSpeed = s; }
          break;
        }
        case 'Title': {
          const title = [a.ChapterText, a.TitleText].filter(Boolean).join(' ');
          if (title) titles.push(title);
          break;
        }
        default: break;
      }
      emitStage();
    }
  };

  processTokens(tokens, 0);
  return {
    steps: steps.map(encodeStepLite),
    refs: {
      backgrounds: [...refs.backgrounds], stills: [...refs.stills], spineKeys: [...refs.spineKeys],
      voices: [...refs.voices], bgms: [...refs.bgms], ses: [...refs.ses], movies: [...refs.movies],
    },
    unitVoices,
    dialogue,
    voiceTotal,
  };
}
