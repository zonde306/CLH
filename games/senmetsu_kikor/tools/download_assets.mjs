#!/usr/bin/env node
// Download the curated asset plan through the overseas HTTP(S) SOCKS proxy.
// Usage: SENMETSU_PROXY=socks5h://127.0.0.1:1080 node games/senmetsu_kikor/tools/download_assets.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', '..');
const dataRoot = process.env.SENMETSU_DATA_ROOT || path.join(repoRoot, 'parsed-data', 'senmetsu_kikor');
const plan = JSON.parse(fs.readFileSync(path.join(dataRoot, 'state', 'asset-plan.json'), 'utf8'));
const proxy = process.env.SENMETSU_PROXY || 'socks5h://127.0.0.1:1080';
const concurrency = Math.max(1, Number(process.env.SENMETSU_DOWNLOAD_CONCURRENCY || 8));
const libraryRoot = path.join(dataRoot, 'library', 'media');

function runCurl(url, output) {
  const args = [
    '--ssl-no-revoke', '--fail', '--location', '--silent', '--show-error',
    '--connect-timeout', '15', '--max-time', '240',
    '--retry', '2', '--retry-delay', '1',
    '--proxy', proxy, '--output', output, '--write-out', '%{http_code}', url,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('curl.exe', args, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0 && out.trim() === '200') resolve();
      else reject(new Error(`curl ${code} ${out.trim()} ${err.trim().slice(0, 200)}`));
    });
  });
}

const todo = plan.filter(item => {
  if (!item.logical || item.logical.includes('..')) throw new Error(`非法资源路径：${item.logical}`);
  const dest = path.join(libraryRoot, item.logical);
  return !(fs.existsSync(dest) && fs.statSync(dest).size > 0);
});
let next = 0;
let ok = 0;
let failed = 0;
const errors = [];
async function worker() {
  while (true) {
    const index = next++;
    if (index >= todo.length) return;
    const item = todo[index];
    const dest = path.join(libraryRoot, item.logical);
    const tmp = `${dest}.part`;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      await runCurl(item.url, tmp);
      if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) throw new Error('空文件');
      fs.renameSync(tmp, dest);
      ok++;
    } catch (error) {
      failed++;
      if (errors.length < 20) errors.push(`${item.logical}: ${error instanceof Error ? error.message : error}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
    const done = ok + failed;
    if (done % 25 === 0 || done === todo.length) {
      console.error(`progress ${done}/${todo.length} ok=${ok} failed=${failed}`);
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
if (errors.length) console.error(errors.join('\n'));
console.log(JSON.stringify({ total: plan.length, todo: todo.length, ok, failed }));
if (failed) process.exit(1);
