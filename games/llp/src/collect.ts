import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonFile, getSource } from './source.ts';

export function statusPath(root: string): string {
  return path.join(root, 'state/llp-status.json');
}

async function mapPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

interface StoryStepLike {
  k?: string;
  voice?: string;
}

function collectStoryVoiceTags(root: string, storyIds: string[]): string[] {
  const tags = new Set<string>();
  for (const sid of storyIds) {
    const doc = readJsonFile<{ steps?: StoryStepLike[] }>(path.join(root, 'library/stories', `${sid}.json`), null);
    if (!doc || !Array.isArray(doc.steps)) continue;
    for (const s of doc.steps) {
      if (s.k === 'say' && s.voice) tags.add(s.voice);
    }
  }
  return [...tags];
}

export async function collect(
  root: string,
  options: { roles: string[]; scope: string; retryMissing?: boolean; fetchResource: (url: string, init?: RequestInit) => Promise<Response> },
) {
  const { roles, scope, fetchResource } = options;
  const index = readJsonFile<any>(path.join(root, 'library/index.json'), null);
  if (!index || !Array.isArray(index.characters)) throw new Error('角色索引尚未生成，请先同步目录。');
  const source = getSource(root, fetchResource);
  const stateFile = path.join(root, 'metadata/collect-state.json');
  interface CollectEntry { collected?: boolean; scopes?: Record<string, boolean>; updatedAt?: string }
  const collectState = readJsonFile<Record<string, CollectEntry>>(stateFile, {}) || {};
  const statusFile = statusPath(root);

  const targets = index.characters.filter((c: any) => roles.includes(c.id));
  const allErrors: Array<{ item: string; error: string }> = [];
  const phases: string[] = [];
  if (scope === 'all' || scope === 'portraits') phases.push('portraits');
  if (scope === 'all' || scope === 'cg') phases.push('cg');
  if (scope === 'all' || scope === 'stories') phases.push('stories');
  if (scope === 'all' || scope === 'voices') phases.push('voices');

  let totalTargets = 0;
  for (const ch of targets) {
    if (phases.includes('portraits')) totalTargets += (ch.portraits || []).length + (ch.iconKey ? 1 : 0);
    if (phases.includes('cg')) totalTargets += (ch.cg || []).length;
    if (phases.includes('stories')) totalTargets += 1;
    if (phases.includes('voices')) totalTargets += (ch.voices || []).length + collectStoryVoiceTags(root, ch.stories || []).length;
  }

  let checked = 0, saved = 0, failed = 0;
  const state = {
    state: 'running' as string, phase: phases[0] || 'all', scope, roles, targets: totalTargets,
    checked: 0, saved: 0, skipped: 0, failed: 0, errors: [] as Array<{ item: string; error: string }>, started: new Date().toISOString(), pid: process.pid,
    finished: undefined as string | undefined,
  };
  const persist = () => writeJsonFile(statusFile, state);
  persist();

  let lastWrite = 0;
  const bump = (phase: string) => {
    state.phase = phase; state.checked = checked; state.saved = saved; state.failed = failed; state.errors = allErrors.slice(0, 30);
    const now = Date.now();
    if (now - lastWrite > 500 || checked >= totalTargets) { lastWrite = now; persist(); }
  };

  for (const ch of targets) {
    if (phases.includes('portraits')) {
      state.phase = 'portraits';
      await mapPool(ch.portraits || [], 3, async (item: any) => {
        try {
          const r = await source.resolve('actor', item.u);
          item.file = r.file;
          item.video = r.video || '';
          saved++;
        } catch (error: any) {
          failed++;
          allErrors.push({ item: item.u, error: error?.message || String(error) });
        }
        checked++; bump('portraits');
      });
      if (ch.iconKey) {
        try {
          const r = await source.resolve('icon', String(ch.iconKey));
          ch.icon = r.file;
          saved++;
        } catch (error: any) {
          failed++;
          allErrors.push({ item: `icon:${ch.iconKey}`, error: error?.message || String(error) });
        }
        checked++; bump('portraits');
      }
    }

    if (phases.includes('cg')) {
      state.phase = 'cg';
      await mapPool(ch.cg || [], 3, async (item: any) => {
        try {
          const r = await source.resolve('cg', item.u);
          item.file = r.file;
          saved++;
        } catch (error: any) {
          failed++;
          allErrors.push({ item: item.u, error: error?.message || String(error) });
        }
        checked++; bump('cg');
      });
    }

    if (phases.includes('stories')) {
      state.phase = 'stories';
      try {
        let okCount = 0;
        for (const sid of ch.stories || []) {
          const file = path.join(root, 'library/stories', `${sid}.json`);
          if (fs.existsSync(file) && fs.statSync(file).size > 50) okCount++;
        }
        if (okCount > 0 || (ch.stories || []).length === 0) {
          for (const entry of index.stories) {
            if ((ch.stories || []).includes(entry.id)) { entry.downloaded = true; entry.complete = true; }
          }
          saved++;
        } else {
          throw new Error('本地编译剧本缺失，请执行提取以重新生成剧本。');
        }
      } catch (error: any) {
        failed++;
        allErrors.push({ item: ch.id, error: error?.message || String(error) });
      }
      checked++; bump('stories');
    }

    if (phases.includes('voices')) {
      state.phase = 'voices';
      await mapPool(ch.voices || [], 3, async (v: any) => {
        try {
          const r = await source.resolve('voice', v.tag);
          v.file = r.file;
          saved++;
        } catch (error: any) {
          failed++;
          allErrors.push({ item: v.tag, error: error?.message || String(error) });
        }
        checked++; bump('voices');
      });
      // Also fetch voice lines of this character's stories for offline story playback.
      const storyTags = collectStoryVoiceTags(root, ch.stories || []);
      const okTags = new Set<string>();
      await mapPool(storyTags, 3, async tag => {
        try {
          await source.resolve('voice', tag);
          okTags.add(tag);
          saved++;
        } catch (error: any) {
          failed++;
          allErrors.push({ item: tag, error: error?.message || String(error) });
        }
        checked++; bump('voices');
      });
      for (const entry of index.stories) {
        if (!(ch.stories || []).includes(entry.id)) continue;
        const doc = readJsonFile<{ steps?: StoryStepLike[] }>(path.join(root, 'library/stories', `${entry.id}.json`), null);
        if (!doc?.steps) continue;
        const need = new Set(doc.steps.filter(s => s.k === 'say' && s.voice).map(s => s.voice!));
        const got = [...need].filter(t => okTags.has(t)).length;
        entry.voiceSaved = got;
      }
    }

    ch.collected = ch.collected || scope === 'all';
    collectState[ch.id] = {
      collected: Boolean(ch.collected),
      scopes: { ...(collectState[ch.id]?.scopes || {}), [scope]: true },
      updatedAt: new Date().toISOString(),
    };
    writeJsonFile(stateFile, collectState);
  }

  writeJsonFile(path.join(root, 'library/index.json'), index);
  state.state = 'ready';
  state.phase = 'done';
  state.checked = checked;
  state.finished = new Date().toISOString();
  persist();
  return state;
}
