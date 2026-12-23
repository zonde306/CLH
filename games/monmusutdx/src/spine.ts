import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function pickDefaultAnimation(animations: string[], kind = 'portrait') {
  const preferred = kind === 'cg'
    ? ['Wait', 'Normal', 'Fast', 'loop']
    : ['Emt1_Nor', 'Normal', 'Wait', 'loop'];
  return preferred.find(name => animations.includes(name)) || animations[0] || '';
}

export function spineMetadata(file: string, format: string) {
  const bytes = fs.readFileSync(file);
  if (format === 'json') {
    const data = JSON.parse(bytes.toString('utf8'));
    const animations = Object.keys(data?.animations || {});
    const version = String(data?.skeleton?.spine || data?.skeleton?.hash || '');
    return { version, animations };
  }
  const core = require('@pixi-spine/runtime-3.8');
  const loader = {};
  for (const type of ['Region', 'Mesh', 'Clipping', 'BoundingBox', 'Path', 'Point']) {
    loader['new' + type + 'Attachment'] = (_skin: any, name: string) => new core[type + 'Attachment'](name);
  }
  const data = new core.SkeletonBinary(loader).readSkeletonData(new Uint8Array(bytes));
  const animations = (data.animations || []).map((item: any) => item.name);
  return { version: String(data.version || ''), animations };
}
