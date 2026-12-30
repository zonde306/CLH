import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';

const scriptPath = () => path.resolve(__dirname, '../python/unity_export.py');

export function pythonPath(): string {
  const list: string[] = [];
  if (process.env.KYONYUBURSTX_PYTHON) list.push(process.env.KYONYUBURSTX_PYTHON);
  if (process.env.VAULT_PYTHON) list.push(process.env.VAULT_PYTHON);
  const venvRoot = path.resolve(__dirname, '../../../.tools/python/kyonyuburstx');
  list.push(path.join(venvRoot, 'Scripts/python.exe'), path.join(venvRoot, 'bin/python'));
  for (const candidate of list) {
    if (!fs.existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
    if (!probe.error && probe.status === 0) return candidate;
  }
  const probe = spawnSync('python', ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
  if (!probe.error && probe.status === 0) return 'python';
  throw new Error('未找到带 UnityPy / Pillow 的 Python 环境（可通过环境变量 KYONYUBURSTX_PYTHON 指定）。');
}

export function runPythonOnce(request: any, { timeoutMs = 600000 } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath()], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    child.unref();
    const unrefPipe = (s: unknown) => { try { (s as { unref?: () => void } | null)?.unref?.(); } catch { /* ignore */ } };
    unrefPipe(child.stdin); unrefPipe(child.stdout); unrefPipe(child.stderr);
    let output = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; child.kill(); reject(new Error('バーストX Python 资源解析超时。')); }
    }, timeoutMs);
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
        resolve(parsed?.result ?? parsed);
      } catch (error: any) {
        reject(new Error('Python 解包结果无效：' + error.message));
      }
    });
    child.stdin.end(JSON.stringify(request), 'utf8');
  });
}

interface PendingItem { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

class PythonWorker {
  child: ChildProcessWithoutNullStreams | null = null;
  pending = new Map<number, PendingItem>();
  nextId = 1;
  queue: Array<{ req: any; resolve: (v: any) => void; reject: (e: Error) => void; timeoutMs: number }> = [];
  active = 0;
  starting: Promise<void> | null = null;
  dead = false;

  async ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath(), 'serve'], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      this.child = child;
      const unrefHandle = (s: unknown) => { try { (s as { unref?: () => void })?.unref?.(); } catch { /* ignore */ } };
      unrefHandle(child); unrefHandle(child.stdin); unrefHandle(child.stdout); unrefHandle(child.stderr);
      child.stderr.on('data', () => { /* drain stderr so pipe never fills */ });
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
        this.pump();
      });
      child.on('error', err => {
        this.failAll(err);
        reject(err);
      });
      child.on('exit', code => {
        this.child = null;
        this.starting = null;
        this.failAll(new Error(`Python worker 退出（code=${code}）`));
      });
      this.starting = null;
      resolve();
    });
    return this.starting;
  }

  private failAll(err: Error) {
    for (const [, item] of this.pending) { clearTimeout(item.timer); item.reject(err); }
    this.pending.clear();
    this.active = 0;
    for (const q of this.queue) q.reject(err);
    this.queue = [];
  }

  run(req: any, timeoutMs = 600000): Promise<any> {
    if (this.dead) return Promise.reject(new Error('Worker 已关闭。'));
    return new Promise((resolve, reject) => {
      this.queue.push({ req, resolve, reject, timeoutMs });
      void this.pump().catch(reject);
    });
  }

  private async pump() {
    while (this.active < 1 && this.queue.length && !this.dead) {
      const job = this.queue.shift()!;
      this.active++;
      try {
        await this.ensureStarted();
      } catch (err) {
        this.active--;
        job.reject(err as Error);
        continue;
      }
      const child = this.child!;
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
      this.pending.set(id, {
        resolve: v => { job.resolve(v); this.pump(); },
        reject: e => { job.reject(e); this.pump(); },
        timer,
      });
      try {
        child.stdin.write(JSON.stringify({ ...job.req, id }) + '\n', 'utf8');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        this.active--;
        job.reject(err as Error);
      }
    }
  }

  destroy() {
    this.dead = true;
    this.failAll(new Error('Python worker 已关闭'));
    try { this.child?.kill(); } catch { /* ignore */ }
    this.child = null;
  }
}

const POOL_SIZE = 4;
let pool: PythonWorker[] | null = null;
let rr = 0;

function getPool(): PythonWorker[] {
  if (!pool) pool = Array.from({ length: POOL_SIZE }, () => new PythonWorker());
  return pool;
}

export function runPython(req: any, opts: { pool?: boolean; timeoutMs?: number } = {}): Promise<any> {
  const usePool = opts.pool !== false;
  if (usePool) {
    const workers = getPool();
    const w = workers[rr++ % workers.length];
    return w.run(req, opts.timeoutMs);
  }
  return runPythonOnce(req, { timeoutMs: opts.timeoutMs });
}

export function closeUnityWorkers(): void {
  if (pool) {
    for (const w of pool) w.destroy();
    pool = null;
  }
}

process.once('exit', closeUnityWorkers);
