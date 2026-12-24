import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { readCatalog } from './catalog.ts';
import {
  exists, getRemote, getRemoteText, readJson, textOf, writeJson
} from './source.ts';

const require = createRequire(import.meta.url);
const vendorDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor');

const EXPRESSIONS = ['base', 'laugh', 'shyness', 'surprise'];
const PORTRAIT_LABELS = ['通常', '笑顔', '照れ', '驚き'];
const DEFAULT_BGM = 'BGM_003';

let basisPromise: Promise<any> | null = null;
async function basisModule() {
  if (!basisPromise) {
    basisPromise = (async () => {
      const BASIS = require(path.join(vendorDir, 'basis.wasm.js'));
      const module = await BASIS({ wasmBinary: fs.readFileSync(path.join(vendorDir, 'basis.wasm.wasm')) });
      module.initializeBasis();
      return module;
    })();
  }
  return basisPromise;
}

async function decodeBasis(bytes: Buffer) {
  const module = await basisModule();
  const file = new module.BasisFile(new Uint8Array(bytes));
  try {
    if (!file.startTranscoding()) throw new Error('Basis 解码初始化失败。');
    const width = file.getImageWidth(0, 0), height = file.getImageHeight(0, 0);
    if (!(width > 0 && height > 0)) throw new Error('Basis 图像尺寸无效。');
    const output = new Uint8Array(width * height * 4);
    if (!file.transcodeImage(output, 0, 0, 13, 0, 0)) throw new Error('Basis 转码失败。');
    return { raw: Buffer.from(output), width, height };
  } finally {
    try { file.close(); } catch { /* Ignore native close errors. */ }
  }
}

function has(root: string, rel: string) {
  if (!rel || rel.includes('..')) return false;
  return exists(path.join(root, 'library', rel));
}

function writeOutput(root: string, rel: string, data: string | Uint8Array) {
  writeAtomicFileSync(path.join(root, 'library', rel), data);
}

function clean(value: unknown) {
  return value == null ? '' : String(value).trim();
}

function safeFile(value: string) {
  return value.replace(/[^0-9A-Za-z_.-]+/g, '_');
}

function spriteCatalogUrl(catalog: any) {
  return `${catalog.urls.assets}/sprites/catalog.json`;
}

async function loadSpriteCatalog(root: string, catalog: any, fetchResource: any, allowDownload: boolean) {
  const bytes = await getRemote(root, fetchResource, spriteCatalogUrl(catalog), { readOnly: !allowDownload, timeout: 120000 });
  if (!bytes) return null;
  const text = textOf(bytes);
  try { return JSON.parse(text); }
  catch { throw new Error('游戏精灵目录格式无效。'); }
}

class AtlasDecoder {
  private iconCache = new Map<string, any>();
  constructor(
    public root: string, public catalog: any, public sprites: any,
    public fetchResource: any, public allowDownload: boolean, public issues: any[]
  ) {}

  textureUrl(entry: any, suffix: string) {
    return `${this.catalog.urls.assets}/${entry.t}${suffix}`;
  }

  framesFor(_texBase: string, atlas: any) {
    if (atlas?.frames && typeof atlas.frames === 'object') return atlas.frames;
    const out: any = {};
    for (const [key, value] of Object.entries<any>(atlas || {})) {
      if (key !== 'meta' && value && typeof value === 'object' && value.frame) out[key] = value;
    }
    return out;
  }

  async loadTextureKey(key: string, cacheIcons = false) {
    const index = this.sprites?.m?.[key];
    if (index == null) throw Object.assign(new Error(`精灵目录缺少资源：${key}`), { permanent: true });
    const entry = this.sprites.t[index];
    if (!entry?.t) throw Object.assign(new Error(`精灵目录条目无效：${key}`), { permanent: true });
    const jsonUrl = this.textureUrl(entry, '.json');
    if (cacheIcons && this.iconCache.has(jsonUrl)) return this.iconCache.get(jsonUrl);
    const atlasText = await getRemoteText(this.root, this.fetchResource, jsonUrl, { readOnly: !this.allowDownload, timeout: 60000 });
    if (!atlasText) throw new Error(`缺少精灵图集信息：${key}`);
    let atlas: any;
    try { atlas = JSON.parse(atlasText); }
    catch { throw new Error(`精灵图集格式无效：${key}`); }
    const basis = await getRemote(this.root, this.fetchResource, this.textureUrl(entry, '.png.basis'), { readOnly: !this.allowDownload, timeout: 120000 });
    if (!basis) throw new Error(`缺少精灵纹理：${key}`);
    const decoded = await decodeBasis(basis);
    const loaded = { ...decoded, frames: this.framesFor(entry.t, atlas) };
    if (cacheIcons) this.iconCache.set(jsonUrl, loaded);
    return loaded;
  }

  frameFor(frames: any, key: string, name: string) {
    return frames?.[name] || frames?.[name.replace(/\.png$/i, '')] || frames?.[key.split('/').pop() || ''];
  }

