#!/usr/bin/env node
// Download the curated fkwr asset plan directly from the public CDN (no auth / no IP lock).
// Usage: node games/fkwr/tools/download_assets.mjs
// Optional: FWKR_CONCURRENCY=8, FWKR_PROXY=http://127.0.0.1:7890 (default: direct, --noproxy '*').
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', '..');
const gameRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataRoot = process.env.FWKR_DATA_ROOT || path.join(repoRoot, 'parsed-data', 'fkwr');
const plan = JSON.parse(fs.readFileSync(path.join(dataRoot, 'state', 'asset-plan.json'), 'utf8'));
const proxy = process.env.FWKR_PROXY || '';
const concurrency = Math.max(1, Number(process.env.FWKR_CONCURRENCY || 8));
const libraryRoot = path.join(dataRoot, 'library', 'media');

// Minimal reader for h5_armature_ingame.bin (self-contained DEFLATE + binary object table).
class Reader {
  constructor(buf) { this.b = buf; this.p = 0; }
  u8() { return this.b[this.p++]; }
  i8() { const v = this.b[this.p++]; return v > 127 ? v - 256 : v; }
  u16() { const v = this.b.readUInt16LE(this.p); this.p += 2; return v; }
  i16() { const v = this.b.readInt16LE(this.p); this.p += 2; return v; }
  i32() { const v = this.b.readInt32LE(this.p); this.p += 4; return v; }
  u32() { const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
  str(n) { const s = this.b.toString('utf8', this.p, this.p + n); this.p += n; return s; }
  readObj() {
    const e = this.i8();
    if (e > -100) return e;
    switch (e) {
      case -100: return null;
      case -101: return true;
      case -102: return false;
      case -103: case -105: case -107: { const n = this.u8(); const a = []; for (let i = 0; i < n; i++) a.push(this.readObj()); return a; }
      case -104: case -106: case -108: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.readObj()); return a; }
      case -111: { const n = this.u8(); return this.str(n); }
      case -112: { const n = this.u16(); return this.str(n); }
      case -120: { const n = this.u32(); return this.str(n); }
      case -109: { const n = this.u8(); const o = {}; for (let i = 0; i < n; i++) { const k = this.readObj(); const v = this.readObj(); o[k] = v; } return o; }
      case -110: { const n = this.u16(); const o = {}; for (let i = 0; i < n; i++) { const k = this.readObj(); const v = this.readObj(); o[k] = v; } return o; }
      case -113: { this.u16(); this.u16(); this.u16(); this.u16(); this.u16(); this.u16(); return null; }
      case -114: return this.i8();
      case -115: return this.i16();
      case -116: return this.i32();
      case -117: { const lo = this.u32(); const hi = this.i32(); return (BigInt(hi) << 32n) | BigInt(lo); }
      default: throw new Error(`unknown flag ${e} at ${this.p}`);
    }
  }
}

let armaturePack = null;
function armatureValue(key) {
  if (!armaturePack) {
    const file = path.join(dataRoot, 'state', 'source', 'h5_armature_ingame.bin');
    if (!fs.existsSync(file)) throw new Error(`缺少 ${file}（源数据表），无法还原 DragonBones JSON`);
    const raw = zlib.inflateRawSync(fs.readFileSync(file));
    const reader = new Reader(raw);
    reader.p = raw.readUInt32LE(raw.length - 4);
    armaturePack = { reader, pos: reader.readObj() };
  }
  if (!(key in armaturePack.pos)) throw new Error(`h5_armature_ingame.bin 缺少键：${key}`);
  armaturePack.reader.p = armaturePack.pos[key];
  return armaturePack.reader.readObj();
}

function runCurl(url, output) {
  const args = [
    '--ssl-no-revoke', '--fail', '--location', '--silent', '--show-error',
    '--connect-timeout', '15', '--max-time', '240',
    '--retry', '2', '--retry-delay', '1',
    ...(proxy ? ['--proxy', proxy] : ['--noproxy', '*']),
    '--output', output, '--write-out', '%{http_code}', url,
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

async function writeLocal(item, dest) {
  const tmp = `${dest}.part`;
  if (item.source === 'armature') {
    const value = armatureValue(item.key);
    const data = typeof value === 'string' ? value : JSON.stringify(value);
    fs.writeFileSync(tmp, data);
  } else {
    throw new Error('未知的本地资源来源');
  }
  fs.renameSync(tmp, dest);
}

async function worker() {
  while (true) {
    const index = next++;
    if (index >= todo.length) return;
    const item = todo[index];
    const dest = path.join(libraryRoot, item.logical);
    const tmp = `${dest}.part`;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      if (item.source === 'armature') {
        await writeLocal(item, dest);
      } else {
        if (!item.url) throw new Error('缺少下载地址');
        await runCurl(item.url, tmp);
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) throw new Error('空文件');
        fs.renameSync(tmp, dest);
      }
      ok++;
    } catch (error) {
      failed++;
      if (errors.length < 20) errors.push(`${item.logical}: ${error instanceof Error ? error.message : error}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
    const done = ok + failed;
    if (done % 50 === 0 || done === todo.length) {
      console.error(`progress ${done}/${todo.length} ok=${ok} failed=${failed}`);
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
if (errors.length) console.error(errors.join('\n'));
console.log(JSON.stringify({ total: plan.length, todo: todo.length, ok, failed, gameRoot: path.basename(gameRoot) }));
if (failed) process.exit(1);
