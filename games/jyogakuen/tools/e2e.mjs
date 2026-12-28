// CDP end-to-end test for jyogakuen adapter and viewer with visual screenshots.
// Usage: node --import tsx games/jyogakuen/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'jyogakuen-e2e-shots');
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

async function closeStoryDialog(cdp) {
  await cdp.eval(`document.querySelector('#story-dialog .story-controls-window button:last-child')?.click()`);
  await cdp.waitFor(`!document.getElementById('story-dialog').open`, 15000, 'story dialog closed');
  await cdp.waitFor(`document.getElementById('story-reader').children.length === 0`, 10000, 'story reader cleared');
}

async function openStoryByTitle(cdp, matchText, exact = false) {
  await cdp.eval(`location.hash = '#characters/1001/stories'`);
  await cdp.waitFor(`!document.getElementById('character-page').hidden && location.hash === '#characters/1001/stories'`, 20000, 'stories route');
  await cdp.waitFor(`document.querySelectorAll('#role-stories .role-story-button').length >= 50`, 20000, 'story buttons');
  const clicked = await cdp.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => ${exact ? 'b.textContent.trim() === ' : 'b.textContent.includes('}${JSON.stringify(matchText)}${exact ? '' : ')'});
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`未找到剧本按钮: ${matchText}`);
  await cdp.waitFor(`document.getElementById('story-dialog').open && !!window.__jyogakuenDebug?.currentStoryPlayer()`, 30000, `story ${matchText} open`);
}

async function clickUntil(cdp, expr, maxClicks = 120, label = expr) {
  for (let i = 0; i < maxClicks; i++) {
    try { if (await cdp.eval(`Boolean(${expr})`)) return i; } catch { /* ignore */ }
    await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-stage')?.click()`);
    await sleep(240);
  }
  const diag = await cdp.eval(`(() => { const p = window.__jyogakuenDebug?.currentStoryPlayer(); const host = document.getElementById('jyogakuen-reader'); return { text: host?.querySelector('.jy-text')?.textContent, speaker: host?.querySelector('.jy-speaker')?.textContent, bg: host?.querySelector('.jy-bg-img')?.dataset.bg, missing: host?.querySelector('.jy-missing')?.textContent, end: host?.querySelector('.jy-end')?.textContent, pc: p?.pc, kind: p?.scriptKind, paused: !!p?.pausedResolve, pos: p?.pageCounter, scriptLen: p?.script?.length }; })()`).catch(e => ({ evalError: String(e) }));
  throw new Error(`点击推进未达到状态: ${label} ${JSON.stringify(diag)}`);
}

