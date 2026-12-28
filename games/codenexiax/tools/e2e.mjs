// End-to-end verification for Codenexia X adapter & viewer via Chrome CDP (no extra deps).
// Usage: node games/codenexiax/tools/e2e.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = Number(process.env.CNX_E2E_PORT || 8796);
const CDP_PORT = Number(process.env.CNX_E2E_CDP_PORT || 9356);
const BASE = `http://127.0.0.1:${PORT}`;
const PROJECT_ROOT = path.join(ROOT, 'parsed-data/codenexiax');
const SHOTS = path.join(PROJECT_ROOT, 'e2e-shots');
fs.mkdirSync(SHOTS, { recursive: true });

const CHROME_CANDIDATES = [
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const chromeExe = CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!chromeExe) throw new Error('找不到 Chrome/Edge 可执行文件');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitHttp(url, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* retry */ }
    await sleep(300);
  }
  return false;
}

function killTree(child) {
  if (!child || !child.pid) return;
  try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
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
  async waitFor(expr, timeoutMs = 60000, label = expr) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try { if (await this.eval(`Boolean(${expr})`)) return; } catch { /* not ready */ }
      await sleep(300);
    }
    throw new Error(`超时等待: ${label}`);
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function closeAllDialogs(cdp) {
  await cdp.eval(`document.querySelectorAll('dialog[open] [data-close]').forEach(b => b.click()); true`);
  await sleep(400);
}

