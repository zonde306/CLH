// E2E verification on a fresh temp dataRoot (seed restore) + isolated Chrome tab on :9333.
// Run: node --import tsx games/interx/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../../app/server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'interx-e2e-data-'));
const results = [];
const exceptions = [];
const consoleErrors = [];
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

  const warm = await fetch(`${BASE}/games/interx/`);
  assertOk(warm.status === 200, `warm status ${warm.status}`);
  const restored = JSON.parse(fs.readFileSync(path.join(tmpDataRoot, 'interx', 'library', 'index.json'), 'utf8'));
  record('全新空 dataRoot 自动种子恢复（68 角色 / 118 剧本）',
    restored.characters.length === 68 && restored.stories.length === 118,
    `characters=${restored.characters.length} stories=${restored.stories.length}`);

  const createRes = await fetch(`http://127.0.0.1:9333/json/new?${encodeURIComponent(`${BASE}/games/interx/`)}`, { method: 'PUT' });
  const target = await createRes.json();
  targetId = target.id;
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'unknown');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args?.map(a => a.value ?? a.description ?? '').join(' '));
    }
  });
  await cdpSend('Runtime.enable');
  await cdpSend('Page.enable');
  await cdpSend('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdpSend('Page.bringToFront');
  await cdpSend('Page.reload');

  await waitFor(() => evalJs(`Number(document.querySelector('#characters-count')?.textContent || 0) >= 68`), 45000, 1000, '图鉴加载完成');
  record('壳层加载 interx 模块与图鉴（>=68 项）', true, await evalJs(`document.querySelector('#characters-count')?.textContent`));
  record('模块 profile 已注册', await evalJs(`Boolean(globalThis.__interxPlayer)`));

  // 1. Static portrait tab click -> auto CDN fetch
  await evalJs(`location.hash = '#characters/hero-1001/presentation'`);
  await waitFor(() => evalJs(`(document.querySelector('#role-title')?.textContent || '').includes('アテナ')`), 15000, 300, '进入アテナ详情');
  record('进入アテナ（hero-1001）详情页', true, await evalJs(`document.querySelector('#role-title')?.textContent`));
  await realClickSelector('#portrait-form-img-101');
  const artW = await waitFor(() => evalJs(`(() => { const i = document.querySelector('#role-art'); return i && !i.hidden && i.complete && i.naturalWidth > 100 ? i.naturalWidth : 0; })()`), 60000, 800, '静态立绘自动拉取显示');
  record('立绘页签切换 + 本地缺失静态立绘自动拉取并显示', true, `naturalWidth=${artW}`);

  // 2. Dynamic standing portrait (DragonBones 5.0 JSON)
  await realClickSelector('#portrait-form-dyn-101');
  await evalJs(`document.querySelector('#role-portrait-motion')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`document.querySelector('#role-portrait-motion')?.getAttribute('aria-busy') === 'false' && Boolean(document.querySelector('#role-portrait-motion canvas'))`), 90000, 800, '动态立绘 DragonBones 画布');
  record('动态立绘页签 DragonBones 模型渲染出画布（daiji）', true, await evalJs(`(() => { const c = document.querySelector('#role-portrait-motion canvas'); return c ? c.width + 'x' + c.height : 'none'; })()`));

  // 3. Scene motion with subtitles (flowers talk)
  const sceneBtn = await evalJs(`(() => {
    const btns = Array.from(document.querySelectorAll('#role-motions button'));
    const b = btns.find(x => (x.textContent || '').includes('赠礼台词'));
    return b ? b.dataset.motionFile : null;
  })()`);
  assertOk(Boolean(sceneBtn), 'scene motion button not found');
  await realClickEvalRect(`document.querySelector('#role-motions button[data-motion-file="${sceneBtn}"]')`);
  await evalJs(`document.querySelector('#inline-motion-stage')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`document.querySelector('#inline-motion-stage')?.getAttribute('aria-busy') === 'false' && Boolean(document.querySelector('#inline-motion-stage canvas'))`), 90000, 800, '夜伽互动场景 DragonBones 加载');
  const sub0 = await evalJs(`document.querySelector('#inline-motion-stage .sc-subtitle')?.textContent || ''`);
  record('夜伽互动场景字幕显示日文原台词', sub0.length > 2, sub0.slice(0, 60));
  await evalJs(`Array.from(document.querySelectorAll('#inline-motion-stage .sc-ctrl-btn')).find(b => (b.textContent || '').includes('下句'))?.click()`);
  await sleep(900);
  const sub1 = await evalJs(`document.querySelector('#inline-motion-stage .sc-subtitle')?.textContent || ''`);
  record('夜伽互动场景「下句」切换台词', sub1.length > 2 && sub1 !== sub0, sub1.slice(0, 60));

  // 4. MP4 video motion playback via real mouse click (HLS download + decrypt + ffmpeg)
  const videoBtnInfo = await evalJs(`(() => {
    const btns = Array.from(document.querySelectorAll('#role-motions button'));
    const b = btns.find(x => (x.textContent || '').includes('夜伽回想 1'));
    return b ? b.dataset.motionFile : null;
  })()`);
  assertOk(Boolean(videoBtnInfo), 'video motion button not found');
  await realClickEvalRect(`document.querySelector('#role-motions button[data-motion-file="${videoBtnInfo}"]')`);
  await evalJs(`document.querySelector('#inline-motion-stage')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`Boolean(document.querySelector('#inline-motion-stage video.sc-video'))`), 30000, 500, 'video 元素出现');
  await waitFor(() => evalJs(`Boolean(document.querySelector('#inline-motion-stage [data-testid="sc-video-play"]'))`), 20000, 300, '播放按钮出现');
  // Wait for the server-side HLS download/decrypt/ffmpeg to finish before clicking; clicking while still downloading loses the user gesture.
  await waitFor(() => evalJs(`document.querySelector('#inline-motion-stage video.sc-video')?.dataset.scReady === '1'`), 240000, 1200, 'MP4 视频 HLS 拉取就绪');
  await realClickSelector('#inline-motion-stage [data-testid="sc-video-play"]');
  await sleep(700);
  const stillPaused = await evalJs(`(() => { const v = document.querySelector('#inline-motion-stage video.sc-video'); return Boolean(v && v.paused); })()`);
  if (stillPaused) await realClickSelector('#inline-motion-stage [data-testid="sc-video-play"]');
  const videoPlaying = await waitFor(() => evalJs(`(() => {
    const v = document.querySelector('#inline-motion-stage video.sc-video');
    return v && v.readyState >= 2 && (v.currentTime > 0 || (!v.paused && v.duration > 0)) ? true : null;
  })()`), 60000, 800, 'MP4 视频拉取并播放').catch(e => { record('MP4 视频拉取并播放', false, e.message); return null; });
  if (videoPlaying) record('夜伽回想 MP4 视频点击后真实播放（HLS 下载解密转封装成功）', true);

  // 5. StoryPlayer: tutorial story with DragonBones model
  await evalJs(`location.hash = '#characters/main/stories'`);
  await sleep(1000);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-stories .role-story-button').length > 10`), 20000, 500, '主线故事列表加载');
  await realClickEvalRect(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => (b.textContent || '').includes('新手引导 101'))`);
  await waitFor(() => evalJs(`document.querySelector('#story-dialog')?.open && (document.querySelector('#interx-story-host .sc-story-text, .sc-story-text')?.textContent || '').length > 2`), 20000, 500, 'StoryPlayer 打开');
  await waitFor(() => evalJs(`Boolean(document.querySelector('#interx-story-host .sc-story-model canvas, .sc-story-model canvas'))`), 90000, 800, 'StoryPlayer 骨骼模型加载');
  await waitFor(() => evalJs(`(() => { const i = document.querySelector('.sc-story-bg'); return i && i.complete && i.naturalWidth > 100; })()`), 30000, 500, 'StoryPlayer 背景图加载');
  record('StoryPlayer 播放新手引导（模型 + 背景 + 原台词）', true, await evalJs(`document.querySelector('.sc-story-text')?.textContent.slice(0, 40)`));

  // 6. StoryPlayer: opening story with voice
  await evalJs(`document.querySelector('#story-dialog')?.close()`);
  await sleep(500);
  await realClickEvalRect(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => (b.textContent || '').includes('主线剧情 10001'))`);
  await waitFor(() => evalJs(`document.querySelector('#story-dialog')?.open && (document.querySelector('.sc-story-text')?.textContent || '').length > 2`), 20000, 500, '主线剧情打开');
  const voiceBadge = await evalJs(`document.querySelector('.sc-story-voice-badge')?.textContent || ''`);
  await waitFor(() => fs.existsSync(path.join(tmpDataRoot, 'interx/library/media/audio/TUT_Guide_Dime02_001.mp3')), 30000, 500, '剧情语音自动拉取落盘');
  record('StoryPlayer 主线剧情显示语音标记并自动拉取语音', voiceBadge.includes('语音'), voiceBadge);

  // 7. Batch collect via POST /api/collect (background worker) -> status polling
  const cRes = await fetch(`${BASE}/games/interx/api/collect`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'lord-1', scope: 'voices' }),
  });
  record('POST /api/collect 立即返回 202 后台任务', cRes.status === 202, `status=${cRes.status}`);
  const cFinal = await waitFor(async () => {
    const s = await fetch(`${BASE}/games/interx/api/status`).then(r => r.json());
    return s.state && s.state !== 'running' ? s : null;
  }, 60000, 1000, '语音批量收集完成');
  record('领主语音批量下载完成且无失败', cFinal.state === 'ready' && Number(cFinal.failed) === 0 && Number(cFinal.saved) >= 2, `state=${cFinal.state} saved=${cFinal.saved} failed=${cFinal.failed}`);

  // 8. Voice click on voices tab via real mouse click
  await evalJs(`location.hash = '#characters/lord-1/voices'`);
  await sleep(1000);
  await realClickSelector('#role-voices .voice-choice');
  const voiceOk = await waitFor(() => evalJs(`(() => { const a = document.querySelector('#role-voice-player'); return a && a.readyState >= 2; })()`), 45000, 800, '壳层语音试听播放').catch(() => null);
  record('领主语音页签点击语音自动拉取并可播放', Boolean(voiceOk));

  record('全程 0 未捕获 JS 异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
  record('全程 0 console.error', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  const passed = results.filter(r => r.ok).length;
  console.log(`E2E SUMMARY: ${passed}/${results.length} passed; exceptions=${exceptions.length}`);
  fs.mkdirSync(path.join(ROOT, 'parsed-data/interx/state'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'parsed-data/interx/state/e2e-result.json'), JSON.stringify({ passed, total: results.length, results, exceptions, consoleErrors }, null, 2));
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
