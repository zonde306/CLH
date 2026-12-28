// CDP end-to-end test for the fkwr adapter and viewer with visual screenshots.
// Usage: node --import tsx games/fkwr/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'fkwr-e2e-shots');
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
  const { initializeData } = await import(pathToFileURL(path.join(ROOT, 'games/fkwr/src/index.ts')).href);
  const dataRoot = path.join(ROOT, 'parsed-data');
  initializeData(path.join(dataRoot, 'fkwr'));

  const server = createServer({ dataRoot });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'fkwr-cdp-'));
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
    await cdp.send('Page.bringToFront');

    // 1. Catalog cards + icons
    await cdp.send('Page.navigate', { url: `${BASE}/games/fkwr/#characters` });
    await cdp.waitFor(`document.querySelectorAll('.character-open[data-character-id]').length >= 28`, 60000, 'catalog cards');
    await cdp.eval(`document.querySelectorAll('.character-thumbnail img').forEach(img => { img.loading = 'eager'; })`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 24`, 60000, 'icons loaded');
    const cardStats = await cdp.eval(`({
      cards: document.querySelectorAll('.character-open[data-character-id]').length,
      icons: Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length,
      registered: !!window.CharacterVault,
      title: document.title,
    })`);
    record('目录展示 28 张角色卡片且头像解码显示', cardStats.cards >= 28 && cardStats.icons >= 24, JSON.stringify(cardStats));
    await cdp.shot('01-catalog.png');

    // 1b. Discovery dialog ("拉取角色列表")
    await cdp.eval(`document.getElementById('discover-characters').click()`);
    await cdp.waitFor(`document.getElementById('discovery-dialog').open`, 10000, 'discovery dialog');
    const discInfo = await cdp.eval(`({ title: document.getElementById('discovery-title').textContent, hint: document.getElementById('discovery-hint').textContent, idsHidden: document.getElementById('discovery-ids-field').hidden, submit: document.getElementById('discovery-submit').textContent, game: document.getElementById('discovery-game').textContent })`);
    record('角色列表更新弹窗可用（无需求编号）', discInfo.title === '拉取角色列表' && discInfo.hint.length > 10 && discInfo.idsHidden === true && discInfo.submit.length > 0, JSON.stringify(discInfo));
    await cdp.shot('01b-discovery-dialog.png');
    await cdp.eval(`document.getElementById('discovery-dialog').close()`);
    await sleep(200);

    // 2. DragonBones portrait on the role page
    await cdp.eval(`document.querySelector('.character-open[data-character-id="1"]').click()`);
    await cdp.waitFor(`location.hash === '#characters/1/presentation' && !document.getElementById('character-page').hidden`, 20000, 'role page');
    await cdp.waitFor(`(() => { const p = document.getElementById('role-portrait-motion').__fkwPlayer; return p && p.disp && p.statusEl.hidden && document.querySelector('#role-portrait-motion canvas'); })()`, 120000, 'portrait dragonbones loaded');
    await sleep(1200);
    const pInfo = await cdp.eval(`(() => {
      const p = document.getElementById('role-portrait-motion').__fkwPlayer;
      const gl = p?.app?.renderer?.gl, w = p?.app?.renderer?.width || 0, h = p?.app?.renderer?.height || 0;
      let painted = 0;
      if (gl && w && h) { const buf = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); for (let i = 3; i < buf.length; i += 4) if (buf[i] > 0) painted++; }
      return { disp: !!p?.disp, anim: p?.currentAnim, anims: p?.animations?.length, canvas: !!document.querySelector('#role-portrait-motion canvas'), painted, status: document.getElementById('portrait-status').textContent };
    })()`);
    record('角色页 DragonBones 动态立绘加载并渲染', pInfo.disp && pInfo.anims >= 4 && pInfo.canvas && pInfo.painted > 20000, JSON.stringify(pInfo));
    await cdp.shot('02-portrait-dragonbones.png');

    // 3. Static avatar portrait phase
    await cdp.eval(`document.getElementById('portrait-form-avatar').click()`);
    await cdp.waitFor(`(() => { const img = document.getElementById('role-art'); return img && !img.hidden && img.complete && img.naturalWidth >= 600; })()`, 30000, 'avatar portrait loaded');
    const aInfo = await cdp.eval(`(() => { const img = document.getElementById('role-art'); return { w: img.naturalWidth, h: img.naturalHeight, src: img.src.split('/').slice(-2).join('/'), phase: document.getElementById('portrait-forms').dataset.phase }; })()`);
    record('角色页切换静态头像立绘显示', aInfo.w >= 600 && aInfo.phase === 'avatar', JSON.stringify(aInfo));
    await cdp.shot('03-portrait-avatar.png');

    // 4. Inline DragonBones motion preview + animation switch
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(700);
    await cdp.waitFor(`(() => { const p = document.getElementById('inline-motion-stage').__fkwPlayer; return p && p.disp && p.statusEl.hidden; })()`, 120000, 'inline dragonbones loaded');
    await sleep(700);
    await cdp.eval(`(() => { const sel = document.getElementById('inline-animation-select'); sel.value = 'speak1'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await cdp.waitFor(`document.getElementById('inline-motion-stage').__fkwPlayer?.currentAnim === 'speak1'`, 15000, 'animation switched to speak1');
    await sleep(1200);
    const mInfo = await cdp.eval(`(() => {
      const p = document.getElementById('inline-motion-stage').__fkwPlayer; const sel = document.getElementById('inline-animation-select');
      const gl = p?.app?.renderer?.gl, w = p?.app?.renderer?.width || 0, h = p?.app?.renderer?.height || 0;
      let painted = 0;
      if (gl && w && h) { const buf = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); for (let i = 3; i < buf.length; i += 4) if (buf[i] > 0) painted++; }
      return { disp: !!p?.disp, anim: p?.currentAnim, anims: p?.animations?.length, options: sel?.options?.length, painted };
    })()`);
    record('角色动态立绘内联预览并切换动作（speak1）', mInfo.disp && mInfo.anim === 'speak1' && mInfo.anims >= 4 && mInfo.painted > 20000, JSON.stringify(mInfo));
    await cdp.shot('04-inline-motion.png');

    // 5. CG gallery + lightbox
    await cdp.eval(`window.scrollTo({ top: 0 }); document.querySelector('#role-media .role-image')?.click()`);
    await cdp.waitFor(`document.getElementById('image-dialog').open && document.getElementById('cg-image').complete && document.getElementById('cg-image').naturalWidth > 200`, 60000, 'CG lightbox');
    const cgInfo = await cdp.eval(`({ w: document.getElementById('cg-image').naturalWidth, h: document.getElementById('cg-image').naturalHeight, count: document.querySelectorAll('#role-media .role-image').length })`);
    record('回想 CG 画廊与弹窗大图显示', cgInfo.w > 200 && cgInfo.count >= 3, JSON.stringify(cgInfo));
    await cdp.shot('05-cg-dialog.png');
    await closeDialog(cdp, 'image-dialog');

    // 6. Voices tab (expression clips)
    await cdp.eval(`location.hash = '#characters/1/voices'`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length > 0`, 20000, 'voice buttons');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && a.src.includes('/media/sound/') && a.readyState >= 2; })()`, 60000, 'voice audio ready');
    const voiceInfo = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { src: a.src.split('/').slice(-3).join('/'), dur: a.duration, count: document.querySelectorAll('#role-voices .voice-choice').length }; })()`);
    record('语音页点击本地表情音效并加载到播放器', voiceInfo.count >= 20 && voiceInfo.dur > 0, JSON.stringify(voiceInfo));
    await cdp.shot('06-voice-tab.png');

    // 7. Story start (bg + figure + text + sound track)
    await cdp.eval(`location.hash = '#characters/1/stories'`);
    await cdp.waitFor(`!document.getElementById('character-page').hidden && location.hash === '#characters/1/stories'`, 20000, 'story tab');
    await cdp.eval(`document.querySelector('#role-stories .role-story-button')?.click()`);
    await cdp.waitFor(`document.getElementById('story-dialog').open && document.querySelector('.fkw-reader-root')`, 20000, 'story dialog');
    await cdp.waitFor(`document.querySelector('.fkw-reader-root')?.dataset.position >= '0' && document.querySelector('.fkw-text')?.textContent.length > 0`, 20000, 'story loaded');
    await cdp.waitFor(`(() => { const bg = document.querySelector('.fkw-bg-img'); const fig = document.querySelector('.fkw-figure-img'); return bg && !bg.hidden && bg.complete && bg.naturalWidth > 100 && fig && !fig.hidden && fig.complete && fig.naturalWidth > 100; })()`, 60000, 'story bg + figure loaded');
    await cdp.waitFor(`(() => { const p = document.querySelector('.fkw-reader-root')?.__fkwStory; return p && p.bgmAudio && p.bgmAudio.src.includes('/media/sound/scene/a1_01.mp3') && p.bgmAudio.readyState >= 2; })()`, 60000, 'story sound ready');
    await sleep(1200);
    const storyStart = await cdp.eval(`(() => {
      const root = document.querySelector('.fkw-reader-root');
      const bg = document.querySelector('.fkw-bg-img');
      const fig = document.querySelector('.fkw-figure-img');
      const p = root.__fkwStory;
      return { pos: root.dataset.position, order: root.dataset.order, speaker: document.querySelector('.fkw-speaker').textContent, text: document.querySelector('.fkw-text').textContent.slice(0, 30), bg: root.dataset.bg, bgLoaded: bg.naturalWidth, figLoaded: fig.naturalWidth, sound: p.currentSound, audioSrc: p.bgmAudio.src.split('/').slice(-2).join('/'), paused: p.bgmAudio.paused, time: p.bgmAudio.currentTime, total: document.querySelector('.fkw-position').textContent };
    })()`);
    record('剧本播放器启动并渲染首句文本/背景/立绘并播放音轨', storyStart.text.length > 0 && storyStart.pos === '0' && storyStart.bgLoaded > 100 && storyStart.figLoaded > 100 && storyStart.audioSrc.includes('a1_01.mp3') && storyStart.paused === false, JSON.stringify(storyStart));
    await cdp.shot('07-story-start.png');

    // 8. Next line via controls
    await cdp.eval(`document.querySelectorAll('.fkw-story-controls .secondary-button')[1].click()`);
    await sleep(800);
    const afterNext = await cdp.eval(`(() => { const root = document.querySelector('.fkw-reader-root'); return { pos: root.dataset.position, order: root.dataset.order, text: document.querySelector('.fkw-text').textContent.slice(0, 30) }; })()`);
    record('剧情“下一句”按钮推进到下一句', afterNext.pos === '1' && afterNext.text.length > 0, JSON.stringify(afterNext));
    await cdp.shot('08-story-next.png');

    // 8b. CG scene row (empty front_res) must hide the figure
    for (let i = 0; i < 12; i++) { await cdp.eval(`document.querySelectorAll('.fkw-story-controls .secondary-button')[1]?.click()`); await sleep(120); }
    await cdp.waitFor(`document.querySelector('.fkw-reader-root')?.dataset.position === '13'`, 10000, 'story reaches CG line');
    await cdp.waitFor(`(() => { const bg = document.querySelector('.fkw-bg-img'); return bg && !bg.hidden && bg.complete && bg.naturalWidth > 100; })()`, 30000, 'CG bg loaded');
    await sleep(400);
    const cgLine = await cdp.eval(`(() => { const root = document.querySelector('.fkw-reader-root'); const fig = document.querySelector('.fkw-figure-img'); const bg = document.querySelector('.fkw-bg-img'); return { pos: root.dataset.position, figure: root.dataset.figure, figHidden: fig.hidden, figSrc: fig.getAttribute('src'), bg: bg.src.split('/').slice(-2).join('/'), bgLoaded: bg.naturalWidth }; })()`);
    record('剧情进入 CG 行时隐藏立绘并显示场景 CG', cgLine.pos === '13' && cgLine.figure === '' && cgLine.figHidden === true && cgLine.figSrc === null && cgLine.bgLoaded > 100, JSON.stringify(cgLine));
    await cdp.shot('08b-story-cg.png');
    await cdp.eval(`document.querySelectorAll('.fkw-story-controls .secondary-button')[1]?.click()`);
    await sleep(300);

    // 9. Backlog overlay
    await cdp.eval(`document.querySelector('.fkw-btn-log').click()`);
    await cdp.waitFor(`!document.querySelector('.fkw-backlog-overlay').hidden && document.querySelectorAll('.fkw-backlog-row').length >= 2`, 10000, 'backlog');
    const logInfo = await cdp.eval(`({ rows: document.querySelectorAll('.fkw-backlog-row').length, current: document.querySelectorAll('.fkw-backlog-row.current').length })`);
    record('剧情回顾弹层显示已读台词', logInfo.rows >= 2 && logInfo.current === 1, JSON.stringify(logInfo));
    await cdp.shot('09-story-backlog.png');
    await cdp.eval(`document.querySelector('.fkw-backlog-head .secondary-button').click()`);
    await sleep(300);

    // 10. Clean mode
    await cdp.eval(`document.querySelector('.fkw-btn-clean').click()`);
    await cdp.waitFor(`document.querySelector('.fkw-reader-root').classList.contains('fkw-clean')`, 5000, 'clean mode');
    await sleep(500);
    await cdp.shot('10-story-clean.png');
    await cdp.eval(`document.querySelector('.fkw-stage').click()`);
    await cdp.waitFor(`!document.querySelector('.fkw-reader-root').classList.contains('fkw-clean')`, 5000, 'clean mode off');

    // Close story dialog
    await cdp.eval(`document.querySelector('#story-dialog')?.close()`);
    await cdp.waitFor(`!document.getElementById('story-dialog').open`, 10000, 'story closed');

    // 11. Heroine without a story (21) still renders static portrait and shows empty-story hint
    await cdp.eval(`location.hash = '#characters/21/presentation'`);
    await cdp.waitFor(`!document.getElementById('character-page').hidden && document.getElementById('role-title').textContent.includes('アマンダ')`, 20000, 'character 21 page');
    await cdp.waitFor(`(() => { const img = document.getElementById('role-art'); return img && !img.hidden && img.complete && img.naturalWidth >= 600; })()`, 30000, 'character 21 avatar');
    await cdp.eval(`location.hash = '#characters/21/stories'`);
    await cdp.waitFor(`!document.getElementById('role-stories-empty').hidden && document.getElementById('role-stories-empty').textContent.includes('暂无收录剧情')`, 10000, 'character 21 empty story hint');
    const extraInfo = await cdp.eval(`(() => { const img = document.getElementById('role-art'); return { title: document.getElementById('role-title').textContent, w: img.naturalWidth, empty: document.getElementById('role-stories-empty').textContent, forms: document.querySelectorAll('#portrait-forms button').length }; })()`);
    record('无回想角色（21 アマンダ）静态立绘正常且显示无剧情提示', extraInfo.w >= 600 && extraInfo.empty.includes('暂无收录剧情'), JSON.stringify(extraInfo));
    await cdp.shot('11-character-21.png');

    // 12. API status
    const status = await (await fetch(`${BASE}/games/fkwr/api/status`)).json();
    record('服务端资源状态为 ready（607/607）', status.state === 'ready' && status.targets === 607 && status.failed === 0, JSON.stringify({ state: status.state, targets: status.targets, failed: status.failed }));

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
