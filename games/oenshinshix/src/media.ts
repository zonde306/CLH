import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';
import type { CocosBundle } from './cocos.ts';
import { coalesceByKey, ensureDir, fileExists, readJson, writeJsonPretty, writeFileAtomic } from './source.ts';

export const safeName = (s: unknown) => String(s ?? '').replace(/[^0-9A-Za-z_.-]/g, '_') || 'unknown';
export const libraryDir = (root: string) => path.join(root, 'library');

export interface SpriteEntry { file: string; w: number; h: number; ox: number; oy: number }
export interface StoryManifest {
  bg: Record<string, SpriteEntry>;
  still: Record<string, SpriteEntry>;
  sprite: Record<string, SpriteEntry>;
  chara: Record<string, string>;
  stillAnim: Record<string, string>;
  bgm: Record<string, string>;
  se: Record<string, string>;
  vo: Record<string, string>;
}

export function emptyManifest(): StoryManifest {
  return { bg: {}, still: {}, sprite: {}, chara: {}, stillAnim: {}, bgm: {}, se: {}, vo: {} };
}

export function mergeManifest(a: Partial<StoryManifest> | null | undefined, b: Partial<StoryManifest> | null | undefined): StoryManifest {
  const out = emptyManifest();
  for (const k of Object.keys(out) as (keyof StoryManifest)[]) {
    Object.assign(out[k] as Record<string, unknown>, (a as any)?.[k] || {}, (b as any)?.[k] || {});
  }
  return out;
}

/** 计算剧本的对话句数与语音总数（统计唯一语音 ID）。 */
export function scriptStats(script: { tokenData?: any[]; loadData?: any[] }) {
  const tokens = Array.isArray(script?.tokenData) ? script.tokenData : [];
  const load = Array.isArray(script?.loadData) ? script.loadData : [];
  let dialogue = 0;
  let clicks = 0;
  for (const t of tokens) {
    if (t?.type === 0 && t?.message && (t.textType === 0 || t.textType === 1)) dialogue++;
    if (t?.type === 1 && t.commandIdx === 15) clicks++;
  }
  if (!dialogue && clicks) dialogue = clicks;
  const voices = new Set<string>();
  for (const l of load) {
    if (Number(l?.type) === 6) {
      const v = String(l.id ?? l.name ?? '');
      if (v) voices.add(v);
    }
  }
  for (const t of tokens) {
    if (t?.type === 1 && t.commandIdx === 12 && Array.isArray(t.params) && String(t.params[0]) === 'vo' && t.params[3] !== undefined) {
      voices.add(String(t.params[3]));
    }
  }
  return { dialogue, voiceTotal: voices.size, voices: [...voices] };
}

/** 读取/下载并缓存剧本原始 JSON（{tokenData, loadData}）。 */
export async function loadScriptData(bundle: CocosBundle, root: string, scriptId: string, uidxHint?: number): Promise<{ tokenData: any[]; loadData: any[] } | null> {
  const cacheFile = path.join(root, 'cache/scripts', `${safeName(scriptId)}.json`);
  const cached = readJson<any>(cacheFile, null);
  if (cached && Array.isArray(cached.tokenData)) return cached;
  const uidx = uidxHint !== undefined ? uidxHint : (bundle.pathToUidx.get(`adventure/json/${scriptId}`) ?? bundle.findUidx(`adventure/json/${scriptId}`));
  if (!uidx) return null;
  const asset = await bundle.getAsset(uidx);
  const j = asset?.json || (asset?.tokenData ? asset : null);
  if (!j || !Array.isArray(j.tokenData)) return null;
  const data = { tokenData: j.tokenData, loadData: Array.isArray(j.loadData) ? j.loadData : [] };
  writeFileAtomic(cacheFile, JSON.stringify(data));
  return data;
}

