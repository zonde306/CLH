import { splitBundleAsset } from '../shared/keys.ts';

export interface CompiledLine {
  t?: string;          // dialogue text
  n?: string;          // speaker name
  face?: number;       // faceID (99999 = narrator/NPC portrait-less speaker)
  skin?: string;       // standing portrait Spine skin
  sa?: string[];       // skinAnimate list
  bg?: string;         // background texture name in bg bundle (or bundle/asset)
  bgm?: string;        // BGM clip name in bgm bundle
  v?: string;          // voice '<bundle>/<clip>'
  cmd?: string;        // clear | impact | flash | switch | spine_on | spine_off | spine_anim | spine_skin | clear_bg | sub_title
  p?: string;          // command parameter (animation name / skin name)
  to?: string;         // jump target tag ('end' jumps to tag 'end')
  tag?: string;        // label tag
  opts?: Array<{ text: string; to: string }>;
  sp?: { b: string; a: string }; // spine_on model
  cap?: string;        // subtitle banner text
}

export interface StoryCompileCtx {
  fileLowerMap: Map<string, string>; // lower bundle filename -> canonical bundle filename
  bundleNames: string[];
  cardCvByFace: Map<number, string>; // faceID -> default voice bundle from Card.cv
}

export function resolveVoiceRef(rawCv: unknown, face: number | undefined, ctx: StoryCompileCtx): string | undefined {
  if (typeof rawCv !== 'string') return undefined;
  const raw = rawCv.trim();
  if (!raw || raw.length > 160 || /[<>:"|?*\\]/.test(raw)) return undefined;
  const idx = raw.lastIndexOf('/');
  if (idx <= 0) {
    // Rare bare clip name (e.g. '1034_cg1-09'): resolve inside speaker's Card.cv bundle when valid.
    if (/^[A-Za-z0-9_.-]{2,80}$/.test(raw) && face && ctx.cardCvByFace) {
      const fb = ctx.cardCvByFace.get(face);
      const canonFb = fb ? ctx.fileLowerMap.get(fb.toLowerCase()) : undefined;
      if (canonFb) return `${canonFb}/${raw}`;
    }
    return undefined;
  }
  if (idx >= raw.length - 1) return undefined;
  const bRaw = raw.slice(0, idx).trim();
  const clip = raw.slice(idx + 1).trim();
  if (!bRaw || !clip || /\s/.test(clip) || clip.length > 80) return undefined;

  const byLower = ctx.fileLowerMap;
  let canon = byLower.get(bRaw.toLowerCase());
  if (!canon) {
    const m = /^cv0*(\d{1,4})$/i.exec(bRaw);
    if (m) {
      const num = parseInt(m[1], 10);
      for (const cand of [`cv_${num < 100 ? 1000 + num : num}`, `cv_${num}`]) {
        const hit = byLower.get(cand.toLowerCase());
        if (hit) { canon = hit; break; }
      }
    }
  }
  if (!canon && /^cv/i.test(bRaw) && face && ctx.cardCvByFace) {
    const fc = ctx.cardCvByFace.get(face);
    if (fc) canon = byLower.get(fc.toLowerCase());
  }
  if (!canon) return undefined;
  return `${canon}/${clip}`;
}

export function compileStoryLines(rawLines: unknown, ctx: StoryCompileCtx): {
  lines: CompiledLine[];
  dialogue: number;
  voiceTotal: number;
  spineRefs: Array<{ bundle: string; asset: string }>;
  bgRefs: string[];
  bgmRefs: string[];
  faces: number[];
} {
  const out: CompiledLine[] = [];
  const spineSeen = new Map<string, { bundle: string; asset: string }>();
  const bgSeen = new Set<string>();
  const bgmSeen = new Set<string>();
  const faceSet = new Set<number>();
  let dialogue = 0, voiceTotal = 0;
  const arr = Array.isArray(rawLines) ? rawLines : [];

  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const ln: CompiledLine = {};
    if (typeof r.message === 'string' && r.message.trim()) ln.t = r.message.replace(/\r\n/g, '\n').trim();
    if (typeof r.name === 'string' && r.name.trim()) ln.n = r.name.trim().slice(0, 40);
    const face = typeof r.faceID === 'number' && Number.isFinite(r.faceID) ? Math.trunc(r.faceID) : parseInt(String(r.faceID || ''), 10);
    if (Number.isInteger(face) && face > 0) { ln.face = face; faceSet.add(face); }
    if (typeof r.skin === 'string' && r.skin.trim() && r.skin.trim().length <= 24) ln.skin = r.skin.trim();
    if (Array.isArray(r.skinAnimate)) {
      const sa = r.skinAnimate.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(x => x.trim()).slice(0, 4);
      if (sa.length) ln.sa = sa;
    }
    if (typeof r.background === 'string' && r.background.trim() && r.background.trim().length < 100) {
      ln.bg = r.background.trim();
      bgSeen.add(ln.bg);
    }
    if (typeof r.music === 'string' && r.music.trim()) {
      const m = r.music.trim();
      if (m.length < 80) { ln.bgm = m; bgmSeen.add(m); }
    }
    const v = resolveVoiceRef(r.cv, Number.isInteger(face) ? face : undefined, ctx);
    if (v) { ln.v = v; voiceTotal++; }

    const rawCmd = typeof r.command === 'string' ? r.command.trim() : '';
    if (rawCmd === 'clear') ln.cmd = 'clear';
    else if (['impact', 'impcat', 'imapact', 'imapct'].includes(rawCmd)) ln.cmd = 'impact';
    else if (rawCmd === 'flash') ln.cmd = 'flash';
    else if (rawCmd === 'switch') ln.cmd = 'switch';
    else if (rawCmd === 'spine on') {
      const sp = typeof r.param === 'string' ? splitBundleAsset(r.param, ctx.bundleNames) : null;
      if (sp && sp.asset) {
        ln.cmd = 'spine_on';
        ln.sp = { b: sp.bundle, a: sp.asset };
        spineSeen.set(`${sp.bundle.toLowerCase()}\n${sp.asset.toLowerCase()}`, { bundle: sp.bundle, asset: sp.asset });
      }
    } else if (rawCmd === 'spine off') ln.cmd = 'spine_off';
    else if (rawCmd === 'spine animation') { ln.cmd = 'spine_anim'; ln.p = String(r.param ?? '').trim(); }
    else if (rawCmd === 'spine skin') { ln.cmd = 'spine_skin'; ln.p = String(r.param ?? '').trim(); }
    else if (rawCmd === 'clearBG') ln.cmd = 'clear_bg';
    else if (rawCmd === 'sub title') {
      ln.cmd = 'sub_title';
      ln.cap = String(ln.t || r.param || '').trim().slice(0, 80);
    }

    if (rawCmd === 'switch' && Array.isArray(r.option)) {
      const opts = r.option
        .map((o: any) => ({ text: String(o?.message || '').trim(), to: String(o?.to || '').trim() }))
        .filter(o => o.text);
      if (opts.length) ln.opts = opts;
      if (!ln.opts) delete ln.cmd; // empty switch: treat as plain step
    }

    if (typeof r.to === 'string' && r.to.trim()) ln.to = r.to.trim().slice(0, 60);
    if (typeof r.tag === 'string' && r.tag.trim()) ln.tag = r.tag.trim().slice(0, 60);

    if (ln.t) dialogue++;
    // Keep if it carries dialogue, a command with effect, a jump, or a label; skip bare noise lines.
    if (ln.t || ln.cmd || ln.to || ln.tag || ln.bg || ln.bgm) out.push(ln);
  }

  return {
    lines: out, dialogue, voiceTotal,
    spineRefs: [...spineSeen.values()],
    bgRefs: [...bgSeen],
    bgmRefs: [...bgmSeen],
    faces: [...faceSet],
  };
}

/** Concatenate two compiled segment lists (e.g. branch 战前 + 战后) with a caption marker. */
export function mergeCompiledSegments(segments: Array<{ label?: string; result: ReturnType<typeof compileStoryLines> }>) {
  const lines: CompiledLine[] = [];
  let dialogue = 0, voiceTotal = 0;
  const spineRefs = new Map<string, { bundle: string; asset: string }>();
  const bgRefs = new Set<string>(), bgmRefs = new Set<string>(), faces = new Set<number>();
  let first = true;
  for (const seg of segments) {
    const r = seg.result;
    if (!r.lines.length) continue;
    if (!first && seg.label) lines.push({ cap: seg.label, cmd: 'sub_title' });
    first = false;
    lines.push(...r.lines);
    dialogue += r.dialogue; voiceTotal += r.voiceTotal;
    for (const s of r.spineRefs) spineRefs.set(`${s.bundle.toLowerCase()}\n${s.asset.toLowerCase()}`, s);
    for (const b of r.bgRefs) bgRefs.add(b);
    for (const b of r.bgmRefs) bgmRefs.add(b);
    for (const f of r.faces) faces.add(f);
  }
  return { lines, dialogue, voiceTotal, spineRefs: [...spineRefs.values()], bgRefs: [...bgRefs], bgmRefs: [...bgmRefs], faces: [...faces] };
}
