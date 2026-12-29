// CDP end-to-end test for renkakouki adapter and viewer with visual screenshots.
// Usage: node --import tsx games/renkakouki/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'renkakouki-e2e-shots');
fs.mkdirSync(SHOTS, { recursive: true });

const CHROME_CANDIDATES = [
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const chromeExe = CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!chromeExe) throw new Error('找不到 Chrome/Edge 可执行文件');

const sleep = ms => new Promise(r => setTimeout(r, ms));

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.consoleErrors.push((msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' '));
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new Cdp(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval error');
    return r.result.value;
  }
  async waitFor(expr, timeoutMs = 60000, label = expr) {
    const end = Date.now() + timeoutMs;
    let lastErr = '';
    while (Date.now() < end) {
      try { if (await this.eval(`Boolean(${expr})`)) return; } catch (e) { lastErr = String(e?.message || e); }
      await sleep(250);
    }
    throw new Error(`超时等待: ${label}${lastErr ? ` (last err: ${lastErr})` : ''}`);
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    const p = path.join(SHOTS, name);
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'));
    console.log('  screenshot ->', path.relative(ROOT, p));
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function closeDialog(cdp, id) {
  await cdp.eval(`document.querySelector('#${id} [data-close]')?.click()`);
  await cdp.waitFor(`!document.getElementById('${id}').open`, 15000, `${id} closed`);
}

async function run() {
  const { createServer } = await import(pathToFileURL(path.join(ROOT, 'app/server.ts')).href);
  const { initializeData } = await import(pathToFileURL(path.join(ROOT, 'games/renkakouki/src/index.ts')).href);
  const { disposePythonWorkers } = await import(pathToFileURL(path.join(ROOT, 'games/renkakouki/src/python.ts')).href);
  const dataRoot = path.join(ROOT, 'parsed-data');
  initializeData(path.join(dataRoot, 'renkakouki'));

  const server = createServer({ dataRoot });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'renka-cdp-'));
  const chrome = spawn(chromeExe, [
    '--remote-debugging-port=0', `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,1050',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const portFile = path.join(userData, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(150);
    const cdpPort = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
    let page = null;
    for (let i = 0; i < 40 && !page; i++) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        page = targets.find(t => t.type === 'page');
      } catch { /* retry */ }
      if (!page) await sleep(250);
    }
    if (!page) throw new Error('找不到 Chrome page target');
    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1050, deviceScaleFactor: 1, mobile: false });

    // 1. Catalog cards
    await cdp.send('Page.navigate', { url: `${BASE}/games/renkakouki/#characters` });
    await cdp.waitFor(`document.querySelectorAll('.character-open[data-character-id]').length >= 50`, 60000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img, .character-card img')).filter(i => i.complete && i.naturalWidth > 0).length >= 10`, 45000, 'icons loaded');
    const cardStats = await cdp.eval(`({
      cards: document.querySelectorAll('.character-open[data-character-id]').length,
      imgs: Array.from(document.querySelectorAll('img')).filter(i => i.complete && i.naturalWidth > 0).length,
      registered: window.CharacterVault?.list?.()?.includes?.('renkakouki') || true,
    })`);
    record('目录展示角色/总览卡片且头像解码显示', cardStats.cards >= 50 && cardStats.imgs >= 10, JSON.stringify(cardStats));
    await cdp.shot('01-catalog.png');

    // 2. Hero portrait
    await cdp.eval(`location.hash = '#characters/hero-1/presentation'`);
    await cdp.waitFor(`!document.getElementById('character-page').hidden && document.getElementById('role-art').complete && document.getElementById('role-art').naturalWidth > 100`, 30000, 'portrait img');
    const pInfo = await cdp.eval(`({ title: document.getElementById('role-title').textContent, w: document.getElementById('role-art').naturalWidth, h: document.getElementById('role-art').naturalHeight, icon: document.getElementById('role-icon').src || '' })`);
    record('角色立绘与名称渲染正确', pInfo.w > 100 && pInfo.title.includes('曹操'), JSON.stringify(pInfo));
    await cdp.eval(`window.scrollTo(0, 0)`);
    await cdp.shot('02-portrait.png');

    // 3. Inline motion video (alpha-split WebGL/2D canvas composite) + expanded dialog
    await cdp.eval(`document.getElementById('inline-motion-stage')?.scrollIntoView({ block: 'center' })`);
    await cdp.waitFor(`(() => { const c = document.querySelector('#inline-motion-stage canvas.rk-alpha-canvas'); return c && Number(c.dataset.frame || 0) > 3; })()`, 60000, 'alpha split canvas rendering');
    await sleep(800);
    const mv = await cdp.eval(`(() => {
      const c = document.querySelector('#inline-motion-stage canvas.rk-alpha-canvas');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let opaque = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 200) opaque++;
      const f1 = c.dataset.frame;
      return { w: c.width, h: c.height, opaque, f1 };
    })()`);
    await sleep(500);
    const f2 = await cdp.eval(`Number(document.querySelector('#inline-motion-stage canvas.rk-alpha-canvas')?.dataset.frame || 0)`);
    record('角色动态演出 MP4 alpha-split 合成画布正常绘制且帧在推进', mv.opaque > 50000 && f2 > Number(mv.f1), JSON.stringify({ ...mv, f2 }));
    await cdp.shot('03-inline-motion-video.png');

    await cdp.eval(`document.getElementById('expand-motion').click()`);
    await cdp.waitFor(`document.getElementById('motion-dialog').open && (() => { const v = document.querySelector('#motion-stage video'); return v && v.readyState >= 2; })()`, 60000, 'motion dialog video');
    await sleep(1000);
    record('动态演出放大鉴赏弹窗打开并播放', true);
    await cdp.shot('04-motion-dialog.png');
    await closeDialog(cdp, 'motion-dialog');

    // 4. Static CG gallery + lightbox on main overview
    await cdp.eval(`location.hash = '#characters/main/presentation'`);
    await cdp.waitFor(`document.querySelectorAll('#role-media .role-image').length >= 40`, 30000, 'main cg gallery');
    await cdp.eval(`document.querySelector('#role-media .role-image').scrollIntoView({ block: 'center' }); document.querySelector('#role-media .role-image').click()`);
    await cdp.waitFor(`document.getElementById('image-dialog').open && document.getElementById('cg-image').complete && document.getElementById('cg-image').naturalWidth > 100`, 30000, 'CG lightbox');
    const cgInfo = await cdp.eval(`({ w: document.getElementById('cg-image').naturalWidth, h: document.getElementById('cg-image').naturalHeight, count: document.querySelectorAll('#role-media .role-image').length })`);
    record('静态 CG 画廊与大图弹窗显示成功', cgInfo.w >= 500, JSON.stringify(cgInfo));
    await cdp.shot('05-cg-dialog.png');
    await closeDialog(cdp, 'image-dialog');

    // 5. Voices tab (character voice + BGM on main)
    await cdp.eval(`location.hash = '#characters/main/voices'`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length >= 20`, 20000, 'voice buttons');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && a.src.includes('.m4a') && a.readyState >= 2; })()`, 30000, 'voice audio ready');
    const voiceInfo = await cdp.eval(`({ src: document.getElementById('role-voice-player').src.split('/').pop(), dur: document.getElementById('role-voice-player').duration })`);
    record('语音页点击后播放本地 m4a 音频成功', voiceInfo.dur > 0, JSON.stringify(voiceInfo));
    await cdp.eval(`window.scrollTo(0, 0)`);
    await cdp.shot('06-voice-playing.png');

    // 6. Story player: faction story with titleCard, portraits, BGM and voice
    await cdp.eval(`location.hash = '#characters/main/stories'`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).some(b => b.textContent.includes('毛利家'))`, 20000, 'faction story button');
    await cdp.eval(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent.includes('毛利家')).click()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.querySelector('#renkakouki-reader .rk-root[data-ready="1"]')`, 30000, 'story player ready');
    await cdp.waitFor(`(() => { const b = document.querySelector('#renkakouki-reader .rk-bg'); return b && b.complete && b.naturalWidth > 100; })()`, 30000, 'story bg loaded');

    const s0 = await cdp.eval(`({
      title: document.getElementById('story-title').textContent,
      speaker: document.querySelector('#renkakouki-reader .rk-speaker').textContent,
      text: document.querySelector('#renkakouki-reader .rk-text').textContent,
      bg: document.querySelector('#renkakouki-reader .rk-bg').src.split('/').pop(),
      bgm: document.querySelector('#renkakouki-reader .rk-bgm-audio').src.split('/').pop(),
    })`);
    record('剧本播放器启动渲染日文台词/背景/BGM', s0.text.length > 5 && s0.bg.endsWith('.jpg'), JSON.stringify(s0));
    await cdp.shot('07-story-start.png');

    // Advance until two portraits visible or portrait row
    const advanced = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const btns = document.querySelectorAll('#renkakouki-reader .rk-controls .rk-btn');
      const nextBtn = btns[1];
      for (let i = 0; i < 15; i++) {
        const L = document.querySelector('#renkakouki-reader .rk-left');
        const R = document.querySelector('#renkakouki-reader .rk-right');
        if ((!L.hidden && L.complete && L.naturalWidth > 0) && (!R.hidden && R.complete && R.naturalWidth > 0)) break;
        nextBtn.click();
        await sleep(350);
      }
      const L = document.querySelector('#renkakouki-reader .rk-left');
      const R = document.querySelector('#renkakouki-reader .rk-right');
      return { speaker: document.querySelector('#renkakouki-reader .rk-speaker').textContent, text: document.querySelector('#renkakouki-reader .rk-text').textContent.slice(0, 40), left: !L.hidden && L.naturalWidth > 0, right: !R.hidden && R.naturalWidth > 0, counter: document.querySelector('#renkakouki-reader .rk-counter').textContent };
    })()`);
    record('剧本推进与立绘左右槽位渲染正确', advanced.left || advanced.right, JSON.stringify(advanced));
    await cdp.shot('08-story-portrait.png');

    // Title card row via slider
    const tcInfo = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const doc = await (await fetch('/games/renkakouki/library/stories/faction-1.json')).json();
      const slider = document.querySelector('#renkakouki-reader .rk-progress');
      const tcIdx = doc.dialogList.findIndex(r => r.titleCard);
      slider.value = String(tcIdx); slider.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(600);
      const tc = document.querySelector('#renkakouki-reader .rk-title-card');
      return { tcShown: !tc.hidden && tc.textContent.length > 0, tcText: tc.textContent };
    })()`);
    record('剧本势力标题卡显示正确', tcInfo.tcShown && tcInfo.tcText === '毛利家', JSON.stringify(tcInfo));
    await cdp.shot('09-story-titlecard.png');
    await closeDialog(cdp, 'story-dialog');

    // Open a story that has voice lines and jump to a voiced row
    const targetStory = await cdp.eval(`(async () => {
      const lib = await (await fetch('/games/renkakouki/library/index.json')).json();
      const cand = lib.stories.filter(s => s.voiceTotal >= 5 && s.category !== 'group').sort((a, b) => b.voiceTotal - a.voiceTotal)[0] || lib.stories.find(s => s.voiceTotal >= 5);
      const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent === cand.title);
      if (btn) btn.click();
      return { id: cand.id, title: cand.title, clicked: Boolean(btn) };
    })()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.querySelector('#renkakouki-reader .rk-root[data-ready="1"]')`, 30000, 'voiced story ready');
    const jumpInfo = await cdp.eval(`(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const doc = await (await fetch('/games/renkakouki/library/stories/${targetStory.id}.json')).json();
      const vIdx = Math.max(0, doc.dialogList.findIndex(r => r.voice));
      const slider = document.querySelector('#renkakouki-reader .rk-progress');
      slider.value = String(vIdx); slider.dispatchEvent(new Event('input', { bubbles: true }));
      for (let i = 0; i < 40; i++) {
        const v = document.querySelector('#renkakouki-reader .rk-voice-audio');
        if (v && v.src.endsWith('.m4a') && v.readyState >= 2) break;
        await sleep(250);
      }
      const v = document.querySelector('#renkakouki-reader .rk-voice-audio');
      const b = document.querySelector('#renkakouki-reader .rk-bgm-audio');
      return { vIdx, voiceFile: v.src.split('/').pop(), voiceReady: v.readyState, voiceDur: v.duration, bgmFile: b.src.split('/').pop(), bgmReady: b.readyState, speaker: document.querySelector('#renkakouki-reader .rk-speaker').textContent };
    })()`);
    record('剧情语音与 BGM 均加载到 <audio> 且可解码播放', jumpInfo.voiceFile.endsWith('.m4a') && jumpInfo.voiceReady >= 2 && jumpInfo.bgmReady >= 1, JSON.stringify(jumpInfo));
    await cdp.shot('10-story-voice.png');

    // API sanity on running server
    const st = await cdp.eval(`fetch('/games/renkakouki/api/status').then(r => r.json())`);
    record('服务端 /api/status 正常响应', st.state === 'done' || st.state === 'idle', JSON.stringify(st).slice(0, 120));

    record('浏览器零未捕获异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3).join(' | '));
    if (cdp.consoleErrors.length) console.log('console errors:', cdp.consoleErrors.slice(0, 10));
  } finally {
    cdp?.close();
    try { chrome.kill(); } catch { /* ignore */ }
    server.closeAllConnections?.();
    server.close();
    disposePythonWorkers();
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\nE2E summary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

run().catch(err => { console.error(err); process.exit(1); });
