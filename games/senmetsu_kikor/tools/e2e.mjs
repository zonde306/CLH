// CDP end-to-end test for senmetsu_kikor adapter and viewer with visual screenshots.
// Usage: node --import tsx games/senmetsu_kikor/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'senmetsu_kikor-e2e-shots');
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
  async waitFor(expr, timeoutMs = 90000, label = expr) {
    const end = Date.now() + timeoutMs;
    let lastErr = '';
    while (Date.now() < end) {
      try { if (await this.eval(`Boolean(${expr})`)) return; } catch (e) { lastErr = String(e?.message || e); }
      await sleep(300);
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
  const { initializeData } = await import(pathToFileURL(path.join(ROOT, 'games/senmetsu_kikor/src/index.ts')).href);
  const dataRoot = path.join(ROOT, 'parsed-data');
  initializeData(path.join(dataRoot, 'senmetsu_kikor'));

  const server = createServer({ dataRoot });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'senmetsu-cdp-'));
  const chrome = spawn(chromeExe, [
    '--remote-debugging-port=0', `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,1050',
    '--use-angle=default', '--enable-webgl',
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

    // 1. Catalog cards + icons
    await cdp.send('Page.navigate', { url: `${BASE}/games/senmetsu_kikor/#characters` });
    await cdp.waitFor(`document.querySelectorAll('.character-open[data-character-id]').length >= 14`, 60000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 12`, 45000, 'icons loaded');
    const cardStats = await cdp.eval(`({
      cards: document.querySelectorAll('.character-open[data-character-id]').length,
      icons: Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length,
      registered: !!window.CharacterVault,
      title: document.title,
    })`);
    record('目录展示 14 张角色/合集卡片且头像解码显示', cardStats.cards >= 14 && cardStats.icons >= 12, JSON.stringify(cardStats));
    await cdp.shot('01-catalog.png');

    // 2. Portrait Live2D
    await cdp.eval(`document.querySelector('.character-open[data-character-id="110001"]').click()`);
    await cdp.waitFor(`location.hash === '#characters/110001/presentation' && !document.getElementById('character-page').hidden`, 20000, 'role page');
    await cdp.waitFor(`document.getElementById('role-portrait-motion')?.dataset && (() => { const p = document.getElementById('role-portrait-motion').__senPlayer; return p && p.l2d && p.statusEl.hidden; })()`, 120000, 'portrait l2d loaded');
    await sleep(1000);
    const pInfo = await cdp.eval(`(() => {
      const p = document.getElementById('role-portrait-motion').__senPlayer;
      return { l2d: !!p?.l2d, anim: p?.currentAnim, anims: p?.animations?.length, canvas: !!document.querySelector('#role-portrait-motion canvas'), status: document.getElementById('portrait-status').textContent };
    })()`);
    record('角色页 Live2D 回想立绘加载并渲染', pInfo.l2d && pInfo.anims >= 2 && pInfo.canvas, JSON.stringify(pInfo));
    await cdp.shot('02-portrait-l2d.png');

    // 3. Inline motion preview (Live2D)
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(600);
    await cdp.waitFor(`(() => { const p = document.getElementById('inline-motion-stage').__senPlayer; return p && p.l2d && p.statusEl.hidden; })()`, 120000, 'inline l2d loaded');
    await sleep(800);
    const mInfo = await cdp.eval(`(() => { const p = document.getElementById('inline-motion-stage').__senPlayer; return { l2d: !!p?.l2d, anim: p?.currentAnim, anims: p?.animations?.length }; })()`);
    record('角色动态回想 L2D 内联预览成功', mInfo.l2d && mInfo.anims >= 2, JSON.stringify(mInfo));
    await cdp.shot('03-inline-motion-l2d.png');

    // 4. Static CG gallery + lightbox
    await cdp.eval(`window.scrollTo({ top: 0 }); document.querySelector('#role-media .role-image')?.click()`);
    await cdp.waitFor(`document.getElementById('image-dialog').open && document.getElementById('cg-image').complete && document.getElementById('cg-image').naturalWidth > 100`, 60000, 'CG lightbox');
    const cgInfo = await cdp.eval(`({ w: document.getElementById('cg-image').naturalWidth, h: document.getElementById('cg-image').naturalHeight, count: document.querySelectorAll('#role-media .role-image').length })`);
    record('静态 CG 画廊与弹窗大图显示', cgInfo.w > 200 && cgInfo.count >= 2, JSON.stringify(cgInfo));
    await cdp.shot('04-cg-dialog.png');
    await closeDialog(cdp, 'image-dialog');

    // 5. Voices tab
    await cdp.eval(`location.hash = '#characters/110001/voices'`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length > 0`, 20000, 'voice buttons');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && a.src.includes('/media/ui1/movie/voice/') && a.readyState >= 2; })()`, 60000, 'voice audio ready');
    const voiceInfo = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { src: a.src.split('/').pop(), dur: a.duration, count: document.querySelectorAll('#role-voices .voice-choice').length }; })()`);
    record('语音页点击本地语音并加载到播放器', voiceInfo.count > 0 && voiceInfo.dur > 0, JSON.stringify(voiceInfo));
    await cdp.shot('05-voice-tab.png');

    // 6. Story start (bg + text + bgm)
    await cdp.eval(`location.hash = '#characters/140006/stories'`);
    await cdp.waitFor(`!document.getElementById('character-page').hidden && location.hash === '#characters/140006/stories'`, 20000, 'story tab');
    await cdp.eval(`document.querySelector('#role-stories .role-story-button')?.click()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.querySelector('.sen-reader-root')`, 20000, 'story dialog');
    await cdp.waitFor(`document.querySelector('.sen-reader-root')?.dataset.position >= '0' && document.querySelector('.sen-text')?.textContent.length > 0`, 20000, 'story loaded');
    await sleep(1000);
    const storyStart = await cdp.eval(`(() => {
      const root = document.querySelector('.sen-reader-root');
      const bg = document.querySelector('.sen-bg-img');
      return { pos: root.dataset.position, order: root.dataset.order, text: document.querySelector('.sen-text').textContent.slice(0, 30), bg: root.dataset.bg, bgLoaded: bg && !bg.hidden && bg.naturalWidth > 0, total: document.querySelector('.sen-position').textContent };
    })()`);
    record('剧本播放器启动并渲染首句文本', storyStart.text.length > 0 && storyStart.pos === '0', JSON.stringify(storyStart));
    await cdp.shot('06-story-start.png');

    // 7. Advance to the next line, then jump to the Live2D line (index 28).
    await cdp.eval(`(() => { const btn = document.querySelectorAll('.sen-story-controls .secondary-button')[1]; btn.click(); })()`);
    await sleep(700);
    const afterNext = await cdp.eval(`(() => { const root = document.querySelector('.sen-reader-root'); return { pos: root.dataset.position, order: root.dataset.order, text: document.querySelector('.sen-text').textContent.slice(0, 30) }; })()`);
    await cdp.waitFor(`(() => { const bg = document.querySelector('.sen-bg-img'); return bg && !bg.hidden && bg.complete && bg.naturalWidth > 100; })()`, 30000, 'story bg loaded');
    record('剧情“下一句”按钮推进并加载背景', afterNext.pos !== '0' && afterNext.text.length > 0, JSON.stringify(afterNext));

    // Open story-1 via main gallery's story list? story-1 is 140006, already open. Need jump to L2D line index 28 via keyboard/next loops.
    // Use repeated next clicks to reach index 28 (0-based) where open_h_01 Live2D appears.
    await cdp.eval(`(() => {
      const p = document.querySelector('.sen-reader-root');
      // click next until position >= 28
      const nextBtn = document.querySelectorAll('.sen-story-controls .secondary-button')[1];
      for (let i = 0; i < 40; i++) {
        if (Number(p.dataset.position) >= 28) break;
        nextBtn.click();
      }
    })()`);
    await sleep(1200);
    await cdp.waitFor(`document.querySelector('.sen-l2d-layer.visible canvas') && document.querySelector('.sen-reader-root').dataset.live2d === 'open_h_01'`, 120000, 'story l2d loaded');
    await sleep(1200);
    const l2dInfo = await cdp.eval(`(() => {
      const root = document.querySelector('.sen-reader-root');
      const layer = document.querySelector('.sen-l2d-layer');
      return { pos: root.dataset.position, live2d: root.dataset.live2d, canvas: !!layer.querySelector('canvas'), visible: layer.classList.contains('visible'), text: document.querySelector('.sen-text').textContent.slice(0, 30) };
    })()`);
    record('剧情 Live2D 场景切换并渲染（open_h_01）', l2dInfo.live2d === 'open_h_01' && l2dInfo.canvas && l2dInfo.visible, JSON.stringify(l2dInfo));
    await cdp.shot('07-story-l2d.png');

    // Backlog overlay
    await cdp.eval(`document.querySelector('.sen-btn-log').click()`);
    await cdp.waitFor(`!document.querySelector('.sen-backlog-overlay').hidden && document.querySelectorAll('.sen-backlog-row').length > 2`, 10000, 'backlog');
    await cdp.shot('08-story-backlog.png');
    await cdp.eval(`document.querySelector('.sen-backlog-head .secondary-button').click()`);
    await sleep(300);

    // Close story dialog
    await cdp.eval(`document.querySelector('#story-dialog')?.close()`);
    await cdp.waitFor(`!document.getElementById('story-dialog').open`, 10000, 'story closed');

    // 8. Main gallery video preview
    await cdp.eval(`location.hash = '#characters/main/presentation'`);
    await cdp.waitFor(`!document.getElementById('character-page').hidden && document.getElementById('role-title').textContent.includes('剧情与画廊')`, 20000, 'main page');
    await sleep(700);
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(600);
    await cdp.waitFor(`(() => { const v = document.querySelector('#inline-motion-stage video'); return v && v.readyState >= 2 && v.videoWidth > 100; })()`, 60000, 'inline video ready');
    await sleep(800);
    const vInfo = await cdp.eval(`(() => { const v = document.querySelector('#inline-motion-stage video'); return { w: v.videoWidth, h: v.videoHeight, paused: v.paused }; })()`);
    record('画廊动态影像视频内联预览成功', vInfo.w > 100, JSON.stringify(vInfo));
    await cdp.shot('09-gallery-video.png');

    // 9. API status
    const status = await (await fetch(`${BASE}/games/senmetsu_kikor/api/status`)).json();
    record('服务端资源状态为 ready（404/404）', status.state === 'ready' && status.targets === 404 && status.failed === 0, JSON.stringify({ state: status.state, targets: status.targets, failed: status.failed }));

    record('无 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3).join(' | '));
    record('无 console.error', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 3).join(' | '));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { chrome.kill(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

run().catch(error => { console.error(error); process.exitCode = 1; });
