import fs from 'node:fs';
import path from 'node:path';
import { getSource, readJsonFile, writeJsonFile } from './source.ts';
import { canonicalId } from './catalog.ts';

export const statusPath = (root: string) => path.join(root, 'state/collect-status.json');

export interface CollectOptions {
  roles: string[];
  scope: string;
  retryMissing?: boolean;
  fetchResource: any;
}

export async function collect(root: string, opts: CollectOptions): Promise<any> {
  const { roles, scope, fetchResource } = opts;
  const indexPath = path.join(root, 'library/index.json');
  const index = readJsonFile(indexPath, { characters: [], skeletons: [], stories: [] });
  const source = getSource(root, fetchResource);
  const targets = index.characters.filter((c: any) => roles.includes(c.id) && c.id !== 'main');
  const state: any = readJsonFile(statusPath(root), null) || {};
  const startedAt = new Date().toISOString();
  Object.assign(state, {
    state: 'running', scope, phase: scope, roles: targets.map((c: any) => c.id),
    targets: 0, checked: 0, saved: 0, skipped: 0, failed: 0, errors: [],
    started: startedAt, pid: process.pid,
  });
  const save = (patch: Record<string, unknown> = {}) => {
    Object.assign(state, patch);
    writeJsonFile(statusPath(root), state);
  };
  save();

  // Precompute work items
  interface Job { label: string; run: () => Promise<void>; }
  const jobs: Job[] = [];
  for (const ch of targets) {
    const wantAll = scope === 'all';
    if (wantAll || scope === 'portraits') {
      for (const p of ch.portraits || []) {
        const model = index.skeletons.find((m: any) => m.id === p.model);
        if (model?.spineKey) {
          jobs.push({
            label: `${ch.name} 立绘`,
            run: async () => { await source.resolveSpine(model.spineKey); },
          });
        }
      }
    }
    if (wantAll || scope === 'motions') {
      for (const m of index.skeletons.filter((s: any) => s.character === ch.id && s.kind === 'cg')) {
        if (m.spineKey) jobs.push({ label: `${ch.name} ${m.label}`, run: async () => { await source.resolveSpine(m.spineKey); } });
      }
    }
    if (wantAll || scope === 'cg') {
      for (const item of ch.cg || []) {
        const k = item.kind === 'video' ? 'movie' : 'ev';
        jobs.push({
          label: `${ch.name} ${item.label}`,
          run: async () => {
            const res = await source.resolve(k, item.key);
            item.file = res.file;
          },
        });
      }
    }
    if (wantAll || scope === 'voices') {
      for (const v of ch.voices || []) {
        jobs.push({
          label: `${ch.name} 语音 ${v.tag}`,
          run: async () => {
            const res = await source.resolve('voice', v.tag);
            v.file = res.file;
          },
        });
      }
    }
  }
  // Stories are already seeded locally; count them for clarity
  const storyCount = (index.stories || []).filter((s: any) => scope === 'stories' || scope === 'all'
    ? s.character === targets[0]?.id || (targets[0] && (s.characters || []).includes(targets[0].id))
    : false).length;

  const total = jobs.length + storyCount;
  save({ targets: total });
  for (const job of jobs) {
    try {
      await job.run();
      state.saved = (state.saved || 0) + 1;
    } catch (err: any) {
      state.failed = (state.failed || 0) + 1;
      state.errors.push({ label: job.label, error: err?.message || String(err) });
      if (state.errors.length > 50) state.errors.length = 50;
    }
    state.checked = (state.checked || 0) + 1;
    if (state.checked % 3 === 0 || state.checked === jobs.length) save({ message: `正在准备：${job.label}` });
  }
  state.checked += storyCount;
  state.saved = (state.saved || 0) + storyCount;
  save({
    state: 'ready', phase: 'done', finished: new Date().toISOString(), message: '收集完成（已缓存到本地 library/）。',
  });
  // Persist downloaded file pointers in index.json
  try { writeJsonFile(indexPath, index); } catch { /* non-fatal */ }
  return { state: state.state, saved: state.saved, failed: state.failed, checked: state.checked };
}

export function validRoleIds(index: any, ids: unknown): string[] {
  const list = Array.isArray(ids) ? ids.map(canonicalId).filter(Boolean) : [];
  const known = new Set((index?.characters || []).map((c: any) => c.id));
  return list.filter((id): id is string => !!id && known.has(id) && id !== 'main');
}

export function ensureStateDir(root: string) {
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
}
