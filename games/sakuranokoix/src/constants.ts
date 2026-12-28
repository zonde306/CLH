export const GAME_ID = 'sakuranokoix';
export const GAME_NAME = '桜の恋：学院物語X';

export const SCOPES = ['all', 'portraits', 'cg', 'motions', 'stories', 'voices'] as const;
export const RESOLVE_KINDS = ['image', 'model', 'audio'] as const;

export const R18_OSS = 'https://sakura-pro-r18-oss.game101.cn/';
export const CLIENT_OSS = 'https://sakura-pro-client-oss.game101.cn';
export const ASSET_BASE = `${R18_OSS}stg/cache/`;
export const I18N_URL = `${R18_OSS}stg/noCache/i18n/ja.json`;
export const SERVER_CONFIG_URL = `${CLIENT_OSS}/r18/config/serverConfig.json`;
export const CONFIG_LIST_URL = 'https://sakura-pro-r18-k8s.game101.cn/center/api/config_list?camp=0&env=Y2ZncGx0OjMwMDI';
export const TABLE_BASE_FALLBACK = `${CLIENT_OSS}/cfgplt/pro/fs/`;
export const CLIENT_RES_BASE = `${CLIENT_OSS}/r18/client/2026-06-10-17/assets/resources/`;

/** Source table keys used by the compiler and their last verified Cocos bundle versions. */
export const TABLE_FILES: Record<string, string> = {
  hero: 'hero.xlsx.v126',
  skin: 'skin.xlsx.v117',
  story: 'story.xlsx.v80',
  storyMsg: 'story_msg.xlsx.v116',
  storyCollect: 'story_collect.xlsx.v46',
  storyHero: 'story_hero.xlsx.v61',
};

/** config_list keys (from the public center API) mapped to local table keys. */
export const CONFIG_LIST_KEYS: Record<string, string> = {
  'Hero.json': 'hero',
  'Skin.json': 'skin',
  'Story.json': 'story',
  'Story_msg.json': 'storyMsg',
  'Story_collect.json': 'storyCollect',
  'Story_hero.json': 'storyHero',
};

export interface AudioTrack {
  label: string;
  file: string;
  url: string;
}

const NATIVE_AUDIO_BASE = `${CLIENT_RES_BASE}native`;

/** Story/menu BGM tracks pulled from the public client resources bundle (mp3, no auth). */
export const AUDIO_TRACKS: Record<string, AudioTrack> = {
  bgm_story: {
    label: '剧情 BGM（bgm_story）',
    file: 'bgm_story.mp3',
    url: `${NATIVE_AUDIO_BASE}/91/91e4f3df-f811-4026-b0c8-77fecb51d915.bf883.mp3`,
  },
  bgm_chapter: {
    label: '篇章 BGM（bgm_chapter）',
    file: 'bgm_chapter.mp3',
    url: `${NATIVE_AUDIO_BASE}/f8/f8acea89-59f5-49f2-a5ab-4aa4cea72473.516a0.mp3`,
  },
  bgm_home: {
    label: '主页 BGM（bgm_home）',
    file: 'bgm_home.mp3',
    url: `${NATIVE_AUDIO_BASE}/94/9427f040-3e71-40bf-acb8-526bc0a39334.77bbd.mp3`,
  },
  bgm_battle: {
    label: '战斗 BGM（bgm_battle）',
    file: 'bgm_battle.mp3',
    url: `${NATIVE_AUDIO_BASE}/8b/8baa685c-2f90-4524-9cd8-1e78d1f81701.06246.mp3`,
  },
};

export const DEFAULT_TRACK = 'bgm_story';

export function collectionScope(value: unknown): string {
  const s = String(value || 'all');
  if (!(SCOPES as readonly string[]).includes(s)) throw new Error(`不支持收集范围：${s}`);
  return s;
}

export function encodePath(key: string): string {
  return String(key).split('/').map(encodeURIComponent).join('/');
}
