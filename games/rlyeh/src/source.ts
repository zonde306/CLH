import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { downloadUrls } from '../../../app/download.ts';
import { loadPack, routeKey } from '../../../app/pack.ts';

const API_ORIGIN = 'https://api.cthulhu-rog.net';
const CDN_ORIGIN = 'https://assets.cthulhu-rog.net';

function readJson<T = any>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomicFileSync(file, JSON.stringify(value));
}

function keyStream(): Buffer {
  const source = Buffer.from('KYSSTMDL', 'ascii');
  const buf = Buffer.from(source.map(byte => byte ^ 0x55));
  const digest = crypto.createHash('sha256').update(buf).digest();
  const mixed = Buffer.from(digest.map(byte => byte ^ 0xAA));
  const even: number[] = [];
  const odd: number[] = [];
  for (let index = 0; index < mixed.length; index += 1) (index % 2 === 0 ? even : odd).push(mixed[index]);
  const key = Buffer.from([...even, ...odd]);
  return Buffer.concat([key, Buffer.from(key).reverse()]);
}

function decryptBundle(data: Buffer): Buffer {
  if (data.subarray(0, 7).toString('ascii') === 'UnityFS') return data;
  const stream = keyStream();
  const out = Buffer.allocUnsafe(data.length);
  for (let index = 0; index < data.length; index += 1) out[index] = data[index] ^ stream[index % stream.length];
  return out;
}

async function fetchVersion(fetchResource: any): Promise<{ ds: string; version: string; abpfx: string }> {
  const response = await fetchResource(`${API_ORIGIN}/api/asset_bundle/version`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  });
  if (!response.ok) throw new Error(`version API HTTP ${response.status}`);
  const payload = await response.json();
  const data = payload?.data || {};
  if (!data.version) throw new Error('version API 未返回版本号。');
  return { ds: data.ds || 'production', version: String(data.version), abpfx: data.abpfx || data.ds || 'production' };
}

async function fetchAblist(root: string, fetchResource: any, version: { ds: string; version: string }) {
  const cache = path.join(root, 'cache', `ablist-${version.version}.json`);
  const cached = readJson<any>(cache, null);
  if (cached?.data && cached.baseVersion != null) return cached;
  const url = `${CDN_ORIGIN}/assetbundles/${version.ds}/${version.version}/webgl_r18/ablist.json`;
  const response = await fetchResource(url, { redirect: 'error' });
  if (!response.ok) throw new Error(`ablist HTTP ${response.status}`);
  const data = await response.json();
  writeJson(cache, data);
  return data;
}

function bundleKey(logical: string): string {
  const key = logical.toLowerCase().replaceAll('/', '-');
  return crypto.createHash('md5').update(key).digest('hex') + '.bytes';
}

function resolveBundle(ablist: any, logical: string, version: { ds: string }, baseVersion: string) {
  const key = bundleKey(logical);
  const entry = (ablist?.data || []).find((item: any) => item.path === key);
  if (!entry) return null;
  return {
    logical,
    key,
    hash: entry.hash,
    path: entry.path,
    size: entry.size,
    url: `${CDN_ORIGIN}/assetbundles/${version.ds}/ver_${baseVersion}/webgl_r18/${entry.hash}${entry.path}`
  };
}

function safeFile(logical: string): string {
  return logical.toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 120);
}

async function downloadBundles(root: string, fetchResource: any, bundles: any[], onProgress: (state: any) => void = () => {}) {
  const unique = new Map<string, any>();
  for (const item of bundles) {
    if (item?.entry?.url) unique.set(item.entry.url, item.entry);
  }
  const entries = [...unique.values()].map((entry: any) => ({ url: entry.url, size: entry.size }));
  if (entries.length) {
    await downloadUrls(root, entries, {
      fetchResource,
      maxBytes: 256 * 1024 * 1024,
      concurrency: 4,
      timeoutMs: 300000,
      onProgress
    });
  }
  const pack = loadPack(path.join(root, 'cache'));
  const work = path.join(root, 'cache', 'work');
  fs.mkdirSync(work, { recursive: true });
  const files = new Map<string, string | null>();
  for (const item of bundles) {
    const entry = item?.entry;
    if (!entry?.url) { files.set(item.logical, null); continue; }
    const record = pack.manifest.routes[routeKey('GET', entry.url)]?.at(-1);
    if (!record || record.status !== 200 || !record.body) { files.set(item.logical, null); continue; }
    const body = path.join(pack.root, 'bodies', record.body);
    if (!fs.existsSync(body)) { files.set(item.logical, null); continue; }
    const decrypted = decryptBundle(fs.readFileSync(body));
    const target = path.join(work, `${safeFile(item.logical)}-${crypto.createHash('sha1').update(item.logical).digest('hex').slice(0, 8)}.bin`);
    writeAtomicFileSync(target, decrypted);
    files.set(item.logical, target);
  }
  return files;
}

function runPython(root: string, command: string, payload: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const script = path.join(__dirname, '..', 'python', 'rlyeh_export.py');
    const python = process.env.RLYEH_PYTHON || process.env.VAULT_PYTHON || path.resolve(__dirname, '../../../.tools/python/rlyeh', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const child = spawn(python, ['-X', 'utf8', script], { cwd: root, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout = (stdout + data.toString('utf8')).slice(-16_000_000); });
    child.stderr.on('data', data => { stderr = (stderr + data.toString('utf8')).slice(-8000); });
    child.on('error', reject);
    child.on('exit', code => {
      if (code !== 0) { reject(new Error(stderr.trim() || `Python 导出失败（退出码 ${code}）。`)); return; }
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error(`Python 导出结果不是有效 JSON：${stdout.slice(-500)}`)); }
    });
    child.stdin.end(JSON.stringify({ command, ...payload }));
  });
}

export {
  API_ORIGIN, CDN_ORIGIN, readJson, writeJson, keyStream, decryptBundle, fetchVersion, fetchAblist,
  bundleKey, resolveBundle, downloadBundles, runPython
};
