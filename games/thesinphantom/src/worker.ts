import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

type Resolver = (value: unknown) => void;
type Rejecter = (reason: Error) => void;

interface Pending {
  resolve: Resolver;
  reject: Rejecter;
}

class PythonWorker {
  private proc: ChildProcess;
  private buf = Buffer.alloc(0);
  private seq = 0;
  private pending = new Map<number, Pending>();
  private stderrTail = '';
  private dead = false;

  constructor(scriptPath: string, libRoot: string) {
    const py = process.env.VAULT_PYTHON || process.env.PYTHON || 'python';
    this.proc = spawn(py, [scriptPath, libRoot], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    this.proc.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4000);
    });
    this.proc.on('error', (err: Error) => this.failAll(new Error(`Python 进程启动失败：${err.message}`)));
    this.proc.on('exit', (code: number | null) => {
      this.dead = true;
      this.failAll(new Error(`Python 进程退出（code=${code}）：${this.stderrTail.slice(-500)}`));
    });
  }

  private onStdout(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    let idx: number;
    while ((idx = this.buf.indexOf(0x0a)) >= 0) {
      const line = this.buf.subarray(0, idx);
      this.buf = this.buf.subarray(idx + 1);
      if (!line.length) continue;
      try {
        const msg = JSON.parse(line.toString('utf8'));
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(String(msg.error || '导出失败') + (msg.trace ? `\n${msg.trace}` : '')));
      } catch {
        // Ignore stray stdout chatter.
      }
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  call(cmd: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error('Python 进程已退出'));
    const id = ++this.seq;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const line = JSON.stringify({ id, cmd, ...payload }) + '\n';
      this.proc.stdin?.write(line, 'utf8', (err?: Error | null) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close(): void {
    try { this.proc.stdin?.end(); } catch { /* ignore */ }
    try { this.proc.kill(); } catch { /* ignore */ }
  }
}

interface Job {
  cmd: string;
  payload: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: Rejecter;
}

export class WorkerPool {
  private workers: Array<{ worker: PythonWorker; busy: boolean }> = [];
  private queue: Job[] = [];
  private closed = false;

  constructor(size: number, libRoot: string, scriptPath = path.resolve(__dirname, '..', 'python', 'unity_worker.py')) {
    const n = Math.max(1, size);
    for (let i = 0; i < n; i++) this.workers.push({ worker: new PythonWorker(scriptPath, libRoot), busy: false });
  }

  run<T = Record<string, unknown>>(cmd: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('WorkerPool 已关闭'));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        cmd,
        payload,
        resolve: value => resolve(value as T),
        reject,
      });
      this.pump();
    });
  }

  private pump(): void {
    for (const slot of this.workers) {
      if (!this.queue.length) break;
      if (slot.busy) continue;
      const job = this.queue.shift()!;
      slot.busy = true;
      slot.worker.call(job.cmd, job.payload)
        .then(job.resolve, job.reject)
        .finally(() => { slot.busy = false; this.pump(); });
    }
  }

  close(): void {
    this.closed = true;
    for (const s of this.workers) s.worker.close();
    this.workers = [];
  }
}
