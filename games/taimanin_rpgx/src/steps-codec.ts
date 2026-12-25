/**
 * Compact JSON storage: steps encoded as tuples so a full game seed stays well under
 * initializeGameData's 128MB decompressed JSON budget. Pure browser-safe module.
 * [0, speaker, text, voice] say | [1, slot, name, pos] actor | [2, slot] out
 * [3, v] bg | [4, v] ev | [5, v] bgm | [6, v] se | [7, on] ui | [8, type, ms] fx
 */
export function encodeSteps(steps: any[]): any[][] {
  const out: any[][] = [];
  for (const s of steps) {
    switch (s.k) {
      case 'say': out.push([0, s.speaker || '', s.text || '', s.voice || '']); break;
      case 'actor': out.push([1, s.slot, s.name, typeof s.pos === 'number' ? s.pos : (s.pos === 'LEFT' ? 1 : s.pos === 'RIGHT' ? 2 : 0)]); break;
      case 'out': out.push([2, s.slot]); break;
      case 'bg': out.push([3, s.v]); break;
      case 'ev': out.push([4, s.v]); break;
      case 'bgm': out.push([5, s.v]); break;
      case 'se': out.push([6, s.v]); break;
      case 'ui': out.push([7, s.on]); break;
      case 'fx': out.push([8, s.type, s.ms || '']); break;
    }
  }
  return out;
}

const K_NAMES: Record<number, string> = { 0: 'say', 1: 'actor', 2: 'out', 3: 'bg', 4: 'ev', 5: 'bgm', 6: 'se', 7: 'ui', 8: 'fx' };
const POS_NAMES = ['CENTER', 'LEFT', 'RIGHT'];

export function decodeSteps(encoded: any[]): any[] {
  const out: any[] = [];
  for (const row of encoded || []) {
    if (!Array.isArray(row)) continue;
    const k = K_NAMES[row[0]];
    if (!k) continue;
    if (k === 'say') out.push({ k: 'say', speaker: row[1] || '', text: row[2] || '', voice: row[3] || '' });
    else if (k === 'actor') out.push({ k: 'actor', slot: row[1], name: row[2], pos: POS_NAMES[row[3]] || 'CENTER' });
    else if (k === 'out') out.push({ k: 'out', slot: row[1] });
    else if (k === 'bg' || k === 'ev' || k === 'bgm' || k === 'se') out.push({ k, v: row[1] || '' });
    else if (k === 'ui') out.push({ k: 'ui', on: row[1] ? 1 : 0 });
    else if (k === 'fx') out.push({ k: 'fx', type: row[1], ms: row[2] || '' });
  }
  return out;
}
