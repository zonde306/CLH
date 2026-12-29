import { SCOPES, statusPath } from './config.ts';
import { readJson, writeJsonAtomic } from './source.ts';
import { buildCatalogPlan, ensurePlanMedia, writeCatalogFiles, type MediaProgress } from './catalog.ts';

export interface CollectState {
  state: 'idle' | 'running' | 'ready' | 'failed';
  scope?: string;
  phase?: string;
  message?: string;
  done?: number;
  total?: number;
  error?: string;
  stats?: Record<string, number>;
  startedAt?: string;
  finishedAt?: string;
}

const liveStates = new Map<string, CollectState>();
const runningMap = new Map<string, Promise<CollectState>>();

export function isValidScope(scope: string): boolean {
  return (SCOPES as readonly string[]).includes(scope);
}

export function getCollectState(root: string): CollectState {
  const live = liveStates.get(root);
  if (live) return live;
  const saved = readJson<CollectState | null>(statusPath(root), null);
  if (saved && saved.state === 'running') return { ...saved, state: 'idle', message: '上次收集未完成（进程已退出），可重新收集。' };
  return saved || { state: 'idle', message: '尚未执行资源收集。' };
}

function report(root: string, patch: Partial<CollectState>): void {
  const prev = liveStates.get(root) || { state: 'idle' as const };
  const next: CollectState = { ...prev, ...patch };
  liveStates.set(root, next);
  try { writeJsonAtomic(statusPath(root), next); } catch { /* non-fatal status write */ }
}

export function runCollectNow(root: string, scope = 'all', onProgress?: (p: MediaProgress) => void): Promise<CollectState> {
  const existing = runningMap.get(root);
  if (existing) return existing;
  const task = (async (): Promise<CollectState> => {
    report(root, { state: 'running', scope, phase: 'tables', message: '正在读取配置表与剧本包…', startedAt: new Date().toISOString(), error: '' });
    try {
      const plan = await buildCatalogPlan(root, msg => {
        report(root, { phase: 'plan', message: msg });
        onProgress?.({ message: msg, done: 0, total: 0, phase: 'plan' });
      });
      await ensurePlanMedia(root, plan, scope, p => {
        report(root, { phase: p.phase, message: p.message, done: p.done, total: p.total });
        onProgress?.(p);
      });
      const res = writeCatalogFiles(root, plan, scope);
      const stats: Record<string, number> = { ...res };
      const doneState: CollectState = {
        state: 'ready', scope, phase: 'done', done: 1, total: 1, stats,
        message: `完成：${res.stories} 篇剧本、${res.characters} 个角色条目、${res.models} 个 Spine 模型。`,
        finishedAt: new Date().toISOString(),
      };
      report(root, doneState);
      return doneState;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      report(root, { state: 'failed', phase: 'error', error: message, message, finishedAt: new Date().toISOString() });
      return liveStates.get(root)!;
    } finally {
      runningMap.delete(root);
    }
  })();
  runningMap.set(root, task);
  return task;
}

export function collectScope(root: string, scope: string): { ok: boolean; started: boolean; state: string } {
  if (!isValidScope(scope)) return { ok: false, started: false, state: 'invalid' };
  if (runningMap.has(root)) return { ok: true, started: false, state: 'running' };
  void runCollectNow(root, scope);
  return { ok: true, started: true, state: 'running' };
}
