import crypto from 'node:crypto';
import zlib from 'node:zlib';
import path from 'node:path';
import { readJson, writeJsonAtomic, type FetchFn } from './source.ts';

export { CONSOLE_SNIPPET } from '../viewer/session-snippet.ts';

export const API_BASE = 'https://api.detarikiz.com/';
export const GAME_VER = 'y1.13.32';
const DEFAULT_KEY = Buffer.from('E(a&AeS5c%~rUuk4Dz)LKFA,FdHKp6$q', 'utf8');
const DEFAULT_IV = Buffer.from('yD&LccDc.jRZf+8S', 'utf8');

export interface ParsedSessionInput {
  dmmId: string;
  guid?: string;
  sessionId?: string;
  userId?: string;
  accountId?: number;
}

export interface StoredSession {
  guid: string;
  dmmId: string;
  sessionId: string;
  userId: string;
  accountId: number;
  ver: string;
  updatedAt: string;
}

export const sessionCachePath = (root: string) => path.join(root, 'state', 'session.json');

export function loadStoredSession(root: string): StoredSession | null {
  const s = readJson<StoredSession | null>(sessionCachePath(root), null);
  if (!s || !/^\d{5,20}$/.test(String(s.dmmId || ''))) return null;
  return s;
}

export function saveStoredSession(root: string, s: StoredSession): void {
  writeJsonAtomic(sessionCachePath(root), s);
}

export function sessionStatusView(root: string) {
  const s = loadStoredSession(root);
  if (!s) return { cached: false };
  return {
    cached: true,
    dmmId: s.dmmId,
    guid: s.guid,
    userId: s.userId,
    accountId: s.accountId,
    updatedAt: s.updatedAt,
    sessionPreview: s.sessionId ? `${s.sessionId.slice(0, 6)}…${s.sessionId.slice(-4)}` : '',
    sessionText: JSON.stringify({ dmm_id: s.dmmId, guid: s.guid, session_id: s.sessionId, user_id: s.userId, account_id: s.accountId }),
  };
}

