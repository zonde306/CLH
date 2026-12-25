import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonFile, getSource } from './source.ts';

export function statusPath(root: string): string {
  return path.join(root, 'state/taimanin-status.json');
}

async function mapPool(items: any[], limit: number, fn: (item: any, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

export async function collect(root: string, options: { roles: string[]; scope: string; retryMissing?: boolean; fetchResource: any }) {
  const { roles, scope, fetchResource } = options;
  const index = readJsonFile<any>(path.join(root, 'library/index.json'), null);
  if (!index || !Array.isArray(index.characters)) throw new Error('角色索引尚未生成，请先同步目录。');
  const source = getSource(root, fetchResource);
  const stateFile = path.join(root, 'metadata/collect-state.json');
  const collectState = readJsonFile<Record<string, { collected?: boolean; scopes?: Record<string, boolean>; updatedAt?: string }>>(stateFile, {}) || {};
  const statusFile = statusPath(root);

  const targets = index.characters.filter((c: any) => roles.includes(c.id) && c.id !== 'main');
  const allErrors: Array<{ item: string; error: string }> = [];
  const phases: string[] = [];
  if (scope === 'all' || scope === 'portraits') phases.push('portraits');
  if (scope === 'all' || scope === 'cg') phases.push('cg');
  if (scope === 'all' || scope === 'stories') phases.push('stories');
  if (scope === 'all' || scope === 'voices') phases.push('voices');

  let totalTargets = 0;
  for (const ch of targets) {
    if (phases.includes('portraits')) totalTargets += (ch.portraits || []).length;
    if (phases.includes('cg')) totalTargets += (ch.cg || []).length;
    if (phases.includes('voices')) totalTargets += (ch.voices || []).length;
    if (phases.includes('stories')) totalTargets += 1;
  }

  let checked = 0, saved = 0, failed = 0;
  const state: any = {
    state: 'running', phase: phases[0] || 'all', scope, roles, targets: totalTargets,
    checked: 0, saved: 0, skipped: 0, failed: 0, errors: [], started: new Date().toISOString(), pid: process.pid,
  };
  const persist = () => writeJsonFile(statusFile, state);
  persist();

  let lastWrite = 0;
  const bump = (phase: string) => {
    state.phase = phase; state.checked = checked; state.saved = saved; state.failed = failed; state.errors = allErrors.slice(0, 30);
    const now = Date.now();
    if (now - lastWrite > 500 || checked === totalTargets) { lastWrite = now; persist(); }
  };

  for (const ch of targets) {
    if (phases.includes('portraits')) {
      state.phase = 'portraits';
      await mapPool(ch.portraits || [], 4, async item => {
        try {
          const r = await source.resolve('actor', item.actor, { variant: item.variant || '' });
          item.file = r.file; saved++;
        } catch (error: any) { failed++; allErrors.push({ item: item.actor, error: error?.message || String(error) }); }
        checked++; bump('portraits');
      });
    }
    if (phases.includes('cg')) {
      state.phase = 'cg';
      await mapPool(ch.cg || [], 4, async item => {
        try {
          const r = item.kind === 'sprite'
            ? await source.resolve('sprite', item.spriteKey)
            : await source.resolve('ev', item.ev);
          item.file = r.file; saved++;
        } catch (error: any) { failed++; allErrors.push({ item: item.ev || item.spriteKey, error: error?.message || String(error) }); }
        checked++; bump('cg');
      });
    }
    if (phases.includes('stories')) {
      const storyDir = path.join(root, 'library/stories');
      const hasStories = fs.existsSync(storyDir) && fs.readdirSync(storyDir).some(f => f.endsWith('.json'));
      if (hasStories) saved++;
      else { failed++; allErrors.push({ item: 'stories', error: '本地编译剧本缺失，请执行提取以重新生成剧本。' }); }
      checked++; bump('stories');
    }
    if (phases.includes('voices')) {
      state.phase = 'voices';
      await mapPool(ch.voices || [], 6, async item => {
        try {
          const r = await source.resolve('voice', item.tag);
          item.file = r.file; saved++;
        } catch (error: any) { failed++; allErrors.push({ item: item.tag, error: error?.message || String(error) }); }
        checked++; bump('voices');
      });
    }
    const prev = collectState[ch.id] || {};
    collectState[ch.id] = {
      collected: !!(prev.collected || scope === 'all' || (prev.scopes?.portraits && prev.scopes?.cg && prev.scopes?.stories)),
      scopes: { ...(prev.scopes || {}), [scope]: true },
      updatedAt: new Date().toISOString(),
    };
    writeJsonFile(stateFile, collectState);
    writeJsonFile(path.join(root, 'library/index.json'), index);
  }

  // Reflect collected flags onto all characters in index.
  for (const ch of index.characters) ch.collected = !!collectState[ch.id]?.collected;
  writeJsonFile(path.join(root, 'library/index.json'), index);

  state.state = 'ready';
  if (failed > 0) state.state = saved > 0 ? 'partial' : 'failed';
  state.phase = 'done'; state.checked = checked; state.saved = saved; state.failed = failed;
  state.errors = allErrors.slice(0, 30); state.finished = new Date().toISOString();
  persist();
  return state;
}
