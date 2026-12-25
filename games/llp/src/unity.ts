import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';

const scriptPath = () => path.resolve(__dirname, '../python/unity_export.py');

function candidates(): string[] {
  const list: string[] = [];
  if (process.env.LLP_PYTHON) list.push(process.env.LLP_PYTHON);
  if (process.env.VAULT_PYTHON) list.push(process.env.VAULT_PYTHON);
  const suffix = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  list.push(path.resolve(__dirname, '../../../.tools/python/llp', suffix));
  return list;
}

let cachedPython: string | null = null;
export function pythonPath(): string {
  if (cachedPython) return cachedPython;
  for (const candidate of candidates()) {
    if (fs.existsSync(candidate)) {
      cachedPython = candidate;
      return candidate;
    }
  }
  const probe = spawnSync('python', ['-X', 'utf8', '-c', 'import UnityPy, PIL'], { stdio: 'ignore', windowsHide: true });
  if (!probe.error && probe.status === 0) {
    cachedPython = 'python';
    return cachedPython;
  }
  throw new Error('请运行 npm run setup:python -- llp 安装 Python 解包依赖（UnityPy / Pillow），并确保系统 PATH 中有 ffmpeg。');
}

export function runPythonOnce(request: any, { timeoutMs = 900000, maxBytes = 256 * 1024 * 1024 } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath()], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    let output = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; child.kill(); reject(new Error('LLP 资源解析超时。')); }
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      output += chunk.toString('utf8');
      if (output.length > maxBytes && !settled) { settled = true; clearTimeout(timer); child.kill(); reject(new Error('解包输出超过大小限制。')); }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-6000); });
    child.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    child.on('exit', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `LLP Python 解包退出码 ${code}`));
      try { resolve(JSON.parse(output)); }
      catch (error: any) { reject(new Error('LLP 解包结果不是有效 JSON：' + error.message)); }
    });
    child.stdin.end(JSON.stringify(request), 'utf8');
  });
}

interface PendingItem { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

class PythonWorker {
  child: ChildProcessWithoutNullStreams | null = null;
  pending = new Map<number, PendingItem>();
  nextId = 1;
  readyPromise: Promise<void> | null = null;

  start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(pythonPath(), ['-X', 'utf8', scriptPath(), 'serve'], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      this.child = child;
      const unrefHandle = (s: unknown) => { try { (s as { unref?: () => void })?.unref?.(); } catch { /* ignore */ } };
      unrefHandle(child); unrefHandle(child.stdin); unrefHandle(child.stdout); unrefHandle(child.stderr);
      let stderr = '';
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
      const onLine = (line: string) => {
        if (!line.trim()) return;
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        const item = this.pending.get(msg.id);
        if (!item) return;
        this.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.ok) item.resolve(msg.result);
        else item.reject(new Error(msg.error || 'Python 解包失败。'));
      };
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', onLine);
      const failAll = (err: Error) => {
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(err); }
        this.pending.clear();
        if (this.child === child) { this.child = null; this.readyPromise = null; }
        reject(err);
      };
      child.once('spawn', () => resolve());
      child.on('error', err => failAll(err));
      child.on('exit', code => failAll(new Error(`LLP Python 后台进程退出（code=${code}）${stderr ? '：' + stderr.slice(-300) : ''}`)));
    });
    return this.readyPromise;
  }

  async request(payload: any, timeoutMs = 300000): Promise<any> {
    await this.start();
    const child = this.child;
    if (!child) throw new Error('LLP Python 后台进程未启动。');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('LLP 资源解包超时：' + String(payload.op || payload.command || '')));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ ...payload, id }) + '\n', 'utf8', error => {
        if (error && this.pending.has(id)) {
          const item = this.pending.get(id)!;
          this.pending.delete(id); clearTimeout(item.timer); item.reject(error);
        }
      });
    });
  }

  dispose() {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Python 进程已关闭。')); }
    this.pending.clear();
    if (this.child) { try { this.child.kill(); } catch { /* ignore */ } this.child = null; }
    this.readyPromise = null;
  }
}

const pools = new Map<string, { workers: PythonWorker[]; cursor: number }>();
let exitHookInstalled = false;

function ensureExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const p of pools.values()) for (const w of p.workers) w.dispose();
    pools.clear();
  });
}

/** Kill idle persistent Python workers (useful for CLI scripts and tests). */
export function closeUnityWorkers(): void {
  for (const p of pools.values()) for (const w of p.workers) w.dispose();
  pools.clear();
}

function poolFor(root: string, size = 3): PythonWorker {
  let pool = pools.get(root);
  if (!pool) {
    ensureExitHook();
    pool = { workers: Array.from({ length: size }, () => new PythonWorker()), cursor: 0 };
    pools.set(root, pool);
  }
  const worker = pool.workers[pool.cursor % pool.workers.length];
  pool.cursor = (pool.cursor + 1) % pool.workers.length;
  return worker;
}

export function runUnity(root: string, payload: any, timeoutMs?: number): Promise<any> {
  return poolFor(root).request(payload, timeoutMs);
}
