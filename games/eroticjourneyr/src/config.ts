import path from 'node:path';
import BUNDLE_VERS from './bundle-vers.json';

export const GAME_ID = 'eroticjourneyr';
export const CDN_BASE = 'https://cdn.xy-game.com/xy/res/jppdol/web_desktopr/';
export const BUNDLE_VERS_MAP: Record<string, string> = { ...(BUNDLE_VERS as Record<string, string>) };

export const BUNDLES = {
  standNormal: '2ced132d1ae1e5eaf349843e2c94029a',
  standH: '36d6ce78c6b4fe55a955bfc09c3cc61c',
  jpTables: 'e371a1722ad343829db7a98e1f7ce0f4',
  storyH: 'bd95bbe4d9cb5c77b5fe78e046bdf45b',
  storyPrologue: 'ae1c658456e34c49b671cd91fb9b63bd',
  images: 'cdfff79bc9b6291a5050e2ed1f56b493',
  voiceMain: '37a212533cd9ae9ea62507c47b998978',
  voiceSub: '73404bd3713254de383eed5f333b1c80',
} as const;

export function metadataDir(root: string): string { return path.join(root, 'metadata'); }
export function cacheDir(root: string): string { return path.join(root, 'metadata', 'cache'); }
export function libraryDir(root: string): string { return path.join(root, 'library'); }
export function indexPath(root: string): string { return path.join(root, 'library', 'index.json'); }
export function catalogPath(root: string): string { return path.join(root, 'metadata', 'catalog.json'); }
export function statusPath(root: string): string { return path.join(root, 'metadata', 'collect-status.json'); }
export function mapsPath(root: string): string { return path.join(root, 'metadata', 'maps.json'); }

export const SCOPES = ['all', 'portraits', 'motions', 'cg', 'stories', 'voices'] as const;
export type CollectScope = typeof SCOPES[number];
