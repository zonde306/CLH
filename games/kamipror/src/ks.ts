/** TyranoScript (.ks) compiler for Kamihime Project R — pure module, no Node dependencies. */

export const STATIC_SCEN = 'https://static-r.kamihimeproject.net/scenarios';

export function dir6FromResource(resourceDirectory: string): string {
  const r = String(resourceDirectory || '');
  if (r.length < 6) throw new Error(`resource_directory 格式异常：${r}`);
  return `${r.slice(-6, -3)}/${r.slice(-3)}/${r}`;
}

function insertSuffix(storage: string, suffix: string): string {
  const s = String(storage || '');
  return /-[a-f0-9]{5,}\.[a-zA-Z]+$/.test(s) ? s.replace(/^(.*)(-[a-f0-9]{5,}\.[a-zA-Z]+)$/, `$1${suffix}$2`) : s;
}

export function fgImageUrl(storage: string): string {
  return `${STATIC_SCEN}/fgimage/${insertSuffix(storage, '_h')}`;
}

export function bgImageUrl(storage: string): string {
  return `${STATIC_SCEN}/bgimage/${insertSuffix(storage, '_pc_h')}`;
}

export function bgmUrl(storage: string): string {
  return `${STATIC_SCEN}/bgm/${storage}`;
}

export function soundUrl(dir6: string, storage: string): string {
  return `${STATIC_SCEN}/${dir6}/sound/${storage}`;
}

const KNOWN_TAGS = new Set([
  'r', 'l', 'cm', 'wa', 'wait', 'position', 'ptext', 'chara_config', 'chara_new', 'chara_face',
  'chara_show', 'chara_hide', 'chara_mod', 'playbgm', 'stopbgm', 'playse', 'stopse', 'bg',
  'freeimage', 'layopt', 'anim', 'quake', 'call', 'jump', 'return', 'macro', 'endmacro',
  'nowait', 's', 'm', 'start', 'end', 'zindex', 'filter', 'blur', 'curtain'
]);

type Token =
  | { type: 'text'; text: string }
  | { type: 'tag'; name: string; args: Record<string, string> }
  | { type: 'speaker'; name: string };

function parseArgs(raw: string): Record<string, string> {
  const args: Record<string, string> = {};
  for (const m of raw.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?/g)) {
    const value = m[2] ?? m[3] ?? m[4] ?? 'true';
    args[m[1]] = value;
  }
  return args;
}

function tokenize(raw: string): Token[] {
  const tokens: Token[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('*')) continue;
    if (trimmed.startsWith('#')) {
      tokens.push({ type: 'speaker', name: trimmed.slice(1).trim().split(/\s+/)[0] || '' });
      continue;
    }
    let last = 0;
    for (const m of line.matchAll(/\[([a-zA-Z_][\w-]*)([^\[\]]*?)\]/g)) {
      const index = m.index ?? 0;
      if (!KNOWN_TAGS.has(m[1])) continue;
      if (index > last) tokens.push({ type: 'text', text: line.slice(last, index) });
      tokens.push({ type: 'tag', name: m[1], args: parseArgs(m[2] || '') });
      last = index + m[0].length;
    }
    if (last < line.length) tokens.push({ type: 'text', text: line.slice(last) });
  }
  return tokens;
}

