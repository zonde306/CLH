import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { unityScriptPath } from './config.ts';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class PythonWorker {
  proc: ChildProcessWithoutNullStreams | null = null;
  buffer = '';
  nextId = 1;
  pending = new Map<number, PendingCall>();
  alive = false;
  busyCount = 0;
  unrefTimer: NodeJS.Timeout | null = null;

  setHandlesRef(ref: boolean): void {
    const proc = this.proc;
    if (!proc) return;
    for (const raw of [proc, proc.stdin, proc.stdout, proc.stderr]) {
      // SAFETY: Node ChildProcess and its stdio streams implement ref/unref at runtime.
      const h = raw as unknown as { ref(): void; unref(): void };
      try { if (ref) h.ref(); else h.unref(); } catch { /* ignore */ }
    }
  }

  updateIdleUnref(): void {
    if (this.unrefTimer) { clearTimeout(this.unrefTimer); this.unrefTimer = null; }
    if (this.pending.size > 0) { this.setHandlesRef(true); return; }
    this.unrefTimer = setTimeout(() => {
      if (this.pending.size === 0) this.setHandlesRef(false);
    }, 15000);
    this.unrefTimer.unref();
  }

  start(): void {
    const script = unityScriptPath();
    const py = pythonPath();
    const child = spawn(py, ['-X', 'utf8', '-u', script, 'serve'], {
      cwd: path.dirname(script),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
    });
    this.proc = child;
    this.setHandlesRef(true);
    this.alive = true;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const idx = this.buffer.indexOf('\n');
        if (idx < 0) break;
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: number; ok?: boolean; result?: unknown; error?: string };
        try { msg = JSON.parse(line); } catch { continue; }
        const call = msg.id === undefined ? undefined : this.pending.get(msg.id);
        if (!call || msg.id === undefined) continue;
        this.pending.delete(msg.id);
        clearTimeout(call.timer);
        this.busyCount = Math.max(0, this.busyCount - 1);
        if (msg.ok) call.resolve(msg.result);
        else call.reject(new Error(msg.error || 'Python worker error'));
        this.updateIdleUnref();
      }
    });
    child.stderr.on('data', () => { /* UnityPy warnings */ });
    const failAll = (reason: string) => {
      this.alive = false;
      for (const [, call] of this.pending) { clearTimeout(call.timer); call.reject(new Error(reason)); }
      this.pending.clear();
      this.busyCount = 0;
    };
    child.on('error', e => failAll(`Python worker 启动失败: ${e.message}`));
    child.on('exit', code => failAll(`Python worker 已退出 (${String(code)})`));
    process.once('exit', () => { try { child.kill(); } catch { /* ignore */ } });
  }

  async call<T = unknown>(payload: Record<string, unknown>, timeoutMs = 600000): Promise<T> {
    if (!this.alive || !this.proc) this.start();
    const proc = this.proc as ChildProcessWithoutNullStreams;
    const id = this.nextId++;
    this.busyCount++;
    return new Promise<T>((resolve, reject) => {
      this.setHandlesRef(true);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.busyCount = Math.max(0, this.busyCount - 1);
        try { proc.kill(); } catch { /* ignore */ }
        this.alive = false;
        this.updateIdleUnref();
        reject(new Error(`Python 解包任务超时 (${String(payload.op)})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try { proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.busyCount = Math.max(0, this.busyCount - 1);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.alive = false;
    try { this.proc?.stdin.end(); } catch { /* ignore */ }
    try { this.proc?.kill(); } catch { /* ignore */ }
    this.proc = null;
  }
}

const pool: PythonWorker[] = [];

export function pythonPath(): string {
  const suffix = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  const candidates = [
    process.env.SOULMAIDEN_PYTHON || process.env.VAULT_PYTHON || '',
    path.resolve(__dirname, '../../../.tools/python/soulmaidenr', suffix),
    path.resolve(__dirname, '../../../.tools/python/dotabyss', suffix),
    path.resolve(__dirname, '../../../.tools/python/oreseka', suffix),
    path.resolve(__dirname, '../../../.tools/python/siprj', suffix),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const probe = spawnSync('python', ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
  if (!probe.error && probe.status === 0) return 'python';
  return 'python';
}

export function runWorker<T = unknown>(payload: Record<string, unknown>, timeoutMs = 600000): Promise<T> {
  if (!pool.length) for (let i = 0; i < 3; i++) pool.push(new PythonWorker());
  const absPayload: Record<string, unknown> = { ...payload };
  if (Array.isArray(absPayload.files)) absPayload.files = absPayload.files.map(f => path.resolve(String(f)));
  for (const k of ['mainFile', 'outDir', 'outFile']) {
    if (typeof absPayload[k] === 'string' && absPayload[k]) absPayload[k] = path.resolve(absPayload[k] as string);
  }
  const chosen = pool.reduce((best, cur) => (cur.busyCount < best.busyCount ? cur : best), pool[0]);
  return chosen.call<T>(absPayload, timeoutMs);
}

export function closeUnityWorkers(): void {
  for (const w of pool) w.close();
  pool.length = 0;
}
