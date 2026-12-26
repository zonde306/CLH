import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import {
  DEFAULT_CDN_URL, DEFAULT_SERVICE_URL, GAME_ID_NUM, ISP2_LOGIN_URL,
  KHE_LOGIN_UID_URL, KHE_WSS_URL, MINI_GAME_NAME, PUBLISH_CODE,
  RESOURCE_ID_DEFAULT, SDK_API_BASE, SN_KEY, TS_KEY, ZONE_KEY
} from './config.ts';
import {
  decryptBin, encryptParamEcb, inflateIfNeeded, parsePossiblyCompressedJson,
  proxyFetch, requestBuffer, sha256Hex, writeAtomic
} from './source.ts';
import { decodeJwtPayload, parseSessionInput } from './session.ts';

export interface KheSession {
  ptok: string;
  st: string;
  resourceId: string;
  cdnUrl: string;
  serviceUrl: string;
  gameName: string;
  platJwt?: string;
  openId?: string;
  accountId?: string;
  uid?: string;
  roleName?: string;
  clientIp?: string;
  stUpdatedAt: number;
  updatedAt: number;
}

export interface MediaCacheEntry {
  rel: string;       // 相对 library/ 的路径
  ext: string;
  mime: string;
  size: number;
  kind: 'image' | 'audio' | 'video' | 'other';
  updatedAt: string;
}

export function sessionStatePath(root: string): string { return path.join(root, 'state/khe-session.json'); }
export function mediaCachePath(root: string): string { return path.join(root, 'state/media-cache.json'); }

export function readMediaCache(root: string): Record<string, MediaCacheEntry> {
  try { return JSON.parse(fs.readFileSync(mediaCachePath(root), 'utf8')) || {}; } catch { return {}; }
}

export function recordMediaCache(root: string, keyPath: string, entry: MediaCacheEntry): void {
  const all = readMediaCache(root);
  all[keyPath] = entry;
  writeAtomic(mediaCachePath(root), JSON.stringify(all));
}

export function readSessionFile(root: string): KheSession | null {
  try {
    const s = JSON.parse(fs.readFileSync(sessionStatePath(root), 'utf8'));
    if (s && typeof s.ptok === 'string') return s;
  } catch { /* no file */ }
  return null;
}

export function saveSessionFile(root: string, s: KheSession): void {
  writeAtomic(sessionStatePath(root), JSON.stringify(s, null, 2));
}

export function jwtExpMs(jwt?: string): number {
  const p = decodeJwtPayload(jwt || '');
  const exp = Number(p?.exp || 0);
  if (!exp) return 0;
  return exp > 1e12 ? exp : exp * 1000;
}

function defaultResourceArr() {
  return [1, 2, 3, 4].map(no => ({ no, unlockStatus: 1, unlockTip: '' }));
}

