import path from 'node:path';
import crypto from 'node:crypto';

export const GAME_ID = 'zonenova';
export const GAME_LABEL = 'ゾーンノヴァ';
export const DEFAULT_CDN_BASE = 'https://d23odp11837l0m.cloudfront.net/amgameassetDMM/Prod/';
export const DEFAULT_CONFIG_URL = 'https://zonenova.future-step.net:12000/ServerConfig/GetConfig?appVersion=1.06&customAppIdentifier=DMM_WEBGL_RELEASE';

export const BUNDLE_MAP_LOGICAL_NAMES = [
  'avgres/voabundle',
  'avgres/bgimageibundle',
  'avgres/bgmabundle',
  'avgres/sfxabundle',
  'ui/icon/characteribundle',
] as const;

export function cdnBase(): string {
  return (process.env.ZONENOVA_CDN_BASE || DEFAULT_CDN_BASE).replace(/\/+$/, '') + '/';
}

export function defaultProxy(): string | null {
  return process.env.ZONENOVA_PROXY
    || process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.ALL_PROXY || process.env.all_proxy
    || 'socks5://127.0.0.1:1080';
}

/** URL hash used by AssetBundlesLoader: uppercase MD5 of 'WebGL' + logical bundle name. */
export function bundleHashName(logicalName: string): string {
  return crypto.createHash('md5').update('WebGL' + logicalName, 'utf8').digest('hex').toUpperCase();
}

export function bundleUrl(logicalName: string, base = cdnBase()): string {
  return `${base}AssetBundles/WebGL/${bundleHashName(logicalName)}.ab`;
}

export function masterDataUrl(base = cdnBase()): string {
  return `${base}master-data.bytes`;
}

export function portraitLogical(charId: number | string): string {
  return `prefab/characterspine/portrait/${charId}`;
}

export function cgSpineLogical(charId: number | string, cgIndex: number | string): string {
  return `prefab/characterspine/cg/${cgIndex}/${charId}`;
}

export function scriptDir(): string {
  return path.resolve(__dirname, '../python');
}

export function unityScriptPath(): string {
  return path.join(scriptDir(), 'unity_export.py');
}
