export interface BgmInfo { path: string; title?: string; volume?: number; loop?: number; }

export interface ScriptAssetChecker {
  voice?: (path: string) => boolean;
  image?: (path: string) => boolean;
  audio?: (path: string) => boolean;
}

export interface StandState {
  slot: string;
  asset: string;
  bodyId: string;
  emotionId: string;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  alpha: number;
  dim: number;
  order: number;
}

export interface BgLayer { key: string; kind: string; layer: string; path: string; alpha: number; order?: number; x?: number; y?: number; }
export interface AnimLayer { slot: string; prefix: string; start: number; end: number; alpha: number; loop: boolean; playing: boolean; startOffset: number; motionSeq?: number; }
export interface SpeakerFace { asset: string; bodyId: string; emotionId: string; x: number; y: number; scale: number; }

export interface ScriptLine {
  index: number;
  speaker: string;
  name: string;
  text: string;
  voice: string;
  bgm: string;
  bgmTitle: string;
  bgmToken: string;
  sounds: string[];
  bgs: BgLayer[];
  anims: AnimLayer[];
  stands: StandState[];
  speakerFace: SpeakerFace | null;
  camZoom: number;
  camX: number;
  camY: number;
  fade: number;
  fadeColor: string;
  titleCard: boolean;
  titleCardTransient?: boolean;
  cine: boolean;
  shakeId: number;
  mesVisible: boolean;
  caption: string;
}

export interface ParsedScript {
  defs: Record<string, string>;
  titleComment: string;
  adult: boolean;
  lines: ScriptLine[];
  voices: string[];
  bgms: string[];
  ses: string[];
  images: string[];
  bodies: string[];
  emotions: string[];
  assets: string[];
  animFrames: string[];
  cast: string[];
}

