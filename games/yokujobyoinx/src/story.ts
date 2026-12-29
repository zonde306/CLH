import { FACE_ANIMATION_MAP } from './config.ts';

export interface StoryRow {
  id?: number;
  OrderGroup?: number;
  IfStop?: boolean | number | null;
  OrderType?: string;
  OrderTarget?: string | null;
  Parameter1?: unknown;
  Parameter2?: unknown;
  Parameter3?: unknown;
  Parameter4?: unknown;
  Parameter5?: unknown;
  Parameter6?: unknown;
  [key: string]: unknown;
}

export interface StorySlotSnapshot {
  key: string;
  name: string;
  skin: string;
  anchor: number; // 1 left, 0 center, -1 right
  offsetX: number;
  offsetY: number;
  flip: number;
  face: string;
}

export interface BgmChannelSnapshot {
  channel: string;
  file: string; // relative to library/
  loop: boolean;
  volume: number; // 0..1
}

export interface StoryCgSnapshot {
  key: string;
  skel: string;
  atlas: string;
  anim: string;
  intro: string | null;
  speed: number;
}

export interface StoryStep {
  idx: number;
  group: number;
  kind: 'dialog' | 'chapter' | 'branch';
  bg: string; // local rel path or ''
  bgName: string;
  transition: string | null;
  flash?: boolean;
  camera: { scale: number; x: number; y: number };
  dream: boolean;
  portraits: StorySlotSnapshot[];
  cg: StoryCgSnapshot | null;
  bgm: BgmChannelSnapshot[];
  ses: string[];
  charAction?: { key: string; code: number; times: number } | null;
  speakerKey?: string;
  speaker?: string;
  text?: string;
  voiceFile?: string;
  options?: { label: string; target: number | null; group: number }[];
  delayMs?: number;
  next?: number | null;
  end?: boolean;
}

export interface CompiledStory {
  scriptName: string;
  steps: StoryStep[];
  dialogueCount: number;
  voiceTotal: number;
}

export interface StoryCompileDeps {
  roleById: Map<number, { name?: string; skinresource?: string; head?: string }>;
  bgFileFor: (name: string) => string; // returns local rel path or ''
  cgModelRel: (key: string) => { skel: string; atlas: string };
  knownCgAnims?: (key: string) => string[];
}

const FACE_TAG_RE = /\{face,\s*([0-5])\s*\}/g;

