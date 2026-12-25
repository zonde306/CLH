import path from 'node:path';
import { readJsonFile, writeJsonFile } from './source.ts';

export interface CollectStatus {
  state: 'idle' | 'running' | 'ready' | 'partial' | 'failed' | 'interrupted';
  phase?: string;
  scope?: string;
  roles?: number;
  targets?: number;
  checked?: number;
  saved?: number;
  failed?: number;
  errors?: Array<{ message: string; id?: string }>;
  started?: string;
  finished?: string;
  updatedAt?: string;
  pid?: number;
  message?: string;
  added?: number;
  addedIds?: string[];
  [k: string]: unknown;
}

export const statusFile = (root: string) => path.join(root, 'state/collect-status.json');

export function isProcessAlive(pid: number): boolean {
  if (!pid || !Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function readStatus(root: string): CollectStatus {
  const s = readJsonFile<CollectStatus>(statusFile(root), null);
  if (!s) return { state: 'idle', phase: 'idle', checked: 0, targets: 0, saved: 0, failed: 0 };
  if (s.state === 'running' && s.pid && s.pid !== process.pid && !isProcessAlive(s.pid)) {
    const next: CollectStatus = { ...s, state: 'interrupted', finished: new Date().toISOString(), message: '下载进程已退出，任务中断。' };
    writeJsonFile(statusFile(root), next);
    return next;
  }
  return s;
}

export function writeStatus(root: string, patch: Partial<CollectStatus>): CollectStatus {
  const cur = readJsonFile<CollectStatus>(statusFile(root), null) || ({ state: 'idle' } as CollectStatus);
  const next: CollectStatus = {
    ...cur, ...patch,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
    errors: (patch.errors || cur.errors || []).slice(0, 40).map(e => ({ message: String(e.message || e).slice(0, 240), ...(e.id ? { id: e.id } : {}) })),
  };
  writeJsonFile(statusFile(root), next);
  return next;
}
