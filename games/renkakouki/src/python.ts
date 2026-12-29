import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';

const scriptPath = () => path.resolve(__dirname, '../python/unity_export.py');

let cachedPython: string | null = null;
export function pythonPath(): string {
  if (cachedPython) return cachedPython;
  const envCandidates = [process.env.RENKAKOUKI_PYTHON, process.env.STELLAR_PYTHON, process.env.VAULT_PYTHON].filter(Boolean) as string[];
  for (const candidate of envCandidates) {
    if (fs.existsSync(candidate)) { cachedPython = candidate; return candidate; }
  }
  const probe = spawnSync('python', ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
  if (!probe.error && probe.status === 0) { cachedPython = 'python'; return cachedPython; }
  throw new Error('未找到带 UnityPy / Pillow 的 Python 环境（可通过 RENKAKOUKI_PYTHON 环境变量指定）。');
}

interface PendingItem {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class PythonWorker {
  child: ChildProcessWithoutNullStreams | null = null;
  pending = new Map<number, PendingItem>();
  nextId = 1;
  queue: Array<{ req: any; resolve: (v: any) => void; reject: (e: Error) => void; timeoutMs: number }> = [];
  active = 0;
  dead = false;

  async ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath(), 'serve'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    this.child = child;
    const setHandlesRef = (on: boolean) => {
      for (const h of [child, child.stdin, child.stdout]) {
        try { if (on) (h as { ref?: () => void })?.ref?.(); else (h as { unref?: () => void })?.unref?.(); } catch { /* ignore */ }
      }
    };
    (this as any).setHandlesRef = setHandlesRef;
    setHandlesRef(true);
    child.stderr?.on('data', () => { /* drain */ });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', line => {
      if (!line.trim()) return;
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      const item = this.pending.get(msg.id);
      if (!item) return;
      this.pending.delete(msg.id);
      clearTimeout(item.timer);
      this.active = Math.max(0, this.active - 1);
      if (msg.ok) item.resolve(msg.result); else item.reject(new Error(String(msg.error || 'Python 操作失败')));
    });
    child.on('error', err => { this.failAll(err); });
    child.on('exit', code => {
      if (this.child === child) this.child = null;
      this.failAll(new Error(`Python worker 退出（code=${code}）`));
    });
  }

  private failAll(err: Error) {
    for (const [, item] of this.pending) { clearTimeout(item.timer); item.reject(err); }
    this.pending.clear();
    this.active = 0;
    for (const q of this.queue.splice(0)) q.reject(err);
  }

  run(req: any, timeoutMs = 600000): Promise<any> {
    if (this.dead) return Promise.reject(new Error('Worker 已关闭。'));
    return new Promise((resolve, reject) => {
      this.queue.push({ req, resolve, reject, timeoutMs });
      this.pump();
    });
  }

  private pump() {
    if (this.active === 0 && this.queue.length === 0 && (this as any).setHandlesRef) (this as any).setHandlesRef(false);
    while (this.active < 1 && this.queue.length && !this.dead) {
      const job = this.queue.shift()!;
      this.active++;
      Promise.resolve().then(() => this.ensureStarted()).then(() => {
        const child = this.child;
        if (!child || child.killed) throw new Error('Python worker 未就绪');
        const id = this.nextId++;
        const timer = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            this.active = Math.max(0, this.active - 1);
            job.reject(new Error('Python worker 请求超时'));
            try { child.kill(); } catch { /* ignore */ }
            this.pump();
          }
        }, job.timeoutMs);
        const settle = () => { this.pump(); };
        this.pending.set(id, {
          resolve: v => { job.resolve(v); settle(); },
          reject: e => { job.reject(e); settle(); },
          timer,
        });
        child.stdin.write(`${JSON.stringify({ ...job.req, id })}\n`, 'utf8');
      }).catch(err => {
        this.active = Math.max(0, this.active - 1);
        job.reject(err instanceof Error ? err : new Error(String(err)));
        this.pump();
      });
    }
  }

  pendingCount(): number { return this.queue.length + this.active; }

  destroy() {
    this.dead = true;
    this.failAll(new Error('Worker 已关闭'));
    try { this.child?.kill(); } catch { /* ignore */ }
    this.child = null;
  }
}

let pool: PythonWorker[] | null = null;
function getPool(): PythonWorker[] {
  if (pool) return pool;
  pool = [new PythonWorker(), new PythonWorker(), new PythonWorker(), new PythonWorker()];
  const dispose = () => { try { disposePythonWorkers(); } catch { /* ignore */ } };
  process.once('exit', dispose);
  return pool;
}

export function disposePythonWorkers(): void {
  for (const w of pool || []) w.destroy();
  pool = null;
}

export function runPython<T = any>(req: any, timeoutMs = 600000): Promise<T> {
  const workers = getPool();
  let best = workers[0];
  for (const w of workers) if (w.pendingCount() < best.pendingCount()) best = w;
  return best.run(req, timeoutMs) as Promise<T>;
}

export function runPythonOnce<T = any>(req: any, timeoutMs = 600000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath()], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    let output = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; try { child.kill(); } catch { /* ignore */ } reject(new Error('Python 解包超时')); }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
    child.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    child.on('exit', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `Python 解包退出码 ${code}`));
      try {
        const parsed = JSON.parse(output);
        if (parsed && parsed.ok === false) throw new Error(parsed.error || 'Python 操作失败');
        resolve(parsed.result as T);
      } catch (error: any) {
        reject(new Error(`Python 解包结果无效：${error.message}`));
      }
    });
    child.stdin.end(JSON.stringify(req), 'utf8');
  });
}
