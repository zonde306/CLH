import path from 'node:path';

export const GAME_ID = 'yokujobyoinx';
export const GAME_NAME = '欲情病院X（欲情病院ー入れ替わり伝記X）';
export const GAME_LABEL = '欲情病院X';
export const REVISION = 1;

export const CDN_ORIGIN = 'https://byoin-client.mongo.games';
export const NORMAL_ROOT = `${CDN_ORIGIN}/client/hot_res_versions/`;
export const R18_ROOT = `${CDN_ORIGIN}/client/hot_res_r18_versions/`;
export const CONFIG_LIST_URL = 'https://byoin-server.mongo.games/center/api/config_list?camp=0&env=Y2ZncGx0OjMwMDI';
export const TABLE_ROOT = `${CDN_ORIGIN}/cfgplt/`;

export const FACE_ANIMATION_MAP: Record<number, string> = {
  0: 'Normal', 1: 'Angry', 2: 'Happy', 3: 'Shy', 4: 'Sad', 5: 'Alluring',
};

/** Table names (case-insensitive keys inside config_list data). */
export const NEEDED_TABLES = [
  'Hero', 'Skin', 'Hero_skin', 'Roles', 'Hero_voice', 'Story_chapter',
  'Story_section', 'Story_free', 'Language',
] as const;

export const SCOPES: Record<string, { label: string; description: string; savedFrom?: string[]; hidden?: boolean }> = {
  all: { label: '全部资源', description: '立绘、静态 CG、动态 H 场景、语音与全部剧情音频' },
  portraits: { label: '立绘', description: '该角色全部皮肤的 Spine 立绘与头像' },
  cg: { label: '静态 CG', savedFrom: ['cg'], description: '该角色的静态剧情/H CG 原图' },
  motions: { label: '动态 CG', savedFrom: ['motions'], description: '该角色的 H 场景 Spine 动态模型' },
  stories: { label: '剧情', savedFrom: ['stories'], description: '剧情文本（内置）及对应配音、背景与动态 CG' },
  voices: { label: '语音', savedFrom: ['voices'], description: '角色个人语音与字幕' },
  ui: { label: '界面资源', hidden: true, description: '' },
};

export function statusPath(root: string): string {
  return path.join(root, 'state', 'status.json');
}

export function libraryIndexPath(root: string): string {
  return path.join(root, 'library', 'index.json');
}

export function libraryRoot(root: string): string {
  return path.join(root, 'library');
}

/** Relative path inside library/ for a logical CDN asset key. */
export function localMediaRel(logicalKey: string): string {
  const clean = logicalKey.replace(/^\/+/, '');
  return `media/${clean}`;
}

export function voiceRel(voiceId: string): string {
  const clean = String(voiceId || '').trim();
  const idx = clean.indexOf('_');
  if (idx <= 0) return `media/audio/voice/${clean}`;
  return `media/audio/voice/${clean.slice(0, idx)}/${clean}.wav`;
}

export function storySlug(scriptName: string): string {
  return String(scriptName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
