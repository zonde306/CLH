import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';

export const ASSET_BASE = 'https://koi-server-master.tencross.site/master/';
export const API_BASE = 'https://koi-server-master.tencross.site/master/api/';
export const ASSET_REFERER = 'https://koi-server-master.tencross.site/master/';
export const GAME_URL = 'https://play.games.dmm.co.jp/game/jyogakuen';

export const VALID_SCOPES = ['all', 'portraits', 'cg', 'motions', 'voices', 'stories'] as const;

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

/** 本地资源相对路径（res/ 下）到远程 CDN URL 的映射。 */
export function resourceUrl(sub: string): string {
  const clean = sub.replace(/^\/+/, '').replace(/^res\//, '');
  const sizedCard = /^card\/(xxxs|xs|s|m|l|xl|xxl)\/([^/]+)$/i.exec(clean);
  if (sizedCard) return ASSET_BASE + 'img/p/card/' + sizedCard[1].toLowerCase() + '/' + encodeURIComponent(sizedCard[2]);
  const prefixes: [string, string][] = [
    ['bg/', 'html5/img/p/story_bg/'],
    ['chara/', 'html5/swf/p/chara/m/'],
    ['clothes/', 'html5/img/p/clothes/m/'],
    ['item/', 'html5/img/p/story_item/'],
    ['movie/', 'html5/img/p/movie/'],
    ['bgm/', 'music/p/bgm/'],
    ['se/', 'music/p/se/'],
    ['voice/chara/', 'music/p/voice/chara/'],
    ['voice/card/', 'music/p/voice/card/'],
    ['card/', 'img/p/card/xxl/'],
    ['scene/', 'img/p/scene/'],
    ['avatar/', 'img/p/chara/xs/']
  ];
  for (const [prefix, remote] of prefixes) {
    if (clean.startsWith(prefix)) return ASSET_BASE + remote + encodePath(clean.slice(prefix.length));
  }
  return ASSET_BASE + encodePath(clean);
}

export function scriptUrl(scriptId: string): string {
  const clean = scriptId.replace(/^\/+/, '').replace(/\.json$/i, '');
  return ASSET_BASE + 'story/p/' + encodePath(clean) + '.json';
}

/** 包装 CDN fetch：补 Referer / UA。 */
export function wrapAssetFetch(fetchResource: any) {
  return async (url: string, options: any = {}): Promise<Response> => {
    const headers = { Referer: ASSET_REFERER, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ...(options.headers || {}) };
    return fetchResource(url, { ...options, headers, signal: options.signal || AbortSignal.timeout(120000) });
  };
}

export async function apiPost(fetchResource: any, session: { userId: string; token: string }, endpoint: string, params: Record<string, string | number> = {}): Promise<any> {
  const uid = String(session.userId);
  const path = endpoint.replace(/^\/+/, '').replace('{uid}', encodeURIComponent(uid));
  const body = new URLSearchParams({
    user_id: uid,
    login_token: String(session.token),
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))
  }).toString();
  const res = await fetchResource(API_BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Referer: ASSET_REFERER,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    },
    body,
    signal: AbortSignal.timeout(45000)
  });
  if (!res.ok) throw new Error(`接口 ${endpoint} 请求失败（HTTP ${res.status}）。`);
  const json = await res.json().catch(() => null) as any;
  if (!json || typeof json !== 'object') throw new Error(`接口 ${endpoint} 返回格式异常。`);
  if (json.result !== 'OK') {
    const code = String(json.error_code || '');
    const message = String(json.message || code || '未知错误');
    const isSession = /SYSTEM_ERROR_9[78]/.test(code) || /ログイン|ユーザー情報|トークン/.test(message);
    const err = new Error(isSession ? `会话参数无效或已过期（${endpoint}）：${message}` : `接口 ${endpoint} 返回错误（${code}）：${message}`) as any;
    err.sessionInvalid = isSession;
    throw err;
  }
  return json.data ?? {};
}

export function storyFileId(scriptId: string): string {
  return 'jy-' + createHash('sha1').update(scriptId).digest('hex').slice(0, 14);
}

export function safeRoleId(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return /^(?:[A-Za-z0-9_]{1,64}|group-[a-z0-9-]{2,40})$/.test(text) ? text : null;
}

/** 下载远程资源到本地 library/ 下的相对路径。已存在则跳过（force 除外）。 */
export async function downloadFile(
  fetchResource: any,
  sub: string,
  dest: string,
  { force = false, expectJson = false, retries = 3 }: { force?: boolean; expectJson?: boolean; retries?: number } = {}
): Promise<'saved' | 'skipped' | 'failed'> {
  if (!force && fileExists(dest)) return 'skipped';
  const url = resourceUrl(sub);
  const doFetch = wrapAssetFetch(fetchResource);
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await doFetch(url);
      if (res.status === 404 || res.status === 403) return 'failed';
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('空响应');
      if (expectJson) JSON.parse(buf.toString('utf8'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      writeAtomicFileSync(dest, buf);
      return 'saved';
    } catch (error: any) {
      const msg = String(error?.message || error);
      if (/HTTP (404|403)/.test(msg)) return 'failed';
      if (attempt === retries - 1) return 'failed';
      await sleep(400 * (attempt + 1));
    }
  }
  return 'failed';
}

/** 下载并压缩剧本 JSON。 */
export async function downloadScript(
  fetchResource: any,
  scriptId: string,
  dest: string,
  { force = false, retries = 3 }: { force?: boolean; retries?: number } = {}
): Promise<'saved' | 'skipped' | 'failed'> {
  if (!force && fileExists(dest)) return 'skipped';
  const url = scriptUrl(scriptId);
  const doFetch = wrapAssetFetch(fetchResource);
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await doFetch(url);
      if (res.status === 404 || res.status === 403) return 'failed';
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const data = JSON.parse(text);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      writeAtomicFileSync(dest, JSON.stringify(data));
      return 'saved';
    } catch (error: any) {
      const msg = String(error?.message || error);
      if (/HTTP (404|403)/.test(msg)) return 'failed';
      if (attempt === retries - 1) return 'failed';
      await sleep(400 * (attempt + 1));
    }
  }
  return 'failed';
}
