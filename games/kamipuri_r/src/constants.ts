export const GAME_ID = 'kamipuri_r';
export const GAME_NAME = '神刀戦姫R';
export const GAME_LABEL = '神刀戦姫R';
export const RESOURCE_BASE = 'https://tcd3-master-front.tencross.site/res/';
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

export const RESOLVE_KINDS = ['portrait', 'image', 'video', 'audio', 'icon'] as const;
export type ResolveKind = typeof RESOLVE_KINDS[number];

export const SCOPES: Record<string, { label: string }> = {
  all: { label: '全部资源' },
  portraits: { label: '立绘' },
  cg: { label: '静态 CG' },
  motions: { label: '动态 CG' },
  voices: { label: '剧情语音' },
  stories: { label: '剧情脚本' },
};

export function collectionScope(input: unknown): string {
  const s = String(input || 'all').trim().toLowerCase();
  const alias: Record<string, string> = {
    portrait: 'portraits',
    cg: 'cg',
    staticcg: 'cg',
    motion: 'motions',
    dynamiccg: 'motions',
    video: 'motions',
    voice: 'voices',
    story: 'stories',
  };
  const key = alias[s] || s;
  if (!Object.prototype.hasOwnProperty.call(SCOPES, key)) {
    throw new Error(`不支持的收集范围：${s}`);
  }
  return key;
}

/** Build an encoded public CDN URL from a path relative to res/. */
export function resUrl(relPath: string): string {
  const clean = String(relPath || '').replace(/^\/+/, '').split('/').map(s => encodeURIComponent(s)).join('/');
  return RESOURCE_BASE + clean;
}
