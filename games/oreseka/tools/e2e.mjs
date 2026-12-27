// End-to-end check for the oreseka adapter and viewer using Chrome CDP (no extra deps).
// Usage: node games/oreseka/tools/e2e.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = Number(process.env.ORESEKA_E2E_PORT || 8807);
const CDP_PORT = Number(process.env.ORESEKA_E2E_CDP_PORT || 9337);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, 'parsed-data/oreseka/e2e-shots');
fs.mkdirSync(SHOTS, { recursive: true });

const CHROME_CANDIDATES = [
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const chromeExe = CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!chromeExe) throw new Error('找不到 Chrome/Edge 可执行文件');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitHttp(url, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* retry */ }
    await sleep(250);
  }
  return false;
}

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
  async waitFor(expr, timeoutMs = 30000, label = expr) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try { if (await this.eval(`Boolean(${expr})`)) return; } catch { /* not ready */ }
      await sleep(300);
    }
    throw new Error(`超时等待: ${label}`);
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    const p = path.join(SHOTS, name);
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'));
    console.log('  screenshot ->', p);
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const suffix = detail ? ` — ${detail}` : '';
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${suffix}`);
}

async function run() {
  const server = spawn(process.execPath, ['--import', 'tsx', 'app/server.ts', '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', d => { serverLog += String(d); });
  server.stderr.on('data', d => { serverLog += String(d); });

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'oreseka-cdp-'));
  const chrome = spawn(chromeExe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,1000',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const up = await waitHttp(`${BASE}/api/health`, 60000);
    if (!up) throw new Error(`服务未在预期时间启动：\n${serverLog.slice(-2000)}`);
    if (!await waitHttp(`http://127.0.0.1:${CDP_PORT}/json/version`, 30000)) throw new Error('Chrome CDP 未就绪');

    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = targets.find(t => t.type === 'page');
    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `${BASE}/games/oreseka/#characters` });

    // 1. Catalog
    await cdp.waitFor(`document.querySelectorAll('.character-thumbnail').length >= 30`, 45000, 'catalog cards');
    await sleep(1500);
    const iconOk = await cdp.eval(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length`);
    record('目录展示 30+ 角色与头像加载', iconOk >= 30, `loaded icons=${iconOk}`);
    await cdp.shot('01-catalog.png');

    // 2. Portrait Spine 4.1
    await cdp.eval(`location.hash = '#characters/c01/presentation'`);
    await cdp.waitFor(`document.querySelector('#role-portrait-motion canvas') && document.querySelector('#role-portrait-motion').__oresekaPlayer && document.querySelector('#role-portrait-motion').__oresekaPlayer.sp`, 60000, 'portrait player');
    await sleep(1800);
    const pInfo = await cdp.eval(`(() => { const p = document.querySelector('#role-portrait-motion').__oresekaPlayer; return { anims: p.animations, cur: p.currentAnim, btns: document.querySelectorAll('#or-portrait-anims button').length }; })()`);
    record('动态立绘 Spine 4.1 渲染与动作按钮', pInfo.anims.includes('idle') && pInfo.btns >= 1, JSON.stringify(pInfo));
    await cdp.shot('02-portrait-spine.png');

    await cdp.eval(`document.getElementById('portrait-form-card').click()`);
    await cdp.waitFor(`!document.getElementById('role-art').hidden && document.getElementById('role-art').naturalWidth > 100`, 15000, 'card art');
    record('卡面立绘静态图切换', true);
    await cdp.eval(`document.getElementById('portrait-form-spine').click()`);
    await cdp.waitFor(`document.querySelector('#role-portrait-motion').__oresekaPlayer && document.querySelector('#role-portrait-motion').__oresekaPlayer.sp`, 45000, 'portrait back');

    // 3. Inline R18 motions
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(800);
    await cdp.eval(`document.getElementById('motion-tab-0').click()`);
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await cdp.waitFor(`document.querySelector('#inline-motion-stage').__oresekaPlayer && document.querySelector('#inline-motion-stage').__oresekaPlayer.lastMk === 'r18' && document.querySelector('#inline-motion-stage').__oresekaPlayer.sp`, 90000, 'r18 pose1');
    await sleep(1200);
    const m1 = await cdp.eval(`(() => { const p = document.querySelector('#inline-motion-stage').__oresekaPlayer; return { u: p.lastU, anims: p.animations, cur: p.currentAnim, opts: Array.from(document.getElementById('inline-animation-select').options).map(o => o.value) }; })()`);
    record('R18 动态模型 Pose 1 加载与真实动作列表同步', m1.anims.length >= 2 && m1.opts.includes('normal'), JSON.stringify(m1));
    await cdp.shot('03-r18-pose1-normal.png');

    await cdp.eval(`(() => { const s = document.getElementById('inline-animation-select'); s.value = 'harder'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(1000);
    const curHarder = await cdp.eval(`document.querySelector('#inline-motion-stage').__oresekaPlayer.currentAnim`);
    record('R18 动作切换到 harder', curHarder === 'harder', `currentAnim=${curHarder}`);
    await cdp.shot('04-r18-pose1-harder.png');

    await cdp.eval(`document.getElementById('motion-tab-1').click()`);
    await cdp.waitFor(`(() => { const p = document.querySelector('#inline-motion-stage').__oresekaPlayer; return p && p.lastU && p.lastU.endsWith(':2') && p.sp; })()`, 90000, 'r18 pose2');
    await sleep(1200);
    await cdp.shot('05-r18-pose2.png');
    record('R18 动态模型 Pose 2 切换', true);

    // 4. Static CG gallery
    const cgOk = await cdp.eval(`(() => { const imgs = Array.from(document.querySelectorAll('#role-media .role-image img')); return { n: imgs.length, loaded: imgs.filter(i => i.complete && i.naturalWidth > 0).length }; })()`);
    record('静态卡面与情景 CG 画廊加载', cgOk.n >= 1 && cgOk.loaded === cgOk.n, JSON.stringify(cgOk));

    // 5. Voices section
    await cdp.eval(`location.hash = '#characters/c01/voices'`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length >= 7`, 15000, 'voice buttons');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click()`);
    await sleep(1200);
    const vState = await cdp.eval(`(() => { const a = Array.from(document.querySelectorAll('audio')).find(x => x.src && x.src.includes('.m4a')); return a ? { src: a.src.slice(-40), paused: a.paused, readyState: a.readyState } : null; })()`);
    record('角色语音点击播放 m4a', Boolean(vState && !vState.paused), JSON.stringify(vState));
    await cdp.shot('06-voices.png');

    // 6. Main story
    await cdp.eval(`location.hash = '#characters/main/stories'`);
    await cdp.waitFor(`document.querySelectorAll('#role-stories .role-story-button').length >= 44`, 15000, 'main story list');
    await cdp.eval(`document.querySelector('#role-stories .role-story-button').click()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.querySelector('#oreseka-reader .or-text') && document.querySelector('#oreseka-reader .or-text').textContent.length > 3`, 20000, 'story text');
    await cdp.waitFor(`(() => { const r = document.getElementById('oreseka-reader'); const s = r && r.__oresekaStory; return s && s.rendered.length > 0; })()`, 60000, 'story portrait spine');
    await sleep(1000);
    const stInfo = await cdp.eval(`(() => { const s = document.getElementById('oreseka-reader').__oresekaStory; return { text: s.steps[s.position].text.slice(0, 30), bgLoaded: !s.bgImage.hidden && s.bgImage.complete && s.bgImage.naturalWidth > 0, models: s.rendered.map(r => r.key), curBgm: s.currentBgm }; })()`);
    record('主线剧情播放（日文文本+背景+Spine立绘）', stInfo.bgLoaded && stInfo.models.length > 0, JSON.stringify(stInfo));
    await cdp.shot('07-main-story.png');

    await cdp.eval(`document.getElementById('oreseka-reader').__oresekaStory.next()`);
    await sleep(700);
    const posAfter = await cdp.eval(`document.getElementById('oreseka-reader').__oresekaStory.position`);
    record('主线推进到下一句', posAfter === 1, `position=${posAfter}`);

    await cdp.eval(`Array.from(document.querySelectorAll('#oreseka-reader .or-tool-btn')).find(b => b.textContent === '记录').click()`);
    await cdp.waitFor(`!document.querySelector('#oreseka-reader .or-backlog').hidden`, 5000);
    await sleep(300);
    await cdp.shot('08-main-backlog.png');
    await cdp.eval(`document.getElementById('story-dialog').close()`);
    await cdp.waitFor(`!document.getElementById('story-dialog').open && document.getElementById('story-reader').children.length === 0`, 5000, 'story dialog fully closed');
    await sleep(250);

    // 7. R18 story with moan loop
    await cdp.eval(`location.hash = '#characters/c09/stories'`);
    await sleep(300);
    await cdp.waitFor(`document.querySelectorAll('#role-stories .role-story-button').length >= 1`, 15000, 'c09 story list');
    await cdp.eval(`document.querySelector('#role-stories .role-story-button').click()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.getElementById('oreseka-reader') && document.getElementById('oreseka-reader').__oresekaStory && document.getElementById('oreseka-reader').__oresekaStory.steps.length > 10`, 20000);
    await cdp.eval(`(() => {
      const s = document.getElementById('oreseka-reader').__oresekaStory;
      let idx = s.steps.findIndex(st => st.r18 && st.r18.length > 0);
      for (let i = idx + 1; i < Math.min(s.steps.length, idx + 30); i++) { if (s.steps[i].moan) { idx = i; break; } }
      s.goToRaw(idx, true);
      return idx;
    })()`);
    await cdp.waitFor(`(() => { const s = document.getElementById('oreseka-reader').__oresekaStory; return s.rendered.length > 0 && s.rendered[0].key.startsWith('r18:'); })()`, 90000, 'r18 story model');
    await cdp.waitFor(`(() => { const s = document.getElementById('oreseka-reader').__oresekaStory; return s.moanAudio.src.includes('.m4a'); })()`, 45000, 'moan m4a resolved').catch(() => {});
    await sleep(1200);
    const rInfo = await cdp.eval(`(() => { const s = document.getElementById('oreseka-reader').__oresekaStory; return { title: s.data.title, model: s.rendered[0].key, anim: s.rendered[0].anim, moanSrc: s.moanAudio.src.slice(-40), moanPaused: s.moanAudio.paused, bgm: s.currentBgm.slice(-25) }; })()`);
    record('R18 内置剧情渲染 R18 Spine 与配音/喘息', rInfo.model.startsWith('r18:') && rInfo.moanSrc.includes('.m4a'), JSON.stringify(rInfo));
    await cdp.shot('09-r18-story.png');
    await cdp.eval(`document.getElementById('story-dialog').close()`);

    // 8. Collect API end-to-end on c02 (fresh role triggers Spine exports)
    const rCollect = await fetch(`${BASE}/games/oreseka/api/collect`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'c02', scope: 'all' }),
    });
    const collectInit = await rCollect.json();
    let collectFinal = collectInit;
    if (rCollect.status === 202) {
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        await sleep(1500);
        collectFinal = await (await fetch(`${BASE}/games/oreseka/api/status`)).json();
        if (collectFinal.state !== 'running') break;
      }
    }
    record('POST /api/collect 与状态轮询完整完成', rCollect.status === 202 && collectFinal.state === 'ready', `init=${rCollect.status} final=${collectFinal.state} saved=${collectFinal.saved} failed=${collectFinal.failed} ${JSON.stringify(collectFinal.errors || []).slice(0, 200)}`);

    const unexpectedExceptions = cdp.exceptions.filter(e => !e.includes('ResizeObserver loop'));
    record('浏览器 0 未捕获 JS 异常', unexpectedExceptions.length === 0, unexpectedExceptions.slice(0, 3).join(' | '));
  } catch (err) {
    record('E2E 整体流程', false, err?.stack || String(err));
    if (cdp) {
      try { await cdp.shot('error-state.png'); } catch { /* ignore */ }
      console.log('console errors:', cdp.consoleErrors.slice(-10));
      console.log('exceptions:', cdp.exceptions.slice(-10));
    }
  } finally {
    cdp?.close();
    try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
    try { server.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(500);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const failed = results.filter(r => !r.ok).length;
  console.log(`\nE2E 结果：${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

run();