async function run() {
  const dataRoot = path.join(ROOT, 'parsed-data');
  const projectRoot = path.join(dataRoot, 'jyogakuen');
  if (!fs.existsSync(path.join(projectRoot, 'e2e-ready.json'))) {
    console.log('未发现 e2e 媒体，先运行 e2e-prepare…');
    const prep = spawnSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'games/jyogakuen/tools/e2e-prepare.ts')], { cwd: ROOT, stdio: 'inherit', env: process.env });
    if (prep.status !== 0) throw new Error('e2e-prepare 失败，请检查网络/代理（HTTPS_PROXY）后重试。');
  }
  const { createServer } = await import(pathToFileURL(path.join(ROOT, 'app/server.ts')).href);
  const server = createServer({ dataRoot });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jyogakuen-cdp-'));
  const chrome = spawn(chromeExe, [
    '--remote-debugging-port=0', `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1440,1080',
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1080, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.bringToFront');

    // 1. Catalog + character icon
    await cdp.send('Page.navigate', { url: `${BASE}/games/jyogakuen/#characters` });
    await cdp.waitFor(`document.querySelectorAll('.character-open[data-character-id]').length >= 66`, 60000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 1`, 45000, 'catalog icon');
    const cardStats = await cdp.eval(`({
      cards: document.querySelectorAll('.character-open[data-character-id]').length,
      icons: Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length,
      title: document.querySelector('.catalog-heading, h1')?.textContent || ''
    })`);
    record('目录展示 66 个角色且已下载头像正常显示', cardStats.cards >= 66 && cardStats.icons >= 1, JSON.stringify(cardStats));
    await cdp.shot('01-catalog.png');

    // 2. Character portrait composite
    await cdp.eval(`location.hash = '#characters/1001/presentation'`);
    await cdp.waitFor(`!document.getElementById('character-page').hidden && !document.getElementById('role-art').hidden && document.getElementById('role-art').complete && document.getElementById('role-art').naturalWidth > 100`, 30000, 'portrait');
    const pInfo = await cdp.eval(`({
      src: document.getElementById('role-art').src.split('/').slice(-3).join('/'),
      w: document.getElementById('role-art').naturalWidth,
      h: document.getElementById('role-art').naturalHeight,
      status: document.getElementById('portrait-status').textContent,
      cgCount: document.querySelectorAll('#role-media .role-image').length,
      voiceCount: document.querySelectorAll('.voice-choice').length,
      storyCount: document.querySelectorAll('.role-story-button').length
    })`);
    record('角色页立绘合成图显示且资源计数正确', pInfo.w > 100 && pInfo.cgCount >= 3 && pInfo.storyCount >= 50, JSON.stringify(pInfo));
    await cdp.shot('02-portrait.png');

    // 3. CG gallery + lightbox
    await cdp.eval(`document.getElementById('role-gallery-section').scrollIntoView({ block: 'center' })`);
    await cdp.waitFor(`(() => { const imgs = Array.from(document.querySelectorAll('#role-media .role-image img')); return imgs.length >= 3 && imgs.slice(0, 3).every(i => i.complete && i.naturalWidth > 100); })()`, 45000, 'gallery images');
    record('CG 画廊卡牌/场景图加载', true);
    await cdp.shot('03-gallery.png');
    await cdp.eval(`document.querySelector('#role-media .role-image').click()`);
    await cdp.waitFor(`document.getElementById('image-dialog').open && document.getElementById('cg-image').complete && document.getElementById('cg-image').naturalWidth > 100`, 30000, 'cg lightbox');
    const cgInfo = await cdp.eval(`({ w: document.getElementById('cg-image').naturalWidth, h: document.getElementById('cg-image').naturalHeight })`);
    record('CG 大图弹窗正常显示', cgInfo.w > 100, JSON.stringify(cgInfo));
    await cdp.shot('04-cg-dialog.png');
    await cdp.eval(`document.querySelector('#image-dialog [data-close]')?.click()`);
    await cdp.waitFor(`!document.getElementById('image-dialog').open`, 15000, 'image dialog closed');

    // 3b. Dynamic CG gallery (sprite-sheet player)
    await cdp.eval(`document.getElementById('role-motion-section').scrollIntoView({ block: 'center' })`);
    await cdp.waitFor(`!document.getElementById('role-motion-section').hidden && document.querySelectorAll('#role-motions button[data-motion-file]').length >= 1`, 20000, 'motion tabs');
    const motionTabs = await cdp.eval(`({ tabs: document.querySelectorAll('#role-motions button[data-motion-file]').length, count: document.getElementById('role-motion-count').textContent, label: document.getElementById('role-motion-label').textContent, heading: document.getElementById('role-motions-heading').textContent })`);
    await cdp.eval(`document.querySelector('#role-motions button[data-motion-file]').click()`);
    await cdp.waitFor(`(() => { const st = document.getElementById('inline-motion-stage'); const p = st && st.__jyMotionPlayer; return p && p.loaded && p.img && p.img.naturalWidth === 4700 && p.frameIndex >= 0; })()`, 45000, 'motion player loaded');
    await sleep(250);
    const mvInfo = await cdp.eval(`(() => {
      const st = document.getElementById('inline-motion-stage'), p = st.__jyMotionPlayer, c = st.querySelector('canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let nonBlack = 0; for (let i = 0; i < d.length; i += 4 * 997) if (d[i] + d[i + 1] + d[i + 2] > 30) nonBlack++;
      return { file: p.model.file, frame: p.frameIndex, total: p.model.frame, fps: p.model.fps, loaded: p.loaded, w: c.width, h: c.height, nonBlack };
    })()`);
    await cdp.waitFor(`(() => { const p = document.getElementById('inline-motion-stage').__jyMotionPlayer; return p && p.frameIndex !== ${mvInfo.frame}; })()`, 6000, 'motion frame advance');
    record('动态 CG 鉴赏区列出角色动态 CG 且序列帧画布播放', motionTabs.tabs >= 1 && mvInfo.loaded && mvInfo.w === 940 && mvInfo.h === 700 && mvInfo.nonBlack > 200 && mvInfo.file.includes('/movie/'), JSON.stringify({ ...motionTabs, ...mvInfo }));
    await cdp.shot('03b-motion-gallery.png');
    await cdp.eval(`document.getElementById('expand-motion').click()`);
    await cdp.waitFor(`document.getElementById('motion-dialog').open && (() => { const st = document.getElementById('motion-stage'); const p = st && st.__jyMotionPlayer; return p && p.loaded && p.img && p.img.naturalWidth === 4700; })()`, 45000, 'motion dialog loaded');
    const dialogInfo = await cdp.eval(`({ open: document.getElementById('motion-dialog').open, canvas: !!document.querySelector('#motion-stage canvas.jy-motion-canvas'), note: document.getElementById('motion-note').textContent })`);
    record('动态 CG 放大鉴赏弹窗正常显示', dialogInfo.open && dialogInfo.canvas, JSON.stringify(dialogInfo));
    await cdp.shot('03c-motion-dialog.png');
    await cdp.eval(`document.querySelector('#motion-dialog [data-close]')?.click()`);
    await cdp.waitFor(`!document.getElementById('motion-dialog').open`, 15000, 'motion dialog closed');

    // 4. Voices tab playback
    await cdp.eval(`location.hash = '#characters/1001/voices'`);
    await cdp.waitFor(`document.querySelectorAll('.voice-choice').length >= 3`, 20000, 'voice buttons');
    await cdp.eval(`document.querySelector('.voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && a.src.includes('/library/res/voice/') && a.readyState >= 2; })()`, 30000, 'voice loaded');
    await sleep(500);
    const voiceInfo = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { file: a.src.split('/').pop(), dur: a.duration, paused: a.paused, t: a.currentTime, pressed: document.querySelectorAll('.voice-choice[aria-pressed="true"]').length }; })()`);
    record('角色语音点击后播放（卡牌语音/剧情语音分组）', voiceInfo.pressed === 1 && voiceInfo.t > 0, JSON.stringify(voiceInfo));
    await cdp.shot('05-voices.png');
    await cdp.eval(`document.getElementById('role-voice-player').pause()`);

    // 5. Album story: bg + text + char + voice + BGM + movie
    await openStoryByTitle(cdp, '[デート]ナナＨ');
    await cdp.waitFor(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); return p && p.ready && p.bgmAudio.src.includes('/library/res/bgm/') && p.bgmAudio.readyState >= 1; })()`, 45000, 'story bgm loaded');
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-bg-img')?.dataset.bg === 'hote.jpg'`, 20000, 'initial bg fade');
    const bgInfo = await cdp.eval(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); const img = document.querySelector('#jyogakuen-reader .jy-bg-img'); return { bg: img.dataset.bg, w: img.naturalWidth, h: img.naturalHeight, bgm: p.bgmAudio.src.split('/').pop(), badge: document.querySelector('#jyogakuen-reader .jy-bgm-badge').textContent }; })()`);
    record('剧情开场背景淡入与 BGM 加载', bgInfo.bg === 'hote.jpg' && bgInfo.w > 100 && bgInfo.bgm.endsWith('.mp3'), JSON.stringify(bgInfo));
    await cdp.shot('06-story-bg.png');

    // Click past bg wait -> first text line
    await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-stage').click()`);
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-text').textContent.length > 0 && document.querySelector('#jyogakuen-reader .jy-speaker').textContent.includes('オーナー')`, 15000, 'first text');
    const textInfo = await cdp.eval(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); return { speaker: document.querySelector('#jyogakuen-reader .jy-speaker').textContent, text: document.querySelector('#jyogakuen-reader .jy-text').textContent.slice(0, 50), pos: p.pageCounter, positionText: document.querySelector('#jyogakuen-reader .jy-position').textContent }; })()`);
    record('剧情文本渲染并替换玩家名 {n1}/{s1}', textInfo.text.length > 0 && textInfo.speaker.includes('オーナー') && textInfo.pos >= 1, JSON.stringify(textInfo));
    await cdp.shot('07-story-text.png');

    // Advance until character + fashion rendered
    await clickUntil(cdp, `document.querySelector('#jyogakuen-reader .jy-chara .jy-fashion:not([hidden])') && document.querySelector('#jyogakuen-reader .jy-chara .jy-body')`, 500, 'character with fashion');
    await sleep(400);
    const charInfo = await cdp.eval(`(() => {
      const root = document.querySelector('#jyogakuen-reader .jy-chara');
      const body = root.querySelector('.jy-body'), eye = root.querySelector('.jy-eye'), lip = root.querySelector('.jy-lip'), fashion = root.querySelector('.jy-fashion');
      return {
        left: root.style.left, top: root.style.top,
        bodyBg: body.style.backgroundImage.split('/').slice(-2).join('/'),
        bodyHidden: body.style.visibility === 'hidden',
        fashion: fashion.style.backgroundImage.split('/').slice(-2).join('/'),
        eyePos: eye.style.backgroundPosition, lipPos: lip.style.backgroundPosition,
        charCount: document.querySelectorAll('#jyogakuen-reader .jy-chara').length
      };
    })()`);
    record('剧情立绘（身体+服装+眼/口差分）正确合成与定位', charInfo.bodyHidden && charInfo.bodyBg.includes('chara/1001.png') && charInfo.fashion.includes('10013.png') && charInfo.eyePos !== '' && charInfo.lipPos !== '' && charInfo.left !== '', JSON.stringify(charInfo));
    await cdp.shot('08-story-chara.png');

    // Advance until voice line
    await clickUntil(cdp, `!document.querySelector('#jyogakuen-reader .jy-voice-btn').hidden && window.__jyogakuenDebug.currentStoryPlayer().voiceAudio.src.includes('/library/res/voice/') && window.__jyogakuenDebug.currentStoryPlayer().voiceAudio.readyState >= 2`, 500, 'story voice');
    await sleep(300);
    const svInfo = await cdp.eval(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); return { voice: p.voiceAudio.src.split('/').pop(), dur: p.voiceAudio.duration, t: p.voiceAudio.currentTime, paused: p.voiceAudio.paused, btn: !document.querySelector('#jyogakuen-reader .jy-voice-btn').hidden }; })()`);
    record('剧情内语音自动播放且重播按钮显示', svInfo.btn && svInfo.voice.endsWith('.mp3'), JSON.stringify(svInfo));
    await cdp.shot('09-story-voice.png');

    // Advance until dynamic CG movie canvas is playing
    await clickUntil(cdp, `!document.querySelector('#jyogakuen-reader .jy-movie-canvas').hidden && window.__jyogakuenDebug.currentStoryPlayer().moviePlaying`, 800, 'movie canvas');
    await sleep(500);
    const sampleCanvas = `(() => {
      const c = document.querySelector('#jyogakuen-reader .jy-movie-canvas');
      const ctx = c.getContext('2d'); const d = ctx.getImageData(0, 0, 120, 90).data;
      let nonBlack = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i+1] + d[i+2] > 30) nonBlack++;
      let hash = 0; for (let i = 0; i < d.length; i += 16) hash = (hash * 31 + d[i]) >>> 0;
      return { w: c.width, h: c.height, nonBlack, hash, src: window.__jyogakuenDebug.currentStoryPlayer().movieSrc, playing: window.__jyogakuenDebug.currentStoryPlayer().moviePlaying };
    })()`;
    const mv1 = await cdp.eval(sampleCanvas);
    await sleep(500);
    const mv2 = await cdp.eval(sampleCanvas);
    record('动态 CG 序列帧在 940x700 画布绘制并持续播放', mv1.nonBlack > 200 && mv1.w === 940 && mv1.h === 700 && mv1.playing && mv1.hash !== mv2.hash, JSON.stringify({ ...mv1, changed: mv1.hash !== mv2.hash }));
    await cdp.shot('10-story-movie.png');

    // Controls: log panel, hide text, previous/restart
    await cdp.eval(`Array.from(document.querySelectorAll('#jyogakuen-reader .jy-controls button')).find(b => b.textContent === '回看')?.click()`);
    await cdp.waitFor(`!document.querySelector('#jyogakuen-reader .jy-log-panel').hidden && document.querySelectorAll('#jyogakuen-reader .jy-log-row').length > 0`, 10000, 'log panel');
    record('回看面板显示已读台词', true, await cdp.eval(`String(document.querySelectorAll('#jyogakuen-reader .jy-log-row').length)`));
    await cdp.shot('11-story-log.png');
    await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-log-close').click()`);
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-log-panel').hidden`, 10000, 'log panel closed');
    await cdp.eval(`Array.from(document.querySelectorAll('#jyogakuen-reader .jy-controls button')).find(b => b.textContent === '隐藏文本')?.click()`);
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-dialogue').classList.contains('jy-hidden-box')`, 10000, 'dialogue hidden');
    await cdp.eval(`Array.from(document.querySelectorAll('#jyogakuen-reader .jy-controls button')).find(b => b.textContent === '显示文本')?.click()`);
    await cdp.waitFor(`!document.querySelector('#jyogakuen-reader .jy-dialogue').classList.contains('jy-hidden-box')`, 10000, 'dialogue shown');
    const beforePage = await cdp.eval(`window.__jyogakuenDebug.currentStoryPlayer().pageCounter`);
    await cdp.eval(`Array.from(document.querySelectorAll('#jyogakuen-reader .jy-controls button')).find(b => b.textContent === '上一句')?.click()`);
    await cdp.waitFor(`window.__jyogakuenDebug.currentStoryPlayer().pageCounter === ${Math.max(1, beforePage - 1)} && window.__jyogakuenDebug.currentStoryPlayer().pausedResolve !== null`, 20000, 'previous page');
    const prevInfo = await cdp.eval(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); return { page: p.pageCounter, text: document.querySelector('#jyogakuen-reader .jy-text').textContent.slice(0, 30), pos: document.querySelector('#jyogakuen-reader .jy-position').textContent }; })()`);
    record('上一句回退到前一页并恢复等待点击', prevInfo.page === Math.max(1, beforePage - 1), JSON.stringify(prevInfo));
    await cdp.eval(`Array.from(document.querySelectorAll('#jyogakuen-reader .jy-controls button')).find(b => b.textContent === '从头播放')?.click()`);
    await cdp.waitFor(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); return p.pageCounter <= 1 && p.history.length === 0 && p.bgmAudio.readyState >= 1; })()`, 30000, 'restart');
    record('从头播放重置状态', true);
    await cdp.shot('12-story-restart.png');
    await closeStoryDialog(cdp);

    // 6. Nampa story with select branch
    await openStoryByTitle(cdp, '逆ナン 1');
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-bg-img')?.dataset.bg === 'b_sora.jpg'`, 20000, 'nampa bg');
    await clickUntil(cdp, `document.querySelector('#jyogakuen-reader .jy-text').textContent.length > 0 && document.querySelector('#jyogakuen-reader .jy-speaker').textContent.includes('幕ノ内')`, 20, 'nampa text');
    await cdp.shot('13-nampa-main.png');
    await clickUntil(cdp, `document.querySelectorAll('#jyogakuen-reader .jy-choice-btn').length >= 3`, 20, 'select choices');
    const selInfo = await cdp.eval(`({ count: document.querySelectorAll('#jyogakuen-reader .jy-choice-btn').length, labels: Array.from(document.querySelectorAll('#jyogakuen-reader .jy-choice-btn')).map(b => b.textContent), pos: document.querySelector('#jyogakuen-reader .jy-position').textContent })`);
    record('逆ナン主剧本结束后自动加载选项剧本并显示 3 个分支', selInfo.count === 3 && selInfo.labels.some(l => l.includes('正解')), JSON.stringify(selInfo));
    await cdp.shot('14-story-select.png');
    await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-choice-btn').click()`);
    await cdp.waitFor(`window.__jyogakuenDebug.currentStoryPlayer().scriptKind === 'branch'`, 15000, 'branch script');
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-bg-img')?.dataset.bg === 'b_sora.jpg'`, 15000, 'branch bg');
    const branchClicks = await clickUntil(cdp, `document.querySelector('#jyogakuen-reader .jy-text').textContent.includes('成功')`, 20, 'branch text');
    const brInfo = await cdp.eval(`(() => { const p = window.__jyogakuenDebug.currentStoryPlayer(); return { kind: p.scriptKind, choices: p.choiceHistory, text: document.querySelector('#jyogakuen-reader .jy-text').textContent.slice(0, 40), clicks: ${branchClicks}, pc: p.pc, paused: !!p.pausedResolve, endHidden: p.endBox.hidden, pos: p.pageCounter }; })()`);
    record('选择正解分支后加载并渲染对应剧本', brInfo.kind === 'branch' && brInfo.choices[0] === 0 && brInfo.text.includes('成功'), JSON.stringify(brInfo));
    await cdp.shot('15-story-branch.png');
    await closeStoryDialog(cdp);

    // 6b. Blink timing in [デート]ナナ (eye:0)
    await openStoryByTitle(cdp, '[デート]ナナ', true);
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-bg-img')?.dataset.bg === 'hote.jpg'`, 20000, 'date nana bg');
    await clickUntil(cdp, `document.querySelector('#jyogakuen-reader .jy-chara .jy-eye')`, 20, 'date nana char');
    const eyePos0 = await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-chara .jy-eye').style.backgroundPosition`);
    await sleep(900);
    const eyePos1 = await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-chara .jy-eye').style.backgroundPosition`);
    await cdp.waitFor(`document.querySelector('#jyogakuen-reader .jy-chara .jy-eye').style.backgroundPosition !== '0px -720px'`, 3500, 'blink occurs');
    const eyePos2 = await cdp.eval(`document.querySelector('#jyogakuen-reader .jy-chara .jy-eye').style.backgroundPosition`);
    record('立绘眨眼按官方 38 帧序列（睁眼约 2.3 秒后才眨一次）', eyePos0 === '0px -720px' && eyePos1 === '0px -720px' && eyePos2 !== '0px -720px', JSON.stringify({ eyePos0, eyePos1, eyePos2 }));
    await cdp.shot('16-story-blink.png');
    await closeStoryDialog(cdp);

    // 7. Batch collect API (portraits already downloaded -> skipped, should finish ready)
    const collectRes = await cdp.eval(`fetch('/games/jyogakuen/api/collect', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ id: '1001', scope: 'portraits' }) }).then(r => r.json().then(j => ({ status: r.status, j })))`);
    record('后台 collect 接口返回 202', collectRes.status === 202, JSON.stringify({ status: collectRes.status, err: collectRes.j?.error }));
    let finalStatus = null;
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      finalStatus = await cdp.eval(`fetch('/games/jyogakuen/api/status').then(r => r.json())`);
      if (finalStatus.state !== 'running') break;
    }
    record('后台收集完成且无失败', finalStatus && finalStatus.state === 'ready' && Number(finalStatus.failed || 0) === 0, JSON.stringify({ state: finalStatus?.state, failed: finalStatus?.failed, stats: finalStatus?.stats }));
    const dlFlags = await cdp.eval(`fetch('/games/jyogakuen/library/index.json?ts=' + Date.now()).then(r => r.json()).then(idx => { const c = idx.characters.find(x => x.id === '1001'); return c.portraits.filter(p => p.downloaded).length + '/' + c.portraits.length; })`);
    record('收集结果持久化到 index.json downloaded 标记', dlFlags.split('/')[0] === dlFlags.split('/')[1], dlFlags);

    const fatalErrors = cdp.consoleErrors.filter(msg => !/Failed to load resource|404/i.test(msg));
    record('运行期间无未捕获 JS 异常与 console.error', cdp.exceptions.length === 0 && fatalErrors.length === 0, JSON.stringify({ exceptions: cdp.exceptions.slice(0, 3), errors: fatalErrors.slice(0, 3) }));
  } finally {
    cdp?.close();
    chrome.kill();
    server.close();
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const failed = results.filter(r => !r.ok).length;
  console.log(`\nE2E summary: ${results.length - failed}/${results.length} passed`);
  if (failed) process.exit(1);
  process.exit(0);
}

run().catch(err => { console.error('E2E fatal:', err); process.exit(1); });