function sfObjectSync(bundle: CocosBundle, sfRef: any): any {
  if (!sfRef) return null;
  if (typeof sfRef === 'object' && sfRef.__uuid__) return sfObjectSync(bundle, sfRef.__uuid__);
  if (typeof sfRef === 'object') return sfRef;
  return bundle.refSync(sfRef);
}

async function sfObjectAsync(bundle: CocosBundle, sfRef: any): Promise<any> {
  if (!sfRef) return null;
  if (typeof sfRef === 'object' && sfRef.__uuid__) return sfObjectAsync(bundle, sfRef.__uuid__);
  if (typeof sfRef === 'object' && (sfRef.rect || sfRef._data)) return sfRef;
  const key = String(sfRef).split('@')[0];
  const u = bundle.uuidToUidx.get(key) ?? bundle.uuidToUidx.get(String(sfRef));
  if (u !== undefined) return bundle.getAsset(u);
  return null;
}

function nodeChildren(n: any): any[] {
  if (!n || !Array.isArray(n._children)) return [];
  return n._children.filter(Boolean);
}

const PREFAB_SCALE_ADJUST_Y = -330;
const MODEL_FORMAT_VERSION = 2; // v2: 修复 AutoAtlas rotated 表情差分旋转

/** 从立绘 Prefab 构建分层模型 JSON，并合成一张预览立绘用于图鉴。 */
const modelInFlight = new Map<string, Promise<{ model: any; relPath: string } | null>>();

export function buildCharacterModel(bundle: CocosBundle, root: string, assetId: string): Promise<{ model: any; relPath: string } | null> {
  return coalesceByKey(modelInFlight, path.resolve(libraryDir(root), 'chara', safeName(assetId)), () => buildCharacterModelInner(bundle, root, assetId));
}