  extractFrame(raw: Buffer, width: number, height: number, frame: any, label: string) {
    if (frame?.rotated) throw new Error(`精灵帧带旋转，暂不支持：${label}`);
    const box = frame?.frame;
    if (!box) throw new Error(`精灵帧缺少区域：${label}`);
    const left = Math.round(box.x), top = Math.round(box.y);
    const w = Math.round(box.w), h = Math.round(box.h);
    if (!(w > 0 && h > 0) || left < 0 || top < 0 || left + w > width || top + h > height) {
      throw new Error(`精灵帧区域无效：${label}`);
    }
    return { promise: sharp(raw, { raw: { width, height, channels: 4 } })
      .extract({ left, top, width: w, height: h }), box, left, top, w, h };
  }
}

function parseStanding(value: string) {
  if (!value) return undefined;
  if (/^(off|none|0)$/i.test(value)) return null;
  const match = /^(\d+)(?:\s*,\s*(\d+))?$/.exec(value);
  if (!match) return undefined;
  return { id: match[1], expr: Number(match[2] || 0) };
}

function parseAnim(spine: string, text: string) {
  let data: any;
  try { data = JSON.parse(text); }
  catch { throw new Error(`动态演出数据格式无效：${spine}`); }
  const list = Array.isArray(data) ? data
    : Array.isArray(data?.[`${spine}_anim`]) ? data[`${spine}_anim`]
    : (Object.values<any>(data || {}).find(value => Array.isArray(value)) as any[]) || [];
  const charId = /^(\d+)_/.exec(spine)?.[1] || '';
  const items = list.map((item: any) => ({
    animation: clean(item?.anim_name),
    command: clean(item?.command) || null,
    play: Math.max(1, Number(item?.play_num) || 1),
    sensitivity: Number.isFinite(Number(item?.sensitivity)) ? Number(item?.sensitivity) : null,
    voiceName: clean(item?.voice_name).replace(/\.mp3$/i, ''),
    message: item?.message == null ? '' : String(item.message)
  }));
  const voices: any[] = [];
  for (const item of items) {
    if (!item.voiceName) continue;
    const file = item.voiceName.startsWith(`${charId}_`) ? item.voiceName : `${charId}_${item.voiceName}`;
    voices.push({ charId, name: item.voiceName, file: `${safeFile(file)}.mp3`, spine });
  }
  return { charId, items, voices };
}