export function cleanAdvText(value: string): string {
  return String(value || '')
    .replace(/<r=[^>]*>/gi, '')
    .replace(/<\/r>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '' || value === '-') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function layerRank(b: BgLayer): number {
  const n = Number(b.layer) || 0;
  if (b.kind === 'backSprite') return n;
  if (b.kind === 'bg') return 10 + n;
  return 300 + n;
}

export function bodyCocosPath(asset: string, bodyId: string): string {
  return `adv/characters/${asset}/${asset}/body${bodyId}`;
}

export function emotionCocosPath(asset: string, emotionId: string): string {
  return `adv/characters/${asset}/${asset}/excludeFolder/emotion${emotionId}`;
}

export function parseScript(
  raw: string,
  bgmTable: Map<string, BgmInfo> = new Map(),
  checker: ScriptAssetChecker = {}
): ParsedScript {
  const hasVoice = checker.voice || (() => true);
  const hasImage = checker.image || (() => true);
  const hasAudio = checker.audio || (() => true);

  const defs = new Map<string, string>();
  const voiceDefs = new Map<string, { unitId: string; index: number }>();
  let svpFolder = '';

  const bgs = new Map<string, BgLayer>();
  const chars = new Map<string, StandState>();
  const anims = new Map<string, AnimLayer>();

  let bgmToken = '';
  let bgmPath = '';
  let bgmTitle = '';
  let pendingVoice = '';
  let pendingSounds: string[] = [];
  let speakerFace: SpeakerFace | null = null;
  let camZoom = 1, camX = 0, camY = 0;
  let fade = 0;
  let fadeColor = '#000';
  let mesVisible = true;
  let caption = '';
  let lastSpeaker = '';
  let seq = 1;
  let bgSeq = 1;
  let titleComment = '';
  let titleCard = false;
  let pendingTitleCard = false;
  let titleCardCaption = '';
  let cine = false;
  let shakeId = 0;
  let adult = false;

  const lines: ScriptLine[] = [];
  const voiceSet = new Set<string>();
  const bgmSet = new Set<string>();
  const seSet = new Set<string>();
  const imageSet = new Set<string>();
  const bodySet = new Set<string>();
  const emotionSet = new Set<string>();
  const assetSet = new Set<string>();
  const frameSet = new Set<string>();
  const castSet = new Set<string>();

  const expand = (s: string) => s.replace(/\$\[([^\]]+)\]/g, (whole, key) => defs.has(key) ? defs.get(key)! : whole);

  const voicePathFor = (rawName: string): string => {
    const key = rawName.replace(/[【】\[\]]/g, '').trim();
    let entry = voiceDefs.get(key);
    if (!entry) {
      for (const [k, v] of voiceDefs) {
        if (k && (k.includes(key) || (key && key.includes(k)))) { entry = v; break; }
      }
    }
    if (!entry || !svpFolder) return '';
    const folder = svpFolder.endsWith('/') ? svpFolder : `${svpFolder}/`;
    const numMatch = folder.match(/(\d+)\/?$/);
    if (!numMatch) return '';
    entry.index += 1;
    return `${folder}vo_${numMatch[1]}_${entry.unitId}${String(entry.index).padStart(3, '0')}`;
  };

  const snapshot = (speaker: string, text: string, voice: string): ScriptLine => {
    const stands = [...chars.values()]
      .filter(s => s.alpha > 0)
      .sort((a, b) => a.order - b.order)
      .map(s => ({ ...s }));
    const bgList = [...bgs.values()]
      .filter(b => b.alpha > 0)
      .map(b => ({ ...b }))
      .sort((a, b) => layerRank(a) - layerRank(b) || (a.order || 0) - (b.order || 0));
    const animList = [...anims.values()].filter(a => a.alpha > 0).map(a => ({ ...a }));
    return {
      index: lines.length,
      speaker, name: speaker, text, voice,
      bgm: bgmPath, bgmTitle, bgmToken,
      sounds: [...pendingSounds],
      bgs: bgList,
      anims: animList,
      stands,
      speakerFace: speakerFace ? { ...speakerFace } : null,
      camZoom, camX, camY, fade, fadeColor, mesVisible, caption: pendingTitleCard && !titleCard ? (caption || titleCardCaption) : caption,
      titleCard: titleCard || pendingTitleCard, titleCardTransient: pendingTitleCard && !titleCard,
      cine, shakeId
    };
  };

  const emitMessage = (rawMsg: string) => {
    const msg = cleanAdvText(expand(rawMsg)).trim();
    if (!msg || /^(@|#)/.test(msg) || /^(end|endadv|nextscene)\b/i.test(msg)) return;
    let speaker = '';
    let text = msg;
    const m = msg.match(/^([^\s「『<>]{1,14})\s+([\s\S]*)$/);
    if (m && (defs.has(m[1]) || m[2].startsWith('「') || m[2].startsWith('『'))) {
      speaker = m[1];
      text = m[2].trim();
    }
    if (speaker === '-' || speaker === '――' || speaker === '―――') speaker = '';
    speaker = cleanAdvText(expand(speaker));
    text = cleanAdvText(text);
    if ((text.startsWith('「') && text.endsWith('」')) || (text.startsWith('『') && text.endsWith('』'))) {
      text = text.slice(1, -1).trim();
    }
    if (!text && !pendingVoice) return;
    const voice = pendingVoice && hasVoice(pendingVoice) ? pendingVoice : '';
    if (voice) voiceSet.add(voice);
    const lineSpeaker = speaker || (voice ? lastSpeaker : '');
    if (speaker) lastSpeaker = speaker;
    if (lineSpeaker) castSet.add(lineSpeaker);
    lines.push(snapshot(lineSpeaker, text, voice));
    pendingTitleCard = false;
    titleCardCaption = '';
    pendingVoice = '';
    pendingSounds = [];
  };

  let textBuffer = '';
  const flushBuffer = () => {
    if (!textBuffer.trim()) { textBuffer = ''; return; }
    emitMessage(textBuffer.replace(/\\n/g, '\n'));
    textBuffer = '';
  };
  const rawLines = String(raw || '').split(/\r?\n/);
  for (let li = 0; li < rawLines.length; li++) {
    const rawLine = rawLines[li];
    if (rawLine.trim().startsWith('//') && !titleComment) {
      const c = rawLine.trim().slice(2).trim();
      const m = c.match(/【([^】]+)】\s*([^\r\n]*)/);
      if (m && /[0-9０-９一二三四五六七八九十]+章/.test(m[1])) {
        const halfWidth = (text: string) => text.replace(/[０-９]/g, d => String(d.charCodeAt(0) - 0xFF10));
        const chNum = halfWidth(m[1]).replace(/章$/, '');
        titleComment = `第${chNum}章 ${halfWidth(m[2])}`.replace(/\s+/g, ' ').trim();
      }
    }
    const slash = rawLine.indexOf('//');
    const body = (slash >= 0 ? rawLine.slice(0, slash) : rawLine).trim();
    if (!body) { flushBuffer(); continue; }
    if (body.startsWith('#')) { flushBuffer(); continue; }

    if (body.startsWith('@')) {
      flushBuffer();
      // Official getOpeCode treats a second '@' (@@cmd) as the wait variant of @cmd.
      const trimmedAt = body.slice(1).replace(/^@/, '');
      const parts = trimmedAt.split(/\s+/);
      const cmd = (parts[0] || '').toLowerCase();
      const args = parts.slice(1).map(a => expand(a));

      switch (cmd) {
        case 'def': {
          const key = args[0], val = args[1] || '';
          if (!key) break;
          defs.set(key, val);
          voiceDefs.set(key, { unitId: val, index: 0 });
          if (key === 'SVP') svpFolder = val;
          break;
        }
        case 'isadult': adult = true; break;
        case 'set': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          if (type === 'bg') {
            const path = args[2] || '';
            if (path) {
              bgs.set(`bg:${slot}`, { key: `bg:${slot}`, kind: 'bg', layer: slot, path, alpha: 255, order: bgSeq++ });
              if (hasImage(path)) imageSet.add(path);
            }
          } else if (type === 'chara') {
            const asset = args[2] || '';
            if (!asset) break;
            const prev = chars.get(slot);
            chars.set(slot, {
              slot, asset,
              bodyId: args[3] && args[3] !== '0' ? args[3] : (prev?.bodyId || '1'),
              emotionId: args[4] && args[4] !== '0' ? args[4] : (prev?.emotionId || '1'),
              x: prev?.x ?? 0, y: prev?.y ?? 0, scaleX: prev?.scaleX ?? 1, scaleY: prev?.scaleY ?? 1,
              alpha: 1, dim: prev?.dim ?? 1,
              order: prev?.order ?? seq++
            });
            assetSet.add(asset);
          } else if (type === 'sprite' || type === 'backsprite') {
            const path = args[2] || '';
            const kind = type === 'backsprite' ? 'backSprite' : 'sprite';
            if (path) {
              bgs.set(`${kind}:${slot}`, { key: `${kind}:${slot}`, kind, layer: slot, path, alpha: 255, order: bgSeq++ });
              if (hasImage(path)) imageSet.add(path);
            }
          }
          break;
        }
        case 'setbody': {
          const slot = String(args[1] ?? '0');
          const c = chars.get(slot);
          if (c) {
            if (args[2] && args[2] !== '0') c.bodyId = args[2];
            if (args[3] && args[3] !== '0') c.emotionId = args[3];
          }
          break;
        }
        case 'setface': {
          const slot = String(args[1] ?? '0');
          const c = chars.get(slot);
          if (c && args[2] && args[2] !== '0') c.emotionId = args[2];
          break;
        }
        case 'display': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          const on = args[2] === undefined ? true : args[2] !== '0';
          if (type === 'chara') {
            const c = chars.get(slot);
            if (c) {
              c.alpha = on ? 1 : 0;
              if (args[3] !== undefined) c.x = num(args[3], c.x);
              if (args[4] !== undefined) c.y = num(args[4], c.y);
              if (on) c.order = seq++;
            }
          } else {
            const kind = type === 'backsprite' ? 'backSprite' : type;
            const layer = bgs.get(`${kind}:${slot}`);
            if (layer) { layer.alpha = on ? 255 : 0; if (on) layer.order = bgSeq++; }
          }
          break;
        }
        case 'alpha': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          const a = Math.max(0, Math.min(255, num(args[2], 255))) / 255;
          if (type === 'chara') {
            const c = chars.get(slot);
            if (c) c.alpha = a;
          } else if (type === 'anim') {
            const layer = anims.get(slot);
            if (layer) layer.alpha = a * 255;
          } else {
            const kind = type === 'backsprite' ? 'backSprite' : type;
            const layer = bgs.get(`${kind}:${slot}`);
            if (layer) layer.alpha = a * 255;
          }
          break;
        }
        case 'pos':
        case 'move': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          const c = chars.get(slot);
          if (c) { c.x = num(args[2], c.x); c.y = num(args[3], c.y); }
          else {
            const kind = type === 'backsprite' ? 'backSprite' : type;
            const layer = bgs.get(`${kind}:${slot}`);
            if (layer) { layer.x = num(args[2], layer.x || 0); layer.y = num(args[3], layer.y || 0); }
          }
          break;
        }
        case 'movex': {
          const c = chars.get(String(args[1] ?? '0'));
          if (c) c.x = num(args[2], c.x);
          break;
        }
        case 'movey': {
          const c = chars.get(String(args[1] ?? '0'));
          if (c) c.y = num(args[2], c.y);
          break;
        }
        case 'scale': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          const sx = num(args[2], 1000) / 1000;
          const sy = num(args[3], args[2] !== undefined ? num(args[2], 1000) : 1000) / 1000;
          if (type === 'chara') {
            const c = chars.get(slot);
            if (c) { c.scaleX = sx; c.scaleY = sy; }
          }
          break;
        }
        case 'fade': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          const alpha = Math.max(0, Math.min(255, num(args[3], 255))) / 255;
          if (type === 'chara') {
            const c = chars.get(slot);
            if (c) { c.alpha = alpha; if (alpha >= 1) c.order = seq++; }
          } else if (type === 'anim') {
            const a = anims.get(slot);
            if (a) a.alpha = alpha * 255;
          } else {
            const kind = type === 'backsprite' ? 'backSprite' : type;
            const layer = bgs.get(`${kind}:${slot}`);
            if (layer) { layer.alpha = alpha * 255; if (alpha >= 1) layer.order = bgSeq++; }
          }
          break;
        }
        case 'fadeall': {
          const alpha = Math.max(0, Math.min(255, num(args[1], 255))) / 255;
          for (const c of chars.values()) c.alpha = alpha;
          break;
        }
        case 'overlayout': {
          fade = 1;
          fadeColor = `rgb(${num(args[1], 0)}, ${num(args[2], 0)}, ${num(args[3], 0)})`;
          break;
        }
        case 'overlayin': {
          fade = 0;
          break;
        }
        case 'overlayinout': fade = 0; break;
        case 'customfade': {
          // @customFade pattern duration closeFlag: arg3==1 opens (clears overlay), otherwise covers to black.
          if (num(args[2], 0) === 1) { fade = 0; }
          else { fade = 1; fadeColor = '#000000'; }
          break;
        }
        case 'removeall': {
          chars.clear();
          break;
        }
        case 'removeat': {
          const type = (args[0] || '').toLowerCase();
          const slot = String(args[1] ?? '0');
          if (type === 'chara') chars.delete(slot);
          else if (type === 'anim') anims.delete(slot);
          else {
            const kind = type === 'backsprite' ? 'backSprite' : type;
            bgs.delete(`${kind}:${slot}`);
          }
          break;
        }
        case 'setcolorrgba': {
          const type = (args[0] || '').toLowerCase();
          if (type === 'chara') {
            const c = chars.get(String(args[1] ?? '0'));
            if (c) {
              const r = num(args[2], 255), g = num(args[3], r), b = num(args[4], r);
              c.dim = Math.max(0, Math.min(1, (r + g + b) / (3 * 255)));
              if (args.length >= 6) c.alpha = Math.max(0, Math.min(1, num(args[5], 255) / 255));
            }
          }
          break;
        }
        case 'highlight': {
          const slots = args.map(Number).filter(n => Number.isFinite(n));
          for (const c of chars.values()) c.dim = slots.length ? (slots.includes(Number(c.slot)) ? 1 : 0.5) : 1;
          break;
        }
        case 'fv': {
          if (args.length === 0) { speakerFace = null; pendingVoice = ''; break; }
          const asset = args[1] || '';
          if (asset && asset !== '-') {
            const x = num(args[4], 0), y = num(args[5], 0);
            const scale = (num(args[6], 70) || 70) / 100;
            speakerFace = {
              asset,
              bodyId: args[2] && args[2] !== '0' ? args[2] : '1',
              emotionId: args[3] && args[3] !== '0' ? args[3] : '1',
              x, y, scale
            };
            for (const c of chars.values()) {
              if (c.asset === asset) { c.dim = 1; c.order = seq++; }
              else if (args[7] !== '1') c.dim = 0.5;
            }
          } else {
            speakerFace = null;
          }
          break;
        }
        case 'animload': {
          const slot = String(args[0] ?? '0');
          const prefix = args[1] || '';
          const start = num(args[2], 0), end = num(args[3], 0);
          anims.set(slot, { slot, prefix, start, end, alpha: 0, loop: true, playing: false, startOffset: 0, motionSeq: 0 });
          for (let n = start; n <= end && n - start < 300; n++) {
            const p = `${prefix}${String(n).padStart(5, '0')}`;
            if (hasImage(p)) frameSet.add(p);
          }
          break;
        }
        case 'setmotion': {
          if (String(args[0]).toLowerCase() === 'anim') {
            const a = anims.get(String(args[1] ?? '0'));
            if (a) { a.playing = true; a.loop = num(args[3], 0) === 1; a.startOffset = num(args[4], 0); a.motionSeq = (a.motionSeq || 0) + 1; }
          }
          break;
        }
        case 'play': {
          const kind = (args[0] || '').toLowerCase();
          if (kind === 'bgm') {
            const token = args[1] || '';
            const info = bgmTable.get(token);
            bgmToken = token;
            if (info) { bgmPath = info.path; bgmTitle = info.title || token; bgmSet.add(info.path); }
            else if (token) { bgmPath = `sound/bgm/${token}`; bgmTitle = token; }
          } else if (kind === 'se') {
            const p = `sound/se/${args[1] || ''}`;
            if (args[1] && hasAudio(p)) { pendingSounds.push(p); seSet.add(p); }
          } else if (kind === 'vo') {
            pendingVoice = args[1] || '';
          }
          break;
        }
        case 'playautovo': {
          const name = args[0] || '';
          pendingVoice = name ? voicePathFor(name) : '';
          break;
        }
        case 'stop': {
          const kind = (args[0] || '').toLowerCase();
          if (kind === 'bgm') { bgmPath = ''; bgmTitle = ''; bgmToken = ''; }
          else if (kind === 'vo') pendingVoice = '';
          break;
        }
        case 'audiofadeout': {
          if ((args[0] || '').toLowerCase() === 'bgm') { bgmPath = ''; bgmTitle = ''; bgmToken = ''; }
          break;
        }
        case 'mesdisplay': mesVisible = args[0] !== '0'; break;
        case 'camzoom': camZoom = Math.max(0.3, num(args[0], 1000) / 1000); break;
        case 'campos': camX = num(args[0], 0); camY = num(args[1], 0); break;
        case 'camreset': camZoom = 1; camX = 0; camY = 0; break;
        case 'title': caption = cleanAdvText(args.join(' ')); titleCardCaption = caption; break;
        case 'titleout': caption = ''; break;
        case 'titleon': titleCard = args[0] === undefined ? true : args[0] === '1'; if (titleCard) pendingTitleCard = true; break;
        case 'cinesco': cine = args[0] === undefined ? true : args[0] === '1'; break;
        case 'shake': if (num(args[0], 0) !== 0) shakeId++; break;
        default: break;
      }
      continue;
    }

    textBuffer = textBuffer ? `${textBuffer}\n${body}` : body;
  }
  flushBuffer();

  for (const line of lines) {
    for (const st of line.stands) {
      bodySet.add(bodyCocosPath(st.asset, st.bodyId));
      emotionSet.add(emotionCocosPath(st.asset, st.emotionId));
    }
    if (line.speakerFace) {
      const { asset, bodyId, emotionId } = line.speakerFace;
      assetSet.add(asset);
      bodySet.add(bodyCocosPath(asset, bodyId));
      emotionSet.add(emotionCocosPath(asset, emotionId));
    }
  }

  return {
    defs: Object.fromEntries(defs),
    titleComment,
    adult,
    lines,
    voices: [...voiceSet],
    bgms: [...bgmSet],
    ses: [...seSet],
    images: [...imageSet],
    bodies: [...bodySet],
    emotions: [...emotionSet],
    assets: [...assetSet],
    animFrames: [...frameSet],
    cast: [...castSet]
  };
}
