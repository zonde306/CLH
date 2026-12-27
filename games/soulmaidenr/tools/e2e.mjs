// End-to-end check for Soul Maiden R (soulmaidenr) adapter and viewer via Chrome CDP (zero extra deps).
// Usage: node games/soulmaidenr/tools/e2e.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = Number(process.env.SOUL_E2E_PORT || 8813);
const CDP_PORT = Number(process.env.SOUL_E2E_CDP_PORT || 9342);
const BASE = `http://127.0.0.1:${PORT}`;
const PROJECT_ROOT = path.join(ROOT, 'parsed-data/soulmaidenr');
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

async function waitHttp(url, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* retry */ }
    await sleep(250);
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

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-cdp-'));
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
    if (!await waitHttp(`${BASE}/api/health`, 90000)) throw new Error(`服务未启动：\n${serverLog.slice(-2000)}`);
    if (!await waitHttp(`http://127.0.0.1:${CDP_PORT}/json/version`, 30000)) throw new Error('Chrome CDP 未就绪');

    // Pre-download assets for target characters through HTTP API (async 202 job; poll status until settled).
    for (const id of ['1058', '1018', '1004']) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const r = await fetch(`${BASE}/games/soulmaidenr/api/collect`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, scope: 'all' }),
        });
        if (r.status === 409) { await sleep(500); continue; }
        const body = await r.json();
        if (!r.ok) throw new Error(`collect ${id} HTTP ${r.status}: ${JSON.stringify(body)}`);
        break;
      }
      for (let i = 0; i < 600; i++) {
        const st = await (await fetch(`${BASE}/games/soulmaidenr/api/status`)).json();
        if (st && st.state && st.state !== 'running') {
          if (st.state === 'failed') throw new Error(`collect ${id} failed: ${JSON.stringify(st)}`);
          break;
        }
        await sleep(500);
      }
    }

    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = targets.find(t => t.type === 'page');
    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.bringToFront').catch(() => {});
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${BASE}/games/soulmaidenr/#characters` });

    // 1. Catalog & icons
    await cdp.waitFor(`document.querySelectorAll('.character-thumbnail').length >= 60`, 60000, 'catalog cards');
    await cdp.waitFor(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length >= 60`, 60000, 'icon images loaded');
    const iconCount = await cdp.eval(`Array.from(document.querySelectorAll('.character-thumbnail img')).filter(i => i.complete && i.naturalWidth > 0).length`);
    record('1. 目录角色列表与官方头像图标加载', iconCount >= 60, `icons=${iconCount}`);
    await sleep(600);
    await cdp.shot('01-catalog.png');

    const lib = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'library/index.json'), 'utf8'));
    const c1058 = lib.characters.find(c => c.id === '1058');
    const skelById = new Map(lib.skeletons.map(s => [s.id, s]));
    const pSlots = c1058.portraits.map((slot, i) => ({ slot, i, skel: slot.model ? skelById.get(slot.model) : null }));
    const l2dIdx = pSlots.findIndex(x => x.skel && String(x.skel.u).startsWith('L2D_'));
    const spIdx = pSlots.findIndex(x => x.skel && !String(x.skel.u).startsWith('L2D_'));
    const staticIdx = pSlots.findIndex(x => x.slot.file && !x.slot.model);

    // 2. Portrait Live2D
    await cdp.eval(`location.hash = '#characters/1058/presentation'; true`);
    await cdp.waitFor(`document.querySelectorAll('#portrait-forms button').length >= 5 && document.querySelectorAll('#role-motions button').length >= 5`, 30000, '1058 role view');
    await cdp.eval(`document.getElementById('role-portrait-motion').scrollIntoView({ block: 'center' }); true`);
    if (l2dIdx >= 0) {
      const phase = c1058.portraits[l2dIdx].phase;
      await cdp.eval(`document.getElementById(${JSON.stringify('portrait-form-' + phase)})?.click(); true`);
      await cdp.waitFor(`(() => { const h = document.getElementById('role-portrait-motion'); const p = h && h.__soulPlayer; return p && p.l2d && p.animations.length > 0; })()`, 60000, 'portrait Live2D loaded');
      const info = await cdp.eval(`(() => { const p = document.getElementById('role-portrait-motion').__soulPlayer; return { anims: p.animations.length, u: p.l2d ? 'l2d-ok' : '' }; })()`);
      record('2. 立绘面板渲染 Live2D 模型', info.anims > 0, `phase=${phase}, animations=${info.anims}`);
      await sleep(800);
      await cdp.shot('02-portrait-l2d.png');
    } else record('2. 立绘面板渲染 Live2D 模型', false, 'no L2D portrait slot');

    // 3. Portrait Spine
    if (spIdx >= 0) {
      const phase = c1058.portraits[spIdx].phase;
      await cdp.eval(`document.getElementById('role-portrait-motion').scrollIntoView({ block: 'center' }); document.getElementById(${JSON.stringify('portrait-form-' + phase)})?.click(); true`);
      await cdp.waitFor(`(() => { const p = document.getElementById('role-portrait-motion').__soulPlayer; return p && p.sp && p.animations.length > 0; })()`, 60000, 'portrait Spine loaded');
      record('3. 立绘面板渲染 Spine 模型', true, `phase=${phase}, anims=${await cdp.eval(`document.getElementById('role-portrait-motion').__soulPlayer.animations.length`)}`);
      await sleep(600);
      await cdp.shot('03-portrait-spine.png');
    } else record('3. 立绘面板渲染 Spine 模型', false, 'no spine portrait slot');

    // 4. Static half-body portrait
    if (staticIdx >= 0) {
      const phase = c1058.portraits[staticIdx].phase;
      await cdp.eval(`document.getElementById(${JSON.stringify('portrait-form-' + phase)})?.click(); true`);
      await cdp.waitFor(`(() => { const a = document.getElementById('role-art'); return a && !a.hidden && a.complete && a.naturalWidth > 0; })()`, 30000, 'static half-body image');
      record('4. 静态半身立绘渲染', true, `phase=${phase}`);
      await sleep(300);
      await cdp.shot('04-portrait-static.png');
    } else record('4. 静态半身立绘渲染', false, 'no static portrait slot');

    // 5. Dynamic CG (Spine) inline + animation switching
    const spMotionIdx = c1058.motions.findIndex(m => !String(m.u || '').startsWith('L2D_'));
    await cdp.eval(`document.getElementById('inline-motion-stage').scrollIntoView({ block: 'center' }); true`);
    await cdp.eval(`document.getElementById(${JSON.stringify('motion-tab-' + spMotionIdx)})?.click(); true`);
    await cdp.waitFor(`(() => { const s = document.getElementById('inline-motion-stage'); const p = s && s.__soulPlayer; return p && p.sp && s.getAttribute('aria-busy') === 'false' && p.animations.length > 0; })()`, 90000, 'Spine dynamic CG inline');
    const spAnim = await cdp.eval(`(() => { const p = document.getElementById('inline-motion-stage').__soulPlayer; const a = p.animations; return a.length; })()`);
    if (spAnim > 1) {
      await cdp.eval(`(() => { const s = document.getElementById('inline-animation-select'); s.value = s.options[1].value; s.dispatchEvent(new Event('change')); })()`);
      await sleep(400);
    }
    const curAnim = await cdp.eval(`document.getElementById('inline-motion-stage').__soulPlayer.currentAnim`);
    record('5. 动态 CG（Spine）内联渲染与动作切换', spAnim > 0, `motions=${c1058.motions.length}, anims=${spAnim}, current=${curAnim}`);
    await sleep(500);
    await cdp.shot('05-dynamic-cg-spine.png');

    // 6. Dynamic CG (Live2D) inline + action switch
    const l2dMotionIdx = c1058.motions.findIndex(m => String(m.u || '').startsWith('L2D_') && String(m.u) === 'L2D_ZhaoYun_ShuiYi_DMM#H');
    const l2dPick = l2dMotionIdx >= 0 ? l2dMotionIdx : c1058.motions.findIndex(m => String(m.u || '').startsWith('L2D_'));
    if (l2dPick >= 0) {
      await cdp.eval(`document.getElementById('inline-motion-stage').scrollIntoView({ block: 'center' }); document.getElementById(${JSON.stringify('motion-tab-' + l2dPick)})?.click(); true`);
      await cdp.waitFor(`(() => { const s = document.getElementById('inline-motion-stage'); const p = s && s.__soulPlayer; return p && p.l2d && s.getAttribute('aria-busy') === 'false' && p.animations.length > 0; })()`, 90000, 'L2D dynamic CG inline');
      await cdp.eval(`(() => { const p = document.getElementById('inline-motion-stage').__soulPlayer; const pick = p.animations.find(a => a !== 'idle') || p.animations[0]; const s = document.getElementById('inline-animation-select'); s.value = pick; s.dispatchEvent(new Event('change')); })()`);
      await sleep(600);
      const anims = await cdp.eval(`document.getElementById('inline-motion-stage').__soulPlayer.animations`);
      record('6. 动态 CG（Live2D）内联渲染与动作切换', anims.length > 0, `anims=${JSON.stringify(anims)}`);
      await sleep(400);
      await cdp.shot('06-dynamic-cg-l2d.png');

      // 7. Expand modal preview
      await cdp.eval(`document.getElementById('expand-motion').click(); true`);
      await cdp.waitFor(`(() => { const d = document.getElementById('motion-dialog'); const p = document.getElementById('motion-stage').__soulPlayer; return d.open && p && (p.l2d || p.sp) && p.animations.length > 0; })()`, 60000, 'motion modal loaded');
      const note = await cdp.eval(`document.getElementById('motion-note').textContent`);
      record('7. 动态 CG 放大鉴赏弹窗', true, `note=${note}`);
      await sleep(500);
      await cdp.shot('07-motion-modal.png');
      await closeAllDialogs(cdp);
      await cdp.waitFor(`!document.getElementById('motion-dialog').open`, 10000, 'motion dialog closed');
    } else {
      record('6. 动态 CG（Live2D）内联渲染与动作切换', false, 'no L2D motion');
      record('7. 动态 CG 放大鉴赏弹窗', false, 'skipped');
    }

    // 8. Static CG gallery & modal
    await cdp.eval(`document.getElementById('role-gallery-section').scrollIntoView({ block: 'start' }); true`);
    await cdp.waitFor(`(() => { const imgs = Array.from(document.querySelectorAll('#role-media .role-image img')); return imgs.length >= 5 && imgs.filter(i => i.complete && i.naturalWidth > 0).length >= 3; })()`, 30000, 'CG gallery thumbnails');
    await cdp.eval(`document.querySelector('#role-media .role-image').click(); true`);
    await cdp.waitFor(`(() => { const d = document.getElementById('image-dialog'), im = document.getElementById('cg-image'); return d.open && im.complete && im.naturalWidth > 0; })()`, 30000, 'CG modal image');
    record('8. 静态 CG 画廊与弹窗大图加载', true, `thumbnails=${await cdp.eval(`document.querySelectorAll('#role-media .role-image').length`)}`);
    await sleep(400);
    await cdp.shot('08-cg-modal.png');
    await closeAllDialogs(cdp);
    await cdp.waitFor(`!document.getElementById('image-dialog').open`, 10000, 'image dialog closed');

    // 9. Voices tab playback
    await cdp.eval(`location.hash = '#characters/1058/voices'; true`);
    await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length >= 5 && !document.getElementById('role-panel-voices').hidden`, 30000, 'voices tab');
    await cdp.eval(`document.querySelector('#role-voices .voice-choice').click(); true`);
    await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && !a.hidden && (a.src.includes('.m4a') || a.src.includes('/api/media/audio/')) && a.readyState >= 2; })()`, 60000, 'voice audio ready');
    await sleep(800);
    const vState = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { src: a.src.split('/').pop(), paused: a.paused, dur: a.duration, t: a.currentTime }; })()`);
    record('9. 角色语音列表与 .m4a 播放', vState.dur > 0, JSON.stringify(vState));
    await cdp.shot('09-voices.png');

    // Helper to run an ADV story test
    async function testStory(label, charId, categoryLabel, opts) {
      await cdp.eval(`location.hash = ${JSON.stringify('#characters/' + charId + '/stories')}; true`);
      await cdp.waitFor(`!document.getElementById('role-panel-stories').hidden && document.querySelectorAll('#role-stories .role-story-button').length > 0`, 30000, `${charId} stories tab`);
      if (categoryLabel) {
        await cdp.eval(`(() => { const b = Array.from(document.querySelectorAll('#story-filters .story-filter')).find(x => x.textContent.startsWith(${JSON.stringify(categoryLabel)})); if (b) b.click(); })()`);
        await sleep(300);
      }
      await cdp.eval(`${opts.buttonJs}; true`);
      await cdp.waitFor(`(() => { const r = document.querySelector('#story-reader .soul-adv'); return r && r.__soulStory && r.__soulStory.steps.length > 0 && r.querySelector('.soul-adv-text').textContent.trim().length > 0; })()`, 30000, `${label} ADV init`);
      const st0 = await cdp.eval(`(() => { const p = document.querySelector('#story-reader .soul-adv').__soulStory; return { steps: p.steps.length, title: p.data.title, text: p.textEl.textContent.slice(0, 40), hasBg: Boolean(p.bgImg.src), bgLoaded: p.bgImg.complete && p.bgImg.naturalWidth > 0, bgm: p.bgmAudio ? p.bgmAudio.src.split('/').pop() : '' }; })()`);
      // Wait bg image load if step0 bg exists
      if (st0.hasBg) await cdp.waitFor(`document.querySelector('#story-reader .soul-adv .soul-adv-bg').naturalWidth > 0`, 30000, `${label} bg image`);

      // Jump to a step with model or voice/bgm via jump select (public UI path)
      const j = opts.jumpIndex;
      if (j !== null && j !== undefined) {
        await cdp.eval(`(() => { const r = document.querySelector('#story-reader .soul-adv'); const sel = r.querySelector('.soul-adv-jump'); sel.value = ${JSON.stringify(String(j))}; sel.dispatchEvent(new Event('change')); })()`);
      }
      const res = { st0 };
      if (opts.expectModel) {
        await cdp.waitFor(`(() => { const p = document.querySelector('#story-reader .soul-adv').__soulStory; return Object.values(p.slots).some(r => r && (r.sp || r.l2d || (r.img && r.img.complete))); })()`, 60000, `${label} slot model render`);
        res.models = await cdp.eval(`(() => { const p = document.querySelector('#story-reader .soul-adv').__soulStory; return Object.entries(p.slots).filter(([,r]) => r).map(([k,r]) => k + ':' + r.kind); })()`);
      }
      if (opts.expectVoice) {
        await cdp.waitFor(`(() => { const p = document.querySelector('#story-reader .soul-adv').__soulStory; return p.voiceAudio && p.voiceAudio.src && p.voiceAudio.readyState >= 2; })()`, 30000, `${label} voice audio ready`);
        await sleep(500);
        res.voice = await cdp.eval(`(() => { const a = document.querySelector('#story-reader .soul-adv').__soulStory.voiceAudio; return { file: a.src.split('/').pop(), t: a.currentTime, paused: a.paused }; })()`);
      }
      res.bgmPlaying = await cdp.eval(`(() => { const a = document.querySelector('#story-reader .soul-adv').__soulStory.bgmAudio; return a ? { file: a.src.split('/').pop(), paused: a.paused, ready: a.readyState } : null; })()`);
      res.stepIndex = await cdp.eval(`Number(document.querySelector('#story-reader .soul-adv .soul-adv-stage').dataset.stepIndex)`);
      await sleep(600);
      if (opts.checkInside) res.checkInside = await cdp.eval(opts.checkInside);
      await cdp.shot(opts.shot);
      // Close & ensure clean teardown
      await cdp.eval(`document.querySelector('#story-dialog [data-close]').click(); true`);
      await cdp.waitFor(`!document.getElementById('story-dialog').open && document.querySelectorAll('#story-reader .soul-adv').length === 0`, 10000, `${label} dialog cleanup`);
      return res;
    }

    // 10. Normal ADV (羁绊剧情) with bg, model, BGM
    const story1 = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'library/stories/story-1058-1-1.json'), 'utf8'));
    const modelStep = story1.steps.findIndex(s => s.l || s.m || s.r || s.o);
    try {
      const r = await testStory('普通ADV', '1058', '羁绊剧情', {
        buttonJs: `document.querySelector('#role-stories .role-story-button').click()`,
        jumpIndex: modelStep, expectModel: true, expectVoice: false, shot: '10-adv-normal.png',
      });
      record('10. 普通 ADV：文本/背景图/立绘模型/BGM 渲染播放', r.st0.text.length > 0 && r.models?.length > 0, JSON.stringify({ steps: r.st0.steps, text: r.st0.text, models: r.models, bgm: r.bgmPlaying }));
    } catch (e) { record('10. 普通 ADV：文本/背景图/立绘模型/BGM 渲染播放', false, e.message); }

    // 11. R18 ADV (カミラ 角色 R18) with models/sfx
    try {
      const stR18Meta = lib.stories.find(s => s.id === 'story-1018-3-1');
      const stR18 = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'library', stR18Meta.file), 'utf8'));
      const r18ModelStep = stR18.steps.findIndex(s => s.l || s.m || s.r || s.o);
      const r = await testStory('R18 ADV', '1018', '角色 R18', {
        buttonJs: `document.querySelector('#role-stories .role-story-button').click()`,
        jumpIndex: r18ModelStep >= 0 ? r18ModelStep : 0, expectModel: r18ModelStep >= 0, expectVoice: false, shot: '11-adv-r18.png',
      });
      record('11. R18 ADV：剧本/立绘槽位/音效渲染播放', r.st0.text.length > 0, JSON.stringify({ steps: r.st0.steps, text: r.st0.text, models: r.models || [], bgm: r.bgmPlaying }));
    } catch (e) { record('11. R18 ADV：剧本/立绘槽位/音效渲染播放', false, e.message); }

    // 12. Voiced story (extra activity story with highest voiceTotal) — verifies ADV voice playback
    try {
      const vMeta = lib.stories.filter(s => (s.voiceTotal || 0) > 0).sort((a, b) => b.voiceTotal - a.voiceTotal)[0];
      if (vMeta) {
        const stV = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'library', vMeta.file), 'utf8'));
        const vIdx = stV.steps.findIndex(s => s.voice);
        const r = await testStory('配音番外', vMeta.character, '活动与番外', {
          buttonJs: `(() => { const b = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(x => x.textContent === ${JSON.stringify(vMeta.title)}); (b || document.querySelector('#role-stories .role-story-button')).click(); })()`,
          jumpIndex: vIdx, expectModel: false, expectVoice: true, shot: '12-adv-voice.png',
        });
        record('12. ADV 剧情语音播放（.m4a AudioClip）', Boolean(r.voice && r.voice.file.includes('.m4a')), JSON.stringify(r.voice));
      } else record('12. ADV 剧情语音播放（.m4a AudioClip）', false, 'no voiced story in index');
    } catch (e) { record('12. ADV 剧情语音播放（.m4a AudioClip）', false, e.message); }

    // 13-15. Lazy on-demand serving for an UNCOLLECTED character (no prior /api/collect)
    const uncollected = lib.characters.find(c => !['1058', '1018'].includes(c.id) && (c.cg || []).length >= 2 && (c.voices || []).length >= 2 && c.portraits.some(p => p.file && !p.model));
    if (uncollected) {
      try {
        const stPhase = uncollected.portraits.find(p => p.file && !p.model).phase;
        await cdp.eval(`location.hash = ${JSON.stringify('#characters/' + uncollected.id + '/presentation')}; true`);
        await cdp.waitFor(`document.querySelectorAll('#portrait-forms button').length >= 2 && document.getElementById('role-title').textContent.length > 0 && !document.getElementById('role-title').textContent.startsWith(${JSON.stringify('カミラ')})`, 30000, 'uncollected role view');
        await cdp.waitFor(`(() => { const t = document.getElementById('role-title'); return t && t.textContent === ${JSON.stringify(uncollected.name)} || (t && document.getElementById('portrait-form-' + ${JSON.stringify(stPhase)})); })()`, 20000, 'uncollected title settled');
        await cdp.eval(`(() => { const b = document.getElementById(${JSON.stringify('portrait-form-' + stPhase)}); if (b && b.getAttribute('aria-selected') !== 'true') b.click(); })()`);
        await cdp.waitFor(`(() => { const a = document.getElementById('role-art'); return a && !a.hidden && a.complete && a.naturalWidth > 0 && a.src.includes('/api/media/image'); })()`, 120000, 'lazy static portrait');
        record('13. 未预下载角色：静态立绘按需拉取显示', true, `char=${uncollected.id}, phase=${stPhase}, src=${await cdp.eval(`document.getElementById('role-art').src.slice(0, 90)`)}`);

        await cdp.eval(`document.getElementById('role-gallery-section').scrollIntoView({ block: 'start' }); true`);
        await cdp.waitFor(`(() => { const imgs = Array.from(document.querySelectorAll('#role-media .role-image img')); return imgs.length >= 2 && imgs.filter(i => i.complete && i.naturalWidth > 0).length >= 2; })()`, 120000, 'lazy CG thumbnails');
        await cdp.eval(`document.querySelector('#role-media .role-image').click(); true`);
        await cdp.waitFor(`(() => { const d = document.getElementById('image-dialog'), im = document.getElementById('cg-image'); return d.open && im.complete && im.naturalWidth > 0; })()`, 60000, 'lazy CG modal');
        record('14. 未预下载角色：静态 CG 画廊与弹窗按需拉取', true, `char=${uncollected.id}, cg=${uncollected.cg.length}`);
        await closeAllDialogs(cdp);

        await cdp.eval(`location.hash = ${JSON.stringify('#characters/' + uncollected.id + '/voices')}; true`);
        await cdp.waitFor(`document.querySelectorAll('#role-voices .voice-choice').length >= 1 && !document.getElementById('role-panel-voices').hidden`, 30000, 'uncollected voices tab');
        await cdp.eval(`document.querySelector('#role-voices .voice-choice').click(); true`);
        await cdp.waitFor(`(() => { const a = document.getElementById('role-voice-player'); return a && !a.hidden && a.readyState >= 2 && a.duration > 0; })()`, 120000, 'lazy voice playback');
        await sleep(500);
        const lazyV = await cdp.eval(`(() => { const a = document.getElementById('role-voice-player'); return { paused: a.paused, dur: a.duration, t: a.currentTime }; })()`);
        record('15. 未预下载角色：语音按需解包并播放', lazyV.dur > 0, JSON.stringify(lazyV));
      } catch (e) {
        for (const n of [13, 14, 15]) if (!results.some(r => r.name.startsWith(n + '.'))) record(`${n}. 未预下载角色按需拉取`, false, e.message);
      }
    } else {
      record('13. 未预下载角色：静态立绘按需拉取显示', false, 'no candidate character');
    }

    // 16. Multi-layer dynamic CG composite (bg+main) renders character together with room and populates animations
    try {
      const c1004 = lib.characters.find(c => c.id === '1004');
      const multiIdx = c1004.motions.findIndex(m => m.u === 'SP_YeLianna_SiFu_DMM#H');
      await cdp.eval(`location.hash = '#characters/1004/presentation'; true`);
      await cdp.waitFor(`document.getElementById(${JSON.stringify('motion-tab-' + multiIdx)})`, 30000, '1004 motion tab');
      await cdp.eval(`document.getElementById('inline-motion-stage').scrollIntoView({ block: 'center' }); document.getElementById(${JSON.stringify('motion-tab-' + multiIdx)})?.click(); true`);
      await cdp.waitFor(`(() => { const s = document.getElementById('inline-motion-stage'); const p = s && s.__soulPlayer; return p && p.sp && s.getAttribute('aria-busy') === 'false' && p.layerObjs && p.layerObjs.length >= 2; })()`, 120000, 'multi-layer composite loaded');
      await sleep(1200);
      const mInfo = await cdp.eval(`(() => { const p = document.getElementById('inline-motion-stage').__soulPlayer; return { layers: p.layerObjs.map(x => x.role + ':' + x.kind), anims: p.animations, roles: p.layerObjs.filter(x => x.role !== 'fg').length }; })()`);
      const selCount = await cdp.eval(`document.getElementById('inline-animation-select').options.length`);
      await cdp.shot('16-multilayer-yeliana.png');
      record('16. 动态 CG 多图层合成（背景+人物同屏渲染）与动作列表', mInfo.layers.length >= 2 && mInfo.anims.includes('talk_start') && selCount === mInfo.anims.length, JSON.stringify({ ...mInfo, selCount }));
    } catch (e) { record('16. 动态 CG 多图层合成（背景+人物同屏渲染）与动作列表', false, e.message); }

    // 17. ADV full-screen H Live2D model covers the stage viewport
    try {
      const r = await testStory('ADV全屏H模型', '1004', '角色 R18', {
        buttonJs: `(() => { const b = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(x => x.textContent.includes('角色 R18 1')) || document.querySelector('#role-stories .role-story-button'); b.click(); })()`,
        jumpIndex: 39, expectModel: true, expectVoice: false, shot: '17-adv-hscene-fill.png',
        checkInside: `(() => { const p = document.querySelector('#story-reader .soul-adv').__soulStory; const sRect = p.stage.getBoundingClientRect(); const cRect = p.app.view.getBoundingClientRect(); const r = p.slots.o; if (!r || !r.scene) return { ok: false, why: 'no scene slot' }; const obj = r.l2d ? r.l2d.display : r.sp; p.layout(); const b = obj.getBounds(); return { ok: b.width >= sRect.width * 0.98 && b.height >= sRect.height * 0.98 && (Math.abs((b.x + b.width/2) - (cRect.left + cRect.width/2)) < sRect.width * 0.05 || Math.abs((b.x + b.width/2) - (cRect.width/2)) < sRect.width * 0.05), slotW: b.width, stageW: sRect.width, slotH: b.height, stageH: sRect.height, alpha: r.holder.alpha }; })()`,
      });
      record('17. ADV 全屏 H 动态 CG 铺满视口（cover 居中、不变暗）', Boolean(r.checkInside && r.checkInside.ok && r.checkInside.alpha === 1), JSON.stringify(r.checkInside));
    } catch (e) { record('17. ADV 全屏 H 动态 CG 铺满视口（cover 居中、不变暗）', false, e.message); }

    // 18. No uncaught JS exceptions
    const realErrors = cdp.consoleErrors.filter(e => !/favicon|404 \(Not Found\)/i.test(e));
    record('16. 运行期间 0 未捕获 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 2).join(' | ') || `console.error=${realErrors.length}${realErrors.length ? ': ' + realErrors.slice(0, 2).join(' | ') : ''}`);
  } catch (err) {
    record('E2E 执行中断', false, String(err?.message || err));
    if (cdp) await cdp.shot('99-error.png').catch(() => {});
  } finally {
    cdp?.close();
    killTree(chrome);
    killTree(server);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

run();