function optNum(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export interface KsFrame {
  name: string;
  text: string;
  bg: number;       // index into urls, -1 when no background image
  bgc?: string;     // background color override
  bgm: number;      // index into audio, -1 when silent
  imgs: number[];   // indices into urls for visible standing portraits
  voice: number;    // index into audio, -1 when no voice
  se?: number;      // loop SE index into audio
  quake?: boolean;
}

export interface CompiledKs {
  version: 1;
  kind: 'ks';
  dir6: string;
  urls: string[];
  audio: string[];
  portraitUrls: string[];
  frames: KsFrame[];
}

export function compileKs(rawText: string, opts: { dir6: string }): CompiledKs {
  const tokens = tokenize(rawText);
  const charDefs = new Map<string, { name: string; jname: string; defaultStorage: string; faces: Record<string, string> }>();
  const activeChars = new Map<string, { name: string; visible: boolean; face: string; layer: string }>();
  const hiddenLayers = new Set<string>();

  const urls: string[] = [];
  const audio: string[] = [];
  const urlIndex = new Map<string, number>();
  const audioIndex = new Map<string, number>();
  const idxUrl = (u: string): number => {
    if (urlIndex.has(u)) return urlIndex.get(u)!;
    urlIndex.set(u, urls.length);
    urls.push(u);
    return urls.length - 1;
  };
  const idxAudio = (u: string | null): number => {
    if (!u) return -1;
    if (audioIndex.has(u)) return audioIndex.get(u)!;
    audioIndex.set(u, audio.length);
    audio.push(u);
    return audio.length - 1;
  };

  const portraitSet = new Set<string>();
  let speakerKey = '';
  let textBuf = '';
  let bg = -1;
  let bgColor: string | undefined;
  let bgm = -1;
  let loopSe: string | null = null;
  let pendingVoice: string | null = null;
  let pendingQuake = false;
  const frames: KsFrame[] = [];

  const charStorage = (name: string, face?: string): string | null => {
    const def = charDefs.get(name);
    if (!def) return null;
    if (face && def.faces[face]) return def.faces[face];
    return def.defaultStorage || null;
  };

  const snapshotPortraits = (): number[] => {
    const out: number[] = [];
    for (const inst of activeChars.values()) {
      if (!inst.visible) continue;
      if (inst.layer && hiddenLayers.has(inst.layer)) continue;
      const storage = charStorage(inst.name, inst.face);
      if (storage) out.push(idxUrl(fgImageUrl(storage)));
    }
    return out;
  };

  const flush = () => {
    const text = textBuf
      .replace(/\{\{\s*主人公\s*\}\}/g, '主人公')
      .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')
      .replace(/\n{3,}/g, '\n\n');
    textBuf = '';
    if (text) {
      const def = speakerKey ? charDefs.get(speakerKey) : undefined;
      const name = def?.jname || (speakerKey && speakerKey !== 'system' ? speakerKey : '');
      const voice = idxAudio(pendingVoice);
      const frame: KsFrame = {
        name,
        text,
        bg,
        bgm,
        imgs: snapshotPortraits(),
        voice
      };
      if (bgColor) frame.bgc = bgColor;
      if (loopSe) frame.se = idxAudio(loopSe);
      if (pendingQuake) frame.quake = true;
      frames.push(frame);
    }
    pendingVoice = null;
    pendingQuake = false;
  };

  for (const token of tokens) {
    if (token.type === 'speaker') {
      if (textBuf.trim()) flush();
      speakerKey = token.name;
      continue;
    }
    if (token.type === 'text') {
      textBuf += token.text;
      continue;
    }
    const a = token.args;
    switch (token.name) {
      case 'r':
        textBuf += '\n';
        break;
      case 'l':
      case 'cm':
        flush();
        break;
      case 'chara_new': {
        const name = a.name;
        if (!name) break;
        const prev = charDefs.get(name);
        const storage = a.storage || prev?.defaultStorage || '';
        charDefs.set(name, {
          name,
          jname: a.jname || prev?.jname || name,
          defaultStorage: storage,
          faces: { ...(prev?.faces || {}) }
        });
        if (storage) portraitSet.add(fgImageUrl(storage));
        break;
      }
      case 'chara_face': {
        const name = a.name;
        if (!name || !a.storage) break;
        let def = charDefs.get(name);
        if (!def) {
          def = { name, jname: name, defaultStorage: a.storage, faces: {} };
          charDefs.set(name, def);
        }
        def.faces[a.face || 'default'] = a.storage;
        portraitSet.add(fgImageUrl(a.storage));
        break;
      }
      case 'chara_show': {
        const name = a.name;
        if (!name) break;
        const prev = activeChars.get(name);
        activeChars.set(name, {
          name,
          visible: true,
          face: prev?.face || a.face || '',
          layer: a.layer || prev?.layer || ''
        });
        const top = optNum(a.top);
        if (top !== undefined && a.layer) hiddenLayers.delete(a.layer);
        break;
      }
      case 'chara_hide':
        if (a.name) {
          const inst = activeChars.get(a.name);
          if (inst) inst.visible = false;
        } else {
          for (const inst of activeChars.values()) inst.visible = false;
        }
        break;
      case 'chara_mod': {
        const name = a.name;
        if (!name) break;
        const prev = activeChars.get(name);
        activeChars.set(name, {
          name,
          visible: prev ? prev.visible : true,
          face: a.face || prev?.face || '',
          layer: prev?.layer || a.layer || ''
        });
        break;
      }
      case 'layopt': {
        const layer = a.layer || '';
        if (!layer) break;
        if (a.visible === 'false' || a.visible === '0') hiddenLayers.add(layer);
        else hiddenLayers.delete(layer);
        break;
      }
      case 'freeimage':
        if (a.layer) hiddenLayers.add(a.layer);
        break;
      case 'bg': {
        const storage = a.storage || '';
        if (/white\.png$/i.test(storage)) {
          bg = -1;
          bgColor = '#ffffff';
        } else if (/black\.png$/i.test(storage)) {
          bg = -1;
          bgColor = '#000000';
        } else if (storage) {
          bg = idxUrl(bgImageUrl(storage));
          bgColor = undefined;
        }
        break;
      }
      case 'playbgm':
        bgm = a.storage ? idxAudio(bgmUrl(a.storage)) : bgm;
        break;
      case 'stopbgm':
        bgm = -1;
        break;
      case 'playse': {
        if (!a.storage) break;
        const url = soundUrl(opts.dir6, a.storage);
        if (a.loop === 'true' || a.loop === '1') loopSe = url;
        else pendingVoice = url;
        break;
      }
      case 'stopse':
        loopSe = null;
        break;
      case 'quake':
        pendingQuake = true;
        break;
      default:
        break;
    }
  }
  flush();

  return {
    version: 1,
    kind: 'ks',
    dir6: opts.dir6,
    urls,
    audio,
    portraitUrls: [...portraitSet],
    frames
  };
}

/** Detect pure-black placeholder backgrounds in compiled .ks URL pools. */
export function isBlackBgUrl(url: string): boolean {
  const raw = String(url || '').split('?')[0];
  const name = raw.slice(raw.lastIndexOf('/') + 1).toLowerCase();
  return /^black(?:[_.-]|$)/.test(name) || name.includes('bg_black');
}

interface KsBgFrameLike { bg?: number; bgc?: string }

/** First real (non-black) background URL in the opening segment of a .ks script. */
export function firstUsableBgUrl(urls: string[], frames: KsBgFrameLike[], searchLimit = 80): string {
  if (!Array.isArray(frames) || !Array.isArray(urls)) return '';
  for (const f of frames.slice(0, searchLimit)) {
    const idx = typeof f?.bg === 'number' ? f.bg : -1;
    const bgUrl = idx >= 0 ? urls[idx] : '';
    const bgc = typeof f?.bgc === 'string' ? f.bgc.toLowerCase() : '';
    if (bgUrl && !isBlackBgUrl(bgUrl) && bgc !== '#000' && bgc !== '#000000') return bgUrl;
  }
  return '';
}

/** Frame index of the first non-black background, or 0 when none found. */
export function firstRealBgFrameIndex(urls: string[], frames: KsBgFrameLike[], searchLimit = 80): number {
  if (!Array.isArray(frames) || !Array.isArray(urls)) return 0;
  for (let i = 0; i < Math.min(searchLimit, frames.length); i++) {
    const f = frames[i];
    const idx = typeof f?.bg === 'number' ? f.bg : -1;
    const bgUrl = idx >= 0 ? urls[idx] : '';
    const bgc = typeof f?.bgc === 'string' ? f.bgc.toLowerCase() : '';
    if (bgUrl && !isBlackBgUrl(bgUrl) && bgc !== '#000' && bgc !== '#000000') return i;
  }
  return 0;
}