function toNum(v: unknown, def = 0): number {
  if (v === null || v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function toStr(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}

export function splitMultiDelim(s: string): string[] {
  return String(s || '').split(/[|,，]/).map(x => x.trim()).filter(Boolean);
}

export function parseFaceTag(raw: string): { text: string; face: number | null } {
  let lastFace: number | null = null;
  const text = String(raw || '').replace(FACE_TAG_RE, (_m, d) => {
    lastFace = Number(d);
    return '';
  });
  return { text, face: lastFace };
}

interface SlotState {
  key: string;
  name: string;
  skin: string;
  anchor: number;
  offsetX: number;
  offsetY: number;
  flip: number;
  visible: boolean;
}

export function compileStory(scriptName: string, rows: StoryRow[], deps: StoryCompileDeps): CompiledStory {
  const cmds = (Array.isArray(rows) ? rows : [])
    .filter(r => r && r.id !== undefined && r.OrderGroup !== undefined && r.OrderType)
    .map(r => ({
      orderId: toNum(r.id, 0),
      orderGroup: toNum(r.OrderGroup, 0),
      ifStop: r.IfStop === true || toNum(r.IfStop, 0) === 1,
      orderType: toStr(r.OrderType),
      orderTarget: toStr(r.OrderTarget ?? ''),
      params: [r.Parameter1, r.Parameter2, r.Parameter3, r.Parameter4, r.Parameter5, r.Parameter6].map(toStr),
    }))
    .sort((a, b) => a.orderId - b.orderId);

  const byGroup = new Map<number, typeof cmds>();
  for (const c of cmds) {
    let list = byGroup.get(c.orderGroup);
    if (!list) { list = []; byGroup.set(c.orderGroup, list); }
    list.push(c);
  }
  const initialGroup = byGroup.has(1) ? 1 : (byGroup.size ? Math.min(...byGroup.keys()) : 1);

  // Scene state shared along a path
  let bgName = '';
  let transition: string | null = null;
  let flash = false;
  const camera = { scale: 1, x: 0, y: 0 };
  let dream = false;
  const slots = new Map<string, SlotState>(); // insertion order preserved like slots map
  const slotFaces = new Map<string, string>(); // by slot key
  let cg: StoryCgSnapshot | null = null;
  const introByModel = new Map<string, string>();
  const bgm = new Map<string, BgmChannelSnapshot>();
  let pendingSe: string[] = [];
  let pendingDelay = 0;
  let pendingAction: StoryStep['charAction'] = null;

  function snapshot(g: number, kind: StoryStep['kind'], extra: Partial<StoryStep>): StoryStep {
    const snap: StoryStep = {
      idx: steps.length,
      group: g,
      kind,
      bg: bgName ? deps.bgFileFor(bgName) : '',
      bgName,
      transition,
      flash,
      camera: { ...camera },
      dream,
      portraits: [...slots.values()].filter(s => s.visible && s.anchor !== 999).map(s => ({
        key: s.key,
        name: s.name,
        skin: s.skin,
        anchor: s.anchor,
        offsetX: s.offsetX,
        offsetY: s.offsetY,
        flip: s.flip,
        face: slotFaces.get(s.key) || 'Normal',
      })),
      cg: cg ? { ...cg } : null,
      bgm: [...bgm.values()].map(b => ({ ...b })),
      ses: pendingSe.slice(),
      charAction: pendingAction ? { ...pendingAction } : null,
      ...extra,
    };
    if (pendingDelay > 0) snap.delayMs = pendingDelay;
    pendingSe = [];
    pendingDelay = 0;
    pendingAction = null;
    transition = null;
    flash = false;
    steps.push(snap);
    return snap;
  }

  function captureState() {
    return {
      bgName, transition, flash, camera: { ...camera }, dream,
      slots: new Map([...slots.entries()].map(([k, v]) => [k, { ...v }])),
      slotFaces: new Map(slotFaces),
      cg: cg ? { ...cg } : null,
      introByModel: new Map(introByModel),
      bgm: new Map([...bgm.entries()].map(([k, v]) => [k, { ...v }])),
      pendingSe: pendingSe.slice(), pendingDelay, pendingAction: pendingAction ? { ...pendingAction } : null,
    };
  }
  function restoreState(s: ReturnType<typeof captureState>): void {
    bgName = s.bgName; transition = s.transition; flash = s.flash;
    Object.assign(camera, s.camera); dream = s.dream;
    slots.clear(); for (const [k, v] of s.slots) slots.set(k, { ...v });
    slotFaces.clear(); for (const [k, v] of s.slotFaces) slotFaces.set(k, v);
    cg = s.cg ? { ...s.cg } : null;
    introByModel.clear(); for (const [k, v] of s.introByModel) introByModel.set(k, v);
    bgm.clear(); for (const [k, v] of s.bgm) bgm.set(k, { ...v });
    pendingSe = s.pendingSe.slice(); pendingDelay = s.pendingDelay;
    pendingAction = s.pendingAction ? { ...s.pendingAction } : null;
  }

  const steps: StoryStep[] = [];
  const groupStartStep = new Map<number, number>();
  const visiting = new Set<number>();
  const pendingGroupJumps: { stepIdx: number; group: number }[] = [];

  function applyCommand(g: number, c: { orderTarget: string; params: string[]; orderType: string; ifStop: boolean }): boolean {
    const t = c.orderTarget;
    const p = c.params;
    switch (c.orderType) {
      case 'BgSet': {
        const name = (p[0] || '').trim();
        if (name) bgName = name;
        return false;
      }
      case 'ScreenTransition': {
        const name = (p[0] || '').trim();
        transition = (t || '').trim() || 'fade';
        if (transition === 'flash' || transition === 'blink') flash = true;
        if (name) bgName = name;
        return false;
      }
      case 'DreamMask':
        dream = p[0] !== '0';
        return false;
      case 'Camera': {
        const sc = toNum(p[1], 100);
        camera.scale = sc > 0 ? sc / 100 : 1;
        const off = (p[2] || '').split(',').map(x => toNum(x, 0));
        camera.x = off[0] || 0;
        camera.y = off[1] || 0;
        return false;
      }
      case 'CharSet': {
        const heroId = toNum(p[0], 0);
        const info = deps.roleById.get(heroId);
        const key = t || `__hero_${heroId}`;
        let anchor = toNum(p[1], 0);
        if (![1, 0, -1, 999].includes(anchor)) anchor = 0;
        const off = (p[2] || '').split(',').map(x => toNum(x, 0));
        slots.set(key, {
          key,
          name: (info?.name || t || '').trim() || `角色${heroId}`,
          skin: (info?.skinresource || '').trim(),
          anchor,
          offsetX: off[0] || 0,
          offsetY: off[1] || 0,
          flip: toNum(p[4], 0),
          visible: anchor !== 999,
        });
        slotFaces.set(key, FACE_ANIMATION_MAP[0]);
        return false;
      }
      case 'CharHide': {
        const s = slots.get(t);
        if (s) s.visible = false;
        return false;
      }
      case 'CharAction': {
        pendingAction = { key: t, code: toNum(p[0], 1), times: Math.max(1, toNum(p[5], 1)) };
        return false;
      }
      case 'SpineSet': {
        const model = (t || '').trim();
        const anim = (p[0] || '').trim() || 'idle01';
        if (!model) return false;
        const nonLoop = p[1] === '1'; // game: loop = (Parameter2 !== '1')
        const speed = Math.max(0.1, toNum(p[2], 1) || 1);
        const rel = deps.cgModelRel(model);
        if (nonLoop) {
          introByModel.set(model, anim);
          const anims = deps.knownCgAnims?.(model) || [];
          const fallbackIdle = anims.find(a => a.startsWith('idle')) || 'idle01';
          if (!cg || cg.key !== model) {
            cg = { key: model, skel: rel.skel, atlas: rel.atlas, anim: fallbackIdle, intro: anim, speed };
          } else {
            // Only attach intro on the next loop snapshot; keep current idle running meanwhile.
            cg.speed = speed;
          }
          return false;
        }
        cg = {
          key: model, skel: rel.skel, atlas: rel.atlas,
          anim, intro: introByModel.get(model) || null, speed,
        };
        introByModel.delete(model);
        return false;
      }
      case 'SpineHide':
        cg = null;
        introByModel.clear();
        return false;
      case 'BgmSet': {
        const channel = (t || p[0] || 'BGM').trim();
        const track = (p[0] || '').trim();
        if (channel && track) {
          const volRaw = toNum(p[2], 100);
          bgm.set(channel, {
            channel,
            file: `media/audio/music/${track}.mp3`,
            loop: p[1] !== '0' && toNum(p[1], 1) === 1,
            volume: Math.max(0, Math.min(1, volRaw / 100)),
          });
        }
        return false;
      }
      case 'BgmStop': {
        const channel = (t || p[0] || '').trim();
        if (channel) bgm.delete(channel);
        return false;
      }
      case 'SeSet': {
        const se = (p[0] || '').trim();
        if (se) pendingSe.push(`media/audio/sound/${se}.wav`);
        return false;
      }
      case 'Delay':
        pendingDelay += Math.max(0, Math.min(5000, toNum(p[0], 0)));
        return false;
      case 'Dialog': {
        const raw = p[1] || '';
        const parsed = parseFaceTag(raw);
        const voiceId = (p[2] || '').trim();
        const voiceFile = voiceId && voiceId !== '0' && voiceId.includes('_')
          ? `media/audio/voice/${voiceId.slice(0, voiceId.indexOf('_'))}/${voiceId}.wav`
          : '';
        // Resolve speaker slot: exact orderTarget match first, then matching slot name.
        let speakerKey = '';
        if (t && t !== 'player' && slots.has(t)) speakerKey = t;
        else if (t && t !== 'player') {
          for (const s of slots.values()) {
            if (s.name === t && s.visible) { speakerKey = s.key; break; }
          }
        }
        if (parsed.face !== null) {
          const faceName = FACE_ANIMATION_MAP[parsed.face] || 'Normal';
          if (speakerKey) slotFaces.set(speakerKey, faceName);
          else if (t && t !== 'player') {
            // Apply to slot matching the face-bearing role name even if orderTarget differs
            for (const s of slots.values()) {
              if ((s.key === t || s.name === t) && s.visible) { slotFaces.set(s.key, faceName); break; }
            }
          }
        }
        const speakerName = (p[0] || '').trim() || (speakerKey ? slots.get(speakerKey)!.name : '') || (t && t !== 'player' ? t : '');
        snapshot(g, 'dialog', {
          speakerKey: speakerKey || undefined,
          speaker: speakerName || '',
          text: parsed.text,
          voiceFile,
        });
        return false;
      }
      case 'ShowSectionName':
        snapshot(g, 'chapter', { text: (p[0] || '').trim(), speaker: '' });
        return false;
      default:
        return false;
    }
  }

  function runGroup(g: number, lastStepBeforeEntry: number): void {
    if (groupStartStep.has(g) || visiting.has(g)) return;
    const list = byGroup.get(g);
    if (!list || !list.length) return;
    groupStartStep.set(g, steps.length);
    visiting.add(g);
    let lastStepIdx = lastStepBeforeEntry;
    let terminated = false;

    for (const c of list) {
      if (c.orderType === 'End') {
        const targetStep = lastStepIdx >= 0 ? steps[lastStepIdx] : snapshot(g, 'chapter', { text: '' });
        targetStep.end = true;
        targetStep.next = null;
        terminated = true;
        break;
      }
      if (c.orderType === 'SkipTo') {
        const tg = toNum(c.params[0], 0);
        const targetStep = lastStepIdx >= 0 ? steps[lastStepIdx] : null;
        if (targetStep) pendingGroupJumps.push({ stepIdx: lastStepIdx, group: tg });
        else if (lastStepBeforeEntry < 0) {
          const st = snapshot(g, 'chapter', { text: '', next: null });
          pendingGroupJumps.push({ stepIdx: st.idx, group: tg });
        }
        // Ensure target group gets compiled even when it comes after this branch
        runGroup(tg, lastStepIdx);
        terminated = true;
        break;
      }
      if (c.orderType === 'StoryBranch') {
        const targets = splitMultiDelim(c.orderTarget);
        const r = toNum(c.params[0], 0);
        let labels = splitMultiDelim(c.params[1]);
        if (labels.length < r && r > 1) {
          labels = [];
          for (let k = 1; k <= 5; k++) {
            const v = (c.params[k] || '').trim();
            if (v) labels.push(v);
          }
        }
        const finalLabels = (r > 0 ? labels.slice(0, r) : labels);
        const optionDefs = finalLabels.map((label, i) => ({
          label,
          group: toNum(targets[i], 0),
          target: null as number | null,
        }));
        const branchStep = snapshot(g, 'branch', { options: optionDefs, text: '' });
        lastStepIdx = branchStep.idx;
        const branchState = captureState();
        for (const opt of optionDefs) {
          restoreState(branchState);
          if (opt.group > 0 && !groupStartStep.has(opt.group) && !visiting.has(opt.group)) {
            runGroup(opt.group, branchStep.idx);
          }
        }
        restoreState(branchState);
        // Resolve options now (groupStartStep populated if new; existing group also in map)
        for (const opt of optionDefs) {
          opt.target = groupStartStep.get(opt.group) ?? null;
        }
        terminated = true;
        break;
      }
      applyCommand(g, c);
      if (c.orderType === 'Dialog' || c.orderType === 'ShowSectionName') lastStepIdx = steps.length - 1;
    }

    if (!terminated) {
      // PerformEngine: running past end of a group's command list finishes the section.
      if (lastStepIdx >= 0) {
        steps[lastStepIdx].end = true;
        steps[lastStepIdx].next = null;
      }
    }
    visiting.delete(g);
  }

  runGroup(initialGroup, -1);
  // Compile any groups not yet visited that are referenced via jumps (defensive).
  for (const j of pendingGroupJumps) {
    if (!groupStartStep.has(j.group) && byGroup.has(j.group)) runGroup(j.group, j.stepIdx);
  }
  for (const j of pendingGroupJumps) {
    const start = groupStartStep.get(j.group);
    if (start !== undefined && steps[j.stepIdx]) {
      steps[j.stepIdx].next = start;
      if (steps[j.stepIdx].next === steps[j.stepIdx].idx) steps[j.stepIdx].next = null;
    }
  }

  let dialogueCount = 0, voiceTotal = 0;
  for (const s of steps) {
    if (s.kind === 'dialog') {
      dialogueCount++;
      if (s.voiceFile) voiceTotal++;
    }
  }
  return { scriptName, steps, dialogueCount, voiceTotal };
}
