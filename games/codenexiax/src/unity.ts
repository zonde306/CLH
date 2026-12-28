import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';

const scriptPath = () => path.resolve(__dirname, '../python/unity_export.py');

function candidates(): string[] {
  const list: string[] = [];
  if (process.env.CODENEXIAX_PYTHON) list.push(process.env.CODENEXIAX_PYTHON);
  if (process.env.VAULT_PYTHON) list.push(process.env.VAULT_PYTHON);
  const suffix = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  list.push(path.resolve(__dirname, '../../../.tools/python/techcronoss', suffix));
  list.push(path.resolve(__dirname, '../../../.tools/python/girls-creation', suffix));
  return list;
}

let cachedPython: string | null = null;
export function pythonPath(): string {
  if (cachedPython) return cachedPython;
  for (const candidate of candidates()) {
    if (candidate && fs.existsSync(candidate)) { cachedPython = candidate; return candidate; }
  }
  const probe = spawnSync('python', ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
  if (!probe.error && probe.status === 0) { cachedPython = 'python'; return cachedPython; }
  throw new Error('未找到可用的 Python（需要 UnityPy 与 Pillow，可用 CODENEXIAX_PYTHON 指定解释器）。');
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
  readyPromise: Promise<void> | null = null;

  start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<void>(resolve => {
      const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath(), 'serve'], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      this.child = child;
      let stderr = '';
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', line => {
        if (!line.trim()) return;
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        const item = this.pending.get(msg.id);
        if (!item) return;
        this.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.ok) item.resolve(msg.result);
        else item.reject(new Error(msg.error || 'Python 解包失败。'));
      });
      const failAll = (err: Error) => {
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(err); }
        this.pending.clear();
        if (this.child === child) { this.child = null; this.readyPromise = null; }
      };
      child.once('spawn', () => resolve());
      child.on('error', err => failAll(err));
      child.on('exit', code => failAll(new Error(`Codenexia Python 进程退出（code=${code}）${stderr ? `：${stderr.slice(-300)}` : ''}`)));
    });
    return this.readyPromise;
  }

  async request<T = any>(payload: Record<string, UnityArg>, timeoutMs = 300000): Promise<T> {
    await this.start();
    const child = this.child;
    if (!child) throw new Error('Codenexia Python 后台进程未启动。');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`资源解包超时：${String(payload.op || '')}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, 'utf8', error => {
        if (error && this.pending.has(id)) {
          const item = this.pending.get(id);
          if (item) { this.pending.delete(id); clearTimeout(item.timer); item.reject(error); }
        }
      });
    });
  }

  close(): void {
    try { this.child?.kill(); } catch { /* ignore */ }
    this.child = null;
    this.readyPromise = null;
  }
}

const pools = new Map<string, { workers: PythonWorker[]; cursor: number }>();

export type UnityArg = string | number | boolean | string[] | Record<string, string> | null;

export function closeUnityWorkers(root?: string): void {
  for (const [key, pool] of pools) {
    if (root !== undefined && key !== path.resolve(root)) continue;
    for (const w of pool.workers) w.close();
    pools.delete(key);
  }
}

export function runUnity<T = any>(root: string, payload: Record<string, UnityArg>, timeoutMs?: number): Promise<T> {
  const key = path.resolve(root);
  let pool = pools.get(key);
  if (!pool) {
    pool = { workers: [new PythonWorker(), new PythonWorker()], cursor: 0 };
    pools.set(key, pool);
  }
  const worker = pool.workers[pool.cursor % pool.workers.length];
  pool.cursor = (pool.cursor + 1) % pool.workers.length;
  return worker.request<T>(payload, timeoutMs);
}
