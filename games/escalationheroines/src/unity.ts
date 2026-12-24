import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const candidates = () => {
  const list: string[] = [];
  if (process.env.ESCALATIONHEROINES_PYTHON) list.push(process.env.ESCALATIONHEROINES_PYTHON);
  if (process.env.VAULT_PYTHON) list.push(process.env.VAULT_PYTHON);
  const suffix = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  list.push(path.resolve(__dirname, '../../../.tools/python/escalationheroines', suffix));
  list.push(path.resolve(__dirname, '../../../.tools/python/ayarabux', suffix));
  list.push(path.resolve(__dirname, '../../../.tools/python/imys_r', suffix));
  return list;
};

export function pythonPath(): string {
  const found = candidates().find(file => fs.existsSync(file));
  if (!found) throw new Error('请运行 npm run setup:python -- escalationheroines 安装 Python 依赖。');
  return found;
}

export function runPython(script: string, request: any, { maxBytes = 128 * 1024 * 1024, timeoutMs = 900000 } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), ['-X', 'utf8', path.resolve(__dirname, '../python', script)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    });
    let output = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('escalationheroines 资源解析超时。')); }, timeoutMs);
    child.stdout.on('data', data => {
      output += data;
      if (output.length > maxBytes) { child.kill(); reject(new Error('解包输出超过大小限制。')); }
    });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-4000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (code) reject(new Error(stderr.trim() || `escalationheroines 资源解析失败（退出码 ${code}）。`));
      else {
        try { resolve(JSON.parse(output)); }
        catch { reject(new Error('escalationheroines 资源解析结果无效。')); }
      }
    });
    child.stdin.end(JSON.stringify(request ?? {}));
  });
}
