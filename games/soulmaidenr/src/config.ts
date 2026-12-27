import path from 'node:path';

export const GAME_ID = 'soulmaidenr';
export const CDN_ORIGIN = 'https://h.cgg4game.com';
export const CDN_HOST = 'h.cgg4game.com';
export const BUNDLE_PATH_PREFIX = '/games/soulrdmm/StreamingAssets/Bundles/';
export const VERSIONS_URL = BUNDLE_PATH_PREFIX + 'versions1797833478717.json';
export const EDGE_IPS = ['128.1.157.37', '128.1.157.42', '128.1.157.38', '128.1.157.39', '128.1.157.40', '128.1.157.41'];
export const DEFAULT_PROXY = process.env.SOULMAIDEN_PROXY || 'http://127.0.0.1:11080';

export const SCOPES = {
  all: { label: '全部资源' },
  portraits: { label: '立绘与卡面' },
  motions: { label: 'R18 动态模型' },
  cg: { label: '静态 CG' },
  stories: { label: '剧情（已内置）' },
  voices: { label: '角色语音' },
} as const;
export type CanonicalScope = keyof typeof SCOPES;

export function gameRoot(): string {
  return path.resolve(__dirname, '..');
}
export function libraryDir(root: string): string {
  return path.join(root, 'library');
}
export function unityScriptPath(): string {
  return path.join(gameRoot(), 'python', 'unity_export.py');
}
export function statusPath(root: string): string {
  return path.join(root, 'state', 'soulmaidenr-status.json');
}
export function mapsPath(root: string): string {
  return path.join(root, 'metadata', 'soulmaidenr-maps.json');
}
export function catalogMetaPath(root: string): string {
  return path.join(root, 'metadata', 'catalog.json');
}
export function csvCacheDir(root: string): string {
  return path.join(root, 'cache', 'csvs');
}
