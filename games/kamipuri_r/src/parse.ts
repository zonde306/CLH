export interface FigureSpec {
  k: string;
  b: string;
  br: string;
  e: string;
  l: string;
  h: number;
  /** rated (R18) body variant flag */
  rb: number;
  p: number;
  s: number;
}

export interface ChoiceItem {
  label: string;
  target: string;
}

export interface StoryRow {
  page: number;
  name: string;
  text: string;
  bg: string;
  video: string;
  ch: FigureSpec[];
  voice: string;
  bgm: string;
  seLoop: string;
  se: string[];
  flash: string;
  choices?: ChoiceItem[];
}

export interface ParsedScript {
  rows: StoryRow[];
  cgImages: string[];
  videos: string[];
  voices: string[];
  bgms: string[];
  standCounts: Record<string, number>;
  bodyKeysByStand: Record<string, string[]>;
  faceCombos: Record<string, Record<string, { count: number; spec: FigureSpec }>>;
  voiceItems: Array<{ path: string; label: string; speaker: string; page: number }>;
  r18Script: string;
}

type DicValue = string | number | Record<string, unknown> | null;

export function voiceResPath(file: string): string {
  if (!file || typeof file !== 'string') return '';
  if (file.startsWith('system/')) return `voice/${file}`;
  const m = file.match(/^[a-zA-Z0-9]+(_[a-z]+[0-9]+)?/);
  let groupId = m && m[0] ? m[0] : file.replace(/_.+$/, '');
  if (!file.startsWith('main') && !file.startsWith('event')) {
    const first = file.indexOf('_');
    const second = first >= 0 ? file.indexOf('_', first + 1) : -1;
    if (second >= 0) groupId = file.substring(0, second);
  }
  return `voice/${groupId}/${file}`;
}

function dicVal(dic: unknown[], v: unknown): DicValue {
  if (v === null || v === undefined) return null;
  const raw: unknown = typeof v === 'number' && Number.isFinite(v) ? dic[v] : v;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' || typeof raw === 'number') return raw;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return null;
}

export function figurePortraitSpec(f: Pick<FigureSpec, 'k' | 'b' | 'br' | 'e' | 'l' | 'h'> & { rb?: number }): string {
  return `${f.k}|${f.b || 'body00'}|${f.br || ''}|${f.e || ''}|${f.l || ''}|${f.h ? 1 : 0}|${f.rb ? 1 : 0}`;
}

export function parsePortraitSpec(spec: string): FigureSpec | null {
  const parts = String(spec || '').split('|');
  if (parts.length !== 6 && parts.length !== 7) return null;
  const [k, b, br, e, l, h, rb] = parts;
  if (!/^[A-Za-z0-9_]{1,48}$/.test(k)) return null;
  for (const s of [b, br, e, l]) if (!/^[A-Za-z0-9_]{0,24}$/.test(s)) return null;
  if (h !== '0' && h !== '1') return null;
  if (rb !== undefined && rb !== '0' && rb !== '1') return null;
  return { k, b: b || 'body00', br, e, l, h: Number(h), rb: Number(rb || '0'), p: 0.5, s: 1 };
}

export function isR18ScriptId(resId: string): boolean {
  return /(?:_r18|_h1|_h2)(?:_|$)/.test(resId);
}

export interface ParseOptions {
  heroName?: string;
  r18?: boolean;
  rBodies?: Record<string, string[]>;
}

