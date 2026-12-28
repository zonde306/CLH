/**
 * jyogakuen 剧本工具（纯函数，无 Node 依赖；后端下载器与前端播放器共用，
 * 确保下载落盘路径与播放器读取路径严格一致）。
 */

export const STAGE_WIDTH = 940;
export const STAGE_HEIGHT = 720;
export const BG_WIDTH = 940;
export const BG_HEIGHT = 700;
export const CHAR_WIDTH = 900;
export const CHAR_HEIGHT = 720;
export const CHAR_Y = 15;
export const ALIGN_X: Record<string, number> = { left: 170, center: 470, right: 770 };
export const FPS = 12;
// 官方 Character 类的眨眼序列：睁眼 29 帧 + 眨眼 9 帧（12fps，约 2.4s 睁眼后眨一次）
export const CHARA_BLINK_SEQ = [...Array(29).fill(1), 2, 3, 3, 2, 1, 2, 3, 2, 1];

export function safeSubPath(file: unknown): string {
  const value = String(file ?? '').trim().replace(/^\/+/, '');
  if (!value || value.includes('..') || value.split('/').some(part => part === '' || part === '.' || part === '..')) return '';
  return value;
}

export function actionEntry(step: any): { key: string; val: any } | null {
  if (!step || typeof step !== 'object') return null;
  for (const key of Object.keys(step)) return { key, val: (step as any)[key] };
  return null;
}

export function voiceSub(src: unknown): string {
  const value = String(src ?? '').trim();
  if (!value || value === '.mp3' || value === 'null') return '';
  return `voice/chara/${value}`;
}

export function bgmSub(src: unknown): string {
  const value = String(src ?? '').trim();
  if (!value || value === 'null') return '';
  return `bgm/${value}`;
}

export function seSub(src: unknown): string {
  const value = String(src ?? '').trim();
  if (!value || value === 'null') return '';
  return `se/${value}`;
}

export function charaSub(src: unknown): string {
  const value = String(src ?? '').trim().replace(/\.swf$/i, '');
  if (!value || value === 'null') return '';
  return `chara/${value}.png`;
}

export function movieBase(src: unknown): string {
  return String(src ?? '').trim().replace(/\.swf$/i, '').replace(/\.jpg$/i, '');
}

export function movieSub(src: unknown): string {
  const base = movieBase(src);
  if (!base) return '';
  return `movie/${base}.jpg`;
}

export function itemSub(src: unknown): string {
  const value = String(src ?? '').trim();
  if (!value || value === 'null') return '';
  return `item/${value}`;
}

export function clothesSub(src: unknown): string {
  const value = String(src ?? '').trim();
  if (!value || value === 'null') return '';
  return `clothes/${value}`;
}

export function cardSub(id: unknown, size = 'xxl'): string {
  const value = String(id ?? '').trim();
  if (!value || value === 'null') return '';
  const cleanSize = /^(?:xxxs|xs|s|m|l|xl|xxl)$/i.test(String(size || '')) ? String(size) : 'xxl';
  return `card/${cleanSize}/${value}.jpg`;
}

