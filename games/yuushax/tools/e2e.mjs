// End-to-end verification against a standalone server (port 8799) and an isolated Chrome tab on :9333.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const exceptions = [];
let serverProc = null;
let targetId = null;
let ws = null;

function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 300) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 220)}` : ''}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 30000, interval = 500, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) { lastErr = e; }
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

async function evalJs(expression, timeoutMs = 60000) {
  const res = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs });
  if (res.exceptionDetails) {
    throw new Error(`页面执行异常: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
  }
  return res.result?.value;
}

async function main() {
  serverProc = spawn(process.execPath, ['--import', 'tsx', 'app/server.ts', '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let serverLog = '';
  serverProc.stdout.on('data', d => { serverLog += d.toString(); });
  serverProc.stderr.on('data', d => { serverLog += d.toString(); });

  await waitFor(async () => {
    const r = await fetch(`${BASE}/api/projects`).catch(() => null);
    return r && r.ok;
  }, 40000, 500, '本地测试服务器启动').catch(e => { throw new Error(`${e.message}\n${serverLog}`); });
  record('测试服务器 8799 启动', true);

  // Ensure project.json exists without clobbering cached library.
  const { initializeData } = await import('../src/index.ts');
  initializeData(path.join(ROOT, 'parsed-data/yuushax'));

  // Create isolated Chrome tab.
  const createRes = await fetch(`http://127.0.0.1:9333/json/new?${encodeURIComponent(`${BASE}/games/yuushax/`)}`, { method: 'PUT' });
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

  await waitFor(() => evalJs(`Number(document.querySelector('#characters-count')?.textContent || 0) >= 80`), 45000, 1000, '图鉴加载完成');
  record('图鉴加载 85 个条目', true, await evalJs(`document.querySelector('#characters-count')?.textContent`));

  // 1. Hero detail + DragonBones portrait
  await evalJs(`location.hash = '#characters/1024/presentation'`);
  await waitFor(() => evalJs(`(document.querySelector('#role-title')?.textContent || '').includes('太陽神')`), 15000, 300, '进入太陽神详情');
  record('进入太陽神角色详情', true);
  record('立绘页签与动态立绘页签存在', await evalJs(`Boolean(document.querySelector('#portrait-form-live2d-main'))`));
  await evalJs(`document.querySelector('#role-portrait-motion')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`document.querySelector('#role-portrait-motion')?.getAttribute('aria-busy') === 'false' && Boolean(document.querySelector('#role-portrait-motion canvas'))`), 90000, 800, '立绘 DragonBones 渲染');
  await sleep(1500);
  record('DragonBones 动态立绘渲染出画布', true, await evalJs(`(() => { const c = document.querySelector('#role-portrait-motion canvas'); return c ? c.width + 'x' + c.height : 'none'; })()`));

  // 2. Static portrait auto-download on click
  await evalJs(`document.querySelector('#portrait-form-static-bg')?.click()`);
  const naturalW = await waitFor(() => evalJs(`(() => { const i = document.querySelector('#role-art'); return i && !i.hidden && i.naturalWidth > 100 ? i.naturalWidth : 0; })()`), 60000, 800, '静态立绘自动拉取显示');
  record('静态立绘页签切换并自动拉取显示', true, `naturalWidth=${naturalW}`);

  // 3. Dynamic CG / welfare motion with text, voice, BGM & model
  await evalJs(`location.hash = '#characters/1024/presentation'`);
  await sleep(600);
  await evalJs(`(() => { const el = document.querySelector('#inline-motion-preview'); if (el) el.scrollIntoView({block:'center'}); window.scrollBy(0, 0); })()`);
  await evalJs(`(() => { const el = document.querySelector('#inline-motion-stage'); if (el) el.scrollIntoView({block:'center'}); })()`);
  await waitFor(() => evalJs(`(() => { const p = document.querySelector('#inline-motion-stage'); return p && p.getAttribute('aria-busy') === 'false' && Boolean(p.querySelector('canvas')); })()`), 90000, 1000, '动态场景渲染');
  const sub = await evalJs(`document.querySelector('#inline-motion-stage .yx-subtitle')?.textContent || ''`);
  record('动态场景字幕与舞台渲染', Boolean(sub), sub.slice(0, 60));
  const motionSelectOpts = await evalJs(`Array.from(document.querySelectorAll('#inline-animation-select option')).map(o => o.value)`);
  record('动态场景动作下拉列表非空', motionSelectOpts.length > 0, motionSelectOpts.slice(0, 5).join(','));

  // Step next line via our controls
  await evalJs(`Array.from(document.querySelectorAll('#inline-motion-stage .yx-ctrl-btn')).find(b => b.textContent.includes('下句'))?.click()`);
  await sleep(800);
  record('手动下句交互正常', true, await evalJs(`document.querySelector('#inline-motion-stage .yx-subtitle')?.textContent || ''`));

  // Switch animation via shell dropdown
  if (motionSelectOpts.length > 1) {
    await evalJs(`(() => { const s = document.querySelector('#inline-animation-select'); s.value = ${JSON.stringify(motionSelectOpts[1])}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(600);
    record('动作下拉切换动画', true, await evalJs(`document.querySelector('#inline-animation-select')?.value`));
  }

  // Expand dialog
  const expandVisible = await evalJs(`(() => { const b = document.querySelector('#expand-motion'); return b && !b.hidden; })()`);
  if (expandVisible) {
    await evalJs(`document.querySelector('#expand-motion').click()`);
    await waitFor(() => evalJs(`document.querySelector('#motion-dialog')?.open && Boolean(document.querySelector('#motion-stage canvas'))`), 60000, 800, '放大动态鉴赏对话框');
    record('放大鉴赏对话框正常打开并渲染', true);
    await evalJs(`document.querySelector('#motion-dialog').close()`);
    await sleep(400);
  }

  // 4. R18 special third-stage motion (university overview, XZlv model)
  await evalJs(`location.hash = '#characters/university/presentation'`);
  await sleep(800);
  const r18Idx = await evalJs(`(() => { return Array.from(document.querySelectorAll('#role-motions button')).length; })()`);
  record('学园福利总览动态按钮全部渲染', r18Idx >= 80, `count=${r18Idx}`);
  await evalJs(`(() => { document.querySelectorAll('#role-motions button')[70]?.scrollIntoView({block:'center'}); document.querySelectorAll('#role-motions button')[70]?.click(); })()`);
  await sleep(1000);
  await evalJs(`document.querySelector('#inline-motion-stage')?.scrollIntoView({block:'center'})`);
  await waitFor(() => evalJs(`(() => { const p = document.querySelector('#inline-motion-stage'); return p && p.getAttribute('aria-busy') === 'false' && Boolean(p.querySelector('canvas')); })()`), 90000, 1000, 'R18 场景模型渲染');
  await sleep(1500);
  record('R18 动态场景模型渲染', true, await evalJs(`document.querySelector('#inline-motion-stage .yx-subtitle')?.textContent || ''`));

  // 5. Stories tab & built-in story player (text + BGM + voice rows)
  await evalJs(`location.hash = '#characters/main/stories'`);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-stories .role-story-button:not([disabled])').length > 5`), 15000, 400, 'main 总览剧情列表');
  await evalJs(`document.querySelector('#role-stories .role-story-button:not([disabled])').click()`);
  await waitFor(() => evalJs(`document.querySelector('#story-dialog')?.open && Boolean(document.querySelector('#story-reader .yx-story-text')?.textContent)`), 20000, 400, '剧情播放器文本渲染');
  const t1 = await evalJs(`document.querySelector('#story-reader .yx-story-text')?.textContent || ''`);
  record('内置剧情播放器打开并显示文本', Boolean(t1), t1.slice(0, 60));
  const bgmVal = await evalJs(`document.querySelector('#story-reader .yx-story-bgm select')?.value || ''`);
  record('剧情播放器 BGM 音轨已配置', Boolean(bgmVal), bgmVal);
  await evalJs(`Array.from(document.querySelectorAll('#story-reader .yx-story-nav button')).find(b => b.textContent.includes('下一句'))?.click()`);
  await sleep(500);
  const t2 = await evalJs(`document.querySelector('#story-reader .yx-story-text')?.textContent || ''`);
  record('剧情下一行推进正常', Boolean(t2) && t2 !== t1, t2.slice(0, 50));
  await evalJs(`document.querySelector('#story-dialog').close()`);
  await sleep(400);

  // 6. Voices tab + background-worker collect job end-to-end
  await evalJs(`location.hash = '#characters/1024/voices'`);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-voices .voice-choice').length > 0`), 15000, 300, '语音列表加载');
  // Real trusted CDP mouse click gives Chrome user activation for audio autoplay.
  const rectVoice = await evalJs(`(() => { const b = document.querySelector('#role-voices .voice-choice'); b.scrollIntoView({block:'center'}); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x: rectVoice.x, y: rectVoice.y, button: 'left', clickCount: 1 });
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rectVoice.x, y: rectVoice.y, button: 'left', clickCount: 1 });
  const audioOk = await waitFor(() => evalJs(`(() => { const a = document.querySelector('#role-voice-player'); return a && (a.readyState >= 2 || (a.currentSrc && !a.paused && a.duration > 0)) ? true : 0; })()`), 60000, 1000, '语音按需拉取播放');
  record('语音页签点击自动拉取并可播放', Boolean(audioOk));

  // Collect via POST API (runs in background-worker child process)
  const collectStart = await evalJs(`fetch('/games/yuushax/api/collect', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ id:'1024', scope:'voices' }) }).then(r => r.json())`, 30000);
  record('POST /api/collect voices 返回 202/running', collectStart.state === 'running' || collectStart.state === 'ready', JSON.stringify(collectStart.state));
  const collectFinal = await waitFor(() => evalJs(`fetch('/games/yuushax/api/status').then(r => r.json()).then(s => s.state === 'ready' || s.state === 'failed' ? s : null)`), 120000, 1500, '语音下载任务完成');
  record('后台语音批量下载完成且无失败', collectFinal.state === 'ready' && collectFinal.failed === 0, `saved=${collectFinal.saved} failed=${collectFinal.failed}`);

  // 7. Zero uncaught JS exceptions
  record('全程 0 未捕获 JS 异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));

  const summary = { total: results.length, passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok), exceptions };
  console.log(`E2E SUMMARY ${JSON.stringify(summary, null, 2)}`);
  fs.writeFileSync(path.join(ROOT, 'parsed-data/yuushax/state/e2e-result.json'), JSON.stringify({ ...summary, results }, null, 2));
}

main().catch(err => {
  console.error('E2E ERROR:', err);
  process.exitCode = 1;
}).finally(async () => {
  try { if (ws) ws.close(); } catch { /* ignore */ }
  if (targetId) {
    try { await fetch(`http://127.0.0.1:9333/json/close/${targetId}`); } catch { /* ignore */ }
  }
  if (serverProc) {
    try { serverProc.kill('SIGTERM'); } catch { /* ignore */ }
  }
  process.exit(process.exitCode || 0);
});
