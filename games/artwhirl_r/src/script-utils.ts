/**
 * artwhirl_r 剧本脚本工具（纯函数，无 Node 依赖；后端下载器与前端播放器共用，
 * 确保下载落盘路径与播放器读取路径严格一致）。
 */

export const GAME_WIDTH = 1280;
export const GAME_HEIGHT = 720;

/** 剧本内语音文件在 res/ 下的相对路径（对齐 URLFilter.prototype.voiceInStory）。 */
export function voiceSubPath(file: string): string {
  const value = String(file || '').trim();
  if (!value) return '';
  if (value.startsWith('system/')) return `voice/${value}`;
  const match = value.match(/^[a-zA-Z0-9]+(_[a-z]+[0-9]+)?/);
  const group = (match && match[0]) || value.replace(/_.+$/, '');
  return `voice/${group}/${value}`;
}

/** BGM 值（如 'bgm/akarui01.mp3'）在 res/sound/ 下的子路径。 */
export function soundSubPath(file: string): string {
  const value = String(file || '').trim().replace(/^sound\//, '');
  if (!value || value.includes('..')) return '';
  return `sound/${value.endsWith('.mp3') ? value : `${value}.mp3`}`;
}

/** 安全图片相对路径（防止 ../ 逃逸）。 */
export function safeImagePath(file: string): string {
  const value = String(file || '').trim().replace(/^\/+/, '');
  if (!value || value.split('/').some(part => part === '..' || part === '.' || part === '')) return '';
  return value;
}

export interface CharaState {
  key: string;
  body: string;
  brow: string;
  eye: string;
  lip: string;
  h: boolean;
  pos: number;
}

/** 解析单个剧本（ScriptManager 格式）的完整资源清单。 */
export function collectScriptAssets(script: any) {
  const dic: any[] = Array.isArray(script?.dic) ? script.dic : [];
  const imageSet = new Set<string>(); // res/ 下相对路径
  const soundSet = new Set<string>(); // res/sound/ 下相对路径
  const voiceSet = new Set<string>(); // res/voice/... 下的完整相对路径（含 voice/ 前缀）
  const charaSets = new Set<string>();
  const bodyPaths = new Map<string, string>(); // bodyKey 或 <CHARA>_<body> -> 图片路径

  const charaBodies = script?.chara_bodies && typeof script.chara_bodies === 'object' ? script.chara_bodies : {};
  for (const file of Object.keys(charaBodies)) {
    const clean = safeImagePath(file);
    if (clean) imageSet.add(clean);
  }
  const registerBody = (key: string, body: string) => {
    if (!key || !body) return;
    const exact = `chara/${key}/${body}.png`;
    let found = exact;
    for (const candidate of imageSet) {
      if (candidate.endsWith(`/${body}.png`)) { found = candidate; break; }
    }
    imageSet.add(found);
    bodyPaths.set(`${key}_${body}`, found);
  };

  for (const key of Array.isArray(script?.chara_keys) ? script.chara_keys : []) {
    if (typeof key === 'string' && key) charaSets.add(key);
  }
  for (const entry of dic) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.key === 'string' && typeof entry.body === 'string') {
      charaSets.add(entry.key);
      registerBody(entry.key, entry.body);
    }
  }

  for (const idx of Array.isArray(script?.bgs) ? script.bgs : []) {
    const value = dic[idx];
    if (typeof value !== 'string') continue;
    const clean = safeImagePath(value);
    if (clean && !clean.includes(' ')) imageSet.add(clean);
  }
  for (const idx of Array.isArray(script?.bgms) ? script.bgms : []) {
    const value = dic[idx];
    if (typeof value !== 'string') continue;
    const sub = soundSubPath(value);
    if (sub) soundSet.add(sub);
  }
  for (const file of Array.isArray(script?.resources) ? script.resources : []) {
    if (typeof file !== 'string') continue;
    if (/\.(jpg|jpeg|png|gif)$/i.test(file) && !file.includes('@1x') && !file.includes('@2x')) {
      const clean = safeImagePath(file);
      if (clean) imageSet.add(clean);
    } else if (/\.mp3$/i.test(file)) {
      const sub = soundSubPath(file);
      if (sub) soundSet.add(sub);
    }
  }
  for (const idx of Array.isArray(script?.effects) ? script.effects : []) {
    const value = dic[idx];
    if (typeof value === 'string' && /\.(jpg|jpeg|png|gif)$/i.test(value)) {
      const clean = safeImagePath(value);
      if (clean) imageSet.add(clean);
    }
  }
  for (const list of Array.isArray(script?.others) ? script.others : []) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const val = item?.val;
      if (typeof val === 'string' && /\.mp3$/i.test(val) && /se|sound/.test(String(item?.cmd))) {
        const sub = soundSubPath(val.replace(/^res\//, ''));
        if (sub) soundSet.add(sub);
      }
    }
  }
  for (const voice of Array.isArray(script?.voices) ? script.voices : []) {
    if (typeof voice !== 'string' || !voice) continue;
    const sub = voiceSubPath(voice);
    if (sub) voiceSet.add(sub);
  }

  const charaAtlases: string[] = [];
  for (const key of charaSets) charaAtlases.push(`chara/${key}`);

  return {
    images: [...imageSet].sort(),       // res/<sub>
    sounds: [...soundSet].sort(),       // res/<sub>
    voices: [...voiceSet].sort(),       // res/<sub>
    charaAtlases,                        // res/<dir>/{layout,atlas}.json / atlas.png
    charaKeys: [...charaSets].sort()
  };
}

