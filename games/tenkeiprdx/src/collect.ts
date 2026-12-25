import fs from 'node:fs';
import path from 'node:path';
import type { MediaSource } from './source.ts';
import { ensureStoryFiles, readJson, writeJsonAtomic } from './stories.ts';

export function statusPath(root: string): string {
  return path.join(root, 'state', 'tenkeiprdx-status.json');
}

export const COLLECT_SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'] as const;

function localFileExists(root: string, rel: string): boolean {
  if (!rel) return false;
  const clean = rel.split('?')[0];
  try {
    return fs.existsSync(path.join(root, 'library', clean));
  } catch {
    return false;
  }
}

export async function collectCharacterPack(
  root: string,
  source: MediaSource,
  options: { id: string; scope: string },
) {
  const { id, scope } = options;
  const indexFile = path.join(root, 'library', 'index.json');
  const index = readJson<any>(indexFile, null);
  if (!index || !Array.isArray(index.characters)) throw new Error('角色索引尚未初始化');
  const ch = index.characters.find((c: any) => c.id === id);
  if (!ch) throw new Error(`角色不存在: ${id}`);

  const wantPortraits = scope === 'all' || scope === 'portraits';
  const wantCg = scope === 'all' || scope === 'cg';
  const wantMotions = scope === 'all' || scope === 'motions';
  const wantVoices = scope === 'all' || scope === 'voices';
  const wantStories = scope === 'all' || scope === 'stories';

  type Task = { label: string; run: () => Promise<boolean> };
  const tasks: Task[] = [];

  // Character icon PNG (fast local export, used by cards & offline fallback)
  const iconRel = ch.iconRel || ch.iconSourceRel;
  if (iconRel) {
    tasks.push({
      label: 'icon',
      run: async () => {
        if (ch.iconDownloaded && localFileExists(root, ch.icon)) return false;
        const r = await source.resolveImage(iconRel);
        ch.icon = r.file;
        ch.iconDownloaded = true;
        return true;
      },
    });
  }

  const skeletons = Array.isArray(index.skeletons) ? index.skeletons : [];
  if (wantPortraits) {
    for (const sk of skeletons.filter((s: { character?: string; kind?: string }) => s.character === ch.id && s.kind === 'portrait')) {
      tasks.push({
        label: `立绘 ${sk.label || sk.id}`,
        run: async () => {
          await source.resolveSpine(sk.rel);
          for (const p of ch.portraits || []) {
            if (p.model === sk.id) p.downloaded = true;
          }
          return true;
        },
      });
    }
  }
  if (wantMotions) {
    for (const sk of skeletons.filter((s: { character?: string; kind?: string }) => s.character === ch.id && s.kind === 'cg')) {
      tasks.push({
        label: `动态CG ${sk.label || sk.id}`,
        run: async () => {
          await source.resolveSpine(sk.rel);
          return true;
        },
      });
    }
  }
  if (wantCg) {
    for (const item of ch.cg || []) {
      if (!item.rel) continue;
      tasks.push({
        label: item.label || item.phase || item.id || 'CG',
        run: async () => {
          if (item.downloaded && localFileExists(root, item.file)) return false;
          const r = await source.resolveImage(item.rel);
          item.file = r.file;
          item.downloaded = true;
          return true;
        },
      });
    }
  }
  if (wantVoices) {
    const charVoiceId = String(ch.charVoiceId || ch.charId || '').replace(/[^0-9]/g, '');
    const voiceRel = source.meta().voiceCharacter?.[charVoiceId] || (String(id).match(/^\d{8}$/) ? source.meta().voiceCharacter?.[id] : null);
    if (voiceRel && (ch.voices || []).length) {
      tasks.push({
        label: '角色语音包',
        run: async () => {
          const clips = await source.voiceBundleClips(voiceRel, 'charvoice');
          let n = 0;
          for (const v of ch.voices) {
            const tag = v.tag || v.key;
            if (clips[tag]) {
              v.file = clips[tag];
              v.downloaded = true;
              n++;
            }
          }
          return n > 0;
        },
      });
    }
  }
  if (wantStories) {
    tasks.push({
      label: '剧情文本同步',
      run: async () => {
        ensureStoryFiles(root);
        return true;
      },
    });
  }

  let checked = 0;
  let saved = 0;
  let skipped = 0;
  let failed = 0;
  const errors: Array<{ item: string; error: string }> = [];
  const state: Record<string, unknown> = {
    state: 'running',
    phase: scope,
    scope,
    roles: [id],
    targets: tasks.length,
    checked: 0,
    saved: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    started: new Date().toISOString(),
    pid: process.pid,
  };
  const persist = () => writeJsonAtomic(statusPath(root), state);
  persist();

  let lastWrite = 0;
  const bump = (phase: string) => {
    state.phase = phase;
    state.checked = checked;
    state.saved = saved;
    state.skipped = skipped;
    state.failed = failed;
    state.errors = errors.slice(0, 30);
    const now = Date.now();
    if (now - lastWrite > 400 || checked === tasks.length) {
      lastWrite = now;
      persist();
    }
  };

  let cursor = 0;
  const workerCount = Math.min(3, Math.max(1, tasks.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < tasks.length) {
        const task = tasks[cursor++];
        try {
          const changed = await task.run();
          if (changed) saved++;
          else skipped++;
        } catch (e) {
          failed++;
          errors.push({ item: task.label, error: e instanceof Error ? e.message : String(e) });
        }
        checked++;
        bump(task.label);
      }
    }),
  );

  // Persist character updates back to library/index.json
  writeJsonAtomic(indexFile, index);
  Object.assign(state, {
    state: failed === 0 ? 'ready' : 'partial',
    finished: new Date().toISOString(),
    checked,
    saved,
    skipped,
    failed,
  });
  persist();
  return state;
}
