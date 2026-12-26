import fs from 'node:fs';
import path from 'node:path';
import { acquirePackLock } from '../../../app/projects.ts';
import { writeAtomicFileSync } from '../../../app/atomic-file.ts';
import { busy } from '../../../app/download-lock.ts';
import { CDN_RES_BASE, GAME_URL, VALID_SCOPES } from './config.ts';
import {
  ensureHlsVideoMp4, ensureSession, establishSession, jwtExpMs,
  readSessionFile, sessionStatePath
} from './khe-api.ts';
import { cdnFetch } from './source.ts';
import { ensureMediaFile } from './media.ts';
import { collectResources, refreshCatalogFromServer } from './collect.ts';
import { ensureSeedIconsInLibrary, extractLibrary } from './catalog.ts';
import { CONSOLE_SNIPPET } from './session.ts';

export { CONSOLE_SNIPPET };

function buildRolesList(id: string, ids: string): string[] {
  if (id) return [id];
  if (ids) return ids.split(',').slice(0, 20);
  return [];
}

function statusPath(root: string): string {
  return path.join(root, 'state/khe-status.json');
}

function writeStatus(root: string, data: unknown): void {
  writeAtomicFileSync(statusPath(root), JSON.stringify(data));
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

function bytesResponse(buf: Buffer, mime: string, cacheControl = 'public, max-age=86400'): Response {
  const body = new Uint8Array(buf.byteLength);
  body.set(buf);
  return new Response(body, {
    status: 200,
    headers: { 'content-type': mime, 'content-length': String(buf.length), 'cache-control': cacheControl }
  });
}

function mimeForFile(file: string): string {
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  return 'image/jpeg';
}

function safeSkeletonFile(file: string): string | null {
  const f = String(file || '');
  if (!/^[a-zA-Z0-9_-]+\.(json|png|jpg)$/.test(f)) return null;
  return f;
}

function safeModulstr(m: string): string | null {
  const s = String(m || '');
  return /^[a-zA-Z0-9_-]{1,64}$/.test(s) ? s : null;
}

function createService({ root, origin }: any) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || !url.pathname.startsWith('/api/')) return null;

      if (url.pathname === '/api/status' && request.method === 'GET') {
        let state: any = null;
        try { state = JSON.parse(fs.readFileSync(statusPath(root), 'utf8')); } catch { /* none */ }
        if (state?.state === 'running' && !busy(path.join(root, 'state/pack.lock'))) {
          state.state = 'interrupted';
          state.error = state.error || '上次任务被中断，请重新开始。';
        }
        return jsonResponse(state);
      }

      if (url.pathname === '/api/session-state' && request.method === 'GET') {
        const s = readSessionFile(root);
        const ptokExp = s ? jwtExpMs(s.ptok) : 0;
        return jsonResponse({
          hasSession: Boolean(s?.ptok),
          roleName: s?.roleName || '',
          ptokExp,
          validForSec: ptokExp ? Math.max(0, Math.round((ptokExp - Date.now()) / 1000)) : 0,
          stAgeSec: s?.stUpdatedAt ? Math.round((Date.now() - s.stUpdatedAt) / 1000) : -1,
          sessionFileExists: fs.existsSync(sessionStatePath(root))
        });
      }

      if (url.pathname === '/api/collect' && request.method === 'POST') {
        let payload: any;
        try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
        const scope = String(payload?.scope || 'all');
        if (!(VALID_SCOPES as readonly string[]).includes(scope)) return jsonResponse({ error: `资源范围无效：${scope}` }, 400);
        const id = payload?.id ? String(payload.id).trim() : '';
        let ids = '';
        if (Array.isArray(payload?.ids)) ids = payload.ids.join(',');
        else if (payload?.ids) ids = String(payload.ids).trim();
        if (!id && !ids && payload?.all !== true) return jsonResponse({ error: '缺少角色或合集编号。' }, 400);

        if (payload?.sessionJson) {
          try { await establishSession(root, payload.sessionJson); } catch (e: any) {
            return jsonResponse({ error: `会话参数无效：${e?.message || String(e)}` }, 400);
          }
        }

        let release: () => void;
        try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等当前任务完成。' }, 409); }

        const initial = {
          state: 'running',
          scope,
          phase: 'portraits',
          roles: buildRolesList(id, ids),
          targets: 0,
          checked: 0,
          saved: 0,
          failed: 0,
          errors: [] as { error?: string }[],
          started: new Date().toISOString(),
          pid: process.pid
        };
        writeStatus(root, initial);
        Promise.resolve().then(async () => {
          const state: any = { ...initial };
          const save = (patch: Record<string, unknown>) => {
            Object.assign(state, patch);
            writeStatus(root, state);
          };
          try {
            const result = await collectResources({
              root, id: id || undefined, ids: ids || undefined, scope,
              onProgress: patch => save(patch)
            });
            save({ phase: 'indexing' });
            const index = extractLibrary(root);
            const failed = Number(result.failed || 0);
            save({
              state: failed ? 'partial' : 'ready',
              phase: 'done',
              targets: state.targets || result.stats?.storiesProcessed || 0,
              checked: state.targets || result.stats?.storiesProcessed || 0,
              saved: result.saved,
              failed,
              errors: result.errors || [],
              skippedNoSkeleton: result.skippedNoSkeleton || 0,
              stats: index.stats || {},
              error: failed ? `${failed} 项资源下载失败（已跳过，可稍后重试补齐）。` : undefined,
              finished: new Date().toISOString()
            });
          } catch (error: any) {
            const message = error?.message || String(error);
            save({ state: 'failed', phase: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
          } finally {
            release();
          }
        }).catch(() => { release(); });
        return jsonResponse(initial, 202);
      }

      // 图片 / 语音流式接口：命中本地缓存直接读盘，否则用缓存会话解密 .bin
      if (url.pathname === '/api/media' && (request.method === 'GET' || request.method === 'POST')) {
        let kp = url.searchParams.get('kp') || '';
        if (request.method === 'POST') {
          try {
            const b: any = await request.json();
            kp = String(b?.kp || b?.keyPath || kp);
          } catch { /* ignore body */ }
        }
        if (!kp || kp.includes('..') || kp.includes('\\')) return jsonResponse({ error: '非法资源路径。' }, 400);
        try {
          const { entry, absPath } = await ensureMediaFile(root, kp);
          return bytesResponse(fs.readFileSync(absPath), entry.mime);
        } catch (e: any) {
          const msg = e?.message || String(e);
          const needSession = msg.includes('会话') || msg.includes('ptok') || msg.includes('token');
          return jsonResponse({ error: msg, code: needSession ? 'SESSION_REQUIRED' : 'MEDIA_FETCH_FAILED' }, needSession ? 503 : 502);
        }
      }

      // HLS 视频转封装为 MP4 接口（首次耗时十几秒到一分钟，后续命中本地 MP4 秒回）
      if (url.pathname === '/api/hls-video' && (request.method === 'GET' || request.method === 'POST')) {
        let rel = url.searchParams.get('rel') || '';
        if (request.method === 'POST') {
          try {
            const b: any = await request.json();
            rel = String(b?.rel || b?.videoRel || rel);
          } catch { /* ignore body */ }
        }
        rel = rel.trim().replace(/^\/+/, '');
        if (!rel || rel.includes('..') || rel.includes('\\')) return jsonResponse({ error: '非法视频路径。' }, 400);
        try {
          const session = await ensureSession(root);
          const r = await ensureHlsVideoMp4(root, session, rel);
          return jsonResponse({ ok: true, file: r.fileRel, cached: r.cached });
        } catch (e: any) {
          const msg = e?.message || String(e);
          const needSession = msg.includes('会话') || msg.includes('ptok') || msg.includes('token');
          return jsonResponse({ error: msg, code: needSession ? 'SESSION_REQUIRED' : 'VIDEO_BUILD_FAILED' }, needSession ? 503 : 502);
        }
      }

      // 骨骼三件套懒加载（公开匿名 CDN，无需会话）
      if (url.pathname === '/api/skeleton-asset' && request.method === 'GET') {
        const mod = safeModulstr(url.searchParams.get('modulstr') || '');
        const file = safeSkeletonFile(url.searchParams.get('file') || '');
        if (!mod || !file) return jsonResponse({ error: '非法骨骼资源参数。' }, 400);
        const localAbs = path.join(root, 'library', 'res', 'figure', mod, file);
        if (fs.existsSync(localAbs) && fs.statSync(localAbs).size > 0) {
          const mime = mimeForFile(file);
          return bytesResponse(fs.readFileSync(localAbs), mime);
        }
        const cdnUrl = `${CDN_RES_BASE}figure/${mod}/${file}`;
        try {
          const buf = await cdnFetch(cdnUrl, { timeoutMs: 30000 });
          if (file === 'bones_tex.png') {
            const { writeAtomic } = await import('./source.ts');
            writeAtomic(localAbs, buf);
          } else if (file.endsWith('.json')) {
            const { writeAtomic } = await import('./source.ts');
            writeAtomic(localAbs, buf);
          }
          const mime = file.endsWith('.json') ? 'application/json; charset=utf-8' : 'image/png';
          return bytesResponse(buf, mime);
        } catch {
          return jsonResponse({ error: '该模型没有骨骼立绘资源（仅提供卡面头像）。', code: 'SKELETON_MISSING' }, 404);
        }
      }

      return jsonResponse({ error: '接口不存在。' }, 404);
    }
  };
}