/** 解析 ScriptManager 单页状态。 */
export function pageState(script: any, page: number) {
  const dic: any[] = Array.isArray(script.dic) ? script.dic : [];
  const at = (key: string) => Array.isArray(script[key]) ? script[key][page] : undefined;
  const fromDic = (key: string) => {
    const idx = at(key);
    return idx == null ? null : dic[idx];
  };
  const others: any[] = Array.isArray(script.others?.[page]) ? script.others[page] : [];
  const cmd = (name: string) => {
    const found = others.find(item => item && item.cmd === name);
    return found ? found.val : null;
  };
  const charaIdx = Array.isArray(at('charas')) ? at('charas') as number[] : [];
  const charas: CharaState[] = [];
  for (const idx of charaIdx) {
    const entry = dic[idx];
    if (entry && typeof entry === 'object' && entry.key) charas.push(entry as CharaState);
  }
  const nameVal = fromDic('names');
  const textVal = at('texts');
  const bgTransition = cmd('bg_change');
  // 官方 ScriptManager.update()：转场页会取下一页 effect（回忆框等）一并叠在旧背景上
  const nextEffectIdx = Array.isArray(script.effects) ? script.effects[page + 1] : undefined;
  const effectIdx = bgTransition && nextEffectIdx != null ? nextEffectIdx : at('effects');
  const effectVal = effectIdx != null ? dic[effectIdx] : null;
  return {
    bgm: typeof fromDic('bgms') === 'string' ? String(fromDic('bgms')) : null,
    voice: typeof script.voices?.[page] === 'string' ? script.voices[page] : null,
    bg: typeof fromDic('bgs') === 'string' ? String(fromDic('bgs')) : null,
    bgTransition,
    charas,
    action: cmd('action'),
    emotion: cmd('emotion'),
    se: cmd('se') || cmd('sound') || cmd('play_se'),
    wait: Number.isFinite(Number(script.waits?.[page])) ? Number(script.waits[page]) : -2,
    effect: typeof effectVal === 'string' ? effectVal : null,
    color: fromDic('colors') || '#ffffff',
    name: nameVal ? String(nameVal).replace(/\{n1\}/g, 'オーナー') : '',
    text: (textVal ? String(textVal) : '').replace(/\{n1\}/g, 'オーナー'),
    panel: script.panels?.[page] || null
  };
}

export function storyTextCount(script: any): number {
  if (!Array.isArray(script?.texts)) return 0;
  return script.texts.filter((t: unknown) => typeof t === 'string' && t.trim().length > 0).length;
}
