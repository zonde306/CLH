import path from 'node:path';

export const GAME_ID = 'conbinibishojor';
export const GAME_NAME = 'コンビ所R';
export const GAME_LABEL = 'コンビ所R（コンビニ少女R）';
export const DEFAULT_CDN_BASE = 'https://mcs18.client-resource.astra-futura.com/WebGL';
export const DEFAULT_CATALOG_URL = `${DEFAULT_CDN_BASE}/catalog_1.3.0.json`;

export function gameRoot(): string {
  return path.resolve(__dirname, '..');
}

export function unityScriptPath(): string {
  return path.join(gameRoot(), 'python', 'unity_export.py');
}

export function cdnBase(): string {
  return (process.env.CONBINI_CDN_BASE || DEFAULT_CDN_BASE).replace(/\/+$/, '');
}

export function mapsPath(root: string): string {
  return path.join(root, 'metadata', 'conbinibishojor-maps.json');
}

export function statusPath(root: string): string {
  return path.join(root, 'state', 'conbinibishojor-status.json');
}

export const SCOPES = {
  all: { label: '全部资源' },
  portraits: { label: '动态立绘' },
  motions: { label: '动态 CG' },
  cg: { label: '静态 CG' },
  stories: { label: '内置剧情' },
  voices: { label: '语音' },
} as const;

export type CanonicalScope = keyof typeof SCOPES;
