import { createHash } from 'node:crypto';
import { encodeSteps, decodeSteps } from './steps-codec.ts';
export { encodeSteps, decodeSteps };

export interface RawBlock {
  speaker: string;
  text: string;
  voice: string;
}

export interface ScriptRefs {
  actors: string[];
  evs: string[];
  bgs: string[];
  bgms: string[];
  ses: string[];
  voices: string[];
}

export interface CompiledScript {
  name: string;
  commentTitle: string;
  steps: any[];
  refs: ScriptRefs;
  dialogueCount: number;
  voiceTags: string[];
  spineCount: number;
}

const normPos = (p: string) => p === 'LEFT' ? 'LEFT' : p === 'RIGHT' ? 'RIGHT' : 'CENTER';

function firstToken(value: string): string {
  return String(value || '').split('<')[0].split(/[\s,]/)[0].trim();
}

/** Strip <br> and normalize whitespace-free speaker names. */
export const normSpeaker = (value: string) => String(value || '').replace(/[\s\u3000]+/g, '');

export function storyIdForScript(scriptName: string): string {
  return 's-' + createHash('sha1').update(scriptName).digest('hex').slice(0, 12);
}

function parseCommentTitle(lines: string[]): string {
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (!t.startsWith('//')) {
      if (t.startsWith('<') && i < 5) continue;
      break;
    }
    const body = t.replace(/^\/\/+/, '').trim();
    if (!body || body.startsWith('<')) continue;
    const stripped = body.replace(/^[■◆●▼▽◇☆★]+\s*/, '').trim();
    if (/^(メモ|memo|仮|修正|ルート分岐|差し込み)/i.test(stripped)) continue;
    // Strip leading scene code tokens like "EV001a" or "HR001a：" when followed by a title.
    const titled = stripped.replace(/^[A-Za-z0-9_\-]+\s*[：:]\s*/, '').replace(/^(?:EV|HR|GA|KGK|ASG|STV)[0-9A-Za-z]+\s+/, '').trim();
    if (titled) return titled.slice(0, 120);
  }
  return '';
}

