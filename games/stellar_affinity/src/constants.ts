export const GAME_ID = 'stellar_affinity';
export const GAME_NAME = '星欲コネクト';
export const CDN_BASE = 'https://patch.erolabs.h2.himefun.com/NEWSYSTEM/WebGL/';

export const RESOLVE_KINDS = [
  'spine', 'npc', 'cg', 'bg', 'icon', 'thumb', 'voice', 'se', 'bgm', 'video',
] as const;

export const SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories', 'catalog'] as const;

export function collectionScope(value: unknown): string {
  const s = String(value || 'all');
  if (!(SCOPES as readonly string[]).includes(s)) throw new Error(`不支持收集范围：${s}`);
  return s;
}

export function isSafeToken(value: string): boolean {
  return /^[A-Za-z0-9_]{1,96}$/.test(value);
}

/** Portrait id e.g. h00001 -> skeleton bundle data/h00001_skeletondata.ab */
export function spineBundlePath(spineId: string): string {
  return `data/${spineId}_skeletondata.ab`;
}

/** CG or background name -> ui/cg_<name>.ab */
export function cgBundlePath(name: string, cgMap?: Record<string, string>): string {
  const mapped = cgMap?.[name];
  if (mapped) return mapped.includes('/') ? mapped : `ui/${mapped}`;
  return `ui/cg_${name}.ab`;
}

/** Icon/thumbnail id i80001 -> ui/icon_item_i80.ab */
export function iconBundlePath(iconId: string): string {
  const group = iconId.slice(1, 3);
  return `ui/icon_item_i${group}.ab`;
}

export function npcBundlePath(id: string): string {
  return `data/${id}.ab`;
}

export function bgmUrl(bgm: string): string {
  return `${CDN_BASE}bgm/${bgm}.mp3`;
}

export function videoUrl(name: string): string {
  return `${CDN_BASE}video/${name}.mp4`;
}
