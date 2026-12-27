// Standalone E2E verification for games/agentx against an isolated temp server + standalone Chrome.
// Run: node --import tsx games/agentx/tools/e2e.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { createServer } = require(path.join(ROOT, 'app/server.ts'));
const { buildViewer } = require(path.join(ROOT, 'tools/build-viewer.ts'));
const { closeUnityWorkers } = require(path.join(ROOT, 'games/agentx/src/index.ts'));

const PORT = 8823;
const CDP_PORT = 9446;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(os.tmpdir(), 'agentx-shots');
const DATA_ROOT = path.join(os.tmpdir(), 'agentx-e2e-data');

fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
const exceptions = [];
let chromeProc = null;
let ws = null;
let server = null;
let targetWsUrl = null;

function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 220)}` : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 45000, interval = 400, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) { lastErr = e; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

function cdpSend(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++cdpSend.id;
    const handler = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) {
        ws.removeEventListener('message', handler);
        if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      }
    };
    ws.addEventListener('message', handler);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
cdpSend.id = 0;

async function evalJs(expression, timeoutMs = 90000) {
  const res = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs });
  if (res.exceptionDetails) {
    throw new Error(`页面执行异常: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
  }
  return res.result?.value;
}

async function shot(filename, clipSelector) {
  let clip;
  if (clipSelector) {
    const rect = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(clipSelector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(innerWidth - Math.max(0, r.left), r.width), height: Math.min(innerHeight - Math.max(0, r.top), r.height), scale: 1 };
    })()`);
    if (rect && rect.width > 10 && rect.height > 10) clip = rect;
  }
  const res = await cdpSend('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}), captureBeyondViewport: false });
  const file = path.join(SHOTS, filename);
  fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
  return file;
}

async function main() {
  buildViewer({ ids: ['agentx'], shell: false });

  // Fresh project folder under temp dataRoot with cached bundles linked for speed.
  const projDir = path.join(DATA_ROOT, 'agentx');
  fs.rmSync(projDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(projDir, 'library'), { recursive: true });
  const smokeRoot = path.join(os.tmpdir(), 'agentx-smoke');
  if (fs.existsSync(path.join(smokeRoot, 'cache'))) {
    fs.symlinkSync(path.join(smokeRoot, 'cache'), path.join(projDir, 'cache'), 'junction');
  }
  if (fs.existsSync(path.join(smokeRoot, 'library', 'media'))) {
    fs.cpSync(path.join(smokeRoot, 'library', 'media'), path.join(projDir, 'library', 'media'), { recursive: true });
  }

  server = createServer({ dataRoot: DATA_ROOT });
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));

  const chromeCandidates = [
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ];
  const chromeExe = chromeCandidates.find(p => fs.existsSync(p));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agentx-chrome-'));
  chromeProc = spawn(chromeExe, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userData}`,
    '--window-size=1440,1050',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--autoplay-policy=no-user-gesture-required',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    'about:blank',
  ], { stdio: 'ignore' });

  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).catch(() => null);
    if (!r || !r.ok) return false;
    const list = await r.json();
    const page = list.find(t => t.type === 'page');
    if (page) targetWsUrl = page.webSocketDebuggerUrl;
    return Boolean(targetWsUrl);
  }, 30000, 400, 'Chrome CDP 就绪');

  ws = new WebSocket(targetWsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'unknown');
    }
  });
  await cdpSend('Page.enable');
  await cdpSend('Runtime.enable');
  await cdpSend('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1050, deviceScaleFactor: 1, mobile: false });

  await cdpSend('Page.navigate', { url: `${BASE}/games/agentx/` });
  await waitFor(() => evalJs(`document.querySelectorAll('#catalog > *').length`), 45000, 500, '角色目录加载');
  const cardCount = await evalJs(`document.querySelectorAll('#catalog > *').length`);
  record('目录加载 41 角色 + 总览卡片', cardCount === 42, `卡片数=${cardCount}`);
  await waitFor(() => evalJs(`Array.from(document.querySelectorAll('#catalog .character-thumbnail img[src]')).filter(i => i.complete && i.naturalWidth > 50).length >= 6`), 90000, 500, '角色头像缩略图加载');
  const shotCatalog = await shot('01-catalog.png');
  record('截图：角色目录（含已加载头像）', fs.statSync(shotCatalog).size > 10000, shotCatalog);

  // Character 4001 portrait (Spine 4.1).
  await evalJs(`location.hash = '#characters/4001/presentation'`);
  await waitFor(() => evalJs(`(() => {
    const host = document.getElementById('role-portrait-motion');
    return host && host.getAttribute('aria-busy') === 'false' && Boolean(host.__axPlayer && host.__axPlayer.sp);
  })()`), 90000, 500, '立绘 Spine 骨骼加载完成');
  await evalJs(`document.getElementById('role-portrait-motion').scrollIntoView({ block: 'center' }); true`);
  await sleep(1500);
  const spineInfo = await evalJs(`(() => {
    const p = document.getElementById('role-portrait-motion').__axPlayer;
    const sel = document.querySelector('#role-portrait-motion .ax-anim-select');
    return { hasSp: Boolean(p && p.sp), anims: p?.sp?.skeleton?.data?.animations?.length || 0, selCount: sel?.options?.length || 0, curAnim: p?.currentAnimation || '' };
  })()`);
  record('Spine 4.1 立绘骨骼与动作列表就绪', spineInfo.hasSp && spineInfo.anims >= 1, JSON.stringify(spineInfo));
  const curBefore = spineInfo.curAnim;
  const selSwitch = await evalJs(`(() => {
    const p = document.getElementById('role-portrait-motion').__axPlayer;
    const sel = document.querySelector('#role-portrait-motion .ax-anim-select');
    if (!sel || sel.options.length < 2) return sel ? sel.value : null;
    const other = Array.from(sel.options).map(o => o.value).find(v => v !== p.currentAnimation) || sel.options[0].value;
    sel.value = other;
    sel.dispatchEvent(new Event('change'));
    return sel.value;
  })()`);
  await sleep(300);
  const curAfter = await evalJs(`document.getElementById('role-portrait-motion').__axPlayer?.currentAnimation`);
  record('下拉切换立绘骨骼动作生效', curAfter === selSwitch && Boolean(selSwitch) && curAfter !== curBefore, `${selSwitch} / ${curAfter}（原 ${curBefore}）`);
  const shotPortrait = await shot('02-portrait.png');
  record('截图：立绘页签', fs.statSync(shotPortrait).size > 10000, shotPortrait);

  // Inline dynamic CG video (motion tab).
  await evalJs(`(() => {
    document.getElementById('inline-motion-stage').scrollIntoView({ block: 'center' });
    const first = document.querySelector('#role-motions button[data-motion-file]');
    if (first) first.click();
    return true;
  })()`);
  try {
    await waitFor(() => evalJs(`(() => {
      const st = document.getElementById('inline-motion-stage');
      const v = st && st.querySelector('video');
      if (v && v.readyState >= 2 && v.videoWidth > 0) return true;
      if (st && st.getAttribute('aria-busy') === 'false') {
        const retry = document.getElementById('inline-motion-retry');
        if (retry && !retry.hidden) { retry.click(); return false; }
        if (!v) document.querySelector('#role-motions button[data-motion-file]')?.click();
      }
      return false;
    })()`), 60000, 800, '内联动态 CG 视频加载');
  } catch (e) {
    const dbg = await evalJs(`(() => {
      const st = document.getElementById('inline-motion-stage');
      const v = st && st.querySelector('video');
      const p = st && st.__axPlayer;
      return { busy: st?.getAttribute('aria-busy'), html: st?.innerHTML?.slice(0, 400), hasP: Boolean(p), mode: p?.mode, pErr: p?._lastLoadErr || null, hasV: Boolean(v), vSrc: v?.src, vReady: v?.readyState, vErr: v?.error ? v.error.code : null, msg: document.getElementById('inline-motion-message')?.textContent, hash: location.hash };
    })()`);
    console.error('inline motion debug:', JSON.stringify({ dbg, exceptions: exceptions.slice(-10) }));
    throw e;
  }
  await sleep(1200);
  const vidState = await evalJs(`(() => { const v = document.querySelector('#inline-motion-stage video'); return { w: v.videoWidth, h: v.videoHeight, t: v.currentTime, paused: v.paused }; })()`);
  record('动态 CG 视频解码播放中', vidState.w > 100 && vidState.h > 100 && !vidState.paused, JSON.stringify(vidState));
  const shotMotion = await shot('03-motion-video.png');
  record('截图：动态 CG 内联视频', fs.statSync(shotMotion).size > 10000, shotMotion);

  // Static CG gallery dialog.
  await evalJs(`(() => {
    const btn = document.querySelector('#role-media button.role-image');
    if (btn) btn.click();
    return true;
  })()`);
  await waitFor(() => evalJs(`(() => { const d = document.getElementById('image-dialog'); const i = document.getElementById('cg-image'); return d.open && i && i.complete && i.naturalWidth > 100; })()`), 60000, 400, '静态 CG 大图对话框');
  const cgDims = await evalJs(`(() => { const i = document.getElementById('cg-image'); return i.naturalWidth + 'x' + i.naturalHeight; })()`);
  record('静态 CG 大图原生对话框打开并加载完成', true, cgDims);
  const shotCg = await shot('04-static-cg.png');
  record('截图：静态 CG 大图', fs.statSync(shotCg).size > 10000, shotCg);
  await evalJs(`document.getElementById('image-dialog').close(); true`);

  // Voices tab.
  await evalJs(`document.getElementById('role-tab-voices').click(); true`);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-voices .ax-voice-btn').length`), 20000, 300, '语音按钮渲染');
  const voiceBtnCount = await evalJs(`document.querySelectorAll('#role-voices .ax-voice-btn').length`);
  await evalJs(`document.querySelector('#role-voices .ax-voice-btn').click(); true`);
  await waitFor(() => evalJs(`(() => { const p = document.getElementById('role-voice-player'); return p && p.src && !p.hidden; })()`), 60000, 400, '语音音频源解析播放');
  const vAudio = await evalJs(`(() => { const p = document.getElementById('role-voice-player'); return { src: p.src.slice(-60), readyState: p.readyState, dur: p.duration }; })()`);
  record('角色语音点击实时解包并设置播放器源', voiceBtnCount > 20 && Boolean(vAudio.src), `按钮=${voiceBtnCount} ${JSON.stringify(vAudio)}`);
  const shotVoices = await shot('05-voices.png');
  record('截图：语音分组页签', fs.statSync(shotVoices).size > 10000, shotVoices);

  // H story ADV.
  const hMeta = await evalJs(`fetch('/games/agentx/library/index.json').then(r => r.json()).then(lib => {
    const s = lib.stories.find(x => x.id === 'g-400101') || lib.stories.find(x => x.category === 'h');
    return { id: s.id, title: s.title, character: s.character };
  })`);
  await evalJs(`location.hash = '#characters/${hMeta.character}/stories'`);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-stories .role-story-button').length > 5`), 20000, 300, '剧情列表加载');
  const clickedH = await evalJs(`(() => {
    const title = ${JSON.stringify(hMeta.title)};
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent === title || b.textContent.startsWith(title));
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  record(`H 剧情（未解锁）可直接点击打开：${hMeta.id}`, clickedH);
  await waitFor(() => evalJs(`document.getElementById('story-dialog').open && Boolean(window.__axLastStory && window.__axLastStory.doc)`), 60000, 400, 'ADV 播放器挂载');
  await evalJs(`window.__axLastStory.goTo(2); true`);
  await sleep(2200);
  const hText = await evalJs(`({ text: document.querySelector('.ax-text')?.textContent?.slice(0, 50), spk: document.querySelector('.ax-speaker')?.textContent })`);
  record('ADV 文本框显示日文/简中剧情文本', Boolean(hText && hText.text && hText.text.length > 0), JSON.stringify(hText));

  const hBgIdx = await evalJs(`(() => { const steps = window.__axLastStory.doc.steps; return steps.findIndex(s => s.bg); })()`);
  if (hBgIdx >= 0) {
    await evalJs(`window.__axLastStory.goTo(${hBgIdx}); true`);
    await waitFor(() => evalJs(`(() => { const i = document.querySelector('.ax-bg'); return i && i.complete && i.naturalWidth > 100; })()`), 90000, 500, 'H 剧情 HCG 差分背景加载');
    await sleep(800);
    const shotHSpine = await shot('06-h-story-cg-bg.png', '.ax-stage');
    record('截图：H 剧情 HCG 差分背景舞台（官方无立绘布局）', fs.statSync(shotHSpine).size > 10000, shotHSpine);
  }

  const hVidIdx = await evalJs(`(() => { const steps = window.__axLastStory.doc.steps; return steps.findIndex(s => s.video && s.video.key && s.video.loop); })()`);
  record('H 剧情包含 HCG 循环视频步骤', hVidIdx >= 0, `index=${hVidIdx}`);
  if (hVidIdx >= 0) {
    await evalJs(`window.__axLastStory.goTo(${hVidIdx}); true`);
    await waitFor(() => evalJs(`(() => { const v = document.querySelector('.ax-video'); return v && v.style.display === 'block' && v.readyState >= 2; })()`), 120000, 500, 'HCG 剧情循环视频加载');
    await sleep(1500);
    const advVid = await evalJs(`(() => { const v = document.querySelector('.ax-video'); return { w: v.videoWidth, h: v.videoHeight, t: v.currentTime, loop: v.loop }; })()`);
    record('ADV 内 HCG WebM 视频正在播放', advVid.w > 100 && advVid.loop, JSON.stringify(advVid));
    const shotHVid = await shot('07-h-story-video.png', '.ax-stage');
    record('截图：H 剧情动态 HCG 视频', fs.statSync(shotHVid).size > 10000, shotHVid);
  }
  await evalJs(`document.getElementById('story-dialog').close(); true`);

  // Multi-character main story.
  const mainMeta = await evalJs(`fetch('/games/agentx/library/index.json').then(r => r.json()).then(lib => {
    const s = lib.stories.find(x => x.category === 'main' && x.characters && x.characters.length >= 2);
    return { id: s.id, title: s.title, character: s.character };
  })`);
  await evalJs(`location.hash = '#characters/${mainMeta.character}/stories'`);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-stories .role-story-button').length > 5`), 20000, 300, '主线剧情列表加载');
  await waitFor(() => evalJs(`(() => {
    const title = ${JSON.stringify(mainMeta.title)};
    const id = ${JSON.stringify(mainMeta.id)};
    if (document.getElementById('story-dialog').open && window.__axLastStory?.doc?.id === id) return true;
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent === title || b.textContent.startsWith(title));
    if (btn) btn.click();
    return false;
  })()`), 60000, 600, '主线 ADV 挂载');
  const mSlotIdx = await evalJs(`(() => { const steps = window.__axLastStory.doc.steps; return steps.findIndex(s => s.slots && s.slots.length >= 2); })()`);
  if (mSlotIdx >= 0) {
    await evalJs(`window.__axLastStory.goTo(${mSlotIdx}); true`);
    await waitFor(() => evalJs(`Array.from(window.__axLastStory.actors.values()).filter(a => a.sp).length >= 2`), 90000, 500, '主线多角色立绘同屏');
    await sleep(1500);
    const shotMain = await shot('08-main-multi-spine.png', '.ax-stage');
    record('主线多角色未解锁剧本与多立绘舞台渲染', fs.statSync(shotMain).size > 10000, shotMain);
  } else {
    record('主线剧本存在多角色同框步骤', false, mainMeta.id);
  }
  await evalJs(`document.getElementById('story-dialog').close(); true`);

  // Branching chat story.
  const chatMeta = await evalJs(`fetch('/games/agentx/library/index.json').then(r => r.json()).then(lib => {
    const s = lib.stories.find(x => x.id === 'c-300101') || lib.stories.find(x => x.category === 'chat');
    return { id: s.id, title: s.title, character: s.character };
  })`);
  await evalJs(`location.hash = '#characters/${chatMeta.character}/stories'`);
  await waitFor(() => evalJs(`document.querySelectorAll('#role-stories .role-story-button').length > 5`), 20000, 300, '私密聊天所属角色剧情列表');
  const clickedChat = await evalJs(`(() => {
    const title = ${JSON.stringify(chatMeta.title)};
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent === title || b.textContent.startsWith(title));
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  record(`私密聊天剧情直接打开（${chatMeta.id}）`, clickedChat);
  await waitFor(() => evalJs(`(() => {
    const id = ${JSON.stringify(chatMeta.id)};
    if (document.getElementById('story-dialog').open && window.__axLastChat?.doc?.id === id) return true;
    const title = ${JSON.stringify(chatMeta.title)};
    const btn = Array.from(document.querySelectorAll('#role-stories .role-story-button')).find(b => b.textContent === title || b.textContent.startsWith(title));
    if (btn) btn.click();
    return false;
  })()`), 60000, 600, '聊天播放器挂载');
  // Jump to first gallery bubble node to verify inline CG image in chat message.
  const gNodeId = await evalJs(`window.__axLastChat.doc.nodes.find(n => n.gallery)?.id ?? -1`);
  if (gNodeId >= 0) {
    await evalJs(`window.__axLastChat.visitNode(${gNodeId}); true`);
    await waitFor(() => evalJs(`(() => { const i = document.querySelector('.ax-bubble-cg img'); return i && i.complete && i.naturalWidth > 100; })()`), 60000, 400, '聊天内嵌图片 CG 加载');
  }

  await evalJs(`document.querySelector('.ax-chat-cg-thumb')?.click(); true`);
  await waitFor(() => evalJs(`(() => { const i = document.querySelector('.ax-lightbox img'); return i && i.complete && i.naturalWidth > 100; })()`), 60000, 400, '聊天奖励 CG 预览');
  const shotChatCg = await shot('09-chat-reward-cg.png');
  record('截图：聊天结局奖励 CG 大图预览', fs.statSync(shotChatCg).size > 10000, shotChatCg);
  await evalJs(`document.querySelector('.ax-lightbox')?.click(); true`);

  const sawChoices = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 14; i++) {
      if (document.querySelectorAll('.ax-chat-choice').length) return true;
      window.__axLastChat.continueNext();
      await sleep(550);
    }
    return document.querySelectorAll('.ax-chat-choice').length > 0;
  })()`);
  record('聊天分支选项出现（可交互）', sawChoices);
  const beforeBubbles = await evalJs(`document.querySelectorAll('.ax-bubble').length`);
  if (sawChoices) {
    await evalJs(`document.querySelector('.ax-chat-choice').click(); true`);
    await sleep(1400);
  }
  const afterBubbles = await evalJs(`document.querySelectorAll('.ax-bubble').length`);
  record('点击分支选项后追加玩家与角色气泡', afterBubbles > beforeBubbles, `bubbles ${beforeBubbles} -> ${afterBubbles}`);
  const shotChat = await shot('10-chat-bubbles.png');
  record('截图：私密聊天分支气泡界面', fs.statSync(shotChat).size > 10000, shotChat);
  await evalJs(`document.getElementById('story-dialog').close(); true`);

  // Batch collect API.
  const coll = await evalJs(`(async () => {
    const r = await fetch('/games/agentx/api/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['4028'], scope: 'portraits' })
    });
    const body = await r.json();
    let st = null;
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await new Promise(res => setTimeout(res, 1000));
      st = await (await fetch('/games/agentx/api/status')).json();
      if (st.state !== 'running') break;
    }
    const m = await fetch('/games/agentx/api/media-resolve?k=icon&u=4028');
    return { postStatus: r.status, postBody: body, finalState: st?.state, checked: st?.checked, targets: st?.targets, iconOk: m.ok };
  })()`);
  record('POST /api/collect 批量下载（4028 立绘）与进度状态闭环', coll.postStatus === 202 && coll.finalState === 'ready' && coll.iconOk, JSON.stringify(coll).slice(0, 260));

  record('浏览器无未捕获 JS 异常（0）', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
  const failed = results.filter(r => !r.ok);
  console.log(`\nE2E 汇总：${results.length - failed.length}/${results.length} 通过，截图目录：${SHOTS}`);
  if (failed.length) process.exitCode = 1;
}

main().catch(e => {
  console.error('E2E fatal:', e);
  process.exitCode = 1;
}).finally(async () => {
  try { if (ws) ws.close(); } catch { /* ignore */ }
  try { if (chromeProc) chromeProc.kill('SIGKILL'); } catch { /* ignore */ }
  try { if (server) await new Promise(r => server.close(r)); } catch { /* ignore */ }
  closeUnityWorkers();
  setTimeout(() => process.exit(process.exitCode || 0), 1000).unref();
});
