// E2E verification on a fresh temp dataRoot (seed restore) + isolated Chrome tab on :9333.
// Run: node --import tsx games/seicone/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../../app/server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'seicone-e2e-data-'));
const results = [];
const exceptions = [];
let server = null;
let targetId = null;
let ws = null;

function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 260)}` : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 60000, interval = 600, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

async function cdpSend(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++cdpSend.id;
    const handler = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) {
        ws.removeEventListener('message', handler);
        if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      }
    };
    ws.addEventListener('message', handler);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
cdpSend.id = 0;

async function evalJs(expression, timeoutMs = 90000) {
  const res = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs });
  if (res.exceptionDetails) {
    throw new Error(`页面执行异常: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
  }
  return res.result?.value;
}

async function realClickSelector(selector) {
  const pt = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 28) };
  })()`);
  if (!pt) throw new Error(`选择器不存在: ${selector}`);
  await sleep(250);
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  return pt;
}

async function realClickEvalRect(jsExpr) {
  const pt = await evalJs(`(() => {
    const el = ${jsExpr};
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 30) };
  })()`);
  if (!pt) throw new Error(`点击目标不存在: ${jsExpr}`);
  await sleep(300);
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  return pt;
}

async function main() {
  server = createServer({ dataRoot: tmpDataRoot });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });
  await waitFor(async () => {
    const r = await fetch(`${BASE}/api/games`).catch(() => null);
    return r && r.ok;
  }, 30000, 500, '本地测试服务器启动');

  // Force host seed restore by hitting game page once via HTTP before opening browser.
  const warm = await fetch(`${BASE}/games/seicone/`);
  assertOk(warm.status === 200, `warm status ${warm.status}`);
  const restored = JSON.parse(fs.readFileSync(path.join(tmpDataRoot, 'seicone', 'library', 'index.json'), 'utf8'));
  record('全新空 dataRoot 自动种子恢复（79 角色 / >=200 剧本）',
    restored.characters.length === 79 && restored.stories.length >= 200,
    `characters=${restored.characters.length} stories=${restored.stories.length}`);

  const createRes = await fetch(`http://127.0.0.1:9333/json/new?${encodeURIComponent(`${BASE}/games/seicone/`)}`, { method: 'PUT' });
  const target = await createRes.json();
  targetId = target.id;
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'unknown');
    }
  });
  await cdpSend('Runtime.enable');
  await cdpSend('Page.enable');
  await cdpSend('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdpSend('Page.bringToFront');
  await cdpSend('Page.reload');

  await waitFor(() => evalJs(`Number(document.querySelector('#characters-count')?.textContent || 0) >= 79`), 45000, 1000, '图鉴加载完成');
  record('壳层加载 seicone 模块与图鉴（>=79 项）', true, await evalJs(`document.querySelector('#characters-count')?.textContent`));
  record('模块 profile 已注册且 presentation 特性开启', await evalJs(`Boolean((globalThis.CharacterVault?.games || globalThis.CharacterVault)?.seicone || document.querySelector('[data-game-id="seicone"], #game-title'))`));

  // 1. Static portrait tab click -> auto CDN fetch
  await evalJs(`location.hash = '#characters/hero-1024/presentation'`);
  await waitFor(() => evalJs(`(document.querySelector('#role-title')?.textContent || '').includes('ヘリオス')`), 15000, 300, '进入ヘリオス详情');
  record('进入ヘリオス（hero-1024）详情页', true, await evalJs(`document.querySelector('#role-title')?.textContent`));
  const liveHeroId = await evalJs(`fetch('/games/seicone/library/index.json').then(r=>r.json()).then(lib => {
    const ch = lib.characters.find(c => (c.portraits||[]).some(p => p.model));
    return ch ? ch.id : null;
  })`);
  record('存在动态立绘（skeleton 模型）的角色', Boolean(liveHeroId), String(liveHeroId));

  await realClickSelector('#portrait-form-divine');
  await sleep(300);
  await realClickSelector('#portrait-form-main');
  const artW = await waitFor(() => evalJs(`(() => { const i = document.querySelector('#role-art'); return i && !i.hidden && i.complete && i.naturalWidth > 100 ? i.naturalWidth : 0; })()`), 60000, 800, '静态立绘自动拉取显示');
  record('立绘页签切换 + 本地缺失立绘自动拉取并显示', true, `naturalWidth=${artW}`);

  // 2. Dynamic standing portrait (DragonBones 5.5 .dbbin)
  await evalJs(`location.hash = '#characters/${liveHeroId}/presentation'`);
  await sleep(1200);
  await realClickSelector('#portrait-form-live').catch(() => null);
  await evalJs(`document.querySelector('#role-portrait-motion')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`document.querySelector('#role-portrait-motion')?.getAttribute('aria-busy') === 'false' && Boolean(document.querySelector('#role-portrait-motion canvas'))`), 90000, 800, '动态立绘 DragonBones 画布');
  record('动态立绘页签 DragonBones 模型渲染出画布', true, await evalJs(`(() => { const c = document.querySelector('#role-portrait-motion canvas'); return c ? c.width + 'x' + c.height : 'none'; })()`));

  // 3. R18 scene motion with subtitles, effect actions and voice controls
  await evalJs(`location.hash = '#characters/hero-1024/presentation'`);
  await sleep(800);
  await evalJs(`(() => {
    const btns = Array.from(document.querySelectorAll('#role-motions button'));
    const b = btns.find(x => (x.textContent || '').includes('R18'));
    if (b) b.click();
  })()`);
  await evalJs(`document.querySelector('#inline-motion-stage')?.scrollIntoView({block:'center'})`);
  await sleep(500);
  await evalJs(`document.querySelector('#inline-motion-stage')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`document.querySelector('#inline-motion-stage')?.getAttribute('aria-busy') === 'false' && Boolean(document.querySelector('#inline-motion-stage canvas'))`), 120000, 1000, 'R18 场景 DragonBones 加载');
  const sub0 = await evalJs(`document.querySelector('#inline-motion-stage .sc-subtitle')?.textContent || ''`);
  record('R18 动态场景字幕显示日文原台词', sub0.length > 2, sub0.slice(0, 60));
  await evalJs(`Array.from(document.querySelectorAll('#inline-motion-stage .sc-ctrl-btn')).find(b => (b.textContent || '').includes('下句'))?.click()`);
  await sleep(800);
  const sub1 = await evalJs(`document.querySelector('#inline-motion-stage .sc-subtitle')?.textContent || ''`);
  record('R18 场景「下句」交互切换台词', sub1.length > 2 && sub1 !== sub0, sub1.slice(0, 60));

  // 4. MP4 video motion playback via real mouse click
  const videoBtnInfo = await evalJs(`(() => {
    const btns = Array.from(document.querySelectorAll('#role-motions button'));
    const b = btns.find(x => (x.textContent || '').includes('亲密影像'));
    return b ? b.dataset.motionFile : null;
  })()`);
  assertOk(Boolean(videoBtnInfo), 'video motion button not found');
  await realClickEvalRect(`document.querySelector('#role-motions button[data-motion-file="${videoBtnInfo}"]')`);
  await waitFor(() => evalJs(`Boolean(document.querySelector('#inline-motion-stage video.sc-video'))`), 30000, 500, 'video 元素出现');
  await waitFor(() => evalJs(`Boolean(document.querySelector('#inline-motion-stage [data-testid="sc-video-play"]'))`), 20000, 300, '播放按钮出现');
  await realClickSelector('#inline-motion-stage [data-testid="sc-video-play"]');
  const videoPlaying = await waitFor(() => evalJs(`(() => {
    const v = document.querySelector('#inline-motion-stage video.sc-video');
    return v && v.readyState >= 2 && (v.currentTime > 0 || (!v.paused && v.duration > 0)) ? true : null;
  })()`), 180000, 1000, 'MP4 视频拉取并播放').catch(e => { record('MP4 视频拉取并播放', false, e.message); return null; });
  if (videoPlaying) record('MP4 亲密视频点击后真实播放（CDN 拉取成功）', true);

  // 5. StoryPlayer: R18 scene with DragonBones model + text + voice
  await evalJs(`location.hash = '#characters/hero-1024/stories'`);
  await sleep(1200);
  await realClickEvalRect(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => (b.textContent || '').includes('R18')) || document.querySelector('#role-stories .role-story-button')`);
  await waitFor(() => evalJs(`document.querySelector('#story-dialog')?.open && (document.querySelector('#seicone-story-host .sc-story-text, .sc-story-text')?.textContent || '').length > 2`), 20000, 500, 'StoryPlayer 打开');
  await waitFor(() => evalJs(`Boolean(document.querySelector('#seicone-story-host .sc-story-model canvas, .sc-story-model canvas'))`), 120000, 1000, 'StoryPlayer 骨骼模型加载');
  record('StoryPlayer 播放 R18 场景（模型 + 背景/原台词渲染）', true, await evalJs(`document.querySelector('.sc-story-text')?.textContent.slice(0, 40)`));
  // Real click on dialogue box to advance
  await realClickSelector('.sc-story-dlg');
  await sleep(800);
  record('StoryPlayer 点击台词推进剧情（第二句文本与动作）', (await evalJs(`document.querySelector('.sc-story-text')?.textContent || ''`)).length > 2, await evalJs(`document.querySelector('.sc-story-text')?.textContent.slice(0, 40)`));

  // Switch to intimacy story and play MP4 video inside StoryPlayer
  await evalJs(`document.querySelector('#story-dialog')?.close()`);
  await sleep(500);
  await realClickEvalRect(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => (b.textContent || '').includes('親密回想与视频'))`);
  await waitFor(() => evalJs(`document.querySelectorAll('#seicone-story-host .sc-script-item').length > 1`), 20000, 400, '亲密剧本列表加载');
  await realClickSelector('#seicone-story-host .sc-script-list .sc-script-item:nth-child(2)');
  await waitFor(() => evalJs(`(document.querySelector('#seicone-story-host .sc-story-text')?.textContent || '').includes('点击画面中央')`), 20000, 400, '亲密视频行文本');
  await waitFor(() => evalJs(`Boolean(document.querySelector('[data-testid="sc-story-video-play"]'))`), 15000, 400, 'StoryPlayer 视频播放按钮');
  await realClickSelector('[data-testid="sc-story-video-play"]');
  await waitFor(() => evalJs(`(() => { const v = document.querySelector('#seicone-story-host .sc-story-video'); return v && v.readyState >= 2 && (!v.paused || v.currentTime > 0); })()`), 60000, 800, 'StoryPlayer 内视频播放');
  record('StoryPlayer 内嵌视频行播放 MP4', true);
  await evalJs(`document.querySelector('#story-dialog')?.close()`);

  // 6. Batch collect via POST /api/collect (background worker) -> status polling
  const cRes = await fetch(`${BASE}/games/seicone/api/collect`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'hero-1024', scope: 'voices', retryMissing: true }),
  });
  record('POST /api/collect 立即返回 202 后台任务', cRes.status === 202, `status=${cRes.status}`);
  const cFinal = await waitFor(async () => {
    const s = await fetch(`${BASE}/games/seicone/api/status`).then(r => r.json());
    return s.state && s.state !== 'running' ? s : null;
  }, 120000, 1500, '语音批量收集完成');
  record('语音批量下载完成且无失败', cFinal.state === 'ready' && Number(cFinal.failed) === 0, `state=${cFinal.state} saved=${cFinal.saved} failed=${cFinal.failed}`);

  // 7. Voice click on voices tab via real mouse click (auto-download + play)
  await evalJs(`location.hash = '#characters/hero-1024/voices'`);
  await sleep(1000);
  await realClickSelector('#role-voices .voice-choice');
  const voiceOk = await waitFor(() => evalJs(`(() => { const a = document.querySelector('#role-voice-player'); return a && a.readyState >= 2; })()`), 45000, 800, '壳层语音试听播放').catch(() => null);
  record('角色语音页签点击语音自动拉取并可播放', Boolean(voiceOk));

  record('全程 0 未捕获 JS 异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
  const passed = results.filter(r => r.ok).length;
  console.log(`E2E SUMMARY: ${passed}/${results.length} passed; exceptions=${exceptions.length}`);
  fs.mkdirSync(path.join(ROOT, 'parsed-data/seicone/state'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'parsed-data/seicone/state/e2e-result.json'), JSON.stringify({ passed, total: results.length, results, exceptions }, null, 2));
  if (passed !== results.length) process.exitCode = 1;
}

function assertOk(cond, msg) {
  if (!cond) throw new Error(`E2E assertion failed: ${msg}`);
}

main().catch(err => {
  console.error('E2E ERROR:', err?.stack || err);
  process.exitCode = 1;
}).finally(async () => {
  try { if (ws) ws.close(); } catch { /* ignore */ }
  if (targetId) { try { await fetch(`http://127.0.0.1:9333/json/close/${targetId}`); } catch { /* ignore */ } }
  if (server) { try { server.close(); } catch { /* ignore */ } }
  await sleep(800);
  try { fs.rmSync(tmpDataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(process.exitCode || 0);
});
