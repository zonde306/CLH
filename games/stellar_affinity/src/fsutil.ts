import fs from 'node:fs';
import path from 'node:path';

export function readJsonFile<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

export function fileNonEmpty(file: string, minSize = 16): boolean {
  try { return fs.statSync(file).size >= minSize; } catch { return false; }
}