/** 解析单个剧本的资源清单（res/ 下相对路径）。 */
export function collectScriptAssets(script: any) {
  const images = new Set<string>();
  const sounds = new Set<string>();
  const voices = new Set<string>();
  const movies = new Set<string>();
  const charaIds = new Set<string>();
  const add = (set: Set<string>, sub: string) => { if (sub) set.add(sub); };
  const list = Array.isArray(script) ? script : [];
  for (const step of list) {
    const entry = actionEntry(step);
    if (!entry) continue;
    const { key, val } = entry;
    if (!val || typeof val !== 'object') continue;
    if (key === 'bg') {
      if (val.src) add(images, `bg/${String(val.src).trim()}`);
    } else if (key === 'char') {
      if (val.src) {
        const sub = charaSub(val.src);
        add(images, sub);
        const id = String(val.src).replace(/\.swf$/i, '');
        if (id && id !== 'null') charaIds.add(id);
      }
      if (val.fashion) add(images, clothesSub(val.fashion));
    } else if (key === 'item') {
      if (val.src) add(images, itemSub(val.src));
    } else if (key === 'movie') {
      if (val.src) {
        const sub = movieSub(val.src);
        add(images, sub);
        if (sub) movies.add(sub.slice('movie/'.length));
      }
    } else if (key === 'bgm') {
      if (val.src) add(sounds, bgmSub(val.src));
    } else if (key === 'se') {
      if (val.src) add(sounds, seSub(val.src));
    } else if (key === 'vo') {
      if (val.src) add(voices, voiceSub(val.src));
    } else if (key === 'ex') {
      if (val.id) add(images, cardSub(val.id, val.size));
      if (val.command === 'overface' && val.file) add(images, itemSub(val.file));
    }
  }
  return {
    images: [...images].sort(),
    sounds: [...sounds].sort(),
    voices: [...voices].sort(),
    movies: [...movies].sort(),
    charaIds: [...charaIds].sort()
  };
}

/** 汇总一篇故事（主剧本 + select + 分支）的全部资源清单。 */
export function collectStoryAssets(story: any, scripts: Record<string, unknown>) {
  const images = new Set<string>();
  const sounds = new Set<string>();
  const voices = new Set<string>();
  const movies = new Set<string>();
  const charaIds = new Set<string>();
  for (const scriptId of story.scripts || [story.scriptId]) {
    const script = scripts[scriptId] as any;
    if (!script) continue;
    const assets = collectScriptAssets(script);
    for (const v of assets.images) images.add(v);
    for (const v of assets.sounds) sounds.add(v);
    for (const v of assets.voices) voices.add(v);
    for (const v of assets.movies) movies.add(v);
    for (const v of assets.charaIds) charaIds.add(v);
  }
  if (story.heroineId) charaIds.add(String(story.heroineId));
  if (story.lewdImage) images.add(String(story.lewdImage));
  for (const id of charaIds) images.add(charaSub(id));
  return {
    images: [...images].sort(),
    sounds: [...sounds].sort(),
    voices: [...voices].sort(),
    movies: [...movies].sort(),
    charaIds: [...charaIds].sort()
  };
}

/** 统计剧本有效台词行数与语音条数（用于索引展示）。 */
export function scriptStats(script: any) {
  let dialogue = 0;
  let voiceTotal = 0;
  let movieCount = 0;
  const list = Array.isArray(script) ? script : [];
  for (const step of list) {
    const entry = actionEntry(step);
    if (!entry) continue;
    const { key, val } = entry;
    if (!val || typeof val !== 'object') continue;
    if (key === 'text') {
      const text = typeof val.serif === 'string' ? val.serif.replace(/\{n1\}|\{s1\}/g, '').trim() : '';
      if (text) dialogue++;
    } else if (key === 'vo') {
      if (voiceSub(val.src)) voiceTotal++;
    } else if (key === 'movie' && val.src) movieCount++;
  }
  return { dialogue, voiceTotal, movieCount };
}

/** 生成 nampa select 分支列表（next 为 null 时按选项序号回退到 nampa_<hid>_<step>_<i>）。 */
export function resolveSelectChoices(selectScript: any, hid: string, step: string, existing?: Set<string>) {
  const list = Array.isArray(selectScript) ? selectScript : [];
  const sel = list.find((item: any) => item && typeof item === 'object' && Array.isArray(item.select));
  const raw = sel ? sel.select : [];
  return raw.map((opt: any, index: number) => {
    let next = opt && opt.next != null ? String(opt.next).trim() : '';
    if (next) next = next.replace(/\.json$/i, '');
    else next = `nampa_${hid}_${step}_${index + 1}`;
    const scriptId = `nampa/${next}`;
    return {
      answer: String(opt?.answer ?? `选项 ${index + 1}`),
      scriptId,
      exists: existing ? existing.has(scriptId) : true
    };
  });
}
