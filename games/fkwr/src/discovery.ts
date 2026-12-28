import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { writeAtomicFileSync, renameFileSync } from '../../../app/atomic-file.ts';
import { acquirePackLock } from '../../../app/projects.ts';
import { busy as lockBusy } from '../../../app/download-lock.ts';
import type { ServiceOptions } from '../../../app/module.ts';

export const SOURCE_FILES = [
  { file: 'h5_config_ingame.bin', url: 'https://fkwjp-cdn.ingame.jp/Develop/Config/h5_config_ingame.bin' },
  { file: 'h5_armature_ingame.bin', url: 'https://fkwjp-cdn.ingame.jp/Develop/Config/h5_armature_ingame.bin' },
] as const;

function gameRoot(): string {
  return path.resolve(__dirname, '..');
}

function repoDefaultRoot(): string {
  return path.resolve(gameRoot(), '..', '..', 'parsed-data', 'fkwr');
}

function lockPath(root: string): string {
  return path.join(root, 'state', 'pack.lock');
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

interface ToolResult { code: number; stdout: string; stderr: string }

function runTool(script: string, env: Record<string, string>, onStderrLine?: (line: string) => void): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(gameRoot(), 'tools', script)], {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-20000); });
    child.stderr.on('data', chunk => {
      const text = String(chunk);
      stderr = (stderr + text).slice(-16000);
      for (const line of text.split(/\r?\n/)) { const trimmed = line.trim(); if (trimmed) onStderrLine?.(trimmed); }
    });
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function downloadSourceBins(root: string, fetchResource: ServiceOptions['fetchResource'], onProgress: (patch: Record<string, unknown>) => void) {
  const sourceDir = path.join(root, 'state', 'source');
  fs.mkdirSync(sourceDir, { recursive: true });
  const backups = new Map<string, Buffer | null>();
  const downloaded: { file: string; target: string; temp: string }[] = [];
  try {
    for (let i = 0; i < SOURCE_FILES.length; i++) {
      const item = SOURCE_FILES[i];
      onProgress({ phase: 'catalog', message: `正在下载最新角色配置表（${i + 1}/${SOURCE_FILES.length}）…` });
      const response = await fetchResource(item.url, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw new Error(`下载 ${item.file} 失败（HTTP ${response.status}）`);
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length < 500) throw new Error(`下载 ${item.file} 内容异常（${data.length} 字节）`);
      const target = path.join(sourceDir, item.file);
      const temp = `${target}.download`;
      fs.writeFileSync(temp, data);
      backups.set(target, fs.existsSync(target) ? fs.readFileSync(target) : null);
      downloaded.push({ file: item.file, target, temp });
    }
    for (const item of downloaded) renameFileSync(item.temp, item.target);
  } catch (error) {
    for (const item of downloaded) {
      try { fs.rmSync(item.temp, { force: true }); } catch { /* ignore */ }
      const previous = backups.get(item.target);
      try {
        if (previous) fs.writeFileSync(item.target, previous);
        else fs.rmSync(item.target, { force: true });
      } catch { /* ignore */ }
    }
    throw error;
  }
}

export interface RefreshResult {
  targets: number;
  checked: number;
  failed: number;
  warnings: string[];
  errors: { error: string }[];
  stats?: unknown;
}