export function parseScript(raw: Record<string, unknown>, opts: ParseOptions = {}): ParsedScript {
  const heroName = opts.heroName || '主人公';
  const dic = (Array.isArray(raw.dic) ? raw.dic : []) as unknown[];
  const texts = Array.isArray(raw.texts) ? raw.texts : [];
  const n = texts.length;
  const bgs = (raw.bgs || []) as unknown[];
  const names = (raw.names || []) as unknown[];
  const charas = (raw.charas || []) as unknown[];
  const bgms = (raw.bgms || []) as unknown[];
  const voices = (raw.voices || []) as unknown[];
  const others = (raw.others || []) as Array<Array<{ cmd?: string; val?: unknown }> | null>;

  const out: ParsedScript = {
    rows: [], cgImages: [], videos: [], voices: [], bgms: [],
    standCounts: {}, bodyKeysByStand: {}, faceCombos: {}, voiceItems: [],
    r18Script: typeof raw.r18_script === 'string' ? raw.r18_script : '',
  };
  const cgSet = new Set<string>(), vidSet = new Set<string>(), voiceSet = new Set<string>(), bgmSet = new Set<string>();
  const bodySets: Record<string, Set<string>> = {};

  let curBg = '';
  let curVideo = '';
  let curCh: FigureSpec[] = [];
  let curLoopSe = '';
  let lastEmittedBg: string | null = null;
  let lastEmittedVideo: string | null = null;
  let lastEmittedChSig: string | null = null;

  for (let p = 0; p < n; p++) {
    const rawText = typeof texts[p] === 'string' ? (texts[p] as string) : '';
    let choices: ChoiceItem[] | undefined;
    let text = rawText.replace(/\{n1\}/g, heroName);
    if (rawText.startsWith('@@CHOICE@@')) {
      const body = rawText.slice('@@CHOICE@@'.length);
      choices = [];
      for (const line of body.split(/\r?\n/)) {
        const eq = line.indexOf('=');
        if (eq > 0) choices.push({ label: line.slice(0, eq).trim(), target: line.slice(eq + 1).trim() });
      }
      text = '';
    }

    const rawName = dicVal(dic, names[p]);
    const name = typeof rawName === 'string' ? rawName.replace(/　/g, ' ').trim() : '';

    const bVal = dicVal(dic, bgs[p]);
    let pageBg = curBg;
    let pageVideo = curVideo;
    if (typeof bVal === 'string' && bVal) {
      if (/\.mp4$/i.test(bVal)) {
        curVideo = bVal;
        pageBg = '';
        pageVideo = bVal;
        if (!vidSet.has(bVal)) { vidSet.add(bVal); out.videos.push(bVal); }
      } else {
        curBg = bVal;
        curVideo = '';
        pageBg = bVal;
        pageVideo = '';
        if (!bVal.startsWith('bg/') && !bVal.startsWith('effect/') && /\.webp$/i.test(bVal)) {
          if (!cgSet.has(bVal)) { cgSet.add(bVal); out.cgImages.push(bVal); }
        }
      }
    }

    const pageOthers = Array.isArray(others[p]) ? (others[p] as Array<{ cmd?: string; val?: unknown }>) : [];
    const seList: string[] = [];
    let flash = '';
    for (const o of pageOthers) {
      if (!o || typeof o !== 'object' || typeof o.cmd !== 'string') continue;
      if (o.cmd === 'se_loop') {
        curLoopSe = typeof o.val === 'string' && o.val ? `sound/${o.val}` : '';
      } else if (o.cmd === 'se' && typeof o.val === 'string' && o.val) {
        seList.push(`sound/${o.val}`);
      } else if (o.cmd === 'mp4' && typeof o.val === 'string' && o.val) {
        curVideo = o.val;
        pageVideo = o.val;
        if (!vidSet.has(o.val)) { vidSet.add(o.val); out.videos.push(o.val); }
      } else if (o.cmd === 'flash' && typeof o.val === 'string') {
        flash = o.val;
      }
    }

    if (charas[p] !== null && charas[p] !== undefined) {
      const cs = Array.isArray(charas[p]) ? (charas[p] as unknown[]) : [charas[p]];
      const nextCh: FigureSpec[] = [];
      for (const c of cs) {
        const cd = dicVal(dic, c);
        if (cd && typeof cd === 'object' && typeof cd.key === 'string') {
          const k = String(cd.key);
          const b = typeof cd.body === 'string' && cd.body ? cd.body : 'body00';
          if (!bodySets[k]) bodySets[k] = new Set<string>();
          bodySets[k].add(b);
          const rb = opts.r18 && Array.isArray(opts.rBodies?.[k]) && (opts.rBodies?.[k] as string[]).includes(b) ? 1 : 0;
          nextCh.push({
            k, b,
            br: typeof cd.brow === 'string' ? cd.brow : 'b',
            e: typeof cd.eye === 'string' ? cd.eye : 'e',
            l: typeof cd.lip === 'string' ? cd.lip : 'r',
            h: cd.h ? 1 : 0,
            rb,
            p: typeof cd.pos === 'number' ? cd.pos : 0.5,
            s: typeof cd.scale === 'number' && cd.scale > 0 ? cd.scale : 1,
          });
        }
      }
      curCh = nextCh;
    }

    for (const f of curCh) {
      out.standCounts[f.k] = (out.standCounts[f.k] || 0) + 1;
      if (!out.faceCombos[f.k]) out.faceCombos[f.k] = {};
      const key = figurePortraitSpec(f);
      const slot = out.faceCombos[f.k][key];
      if (slot) slot.count++;
      else out.faceCombos[f.k][key] = { count: 1, spec: f };
    }

    const bmVal = dicVal(dic, bgms[p]);
    const nextBgm = typeof bmVal === 'string' && bmVal ? `sound/${bmVal}` : '';
    if (nextBgm && !bgmSet.has(nextBgm)) { bgmSet.add(nextBgm); out.bgms.push(nextBgm); }

    let voicePath = '';
    const vRaw = voices[p];
    if (vRaw !== null && vRaw !== undefined) {
      const vVal = typeof vRaw === 'string' ? vRaw : dicVal(dic, vRaw);
      if (typeof vVal === 'string' && vVal) {
        voicePath = voiceResPath(vVal);
        if (voicePath && !voiceSet.has(voicePath)) { voiceSet.add(voicePath); out.voices.push(voicePath); }
      }
    }

    const figSig = JSON.stringify(curCh.map(f => [f.k, f.b, f.br, f.e, f.l, f.h, f.rb, f.p, f.s]));
    const changed = pageBg !== lastEmittedBg || pageVideo !== lastEmittedVideo || figSig !== lastEmittedChSig;
    const isFirst = out.rows.length === 0;

    if (isFirst || text || (choices && choices.length) || changed || voicePath || seList.length || flash) {
      out.rows.push({
        page: p, name, text,
        bg: pageBg, video: pageVideo,
        ch: curCh.map(f => ({ ...f })),
        voice: voicePath, bgm: nextBgm, seLoop: curLoopSe,
        se: seList, flash,
        ...(choices ? { choices } : {}),
      });
      lastEmittedBg = pageBg;
      lastEmittedVideo = pageVideo;
      lastEmittedChSig = figSig;
      if (voicePath) {
        out.voiceItems.push({
          path: voicePath,
          label: (text || name || voicePath.split('/').pop() || '').slice(0, 64),
          speaker: name, page: p,
        });
      }
    }
  }

  for (const [k, set] of Object.entries(bodySets)) out.bodyKeysByStand[k] = [...set].sort();
  return out;
}
