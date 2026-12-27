// CDP end-to-end test for the kamipuri_r adapter and viewer (uses isolated dataRoot + Chrome profile).
// Usage: node --import tsx games/kamipuri_r/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'kamipuri_r-e2e-shots');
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
  async waitFor(expr, timeoutMs = 45000, label = expr) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try { if (await this.eval(`Boolean(${expr})`)) return; } catch { /* not ready */ }
      await sleep(250);
    }
    throw new Error(`超时等待: ${label}`);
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
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kamipuri-e2e-data-'));
  const projDir = path.join(dataRoot, 'kamipuri_r');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({ version: 1, id: 'kamipuri_r', adapter: 'kamipuri_r', name: '神刀戦姫R' }));

  const server = createServer({ dataRoot });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kamipuri-cdp-'));
  const chrome = spawn(chromeExe, [
    '--remote-debugging-port=0', `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,1000',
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

    const BASE_JS = JSON.stringify(BASE);

    // 1. Catalog
    await cdp.send('Page.navigate', { url: `${BASE}/games/kamipuri_r/#characters` });
    await cdp.waitFor(`document.querySelectorAll('.character-open[data-character-id]').length >= 38`, 60000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 5`, 45000, 'self-healed catalog icons');
    const cardStats = await cdp.eval(`({ cards: document.querySelectorAll('.character-open[data-character-id]').length, icons: Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length })`);
    record('目录展示 36+ 角色卡片且头像自愈加载', cardStats.cards >= 38 && cardStats.icons >= 5, JSON.stringify(cardStats));
    await cdp.shot('01-catalog.png');

    // 2. Portrait composite + form switching
    await cdp.eval(`location.hash = '#characters/c-riine-sr/presentation'`);
    await cdp.waitFor(`!document.getElementById('role-art').hidden && document.getElementById('role-art').complete && document.getElementById('role-art').naturalWidth > 100`, 60000, 'portrait 1');
    const p1 = await cdp.eval(`({ src: document.getElementById('role-art').src, w: document.getElementById('role-art').naturalWidth, forms: document.querySelectorAll('#portrait-forms button').length, url: ${BASE_JS} })`);
    record('立绘自动合成与本地缓存显示', p1.w > 100 && p1.forms >= 6, JSON.stringify({ w: p1.w, forms: p1.forms }));
    await cdp.shot('02-portrait.png');

    await cdp.eval(`document.querySelectorAll('#portrait-forms button')[2].click()`);
    await cdp.waitFor(`document.getElementById('role-art').complete && document.getElementById('role-art').naturalWidth > 100 && document.getElementById('role-art').src !== ${JSON.stringify(p1.src)}`, 45000, 'portrait 3');
    record('切换立绘差分按钮成功', true);

    // 3. Inline motion (MP4) preview and animation switch
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(500);
    await cdp.eval(`document.getElementById('motion-tab-0').click()`);
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await cdp.waitFor(`(() => { const v = document.querySelector('#inline-motion-stage video.kp-motion-video'); return v && v.readyState >= 2 && v.videoWidth > 100; })()`, 60000, 'inline video ready');
    await sleep(800);
    const mv = await cdp.eval(`(() => { const v = document.querySelector('#inline-motion-stage video.kp-motion-video'); return { cur: v.currentTime, w: v.videoWidth, h: v.videoHeight, opts: Array.from(document.getElementById('inline-animation-select').options).map(o => o.value) }; })()`);
    record('动态 CG 视频内联预览播放与动作列表', mv.w > 100 && mv.opts.length >= 2, JSON.stringify(mv));
    await cdp.shot('03-motion-preview.png');

    const targetOpt = mv.opts.includes('2_loop') ? '2_loop' : mv.opts[1];
    await cdp.eval(`(() => { const s = document.getElementById('inline-animation-select'); s.value = ${JSON.stringify(targetOpt)}; s.dispatchEvent(new Event('change')); })()`);
    await cdp.waitFor(`(() => { const v = document.querySelector('#inline-motion-stage video.kp-motion-video'); return v && v.readyState >= 2 && v.loop; })()`, 45000, 'loop video after animation switch');
    await cdp.shot('04-motion-loop.png');
    record('动作下拉框切换到 loop 视频', true, `animation=${targetOpt}`);

    // Expand motion dialog
    await cdp.eval(`document.getElementById('expand-motion').click()`);
    await cdp.waitFor(`document.getElementById('motion-dialog').open && (() => { const v = document.querySelector('#motion-stage video.kp-motion-video'); return v && v.readyState >= 2; })()`, 45000, 'expand motion dialog video');
    record('放大动态鉴赏弹窗视频播放', true);
    await closeDialog(cdp, 'motion-dialog');

    // 4. Static CG gallery (self-heal downloads on demand)
    await cdp.eval(`document.getElementById('role-gallery-section').scrollIntoView({ block: 'center' })`);
    await cdp.waitFor(`(() => { const imgs = Array.from(document.querySelectorAll('#role-media .role-image img')); return imgs.length >= 1 && imgs.slice(0, 3).every(i => i.complete && i.naturalWidth > 100); })()`, 90000, 'gallery images loaded');
    const cgCount = await cdp.eval(`document.querySelectorAll('#role-media .role-image img').length`);
    record('静态 CG 画廊按需加载成功', cgCount >= 1, `cg=${cgCount}`);
    await cdp.eval(`document.querySelector('#role-media .role-image').click()`);
    await cdp.waitFor(`document.getElementById('image-dialog').open && document.getElementById('cg-image').complete && document.getElementById('cg-image').naturalWidth > 100`, 45000, 'cg dialog image');
    await cdp.shot('05-cg-dialog.png');
    record('静态 CG 大图弹窗正常显示', true);
    await closeDialog(cdp, 'image-dialog');

    // 5. Voices tab playback
    await cdp.eval(`location.hash = '#characters/c-riine-sr/voices'`);
    await cdp.waitFor(`document.querySelectorAll('.voice-choice').length >= 20`, 30000, 'voice buttons');
    await cdp.eval(`document.querySelector('.voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a.src.includes('media/audio/') && (a.currentTime > 0 || a.readyState >= 2); })()`, 45000, 'voice playing');
    record('角色语音点击播放（含自动下载缓存）', true);
    await cdp.shot('06-voices.png');
    await cdp.eval(`document.getElementById('role-voice-player').pause()`);

    // 6. R18 H1 story playback
    await cdp.eval(`location.hash = '#characters/c-riine-sr/stories'`);
    await cdp.waitFor(`document.querySelectorAll('.role-story-button').length >= 6`, 30000, 'character stories');
    await cdp.eval(`(() => {
      const filters = Array.from(document.querySelectorAll('.story-filter'));
      const hBtn = filters.find(b => b.textContent.includes('H场景'));
      if (hBtn) hBtn.click();
      const stories = Array.from(document.querySelectorAll('.role-story-button'));
      const r18 = stories.find(b => b.textContent.includes('R18')) || stories[0];
      r18.click();
    })()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && !!document.querySelector('#kamipuri-reader .kp-text') && !!document.querySelector('#kamipuri-reader .kp-stage')`, 30000, 'story reader ready');
    await cdp.waitFor(`Array.from(document.querySelectorAll('#kamipuri-reader .kp-figure, #kamipuri-reader .kp-bg')).some(i => i.src && i.complete && i.naturalWidth > 100) || document.querySelector('#kamipuri-reader .kp-video')?.readyState >= 2`, 60000, 'story visual');
    // Advance a few lines to reach richer CG/figure state
    for (let i = 0; i < 4; i++) { await cdp.eval(`document.querySelector('#kamipuri-reader .kp-text-panel').click()`); await sleep(350); }
    await sleep(800);
    const stInfo = await cdp.eval(`({ title: document.getElementById('story-title').textContent, text: document.querySelector('#kamipuri-reader .kp-text').textContent.slice(0, 40), figs: document.querySelectorAll('#kamipuri-reader .kp-figure').length, video: !!document.querySelector('#kamipuri-reader .kp-video[src]') })`);
    record('R18 剧本内置加载、立绘/视频演出与推进', stInfo.text.length > 0 && (stInfo.figs > 0 || stInfo.video), JSON.stringify(stInfo));
    await cdp.shot('07-story-r18.png');
    await closeDialog(cdp, 'story-dialog');
    try {
      await cdp.waitFor(`document.getElementById('story-reader').children.length === 0`, 10000, 'story reader cleared after close');
    } catch (err) {
      const info = await cdp.eval(`({ open: document.getElementById('story-dialog').open, title: document.getElementById('story-title').textContent, hash: location.hash, inner: document.getElementById('story-reader').innerHTML.slice(0, 500) })`);
      throw new Error(`${err.message} ${JSON.stringify(info)} exc=${JSON.stringify(cdp.exceptions.slice(0, 3))}`);
    }

    // 7. Branch choice navigation from main07_04 to BAD END
    await cdp.eval(`location.hash = '#characters/main/stories'`);
    await cdp.waitFor(`document.querySelectorAll('.role-story-button').length >= 70`, 30000, 'main stories');
    await cdp.eval(`Array.from(document.querySelectorAll('.role-story-button')).find(b => b.textContent.includes('第7话')).click()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.querySelector('#kamipuri-reader .kp-story-jump')`, 30000, 'branch story open');
    await cdp.eval(`(() => { const s = document.querySelector('.kp-story-jump'); s.value = 'stories/main07-main07-04.json'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(800);
    await cdp.eval(`(() => { for (let i = 0; i < 900 && !document.querySelector('#kamipuri-reader .kp-choice'); i++) document.querySelector('#kamipuri-reader .kp-text-panel').click(); })()`);
    await cdp.waitFor(`document.querySelectorAll('#kamipuri-reader .kp-choice').length >= 2`, 30000, 'choice buttons');
    await cdp.eval(`Array.from(document.querySelectorAll('#kamipuri-reader .kp-choice')).find(b => (b.dataset.choiceTarget || '').includes('BAD_END')).click()`);
    await cdp.waitFor(`document.getElementById('story-title').textContent.includes('BAD END') && !!document.querySelector('#kamipuri-reader .kp-text')`, 30000, 'BAD END branch loaded');
    record('分歧选项跳转至未解锁 BAD END 剧本', true, await cdp.eval(`document.getElementById('story-title').textContent`));
    await cdp.shot('08-branch-bad-end.png');
    await closeDialog(cdp, 'story-dialog');
    try {
      await cdp.waitFor(`document.getElementById('story-reader').children.length === 0`, 10000, 'story reader cleared 2');
    } catch (err) {
      const info = await cdp.eval(`({ open: document.getElementById('story-dialog').open, title: document.getElementById('story-title').textContent, inner: document.getElementById('story-reader').innerHTML.slice(0, 500) })`);
      throw new Error(`${err.message} ${JSON.stringify(info)} exc=${JSON.stringify(cdp.exceptions.slice(0, 3))}`);
    }

    // 8. Batch collect portraits via background API
    const collectRes = await cdp.eval(`fetch('/games/kamipuri_r/api/collect', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ id: 'c-riine-sr', scope: 'portraits' }) }).then(r => r.json().then(j => ({ status: r.status, j })))`);
    record('后台 collect 接口返回 202', collectRes.status === 202, JSON.stringify({ status: collectRes.status, err: collectRes.j?.error }));
    let finalStatus = null;
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      finalStatus = await cdp.eval(`fetch('/games/kamipuri_r/api/status').then(r => r.json())`);
      if (finalStatus.state !== 'running') break;
    }
    record('批量立绘收集完成且无失败', finalStatus && finalStatus.state === 'ready' && finalStatus.failed === 0, JSON.stringify({ state: finalStatus?.state, saved: finalStatus?.saved, failed: finalStatus?.failed }));
    const dlFlags = await cdp.eval(`fetch('/games/kamipuri_r/library/index.json?ts=' + Date.now()).then(r => r.json()).then(idx => { const c = idx.characters.find(x => x.id === 'c-riine-sr'); return c.portraits.filter(p => p.downloaded).length + '/' + c.portraits.length; })`);
    record('收集结果持久化到 index.json downloaded 标记', dlFlags.split('/')[0] === dlFlags.split('/')[1], dlFlags);

    // Check no unexpected JS exceptions
    const fatalErrors = cdp.consoleErrors.filter(msg => !/Failed to load resource|404/i.test(msg));
    record('运行期间无未捕获 JS 异常与 console.error', cdp.exceptions.length === 0 && fatalErrors.length === 0, JSON.stringify({ exceptions: cdp.exceptions.slice(0, 3), errors: fatalErrors.slice(0, 3) }));
  } finally {
    cdp?.close();
    chrome.kill();
    server.close();
    try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const failed = results.filter(r => !r.ok).length;
  console.log(`\nE2E summary: ${results.length - failed}/${results.length} passed`);
  if (failed) process.exit(1);
  process.exit(0);
}

run().catch(err => { console.error('E2E fatal:', err); process.exit(1); });
