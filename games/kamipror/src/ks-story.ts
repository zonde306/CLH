import fs from 'node:fs';
import path from 'node:path';
import { cdnGet, ksFirstUrl, localLibraryFile, readJson, writeJson } from './source.ts';
import { compileKs } from './ks.ts';

export interface KsStoryMeta {
  id: string;
  title: string;
  scenarioId: string;
  dir6: string;
  character: string;
  characters: string[];
  isR18: boolean;
  file: string; // 'stories/<id>.json' (library-relative)
}

export function isFullKsPayload(data: any): boolean {
  return !!data && data.kind === 'ks' && Array.isArray(data.frames) && data.frames.length > 0;
}

export function readKsStoryIfFull(root: string, file: string): any | null {
  const local = readJson(localLibraryFile(root, file), null);
  return isFullKsPayload(local) ? local : null;
}

/** Fetch first.ks from public CDN (anonymous), compile and persist full story JSON under library/stories. */
export async function ensureKsStory(root: string, fetchResource: any, meta: KsStoryMeta): Promise<{ file: string; data: any }> {
  const existing = readKsStoryIfFull(root, meta.file);
  if (existing) return { file: meta.file, data: existing };

  const res = await cdnGet(fetchResource, ksFirstUrl(meta.dir6), { retries: 3, timeoutMs: 45000 });
  if (res.status !== 200 || !res.buf.length) {
    throw new Error(`剧本文件不可用（${meta.title || meta.scenarioId}，HTTP ${res.status}）。`);
  }
  const compiled = compileKs(res.buf.toString('utf8'), { dir6: meta.dir6 });
  const full = {
    ...compiled,
    id: meta.id,
    title: meta.title,
    scenarioId: meta.scenarioId,
    character: meta.character,
    characters: meta.characters,
    isR18: meta.isR18
  };
  const abs = localLibraryFile(root, meta.file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  writeJson(abs, full);
  return { file: meta.file, data: full };
}