export function parseScript(scriptName: string, text: string): CompiledScript {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const commentTitle = parseCommentTitle(lines);
  const steps: any[] = [];
  const actors = new Set<string>(), evs = new Set<string>(), bgs = new Set<string>();
  const bgms = new Set<string>(), ses = new Set<string>(), voices = new Set<string>();

  let inBlock = false;
  let speaker = '';
  let blockLines: string[] = [];
  let blockVoice = '';
  let pendingVoice = '';
  let lastSpeaker = '';
  let carryTail = '';
  let spineCount = 0;

  const pushSay = () => {
    const body = blockLines.join('\n').replace(/\s+$/g, '').trim();
    const voice = blockVoice || '';
    if (body || voice) {
      steps.push({ k: 'say', speaker: speaker || '', text: body, voice });
      if (voice) voices.add(voice);
      if (speaker) lastSpeaker = speaker;
    }
    blockLines = [];
    blockVoice = '';
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const m = /^<([A-Za-z_0-9]+)>(.*)$/.exec(line);
    if (!m) {
      // Continuation or untagged line (roughly 3% of lines, often right after </GROUP> or <PAUSE>).
      const content = rawLine.replace(/<\/[A-Za-z_0-9]+>/g, '').trim();
      if (!content) continue;
      if (!inBlock) {
        pushSay();
        inBlock = true;
        speaker = lastSpeaker || '';
        blockLines = carryTail ? [carryTail] : [];
        blockVoice = pendingVoice || '';
        carryTail = '';
        pendingVoice = '';
      }
      blockLines.push(content);
      continue;
    }

    const tag = m[1].toUpperCase();
    const rest = m[2].trim();

    if (tag !== 'NAME_PLATE' && tag !== 'PAUSE' && inBlock && tag !== 'VOICE_PLAY') {
      // Keep consecutive say fragments in one bubble unless a stage change breaks the flow.
      if (['BG', 'EV', 'ACTOR', 'ACTOR_OUT', 'BGM_PLAY', 'BGM_STOP', 'EV_OUT', 'BG_OUT'].includes(tag)) {
        pushSay();
        inBlock = false;
        speaker = '';
      }
    }

    switch (tag) {
      case 'NAME_PLATE':
        if (inBlock) pushSay();
        inBlock = true;
        speaker = rest.replace(/<.*$/, '').trim();
        blockLines = carryTail ? [carryTail] : [];
        carryTail = '';
        blockVoice = pendingVoice || '';
        pendingVoice = '';
        break;
      case 'VOICE_PLAY': {
        const v = firstToken(rest);
        if (v) {
          voices.add(v);
          if (inBlock) blockVoice = v;
          else pendingVoice = v;
        }
        break;
      }
      case 'PAUSE': {
        // Keep custom tag args (if any) attached to the last text line.
        const tail = rest.replace(/^[，,]\s*/, '').trim();
        pushSay();
        inBlock = false;
        speaker = '';
        carryTail = tail && !/[<>]/.test(tail) ? tail : '';
        pendingVoice = '';
        break;
      }
      case 'ACTOR': {
        const parts = rest.split(',').map(s => s.trim());
        if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
          const slot = Number(parts[0]);
          const name = parts[1].replace(/<.*$/, '').trim();
          const pos = (parts[3] || parts[2] || 'CENTER').toUpperCase();
          const mode = (parts[4] || 'IN').toUpperCase();
          if (name && /^[A-Za-z0-9_.-]+$/.test(name)) {
            actors.add(name);
            if (mode === 'OUT') steps.push({ k: 'out', slot });
            else steps.push({ k: 'actor', slot, name, pos: normPos(pos) });
          }
        }
        break;
      }
      case 'ACTOR_OUT': {
        const slot = Number(firstToken(rest));
        if (Number.isInteger(slot) && slot >= 0 && slot < 64) steps.push({ k: 'out', slot });
        break;
      }
      case 'BG': {
        const v = firstToken(rest);
        if (v) { bgs.add(v); steps.push({ k: 'bg', v }); }
        break;
      }
      case 'BG_OUT':
        steps.push({ k: 'bg', v: '' });
        break;
      case 'EV': {
        const v = firstToken(rest);
        if (v) { evs.add(v); steps.push({ k: 'ev', v }); }
        break;
      }
      case 'EV_OUT':
        steps.push({ k: 'ev', v: '' });
        break;
      case 'BGM_PLAY': {
        const v = firstToken(rest);
        if (v) { bgms.add(v); steps.push({ k: 'bgm', v }); }
        break;
      }
      case 'BGM_STOP':
        steps.push({ k: 'bgm', v: '' });
        break;
      case 'SE_PLAY': {
        const v = firstToken(rest);
        if (v) { ses.add(v); steps.push({ k: 'se', v }); }
        break;
      }
      case 'UI_DISP': {
        const on = firstToken(rest).toUpperCase() !== 'OFF' ? 1 : 0;
        steps.push({ k: 'ui', on });
        break;
      }
      case 'EFFECT_FLASH':
        steps.push({ k: 'fx', type: 'flash', ms: firstToken(rest) });
        break;
      case 'EFFECT_QUAKE':
        steps.push({ k: 'fx', type: 'quake', ms: firstToken(rest) });
        break;
      case 'FADE':
      case 'TRANSITION':
        steps.push({ k: 'fx', type: 'fade', ms: firstToken(rest) });
        break;
      case 'SPINE':
      case 'SPINE_ANIMATOR':
        spineCount += 1;
        break;
      default:
        break;
    }
  }
  if (inBlock) pushSay();

  const dialogueCount = steps.reduce((n, s) => n + (s.k === 'say' ? 1 : 0), 0);
  return {
    name: scriptName,
    commentTitle,
    steps,
    refs: {
      actors: [...actors], evs: [...evs], bgs: [...bgs],
      bgms: [...bgms], ses: [...ses], voices: [...voices],
    },
    dialogueCount,
    voiceTags: [...voices],
    spineCount,
  };
}


