import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas, AtlasAttachmentLoader, SkeletonJson } from '@esotericsoftware/spine-core';
import type { SkeletonData } from '@esotericsoftware/spine-core';
import { Spine } from '@esotericsoftware/spine-pixi-v7/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi-v7/dist/SpineTexture.js';

export { Spine, PIXI };

export interface SpineMediaRef {
  skel: string;
  atlas: string;
}

export interface LoadedSpine42 {
  skeletonData: SkeletonData;
  animations: string[];
  design: { x: number; y: number; width: number; height: number };
}

export function assetUrl(assetRoot: string, rel: string): string {
  const encoded = String(rel || '').split('/').map(encodeURIComponent).join('/');
  return new URL(encoded, new URL(assetRoot || 'library/', location.href)).href;
}

const textureCache = new Map<string, Promise<PIXI.Texture>>();
const entryCache = new Map<string, Promise<LoadedSpine42>>();

function loadTexture(url: string, pma: boolean): Promise<PIXI.Texture> {
  let cached = textureCache.get(url);
  if (cached) return cached;
  cached = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const base = new PIXI.BaseTexture(img, {
        alphaMode: pma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK,
        mipmap: PIXI.MIPMAP_MODES.POW2,
        scaleMode: PIXI.SCALE_MODES.LINEAR,
      });
      resolve(new PIXI.Texture(base));
    };
    img.onerror = () => reject(new Error(`Spine 图集贴图读取失败：${url}`));
    img.src = url;
  });
  textureCache.set(url, cached);
  return cached;
}

async function buildSpineEntry(skelUrl: string, atlasUrl: string): Promise<LoadedSpine42> {
  const [skelRes, atlasRes] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
  if (!skelRes.ok || !atlasRes.ok) throw new Error(`Spine 文件读取失败（${skelRes.status}/${atlasRes.status}）`);
  const json = await skelRes.json();
  const atlasText = (await atlasRes.text()).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const atlas = new TextureAtlas(atlasText);
  for (const page of atlas.pages) {
    if (!/^[\w.-]+\.(png|jpg|jpeg)$/i.test(page.name)) throw new Error(`非法图集纹理名：${page.name}`);
    const tex = await loadTexture(new URL(page.name, new URL('.', atlasUrl).href).href, Boolean(page.pma));
    page.setTexture(SpineTexture.from(tex.baseTexture));
  }
  const reader = new SkeletonJson(new AtlasAttachmentLoader(atlas));
  const skeletonData = reader.readSkeletonData(json);
  const animations = (skeletonData.animations || []).map(a => String(a.name));
  const sk = json.skeleton || {};
  const design = {
    x: Number(sk.x) || 0, y: Number(sk.y) || 0,
    width: Number(sk.width) || 0, height: Number(sk.height) || 0,
  };
  return { skeletonData, animations, design };
}

export function loadSpine42(cacheKey: string, assetRoot: string, media: SpineMediaRef): Promise<LoadedSpine42> {
  const key = `${cacheKey}|${media.skel}|${media.atlas}`;
  let p = entryCache.get(key);
  if (!p) {
    p = buildSpineEntry(assetUrl(assetRoot, media.skel), assetUrl(assetRoot, media.atlas)).catch(err => {
      entryCache.delete(key);
      throw err;
    });
    entryCache.set(key, p);
  }
  return p;
}

export function applySpineAnimation(sp: Spine, name: string, loop = true, intro?: string): string {
  const anims = (sp.skeleton?.data?.animations || []).map(a => a.name);
  const pick = anims.includes(name) ? name : (anims.includes('Normal') ? 'Normal' : (anims[0] || ''));
  if (!pick) return '';
  if (intro && anims.includes(intro) && intro !== pick) {
    sp.state.setAnimation(0, intro, false);
    sp.state.addAnimation(0, pick, loop, 0);
  } else {
    sp.state.setAnimation(0, pick, loop);
  }
  return pick;
}

export function setSpineDim(sp: Spine, dim: boolean): void {
  const tint = dim ? 0x9a9aa8 : 0xffffff;
  Object.assign(sp, { tint });
  for (const child of sp.children) {
    if (child) Object.assign(child, { tint });
  }
}
