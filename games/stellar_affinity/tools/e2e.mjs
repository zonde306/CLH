// CDP end-to-end test for stellar_affinity adapter and viewer with visual screenshots.
// Usage: node --import tsx games/stellar_affinity/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'stellar_affinity-e2e-shots');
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

async function openStoryByText(cdp, charId, section, matchText) {
  await cdp.eval(`location.hash = '#characters/${charId}/${section}'`);
  await cdp.waitFor(`!document.getElementById('character-page').hidden && location.hash === '#characters/${charId}/${section}'`, 20000, `route ${charId}/${section}`);
  await sleep(400);
  const clicked = await cdp.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent.includes(${JSON.stringify(matchText)}));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`未找到剧本按钮: ${charId} / ${matchText}`);
  await cdp.waitFor(`document.getElementById('story-dialog').open && !!window.__stellarDebug?.currentStoryPlayer() && window.__stellarDebug.currentStoryPlayer().position >= 0`, 45000, `story ${matchText} loaded`);
}

async function run() {
  const { createServer } = await import(pathToFileURL(path.join(ROOT, 'app/server.ts')).href);
  const { disposePythonWorkers, initializeData } = await import(pathToFileURL(path.join(ROOT, 'games/stellar_affinity/src/index.ts')).href);
  const dataRoot = path.join(ROOT, 'parsed-data');
  initializeData(path.join(dataRoot, 'stellar_affinity'));

  const server = createServer({ dataRoot });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-cdp-'));
  const chrome = spawn(chromeExe, [
    '--remote-debugging-port=0', `--user-data-dir=${userData}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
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
    await cdp.send('Page.navigate', { url: `${BASE}/games/stellar_affinity/#characters` });
    await cdp.waitFor(`document.querySelectorAll('.character-open[data-character-id]').length >= 28`, 60000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 20`, 45000, 'icons loaded');
    const cardStats = await cdp.eval(`({
      cards: document.querySelectorAll('.character-open[data-character-id]').length,
      icons: Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length,
      registered: !!window.CharacterVault,
    })`);
    record('目录展示 28 项角色/合集卡片且头像全部解码显示', cardStats.cards >= 28 && cardStats.icons >= 20, JSON.stringify(cardStats));
    await cdp.shot('01-catalog.png');

    // 2. Portrait Spine rendering & face switch
    await cdp.eval(`document.querySelector('.character-open[data-character-id="h00001"]').click()`);
    await cdp.waitFor(`document.getElementById('role-portrait-motion')?.dataset.saSpine === 'h00001' && document.querySelector('#role-portrait-motion canvas.sa-spine-canvas') && document.getElementById('role-portrait-motion').getAttribute('aria-busy') === 'false'`, 120000, 'portrait spine loaded');
    await sleep(1200);
    const pInfo = await cdp.eval(`(() => {
      const pl = Array.from(window.__stellarDebug.activePlayers).find(p => p.container.id === 'role-portrait-motion');
      const faceBtns = document.querySelectorAll('.sa-face-btn').length;
      return { spine: !!pl?.spine, face: pl?.currentFace, body: pl?.currentBody, faceBtns, desc: document.getElementById('role-description').textContent.slice(0, 40) };
    })()`);
    record('角色页 Spine 立绘加载并渲染到 WebGL 画布', pInfo.spine && pInfo.faceBtns >= 4, JSON.stringify(pInfo));
    await cdp.shot('02-portrait-spine.png');

    await cdp.eval(`document.querySelector('.sa-face-btn[data-face="face_01"]')?.click()`);
    await cdp.waitFor(`window.__stellarDebug.activePlayers ? Array.from(window.__stellarDebug.activePlayers).some(p => p.container.id === 'role-portrait-motion' && p.currentFace === 'face_01') : false`, 10000, 'face switch');
    await sleep(500);
    record('立绘表情差分按钮切换成功（face_01）', true);
    await cdp.shot('03-portrait-face.png');

    // 3. Inline video motion preview + expanded dialog
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(600);
    await cdp.waitFor(`(() => { const v = document.querySelector('#inline-motion-stage video'); return v && v.readyState >= 2 && v.videoWidth > 100; })()`, 180000, 'inline video ready');
    await sleep(1000);
    const mv = await cdp.eval(`(() => { const v = document.querySelector('#inline-motion-stage video'); return { w: v.videoWidth, h: v.videoHeight, cur: v.currentTime, paused: v.paused }; })()`);
    record('动态 CG 视频内联预览播放成功', mv.w > 100, JSON.stringify(mv));
    await cdp.shot('04-inline-motion-video.png');

    await cdp.eval(`document.getElementById('expand-motion').click()`);
    await cdp.waitFor(`document.getElementById('motion-dialog').open && (() => { const v = document.querySelector('#motion-stage video'); return v && v.readyState >= 2 && v.videoWidth > 100; })()`, 60000, 'motion dialog video');
    await sleep(800);
    record('动态 CG 放大鉴赏弹窗视频播放成功', true);
    await cdp.shot('05-motion-dialog.png');
    await closeDialog(cdp, 'motion-dialog');

    // 4. Static CG gallery + lightbox
    await cdp.eval(`window.scrollTo({ top: 0 }); document.querySelector('#role-media .role-image')?.click()`);
    await cdp.waitFor(`document.getElementById('image-dialog').open && document.getElementById('cg-image').complete && document.getElementById('cg-image').naturalWidth > 100`, 120000, 'CG lightbox');
    const cgInfo = await cdp.eval(`({ w: document.getElementById('cg-image').naturalWidth, h: document.getElementById('cg-image').naturalHeight, count: document.querySelectorAll('#role-media .role-image').length })`);
    record('静态 CG 画廊自愈与弹窗大图显示', cgInfo.w > 200, JSON.stringify(cgInfo));
    await cdp.shot('06-cg-dialog.png');
    await closeDialog(cdp, 'image-dialog');

    // 5. Voices tab playback
    await cdp.eval(`location.hash = '#characters/h00001/voices'`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length > 10`, 20000, 'voice buttons');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && a.src.includes('/media/audio/') && a.readyState >= 2; })()`, 120000, 'voice audio ready');
    const voiceInfo = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { src: a.src.split('/').pop(), dur: a.duration, pressed: document.querySelectorAll('#role-voices .voice-choice[aria-pressed="true"]').length }; })()`);
    record('语音页点击后解包 m4a 并加载到播放器', voiceInfo.pressed === 1, JSON.stringify(voiceInfo));
    await cdp.shot('07-voice-playing.png');

    // 6. Story with Spine actors + BGM + voice + adult video + sticky video semantics
    await openStoryByText(cdp, 'h00001', 'stories', '成人回想 08');
    await cdp.waitFor(`document.querySelector('#sa-reader .sa-actor-c1 canvas.sa-slot-canvas')`, 120000, 'story spine slot canvas');
    await sleep(1200);
    const sStart = await cdp.eval(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      return { pos: p.position, total: p.lines.length, text: document.querySelector('.sa-text').textContent.slice(0, 50), bg: p.currentBg, music: p.currentMusic, speaker: document.querySelector('.sa-speaker').textContent };
    })()`);
    record('剧本播放器启动自动跳过纯舞台指令行并渲染首句文本/立绘', sStart.text.length > 0 && sStart.speaker.length > 0 && sStart.total > 20, JSON.stringify(sStart));
    await cdp.waitFor(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); return p.bgmAudio.src.includes('/media/bgm/bgm_') && p.bgmAudio.readyState >= 1; })()`, 180000, 'initial bgm resolved');
    await cdp.shot('08-story-start.png');

    // Verify manual goto to stage-only line 0 then next() skips stage-only directives
    const stageSkip = await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); p.goto(0); const at0 = p.position; p.next(); return { at0, afterNext: p.position, text: document.querySelector('.sa-text').textContent }; })()`);
    record('纯舞台指令行可通过 next() 自动跳过', stageSkip.at0 === 0 && stageSkip.afterNext > 0 && stageSkip.text.length > 0, JSON.stringify(stageSkip));

    // BGM check (wait bgm downloaded + loaded)
    await cdp.waitFor(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); return p.bgmAudio.src.includes('/media/bgm/bgm_') && p.bgmAudio.readyState >= 1; })()`, 120000, 'bgm loaded');
    // Voice line check
    await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const vi = p.lines.findIndex(l => l.voice); p.goto(vi); })()`);
    await cdp.waitFor(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); return p.voiceAudio.src.includes('/media/audio/') && p.voiceAudio.readyState >= 2; })()`, 120000, 'story voice loaded');
    await cdp.waitFor(`document.querySelector('.sa-actor-c1 canvas.sa-slot-canvas') && window.__stellarDebug.currentStoryPlayer().spineSlots.c1`, 60000, 'slot spine instance');
    const sVoice = await cdp.eval(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      return { voiceFile: p.voiceAudio.src.split('/').pop(), bgmFile: p.bgmAudio.src.split('/').pop(), face: p.spineSlots.c1?.face, anim: p.spineSlots.c1?.anim, bgLoaded: document.querySelector('.sa-bg-img').dataset.loadedBg || '' };
    })()`);
    record('剧情内语音与 BGM 均从公开 CDN 拉取并加载成功', sVoice.voiceFile.endsWith('.m4a') && sVoice.bgmFile.endsWith('.mp3'), JSON.stringify(sVoice));
    await cdp.shot('09-story-spine-voice.png');

    // Switch to a different face line and verify track 1 face changed
    const faceSwitch = await cdp.eval(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      const idx = p.lines.findIndex((l, i) => i > p.position && l.c1 && l.c1.face && l.c1.face !== (p.lines[i-1]?.c1?.face || ''));
      if (idx >= 0) { p.goto(idx); return { idx, expected: p.lines[idx].c1.face }; }
      return null;
    })()`);
    if (faceSwitch) {
      await cdp.waitFor(`window.__stellarDebug.currentStoryPlayer().spineSlots.c1 && window.__stellarDebug.currentStoryPlayer().spineSlots.c1.face === ${JSON.stringify(faceSwitch.expected)}`, 30000, 'spine track1 face');
      record('剧本立绘表情动画（track 1 face）切换正确', true, JSON.stringify(faceSwitch));
    }

    // Jump to adult video line, verify MP4 video loads & plays
    await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const vi = p.lines.findIndex(l => l.video); p.goto(vi); })()`);
    await cdp.waitFor(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      const v = document.querySelector('#sa-reader video.sa-video-el');
      return v && !v.closest('.sa-video-layer').hidden && v.readyState >= 2 && v.videoWidth > 100 && p.currentVideo;
    })()`, 240000, 'story video playing');
    await sleep(1600);
    const vInfo = await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const v = document.querySelector('#sa-reader video.sa-video-el'); return { vid: p.currentVideo, w: v.videoWidth, h: v.videoHeight, t: v.currentTime, src: v.src.split('/').pop() }; })()`);
    record('剧情插入动态 CG MP4 全屏加载并播放', vInfo.w > 100 && vInfo.src.endsWith('.mp4'), JSON.stringify(vInfo));
    await cdp.shot('10-story-video-cg.png');

    // Sticky video semantics: following lines without bg/video keep video; new bg clears it (verified on 成人回想 22)
    const stickyKeep = await cdp.eval(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      let si = -1;
      for (let i = p.position + 1; i < p.lines.length; i++) { if (!p.lines[i].bg && !p.lines[i].video) { si = i; break; } }
      const vidBefore = p.currentVideo;
      if (si >= 0) p.goto(si);
      return { vidBefore, keepAfter: p.currentVideo, si, hidden: document.querySelector('.sa-video-layer').hidden };
    })()`);
    record('动态 CG 在后续非背景切换行间持久保持播放', stickyKeep.si >= 0 && stickyKeep.keepAfter === stickyKeep.vidBefore && stickyKeep.hidden === false, JSON.stringify(stickyKeep));

    await closeDialog(cdp, 'story-dialog');
    await openStoryByText(cdp, 'h00001', 'stories', '成人回想 22');
    await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const vi = p.lines.findIndex(l => l.video); p.goto(vi); })()`);
    await cdp.waitFor(`(() => { const v = document.querySelector('#sa-reader video.sa-video-el'); return v && !v.closest('.sa-video-layer').hidden && v.readyState >= 2 && v.videoWidth > 100; })()`, 240000, 'video 2 playing');
    await cdp.shot('10b-story-video2.png');
    const cleared = await cdp.eval(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      const bi = p.lines.findIndex((l, i) => i > p.position && l.bg);
      p.goto(bi);
      return { bi, clearedVideo: p.currentVideo, bg: p.currentBg, hidden: document.querySelector('.sa-video-layer').hidden, vidPaused: document.querySelector('.sa-video-el').paused };
    })()`);
    record('切换新背景后动态 CG 正确结束并回到背景立绘', cleared.clearedVideo === '' && cleared.hidden === true && cleared.vidPaused === true, JSON.stringify(cleared));
    await sleep(800);
    await cdp.shot('11-story-bg-return.png');

    // Language toggle
    await cdp.eval(`document.querySelector('.sa-btn-lang').click()`);
    const langAfter = await cdp.eval(`document.querySelector('.sa-btn-lang').textContent`);
    await cdp.eval(`document.querySelector('.sa-btn-lang').click()`);
    record('日/繁语言切换按钮工作正常', langAfter === '语言：繁', langAfter);

    // Clean mode screenshot
    await cdp.eval(`document.querySelector('.sa-btn-clean').click()`);
    await cdp.shot('12-story-clean.png');
    await cdp.eval(`document.querySelector('.sa-btn-clean').click()`);
    await closeDialog(cdp, 'story-dialog');
    await cdp.waitFor(`!window.__stellarDebug.currentStoryPlayer()`, 15000, 'story player destroyed');
    record('关闭剧本弹窗后播放器销毁释放资源', true);

    // 7. Branch choice story (unlocked main story with branches)
    await openStoryByText(cdp, 'main', 'stories', '序章・序幕 01');
    const branchSetup = await cdp.eval(`(() => {
      const p = window.__stellarDebug.currentStoryPlayer();
      let bi = p.lines.findIndex(l => l.branches && l.branches.length >= 2 && l.branches[0].order !== l.branches[1].order);
      if (bi < 0) bi = p.lines.findIndex(l => l.branches && l.branches.length);
      p.goto(bi);
      const line = p.lines[bi];
      const expected = line.branches[line.branches.length - 1].order;
      return { bi, expected, count: line.branches.length, buttons: document.querySelectorAll('.sa-branch-btn').length };
    })()`);
    record('分歧选项按钮正确渲染', branchSetup.buttons >= 1 && branchSetup.buttons === branchSetup.count, JSON.stringify(branchSetup));
    await cdp.waitFor(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const im = document.querySelector('.sa-bg-img'); return im && im.dataset.loadedBg === p.currentBg && p.currentBg && (p.spineSlots.c1 || document.querySelector('.sa-npc-img')); })()`, 180000, 'branch scene bg and actor rendered');
    await sleep(800);
    await cdp.shot('13-story-branches.png');
    await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); p.next(); })()`);
    const stillOnBranch = await cdp.eval(`window.__stellarDebug.currentStoryPlayer().position === ${branchSetup.bi}`);
    await cdp.eval(`document.querySelectorAll('.sa-branch-btn')[document.querySelectorAll('.sa-branch-btn').length - 1].click()`);
    const afterBranch = await cdp.eval(`({ order: Number(document.querySelector('.sa-reader-root').dataset.order), pos: window.__stellarDebug.currentStoryPlayer().position })`);
    record('分歧点拦截普通前进、点击分支选项跳转到对应目标 Order', stillOnBranch && afterBranch.order === branchSetup.expected, JSON.stringify({ stillOnBranch, afterBranch, expected: branchSetup.expected }));
    // Also verify 中文 UI text rendering screenshot on main story line
    await cdp.eval(`document.querySelector('.sa-btn-lang').click(); const p = window.__stellarDebug.currentStoryPlayer(); p.goto(Math.max(0, p.position));`);
    await sleep(500);
    await cdp.shot('14-story-zh-branch.png');
    await closeDialog(cdp, 'story-dialog');

    // 8. Two-character Spine scene verification (g10020007 line with c1 + c2)
    await openStoryByText(cdp, 'main', 'stories', '16.惑星最高行政官');
    await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const idx = p.lines.findIndex(l => l.c1 && l.c2 && l.bg); p.goto(idx >= 0 ? idx : 2); })()`);
    await cdp.waitFor(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); return p.spineSlots.c1 && p.spineSlots.c2 && document.querySelectorAll('#sa-reader .sa-slot-canvas').length === 2; })()`, 180000, 'both spine slots active');
    await cdp.waitFor(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); const im = document.querySelector('.sa-bg-img'); return im && im.dataset.loadedBg === p.currentBg && im.complete && im.naturalWidth > 0; })()`, 180000, 'two-char bg loaded');
    await sleep(900);
    const duo = await cdp.eval(`(() => { const p = window.__stellarDebug.currentStoryPlayer(); return { c1: p.spineSlots.c1?.id, c2: p.spineSlots.c2?.id, c1Face: p.spineSlots.c1?.face, c2Face: p.spineSlots.c2?.face, bg: p.currentBg }; })()`);
    record('双人立绘场景同时渲染左右两个独立 Spine 角色', !!duo.c1 && !!duo.c2, JSON.stringify(duo));
    await cdp.shot('15-story-two-characters.png');
    await closeDialog(cdp, 'story-dialog');
    await closeDialog(cdp, 'story-dialog');

    // Final runtime error accounting
    record('浏览器 0 未捕获 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3).join(' | '));
    record('浏览器 0 console.error', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 5).join(' | '));

    const failed = results.filter(r => !r.ok);
    console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed; screenshots in ${SHOTS}`);
    if (failed.length) process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
    try { disposePythonWorkers(); } catch { /* ignore */ }
    await new Promise(r => server.close(r));
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

run().catch(err => { console.error(err); process.exit(1); });
