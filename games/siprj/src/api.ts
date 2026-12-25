import { API_URL } from './constants.ts';
import { packRequest, unpackResponse } from './crypto.ts';

export async function apiCall(
  fetchResource: any,
  c: string,
  f: string,
  extra: Record<string, unknown> = {},
  { retries = 3, timeoutMs = 45000 }: { retries?: number; timeoutMs?: number } = {},
): Promise<any> {
  const { body } = packRequest(c, f, extra);
  let lastError: any = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchResource(API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: '*/*',
          'accept-viewtype': '7',
          'user-agent': 'Mozilla/5.0',
          origin: 'https://prod.app.siprj.com',
          referer: 'https://prod.app.siprj.com/login.php',
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`API ${c}/${f} HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const data = unpackResponse(buf);
      if (!data || typeof data !== 'object') throw new Error(`API ${c}/${f} 返回格式异常`);
      return data;
    } catch (err: any) {
      lastError = err;
      if (attempt < retries) await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastError || new Error(`API ${c}/${f} 请求失败`);
}

/** Concurrent map helper with small worker pool (keeps server load gentle). */
export async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return results;
}
