export const GAME_ID = 'renkakouki';
export const GAME_NAME = '恋華煌姫';
export const GAME_TITLE = '恋華煌姫（DMM / renkakouki_759362）';

export const CDN_BASE = 'https://shiyuu-cdn.ingame.jp/qxClient/H5/WebGL';
export const DEFAULT_SOCKS5 = process.env.RENKAKOUKI_SOCKS5 || process.env.SOCKS5_PROXY || 'socks5://127.0.0.1:1080';

export function defaultPackageUrls(version: string) {
  return {
    versionUrl: `${CDN_BASE}/DefaultPackage/DefaultPackage.version`,
    manifestUrl: `${CDN_BASE}/DefaultPackage/1.1.0/DefaultPackage_${version}.bytes`,
    bundleUrl: (hash: string) => `${CDN_BASE}/DefaultPackage/1.1.0/${hash}.bundle`,
  };
}

export function defaultRawPackageUrls(version: string) {
  return {
    versionUrl: `${CDN_BASE}/RawPackage/RawPackage.version`,
    manifestUrl: `${CDN_BASE}/RawPackage/1.1.0/RawPackage_${version}.bytes`,
    videoUrl: (hash: string) => `${CDN_BASE}/RawPackage/${hash}.mp4`,
  };
}

export const TABLE_ASSETS = {
  staticData2: 'Assets/GameData/Data/Debug/Data/static_data2.bytes',
  jpLang: 'Assets/GameData/Data/Debug/Lang/jp_lang.bytes',
} as const;

export const BGM_TRACKS: Array<{ key: string; fileName: string; label: string }> = [
  { key: 'bgm:Map', fileName: 'Map.mp3', label: 'メインテーマ（Map）' },
  { key: 'bgm:Interior', fileName: 'Interior.mp3', label: '城内日常（Interior）' },
  { key: 'bgm:Map_Center', fileName: 'Map_Center.mp3', label: '王城（Map_Center）' },
  { key: 'bgm:Map_Resource', fileName: 'Map_Resource.mp3', label: '資源採集（Map_Resource）' },
  { key: 'bgm:Battle', fileName: 'Battle.mp3', label: '戦闘（Battle）' },
  { key: 'bgm:Map_Battle', fileName: 'Map_Battle.mp3', label: '野外戦闘（Map_Battle）' },
  { key: 'bgm:Territory_Battle', fileName: 'Territory_Battle.mp3', label: '領土戦（Territory_Battle）' },
  { key: 'bgm:CreateRole', fileName: 'CreateRole.mp3', label: 'キャラクター作成（CreateRole）' },
  { key: 'bgm:Train', fileName: 'Train.mp3', label: '訓練（Train）' },
  { key: 'bgm:Alliance', fileName: 'Alliance.mp3', label: '同盟（Alliance）' },
  { key: 'bgm:Tech', fileName: 'Tech.mp3', label: '技術研究（Tech）' },
  { key: 'bgm:Forge', fileName: 'Forge.mp3', label: '鍛冶（Forge）' },
  { key: 'bgm:Conscription', fileName: 'Conscription.mp3', label: '徴兵（Conscription）' },
  { key: 'bgm:Battle_Win', fileName: 'Battle_Win.mp3', label: '勝利（Battle_Win）' },
];

export const RARITIES = [
  { id: 'q5', label: '★5' },
  { id: 'q4', label: '★4' },
  { id: 'q3', label: '★3' },
  { id: 'q2', label: '★2' },
  { id: 'q1', label: '★1' },
];

export const RESOLVE_KINDS = ['image', 'audio', 'video'] as const;

export const QUEUE_SCOPES = new Set(['all', 'portraits', 'cg', 'voices', 'stories', 'motions', 'catalog']);

export const RESOLVE_CACHE_VERSION = 1;
