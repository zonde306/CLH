import fs from 'node:fs';
import path from 'node:path';

export function readJsonFile<T = Record<string, unknown>>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

function renameWithRetry(tmp: string, target: string): void {
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, target); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EEXIST' || code === 'EBUSY') && fs.existsSync(target)) {
        try { fs.rmSync(target, { force: true }); fs.renameSync(tmp, target); return; } catch { /* retry */ }
      }
      if (i === 4) throw error;
      const end = Date.now() + 40 * (i + 1);
      while (Date.now() < end) { /* brief spin */ }
    }
  }
}

export function writeBufferAtomic(file: string, buf: Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, buf);
  try { renameWithRetry(tmp, file); } finally {
    try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export function writeJsonFile(file: string, data: unknown): void {
  writeBufferAtomic(file, Buffer.from(JSON.stringify(data), 'utf8'));
}
