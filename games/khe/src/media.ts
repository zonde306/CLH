import fs from 'node:fs';
import path from 'node:path';
import { fetchEncryptedBinDecrypted, ensureSession, readMediaCache, recordMediaCache } from './khe-api.ts';
import type { MediaCacheEntry } from './khe-api.ts';
import { sniffExtAndMime, writeAtomic } from './source.ts';

const inflight = new Map<string, Promise<{ entry: MediaCacheEntry; absPath: string }>>();

function cachedEntryIfValid(root: string, keyPath: string): { entry: MediaCacheEntry; absPath: string } | null {
  const entry = readMediaCache(root)[keyPath];
  if (!entry) return null;
  const absPath = path.join(root, 'library', entry.rel);
  try {
    if (fs.existsSync(absPath) && fs.statSync(absPath).size > 0) return { entry, absPath };
  } catch { /* ignore */ }
  return null;
}

/** 下载并按需解密 .bin 图片/音频，落盘到 library/cdn/... 并登记 media-cache。 */
export function ensureMediaFile(root: string, keyPath: string): Promise<{ entry: MediaCacheEntry; absPath: string }> {
  const kp = String(keyPath || '').trim();
  if (!kp) return Promise.reject(new Error('资源 keyPath 为空'));
  const hit = cachedEntryIfValid(root, kp);
  if (hit) return Promise.resolve(hit);
  if (inflight.has(kp)) return inflight.get(kp)!;

  const p = (async () => {
    const again = cachedEntryIfValid(root, kp);
    if (again) return again;
    const session = await ensureSession(root);
    const dec = await fetchEncryptedBinDecrypted(root, session, kp);
    const { ext, mime } = sniffExtAndMime(dec, kp);
    const hasGoodExt = /\.(png|jpe?g|webp|gif|mp3|m4a|wav|ogg)$/i.test(kp);
    const rel = `cdn/${kp}${hasGoodExt ? '' : `.${ext}`}`;
    const absPath = path.join(root, 'library', rel);
    writeAtomic(absPath, dec);
    let kind: MediaCacheEntry['kind'] = 'other';
    if (mime.startsWith('image/')) kind = 'image';
    else if (mime.startsWith('audio/')) kind = 'audio';
    const entry: MediaCacheEntry = {
      rel,
      ext,
      mime,
      size: dec.length,
      kind,
      updatedAt: new Date().toISOString()
    };
    recordMediaCache(root, kp, entry);
    return { entry, absPath };
  })().finally(() => {
    inflight.delete(kp);
  });

  inflight.set(kp, p);
  return p;
}
