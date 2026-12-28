import path from 'node:path';

export const GAME_ID = 'codenexiax';
export const LABEL = 'コードネクシアX';
export const TITLE = 'Codenexia X（コードネクシアX）';

export const VERSION_API_URL =
  'https://api.codenexia-game.com/api/version/check?platform=webgl&channel=dmmr18&appVersion=1.0.5&uid=0&deviceId=n%2Fa';
export const DEFAULT_RESOURCE_VERSION = '2026-12-24-1075';
export const DEFAULT_CDN_ROOT =
  'https://slimegame-client.s3.ap-northeast-1.amazonaws.com/synchrocode/Bundle';
export const BUNDLE_SUBPATH = '/Release/WebGL';

/** 默认使用本机 11080 代理（日本出口，稳定高速）；CODENEXIAX_PROXY=direct 可关闭代理。 */
export const DEFAULT_PROXY = 'http://127.0.0.1:11080';

export function configuredProxy(): string | null {
  const raw = process.env.CODENEXIAX_PROXY;
  if (raw === undefined) return DEFAULT_PROXY;
  const v = raw.trim();
  if (!v || v.toLowerCase() === 'direct' || v.toLowerCase() === 'none') return null;
  return v;
}

export const VALID_SCOPES = ['all', 'portraits', 'motions', 'cg', 'voices', 'stories'] as const;
export type ScopeName = (typeof VALID_SCOPES)[number];

export const bundleFileName = (stem: string, md5: string) => `${stem}_${md5}.bundle`;
export function bundleUrlFromRoot(cdnRoot: string, stem: string, md5: string): string {
  return `${cdnRoot.replace(/\/+$/, '')}${BUNDLE_SUBPATH}/${bundleFileName(stem, md5)}`;
}

export const rootPaths = (root: string) => ({
  cache: path.join(root, 'cache'),
  bundles: path.join(root, 'cache', 'bundles'),
  tables: path.join(root, 'cache', 'tables'),
  manifestFile: path.join(root, 'cache', 'manifest.bytes'),
  meta: path.join(root, 'metadata'),
  library: path.join(root, 'library'),
  media: path.join(root, 'library', 'media'),
  stories: path.join(root, 'library', 'stories'),
  state: path.join(root, 'state'),
  statusFile: path.join(root, 'state', `${GAME_ID}-status.json`),
  lockFile: path.join(root, 'state', 'pack.lock'),
});

export const FIGURE_BUNDLE = (spineId: string) => `share_assets_arts_spines_figure_${spineId}`;
export const AVGC_BUNDLE = (cgId: string) => `share_assets_arts_spines_avgcg_${cgId}`;
export const DATATABLES_BUNDLE = 'assets_gamemain_datatables';
export const VOICE_BUNDLE = 'assets_gamemain_media_charactervoice';
export const SFX_MEDIA_BUNDLE = 'assets_gamemain_media';
export const ICON_BUNDLE = 'assets_gamemain_uiatlas_icon_character';
export const BGM_ASSET = (id: string) => `Assets/GameMain/Media/${id}.mp3`;
export const VOICE_ASSET = (audioPath: string) => `Assets/GameMain/Media/${audioPath}.ogg`;
export const ICON_ASSET = (iconId: string) => `Assets/GameMain/UIAtlas/Icon/Character/${iconId}.png`;
export const AVGBG_ASSET = (bgId: string) => `Assets/Arts/AVGBG/${bgId}.png`;
export const AVGC_IMAGE_ASSET = (id: string) => `Assets/Arts/AVGCG/${id}.png`;
export const BIG_CG_ASSET = (cgId: string) =>
  `Assets/GameMain/UIAtlas/Hero/FriendShip/Info/FriendShipBigSprites/${cgId}.png`;
