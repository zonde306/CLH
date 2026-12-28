import {
  CONFIG_LIST_KEYS, CONFIG_LIST_URL, I18N_URL, SERVER_CONFIG_URL, TABLE_BASE_FALLBACK, TABLE_FILES, encodePath,
} from './constants.ts';
import { fetchBuffer, type FetchFn } from './download.ts';

export type TableKey = 'hero' | 'skin' | 'story' | 'storyMsg' | 'storyCollect' | 'storyHero';

export interface SourceData {
  tables: Record<TableKey, Record<string, unknown>[]>;
  i18n: Record<string, string>;
  tableVersions: Record<TableKey, string>;
  tableBase: string;
  i18nBytes: number;
  fetchedAt: string;
}

export interface SourcePatch {
  phase?: string;
  detail?: string;
  done?: number;
  total?: number;
  [key: string]: unknown;
}

export type SourceProgress = (patch: SourcePatch) => void;

function parseRows(buf: Buffer, label: string): Record<string, unknown>[] {
  let text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`表解析失败（${label}）：${(error as Error).message}`);
  }
  if (Array.isArray(parsed)) return parsed as Record<string, unknown>[];
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['data', 'rows', 'list', 'items']) {
      if (Array.isArray(obj[key])) return obj[key] as Record<string, unknown>[];
    }
    // Some exports are maps keyed by row id.
    const values = Object.values(obj);
    if (values.length && values.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
      return values as Record<string, unknown>[];
    }
  }
  return [];
}

async function fetchJsonWithRetry(fetcher: FetchFn, url: string, label: string): Promise<Record<string, unknown>> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const buf = await fetchBuffer(fetcher, url, { timeoutMs: 25000, attempts: 4 });
      const text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
      throw new Error('响应不是 JSON 对象');
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    }
  }
  throw new Error(`${label} 获取失败：${(lastError as Error)?.message || lastError}`);
}

async function resolveTableBase(fetcher: FetchFn): Promise<{ tableBase: string; versions: Partial<Record<TableKey, string>> }> {
  const versions: Partial<Record<TableKey, string>> = {};
  let tableBase = TABLE_BASE_FALLBACK;
  try {
    const serverConfig = await fetchJsonWithRetry(fetcher, SERVER_CONFIG_URL, 'serverConfig');
    const dmm = (serverConfig.dmm || {}) as Record<string, unknown>;
    const candidate = typeof dmm.table_address === 'string' ? dmm.table_address : '';
    if (candidate.startsWith('https://') && candidate.endsWith('/')) tableBase = candidate;
  } catch {
    // fall back to the known client OSS table folder
  }
  try {
    const list = await fetchJsonWithRetry(fetcher, CONFIG_LIST_URL, 'config_list');
    const data = (list.data || list.res || list) as Record<string, unknown>;
    for (const [remote, key] of Object.entries(CONFIG_LIST_KEYS)) {
      const value = data[remote];
      if (typeof value === 'string' && /^[a-z0-9_.]+\.xlsx\.v\d+$/i.test(value)) versions[key as TableKey] = value;
    }
  } catch {
    // fall back to last verified bundle names
  }
  return { tableBase, versions };
}

export async function fetchSource(fetcher: FetchFn, options: { onProgress?: SourceProgress; force?: boolean } = {}): Promise<SourceData> {
  const progress = options.onProgress || (() => {});
  progress({ phase: 'tables', detail: '读取表索引' });
  const { tableBase, versions } = await resolveTableBase(fetcher);
  const tableVersions = {} as Record<TableKey, string>;
  const tables = {} as Record<TableKey, Record<string, unknown>[]>;
  const keys: TableKey[] = ['hero', 'skin', 'story', 'storyMsg', 'storyCollect', 'storyHero'];
  let done = 0;
  for (const key of keys) {
    const file = versions[key] || TABLE_FILES[key];
    tableVersions[key] = file;
    progress({ phase: 'tables', detail: `下载 ${file}`, done, total: keys.length + 1 });
    const url = `${tableBase}${encodePath(file)}`;
    const buf = await fetchBuffer(fetcher, url, { timeoutMs: 30000, attempts: 5 });
    tables[key] = parseRows(buf, file);
    done++;
    progress({ phase: 'tables', done, total: keys.length + 1 });
  }
  progress({ phase: 'tables', detail: '下载 ja.json', done, total: keys.length + 1 });
  const i18nBuf = await fetchBuffer(fetcher, I18N_URL, { timeoutMs: 30000, attempts: 5 });
  let i18n: Record<string, string> = {};
  try {
    const parsed = JSON.parse(i18nBuf.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) i18n = parsed as Record<string, string>;
  } catch (error) {
    throw new Error(`ja.json 解析失败：${(error as Error).message}`);
  }
  done++;
  progress({ phase: 'tables', done, total: keys.length + 1, detail: '文本下载完成' });
  return {
    tables,
    i18n,
    tableVersions,
    tableBase,
    i18nBytes: i18nBuf.length,
    fetchedAt: new Date().toISOString(),
  };
}

export function hasCompleteSource(source: SourceData | null | undefined): boolean {
  if (!source?.tables) return false;
  return (['hero', 'skin', 'story', 'storyMsg', 'storyCollect', 'storyHero'] as TableKey[])
    .every(key => Array.isArray(source.tables[key]) && source.tables[key].length > 0)
    && !!source.i18n && Object.keys(source.i18n).length > 0;
}