/** isp2 登录 -> 游戏登录服 uid/lkey -> WSS 3150 签名 -> getConfig（美区代理） 全链路。 */
export async function fullLoginChain(platJwt: string, heroId = '149_77', onProgress?: (msg: string) => void): Promise<KheSession> {
  onProgress?.('正在通过 ISP2 兑换 openId…');
  const r2 = await requestBuffer(ISP2_LOGIN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: platJwt, gameId: GAME_ID_NUM, snKey: SN_KEY, zoneKey: ZONE_KEY, tsKey: TS_KEY }),
    timeoutMs: 25000
  });
  const j2 = parsePossiblyCompressedJson(r2.body);
  const openId = String(j2?.data?.openId || j2?.data?.openid || '');
  if (!openId) throw new Error('ISP2 登录未返回 openId（平台 token 可能已过期，请重新在游戏页提取）');

  onProgress?.('正在获取游戏区服角色 uid…');
  const q = new URLSearchParams({ openId, id: '40', aid: '40', snKey: SN_KEY, zoneKey: ZONE_KEY, not_wx: '1', language: 'jp' });
  const r3 = await requestBuffer(`${KHE_LOGIN_UID_URL}?${q.toString()}`, { timeoutMs: 25000 });
  const j3 = parsePossiblyCompressedJson(r3.body);
  const uid = j3?.u;
  const lkey = j3?.k;
  if (uid == null || !lkey) throw new Error(`游戏登录服未返回 uid/loginKey：${r3.body.toString('utf8').slice(0, 200)}`);
  const nick = String(j3.nickName || '西村開生');
  const roleName = `S40.${nick}`;

  onProgress?.('正在无头连接游戏网关获取 playResource 签名…');
  const signMsg: any = await new Promise((resolve, reject) => {
    const ws = new WebSocket(KHE_WSS_URL);
    let recvBuf = Buffer.alloc(0);
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (err: any, val?: any) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(val);
    };
    timers.push(setTimeout(() => finish(new Error('WSS 连接/签名超时')), 26000));

    const sendFrame = (code: number, obj: unknown) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      const frame = Buffer.alloc(4 + body.length);
      frame.writeUInt16BE(code, 0);
      frame.writeUInt16BE(body.length, 2);
      body.copy(frame, 4);
      ws.send(frame);
    };

    const handlePacket = (code: number, body: Buffer) => {
      let m: any = null;
      const txt = body.toString('utf8');
      try {
        const t = txt.trim();
        if (t && (t[0] === '{' || t[0] === '[' || t[0] === '"' || /^-?\d/.test(t))) m = JSON.parse(t);
      } catch { /* try compressed */ }
      if (!m) {
        for (const fn of [zlib.gunzipSync, zlib.inflateSync, zlib.inflateRawSync]) {
          try { m = JSON.parse(fn(body).toString('utf8')); break; } catch { /* next */ }
        }
      }
      if (code === 2715 && m && m.sign) finish(null, m);
    };

    ws.addEventListener('open', () => {
      try {
        const uidVal = typeof uid === 'string' && /^\d+$/.test(uid) ? Number(uid) : uid;
        sendFrame(1, { uid: uidVal, key: lkey, sid: 40 });
        const payload = {
          function_name: 'playResource', server_id: 40, role_id: uidVal, role_name: roleName,
          account_id: openId, game_type: '4', res_id: heroId, res_json: defaultResourceArr()
        };
        timers.push(setTimeout(() => {
          if (!settled) try { sendFrame(3150, { p3: payload }); } catch (e) { finish(e); }
        }, 1200));
      } catch (e) { finish(e); }
    });

    ws.addEventListener('message', ev => {
      void (async () => {
        try {
          const raw: any = ev.data;
          let chunk: Buffer;
          if (Buffer.isBuffer(raw)) chunk = raw;
          else if (raw instanceof ArrayBuffer) chunk = Buffer.from(raw);
          else if (typeof Blob !== 'undefined' && raw instanceof Blob) chunk = Buffer.from(await raw.arrayBuffer());
          else chunk = Buffer.from(raw);
          recvBuf = Buffer.concat([recvBuf, chunk]);
          while (recvBuf.length >= 4) {
            const code = recvBuf.readUInt16BE(0);
            const ln = recvBuf.readUInt16BE(2);
            if (recvBuf.length < 4 + ln) break;
            const body = recvBuf.subarray(4, 4 + ln);
            recvBuf = recvBuf.subarray(4 + ln);
            handlePacket(code, body);
          }
        } catch { /* ignore malformed frame */ }
      })();
    });
    ws.addEventListener('error', (ev: any) => finish(new Error(`WSS 连接错误：${ev?.message || 'WebSocket error'}`)));
    ws.addEventListener('close', () => { if (!settled) timers.push(setTimeout(() => finish(new Error('WSS 提前关闭，未拿到签名')), 500)); });
  });

  onProgress?.('签名成功，正在通过美区出口拉取小游戏配置…');
  const gcBody = {
    publish_code: PUBLISH_CODE, server_id: '40', role_id: String(uid), role_name: roleName,
    account_id: openId, game_type: '4', res_id: heroId,
    res_json: JSON.stringify(signMsg.res_json || defaultResourceArr()),
    res_sign: String(signMsg.sign || '').toLowerCase()
  };
  const r6 = await proxyFetch(`${SDK_API_BASE}/api/MiniGame/getConfig`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', token: platJwt },
    body: JSON.stringify(gcBody),
    timeoutMs: 45000
  });
  const j6 = JSON.parse(r6.body.toString('utf8'));
  if (Number(j6.code) !== 1 || !j6.data?.token) throw new Error(`getConfig 失败：${j6.msg || r6.status}（code=${j6.code}）`);
  const d6 = j6.data;
  return {
    ptok: d6.token,
    st: d6.serviceToken,
    resourceId: String(d6.resourceId || RESOURCE_ID_DEFAULT),
    cdnUrl: d6.cdnUrl || DEFAULT_CDN_URL,
    serviceUrl: d6.serviceUrl || DEFAULT_SERVICE_URL,
    gameName: MINI_GAME_NAME,
    platJwt,
    openId,
    accountId: openId,
    uid: String(uid),
    roleName,
    clientIp: d6.clientIp,
    stUpdatedAt: Date.now(),
    updatedAt: Date.now()
  };
}

