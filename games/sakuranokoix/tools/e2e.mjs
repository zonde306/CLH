// CDP end-to-end test for the sakuranokoix adapter and viewer with visual screenshots.
// Usage: node --import tsx games/sakuranokoix/tools/e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = path.join(ROOT, 'parsed-data', 'sakuranokoix-e2e-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const DATA_ROOT = path.join(ROOT, 'parsed-data', 'sakuranokoix');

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
  async waitFor(expr, timeoutMs = 120000, label = expr) {
    const end = Date.now() + timeoutMs;
    let lastErr = '';
    while (Date.now() < end) {
      try { if (await this.eval(`Boolean(${expr})`)) return; } catch (e) { lastErr = String(e?.message || e); }
      await sleep(350);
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

async function openStoryByText(cdp, charId, matchText) {
  await cdp.eval(`location.hash = '#characters/${charId}/stories'`);
  await cdp.waitFor(`!document.getElementById('character-page').hidden && location.hash === '#characters/${charId}/stories'`, 20000, `route ${charId}/stories`);
  await sleep(400);
  const clicked = await cdp.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent.includes(${JSON.stringify(matchText)}));
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`未找到剧本按钮: ${charId} / ${matchText}`);
  await cdp.waitFor(`document.getElementById('story-dialog').open && !!window.__sakuraDebug?.currentStoryPlayer() && window.__sakuraDebug.currentStoryPlayer().position >= 0`, 30000, `story ${matchText} loaded`);
}

