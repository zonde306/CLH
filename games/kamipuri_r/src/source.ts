import { USER_AGENT } from './constants.ts';

export type AnyMap = { [key: string]: any };
export type FetchFn = (url: string, options?: RequestInit) => Promise<Response>;

function httpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export async function fetchBuffer(fetcher: FetchFn, url: string, timeoutMs = 120_000, retries = 3): Promise<Buffer> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('下载超时')), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetcher(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
        signal: controller.signal,
      });
      if (res.status === 404) throw httpError(404, `资源不存在（404）：${url}`);
      if (!res.ok) throw httpError(res.status, `CDN 返回 HTTP ${res.status}：${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if ((lastError as AnyMap).status === 404 || attempt === retries - 1) break;
      await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || httpError(502, `下载失败：${url}`);
}
