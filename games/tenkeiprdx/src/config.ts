export const CDN_BASE =
  'https://cdne-paripari-prod.tenkei-paradox.com/production/production0-864dc0b0-6f1a-4aaa-bb36-703600ea7966';

/** SAS-signed master data URLs (live master valid until 2027-08-17, offline master until 2027-12-03). */
export const MASTER_LIVE_URL =
  'https://cdne-paripari-prod.tenkei-paradox.com/master-data/production/masterdata_1786967983_1787688000_1.bin?sv=2021-10-04&se=2027-08-17T21%3A05%3A12Z&sr=b&sp=r&sig=PMrkK5zoAhQxj8l0DIqVH0o%2FLwjTU2XMXCHOG5dytts%3D';
export const MASTER_OFFLINE_URL =
  'https://cdne-paripari-prod.tenkei-paradox.com/master-data/production/offline/masterdata_o_1787716800_1794379172.bin?sv=2025-07-05&spr=https&st=2026-12-02T04%3A19%3A34Z&se=2027-12-03T04%3A19%3A00Z&sr=b&sp=r&sig=mU908igbu%2F7XQ0lf8TvdehBqaAgcPePwAEQmfwVEviA%3D';

/** Nine Addressables content catalog basenames published under Assets/WebGL/. */
export const CATALOG_NAMES = [
  'base',
  'vfx',
  'assets',
  '3dModels',
  'pp_sounds',
  'pp_ui',
  'pp_sounds_data1',
  'pp_assets_data1',
  'pp_sounds_data2',
] as const;

export function catalogUrl(name: string): string {
  return `${CDN_BASE}/Assets/WebGL/${encodeURIComponent(name)}_catalog.json`;
}

export function bundleUrl(rel: string): string {
  return `${CDN_BASE}/Assets/WebGL/${String(rel).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`;
}

export const SPINE_BASE_ANIMS = ['idle_normal', 'idle_joy', 'idle_sad', 'idle_angry', 'idle_surprise', 'idle_unique', 'idle_shy'] as const;

export const VOICE_SITUATION: Record<number, string> = {
  1: '自己紹介',
  2: 'バトル開始',
  3: 'ボス戦開始',
  4: '通常攻撃',
  5: 'スキル攻撃',
  6: '必殺技',
  7: 'とどめ',
  8: '被ダメージ',
  9: '戦闘不能',
  10: '状態異常',
  11: '勝利',
  12: '宝箱を開ける',
  13: '10ターン経過',
  14: '作戦変更',
  15: '強化',
  16: 'ランクアップ',
  17: '編成変更',
  18: '特技習得',
  19: '会話1',
  20: '会話2',
  21: '会話3',
  22: 'タップ',
  23: '放置',
  24: '誕生日',
  25: 'バレンタイン',
  26: 'ホワイトデー',
  27: 'お正月',
  28: 'クリスマス',
  29: 'タイトル',
  30: 'プレイヤー誕生日',
  31: 'ログインボーナス',
};

/** Side stories in live tag 18 use these types (main=1, side=25 / extra=24). */
export const QUEST_MAIN_TYPES = new Set([1, 24, 25]);