async function run() {
  const { createServer } = await import(pathToFileURL(path.join(ROOT, 'app/server.ts')).href);
  const { initializeData } = await import(pathToFileURL(path.join(ROOT, 'games/sakuranokoix/src/index.ts')).href);
  initializeData(DATA_ROOT);

  const server = createServer({ dataRoot: path.join(ROOT, 'parsed-data') });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sakura-cdp-'));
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
    await cdp.send('Page.bringToFront');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1050, deviceScaleFactor: 1, mobile: false });

    // 1. Catalog cards + self-healed icons
    await cdp.send('Page.navigate', { url: `${BASE}/games/sakuranokoix/#characters` });
    await cdp.waitFor(`document.querySelector('.character-open[data-character-id="90001"]')`, 90000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 20`, 120000, 'icons loaded');
    const cat = await cdp.eval(`({
      cards: document.querySelectorAll('.character-open[data-character-id]').length,
      icons: Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length,
      registry: !!window.CharacterVault,
      text: document.body.innerText.includes('115 位角色'),
    })`);
    record('目录展示 115 位角色且图标自愈解码显示', cat.cards >= 40 && cat.icons >= 20 && cat.text, JSON.stringify(cat));
    await cdp.shot('01-catalog.png');

    // 2. Character page: Spine portrait
    await cdp.eval(`document.querySelector('.character-open[data-character-id="90001"]').click()`);
    await cdp.waitFor(`location.hash.startsWith('#characters/90001') && !document.getElementById('character-page').hidden`, 20000, 'character page');
    await cdp.waitFor(`document.querySelector('#role-portrait-motion .sakura-spine-mount canvas') && document.getElementById('role-portrait-motion').getAttribute('aria-busy') === 'false'`, 180000, 'portrait spine loaded');
    await sleep(900);
    const pInfo = await cdp.eval(`(() => {
      const stage = document.getElementById('role-portrait-motion');
      const canvas = stage.querySelector('canvas');
      const forms = Array.from(document.querySelectorAll('#portrait-forms button')).map(b => b.id);
      return { canvas: !!canvas, w: canvas?.width || 0, h: canvas?.height || 0, forms, status: document.getElementById('portrait-status').textContent };
    })()`);
    record('角色页 Spine 立绘加载到 WebGL 画布', pInfo.canvas && pInfo.w > 0 && pInfo.forms.length >= 2, JSON.stringify(pInfo));
    await cdp.shot('02-portrait-spine.png');

    // 3. Image form (full-body half) switch + back to spine
    await cdp.eval(`document.querySelector('#portrait-forms button[id$="-half"]')?.click()`);
    await cdp.waitFor(`(() => { const img = document.getElementById('role-art'); return !img.hidden && img.complete && img.naturalWidth > 100; })()`, 120000, 'half image shown');
    const halfInfo = await cdp.eval(`(() => { const img = document.getElementById('role-art'); return { w: img.naturalWidth, h: img.naturalHeight, src: img.src.split('/').pop() }; })()`);
    record('全身立绘（图片）形态切换与显示', halfInfo.w > 100, JSON.stringify(halfInfo));
    await cdp.shot('03-portrait-half.png');
    await cdp.eval(`document.querySelector('#portrait-forms button[id$="-spine-91001"]')?.click()`);
    await cdp.waitFor(`document.querySelector('#role-portrait-motion .sakura-spine-mount canvas') && document.getElementById('role-portrait-motion').getAttribute('aria-busy') === 'false'`, 120000, 'portrait spine back');

    // 4. Dynamic CG inline + dialog
    await cdp.eval(`document.getElementById('inline-motion-preview').scrollIntoView({ block: 'center' })`);
    await sleep(600);
    await cdp.waitFor(`(() => { const s = document.getElementById('inline-motion-stage'); return s.querySelector('.sakura-spine-mount canvas') && s.getAttribute('aria-busy') === 'false'; })()`, 240000, 'inline CG spine loaded');
    await sleep(900);
    const inline = await cdp.eval(`({ anims: document.querySelectorAll('#inline-animation-select option').length, note: document.getElementById('inline-motion-note').textContent, canvas: !!document.querySelector('#inline-motion-stage canvas') })`);
    record('动态 CG 内联预览（Spine 动画）加载', inline.canvas && inline.anims >= 2, JSON.stringify(inline));
    await cdp.shot('04-inline-motion.png');

    await cdp.eval(`document.getElementById('expand-motion').click()`);
    await cdp.waitFor(`document.getElementById('motion-dialog').open && document.querySelector('#motion-stage .sakura-spine-mount canvas')`, 180000, 'motion dialog spine');
    await sleep(900);
    const dlg = await cdp.eval(`({ open: document.getElementById('motion-dialog').open, anims: document.querySelectorAll('#animation-select option').length, note: document.getElementById('motion-note').textContent })`);
    record('动态 CG 放大鉴赏弹窗加载并列出动作', dlg.open && dlg.anims >= 2, JSON.stringify(dlg));
    await cdp.shot('05-motion-dialog.png');
    await closeDialog(cdp, 'motion-dialog');

    // 5. Voices tab (BGM playback + lazy CDN download)
    await cdp.eval(`location.hash = '#characters/90001/voices'`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length >= 4`, 20000, 'voice buttons');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click()`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && a.src.includes('/media/audio/bgm_story.mp3') && a.readyState >= 2; })()`, 180000, 'BGM audio ready');
    const voice = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { src: a.currentSrc.split('/').pop(), dur: a.duration, paused: a.paused, pressed: document.querySelectorAll('#role-voices .voice-choice[aria-pressed="true"]').length }; })()`);
    record('语音/BGM 页点击后在线拉取 mp3 并加载播放', voice.src.includes('bgm_story.mp3') && voice.pressed === 1, JSON.stringify(voice));
    await cdp.shot('06-voice-playing.png');

    // 6. Story: main story with bg + spine figure + bgm
    await openStoryByText(cdp, '90001', '文化祭準備');
    await cdp.waitFor(`(() => { const img = document.querySelector('#sa-reader .sa-bg-img'); return img && !img.hidden && img.complete && img.naturalWidth > 100; })()`, 180000, 'story bg');
    await cdp.waitFor(`(() => { const p = window.__sakuraDebug.currentStoryPlayer(); return p.bgmAudio.src.includes('/media/audio/bgm_story.mp3') && p.bgmAudio.readyState >= 1; })()`, 180000, 'story bgm');
    await sleep(700);
    const s1 = await cdp.eval(`(() => {
      const p = window.__sakuraDebug.currentStoryPlayer();
      return { pos: p.position, total: p.lines.length, speaker: document.querySelector('#sa-reader .sa-speaker').textContent, text: document.querySelector('#sa-reader .sa-text').textContent.slice(0, 40), bg: document.querySelector('#sa-reader .sa-bg-img').src.split('/').slice(-2).join('/'), bgm: p.bgmAudio.currentSrc.split('/').pop() };
    })()`);
    record('剧本播放器渲染背景与文本，并加载 BGM', s1.total >= 40 && s1.text.length > 0 && s1.bg.includes('img_black') && s1.bgm === 'bgm_story.mp3', JSON.stringify(s1));
    await cdp.eval(`(() => { const p = window.__sakuraDebug.currentStoryPlayer(); p.goto(1); })()`);
    await cdp.waitFor(`(() => { const img = document.querySelector('#sa-reader .sa-bg-img'); return img.src.includes('img_story_bg29') && !img.hidden; })()`, 60000, 'story bg switch');
    await cdp.waitFor(`document.querySelector('#sa-reader .sa-figure-host canvas') && !document.querySelector('#sa-reader .sa-figure-host').hidden`, 180000, 'story skin spine');
    await sleep(700);
    const s2 = await cdp.eval(`(() => { const p = window.__sakuraDebug.currentStoryPlayer(); return { pos: p.position, speaker: document.querySelector('#sa-reader .sa-speaker').textContent, text: document.querySelector('#sa-reader .sa-text').textContent.slice(0, 40), fig: p.lines[p.position].figure, datasetFigure: document.querySelector('#sa-reader .sa-reader-root').dataset.figure, canvas: !!document.querySelector('#sa-reader .sa-figure-host canvas') }; })()`);
    record('剧本立绘（Spine skin）与背景切换、说话人与文本渲染正常', s2.canvas && !!s2.fig && s2.datasetFigure.includes('skin_91001') && s2.speaker.length > 0 && s2.text.length > 0, JSON.stringify(s2));
    await cdp.shot('07-story-main.png');
    // tap to advance
    const before = await cdp.eval(`window.__sakuraDebug.currentStoryPlayer().position`);
    await cdp.eval(`document.querySelector('#sa-reader .sa-dialogue').click()`);
    await cdp.waitFor(`window.__sakuraDebug.currentStoryPlayer().position > ${before}`, 10000, 'advance on click');
    record('点击对话框推进下一句', true);
    await closeDialog(cdp, 'story-dialog');

    // 7. H story with dynamic CG figure + H background
    await openStoryByText(cdp, '90001', '真理子H');
    await cdp.waitFor(`(() => { const p = window.__sakuraDebug.currentStoryPlayer(); const val = p.lines.findIndex(l => l.figure && l.figure.kind === 'cg'); return val >= 0; })()`, 30000, 'h cg line');
    await cdp.eval(`(() => { const p = window.__sakuraDebug.currentStoryPlayer(); p.goto(p.lines.findIndex(l => l.figure && l.figure.kind === 'cg')); })()`);
    await cdp.waitFor(`(() => { const p = window.__sakuraDebug.currentStoryPlayer(); const root = document.querySelector('#sa-reader .sa-reader-root'); const host = document.querySelector('#sa-reader .sa-figure-host'); return (root?.dataset.figure || '').includes('story_line/eff/cg_90001') && host && !host.hidden && !!host.querySelector('canvas'); })()`, 240000, 'h cg spine rendered');
    await cdp.waitFor(`(() => { const img = document.querySelector('#sa-reader .sa-bg-img'); return img && !img.hidden && img.src.includes('img_H_90001'); })()`, 120000, 'h bg shown');
    await sleep(900);
    const hInfo = await cdp.eval(`(() => { const root = document.querySelector('#sa-reader .sa-reader-root'); const host = document.querySelector('#sa-reader .sa-figure-host'); return { figure: root.dataset.figure, bg: root.dataset.bg, canvas: !!host.querySelector('canvas'), speaker: document.querySelector('#sa-reader .sa-speaker').textContent, text: document.querySelector('#sa-reader .sa-text').textContent.slice(0, 30) }; })()`);
    record('H 剧情动态 CG（Spine）与 H 背景渲染', hInfo.figure.includes('cg_90001') && hInfo.bg.includes('img_H_90001') && hInfo.canvas, JSON.stringify(hInfo));
    await cdp.shot('08-story-h-cg.png');
    await closeDialog(cdp, 'story-dialog');

    // 8. Branched short story with choices
    await openStoryByText(cdp, '90001', '真理子の小さな変化');
    await cdp.waitFor(`document.querySelectorAll('#sa-reader .sa-choice-btn[data-target]').length >= 2`, 30000, 'branch choices');
    const branchBefore = await cdp.eval(`({ pos: window.__sakuraDebug.currentStoryPlayer().position, choices: document.querySelectorAll('#sa-reader .sa-choice-btn[data-target]').length })`);
    await cdp.eval(`document.querySelectorAll('#sa-reader .sa-choice-btn[data-target]')[1].click()`);
    await cdp.waitFor(`window.__sakuraDebug.currentStoryPlayer().position > ${branchBefore.pos}`, 10000, 'branch navigates');
    const branchAfter = await cdp.eval(`({ pos: window.__sakuraDebug.currentStoryPlayer().position, visibleChoices: Array.from(document.querySelectorAll('#sa-reader .sa-branches .sa-choice-btn[data-target]')).filter(b => b.offsetParent !== null).length, text: document.querySelector('#sa-reader .sa-text').textContent.slice(0, 30) })`);
    record('分支选项显示并跳转到所选分支', branchBefore.choices === 2 && branchAfter.pos > 0, JSON.stringify({ branchBefore, branchAfter }));
    await cdp.shot('09-story-branch.png');

    // 9. Clean mode toggle + backlog overlay
    await cdp.eval(`document.querySelector('#sa-reader .sa-btn-clean').click()`);
    await cdp.waitFor(`document.querySelector('#sa-reader .sa-reader-root').classList.contains('sa-clean') && getComputedStyle(document.querySelector('#sa-reader .sa-dialogue')).display === 'none'`, 5000, 'clean mode');
    await cdp.eval(`document.querySelector('#sa-reader .sa-stage').click()`);
    await cdp.waitFor(`!document.querySelector('#sa-reader .sa-reader-root').classList.contains('sa-clean')`, 5000, 'clean mode exit');
    await cdp.eval(`document.querySelector('#sa-reader .sa-btn-log').click()`);
    await cdp.waitFor(`!document.querySelector('#sa-reader .sa-backlog-overlay').hidden && document.querySelectorAll('#sa-reader .sa-backlog-row').length >= 1`, 5000, 'backlog rows');
    record('隐藏界面模式切换与剧情回顾列表', true);
    await cdp.shot('10-story-backlog.png');
    await closeDialog(cdp, 'story-dialog');

    // 10. Local library now has lazily downloaded CDN assets
    const files = [
      'library/media/head/role/icon_90001.png',
      'library/media/role_spine/skin_91001/skeleton.json',
      'library/media/role_spine/skin_91001/skeleton.atlas',
      'library/media/role_spine/skin_91001/skeleton.png',
      'library/media/role_half/image_90001.png',
      'library/media/story_line/eff/cg_90001/skeleton.json',
      'library/media/story_line/eff/cg_90001/skeleton.png',
      'library/media/story_line/bg/img_H_90001.jpg',
      'library/media/audio/bgm_story.mp3',
    ];
    const missing = files.filter(f => !fs.existsSync(path.join(DATA_ROOT, f)) || fs.statSync(path.join(DATA_ROOT, f)).size === 0);
    record('懒加载的图标/立绘/Spine/CG/背景/BGM 已写入本地 library', missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : `${files.length} files`);

    // 11. Runtime health
    const errors = cdp.exceptions.slice();
    record('运行期间 0 个未捕获 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '));
    console.log('console.error count:', cdp.consoleErrors.length);
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { chrome.kill(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

run().then(() => {
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}).catch(error => {
  console.error('E2E FAILED:', error);
  process.exit(1);
});
