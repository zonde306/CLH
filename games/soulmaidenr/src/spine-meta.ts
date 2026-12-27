import fs from 'node:fs';
import path from 'node:path';
import {
  TextureAtlas, AtlasAttachmentLoader, SkeletonBinary, MeshAttachment, RegionAttachment,
} from '@esotericsoftware/spine-pixi/node_modules/@esotericsoftware/spine-core/dist/index.js';

export function readSpineAnimations(outDir: string, skelName: string, atlasName: string): { animations: string[]; width: number; height: number } {
  const origMesh = MeshAttachment.prototype.updateRegion;
  const origRegion = RegionAttachment.prototype.updateRegion;
  try {
    const skelFile = path.join(outDir, skelName);
    const atlasFile = path.join(outDir, atlasName);
    if (!fs.existsSync(skelFile) || !fs.existsSync(atlasFile)) return { animations: [], width: 0, height: 0 };
    // Headless parse: skip texture region lookup while reading bone/slot/animation tables.
    MeshAttachment.prototype.updateRegion = () => {};
    RegionAttachment.prototype.updateRegion = () => {};
    const atlas = new TextureAtlas(fs.readFileSync(atlasFile, 'utf8'));
    const loader = new AtlasAttachmentLoader(atlas);
    const sd = new SkeletonBinary(loader).readSkeletonData(new Uint8Array(fs.readFileSync(skelFile)));
    return {
      animations: sd.animations.map(a => a.name),
      width: Number(sd.width || 0),
      height: Number(sd.height || 0),
    };
  } catch {
    return { animations: [], width: 0, height: 0 };
  } finally {
    MeshAttachment.prototype.updateRegion = origMesh;
    RegionAttachment.prototype.updateRegion = origRegion;
  }
}
