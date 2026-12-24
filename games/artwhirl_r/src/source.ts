import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const ASSET_BASE = 'https://front-master.tencross.site/';
export const API_BASE = 'https://server-master-pc-r.tencross.site/';
export const ASSET_REFERER = 'https://front-master.tencross.site/';
export const API_REFERER = 'https://osapi.games.dmm.com/';
export const GAME_URL = 'https://play.games.dmm.co.jp/game/artwhirl_r';

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'stories'] as const;

export function readJson(file: string, fallback: any = null): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file: string, data: unknown) {
  writeAtomicFileSync(file, JSON.stringify(data));
}

export function fileExists(file: string): boolean {
  try { return fs.statSync(file).size > 0; } catch { return false; }
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const count = Math.max(1, Math.min(limit, items.length || 1));
  const workers = Array.from({ length: count }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function encodePath(sub: string): string {
  return sub.split('/').map(part => encodeURIComponent(part)).join('/');
}

export function assetUrl(sub: string): string {
  return ASSET_BASE + encodePath(sub.replace(/^\/+/, ''));
}

export function scriptUrl(scriptId: string): string {
  return assetUrl(`res/script/${scriptId}.json`);
}

/** 包装 CDN fetch：补 Referer / UA，并处理 _r 后缀图的降级。 */
export function wrapAssetFetch(fetchResource: any) {
  return async (url: string, options: any = {}): Promise<Response> => {
    const headers = { Referer: ASSET_REFERER, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ...(options.headers || {}) };
    return fetchResource(url, { ...options, headers, signal: options.signal || AbortSignal.timeout(120000) });
  };
}

export async function apiPost(fetchResource: any, session: { userId: string; token: string }, endpoint: string, params: Record<string, string | number> = {}): Promise<any> {
  const body = new URLSearchParams({
    owner_user_id: String(session.userId),
    owner_user_token: String(session.token),
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))
  }).toString();
  const res = await fetchResource(API_BASE + endpoint.replace(/^\/+/, ''), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Referer: API_REFERER,
      Origin: 'https://osapi.games.dmm.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    },
    body,
    signal: AbortSignal.timeout(45000)
  });
  if (!res.ok) throw new Error(`接口 ${endpoint} 请求失败（HTTP ${res.status}）。`);
  const json = await res.json().catch(() => null) as any;
  if (!json || typeof json !== 'object') throw new Error(`接口 ${endpoint} 返回格式异常。`);
  const server = json.head?.server || {};
  if (server.error_level !== 0 && server.error_level !== undefined) {
    const message = server.error_message || server.system_message || `错误码 ${server.error_level}`;
    // error_level=3 / error_code=3 是登录态校验失败（用户不存在/token 错误）；error_level=2 是业务拒绝（章节未解锁参数、关卡不存在、活动过期等）
    const isSession = Number(server.error_level) >= 3 || Number(server.error_code) === 3 || message.includes('ユーザー情報が取得できません');
    const err = new Error(isSession ? `会话参数无效或已过期（${endpoint}）：${message}` : `接口 ${endpoint} 返回错误（${server.error_code ?? server.error_level}）：${message}`) as any;
    err.sessionInvalid = isSession;
    throw err;
  }
  return json.body || {};
}

export function storyFileId(scriptId: string): string {
  return 'aw-' + createHash('sha1').update(scriptId).digest('hex').slice(0, 14);
}

export function safeRoleId(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return /^(?:[A-Z0-9_]{2,64}|group-[a-z0-9-]{2,40})$/.test(text) ? text : null;
}

/**
 * 下载远程资源到本地 library/ 下的相对路径。已存在则跳过（force 除外）。
 * 返回 'saved' | 'skipped' | 'failed'。
 */
export async function downloadFile(
  fetchResource: any,
  sub: string,             // res/ 下的子路径，如 'bg/xx.jpg'、'sound/bgm/a.mp3'、'voice/g/v.mp3'
  dest: string,            // 本地完整路径
  { force = false, expectJson = false, retries = 3 }: { force?: boolean; expectJson?: boolean; retries?: number } = {}
): Promise<'saved' | 'skipped' | 'failed'> {
  if (!force && fileExists(dest)) return 'skipped';
  const cleanSub = sub.replace(/^\/+/, '').replace(/^res\//, '');
  const candidates = [assetUrl('res/' + cleanSub)];
  if (/_r\.(jpg|png)$/i.test(cleanSub)) candidates.push(assetUrl('res/' + cleanSub.replace(/_r\.(jpg|png)$/i, '.$1')));

  for (const url of candidates) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const res = await wrapAssetFetch(fetchResource)(url);
        if (res.status === 404 || res.status === 403) break; // 尝试下一个候选 URL（如去掉 _r）
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error('空响应');
        if (expectJson) JSON.parse(buf.toString('utf8'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        writeAtomicFileSync(dest, buf);
        return 'saved';
      } catch (error: any) {
        const msg = String(error?.message || error);
        if (/HTTP (404|403)/.test(msg)) break;
        if (attempt === retries - 1 && url === candidates.at(-1)) return 'failed';
        await sleep(400 * (attempt + 1));
      }
    }
  }
  return 'failed';
}
