import '@pixi/unsafe-eval';
import * as PIXI from 'pixi.js';
import { TextureAtlas, AtlasAttachmentLoader, SkeletonJson } from '@esotericsoftware/spine-core';
// Import 4.2 classes directly without running the package entry's global Assets registrations.
import { Spine } from '@esotericsoftware/spine-pixi-v7/dist/Spine.js';
import { SpineTexture } from '@esotericsoftware/spine-pixi-v7/dist/SpineTexture.js';

export { Spine };

interface ModelEntry {
  loading: Promise<any>;
  users: number;
  textures: PIXI.Texture[];
  disposeTimer: ReturnType<typeof setTimeout> | null;
  disposed: boolean;
}

const models = new Map<string, ModelEntry>();

function loadTexture(url: string, pma: boolean): Promise<PIXI.Texture> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const base = new PIXI.BaseTexture(img, {
        alphaMode: pma ? PIXI.ALPHA_MODES.PMA : PIXI.ALPHA_MODES.UNPACK,
        mipmap: PIXI.MIPMAP_MODES.POW2,
        scaleMode: PIXI.SCALE_MODES.LINEAR
      });
      resolve(new PIXI.Texture(base));
    };
    img.onerror = () => reject(new Error(`动态 CG 纹理读取失败：${url}`));
    img.src = url;
  });
}

async function buildSpineData(jsonUrl: string, atlasUrl: string, entry: ModelEntry): Promise<any> {
  const [jsonRes, atlasRes] = await Promise.all([fetch(jsonUrl), fetch(atlasUrl)]);
  if (!jsonRes.ok || !atlasRes.ok) throw new Error('动态 CG 骨骼或图集读取失败。');
  const [json, atlasText] = await Promise.all([jsonRes.json(), atlasRes.text()]);
  const atlas = new TextureAtlas(atlasText);
  try {
    const base = typeof window !== 'undefined' && window.location ? window.location.href : 'http://localhost/';
    const atlasDir = new URL('.', new URL(atlasUrl, base)).href;
    for (const page of atlas.pages) {
      if (!/^[\w.-]+\.(png|jpg|jpeg)$/i.test(page.name)) throw new Error(`非法图集纹理名：${page.name}`);
      const tex = await loadTexture(new URL(page.name, atlasDir).href, Boolean(page.pma));
      entry.textures.push(tex);
      page.setTexture(SpineTexture.from(tex.baseTexture));
    }
    const reader = new SkeletonJson(new AtlasAttachmentLoader(atlas));
    return reader.readSkeletonData(json);
  } catch (error) {
    for (const t of entry.textures) t.destroy(true);
    entry.textures = [];
    throw error;
  }
}

export function acquireSpineModel(jsonRel: string, atlasRel: string, assetFn: (rel: string) => string): Promise<{ spineData: any; release: () => void }> {
  const key = `${jsonRel}|${atlasRel}`;
  let entry = models.get(key);
  if (!entry || entry.disposed) {
    const fresh: ModelEntry = { loading: null as any, users: 0, textures: [], disposeTimer: null, disposed: false };
    fresh.loading = buildSpineData(assetFn(jsonRel), assetFn(atlasRel), fresh).catch(error => {
      if (models.get(key) === fresh) models.delete(key);
      throw error;
    });
    models.set(key, fresh);
    entry = fresh;
  }
  const current = entry;
  current.users++;
  if (current.disposeTimer) { clearTimeout(current.disposeTimer); current.disposeTimer = null; }

  let released = false;
  return current.loading.then(spineData => ({
    spineData,
    release: () => {
      if (released) return;
      released = true;
      current.users = Math.max(0, current.users - 1);
      if (current.users > 0 || current.disposed) return;
      current.disposeTimer = setTimeout(() => {
        if (current.users > 0 || current.disposed) return;
        current.disposed = true;
        for (const t of current.textures) t.destroy(true);
        current.textures = [];
        if (models.get(key) === current) models.delete(key);
      }, 20000);
    }
  }));
}

export function animationNamesOf(skeletonData: any): string[] {
  return (skeletonData?.animations || []).map((a: any) => String(a.name));
}