function createDiscoveryService({ root, origin }: any) {
  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/discover') return null;
      if (request.method !== 'POST') return jsonResponse({ error: '请求方式有误。' }, 405);
      let payload: any = {};
      try { payload = await request.json(); } catch { return jsonResponse({ error: '请求格式有误。' }, 400); }
      if (!payload?.sessionJson || !String(payload.sessionJson).trim()) {
        return jsonResponse({ error: '请粘贴控制台提取的会话参数（JSON）。可先点击「复制控制台提取代码」在已登录游戏页执行。' }, 400);
      }

      let session: any;
      try {
        session = await establishSession(root, payload.sessionJson);
      } catch (error: any) {
        return jsonResponse({ error: `会话参数验证未通过：${error?.message || String(error)}` }, 400);
      }

      let release: () => void;
      try { release = acquirePackLock(root); } catch { return jsonResponse({ error: '当前游戏正在处理资源，请等当前任务完成后再拉取。' }, 409); }

      const state: any = {
        state: 'running', type: 'catalog', scope: 'catalog', phase: 'catalog',
        roles: [], targets: 0, checked: 0, failed: 0, errors: [] as { error: string }[],
        started: new Date().toISOString(), pid: process.pid
      };
      writeStatus(root, state);

      Promise.resolve().then(async () => {
        const save = (patch: Record<string, unknown>) => {
          Object.assign(state, patch);
          writeStatus(root, state);
        };
        try {
          const before = extractLibrary(root);
          const knownStoryIds = new Set<string>((before.stories || []).map((s: any) => String(s.id)));
          const res = await refreshCatalogFromServer(root, session, patch => save({ ...patch, state: 'running', type: 'catalog', scope: 'catalog' }));
          save({ phase: 'indexing' });
          const extracted = extractLibrary(root);
          const addedCount = Number(res.added || 0) + Number(res.newStories || 0);
          save({
            state: res.failed && !res.newStories ? 'partial' : 'ready',
            type: 'catalog', scope: 'catalog', phase: 'done',
            targets: res.addedIds.length, checked: res.addedIds.length,
            failed: res.failed || 0,
            errors: res.warnings.slice(0, 20).map(w => ({ error: w })),
            added: addedCount || res.newStories,
            newStories: res.newStories,
            addedIds: res.addedIds,
            warnings: res.warnings,
            missingIds: [],
            stats: extracted.stats || {},
            previousStories: knownStoryIds.size,
            finished: new Date().toISOString()
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          save({ state: 'failed', type: 'catalog', scope: 'catalog', phase: 'failed', error: message, errors: [{ error: message }], finished: new Date().toISOString() });
        } finally {
          release();
        }
      }).catch(error => {
        console.error('khe discover failed', error?.message || error);
        release();
      });
      return jsonResponse({ ...state }, 202);
    }
  };
}

const initializedRoots = new Set<string>();

function initializeData(root: string): void {
  const key = path.resolve(root);
  if (initializedRoots.has(key) && fs.existsSync(path.join(key, 'library/index.json'))) return;
  try {
    ensureSeedIconsInLibrary(root);
    extractLibrary(root);
    initializedRoots.add(key);
  } catch (e: any) {
    console.error('khe initializeData error', e?.message || e);
  }
}

async function extract(root: string, progress?: (state: unknown) => void) {
  const cb = progress || (() => { /* noop */ });
  const index = extractLibrary(root, cb);
  return { state: 'ready', stats: index.stats || {}, issues: index.issues || [] };
}

export { createService, createDiscoveryService, extract, initializeData };
export const PROFILE_META = { gameUrl: GAME_URL, sessionStateFile: 'state/khe-session.json' };
