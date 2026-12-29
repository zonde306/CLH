import fs from 'node:fs';
import path from 'node:path';
import { BUNDLES, libraryDir } from './config.ts';
import { getBundleConfig, findAsset, downloadAsset, type BundleConfig } from './bundles.ts';
import { writeFileAtomic } from './source.ts';

const voiceBundleMem: { main?: BundleConfig; sub?: BundleConfig } = {};

export function iconRelForResHead(resHead: string | number): string {
  return `media/icons/${String(resHead).replace(/[^a-zA-Z0-9_-]/g, '_')}.webp`;
}

export function bgRelForName(name: string): string {
  const clean = String(name || '').replace(/^Bg\//, '').replace(/\.(webp|png|jpg)$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `media/bg/${clean || 'default'}.webp`;
}

export function voiceRelForPath(voiceFullPath: string): string {
  const sub = String(voiceFullPath).replace(/^Voice\//, '').replace(/\.(mp3|m4a|ogg|wav)$/i, '');
  const safe = sub.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `media/voice/${safe}.mp3`;
}

export function cgRelForId(id: string): string {
  return `media/cg/cg-${String(id).replace(/[^a-zA-Z0-9_-]/g, '_')}.webp`;
}

export async function ensureImage(root: string, bundlePath: string, destRel: string): Promise<boolean> {
  const dest = path.join(libraryDir(root), destRel);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return true;
  const cfg = await getBundleConfig(root, BUNDLES.images);
  const loc = findAsset(cfg, BUNDLES.images, bundlePath);
  if (!loc) return false;
  try {
    const buf = await downloadAsset(BUNDLES.images, loc, '.webp');
    writeFileAtomic(dest, buf);
    return true;
  } catch { return false; }
}

export async function ensureVoice(root: string, voiceFullPath: string): Promise<string> {
  const full = voiceFullPath.startsWith('Voice/') ? voiceFullPath : `Voice/${voiceFullPath}`;
  const rel = voiceRelForPath(full);
  const dest = path.join(libraryDir(root), rel);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return rel;
  if (!voiceBundleMem.main) voiceBundleMem.main = await getBundleConfig(root, BUNDLES.voiceMain);
  if (!voiceBundleMem.sub) voiceBundleMem.sub = await getBundleConfig(root, BUNDLES.voiceSub);
  const main = voiceBundleMem.main;
  const sub = voiceBundleMem.sub;
  for (const [bk, cfg] of [[BUNDLES.voiceMain, main], [BUNDLES.voiceSub, sub]] as const) {
    const loc = findAsset(cfg, bk, full);
    if (!loc) continue;
    try {
      const buf = await downloadAsset(bk, loc, '.mp3');
      if (buf.length > 32) {
        writeFileAtomic(dest, buf);
        return rel;
      }
    } catch { /* try next bundle */ }
  }
  return '';
}
