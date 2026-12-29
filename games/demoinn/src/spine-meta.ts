import fs from 'node:fs';
import path from 'node:path';
import { BaseTexture } from 'pixi.js';
import { TextureAtlas } from '@pixi-spine/base';
import {
  AtlasAttachmentLoader, SkeletonBinary, MeshAttachment, RegionAttachment,
} from '@pixi-spine/runtime-4.0';

export interface ModelAssets {
  kind: string;
  skel: string;
  atlas: string;
  pages: Array<{ name: string; file: string; pma?: boolean }>;
  animations: string[];
  skins?: string[];
  defaultAnimation: string;
  defaultSkin?: string;
  width?: number;
  height?: number;
}

type PatchableAttachment = { updateRegion?: () => void };

export function readSpineAnimations(outDir: string): { animations: string[]; skins: string[]; width: number; height: number } {
  // SAFETY: spine-core 4.0 MeshAttachment/RegionAttachment both define updateRegion at runtime (d.ts omits it on base chain).
  const meshProto = MeshAttachment.prototype as unknown as PatchableAttachment;
  // SAFETY: same runtime invariant as meshProto above.
  const regionProto = RegionAttachment.prototype as unknown as PatchableAttachment;
  const origMesh = meshProto.updateRegion;
  const origRegion = regionProto.updateRegion;
  try {
    const skelFile = path.join(outDir, 'model.skel');
    const atlasFile = path.join(outDir, 'model.atlas');
    if (!fs.existsSync(skelFile) || !fs.existsSync(atlasFile)) return { animations: [], skins: [], width: 0, height: 0 };
    meshProto.updateRegion = () => {};
    regionProto.updateRegion = () => {};
    const atlas = new TextureAtlas(fs.readFileSync(atlasFile, 'utf8'), (_name: string, done: (tex: BaseTexture) => void) => {
      done(new BaseTexture());
    });
    const loader = new AtlasAttachmentLoader(atlas);
    const sd = new SkeletonBinary(loader).readSkeletonData(new Uint8Array(fs.readFileSync(skelFile)));
    return {
      animations: sd.animations.map((a: { name: string }) => a.name),
      skins: (sd.skins || []).map((s: { name: string }) => s.name),
      width: Number(sd.width || 0),
      height: Number(sd.height || 0),
    };
  } catch {
    return { animations: [], skins: [], width: 0, height: 0 };
  } finally {
    meshProto.updateRegion = origMesh;
    regionProto.updateRegion = origRegion;
  }
}

/** Pick best animation from Spine 4.0 model for t[11] ('' | '1'..'7' | '2_idle' etc.) and t[17] key suffix. */
export function pickModelAnimation(
  anims: string[], wanted: string, fallback: string, kind: string, modelKey: string,
): string {
  if (!anims.length) return '';
  const lower = new Map(anims.map(a => [a.toLowerCase(), a]));
  const cleanW = String(wanted || '').trim();
  const normW = cleanW === 'None' || cleanW === '0' ? '' : cleanW;

  if (normW) {
    const candidates = [normW];
    if (/^\d+$/.test(normW)) {
      candidates.push(`${normW}_idle`, normW.padStart(2, '0'), `${normW}_hurt`, `idle_${normW}`);
    }
    for (const c of candidates) {
      const hit = lower.get(c.toLowerCase());
      if (hit) return hit;
    }
    const n = Number(normW);
    if (Number.isFinite(n) && n > 0) {
      const num = anims.find(a => a.startsWith(`${n}_`) || (kind === 'cg' && a === String(n).padStart(2, '0')));
      if (num) return num;
    }
  }
  if (kind === 'portrait') {
    const m = /_(\d)$/.exec(modelKey);
    const idx = m ? m[1] : '1';
    const pref = `${idx}_idle`;
    if (lower.has(pref)) return lower.get(pref)!;
  }
  if (fallback && anims.includes(fallback)) return fallback;
  return anims[0];
}
