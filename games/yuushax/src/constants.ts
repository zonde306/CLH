export const GAME_ID = 'yuushax';
export const GAME_NAME = '勇者なんてお断り！';

export const ORIGIN = 'https://isekai.ingame.jp';
export const RESOURCE_BASE = 'https://isekai.ingame.jp/resource/crc_res_sp';
export const MANIFEST_URL = 'https://isekai.ingame.jp/manifest.json';

// Local SOCKS5 proxy used to accelerate cross-border CDN downloads. Falls back
// to host moduleFetch when the local proxy is unavailable.
export const DEFAULT_SOCKS5 = 'socks5h://127.0.0.1:1080';

export const RESOLVE_KINDS = ['image', 'audio', 'model'] as const;

export const RARITIES = [
  { id: 'cai', label: '彩' },
  { id: 'hong', label: '红' },
  { id: 'jin', label: '金' },
  { id: 'cheng', label: '橙' },
  { id: 'zi', label: '紫' },
];

export const PINZHI_TO_RARITY: Record<string, string> = {
  lhpz_cai: 'cai',
  lhpz_hong: 'hong',
  lhpz_jin: 'jin',
  lhpz_cheng: 'cheng',
  lhpz_zi: 'zi',
};

export const QUALITY_TO_RARITY: Record<number, string> = {
  7: 'cai', 6: 'hong', 5: 'jin', 4: 'cheng', 3: 'zi',
};

export const BGM_TRACKS = [
  { id: 'bgm_zc', label: '通常 BGM（bgm_zc）' },
  { id: 'bgm_gj', label: '戦闘 BGM（bgm_gj）' },
  { id: 'bgm_battle', label: 'ボス戦 BGM（bgm_battle）' },
  { id: 'bgm01', label: 'イベント BGM（bgm01）' },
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
