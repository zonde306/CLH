import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas, AtlasAttachmentLoader, SkeletonBinary, Physics } from '@esotericsoftware/spine-core';
import { Spine } from '@esotericsoftware/spine-pixi-v7/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi-v7/dist/SpineTexture.js';

PIXI.Assets.setPreferences({ preferCreateImageBitmap: false });

const mediaPromises = new Map<string, Promise<any>>();

export const assetUrl = (assetRoot: string, rel: string): string =>
  new URL(String(rel || '').split('/').map(encodeURIComponent).join('/'), new URL(assetRoot || 'library/', location.href)).href;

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

export interface LoadedSpineAsset {
  skeletonData: any;
}

const skelCache = new Map<string, Promise<LoadedSpineAsset>>();

export function loadSpineAsset(cacheKey: string, skelUrl: string, atlasUrl: string): Promise<LoadedSpineAsset> {
  if (skelCache.has(cacheKey)) return skelCache.get(cacheKey)!;
  const promise = (async () => {
    const [skelResp, atlasResp] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
    if (!skelResp.ok || !atlasResp.ok) throw new Error('Spine 文件读取失败');
    const atlas = new TextureAtlas(await atlasResp.text());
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
      throw err;
    }
    const reader = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
    const skeletonData = reader.readSkeletonData(new Uint8Array(await skelResp.arrayBuffer()));
    return { skeletonData };
  })();
  skelCache.set(cacheKey, promise);
  promise.catch(() => skelCache.delete(cacheKey));
  return promise;
}

export function createSpine(skeletonData: any): any {
  const sp = new Spine({ skeletonData });
  try {
    sp.skeleton.setToSetupPose();
    sp.skeleton.setSlotsToSetupPose();
    sp.skeleton.updateWorldTransform(Physics.update);
  } catch { /* ignore */ }
  return sp;
}

export function stepSpinePose(spine: any) {
  if (!spine?.skeleton) return;
  try {
    spine.state.update(0);
    spine.state.apply(spine.skeleton);
    spine.skeleton.updateWorldTransform(Physics.update);
  } catch { /* ignore */ }
}
