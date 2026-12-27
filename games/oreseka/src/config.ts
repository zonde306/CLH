import path from 'node:path';

export const GAME_ID = 'oreseka';
export const GAME_NAME = 'OreSeka';
export const GAME_LABEL = '俺が世界で唯一の鍛冶師になった？';
export const DEFAULT_CDN_BASE = 'https://ntr-resource-prod-jp.astra-futura.com/WebGL';
export const DEFAULT_MAINTENANCE_URL =
  'https://ntr-game-server.astra-futura.com/ntr-gateway/info/maintenance_info?type=1&version=1.2.0&resourceType=17';
export const DEFAULT_RESOURCE_VERSION = 10131;

export function gameRoot(): string {
  return path.resolve(__dirname, '..');
}

export function libraryDir(root: string): string {
  return path.join(root, 'library');
}

export function unityScriptPath(): string {
  return path.join(gameRoot(), 'python', 'unity_export.py');
}

export function cdnBase(): string {
  return (process.env.ORESEKA_CDN_BASE || DEFAULT_CDN_BASE).replace(/\/+$/, '');
}

export function defaultProxy(): string | null {
  return process.env.ORESEKA_PROXY || null;
}

export function mapsPath(root: string): string {
  return path.join(root, 'metadata', 'oreseka-maps.json');
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'oreseka-status.json');
}

export function discoveryStatusPath(root: string): string {
  return path.join(root, 'state', 'oreseka-discovery.json');
}

export const SCOPES = {
  all: { label: '全部资源' },
  portraits: { label: '动态立绘' },
  cg: { label: '静态图集' },
  motions: { label: 'R18 动态 CG' },
  stories: { label: '剧情文本' },
  voices: { label: '角色语音' },
} as const;

export type CanonicalScope = keyof typeof SCOPES;
