export const GAME_ID = 'sapphirer_rebirth';
export const MAIN_BASE = 'https://canlancdn.15combo.com/h5_v1';
export const RES_BASE = `${MAIN_BASE}/assets/resources`;
export const HD_BASE = 'https://canlancdn.15combo.com/h5_hd';
export const INDEX_HTML_URL = `${MAIN_BASE}/index.html`;
export const CONFIG_URL = `${RES_BASE}/config.json`;
export const MAIN_JS_URL = `${MAIN_BASE}/assets/main/index.js`;
export const DICTIONARY_URL = `${HD_BASE}/data/dictionary.json`;

export const SCENE_REMOTE_BASE = `${HD_BASE}/hd/scene/`;
export const VDRAWING_REMOTE_BASE = `${HD_BASE}/hd/icons/role/vdrawing/`;
export const FACE_REMOTE_BASE = `${HD_BASE}/hd/icons/role/face/`;

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'stories', 'voices', 'motions'] as const;
export const RESOLVE_KINDS = ['portrait', 'face', 'bg', 'icon', 'banner', 'voice', 'bgm', 'spine'] as const;

export const CATEGORY_LABELS = {
  main: '主线剧情',
  side: '支线与活动',
  'char-story': '角色章节',
  'hero-voice-text': '角色心声',
  'hero-line': '角色短句',
  like: '好感故事',
} as const;

export const BGM_TABLE: Array<{ name: string; file: string }> = [
  { name: '日常', file: 'b1.mp3' },
  { name: '日常', file: 'b1.mp3' },
  { name: '敌人来袭', file: 'b2.mp3' },
  { name: '战斗1', file: 'b3.mp3' },
  { name: '战斗2（帝国军）', file: 'b4.mp3' },
  { name: '沉静的斗志', file: 'b5.mp3' },
  { name: '帝国将军1 intro', file: 'b6.mp3' },
  { name: '帝国将军1 loop', file: 'b7.mp3' },
  { name: '战斗胜利', file: 'b8.mp3' },
  { name: '女主角', file: 'b9.mp3' },
  { name: '安国神', file: 'b10.mp3' },
  { name: '斯库尔', file: 'b11.mp3' },
  { name: '极冰王', file: 'b12.mp3' },
  { name: '霸道公', file: 'b13.mp3' },
  { name: '方舟天使', file: 'b14.mp3' },
  { name: '战斗（素材本）', file: 'b15.mp3' },
  { name: '战斗（素材本）', file: 'b16.mp3' },
  { name: '战斗（素材本）', file: 'b17.mp3' },
  { name: '战斗（素材本）', file: 'b18.mp3' },
  { name: '战斗（素材本）', file: 'b19.mp3' },
  { name: '光BOSS', file: 'b20.mp3' },
  { name: '誓约音效', file: 'b21.mp3' },
];

/** Logical 1280x720 canvas slot centers, matching official posLeftSide/posLeft/posCenter/posRight/posRightSide. */
export const SLOT_CENTERS = [0, 320, 640, 960, 1280];
export const SLOT_FIELDS = ['LeftSide', 'Left', 'Mid', 'Right', 'RightSide'] as const;
