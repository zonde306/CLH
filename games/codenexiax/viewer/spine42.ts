import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas, AtlasAttachmentLoader, SkeletonBinary } from '@esotericsoftware/spine-core';
import type { SkeletonData } from '@esotericsoftware/spine-core';
import { Spine } from '@esotericsoftware/spine-pixi-v7/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi-v7/dist/SpineTexture.js';

export { Spine };

export interface SpineMediaBody {
  kind?: string;
  skel: string;
  atlas: string;
  pages?: string[];
}

export interface LoadedSpine42 {
  skeletonData: SkeletonData;
  animations: string[];
}

export function assetUrl(assetRoot: string, rel: string): string {
  const encoded = String(rel || '').split('/').map(encodeURIComponent).join('/');
  return new URL(encoded, new URL(assetRoot || 'library/', location.href)).href;
}

interface SpineCacheEntry {
  skeletonData: SkeletonData;
  animations: string[];
  textures: PIXI.Texture[];
}

const cache = new Map<string, Promise<SpineCacheEntry>>();

function loadTexture(url: string, pma: boolean): Promise<PIXI.Texture> {
  return new Promise((resolve, reject) => {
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
}

async function buildSpineEntry(skelUrl: string, atlasUrl: string): Promise<SpineCacheEntry> {
  const [skelRes, atlasRes] = await Promise.all([fetch(skelUrl), fetch(atlasUrl)]);
  if (!skelRes.ok || !atlasRes.ok) throw new Error(`Spine 文件读取失败（${skelRes.status}/${atlasRes.status}）`);
  const skelBytes = new Uint8Array(await skelRes.arrayBuffer());
  const atlasText = (await atlasRes.text()).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const atlas = new TextureAtlas(atlasText);
  const textures: PIXI.Texture[] = [];
  try {
    const atlasDir = new URL('.', atlasUrl).href;
    for (const page of atlas.pages) {
      if (!/^[\w.-]+\.(png|jpg|jpeg)$/i.test(page.name)) throw new Error(`非法图集纹理名：${page.name}`);
      const tex = await loadTexture(new URL(page.name, atlasDir).href, Boolean(page.pma));
      textures.push(tex);
      page.setTexture(SpineTexture.from(tex.baseTexture));
    }
    const binary = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
    const skeletonData = binary.readSkeletonData(skelBytes);
    const animations = (skeletonData.animations || []).map(a => String(a.name));
    return { skeletonData, animations, textures };
  } catch (error) {
    for (const t of textures) t.destroy(true);
    throw error;
  }
}

export function loadSpine42(cacheKey: string, assetRoot: string, media: SpineMediaBody): Promise<SpineCacheEntry> {
  const key = `${cacheKey}|${media.skel}|${media.atlas}`;
  let p = cache.get(key);
  if (!p) {
    p = buildSpineEntry(assetUrl(assetRoot, media.skel), assetUrl(assetRoot, media.atlas)).catch(err => {
      cache.delete(key);
      throw err;
    });
    cache.set(key, p);
  }
  return p;
}

export function safeSetAnimation(sp: Spine, name: string, loop: boolean, anims: string[]): string {
  const available = anims.length ? anims : (sp.skeleton?.data?.animations || []).map(a => a.name);
  const pick = available.includes(name) ? name : (available[0] || '');
  if (pick) {
    try { sp.state.setAnimation(0, pick, loop); } catch { /* ignore */ }
  }
  return pick;
}
