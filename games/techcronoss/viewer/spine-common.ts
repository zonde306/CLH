import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas, AtlasAttachmentLoader, SkeletonBinary, Skin, Physics } from '@esotericsoftware/spine-core';
// Import directly from dist paths: the package entry point installs global 4.2
// asset loaders that would break other games' Spine 3.x / 4.1 runtimes.
import { Spine } from '@esotericsoftware/spine-pixi-v7/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi-v7/dist/SpineTexture.js';

const mediaPromises = new Map<string, Promise<any>>();

/** Shared in-page media resolver (`library/../api/media-resolve`). */
export function makeMediaResolver(assetRoot: string) {
  const root = assetRoot || 'library/';
  const apiBase = root.replace(/library\/?$/, 'api/media-resolve');
  return (kind: string, u: string): Promise<any> => {
    const key = `${kind}|${u}`;
    if (mediaPromises.has(key)) return mediaPromises.get(key)!;
    const url = `${apiBase}?k=${encodeURIComponent(kind)}&u=${encodeURIComponent(u)}`;
    const p = fetch(url, { cache: 'force-cache' })
      .then(async res => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body || (!body.file && !body.skel)) throw new Error(body?.error || `HTTP ${res.status}`);
        return body;
      })
      .catch(err => { mediaPromises.delete(key); throw err; });
    mediaPromises.set(key, p);
    return p;
  };
}

PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });

export interface LoadedSpineAsset {
  skeletonData: any;
  dispose: () => void;
}

const skelCache = new Map<string, { last: number; promise: Promise<LoadedSpineAsset> }>();
const MAX_CACHE = 24;

function evictSkelCache() {
  if (skelCache.size <= MAX_CACHE) return;
  const entries = [...skelCache.entries()].sort((a, b) => a[1].last - b[1].last);
  for (const [k, entry] of entries) {
    if (skelCache.size <= MAX_CACHE) break;
    skelCache.delete(k);
    entry.promise.then(a => a.dispose()).catch(() => {});
  }
}

const assetUrl = (assetRoot: string, rel: string) =>
  new URL(rel.split('/').map(encodeURIComponent).join('/'), new URL(assetRoot || 'library/', location.href)).href;

export function loadSkeleton42(spineKey: string, assetRoot: string, resolveMedia: (kind: string, u: string) => Promise<any>): Promise<LoadedSpineAsset> {
  const ck = `${assetRoot}|${spineKey}`;
  const hit = skelCache.get(ck);
  if (hit) { hit.last = Date.now(); return hit.promise; }
  const promise = (async () => {
    const res = await resolveMedia('spine', spineKey);
    const skelUrl = assetUrl(assetRoot, res.skel);
    const atlasUrl = assetUrl(assetRoot, res.atlas);
    const [skelResp, atlasResp] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败');
    const atlasText = await atlasResp.text();
    const skelBuf = await skelResp.arrayBuffer();
    const atlas = new TextureAtlas(atlasText);
    const loadedBases: any[] = [];
    try {
      await Promise.all(atlas.pages.map(async page => {
        const pageUrl = new URL(page.name, atlasUrl).href;
        const tex = await PIXI.Assets.load(pageUrl);
        tex.baseTexture.alphaMode = page.pma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK;
        page.setTexture(SpineTexture.from(tex.baseTexture));
        loadedBases.push(tex.baseTexture);
      }));
    } catch (err) {
      loadedBases.forEach(b => { try { b.destroy(); } catch { /* ignore */ } });
      throw err;
    }
    const reader = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
    const skeletonData = reader.readSkeletonData(new Uint8Array(skelBuf));
    return {
      skeletonData,
      dispose: () => {
        for (const b of loadedBases) { try { b.destroy(); } catch { /* ignore */ } }
      },
    };
  })();
  skelCache.set(ck, { last: Date.now(), promise });
  promise.catch(() => skelCache.delete(ck));
  evictSkelCache();
  return promise;
}

export function createSpine(skeletonData: any): any {
  const sp = new Spine({ skeletonData });
  setupBaseSkin(sp);
  return sp;
}

/**
 * TechCronoss portraits keep body/face bones marked `skinRequired` inside component skins
 * (`chara`, `eye`, `eyebrow`, `hair_front`, `mouth`). Using only `default` leaves those bones
 * inactive and collapses every attachment to (0,0). Combine all non-accessory skins so all
 * bones are active. Accessory skins (`add_skin_*`, e.g. sensu fan) are opt-in.
 */
export function buildCombinedSkin(skeletonData: any, addonSkin?: string): any {
  const skin = new Skin(`tcx_comb_${addonSkin || 'base'}`);
  for (const s of skeletonData?.skins || []) {
    if (!/^add_skin_/i.test(s.name)) skin.addSkin(s);
  }
  if (addonSkin) {
    const add = (skeletonData?.skins || []).find((s: any) => s.name === addonSkin);
    if (add) skin.addSkin(add);
  }
  if (!(skeletonData?.skins || []).some((s: any) => !/^add_skin_/i.test(s.name))) {
    const ds = skeletonData?.defaultSkin || skeletonData?.skins?.[0];
    if (ds) skin.addSkin(ds);
  }
  return skin;
}

export function setupBaseSkin(spine: any, addonSkin?: string) {
  if (!spine?.skeleton) return;
  try {
    spine.skeleton.setSkin(buildCombinedSkin(spine.skeleton.data, addonSkin));
    spine.skeleton.setToSetupPose();
    spine.skeleton.setSlotsToSetupPose();
    spine.skeleton.updateWorldTransform(Physics.update);
  } catch { /* ignore */ }
}

