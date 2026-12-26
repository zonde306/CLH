/** 神妖伝 XH2（DMM kke_832756 / snKey mf75 / zoneKey W_XH2_JP）常量配置。纯模块，无 Node 依赖。 */

export const GAME_ID = 'khe';
export const GAME_NAME = '神妖伝 XH2';
export const GAME_URL = 'https://play.games.dmm.co.jp/game/kke_832756';

export const CDN_RES_BASE = 'https://khe-cdn.ingame.jp/resource_jp/';
export const SDK_API_BASE = 'https://ingame.ingame.jp';
export const ISP2_LOGIN_URL = 'https://isp2.hkcxsd.com/sdk/login/index';
export const KHE_LOGIN_UID_URL = 'https://khe-login.ingame.jp/client/uid';
export const KHE_WSS_URL = 'wss://khe-gate.ingame.jp/ws/?host=172.16.1.59&port=10102';

export const GAME_ID_NUM = 10308;
export const SN_KEY = 'mf75';
export const ZONE_KEY = 'W_XH2_JP';
export const TS_KEY = 'inGameJPH5';
export const SERVER_ID = '40';
export const SERVER_ID_NUM = 40;
export const PUBLISH_CODE = 'ONLINEGAME_KHE_OTHER_DMM_PC_JP';
export const RESOURCE_ID_DEFAULT = '11';
export const MINI_GAME_NAME = 'khe';

export const DEFAULT_CDN_URL = 'https://xyres.jcbgame.com/sdk-common-allres-control';
export const DEFAULT_SERVICE_URL = 'https://m3u8.inntt.com';

/** m3u8 密钥与签名播放列表接口限制为 getConfig 时的海外出口 IP，默认走本机 socks5 代理。 */
export function defaultUsProxy(): string {
  return process.env.KHE_US_PROXY || process.env.KHE_PROXY || 'socks5://127.0.0.1:1080';
}

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'stories', 'motions', 'voices', 'videos'] as const;
export type CollectScope = (typeof VALID_SCOPES)[number];

export const PLOT_TYPE_LABELS: Record<string, string> = {
  '1': '神話対話',
  '76': '江湖対話',
  '202': '神姫対話',
  '204': '常世対話'
};

export function plotCategoryLabel(type: string | number): string {
  const s = String(type);
  return PLOT_TYPE_LABELS[s] || `チャット剧情 ${s}`;
}