export async function refreshServiceToken(session: KheSession): Promise<KheSession> {
  const body = new URLSearchParams({ token: session.ptok, resourceId: session.resourceId || RESOURCE_ID_DEFAULT }).toString();
  const r = await proxyFetch(`${SDK_API_BASE}/api/MiniGame/getServiceToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body,
    timeoutMs: 30000
  });
  let j: any = null;
  try { j = JSON.parse(r.body.toString('utf8')); } catch { throw new Error(`getServiceToken 响应非 JSON（HTTP ${r.status}）`); }
  if (Number(j.code) !== 1 || !j.data?.serviceToken) {
    throw new Error(`getServiceToken 失败：${j.msg || `code=${j.code}`}（ptok 可能已过期，请在拉取对话框重新粘贴新 token）`);
  }
  session.st = j.data.serviceToken;
  session.stUpdatedAt = Date.now();
  if (j.data.cdnUrl) session.cdnUrl = j.data.cdnUrl;
  if (j.data.serviceUrl) session.serviceUrl = j.data.serviceUrl;
  return session;
}

let sessionChainLock: Promise<any> | null = null;

/** 用用户提供的会话参数（ptok / platJwt / JSON）建立并缓存会话。 */
export async function establishSession(root: string, rawInput: unknown, onProgress?: (msg: string) => void): Promise<KheSession> {
  const parsed = typeof rawInput === 'string' ? parseSessionInput(rawInput) : parseSessionInput(rawInput);
  if (!parsed) throw new Error('会话参数格式无效：请粘贴控制台提取代码输出的完整 JSON 或 token 字符串。');
  const run = async (): Promise<KheSession> => {
    const cached = readSessionFile(root);
    let platJwt = parsed.platJwt || cached?.platJwt;
    if (!platJwt && parsed.token) {
      const tPayload = decodeJwtPayload(parsed.token);
      if (jwtExpMs(parsed.token) > 0 && tPayload && tPayload.server_id === undefined) platJwt = parsed.token;
    }
    const ptok = parsed.ptok || (parsed.token && decodeJwtPayload(parsed.token)?.server_id !== undefined ? parsed.token : undefined);
    let session: KheSession | null = null;

    if (ptok) {
      session = {
        ptok, st: '', resourceId: cached?.resourceId || RESOURCE_ID_DEFAULT,
        cdnUrl: cached?.cdnUrl || DEFAULT_CDN_URL, serviceUrl: cached?.serviceUrl || DEFAULT_SERVICE_URL,
        gameName: MINI_GAME_NAME, platJwt: platJwt || undefined, stUpdatedAt: 0, updatedAt: Date.now()
      };
      try {
        await refreshServiceToken(session);
      } catch (e: any) {
        if (platJwt && jwtExpMs(platJwt) > Date.now() + 60_000) {
          session = null; // 回退完整链路
        } else throw e;
      }
    }

    if (!session) {
      const pj = parsed.platJwt || platJwt;
      if (!pj) throw new Error('未找到有效的平台 token（plat_jwt）或小游戏 token（ptok）。');
      if (jwtExpMs(pj) && jwtExpMs(pj) < Date.now() + 30_000) {
        throw new Error('平台 token（plat_jwt）已过期，请重新在游戏页执行提取代码获取新 token。');
      }
      session = await fullLoginChain(pj, parsed.heroId || '149_77', onProgress);
      session.stUpdatedAt = Date.now();
    }
    if (platJwt && !session.platJwt) session.platJwt = platJwt;
    saveSessionFile(root, session);
    return session;
  };
  // 串行执行会话刷新，避免并发写坏 state 文件
  const prev = sessionChainLock;
  const p = (async () => { try { await prev; } catch { /* ignore */ } return run(); })();
  sessionChainLock = p.catch(() => null);
  return p;
}

/** 确保本地有可用且新鲜的会话（st 超过 230 秒自动经同一美区出口刷新）。 */
export async function ensureSession(root: string, opts: { forceSt?: boolean; allowRefresh?: boolean } = {}): Promise<KheSession> {
  const s = readSessionFile(root);
  if (!s || !s.ptok) {
    throw new Error('尚未配置小游戏会话：请点击「拉取新角色 / 更新会话」粘贴控制台提取的 token 开始拉取，或携带 sessionJson 调用下载接口。');
  }
  const exp = jwtExpMs(s.ptok);
  if (exp && exp < Date.now() + 30_000) {
    if (opts.allowRefresh !== false && s.platJwt && jwtExpMs(s.platJwt) > Date.now() + 120_000) {
      return establishSession(root, { platJwt: s.platJwt });
    }
    throw new Error('小游戏 ptok 会话已过期（有效期约 2–3 小时），请在「拉取新角色 / 更新会话」重新粘贴控制台提取的 token。');
  }
  if (opts.forceSt || !s.st || Date.now() - (s.stUpdatedAt || 0) > 230_000) {
    try {
      await refreshServiceToken(s);
    } catch (e: any) {
      if (opts.allowRefresh !== false && s.platJwt && jwtExpMs(s.platJwt) > Date.now() + 120_000) {
        return establishSession(root, { platJwt: s.platJwt });
      }
      throw e;
    }
    saveSessionFile(root, s);
  }
  s.gameName = s.gameName || MINI_GAME_NAME;
  s.serviceUrl = s.serviceUrl || DEFAULT_SERVICE_URL;
  s.cdnUrl = s.cdnUrl || DEFAULT_CDN_URL;
  s.resourceId = s.resourceId || RESOURCE_ID_DEFAULT;
  return s;
}

/** 调用 SDK MiniGame POST 接口（initData2 / getJsonContent 直连优先并回退美区代理；getServiceToken 固定走美区）。 */
export async function sdkMiniGamePost(endpoint: string, session: KheSession, params: Record<string, string>): Promise<any> {
  const body = new URLSearchParams({ token: session.ptok, resourceId: session.resourceId || RESOURCE_ID_DEFAULT, ...params }).toString();
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' };
  const url = `${SDK_API_BASE}/api/MiniGame/${endpoint}`;
  let r: { status: number; body: Buffer };
  try {
    r = await requestBuffer(url, { method: 'POST', headers, body, timeoutMs: 25000 });
  } catch {
    r = await proxyFetch(url, { method: 'POST', headers, body, timeoutMs: 40000 });
  }
  let j: any;
  try { j = JSON.parse(r.body.toString('utf8')); } catch { throw new Error(`SDK ${endpoint} 响应非 JSON（HTTP ${r.status}）`); }
  if (Number(j.code) !== 1) throw new Error(`SDK ${endpoint} 返回错误：${j.msg || `code=${j.code}`}`);
  return j.data;
}

// ---------------- 资源密钥与 .bin 解密 ----------------

const keyB64Cache = new Map<string, string>();

export async function getResourceKeys(root: string, session: KheSession, keyPaths: string[]): Promise<Record<string, string>> {
  const uniq = [...new Set(keyPaths.filter(Boolean))];
  const missing = uniq.filter(k => !keyB64Cache.has(k));
  let lastErr: any = null;
  for (let i = 0; i < missing.length; i += 20) {
    const chunk = missing.slice(i, i + 20);
    let ok = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const u = `${session.serviceUrl}/videos/m3u8/${encodeURIComponent(session.gameName || 'khe')}/resource?${new URLSearchParams({ token: session.st, resourceId: session.resourceId || '11', type: 'miniGame' }).toString()}`;
        const r = await proxyFetch(u, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chunk), timeoutMs: 35000
        });
        const j = JSON.parse(r.body.toString('utf8'));
        if (r.status === 401 || r.status === 403 || j.msg !== 'success' || !j.data) {
          await refreshServiceToken(session);
          saveSessionFile(root, session);
          continue;
        }
        for (const [k, v] of Object.entries(j.data)) if (typeof v === 'string') keyB64Cache.set(k, v);
        ok = true;
        break;
      } catch (e: any) {
        lastErr = e;
        if (attempt === 0) { try { await refreshServiceToken(session); saveSessionFile(root, session); } catch { /* ignore */ } }
      }
    }
    if (!ok && !chunk.some(k => keyB64Cache.has(k))) {
      throw lastErr || new Error(`批量获取资源密钥失败：${chunk.slice(0, 2).join(', ')}`);
    }
  }
  const out: Record<string, string> = {};
  for (const k of uniq) if (keyB64Cache.has(k)) out[k] = keyB64Cache.get(k)!;
  return out;
}

/** 将 item 的相对资源（jp.path + '/' + jp.resName 或 bgImg）规范成密钥 keyPath（带 khe/ 前缀，不补 .bin）。 */
export function mediaKeyPath(rel: string): string {
  const clean = String(rel || '').trim().replace(/^\/+/, '');
  if (!clean) return '';
  return clean.startsWith('khe/') ? clean : `khe/${clean}`;
}

/** JSON resPath（含完整 khe/mg/...、带目录 mg/...、裸文件名三种形态）对应的 keyPath。 */
export function jsonKeyPathForResPath(resPath: string): string {
  let rp = String(resPath || '').trim().replace(/^\/+/, '');
  if (!rp.endsWith('.json')) rp += '.json';
  if (rp.startsWith('khe/')) return rp;
  if (rp.includes('/')) return `khe/${rp}`;
  return `khe/mg/remote/other1/jsons/${rp}`;
}

export async function fetchEncryptedBinDecrypted(root: string, session: KheSession, keyPath: string): Promise<Buffer> {
  const keys = await getResourceKeys(root, session, [keyPath]);
  const kb = keys[keyPath];
  if (!kb) throw new Error(`未获取到资源解密密钥：${keyPath}`);
  const binUrl = `${session.cdnUrl}/${keyPath}.bin`;
  const r = await proxyFetch(binUrl, { timeoutMs: 90000 });
  if (r.status !== 200 || r.body.length < 32) throw new Error(`下载加密资源失败 HTTP ${r.status}：${keyPath}`);
  return decryptBin(r.body, kb);
}

export async function fetchSceneJsonByItem(root: string, session: KheSession, resPath: string): Promise<any> {
  const base = String(resPath || '').split('/').pop() ?? '';
  try {
    const data = await sdkMiniGamePost('getJsonContent', session, { id: base });
    if (data?.jsonStr) {
      const raw = Buffer.from(String(data.jsonStr), 'base64');
      return parsePossiblyCompressedJson(raw);
    }
  } catch { /* 回退到 CDN .bin 解密 */ }
  const kp = jsonKeyPathForResPath(resPath);
  const dec = await fetchEncryptedBinDecrypted(root, session, kp);
  return parsePossiblyCompressedJson(dec);
}

// ---------------- HLS 视频下载解密并转封装为 MP4 ----------------

const videoJobs = new Map<string, Promise<{ absPath: string; fileRel: string; cached: boolean }>>();

function parseAttrList(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  for (;;) {
    const m = re.exec(line);
    if (!m) break;
    out[m[1].toUpperCase()] = m[2].replace(/^"|"$/g, '');
  }
  return out;
}

async function fetchM3u8Text(url: string, root: string, session: KheSession): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await proxyFetch(url, { timeoutMs: 40000 });
    if (r.status === 200 && r.body.length) {
      const txt = r.body.toString('utf8');
      if (txt.includes('#EXTM3U')) return txt;
    }
    if (r.status === 401 || r.status === 403) {
      await refreshServiceToken(session);
      saveSessionFile(root, session);
      continue;
    }
    await new Promise(res => setTimeout(res, 800));
  }
  throw new Error(`拉取 m3u8 播放列表失败：${url}`);
}

async function downloadAndBuildHlsMp4(root: string, session: KheSession, videoRel: string, hash: string, outAbs: string, fileRel: string, onProgress?: (done: number, total: number) => void) {
  const keyPath = mediaKeyPath(videoRel).replace(/\.m3u8$/i, '');
  const baseUrl = `${session.serviceUrl}/videos/m3u8/${encodeURIComponent(session.gameName || 'khe')}/master.m3u8`;
  const param = encryptParamEcb(keyPath, session.st);
  const q = new URLSearchParams({ token: session.st, resourceId: session.resourceId || '11', type: 'miniGame', param });
  const masterUrl = `${baseUrl}?${q.toString()}`;
  const masterTxt = await fetchM3u8Text(masterUrl, root, session);

  let mediaTxt = masterTxt;
  let mediaUrl = masterUrl;
  const mLines = masterTxt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const variants: { bw: number; url: string }[] = [];
  for (let i = 0; i < mLines.length; i++) {
    if (mLines[i].startsWith('#EXT-X-STREAM-INF')) {
      const attrs = parseAttrList(mLines[i]);
      for (let j = i + 1; j < mLines.length; j++) {
        if (!mLines[j].startsWith('#')) {
          try { variants.push({ bw: Number(attrs.BANDWIDTH || 0), url: new URL(mLines[j], masterUrl).href }); } catch { /* ignore */ }
          break;
        }
      }
    }
  }
  if (variants.length) {
    variants.sort((a, b) => b.bw - a.bw);
    let lastErr: any = null;
    let got = false;
    for (const v of variants.slice(0, 3)) {
      try {
        mediaTxt = await fetchM3u8Text(v.url, root, session);
        mediaUrl = v.url;
        got = true;
        break;
      } catch (e) { lastErr = e; }
    }
    if (!got) throw lastErr || new Error('无法拉取 HLS 子播放列表');
  }

  const segs: { url: string; keyUri?: string; ivHex?: string; seq: number }[] = [];
  let curKeyUri: string | undefined;
  let curIv: string | undefined;
  let mediaSeq = 0;
  const lines = mediaTxt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      mediaSeq = Number(line.split(':')[1] || 0) || 0;
    } else if (line.startsWith('#EXT-X-KEY')) {
      const attrs = parseAttrList(line);
      if (String(attrs.METHOD || '').toUpperCase() === 'NONE') { curKeyUri = undefined; curIv = undefined; }
      else { curKeyUri = attrs.URI ? new URL(attrs.URI, mediaUrl).href : curKeyUri; curIv = attrs.IV; }
    } else if (!line.startsWith('#')) {
      try {
        segs.push({ url: new URL(line, mediaUrl).href, keyUri: curKeyUri, ivHex: curIv, seq: segs.length + mediaSeq });
      } catch { /* skip invalid uri */ }
    }
  }
  if (!segs.length) throw new Error('m3u8 内没有可下载的分片');

  const keyMap = new Map<string, Buffer>();
  const fetchKey = async (uri: string): Promise<Buffer> => {
    if (keyMap.has(uri)) return keyMap.get(uri)!;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await proxyFetch(uri, { timeoutMs: 30000 });
      if (r.status === 200 && r.body.length >= 16) {
        keyMap.set(uri, r.body.subarray(0, 16));
        return r.body.subarray(0, 16);
      }
      if (r.status === 401 || r.status === 403) {
        await refreshServiceToken(session);
        saveSessionFile(root, session);
        continue;
      }
      await new Promise(res => setTimeout(res, 600));
    }
    throw new Error(`拉取 HLS AES 密钥失败：${uri}`);
  };

  const parts: Buffer[] = new Array(segs.length).fill(Buffer.alloc(0));
  let done = 0;

  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(5, segs.length) }, async () => {
    while (cursor < segs.length) {
      const idx = cursor++;
      const s = segs[idx];
      let segBuf: Buffer | null = null;
      for (let attempt = 0; attempt < 3 && !segBuf; attempt++) {
        const r = await proxyFetch(s.url, { timeoutMs: 90000 });
        if (r.status === 200 && r.body.length) segBuf = r.body;
        else await new Promise(res => setTimeout(res, 1000));
      }
      if (!segBuf) throw new Error(`分片下载失败：${s.url}`);
      if (s.keyUri) {
        const key = await fetchKey(s.keyUri);
        let iv: Buffer;
        if (s.ivHex) {
          const hex = s.ivHex.replace(/^0x/i, '').padStart(32, '0').slice(-32);
          iv = Buffer.from(hex, 'hex');
        } else {
          iv = Buffer.alloc(16);
          iv.writeUInt32BE(Math.floor(s.seq / 0x100000000), 4);
          iv.writeUInt32BE(s.seq >>> 0, 12);
        }
        // 关闭自动去填充后手动兼容 PKCS7 / 0 填充
        const d = (await import('node:crypto')).createDecipheriv('aes-128-cbc', key, iv);
        d.setAutoPadding(false);
        let dec = Buffer.concat([d.update(segBuf), d.final()]);
        const last = dec[dec.length - 1];
        if (last >= 1 && last <= 16 && dec.subarray(dec.length - last).every(b => b === last)) dec = dec.subarray(0, dec.length - last);
        parts[idx] = dec;
      } else {
        parts[idx] = segBuf;
      }
      done++;
      onProgress?.(done, segs.length);
    }
  }));

  const outDir = path.dirname(outAbs);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpTs = path.join(outDir, `${hash}.${process.pid}.ts`);
  const tmpMp4 = path.join(outDir, `${hash}.${process.pid}.part.mp4`);
  fs.writeFileSync(tmpTs, Buffer.concat(parts));

  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  const runFfmpeg = (extraArgs: string[]) => new Promise<void>((resolve, reject) => {
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'mpegts', '-i', tmpTs, '-c', 'copy', ...extraArgs, tmpMp4];
    const p = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', c => { err += c.toString(); });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, 5 * 60 * 1000);
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`ffmpeg 转封装失败：${err.slice(0, 400)}`)); });
  });

  try {
    try {
      await runFfmpeg(['-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart']);
    } catch {
      await runFfmpeg([]);
    }
    fs.renameSync(tmpMp4, outAbs);
  } finally {
    try { fs.unlinkSync(tmpTs); } catch { /* ignore */ }
    try { if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4); } catch { /* ignore */ }
  }

  recordMediaCache(root, keyPath, {
    rel: fileRel, ext: 'mp4', mime: 'video/mp4', size: fs.statSync(outAbs).size,
    kind: 'video', updatedAt: new Date().toISOString()
  });
  return { absPath: outAbs, fileRel, cached: false };
}

export function ensureHlsVideoMp4(
  root: string,
  session: KheSession,
  videoRel: string,
  onProgress?: (done: number, total: number) => void
): Promise<{ absPath: string; fileRel: string; cached: boolean }> {
  const keyPath = mediaKeyPath(videoRel).replace(/\.m3u8$/i, '');
  const hash = sha256Hex(keyPath);
  const fileRel = `hvideo/${hash}.mp4`;
  const absPath = path.join(root, 'library', fileRel);
  if (fs.existsSync(absPath) && fs.statSync(absPath).size > 1024) {
    recordMediaCache(root, keyPath, {
      rel: fileRel, ext: 'mp4', mime: 'video/mp4', size: fs.statSync(absPath).size, kind: 'video', updatedAt: new Date().toISOString()
    });
    return Promise.resolve({ absPath, fileRel, cached: true });
  }
  if (videoJobs.has(keyPath)) return videoJobs.get(keyPath)!;
  const p = downloadAndBuildHlsMp4(root, session, keyPath, hash, absPath, fileRel, onProgress)
    .finally(() => { videoJobs.delete(keyPath); });
  videoJobs.set(keyPath, p);
  return p;
}

export function videoJobStatus(): { keyPath: string }[] {
  return [...videoJobs.keys()].map(keyPath => ({ keyPath }));
}

export function inflateMedia(buf: Buffer): Buffer { return inflateIfNeeded(buf); }
