import path from 'node:path';
import { busy } from '../../../app/download-lock.ts';
import { getSource, readJson, writeJsonAtomic, type FetchFn, type Source } from './source.ts';
import type { ResolveKind } from './constants.ts';

const SCOPES = new Set(['all', 'portraits', 'stories', 'voices']);
export function collectionScope(scope: string): string {
  const s = String(scope || 'all');
  if (!SCOPES.has(s)) throw new Error(`不支持的收集范围：${s}`);
  return s;
}

export const statusPath = (root: string) => path.join(root, 'state', 'status.json');

export function readStatus(root: string): Record<string, unknown> | null {
  const state = readJson<Record<string, unknown> | null>(statusPath(root), null);
  if (state && state.state === 'running' && !busy(path.join(root, 'state', 'pack.lock'))) {
    state.state = 'interrupted';
  }
  return state;
}

export async function collect(root: string, opts: { roles: string[]; scope?: string; fetchResource: FetchFn }): Promise<void> {
  const scope = collectionScope(opts.scope || 'all');
  const source: Source = getSource(root, opts.fetchResource);
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJson<{ characters?: Array<Record<string, unknown>> }>(indexFile, { characters: [] });
  const allChars = (index.characters || []).filter(c => String(c.id) !== 'main');
  const targets = opts.roles.length ? allChars.filter(c => opts.roles.includes(String(c.id))) : allChars;

  const state: Record<string, unknown> = {
    state: 'running', phase: scope, scope, roles: targets.map(c => String(c.id)),
    targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [] as string[],
    started: new Date().toISOString(), pid: process.pid,
  };
  const save = (patch: Record<string, unknown>) => {
    Object.assign(state, patch);
    writeJsonAtomic(statusPath(root), state);
  };
  save({});

  const jobs: Array<{ ch: Record<string, unknown>; kind: ResolveKind; key: string; markCollected?: boolean; voiceRef?: Record<string, unknown> }> = [];
  for (const ch of targets) {
    const portraitKey = String(ch.portraitKey || '');
    if (portraitKey && (scope === 'all' || scope === 'portraits')) {
      jobs.push({ ch, kind: 'portrait', key: portraitKey, markCollected: true });
    }
    if (scope === 'all' || scope === 'voices') {
      const voices = Array.isArray(ch.voices) ? ch.voices as Array<Record<string, unknown>> : [];
      for (const v of voices) {
        const vk = String(v.voiceKey || v.tag || '');
        if (vk) jobs.push({ ch, kind: 'voice', key: vk, voiceRef: v });
      }
    }
    // For 3D characters also warm up the default 3D model into cache during 'stories'/'all' is optional; keep collect fast.
  }

  state.targets = jobs.length;
  writeJsonAtomic(statusPath(root), state);
  const errors: string[] = [];
  let checked = 0, saved = 0, skipped = 0, failed = 0;

  for (const job of jobs) {
    try {
      const r = await source.resolve(job.kind, job.key);
      saved++;
      if (job.voiceRef) job.voiceRef.file = r.file;
      if (job.markCollected) job.ch.collected = true;
    } catch (err) {
      failed++;
      if (errors.length < 30) errors.push(`${job.ch.name || job.ch.id} [${job.kind}]: ${err instanceof Error ? err.message : String(err)}`);
    }
    checked++;
    if (checked % 5 === 0 || checked === jobs.length) {
      save({ checked, saved, skipped, failed, errors: [...errors] });
      try { writeJsonAtomic(indexFile, index); } catch { /* ignore */ }
    }
  }
  try { writeJsonAtomic(indexFile, index); } catch { /* ignore */ }
  save({
    state: 'ready', phase: 'done', checked, saved, skipped, failed, errors,
    finished: new Date().toISOString(), message: `完成 ${saved} 项，失败 ${failed} 项`,
  });
}

export async function syncCatalogData(root: string, _fetcher: FetchFn, onProgress?: (s: { phase: string; checked: number; targets: number }) => void) {
  const indexPath = path.join(root, 'library', 'index.json');
  const indexJson = readJson<Record<string, unknown>>(indexPath, {});
  onProgress?.({ phase: 'done', checked: 1, targets: 1 });
  return { indexJson };
}
