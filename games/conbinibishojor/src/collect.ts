import { readJson, writeJsonAtomic } from './source.ts';
import { loadMaps, ensureStaticMedia, resolveMedia } from './media.ts';
import { statusPath } from './config.ts';

const SCOPE_TO_SPINE_KIND: Record<string, 'portrait' | 'storySpine' | 'images'> = {
  portraits: 'portrait',
  motions: 'storySpine',
  stories: 'storySpine',
  all: 'portrait',
};

let collectRunning = false;
let lastCollectState: Record<string, unknown> | null = null;

export function readCollectState(root: string): Record<string, unknown> {
  return readJson(statusPath(root), { state: 'idle' }) as Record<string, unknown>;
}

export function getCollectState(root: string): Record<string, unknown> {
  return lastCollectState ? { ...lastCollectState } : readCollectState(root);
}

export interface CollectResponse {
  ok: boolean;
  started: boolean;
  state: string;
  message?: string;
  phase?: string;
  done?: number;
  total?: number;
}

export async function collectScope(
  root: string,
  scope: string,
  opts: { character?: string } = {},
): Promise<CollectResponse> {
  if (collectRunning) {
    const cur = getCollectState(root);
    return { ok: true, started: false, state: String(cur.state || 'running'), message: String(cur.message || '收集任务正在运行中'), phase: String(cur.phase || ''), done: Number(cur.done || 0), total: Number(cur.total || 0) };
  }
  collectRunning = true;
  const state: Record<string, unknown> = {
    state: 'running', phase: scope, scope, started: new Date().toISOString(), done: 0, total: 0, failed: 0, message: '准备拉取资源…',
  };
  const save = (patch: Record<string, unknown>) => {
    Object.assign(state, patch);
    lastCollectState = { ...state };
    try { writeJsonAtomic(statusPath(root), state); } catch { /* ignore */ }
  };
  lastCollectState = { ...state };
  save({});

  void (async () => {
    try {
      const maps = loadMaps(root);
      const wantImages = scope === 'all' || scope === 'cg' || scope === 'voices' || scope === 'portraits' || scope === 'stories' || scope === 'motions';
      if (wantImages) {
        save({ message: '正在解包静态 CG、头像与语音…', phase: scope });
        await ensureStaticMedia(root);
      }

      const jobs: Array<() => Promise<void>> = [];
      const enqueueSpine = (kind: 'portrait' | 'storySpine', u: string) => {
        jobs.push(async () => {
          await resolveMedia(root, kind, u);
        });
      };

      const kind = SCOPE_TO_SPINE_KIND[scope];
      if (kind === 'portrait' || scope === 'all') {
        const keys = Object.keys(maps.spineUi);
        for (const k of keys) enqueueSpine('portrait', k);
      }
      if (kind === 'storySpine' || scope === 'all') {
        for (const u of Object.keys(maps.storySpine)) enqueueSpine('storySpine', u);
      }

      const total = jobs.length;
      let done = 0, failed = 0, cursor = 0;
      save({ total, message: total ? `开始拉取 Spine 模型（0/${total}）` : '静态资源已就绪' });
      const runWorkerLoop = async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor++];
          try { await job(); } catch (err) {
            failed++;
            console.warn('[conbini] collect item failed:', err instanceof Error ? err.message : String(err));
          }
          done++;
          save({ done, failed, message: `已准备 ${done}/${total} 个 Spine 模型` });
        }
      };
      await Promise.all([runWorkerLoop(), runWorkerLoop(), runWorkerLoop()]);
      void opts.character;
      save({ state: 'ready', phase: 'done', finished: new Date().toISOString(), message: `完成：共准备 ${done} 项，失败 ${failed} 项。` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      save({ state: 'failed', finished: new Date().toISOString(), error: message, message });
    } finally {
      collectRunning = false;
    }
  })();
  return { ok: true, started: true, state: 'running', message: String(state.message), phase: scope, done: 0, total: 0 };
}
