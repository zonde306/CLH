/** Compact story step tuples stored in library/stories/<id>.json. */

export type StoryStep =
  | { k: 'say'; speaker: string; text: string; voice: string }
  | { k: 'actor'; slot: number; unit: string; kind: 'sp' | 'hs' | 'ac'; x: number; face: string }
  | { k: 'out'; slot: number }
  | { k: 'bg'; v: string }
  | { k: 'ev'; v: string }
  | { k: 'bgm'; v: string }
  | { k: 'se'; v: string }
  | { k: 'ui'; on: boolean }
  | { k: 'fx'; type: string; ms: number }
  | { k: 'movie'; v: string }
  | { k: 'mspeed'; v: number }
  | { k: 'blackout'; v: number };

export function encodeStep(s: StoryStep): any[] {
  switch (s.k) {
    case 'say': return [0, s.speaker || '', s.text || '', s.voice || ''];
    case 'actor': return [1, s.slot, s.unit, s.kind, Math.round(s.x * 10) / 10, s.face || ''];
    case 'out': return [2, s.slot];
    case 'bg': return [3, s.v || ''];
    case 'ev': return [4, s.v || ''];
    case 'bgm': return [5, s.v || ''];
    case 'se': return [6, s.v || ''];
    case 'ui': return [7, s.on ? 1 : 0];
    case 'fx': return [8, s.type, s.ms | 0];
    case 'movie': return [10, s.v || ''];
    case 'mspeed': return [12, s.v || 1];
    case 'blackout': return [13, Math.max(0, Math.min(1, s.v))];
  }
}

export function decodeStorySteps(list: any[]): StoryStep[] { return (Array.isArray(list) ? list : []).map(decodeStep); }

export function decodeStep(t: any[]): StoryStep {
  switch (t[0]) {
    case 0: return { k: 'say', speaker: String(t[1] || ''), text: String(t[2] || ''), voice: String(t[3] || '') };
    case 1: return { k: 'actor', slot: Number(t[1]), unit: String(t[2] || ''), kind: (t[3] as any) || 'sp', x: Number(t[4] ?? 50), face: String(t[5] || '') };
    case 2: return { k: 'out', slot: Number(t[1]) };
    case 3: return { k: 'bg', v: String(t[1] || '') };
    case 4: return { k: 'ev', v: String(t[1] || '') };
    case 5: return { k: 'bgm', v: String(t[1] || '') };
    case 6: return { k: 'se', v: String(t[1] || '') };
    case 7: return { k: 'ui', on: !!t[1] };
    case 8: return { k: 'fx', type: String(t[1] || ''), ms: Number(t[2] || 400) };
    case 10: return { k: 'movie', v: String(t[1] || '') };
    case 12: return { k: 'mspeed', v: Number(t[1] || 1) };
    case 13: return { k: 'blackout', v: Number(t[1] || 0) };
    default: return { k: 'fx', type: 'noop', ms: 0 };
  }
}
