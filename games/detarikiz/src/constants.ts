export const GAME_ID = 'detarikiz';
export const CDN_BASE = 'https://detarikiz.cdn.dmmgames.com/assets2022/WebGL/';

/** Official asset path -> CDN bundle path rule (all lowercase, '/' -> '_' after last slash, dir prefix kept). */
export function assetRel(logical: string): string {
  let p = String(logical || '').trim().replace(/^\/+/, '').toLowerCase();
  if (!p || p.includes('..')) throw new Error('非法的资源路径。');
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(0, i + 1) + p.replace(/\//g, '_') : p;
}

export const RESOLVE_KINDS = ['portrait', 'icon', 'voice', 'bgm', 'se', 'bg'] as const;
export type ResolveKind = (typeof RESOLVE_KINDS)[number];

export const MORPH_NAMES = [
  'all_normal', 'eyebrow_angry', 'eyebrow_sad', 'eyebrow_surprised', 'eyebrow_trouble', 'eyebrow_up', 'eyebrow_down',
  'eye_squint', 'eye_blink', 'eye_dull', 'eye_smile', 'eye_trouble', 'eye_surprised', 'eye_wink_l', 'eye_wink_r',
  'eye_angry', 'mouth_laugh', 'mouth_a', 'mouth_i', 'mouth_o', 'mouth_tongue', 'mouth_surprised', 'mouth_triangle',
  'mouth_smile', 'mouth_angry', 'mouth_u',
];

export function safeSegment(v: string): string {
  const s = String(v || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
  if (!s || s === '.' || s === '..' || s.includes('..')) throw new Error('非法的文件名。');
  return s;
}