async function buildCharacterModelInner(bundle: CocosBundle, root: string, assetId: string): Promise<{ model: any; relPath: string } | null> {
  const sid = safeName(assetId);
  const modelRel = `chara/${sid}/model.json`;
  const modelFile = path.join(libraryDir(root), modelRel);
  const existing = readJson<any>(modelFile, null);
  if (existing && Array.isArray(existing.bodies) && existing.version === MODEL_FORMAT_VERSION) return { model: existing, relPath: modelRel };
  const needRebuildPreview = !existing || existing.version !== MODEL_FORMAT_VERSION;

  const prefabUidx = bundle.pathToUidx.get(`adventure/prefab/character/${assetId}`)
    ?? bundle.findUidx(`adventure/prefab/character/${assetId}`, 'adventure/prefab/character/');
  if (!prefabUidx) return null;

  const prefab = await bundle.getAsset(prefabUidx);
  if (!prefab) return null;
  const rootNode = prefab.data || prefab;

  // 收集所有内部 SF 引用并预加载
  const refUids = new Set<number>([prefabUidx]);
  for (const u of bundle.collectUuidsFromNode(rootNode)) refUids.add(u);
  const explicitUids: number[] = [];
  for (const n of allNodes(rootNode)) {
    for (const c of nodeComponents(n, bundle)) {
      if (Array.isArray(c?.emotionSpriteFrames)) {
        for (const r of c.emotionSpriteFrames) {
          const u = uuidUidx(bundle, r);
          if (u !== null) explicitUids.push(u);
        }
      }
      if (c?._spriteFrame) {
        const u = uuidUidx(bundle, c._spriteFrame);
        if (u !== null) explicitUids.push(u);
      }
    }
  }
  await bundle.preload([...refUids, ...explicitUids]);

  const bodies: { ref: any; tx: number; ty: number; sfUidx: number | null }[] = [];
  const customComps: any[] = [];
  const emotionNodes: { tx: number; ty: number; sfRef: any }[] = [];

  for (const n of allNodes(rootNode)) {
    const comps = nodeComponents(n, bundle);
    const spriteComp = comps.find(c => c && c.__type__ === 'cc.Sprite');
    const tx = Array.isArray(n?._trs) ? Number(n._trs[0] || 0) : 0;
    const ty = Array.isArray(n?._trs) ? Number(n._trs[1] || 0) : 0;
    for (const c of comps) {
      if (c && Array.isArray(c.emotionSpriteFrames) && !customComps.includes(c)) customComps.push(c);
    }
    const name = String(n?._name || '');
    if (name.startsWith('body') && spriteComp?._spriteFrame) {
      bodies.push({ ref: spriteComp._spriteFrame, tx, ty, sfUidx: uuidUidx(bundle, spriteComp._spriteFrame) });
    } else if (name.startsWith('emotion') && spriteComp?._spriteFrame) {
      emotionNodes.push({ tx, ty, sfRef: spriteComp._spriteFrame });
    }
  }

  const outBodies: any[] = [];
  for (const b of bodies) {
    const sfObj = sfObjectSync(bundle, b.ref) || await sfObjectAsync(bundle, b.ref);
    const meta = bundle.spriteFrameMeta(sfObj);
    if (!meta) continue;
    const sfUidx = b.sfUidx ?? `u${bodies.indexOf(b)}_${sfObj?.name || ''}`;
    const frameRel = `media/frames/sf_${sfUidx}.webp`;
    await bundle.extractSpriteFrame(sfObj, path.join(libraryDir(root), frameRel), 'webp', 90, meta.rotated);
    const [ox, oy] = meta.offset;
    outBodies.push({
      file: frameRel,
      cx: b.tx + ox, cy: b.ty + PREFAB_SCALE_ADJUST_Y + oy,
      w: meta.rect[2], h: meta.rect[3]
    });
  }

  const outEmotions: any[] = [];
  const cc0 = customComps[0];
  if (cc0 && cc0.emotionSpriteFrames.length) {
    const positions: any[] = Array.isArray(cc0.emotionPositions) ? cc0.emotionPositions : [];
    for (let i = 0; i < cc0.emotionSpriteFrames.length; i++) {
      const ref = cc0.emotionSpriteFrames[i];
      const sfObj = sfObjectSync(bundle, ref) || await sfObjectAsync(bundle, ref);
      const meta = bundle.spriteFrameMeta(sfObj);
      if (!meta) { outEmotions.push(null); continue; }
      const sfUidx = uuidUidx(bundle, ref) ?? `e${i}_${meta.name}`;
      const frameRel = `media/frames/sf_${sfUidx}.webp`;
      await bundle.extractSpriteFrame(sfObj, path.join(libraryDir(root), frameRel), 'webp', 90, meta.rotated);
      const pos = positions[i] || emotionNodes[0] || { x: 0, y: 307.5 };
      const px = Number(pos.x ?? 0), py = Number(pos.y ?? 0);
      const [ox, oy] = meta.offset;
      outEmotions.push({
        file: frameRel, cx: px + ox, cy: py + PREFAB_SCALE_ADJUST_Y + oy,
        w: meta.rect[2], h: meta.rect[3],
        zeroBody: px === 0 && py === 800
      });
    }
  } else {
    for (const e of emotionNodes) {
      const sfObj = sfObjectSync(bundle, e.sfRef) || await sfObjectAsync(bundle, e.sfRef);
      const meta = bundle.spriteFrameMeta(sfObj);
      if (!meta) { outEmotions.push(null); continue; }
      const sfUidx = uuidUidx(bundle, e.sfRef) ?? `en${outEmotions.length}_${meta.name}`;
      const frameRel = `media/frames/sf_${sfUidx}.webp`;
      await bundle.extractSpriteFrame(sfObj, path.join(libraryDir(root), frameRel), 'webp', 90, meta.rotated);
      const [ox, oy] = meta.offset;
      outEmotions.push({ file: frameRel, cx: e.tx + ox, cy: e.ty + PREFAB_SCALE_ADJUST_Y + oy, w: meta.rect[2], h: meta.rect[3], zeroBody: false });
    }
  }

  if (!outBodies.length && !outEmotions.some(Boolean)) return null;

  // 合成预览立绘（720x1000）
  const previewRel = `media/portraits/model_${sid}.webp`;
  const previewAbs = path.join(libraryDir(root), previewRel);
  if (needRebuildPreview || !fileExists(previewAbs)) {
    try {
      const scale = 0.5, originX = 360, originY = 525;
      const defaultEmo = outEmotions.find(Boolean) || null;
      const layers: OverlayOptions[] = [];
      const items = defaultEmo ? [...outBodies, defaultEmo] : [...outBodies];
      for (const it of items) {
        if (!it) continue;
        const w = Math.max(1, Math.round(it.w * scale)), h = Math.max(1, Math.round(it.h * scale));
        const left = Math.round(originX + it.cx * scale - w / 2);
        const top = Math.round(originY - it.cy * scale - h / 2);
        if (left < 0 || top < 0 || left + w > 720 || top + h > 1000) continue;
        const input = await sharp(path.join(libraryDir(root), it.file)).resize(w, h).png().toBuffer();
        layers.push({ input, left, top });
      }
      if (layers.length) {
        const buf = await sharp({ create: { width: 720, height: 1000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
          .composite(layers).webp({ quality: 88 }).toBuffer();
        writeFileAtomic(previewAbs, buf);
      }
    } catch { /* preview 失败不影响主流程 */ }
  }

  const model = { version: MODEL_FORMAT_VERSION, id: sid, assetId: String(assetId), bodies: outBodies, emotions: outEmotions, preview: fileExists(previewAbs) ? previewRel : null };
  writeJsonPretty(modelFile, model);
  return { model, relPath: modelRel };
}

function uuidUidx(bundle: CocosBundle, ref: any): number | null {
  if (typeof ref !== 'string') return null;
  return bundle.uuidToUidx.get(ref.split('@')[0]) ?? bundle.uuidToUidx.get(ref) ?? null;
}

function allNodes(rootNode: any): any[] {
  const out: any[] = [];
  const seen = new Set<any>();
  const walk = (n: any) => {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    out.push(n);
    for (const ch of nodeChildren(n)) {
      if (typeof ch === 'object') walk(ch);
    }
  };
  walk(rootNode);
  return out;
}

function nodeComponents(n: any, bundle: CocosBundle): any[] {
  if (!Array.isArray(n?._components)) return [];
  return n._components.map((c: any) => (typeof c === 'string' ? bundle.refSync(c) : c)).filter(Boolean);
}

/** 解析背景 / 静态立绘 CG / 精灵的 SpriteFrame。 */
export async function buildSpriteAsset(
  bundle: CocosBundle,
  root: string,
  kind: 'bg' | 'still' | 'sprite',
  assetId: string,
  cacheMap?: Map<string, any>
): Promise<{ entry: any; meta: any } | null> {
  const ck = `${kind}:${assetId}`;
  if (cacheMap?.has(ck)) return cacheMap.get(ck);
  const result = await doBuildSpriteAsset(bundle, root, kind, assetId);
  cacheMap?.set(ck, result);
  return result;
}

async function doBuildSpriteAsset(bundle: CocosBundle, root: string, kind: 'bg' | 'still' | 'sprite', assetId: string) {
  let uidx = findSpriteFrameUidx(bundle, kind, assetId);
  if (!uidx) return null;
  const sfObj = await bundle.getAsset(uidx);
  const meta = bundle.spriteFrameMeta(sfObj);
  if (!meta || !meta.texUidx) return null;
  const sk = safeName(assetId);
  const format = kind === 'bg' ? 'jpeg' : 'webp';
  const ext = kind === 'bg' ? 'jpg' : 'webp';
  const relFile = `media/${kind}/${sk}.${ext}`;
  const r = await bundle.extractSpriteFrame(sfObj, path.join(libraryDir(root), relFile), format, 90);
  if (!r) return null;
  const entry = { file: relFile, w: meta.rect[2], h: meta.rect[3], ox: meta.offset[0], oy: meta.offset[1] };
  return { entry, meta };
}

export function findSpriteFrameUidx(bundle: CocosBundle, kind: 'bg' | 'still' | 'sprite', assetId: string): number | null {
  const exact = kind === 'bg'
    ? [`sprite/bg/illust/${assetId}`, `adventure/sprite/bg/${assetId}`, `adventure/sprite/background/${assetId}`, `sprite/bg/${assetId}`]
    : kind === 'still'
      ? [`adventure/sprite/still/${assetId}`, `sprite/still/${assetId}`, `adventure/sprite/${assetId}`]
      : [`adventure/sprite/sprite/${assetId}`, `adventure/sprite/${assetId}`, `sprite/${assetId}`];
  for (const p of exact) {
    const u = bundle.pathToUidx.get(p);
    if (u !== undefined && bundle.typeName(u) === 'cc.SpriteFrame') return u;
  }
  const suffix = `/${assetId}`;
  let fallback: number | null = null;
  for (const [p, u] of bundle.pathToUidx) {
    if (!p.endsWith(suffix)) continue;
    if (bundle.typeName(u) !== 'cc.SpriteFrame') continue;
    if (p.includes('stillAnimation/') || p.includes('illust_unit/')) continue;
    if (p.startsWith('sprite/') || p.startsWith('adventure/')) return u;
    if (fallback === null) fallback = u;
  }
  return fallback;
}

/** 构建 H 场景静画帧动画（wait1/wait2/fin + 40 帧 anim1 + 40 帧 anim2）。 */
const animInFlight = new Map<string, Promise<{ relPath: string; data: any } | null>>();

export function buildStillAnimation(bundle: CocosBundle, root: string, animId: unknown): Promise<{ relPath: string; data: any } | null> {
  return coalesceByKey(animInFlight, path.resolve(libraryDir(root), 'media/stillAnim', safeName(animId)), () => buildStillAnimationInner(bundle, root, animId));
}

async function buildStillAnimationInner(bundle: CocosBundle, root: string, animId: unknown): Promise<{ relPath: string; data: any } | null> {
  const sid = safeName(animId);
  const rel = `media/stillAnim/${sid}/anim.json`;
  const abs = path.join(libraryDir(root), rel);
  const cached = readJson<any>(abs, null);
  if (cached && Array.isArray(cached.anim1)) return { relPath: rel, data: cached };

  const base = `adventure/sprite/stillAnimation/st_${animId}`;
  if (!bundle.pathToUidx.get(`${base}/wait1`)) return null;

  const a1Sources = new Map<string, string>(), a2Sources = new Map<string, string>();
  const toPreload: number[] = [];
  for (let i = 1; i <= 14; i++) {
    const u = bundle.pathToUidx.get(`${base}/output${i}`);
    if (!u) continue;
    const at = await bundle.getAsset(u);
    const frames = at?._spriteFrames || {};
    const target = i <= 7 ? a1Sources : a2Sources;
    for (const [k, v] of Object.entries(frames)) {
      if (typeof v === 'string') {
        target.set(k, v);
        const su = uuidUidx(bundle, v);
        if (su !== null) toPreload.push(su);
      }
    }
  }
  await bundle.preload(toPreload);

  const outDir = path.join(libraryDir(root), 'media/stillAnim', sid);
  ensureDir(outDir);
  const anim1Files: (string | null)[] = Array.from({ length: 40 }, () => null);
  const anim2Files: (string | null)[] = Array.from({ length: 40 }, () => null);
  for (const v of a1Sources.values()) { const u = uuidUidx(bundle, v); if (u !== null) toPreload.push(u); }
  for (const v of a2Sources.values()) { const u = uuidUidx(bundle, v); if (u !== null) toPreload.push(u); }
  await bundle.preload(toPreload);

  for (const [k, ref] of a1Sources) {
    const idx = Number(k);
    if (!(idx >= 0 && idx < 40)) continue;
    const relF = `media/stillAnim/${sid}/a1_${idx}.jpg`;
    const sfObj = sfObjectSync(bundle, ref);
    if (sfObj) await bundle.extractSpriteFrame(sfObj, path.join(libraryDir(root), relF), 'jpeg', 88);
    if (fileExists(path.join(libraryDir(root), relF))) anim1Files[idx] = relF;
  }
  for (const [k, ref] of a2Sources) {
    const idx = Number(k);
    if (!(idx >= 0 && idx < 40)) continue;
    const relF = `media/stillAnim/${sid}/a2_${idx}.jpg`;
    const sfObj = sfObjectSync(bundle, ref);
    if (sfObj) await bundle.extractSpriteFrame(sfObj, path.join(libraryDir(root), relF), 'jpeg', 88);
    if (fileExists(path.join(libraryDir(root), relF))) anim2Files[idx] = relF;
  }
  // 缺帧用最近非空帧补齐，避免黑屏闪烁
  fillMissingFrames(anim1Files);
  fillMissingFrames(anim2Files);

  const extractStill = async (name: string) => {
    const u = bundle.pathToUidx.get(`${base}/${name}`);
    if (!u) return null;
    const sf = await bundle.getAsset(u);
    const relF = `media/stillAnim/${sid}/${name}.jpg`;
    const r = await bundle.extractSpriteFrame(sf, path.join(libraryDir(root), relF), 'jpeg', 92);
    return r && fileExists(path.join(libraryDir(root), relF)) ? relF : null;
  };
  const [wait1, wait2, fin] = await Promise.all([extractStill('wait1'), extractStill('wait2'), extractStill('fin')]);
  if (!wait1) return null;

  const data = { id: sid, unitId: String(animId), wait1, wait2: wait2 || wait1, fin: fin || wait1, anim1: anim1Files, anim2: anim2Files };
  writeJsonPretty(abs, data);
  return { relPath: rel, data };
}

function fillMissingFrames(arr: (string | null)[]) {
  const first = arr.find(Boolean);
  if (!first) return;
  for (let i = 0; i < arr.length; i++) {
    if (!arr[i]) arr[i] = arr.slice(0, i).reverse().find(Boolean) || first;
  }
}

/** 下载音频 Clip（使用持久化索引跳过已下载文件）。 */
export async function buildAudioAsset(
  bundle: CocosBundle,
  root: string,
  kind: 'bgm' | 'se' | 'voice',
  assetId: string,
  scriptId: string,
  audioIndex: Record<string, string>
): Promise<string | null> {
  const uidx = bundle.findAudioUidx(assetId, kind, kind === 'voice' ? scriptId : undefined);
  const libRoot = libraryDir(root);
  if (uidx !== undefined && uidx !== null) {
    const known = audioIndex[String(uidx)];
    if (known && fileExists(path.join(libRoot, known))) return known;
  }
  const subDir = kind === 'voice' ? `media/audio/voice/${safeName(scriptId)}` : `media/audio/${kind}`;
  const absDir = path.join(libRoot, subDir);
  ensureDir(absDir);
  const baseName = safeName(assetId);
  // 如果同名音频已存在（任意扩展名）直接复用
  for (const e of ['.mp3', '.ogg', '.wav']) {
    const cand = path.join(absDir, `${baseName}${e}`);
    if (fileExists(cand)) {
      const rel = `${subDir}/${baseName}${e}`;
      if (uidx !== undefined && uidx !== null) audioIndex[String(uidx)] = rel;
      return rel;
    }
  }
  if (uidx === undefined || uidx === null) return null;
  const absFile = await bundle.downloadAudioClip(uidx, absDir, baseName);
  if (!absFile) return null;
  const rel = path.relative(libRoot, absFile).replace(/\\/g, '/');
  audioIndex[String(uidx)] = rel;
  return rel;
}
