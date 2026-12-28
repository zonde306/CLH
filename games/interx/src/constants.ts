export const GAME_ID = 'interx';
export const GAME_NAME = '丞相开战了';

// Laya resource base for the DMM (JP) build: LoadingComponent.resourceSrc in main.min.js.
export const ORIGIN = 'https://interfracta-cdn.ingame.jp';
export const RESOURCE_BASE = 'https://interfracta-cdn.ingame.jp/jjzhjH5/v2/resource';

// Video SDK (HLS) endpoints.
export const GET_SDK_URL = 'https://jcbgame.com/api/Sdkinfogm/getSdk';
export const SDK_GAME_ID = 'ingameRPG5854320088';
export const HLS_BUNDLE_ID = 'jiaojie_new';

// Local SOCKS5 proxy used as fallback/accelerator when direct CDN fetch fails.
export const DEFAULT_SOCKS5 = 'socks5h://127.0.0.1:1080';

export const RESOLVE_KINDS = ['image', 'audio', 'model', 'video'] as const;

export const RARITIES = [
  { id: 'cai', label: '彩' },
  { id: 'hong', label: '红' },
  { id: 'cheng', label: '橙' },
  { id: 'zi', label: '紫' },
  { id: 'lan', label: '蓝' },
];

export const QUALITY_TO_RARITY: Record<string, string> = {
  '9': 'cai',
  '5': 'hong',
  '4': 'cheng',
  '3': 'zi',
  '2': 'lan',
};

export const RARITY_LABELS: Record<string, string> = {
  cai: '彩', hong: '红', cheng: '橙', zi: '紫', lan: '蓝',
};

export const BGM_TRACKS = Array.from({ length: 9 }, (_, i) => ({
  id: `snd${i}`,
  label: `BGM ${i}（snd${i}）`,
}));

export const SCOPE_KEYS = ['all', 'portraits', 'motions', 'cg', 'stories', 'voices'] as const;
export type ScopeKey = (typeof SCOPE_KEYS)[number];

export function collectionScope(raw: string): ScopeKey {
  const value = String(raw || 'all').toLowerCase();
  if (value === 'ui' || value === 'story-ui' || value === 'catalog') return 'all';
  if ((SCOPE_KEYS as readonly string[]).includes(value)) return value as ScopeKey;
  throw new Error(`不支持的下载范围：${raw}`);
}