export function stepSpinePose(spine: any) {
  if (!spine?.skeleton) return;
  try {
    spine.state.update(0);
    spine.state.apply(spine.skeleton);
    spine.skeleton.updateWorldTransform(Physics.update);
  } catch { /* ignore */ }
}

/** Apply facial expression (`em_*`) on track 0 and matching mouth animation (`mo_*`) on track 1. */
export function applyFace(spine: any, face: string) {
  if (!spine?.skeleton?.data) return;
  const skel = spine.skeleton;
  if (!skel.skin || !String(skel.skin.name || '').startsWith('tcx_comb_')) setupBaseSkin(spine);
  const names: string[] = skel.data.animations.map((a: any) => a.name);
  // Non-portrait skeletons (Assist2D `ac_` or `hs_`) without em_ tracks:
  if (!names.some(n => n.startsWith('em_'))) {
    const wanted = face && names.includes(face) ? face : (names.includes('loop') ? 'loop' : names.includes('Normal') ? 'Normal' : names[0]);
    if (wanted) spine.state.setAnimation(0, wanted, true);
    stepSpinePose(spine);
    return;
  }
  const raw = String(face || 'default').trim();
  if (raw.startsWith('mo_')) {
    const curEye = spine.state.tracks?.[0]?.animation?.name;
    spine.state.setAnimation(0, curEye && names.includes(curEye) ? curEye : (names.includes('em_default') ? 'em_default' : ''), true);
    spine.state.setAnimation(1, names.includes(raw) ? raw : (names.includes('mo_default') ? 'mo_default' : ''), true);
  } else {
    const suffix = raw.replace(/^(em_|mo_)/, '') || 'default';
    const em = names.includes(`em_${suffix}`) ? `em_${suffix}` : 'em_default';
    const mo = names.includes(`mo_${suffix}`) ? `mo_${suffix}` : (names.includes('mo_default') ? 'mo_default' : '');
    if (names.includes(em)) spine.state.setAnimation(0, em, true);
    if (mo) spine.state.setAnimation(1, mo, true);
  }
  stepSpinePose(spine);
}

export function spineSkinNames(skeletonData: any): string[] {
  return (skeletonData?.skins || []).map((s: any) => s.name).filter((n: string) => !!n && /^add_skin_/i.test(n));
}

/** Toggle an accessory skin (add_skin_*) on top of the combined base skin. */
export function setSpineSkin(spine: any, skinName: string, currentFace = '') {
  if (!spine?.skeleton) return;
  try {
    const addon = !skinName || skinName === 'default' ? undefined : skinName;
    setupBaseSkin(spine, addon);
    applyFace(spine, currentFace || 'em_default');
  } catch { /* ignore */ }
}

/** Compute skeleton-space bounds directly (works before PIXI meshes are rendered). */
export function getSkeletonLocalBounds(spine: any) {
  const sk = spine?.skeleton;
  if (!sk) return { x: 0, y: 0, width: 0, height: 0 };
  try {
    stepSpinePose(spine);
    const r = sk.getBoundsRect();
    if (r && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0) {
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
  } catch { /* fall through to vertex scan */ }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const slot of sk.slots || []) {
    const att: any = slot?.getAttachment?.();
    if (!att || typeof att.computeWorldVertices !== 'function' || !slot.bone?.active) continue;
    try {
      const n = (att.worldVerticesLength || 8);
      const arr = new Float32Array(n);
      if (att.constructor?.name === 'MeshAttachment') att.computeWorldVertices(slot, 0, n, arr, 0, 2);
      else att.computeWorldVertices(slot, arr, 0, 2);
      for (let i = 0; i + 1 < n; i += 2) {
        if (arr[i] < minX) minX = arr[i];
        if (arr[i] > maxX) maxX = arr[i];
        if (arr[i + 1] < minY) minY = arr[i + 1];
        if (arr[i + 1] > maxY) maxY = arr[i + 1];
      }
    } catch { /* skip */ }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Fit a Spine instance inside width x height box of a holder container. */
export function fitSpineToBox(spine: any, width: number, height: number, fill = 0.92) {
  if (!spine || width <= 0 || height <= 0) return;
  const b = getSkeletonLocalBounds(spine);
  if (!b || !(b.width > 1) || !(b.height > 1)) return;
  spine.position.set(0, 0);
  spine.scale.set(1, 1);
  const s = Math.min(width / b.width, height / b.height) * fill;
  spine.scale.set(s, s);
  spine.position.set(width / 2 - (b.x + b.width / 2) * s, height / 2 - (b.y + b.height / 2) * s);
}

export const resolveSpineKeyForUnit = (unit: string, kind: string): string => {
  if (!unit) return '';
  if (unit.endsWith('.skel')) return unit;
  if (unit.startsWith('Character/')) return unit.endsWith('.skel') ? unit : `${unit}/${unit.split('/').pop()}.skel`;
  if (kind === 'ac') {
    const stem = unit.startsWith('ac_') ? unit : `ac_${unit}`;
    return `Character/ac/${stem}/${stem}.skel`;
  }
  if (kind === 'hs') {
    const stem = unit.startsWith('hs_') ? unit : `hs_${unit}`;
    return `Character/hs/${stem}/${stem}.skel`;
  }
  const stem = unit.startsWith('st_') ? unit : `st_${unit}`;
  return `Character/st/${stem}/${stem}.skel`;
};
