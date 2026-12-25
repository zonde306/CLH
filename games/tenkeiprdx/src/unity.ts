import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '..', 'python', 'unity_export.py');
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

let resolvedPython: string | null = null;

export function pythonPath(): string {
  if (process.env.TENKEI_PYTHON) return process.env.TENKEI_PYTHON;
  if (resolvedPython) return resolvedPython;
  const candidates: string[] = [];
  if (process.env.VAULT_PYTHON) candidates.push(process.env.VAULT_PYTHON);
  candidates.push(path.join(PROJECT_ROOT, '.tools', 'python', 'tenkeiprdx', 'Scripts', 'python.exe'));
  const toolsDir = path.join(PROJECT_ROOT, '.tools', 'python');
  if (fs.existsSync(toolsDir)) {
    for (const entry of fs.readdirSync(toolsDir).sort()) {
      candidates.push(path.join(toolsDir, entry, 'Scripts', 'python.exe'));
    }
  }
  candidates.push('python', 'python3');
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['-c', 'import UnityPy, PIL'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      if (r.status === 0) {
        resolvedPython = c;
        return c;
      }
    } catch {
      /* try next */
    }
  }
  throw new Error('找不到带 UnityPy 与 Pillow 的 Python（可设置环境变量 TENKEI_PYTHON 指定）');
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

class PythonWorker {
  private child: ChildProcess | null = null;
  private buf = '';
  private seq = 0;
  private pending = new Map<string, Pending>();
  private starting: Promise<void> | null = null;
  private dead = false;

  constructor(private readonly py: string) {}

  private ensure(): Promise<void> {
    if (this.dead) return Promise.reject(new Error('worker closed'));
    if (this.child && !this.child.killed) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const child = spawn(this.py, [SCRIPT, '--serve'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      });
      this.child = child;
      let errBuf = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => {
        errBuf = (errBuf + d).slice(-4000);
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        this.buf += d;
        let idx: number;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          let msg: { id?: string; ok?: boolean; result?: unknown; error?: string };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          const key = String(msg.id ?? '');
          const p = this.pending.get(key);
          if (!p) continue;
          this.pending.delete(key);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new Error(String(msg.error || 'python error')));
        }
      });
      child.on('error', (err) => {
        this.failAll(err);
        reject(err);
      });
      child.on('exit', (code) => {
        this.child = null;
        this.failAll(new Error(`Python worker 退出 (code=${code}): ${errBuf.slice(-400)}`));
      });
      setTimeout(() => {
        this.starting = null;
        if (child.exitCode === null && !child.killed) resolve();
        else reject(new Error('Python worker 启动失败'));
      }, 300);
    });
    return this.starting;
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private rawRequest(payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = String(++this.seq);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Unity 导出超时'));
      }, 120000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child?.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  async request(payload: Record<string, unknown>): Promise<unknown> {
    await this.ensure();
    try {
      return await this.rawRequest(payload);
    } catch {
      // Restart once on crashed worker
      this.child?.kill();
      this.child = null;
      await this.ensure();
      return this.rawRequest(payload);
    }
  }

  close() {
    this.dead = true;
    try {
      this.child?.kill();
    } catch {
      /* ignore */
    }
  }
}

const pools = new Map<string, { workers: PythonWorker[]; next: number }>();

function pool(): { workers: PythonWorker[]; next: number } {
  const key = pythonPath();
  let p = pools.get(key);
  if (!p) {
    const py = pythonPath();
    p = { workers: [new PythonWorker(py), new PythonWorker(py), new PythonWorker(py)], next: 0 };
    pools.set(key, p);
  }
  return p;
}

export async function runUnity<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
  const p = pool();
  const w = p.workers[p.next++ % p.workers.length];
  return (await w.request(payload)) as T;
}
