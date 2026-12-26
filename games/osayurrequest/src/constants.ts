export const GAME_ID = 'osayurrequest';
export const CDN_BASE = 'https://cdn-re18.game.alesgames.com/';
export const ORIGIN_BASE = 'https://osawari-re18.game.alesgames.com/';

export const RESOLVE_KINDS = ['spine', 'figure', 'bg', 'cg', 'video', 'voice', 'bgm', 'se', 'icon'] as const;
export type ResolveKind = typeof RESOLVE_KINDS[number];

export const SCOPES = ['all', 'portraits', 'motions', 'cg', 'stories', 'voices'] as const;

// Low-key-safe story id -> file mapping (matches app/initialize.ts allowlist).
export function storyFileName(id: string): string {
  const safe = id.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return `${safe}.json`;
}
