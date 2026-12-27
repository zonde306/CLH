import path from 'node:path';

export const GAME_ID = 'agentx';
export const GAME_LABEL = 'エージェントX';
export const DEFAULT_CDN_BASE = 'https://d22ykrhmyy3ft0.cloudfront.net/';

export const VERSION_LOGICAL = 'version.json';
export const CORE_LOGICAL = 'core';
export const AVG_LOGICAL = 'avg/0';
export const LANG_LOGICAL = 'lang/0';

export function cdnBase(): string {
  return (process.env.AGENTX_CDN_BASE || DEFAULT_CDN_BASE).replace(/\/+$/, '') + '/';
}

export function webglBase(): string {
  return `${cdnBase()}axassetDMM/WebGL/`;
}

export function versionUrl(): string {
  return `${webglBase()}${VERSION_LOGICAL}`;
}

export function masterDataUrl(): string {
  return `${cdnBase()}axassetDMM/master-data.bytes`;
}

export function bundleUrl(logicalName: string, hash?: string): string {
  const clean = logicalName.replace(/^\/+/, '');
  return `${webglBase()}${encodeURI(clean)}${hash ? `?abh=${encodeURIComponent(hash)}` : ''}`;
}

/** CDN is directly reachable without proxy from CN; set AGENTX_PROXY to force a proxy. */
export function defaultProxy(): string | null {
  const explicit = process.env.AGENTX_PROXY;
  if (explicit !== undefined) return explicit || null;
  return null;
}

export function scriptDir(): string {
  return path.resolve(__dirname, '../python');
}

export function unityScriptPath(): string {
  return path.join(scriptDir(), 'unity_export.py');
}