/** Lenient parser: JSON object/string, form string, URL, plain numeric dmm_id, or pasted console text. */
export function parseSessionInput(input: unknown): ParsedSessionInput | null {
  const out: Partial<ParsedSessionInput> = {};
  const pickObj = (o: Record<string, unknown>) => {
    const dmm = String(o.dmm_id ?? o.dmmId ?? o.viewer_id ?? o.viewerId ?? '').trim();
    if (/^\d{5,20}$/.test(dmm)) out.dmmId = dmm;
    const g = String(o.guid ?? '').trim();
    if (/^[0-9a-f]{32}$/i.test(g)) out.guid = g.toLowerCase();
    const sid = String(o.session_id ?? o.sessionId ?? '').trim();
    if (/^[A-Za-z0-9]{20,48}$/.test(sid)) out.sessionId = sid;
    const uid = String(o.user_id ?? o.userId ?? '').trim();
    if (/^\d{6,20}$/.test(uid)) out.userId = uid;
    const acc = Number(o.account_id ?? o.accountId ?? 0);
    if (Number.isFinite(acc) && acc > 0) out.accountId = Math.floor(acc);
  };

  if (input && typeof input === 'object' && !Array.isArray(input)) {
    pickObj(input as Record<string, unknown>);
    const nested = (input as Record<string, unknown>).session;
    if (!out.dmmId && nested && typeof nested === 'object') pickObj(nested as Record<string, unknown>);
  } else if (typeof input === 'string') {
    const text = input.trim();
    if (!text) return null;
    if (/^\d{5,20}$/.test(text)) return { dmmId: text };
    try {
      const j = JSON.parse(text);
      return parseSessionInput(j);
    } catch { /* not JSON */ }
    if (text.includes('=')) {
      try {
        const clean = text.includes('?') ? text.slice(text.indexOf('?') + 1) : text;
        const p = new URLSearchParams(clean);
        for (const [k, v] of p.entries()) pickObj({ [k]: v });
      } catch { /* ignore */ }
    }
    if (!out.dmmId) {
      const mD = text.match(/(?:dmm_id|dmmId|viewer_id|viewerId)\s*["']?\s*[:=]\s*["']?(\d{5,20})/i)
        || text.match(/[?&](?:viewer_id|dmm_id|viewerId|dmmId)=(\d{5,20})/i);
      if (mD) out.dmmId = mD[1];
    }
    if (!out.guid) {
      const mG = text.match(/\b[0-9a-f]{32}\b/i);
      if (mG) out.guid = mG[0].toLowerCase();
    }
    if (!out.sessionId) {
      const mS = text.match(/session_id\s*["']?\s*[:=]\s*["']?([A-Za-z0-9]{20,48})/i);
      if (mS) out.sessionId = mS[1];
    }
    if (!out.userId) {
      const mU = text.match(/[?&](?:uid|user_id)=(\d{6,20})/i);
      if (mU) out.userId = mU[1];
    }
  }

  if (!out.dmmId) return null;
  return out as ParsedSessionInput;
}

function encryptBody(obj: Record<string, unknown>, key = DEFAULT_KEY, iv = DEFAULT_IV): Buffer {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([c.update(gz), c.final()]);
}

function asRec(v: unknown): Record<string, unknown> {
  // SAFETY: narrows unknown JSON fields to plain objects (returns empty object otherwise).
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function decryptBody(buf: Buffer, keys: Buffer[] = [DEFAULT_KEY]): Record<string, unknown> {
  for (const k of keys) {
    try {
      const d = crypto.createDecipheriv('aes-256-cbc', k, DEFAULT_IV);
      const pt = Buffer.concat([d.update(buf), d.final()]);
      if (!pt.length) continue;
      const unpadLen = pt[pt.length - 1];
      const un = unpadLen > 0 && unpadLen <= 16 ? pt.subarray(0, pt.length - unpadLen) : pt;
      try {
        return asRec(JSON.parse(zlib.gunzipSync(un).toString('utf8')));
      } catch {
        return asRec(JSON.parse(un.toString('utf8')));
      }
    } catch { /* try next key */ }
  }
  throw new Error('API 响应解密失败。');
}

function errCode(j: Record<string, unknown>): string { return String(asRec(j.status).code || ''); }
function errMsg(j: Record<string, unknown>): string { return String(asRec(j.status).message || ''); }

export function explainApiStatus(j: Record<string, unknown>): string {
  const code = errCode(j);
  const msg = errMsg(j);
  if (code.endsWith('-506')) return '登录冲突（-506：账号正被另一台设备登录占用）。若浏览器游戏正在自动重连，请暂时关闭游戏页自动重登后重试。';
  if (code.startsWith('500-7')) return `会话已过期（${code}），需要重新登录获取 session_id。`;
  return `官方 API 返回错误 ${code || '未知'}（${msg || '无描述'}）`;
}

export class DtkClient {
  fetcher: FetchFn;
  guid: string;
  dmmId: string;
  sessionId: string;
  userId: string;
  accountId: number;
  ver = GAME_VER;
  r: number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(input: ParsedSessionInput, fetcher: FetchFn, cached?: StoredSession | null) {
    this.fetcher = fetcher;
    this.dmmId = input.dmmId;
    // Keep a stable guid per cached profile unless explicitly overridden
    this.guid = input.guid || cached?.guid || crypto.randomBytes(16).toString('hex');
    this.sessionId = input.sessionId || cached?.sessionId || '';
    this.userId = input.userId || cached?.userId || '';
    this.accountId = input.accountId || cached?.accountId || 0;
    this.r = Math.max(Math.floor(Date.now() / 1000), cached ? 1 : 0);
  }

  toStored(): StoredSession {
    return {
      guid: this.guid, dmmId: this.dmmId, sessionId: this.sessionId,
      userId: this.userId, accountId: this.accountId, ver: this.ver, updatedAt: new Date().toISOString(),
    };
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async raw(ep: string, extra: Record<string, unknown>): Promise<Record<string, unknown>> {
    // Do NOT append ?uid= query params — official server answers -506 (other-device login) on them.
    const body: Record<string, unknown> = {
      ver: this.ver, device: '', h: '__UNSUPPORTED__', t: Math.floor(Date.now() / 1000),
      guid: this.guid, dmm_id: this.dmmId,
      user_id: this.userId, account_id: this.accountId,
      session_id: this.sessionId,
      ...extra,
      r: ++this.r,
    };
    const ct = encryptBody(body);
    const res = await this.fetcher(`${API_BASE}${ep}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Origin: 'https://res.detarikiz.com',
        Referer: 'https://res.detarikiz.com/',
      },
      body: new Uint8Array(ct),
      signal: AbortSignal.timeout(35000),
    } as RequestInit);
    const ab = Buffer.from(await res.arrayBuffer());
    if (!res.ok) throw new Error(`官方 API HTTP ${res.status}`);
    const j = decryptBody(ab, [DEFAULT_KEY]);
    const ex = asRec(j.extra_data);
    if (ex.session_id) this.sessionId = String(ex.session_id);
    return j;
  }

  async call(ep: string, extra: Record<string, unknown> = {}, allowRelogin = true): Promise<Record<string, unknown>> {
    return this.enqueue(async () => {
      const j = await this.raw(ep, extra);
      const code = errCode(j);
      if (allowRelogin && code.startsWith('500-7')) {
        await this.reloginUnqueued();
        return this.raw(ep, extra);
      }
      return j;
    });
  }

  /** Exact official boot order verified against sess.py (monotonic r, user_id kept after first dmmCheck, no ?uid=). */
  private async reloginUnqueued(): Promise<void> {
    this.userId = '';
    this.accountId = 0;
    this.sessionId = '';
    await this.raw('init', {});
    await this.raw('title', { is_confirm: false });
    const dc1 = asRec((await this.raw('dmmCheck', { dmm_id: this.dmmId })).user_data);
    if (Object.keys(dc1).length) {
      this.userId = String(dc1.user_id || '');
      this.accountId = Number(dc1.account_id || 0);
    }
    this.sessionId = '';
    const dc2 = asRec((await this.raw('dmmCheck', { dmm_id: this.dmmId })).user_data);
    if (Object.keys(dc2).length) {
      this.userId = String(dc2.user_id || this.userId);
      this.accountId = Number(dc2.account_id || this.accountId);
    }
    this.sessionId = '';
    const lg = await this.raw('login', { viewer_id: this.dmmId, session_id: '' });
    const lud = asRec(lg.user_data);
    if (Object.keys(lud).length) {
      this.userId = String(lud.user_id || this.userId);
      this.accountId = Number(lud.account_id || this.accountId);
    }
    const code = errCode(lg);
    if (!code.endsWith('-000') || !this.sessionId) {
      throw new Error(explainApiStatus(lg));
    }
  }

  async relogin(): Promise<void> {
    return this.enqueue(() => this.reloginUnqueued());
  }

  /** Uses cached/pasted session_id if valid; otherwise performs official login chain with retries. */
  async ensureAuth(): Promise<{ reusedSession: boolean }> {
    if (this.sessionId && this.userId) {
      try {
        const ok = await this.enqueue(async () => {
          const j = await this.raw('getMasterVersions', {});
          return errCode(j).endsWith('-000');
        });
        if (ok) return { reusedSession: true };
      } catch { /* fall back to relogin */ }
    }
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.relogin();
        return { reusedSession: false };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('-506') && attempt >= 0) {
          // network hiccup or transient state: retry once more unless clearly non-retryable
          if (msg.includes('无法识别') || msg.includes('HTTP 403')) break;
        }
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async getFileList(): Promise<Record<string, number>> {
    const j = await this.call('fileList', {});
    const code = errCode(j);
    if (!code.endsWith('-000')) throw new Error(explainApiStatus(j));
    const out: Record<string, number> = {};
    for (const f of Array.isArray(j.files) ? j.files : []) {
      if (f && typeof f.name === 'string' && Number.isFinite(Number(f.ver))) out[f.name.toLowerCase()] = Number(f.ver);
    }
    return out;
  }

  async getMasterVersions(): Promise<Record<number, number>> {
    const j = await this.call('getMasterVersions', {});
    const out: Record<number, number> = {};
    for (const m of Array.isArray(j.master_version) ? j.master_version : []) {
      if (m && m.id != null) out[Number(m.id)] = Number(m.ver);
    }
    return out;
  }

  /** Returns the master table array/object (response key is the table name, e.g. `characters`). */
  async getMaster(target: number): Promise<unknown> {
    const j = await this.call('getMaster', { target });
    const code = errCode(j);
    if (!code.endsWith('-000')) throw new Error(explainApiStatus(j));
    for (const [k, v] of Object.entries(j)) {
      if (k !== 'status' && k !== 'extra_data') return v;
    }
    return {};
  }
}

export { type FetchFn };