export async function refreshCatalog(root: string, options: {
  fetchResource: ServiceOptions['fetchResource'];
  onProgress?: (patch: Record<string, unknown>) => void;
}): Promise<RefreshResult> {
  const progress = (patch: Record<string, unknown>) => options.onProgress?.(patch);
  progress({ phase: 'catalog', message: '正在下载最新角色配置表…', targets: 0, checked: 0, failed: 0 });
  await downloadSourceBins(root, options.fetchResource, progress);

  const env: Record<string, string> = { FWKR_DATA_ROOT: root };
  const isDefaultRoot = path.resolve(root) === repoDefaultRoot();
  if (!isDefaultRoot) env.FWKR_SEED_FILE = 'skip';

  progress({ phase: 'catalog', message: '正在更新角色与剧情目录…' });
  const seeded = await runTool('build_seed.mjs', env);
  if (seeded.code !== 0) {
    const detail = seeded.stderr.trim().split(/\r?\n/).slice(-3).join(' ') || seeded.stdout.trim().slice(-300);
    throw new Error('更新角色目录失败：' + (detail || `脚本退出码 ${seeded.code}`));
  }

  const plan = readJson<{ logical: string; url?: string; source?: string }[]>(path.join(root, 'state', 'asset-plan.json'), []);
  const mediaRoot = path.join(root, 'library', 'media');
  const present = plan.filter(item => {
    try { return fs.statSync(path.join(mediaRoot, item.logical)).size > 0; } catch { return false; }
  }).length;
  progress({ phase: 'catalog', targets: plan.length, checked: present, failed: 0, message: '正在下载缺失的角色资源…' });

  const downloaded = await runTool('download_assets.mjs', { FWKR_DATA_ROOT: root }, line => {
    const match = /^progress (\d+)\/(\d+)/.exec(line);
    if (match) progress({ targets: present + Number(match[2]), checked: present + Number(match[1]), phase: 'catalog' });
  });

  let summary: { total?: number; todo?: number; ok?: number; failed?: number } = {};
  const lines = downloaded.stdout.trim().split(/\r?\n/).filter(Boolean);
  try { summary = JSON.parse(lines[lines.length - 1] || '{}'); } catch { /* ignore */ }
  const failed = Number(summary.failed ?? 0);
  const errors: { error: string }[] = [];
  if (failed > 0) {
    const failedLines = downloaded.stderr.split(/\r?\n/).filter(line => /^[^\s].*:\s/.test(line) && !line.startsWith('progress ')).slice(0, 20);
    for (const line of failedLines) errors.push({ error: line });
    if (!errors.length) errors.push({ error: `有 ${failed} 项资源下载失败。` });
  } else if (downloaded.code !== 0) {
    const detail = downloaded.stderr.trim().split(/\r?\n/).slice(-2).join(' ') || `脚本退出码 ${downloaded.code}`;
    errors.push({ error: '资源下载异常：' + detail });
  }
  const total = plan.length;
  const checked = present + Number(summary.ok ?? 0);
  return {
    targets: total,
    checked: Math.min(total, checked),
    failed,
    warnings: failed > 0 ? [`有 ${failed} 项资源未能下载，其余资源已更新。`] : [],
    errors,
    stats: readJson<Record<string, unknown>>(path.join(root, 'library', 'index.json'), {}).stats,
  };
}

export function createDiscoveryService({ root, origin, fetchResource }: ServiceOptions) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let release: (() => void) | null = null;
      try { release = acquirePackLock(root); }
      catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 409); }
      const rel = release;
      const state: Record<string, unknown> = {
        type: 'catalog', state: 'running', phase: 'catalog', scope: 'catalog', roles: [],
        targets: 0, checked: 0, failed: 0, errors: [], warnings: [],
        started: new Date().toISOString(), pid: process.pid,
      };
      const statusFile = path.join(root, 'state', 'collect-status.json');
      const save = (patch: Record<string, unknown>) => {
        Object.assign(state, patch);
        fs.mkdirSync(path.dirname(statusFile), { recursive: true });
        writeAtomicFileSync(statusFile, JSON.stringify(state));
      };
      try { save({}); }
      catch (error) { try { rel(); } catch { /* ignore */ } throw error; }
      const initial = { ...state };
      Promise.resolve().then(async () => {
        try {
          const beforeFile = path.join(root, 'library', 'index.json');
          const before = readJson<{ characters?: { id: string }[] }>(beforeFile, { characters: [] });
          const known = new Set((before.characters || []).map(character => String(character.id)));
          const result = await refreshCatalog(root, {
            fetchResource,
            onProgress: patch => save({ ...patch, state: 'running' }),
          });
          const library = readJson<{ characters?: { id: string }[]; stats?: unknown }>(beforeFile, { characters: [] });
          const addedIds = (library.characters || []).filter(character => !known.has(String(character.id))).map(character => String(character.id));
          save({
            type: 'catalog', state: result.failed > 0 ? 'partial' : 'ready', phase: 'done', scope: 'catalog', roles: [],
            targets: result.targets, checked: result.checked, failed: result.failed,
            addedIds, added: addedIds.length, missingIds: [], warnings: result.warnings, errors: result.errors,
            stats: result.stats || library.stats, finished: new Date().toISOString(),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          save({ state: 'failed', phase: 'done', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          try { rel(); } catch { /* ignore */ }
        }
      }).catch(error => console.error('[fkwr] discover error', error));
      return jsonResponse(initial, 202);
    },
  };
}

export { lockPath, lockBusy };