function parseScript(stub: any, role: any, text: string) {
  let data: any;
  try { data = JSON.parse(text); }
  catch { throw new Error(`剧本格式无效：${stub.script}`); }
  const rows = Array.isArray(data) ? data
    : Array.isArray(data?.[stub.script]) ? data[stub.script]
    : (Object.values<any>(data || {}).find(value => Array.isArray(value)) as any[]) || [];
  const scenes = new Map<string, string>();
  const spines = new Set<string>();
  const cast = new Set<string>();
  const dialogueVoices = new Set<string>();
  const bgm = new Set<string>([DEFAULT_BGM]);
  let dialogue = 0;
  const lines = rows.map((row: any) => {
    const message = row?.message == null ? '' : String(row.message);
    const name = clean(row?.name);
    const scene = clean(row?.scene);
    const animation = clean(row?.animation);
    const bgmName = clean(row?.bgm);
    const command = clean(row?.command);
    const voice = clean(row?.voice).replace(/^.*\//, '').replace(/\.mp3$/i, '');
    const standingRaw = clean(row?.stnad_chara_id);
    const standing = parseStanding(standingRaw);
    if (message) dialogue++;
    if (scene) {
      const kind = /SceneImage/i.test(scene) ? 'image' : 'spine';
      if (kind === 'image') scenes.set(scene, kind);
      else if (/^[0-9A-Za-z_]+$/.test(scene)) { scenes.set(scene, kind); spines.add(scene); }
    }
    if (standing?.id) cast.add(standing.id);
    if (voice) dialogueVoices.add(voice);
    if (bgmName) bgm.add(bgmName);
    return {
      name, message, scene, animation, command, voice, standingRaw, standing, bgmName
    };
  });
  return {
    script: stub.script, character: role.id, chapter: stub.chapter, title: stub.title,
    lines, dialogue,
    scenes: [...scenes.entries()].map(([name, type]) => ({ name, type })),
    spines: [...spines], cast: [...cast], voices: [...dialogueVoices], bgm: [...bgm]
  };
}

function buildSummary(stub: any, role: any, parsed: any, animMap: Map<string, any>) {
  const playVoices: any[] = [];
  const voiceFiles = new Set<string>(parsed.voices);
  for (const spine of parsed.spines) {
    const anim = animMap.get(spine);
    if (!anim) continue;
    for (const voice of anim.voices) {
      voiceFiles.add(voice.file.replace(/\.mp3$/i, ''));
      playVoices.push(voice);
    }
  }
  return {
    version: 1, script: stub.script, character: role.id, chapter: stub.chapter, title: stub.title,
    dialogue: parsed.dialogue, scenes: parsed.scenes, spines: parsed.spines, cast: parsed.cast,
    voices: parsed.voices, playVoices: [...new Map(playVoices.map(v => [v.file + '|' + v.spine, v])).values()],
    voiceFiles: [...voiceFiles], voiceTotal: voiceFiles.size, bgm: parsed.bgm
  };
}

class Collector {
  issues: any[] = [];
  sprites: any = null;
  decoder: AtlasDecoder | null = null;
  targets = 0;
  checked = 0;
  failed = 0;

  constructor(
    public root: string, public catalog: any, public fetchResource: any,
    public onProgress: (patch: any) => void = () => {}
  ) {}

  tick(label?: string) {
    this.checked++;
    this.targets = Math.max(this.targets, this.checked);
    if ((this.checked % 4 === 0) || !label) {
      try { this.onProgress({ targets: this.targets, checked: this.checked, failed: this.failed, errors: this.issues.slice(0, 20) }); }
      catch { /* Progress reporting must not break downloads. */ }
    }
  }

  issue(label: string, error: any) {
    this.failed++;
    this.issues.push({ resource: label, error: error?.message || String(error) });
    this.tick(label);
  }

  async init() {
    const sprites = await loadSpriteCatalog(this.root, this.catalog, this.fetchResource, true);
    if (!sprites?.m || !Array.isArray(sprites.t)) throw new Error('游戏精灵目录尚未准备。');
    this.sprites = sprites;
    this.decoder = new AtlasDecoder(this.root, this.catalog, sprites, this.fetchResource, true, this.issues);
  }

  async remote(url: string, text = false, timeout = 120000): Promise<any> {
    const bytes = await getRemote(this.root, this.fetchResource, url, { readOnly: false, missingOk: true, timeout });
    if (!bytes) return null;
    this.tick();
    return text ? textOf(bytes) : bytes;
  }

  async ensureIcon(role: any) {
    if (!role.iconAvailable) return;
    const rel = `images/icons/${role.id}.png`;
    if (has(this.root, rel)) return;
    const key = `thumb_chara/thumb_chara${role.resourceId}.png`;
    const frameName = `thumb_chara${role.resourceId}.png`;
    try {
      const atlas = await this.decoder!.loadTextureKey(key, true);
      const frame = atlas.frames?.[frameName] || atlas.frames?.[key];
      const extracted = this.decoder!.extractFrame(atlas.raw, atlas.width, atlas.height, frame, key);
      const png = await extracted.promise.png({ compressionLevel: 9 }).toBuffer();
      writeOutput(this.root, rel, png);
      this.tick('icon');
    } catch (error) { this.issue(`icon:${role.id}`, error); }
  }

  async ensurePortraits(id: string, resourceId: string, label: string) {
    const rels = EXPRESSIONS.map((_, index) => `images/portraits/${id}_${index}.png`);
    const layoutMarker = path.join(this.root, 'metadata/portrait-layout-v2', `${id}.json`);
    if (fs.existsSync(layoutMarker) && rels.every(rel => has(this.root, rel))) return;
    const key = `charastanding/img_chara${resourceId}.png`;
    try {
      const atlas = await this.decoder!.loadTextureKey(key, false);
      const frames = atlas.frames || {};
      const bodyName = `img_chara${resourceId}.png`;
      const bodyFrame = frames[bodyName] || frames[`img_chara${resourceId}`];
      if (!bodyFrame) throw new Error(`立绘纹理缺少本体帧：${resourceId}`);
      const body = await this.decoder!.extractFrame(atlas.raw, atlas.width, atlas.height, bodyFrame, `${bodyName}`).promise.png().toBuffer();
      for (let index = 0; index < EXPRESSIONS.length; index++) {
        const rel = rels[index];
        const faceName = `img_chara${resourceId}_${EXPRESSIONS[index]}.png`;
        const faceFrame = frames[faceName] || frames[`img_chara${resourceId}_${EXPRESSIONS[index]}`];
        if (!faceFrame) throw new Error(`立绘纹理缺少表情帧：${faceName}`);
        try {
          const face = await this.decoder!.extractFrame(atlas.raw, atlas.width, atlas.height, faceFrame, faceName).promise.png().toBuffer();
          const bodyW = Math.round(bodyFrame.frame.w), bodyH = Math.round(bodyFrame.frame.h);
          const faceW = Math.round(faceFrame.frame.w), faceH = Math.round(faceFrame.frame.h);
          // UiStandingChara prefab: body element 880x880 at root center; face elements are
          // 140x140 children anchored at [0.5,1] with position [0,-250]. PlayCanvas stretches
          // the frame to the element box and ignores the atlas frame pivot, so in body-image
          // pixels the face box is centred on x and its centre sits 250/880 of the body height
          // below the body top.
          const left = Math.round((bodyW - faceW) / 2);
          const top = Math.round(bodyH * (250 / 880) - faceH / 2);
          const png = await sharp(body).composite([{ input: face, left: Math.max(0, left), top: Math.max(0, top) }])
            .png({ compressionLevel: 9 }).toBuffer();
          writeOutput(this.root, rel, png);
          this.tick('portrait');
        } catch (error) { this.issue(`portrait:${id}:${index}`, error); }
      }
      if (rels.every(rel => has(this.root, rel))) {
        writeJson(layoutMarker, { version: 2, updated: new Date().toISOString() });
      }
    } catch (error) { this.issue(`${label}:${id}`, error); }
  }

  async ensureSceneImage(sceneName: string) {
    const rel = `images/cg/${sceneName}`;
    if (has(this.root, rel)) return;
    const key = `advscene/${sceneName}`;
    try {
      const atlas = await this.decoder!.loadTextureKey(key, false);
      const frame = atlas.frames?.[sceneName] || atlas.frames?.[sceneName.replace(/\.png$/i, '')];
      const extracted = this.decoder!.extractFrame(atlas.raw, atlas.width, atlas.height, frame, key);
      const png = await extracted.promise.png({ compressionLevel: 9 }).toBuffer();
      writeOutput(this.root, rel, png);
      this.tick('cg');
    } catch (error) { this.issue(`cg:${sceneName}`, error); }
  }

  spineFiles(spine: string) {
    return {
      json: `spine/${spine}/${spine}.json`, atlas: `spine/${spine}/${spine}.atlas`,
      png: `spine/${spine}/${spine}.png`, anim: `spine/${spine}/${spine}_anim.json`
    };
  }

  spineRemoteBase(spine: string) {
    const prefix = spine.split('_')[0];
    return `${this.catalog.urls.assets}/adult/scene_spine/${prefix}/${spine}`;
  }

  async ensureAnim(spine: string) {
    const animFile = this.spineFiles(spine).anim;
    if (has(this.root, animFile)) return textOf(fs.readFileSync(path.join(this.root, 'library', animFile)));
    const text = await this.remote(`${this.spineRemoteBase(spine)}_anim.json`, true, 60000);
    if (text) writeOutput(this.root, animFile, text);
    return text;
  }

  async ensureSpine(spine: string) {
    const files = this.spineFiles(spine);
    const base = this.spineRemoteBase(spine);
    try {
      const skeletonText = has(this.root, files.json) ? fs.readFileSync(path.join(this.root, 'library', files.json), 'utf8')
        : await this.remote(`${base}.json`, true, 120000);
      if (!skeletonText) throw new Error('缺少骨骼 JSON。');
      let skeletonData: any;
      try { skeletonData = JSON.parse(skeletonText); }
      catch { throw new Error('骨骼 JSON 格式无效。'); }
      const animations = Object.keys(skeletonData?.animations || {});
      const atlasText = has(this.root, files.atlas) ? fs.readFileSync(path.join(this.root, 'library', files.atlas), 'utf8')
        : await this.remote(`${base}.atlas.txt`, true, 60000);
      if (!atlasText) throw new Error('缺少图集描述。');
      if (!has(this.root, files.png)) {
        const basis = await this.remote(`${base}.png.basis`, false, 180000);
        if (!basis) throw new Error('缺少骨骼纹理。');
        const decoded = await decodeBasis(basis);
        const png = await sharp(decoded.raw, { raw: { width: decoded.width, height: decoded.height, channels: 4 } })
          .png({ compressionLevel: 6 }).toBuffer();
        writeOutput(this.root, files.png, png);
        this.tick('spine');
      }
      if (!has(this.root, files.json)) writeOutput(this.root, files.json, skeletonText);
      if (!has(this.root, files.atlas)) writeOutput(this.root, files.atlas, atlasText);
      const animText = await this.ensureAnim(spine);
      if (!animText) this.issues.push({ resource: `spine_anim:${spine}`, error: '缺少演出数据。' });
      writeJson(path.join(this.root, 'metadata/spines', `${spine}.json`), {
        version: 1, id: spine, animations, defaultAnimation: animations.includes('standby_01') ? 'standby_01'
          : animations.includes('standby_02') ? 'standby_02' : animations[0] || ''
      });
    } catch (error) { this.issue(`spine:${spine}`, error); }
  }

  async ensureVoice(voiceName: string) {
    const name = safeFile(voiceName.replace(/\.mp3$/i, ''));
    if (!name) return;
    const rel = `audio/voices/${name}.mp3`;
    if (has(this.root, rel)) return;
    const charId = name.split('_')[0];
    const url = `${this.catalog.urls.assets}/chara_voice/${charId}/${name}.mp3`;
    try {
      const bytes = await this.remote(url, false, 120000);
      if (!bytes) { this.issue(`voice:${name}`, new Error('资源不存在。')); return; }
      writeOutput(this.root, rel, bytes);
      this.tick('voice');
    } catch (error) { this.issue(`voice:${name}`, error); }
  }

  async ensureBgm(name: string) {
    const rel = `audio/bgm/${name}.mp3`;
    if (has(this.root, rel)) return true;
    const relative = this.catalog.bgm?.[name];
    if (!relative) { this.issue(`bgm:${name}`, new Error('目录中缺少音乐路径。')); return false; }
    const url = `${this.catalog.urls.buildBase}/${relative}`;
    try {
      const bytes = await this.remote(url, false, 180000);
      if (!bytes) { this.issue(`bgm:${name}`, new Error('资源不存在。')); return false; }
      writeOutput(this.root, rel, bytes);
      this.tick('bgm');
      return true;
    } catch (error) { this.issue(`bgm:${name}`, error); return false; }
  }

  async loadAnim(spine: string, map: Map<string, any>) {
    if (map.has(spine)) return map.get(spine);
    let parsed: any = null;
    try {
      const text = await this.ensureAnim(spine);
      if (text) parsed = parseAnim(spine, text);
    } catch (error) { this.issues.push({ resource: `anim:${spine}`, error: error?.message || String(error) }); }
    map.set(spine, parsed);
    return parsed;
  }

  bgmFile(name: string) {
    return has(this.root, `audio/bgm/${name}.mp3`) ? `audio/bgm/${name}.mp3` : null;
  }

  buildStory(role: any, stub: any, parsed: any, animMap: Map<string, any>) {
    const scenes: any = {};
    for (const scene of parsed.scenes) {
      if (scene.type === 'image') {
        const file = `images/cg/${scene.name}`;
        scenes[scene.name] = has(this.root, file) ? { kind: 'image', file } : null;
      } else {
        scenes[scene.name] = { kind: 'spine', skeleton: `spine:${scene.name}` };
      }
    }
    const standings: any = {};
    for (const id of parsed.cast) {
      const files = EXPRESSIONS.map((_, index) => {
        const file = `images/portraits/${id}_${index}.png`;
        return has(this.root, file) ? file : null;
      });
      if (files.some(Boolean)) standings[id] = files;
    }
    const playModes: any = {};
    for (const spine of parsed.spines) {
      const anim = animMap.get(spine);
      if (!anim) continue;
      playModes[spine] = anim.items.map((item: any) => {
        let voiceFile: string | null = null;
        if (item.voiceName) {
          const base = item.voiceName.startsWith(`${anim.charId}_`) ? item.voiceName : `${anim.charId}_${item.voiceName}`;
          const rel = `audio/voices/${safeFile(base)}.mp3`;
          if (has(this.root, rel)) voiceFile = rel;
        }
        return { animation: item.animation, play: item.play, command: item.command, voice: voiceFile, message: item.message };
      });
    }
    const lines = parsed.lines.map((line: any) => {
      const step: any = { speaker: line.name, text: line.message };
      if (line.voice) {
        const rel = `audio/voices/${safeFile(line.voice)}.mp3`;
        step.voice = has(this.root, rel) ? rel : null;
      }
      if (line.scene) step.scene = line.scene;
      if (line.animation) step.animation = line.animation;
      if (line.standingRaw) step.standing = line.standing || null;
      if (line.command === 'flash') step.flash = true;
      if (line.command === 'play_mode') step.play = true;
      if (line.command === 'finish') step.finish = true;
      if (line.bgmName) step.bgm = this.bgmFile(line.bgmName);
      return step;
    });
    const data = {
      format: 'tenshoku-maoux-story', version: 1, id: stub.script, script: stub.script,
      character: role.id, title: stub.title, chapter: stub.chapter,
      category: stub.category, categoryLabel: stub.categoryLabel, adult: true,
      bgm: this.bgmFile(DEFAULT_BGM), scenes, standings, playModes, lines
    };
    let missing = 0;
    for (const scene of parsed.scenes) {
      if (scene.type === 'image') {
        if (!has(this.root, `images/cg/${scene.name}`)) missing++;
      } else {
        const files = this.spineFiles(scene.name);
        for (const rel of [files.json, files.atlas, files.png, files.anim]) if (!has(this.root, rel)) { missing++; break; }
      }
    }
    for (const id of parsed.cast) {
      for (const index of [0, 1, 2, 3]) if (!has(this.root, `images/portraits/${id}_${index}.png`)) missing++;
    }
    const storyVoices = new Set<string>(parsed.voices.map(name => safeFile(name)));
    for (const spine of parsed.spines) {
      const anim = animMap.get(spine);
      if (!anim) continue;
      for (const voice of anim.voices) storyVoices.add(safeFile(voice.file.replace(/\.mp3$/i, '')));
    }
    let voiceSaved = 0;
    for (const name of storyVoices) if (has(this.root, `audio/voices/${name}.mp3`)) voiceSaved++; else missing++;
    for (const name of parsed.bgm) if (!this.bgmFile(name)) missing++;
    const complete = missing === 0;
    const file = `stories/${stub.script}.json`;
    writeOutput(this.root, file, JSON.stringify(data));
    const meta = {
      ...stub, file, downloaded: true, complete, dialogue: parsed.dialogue,
      voiceTotal: storyVoices.size, voiceSaved, missingAssets: missing,
      tags: ['成人', complete ? '完整' : '不完整'],
      adult: true, script: stub.script, scriptFormat: 'json'
    };
    writeJson(path.join(this.root, 'metadata/stories', `${stub.script}.json`), meta);
    this.tick('story');
    return meta;
  }

  async processRole(role: any, scope: string) {
    const wantPortraits = scope === 'all' || scope === 'portraits';
    if (wantPortraits) {
      await this.ensureIcon(role);
      await this.ensurePortraits(role.id, role.resourceId, 'standing');
    }
    if (scope === 'portraits') return;
    const scripts = role.stories || [];
    if (!scripts.length) return;

    const wantCg = scope === 'all' || scope === 'cg' || scope === 'stories';
    const wantMotions = scope === 'all' || scope === 'motions' || scope === 'stories';
    const wantVoices = scope === 'all' || scope === 'voices' || scope === 'stories';
    const wantStoryJson = scope === 'all' || scope === 'stories';
    const wantAnim = wantMotions || wantVoices || wantStoryJson;

    const parsedScripts: any[] = [];
    for (const stub of scripts) {
      try {
        this.targets++;
        const text = await this.remote(`${this.catalog.urls.assets}/adult/adv_script/${stub.script}.json`, true, 60000);
        if (!text) { this.issue(`script:${stub.script}`, new Error('剧本不存在。')); continue; }
        const parsed = parseScript(stub, role, text);
        parsedScripts.push({ stub, parsed });
      } catch (error) { this.issue(`script:${stub.script}`, error); }
    }
    if (!parsedScripts.length) return;

    const spines = [...new Set<string>(parsedScripts.flatMap(item => item.parsed.spines))];
    const animMap = new Map<string, any>();
    if (wantAnim) {
      for (const spine of spines) await this.loadAnim(spine, animMap);
    }

    for (const item of parsedScripts) {
      const { stub, parsed } = item;
      const summary = buildSummary(stub, role, parsed, animMap);
      writeJson(path.join(this.root, 'metadata/scripts', `${stub.script}.json`), summary);
    }

    if (wantCg) {
      const images = [...new Set<string>(parsedScripts.flatMap(item => item.parsed.scenes.filter((s: any) => s.type === 'image').map((s: any) => s.name)))];
      for (const name of images) await this.ensureSceneImage(name);
    }
    if (wantMotions) {
      for (const spine of spines) await this.ensureSpine(spine);
    }
    if (wantVoices) {
      const voices = new Set<string>();
      for (const item of parsedScripts) for (const name of item.parsed.voices) voices.add(name);
      for (const spine of spines) {
        const anim = animMap.get(spine);
        if (anim) for (const voice of anim.voices) voices.add(voice.file.replace(/\.mp3$/i, ''));
      }
      for (const voice of voices) await this.ensureVoice(voice);
    }
    if (wantStoryJson) {
      const cast = [...new Set<string>(parsedScripts.flatMap(item => item.parsed.cast))];
      for (const id of cast) {
        if (role.id === id && has(this.root, `images/portraits/${id}_0.png`)) continue;
        if (has(this.root, `images/portraits/${id}_0.png`) && has(this.root, `images/portraits/${id}_1.png`)
          && has(this.root, `images/portraits/${id}_2.png`) && has(this.root, `images/portraits/${id}_3.png`)) continue;
        await this.ensurePortraits(id, id, 'cast');
      }
      const bgms = new Set<string>([DEFAULT_BGM]);
      for (const item of parsedScripts) for (const name of item.parsed.bgm) bgms.add(name);
      for (const name of bgms) await this.ensureBgm(name);
      for (const item of parsedScripts) this.buildStory(role, item.stub, item.parsed, animMap);
    }
  }
}

function listJson(dir: string) {
  if (!fs.existsSync(dir)) return [] as string[];
  return fs.readdirSync(dir).filter(name => name.endsWith('.json') && fs.statSync(path.join(dir, name)).isFile());
}

function readMetadataMap(root: string, sub: string) {
  const dir = path.join(root, 'metadata', sub), map = new Map<string, any>();
  for (const name of listJson(dir)) {
    const value = readJson(path.join(dir, name), null);
    if (value) map.set(name.slice(0, -5), value);
  }
  return map;
}

export function buildLibrary(root: string, catalog: any, extraIssues: any[] = []) {
  const scriptMetas = readMetadataMap(root, 'scripts');
  const storyMetas = readMetadataMap(root, 'stories');
  const spineMetas = readMetadataMap(root, 'spines');

  const storyList: any[] = (catalog.stories || []).map((stub: any) => {
    const file = `stories/${stub.script}.json`;
    const saved = storyMetas.get(stub.script);
    if (saved && has(root, file)) {
      return {
        ...stub, ...saved, file, downloaded: true, builtIn: false,
        script: saved.script || file, scriptFormat: saved.scriptFormat || 'json',
        adult: true, tags: saved.tags || ['成人', saved.complete ? '完整' : '不完整']
      };
    }
    const parsed = scriptMetas.get(stub.script);
    let voiceSaved = 0, voiceTotal = 0;
    if (parsed) {
      const files: string[] = parsed.voiceFiles || parsed.voices || [];
      voiceTotal = parsed.voiceTotal ?? files.length;
      voiceSaved = files.filter((name: string) => has(root, `audio/voices/${safeFile(name)}.mp3`)).length;
    }
    return {
      ...stub, file, downloaded: false, complete: false, adult: true,
      dialogue: parsed?.dialogue || 0, voiceTotal, voiceSaved,
      tags: ['成人']
    };
  });
  const storyByScript = new Map<string, any>(storyList.map(story => [story.script, story]));

  const skeletons = new Map<string, any>();
  const skeletonOwners = new Map<string, Set<string>>();
  const characters: any[] = [];

  for (const role of catalog.characters) {
    const ownStubs: any[] = role.stories || [];
    const metas = ownStubs.map(stub => scriptMetas.get(stub.script)).filter(Boolean);
    const scriptsKnown = ownStubs.length > 0 && metas.length === ownStubs.length;

    const portraits: any[] = [];
    for (let index = 0; index < EXPRESSIONS.length; index++) {
      const file = `images/portraits/${role.id}_${index}.png`;
      if (has(root, file)) portraits.push({ phase: `expr${index}`, label: PORTRAIT_LABELS[index], file });
    }
    const icon = has(root, `images/icons/${role.id}.png`) ? `images/icons/${role.id}.png` : null;

    const scenes: any[] = [];
    const seenScenes = new Set<string>();
    const spines: string[] = [];
    const seenSpines = new Set<string>();
    for (const meta of metas) {
      for (const scene of meta.scenes || []) {
        if (!seenScenes.has(scene.name)) { seenScenes.add(scene.name); scenes.push(scene); }
      }
      for (const spine of meta.spines || []) if (!seenSpines.has(spine)) { seenSpines.add(spine); spines.push(spine); }
    }
    const cg: any[] = [];
    for (const scene of scenes) {
      if (scene.type !== 'image') continue;
      const file = `images/cg/${scene.name}`;
      if (has(root, file)) cg.push({ id: scene.name, label: `CG ${cg.length + 1}`, file });
    }

    const motionIds: string[] = [];
    for (const spine of spines) {
      const files = { json: `spine/${spine}/${spine}.json`, atlas: `spine/${spine}/${spine}.atlas`, png: `spine/${spine}/${spine}.png` };
      if (![files.json, files.atlas, files.png].every(rel => has(root, rel))) continue;
      const id = `spine:${spine}`;
      const meta = spineMetas.get(spine);
      const rawAnimations: string[] = meta?.animations || [];
      const defaultAnimation = meta?.defaultAnimation || (rawAnimations.includes('standby_01') ? 'standby_01'
        : rawAnimations.includes('standby_02') ? 'standby_02' : rawAnimations[0] || '');
      const animations = defaultAnimation
        ? [defaultAnimation, ...rawAnimations.filter(name => name !== defaultAnimation)] : rawAnimations;
      const prefix = /^(\d+)_/.exec(spine)?.[1] || role.id;
      if (!skeletons.has(id)) {
        skeletons.set(id, {
          id, kind: 'cg', label: '动态 CG', file: files.json, animations, defaultAnimation,
          character: prefix, characters: [prefix], downloaded: true
        });
        skeletonOwners.set(id, new Set([prefix]));
      }
      const owners = skeletonOwners.get(id)!;
      owners.add(role.id);
      if (!motionIds.includes(id)) motionIds.push(id);
    }

    const voices: any[] = [];
    const seenVoiceFiles = new Set<string>();
    const chapters = ownStubs.map(stub => stub.script).sort((a, b) => {
      const ca = ownStubs.find(s => s.script === a)?.chapter || 0, cb = ownStubs.find(s => s.script === b)?.chapter || 0;
      return ca - cb;
    });
    for (const script of chapters) {
      const meta = scriptMetas.get(script);
      if (!meta) continue;
      const group = `第${meta.chapter}話`;
      let dialogueIndex = 0, playIndex = 0;
      for (const name of meta.voices || []) {
        if (!String(name).startsWith(`${role.id}_`)) continue;
        const file = `audio/voices/${safeFile(name)}.mp3`;
        if (!has(root, file) || seenVoiceFiles.has(file)) continue;
        seenVoiceFiles.add(file);
        dialogueIndex++;
        voices.push({ id: `voice:${name}`, name: `${safeFile(name)}.mp3`, label: `${group} 台詞 ${dialogueIndex}`, group, file });
      }
      for (const play of meta.playVoices || []) {
        if (String(play.charId) !== role.id) continue;
        const file = `audio/voices/${safeFile(play.file.replace(/\.mp3$/i, ''))}.mp3`;
        if (!has(root, file) || seenVoiceFiles.has(file)) continue;
        seenVoiceFiles.add(file);
        playIndex++;
        voices.push({ id: `voice:${play.file}`, name: safeFile(play.file), label: `${group} 演出 ${playIndex}`, group, file });
      }
    }

    const hasStories = ownStubs.length > 0;
    const scenesExist = scenes.some((scene: any) => scene.type === 'image');
    const cgAvailable = scriptsKnown || metas.length ? scenesExist : hasStories;
    const anyVoiceFile = metas.some(meta => (meta.voiceFiles || []).some((name: string) => has(root, `audio/voices/${safeFile(name)}.mp3`)));
    const voiceAvailable = scriptsKnown || metas.length ? (voices.length > 0 || anyVoiceFile) : hasStories;
    const storyAvailable = hasStories;
    const hasDynamicCg = motionIds.length > 0;

    const allStoriesComplete = !hasStories || ownStubs.every(stub => {
      const story = storyByScript.get(stub.script);
      return story?.downloaded === true && story?.complete === true;
    });
    const iconOk = !role.iconAvailable || !!icon;
    const portraitsOk = EXPRESSIONS.every((_, index) => has(root, `images/portraits/${role.id}_${index}.png`));
    const collected = iconOk && portraitsOk && allStoriesComplete;

    characters.push({
      id: role.id, name: role.name, nameAliases: [], resourceId: role.resourceId,
      rarityId: role.rarityId, rarityLabel: role.rarityLabel,
      variants: [], skins: [], styles: [],
      icon: icon || undefined, portraits, cg, motions: motionIds, voices,
      hasDynamicCg, cgAvailable, voiceAvailable, storyAvailable, portraitTotal: EXPRESSIONS.length,
      collected, stories: ownStubs.map(stub => stub.id),
      profile: role.profile || null, artists: []
    });
  }

  for (const skeleton of skeletons.values()) {
    const owners = [...(skeletonOwners.get(skeleton.id) || [])];
    skeleton.characters = owners;
    if (!characters.some(character => character.id === skeleton.character)) skeleton.character = owners[0] || skeleton.character;
  }

  const issues = [...((readJson(path.join(root, 'library/index.json'), {})?.issues) || []), ...extraIssues].slice(-200);
  const totalVoices = characters.reduce((sum, character) => sum + character.voices.length, 0);
  const totalCg = characters.reduce((sum, character) => sum + character.cg.length, 0);
  const totalPortraits = characters.reduce((sum, character) => sum + character.portraits.length, 0);
  const library = {
    version: 1, game: 'tenshoku-maoux', format: 'tenshoku-maoux-library',
    generated: new Date().toISOString(),
    characters, images: [], audio: [], skeletons: [...skeletons.values()], stories: storyList,
    issues, stats: {
      characters: characters.length,
      collected: characters.filter(character => character.collected).length,
      icons: characters.filter(character => character.icon).length,
      portraits: totalPortraits,
      cg: totalCg,
      motions: skeletons.size,
      voices: totalVoices,
      stories: storyList.length,
      savedStories: storyList.filter(story => story.downloaded && story.complete).length,
      downloadedStories: storyList.filter(story => story.downloaded).length,
      dynamicCharacters: characters.filter(character => character.hasDynamicCg).length
    }
  };
  writeJson(path.join(root, 'library/index.json'), library);
  return { library, issues };
}

export async function collectExtract(root: string, options: any) {
  const catalog = readCatalog(root);
  const roles: string[] = options.roles || [];
  const scope: string = options.scope || 'all';
  const fetchResource = options.fetchResource;
  const onProgress = options.onProgress || (() => {});
  const collector = new Collector(root, catalog, fetchResource, onProgress);
  await collector.init();
  const selected = catalog.characters.filter((role: any) => roles.includes(role.id));
  try {
    for (const role of selected) {
      onProgress({ phase: scope === 'portraits' ? 'portraits' : scope === 'cg' ? 'cg' : scope === 'motions' ? 'motions' : scope === 'voices' ? 'voices' : scope === 'stories' ? 'scripts' : 'portraits' });
      await collector.processRole(role, scope);
    }
  } catch (error: any) {
    collector.issue('collection', error);
  }
  onProgress({ phase: 'indexing' });
  const { library } = buildLibrary(root, catalog, collector.issues);
  return { library, issues: collector.issues, targets: collector.targets, checked: collector.checked, failed: collector.failed };
}

export async function extract(root: string, progress = (_state: any) => {}) {
  const catalog = readCatalog(root);
  progress({ phase: 'indexing' });
  const { library } = buildLibrary(root, catalog);
  progress({ phase: 'done', stats: library.stats });
  return library;
}

export { EXPRESSIONS, PORTRAIT_LABELS };
