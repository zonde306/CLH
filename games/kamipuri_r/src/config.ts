export const GAME_ID = 'kamipuri_r';
export const GAME_NAME = '神刀戦姫R';

export const CDN_ORIGIN = 'https://tcd3-master-front.tencross.site';
export const RESOURCE_BASE = `${CDN_ORIGIN}/res/`;
export const API_BASE = 'https://tcd3-master-server-r.tencross.site/';

export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

export const RESOLVE_KINDS = ['image', 'audio', 'video', 'portrait', 'icon'] as const;
export type ResolveKind = (typeof RESOLVE_KINDS)[number];

export const SCOPE_KEYS = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'] as const;
export type ScopeKey = (typeof SCOPE_KEYS)[number];

export function collectionScope(raw: string): ScopeKey {
  const value = String(raw || 'all').toLowerCase();
  if (value === 'ui' || value === 'story-ui' || value === 'catalog' || value === 'story_ui') return 'all';
  if (value === 'bgm' || value === 'se') return 'voices';
  if ((SCOPE_KEYS as readonly string[]).includes(value)) return value as ScopeKey;
  throw new Error(`不支持的下载范围：${raw}`);
}