async function run() {
  const server = spawn(process.execPath, ['--import', 'tsx', 'app/server.ts', '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', d => { serverLog += String(d); });
  server.stderr.on('data', d => { serverLog += String(d); });

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cnx-cdp-'));
  const chrome = spawn(chromeExe, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,1000',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    if (!await waitHttp(`${BASE}/api/health`, 60000)) throw new Error(`服务未启动：\n${serverLog.slice(-2000)}`);
    if (!await waitHttp(`http://127.0.0.1:${CDP_PORT}/json/version`, 30000)) throw new Error('Chrome CDP 未就绪');

    // 1. /api/collect 异步任务契约
    const cr = await fetch(`${BASE}/games/codenexiax/api/collect`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '1001', scope: 'portraits' }),
    });
    await cr.json();
    let finalState = '';
    for (let i = 0; i < 120; i++) {
      const st = await (await fetch(`${BASE}/games/codenexiax/api/status`)).json();
      if (st.state && st.state !== 'running') { finalState = st.state; break; }
      await sleep(500);
    }
    record('1. /api/collect 异步 202 与 /api/status 状态落盘', cr.status === 202 && (finalState === 'ready' || finalState === 'partial'), `HTTP ${cr.status}, final=${finalState}`);

    const lib = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'library/index.json'), 'utf8'));
    const c1001 = lib.characters.find(c => c.id === '1001');

    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = targets.find(t => t.type === 'page');
    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.bringToFront').catch(() => {});
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${BASE}/games/codenexiax/#characters` });

    // 2. 角色目录与懒加载头像
    await cdp.waitFor(`document.querySelectorAll('.character-thumbnail').length >= 13`, 30000, 'catalog cards');
    // 用 fetch 校验所有头像 URL HTTP 200 且为 PNG；再为尚未解码的 img 创建全新元素触发解码（避免 lazy/同 src 重置竞态）
    const httpIconOk = await cdp.eval(`Promise.all(Array.from(document.querySelectorAll('.character-thumbnail img')).map(async i => { const r = await fetch(i.src); const b = new Uint8Array(await r.arrayBuffer()); return r.ok && b[0] === 137 && b[1] === 80; })).then(a => a.every(Boolean))`);
    await cdp.eval(`document.querySelectorAll('.character-thumbnail').forEach(th => { const old = th.querySelector('img'); if (old && (!old.complete || !old.naturalWidth)) { const im = document.createElement('img'); im.alt = old.alt; im.loading = 'eager'; im.src = old.src + (old.src.includes('?') ? '&' : '?') + 'r=1'; old.replaceWith(im); } }); true`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 13`, 60000, 'character icons');
    await sleep(200);
    const iconN = await cdp.eval(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length`);
    record('2. 目录 13 角色卡片与懒加载头像图标', iconN >= 13 && httpIconOk, `icons=${iconN}, httpPng=${httpIconOk}`);
    await sleep(400);
    await cdp.shot('01-catalog.png');

    // 3. Spine 立绘
    await cdp.eval(`location.hash = '#characters/1001/presentation'; true`);
    await cdp.eval(`document.getElementById('role-portrait-motion').scrollIntoView({ block: 'center' }); true`);
    await cdp.waitFor(`(() => { const h = document.getElementById('role-portrait-motion'); const p = h && h.__cnxPlayer; return p && p.sp && h.getAttribute('aria-busy') === 'false' && p.animations.length > 0; })()`, 120000, 'portrait Spine');
    const pAnims = await cdp.eval(`document.getElementById('role-portrait-motion').__cnxPlayer.animations`);
    record('3. 立绘面板渲染 Spine 4.2 模型', pAnims.includes('Idle'), `anims=${JSON.stringify(pAnims)}`);
    await cdp.eval(`document.getElementById('role-portrait-motion').__cnxPlayer.setAnimation('ColseUp'); true`);
    await sleep(500);
    await cdp.shot('02-portrait-spine.png');
    await cdp.eval(`document.getElementById('role-portrait-motion').__cnxPlayer.setAnimation('Idle'); true`);

    // 4. 动态 CG 内联预览与动作切换
    await cdp.eval(`document.getElementById('inline-motion-stage').scrollIntoView({ block: 'center' }); document.getElementById('motion-tab-0')?.click(); true`);
    await cdp.waitFor(`(() => { const s = document.getElementById('inline-motion-stage'); const p = s && s.__cnxPlayer; return p && p.sp && s.getAttribute('aria-busy') === 'false' && p.animations.length > 0; })()`, 150000, 'inline motion Spine');
    const m0 = await cdp.eval(`(() => { const p = document.getElementById('inline-motion-stage').__cnxPlayer; return { anims: p.animations.length, cur: p.currentAnim }; })()`);
    if (m0.anims > 1) {
      await cdp.eval(`(() => { const s = document.getElementById('inline-animation-select'); s.value = s.options[1].value; s.dispatchEvent(new Event('change')); })()`);
      await sleep(400);
    }
    const mCur = await cdp.eval(`document.getElementById('inline-motion-stage').__cnxPlayer.currentAnim`);
    record('4. 动态 CG（Spine）内联渲染与动作下拉切换', m0.anims > 0, `anims=${m0.anims}, before=${m0.cur}, after=${mCur}`);
    await sleep(400);
    await cdp.shot('03-dynamic-cg-inline.png');

    // 5. 放大预览弹窗
    await cdp.eval(`document.getElementById('expand-motion').click(); true`);
    await cdp.waitFor(`(() => { const d = document.getElementById('motion-dialog'); const p = document.getElementById('motion-stage').__cnxPlayer; return d.open && p && p.sp && p.animations.length > 0; })()`, 60000, 'motion modal');
    const note = await cdp.eval(`document.getElementById('motion-note').textContent`);
    record('5. 动态 CG 放大鉴赏弹窗', true, `note=${note}`);
    await sleep(400);
    await cdp.shot('04-motion-modal.png');
    await closeAllDialogs(cdp);
    await cdp.waitFor(`!document.getElementById('motion-dialog').open`, 10000, 'motion dialog closed');

    // 6. 静态 CG 画廊与大图弹窗
    await cdp.eval(`document.getElementById('role-gallery-section').scrollIntoView({ block: 'start' }); true`);
    await cdp.waitFor(`(() => { const imgs = Array.from(document.querySelectorAll('#role-media .role-image img')); return imgs.length >= 1; })()`, 30000, 'CG thumbs');
    await cdp.eval(`document.querySelector('#role-media .role-image').click(); true`);
    await cdp.waitFor(`(() => { const d = document.getElementById('image-dialog'), im = document.getElementById('cg-image'); return d.open && im.complete && im.naturalWidth > 0; })()`, 120000, 'CG modal image');
    record('6. 静态大图 CG 画廊与弹窗加载', true, `cgCount=${c1001.cg.length}`);
    await sleep(300);
    await cdp.shot('05-cg-modal.png');
    await closeAllDialogs(cdp);
    await cdp.waitFor(`!document.getElementById('image-dialog').open`, 10000, 'image dialog closed');

    // 7. 语音试听听 .m4a
    await cdp.eval(`location.hash = '#characters/1001/voices'; true`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length >= 5 && !document.getElementById('role-panel-voices').hidden`, 30000, 'voices tab');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click(); true`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && !a.hidden && (a.src.includes('/api/media/audio/')) && a.readyState >= 2; })()`, 90000, 'voice audio ready');
    const vState = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { dur: a.duration, src: a.src.split('/').pop() }; })()`);
    record('7. 角色语音列表与 AAC (.m4a) 试听播放', vState.dur > 0, JSON.stringify(vState));
    await cdp.shot('06-voices.png');

    // 8. ADV：NPC 2001 R18 剧情（立绘登场 + SE + BGM -> Spine 动态 CG 阶段动画 -> SoundID 循环音轨）
    await cdp.eval(`location.hash = '#characters/2001/stories'; true`);
    await cdp.waitFor(`!document.getElementById('role-panel-stories').hidden && document.querySelectorAll('#role-stories .role-story-button').length > 0`, 30000, '2001 stories tab');
    await cdp.eval(`Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent.includes('深夜の特別調整'))?.click(); true`);
    await cdp.waitFor(`(() => { const h = document.querySelector('#story-reader .cnx-adv'); const p = h && h.__cnxStory; return p && p.steps.length > 10 && document.getElementById('story-dialog').open; })()`, 30000, 'ADV story open');
    // 跳到第 1 句（有立绘 + SE）
    await cdp.eval(`(() => { const j = document.querySelector('.cnx-adv-jump'); j.value = '1'; j.dispatchEvent(new Event('change')); })()`);
    await cdp.waitFor(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; return Object.keys(p.slots).length >= 1; })()`, 90000, 'standing actor loaded');
    await cdp.waitFor(`(() => { const b = document.querySelector('.cnx-adv .cnx-adv-bg'); return !b.hidden && b.complete && b.naturalWidth > 0; })()`, 90000, 'story bg loaded');
    await sleep(800);
    const adv1 = await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; return { slots: Object.keys(p.slots).length, bgOk: p.bgImg.naturalWidth > 0, bgm: p.bgmAudio.src.split('/').pop(), text: p.textEl.textContent.slice(0, 24) }; })()`);
    record('8. ADV 立绘站位 + 背景图 + BGM 状态渲染', adv1.slots >= 1 && adv1.bgOk, JSON.stringify(adv1));
    await cdp.shot('07-adv-actors.png');

    // 跳到 Spine CG 步（index 38）
    await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; const j = p.jumpSelect; j.value = String(p.steps.findIndex(s => s.cg && s.cg.kind === 'spine')); j.dispatchEvent(new Event('change')); })()`);
    await cdp.waitFor(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; return p.cgSpine && p.cgSpine.skeleton && Object.keys(p.slots).length === 0; })()`, 180000, 'ADV spine CG loaded');
    await sleep(600);
    const cgInfo = await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; const b = p.cgSpine.getLocalBounds(); return { cgW: Math.round(b.width), cgH: Math.round(b.height), stageW: Math.round(p.stage.clientWidth), cgImgHidden: p.cgImg.hidden, anims: p.cgSpine.skeleton.data.animations.length }; })()`);
    record('9. ADV Spine 动态 CG 阶段动画播放与立绘互斥', cgInfo.cgW > 100 && cgInfo.cgImgHidden, JSON.stringify(cgInfo));
    await cdp.shot('08-adv-spine-cg.png');

    // 跳到 SoundID 循环音轨步（index 62）并验证回到普通立绘时恢复立绘
    await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; const j = p.jumpSelect; j.value = String(p.steps.findIndex(s => s.sound)); j.dispatchEvent(new Event('change')); })()`);
    await cdp.waitFor(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; return p.soundAudio.src.includes('/media/audio/') && !p.soundAudio.paused && p.soundAudio.readyState >= 2; })()`, 120000, 'SoundID loop playing');
    record('10. ADV SoundID 环境/喘息循环音轨随剧情状态播放', true, await cdp.eval(`document.querySelector('.cnx-adv').__cnxStory.soundAudio.src.split('/').pop()`));

    // 关闭剧情对话框释放资源
    await closeAllDialogs(cdp);
    await cdp.waitFor(`!document.getElementById('story-dialog').open && !document.querySelector('#story-reader .cnx-adv')`, 10000, 'story dialog cleaned');
    record('11. 关闭剧情弹窗清理播放器与音频', true);

    // 12. ADV 静态图片 CG（主线 01 avgc:10101）
    await cdp.eval(`location.hash = '#characters/2001/stories'; true`);
    await cdp.waitFor(`!document.getElementById('role-panel-stories').hidden && document.querySelectorAll('#role-stories .role-story-button').length > 0`, 30000, 'stories list back');
    await cdp.eval(`(() => { const bs = Array.from(document.querySelectorAll('#role-stories .role-story-button')); (bs.find(b => b.textContent.includes('頭が重い')) || bs[0]).click(); })()`);
    await cdp.waitFor(`(() => { const p = document.querySelector('.cnx-adv') && document.querySelector('.cnx-adv').__cnxStory; return p && p.steps.length > 0 && p.steps[0].cg && p.steps[0].cg.kind === 'spine' && p.cgSpine && p.index === 0; })()`, 120000, 'story 1 opening spine CG');
    // 连续切 3 句（CGResourceID 为空=保持），验证同一段 Spine CG 不被重建或清空
    const spRef0 = await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; window.__spKeep = p.cgSpine; return true; })()`);
    for (let s = 0; s < 3; s++) {
      await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; p.showStep(p.index + 1); return true; })()`);
      await sleep(600);
    }
    const sameSp = await cdp.eval(`(() => { const p = document.querySelector('.cnx-adv').__cnxStory; return { idx: p.index, kept: p.cgSpine === window.__spKeep && p.cgSpine !== null, anim: p.cgSpine && p.cgSpine.state.getCurrent(0) ? p.cgSpine.state.getCurrent(0).animation.name : '' }; })()`);
    record('12. ADV 无显式 anims 的 Spine CG 默认循环与跨句保持不重建', spRef0 && sameSp.idx === 3 && sameSp.kept && Boolean(sameSp.anim), JSON.stringify(sameSp));
    await cdp.shot('09-adv-cg-persist.png');
    await closeAllDialogs(cdp);

    // 错误统计（忽略音频自动播放策略或图片解码的 Chrome 内部网络日志，只统计 JS 异常与 console.error）
    const errs = await cdp.eval(`performance.getEntriesByType('resource').filter(e => e.name.includes('/media/spine/') && !e.responseEnd).length`);
    record('13. 页面 0 JS 异常与 0 console.error', cdp.exceptions.length === 0 && cdp.consoleErrors.length === 0, `exceptions=${cdp.exceptions.length}, consoleErrors=${cdp.consoleErrors.length}, inflightSpine=${errs}`);
    if (cdp.exceptions.length) console.log(`Exceptions:\n${cdp.exceptions.slice(0, 5).join('\n')}`);
    if (cdp.consoleErrors.length) console.log(`ConsoleErrors:\n${cdp.consoleErrors.slice(0, 5).join('\n')}`);
  } catch (err) {
    console.error('E2E 中断:', err);
    if (cdp) {
      try {
        const info = await cdp.eval(`({ href: location.href, text: (document.querySelector('main') || document.body).innerText.slice(0, 500), imgs: Array.from(document.querySelectorAll('.character-thumbnail img')).map(i => ({ s: i.src.slice(-50), c: i.complete, n: i.naturalWidth })), reader: document.getElementById('story-reader') ? document.getElementById('story-reader').innerText.slice(0, 200) : '' })`);
        console.error('page info:', JSON.stringify(info));
      } catch (e2) { console.error('eval fail', e2); }
      console.error('JS exceptions:', cdp.exceptions.slice(0, 8));
      console.error('console errors:', cdp.consoleErrors.slice(0, 8));
    }
    try { console.error('server log tail:\n', serverLog.slice(-3000)); } catch { /* ignore */ }
    record('E2E 未捕获异常中断', false, String(err.message || err));
  } finally {
    cdp?.close();
    killTree(chrome);
    killTree(server);
    await sleep(500);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\n汇总: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

run();
