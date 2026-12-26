export const GAME_ID = 'seicone';
export const GAME_NAME = '性感コネクト〜囚われの星乙女たち〜';

export const ORIGIN = 'https://ttg-cdn.ingame.jp';
export const RESOURCE_BASE = 'https://ttg-cdn.ingame.jp/resource';
export const THIRD_HOST = 'https://isekai-x-cdn.ingame.jp';

// Local SOCKS5 proxy used as fallback/accelerator when direct CDN fetch fails.
export const DEFAULT_SOCKS5 = 'socks5h://127.0.0.1:1080';

export const RESOLVE_KINDS = ['image', 'audio', 'model', 'video'] as const;

export const RARITIES = [
  { id: 'cai', label: '彩' },
  { id: 'jin', label: '金' },
  { id: 'hong', label: '红' },
  { id: 'cheng', label: '橙' },
  { id: 'zi', label: '紫' },
];

export const PINZHI_TO_RARITY: Record<string, string> = {
  lhpz_cai: 'cai',
  lhpz_jin: 'jin',
  lhpz_hong: 'hong',
  lhpz_cheng: 'cheng',
  lhpz_zi: 'zi',
};

export const RARITY_LABELS: Record<string, string> = {
  cai: '彩', jin: '金', hong: '红', cheng: '橙', zi: '紫',
};

export const BGM_TRACKS = [
  { id: 'bgm_zc', label: '通常 BGM（bgm_zc）' },
  { id: 'bgm01', label: 'イベント・剧情 BGM（bgm01）' },
  { id: 'bgm_gj', label: '戦闘 BGM（bgm_gj）' },
  { id: 'bgm_gj1', label: '戦闘 BGM 2（bgm_gj1）' },
  { id: 'bgm_battle', label: 'ボス戦 BGM（bgm_battle）' },
  { id: 'bgm_zhaocha', label: '召喚 BGM（bgm_zhaocha）' },
  { id: 'bgm_dadishu', label: '大祓 BGM（bgm_dadishu）' },
  { id: 'bgm_kongdaotaowang', label: '空島逃亡 BGM' },
  { id: 'yjws_bgm', label: '異界危機 BGM（yjws_bgm）' },
];

export const SCOPE_KEYS = ['all', 'portraits', 'motions', 'cg', 'stories', 'voices'] as const;
export type ScopeKey = (typeof SCOPE_KEYS)[number];

export function collectionScope(raw: string): ScopeKey {
  const value = String(raw || 'all').toLowerCase();
  if (value === 'ui' || value === 'story-ui' || value === 'catalog') return 'all';
  if ((SCOPE_KEYS as readonly string[]).includes(value)) return value as ScopeKey;
  throw new Error(`不支持的下载范围：${raw}`);
}
