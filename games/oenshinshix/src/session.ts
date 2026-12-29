/** 会话参数解析与浏览器控制台提取脚本（纯模块，无 Node 依赖，同时供服务端与前端 profile 使用）。 */

export interface GameSession {
  accessToken: string;
  gameToken: string;
}

export const DEFAULT_API_BASE = 'https://prod-pcr.senkoi-online.com';

/** accessToken 在服务端按 `:` 分段解析（时间戳:用户ID:签名）；缺段时服务端会报 Undefined offset: 1。 */
function cleanAccessToken(value: unknown): string {
  let s = String(value || '').trim().replace(/^["']+|["']+$/g, '');
  for (let i = 0; i < 3 && /%(?:25|3a)/i.test(s); i++) {
    try { s = decodeURIComponent(s); } catch { break; }
  }
  return s.trim().replace(/^["']+|["']+$/g, '');
}

function validSessionTokens(a: unknown, g: unknown): GameSession | null {
  const accessToken = cleanAccessToken(a);
  const gameToken = String(g || '').trim().replace(/^["']+|["']+$/g, '');
  if (!/^\d{6,14}:\d{1,20}:[0-9a-f]{24,}$/i.test(accessToken)) return null;
  if (!/^[0-9a-f]{32,128}$/i.test(gameToken)) return null;
  return { accessToken, gameToken };
}

function validPair(a: unknown, g: unknown): GameSession | null {
  return validSessionTokens(a, g);
}

function headersObjectToPair(h: unknown): GameSession | null {
  if (Array.isArray(h)) {
    const map: Record<string, string> = {};
    for (const item of h) {
      if (Array.isArray(item)) map[String(item[0] || '').toLowerCase()] = String(item[1] || '').trim();
      else if (item && typeof item === 'object') map[String((item as { name?: unknown }).name || '').toLowerCase()] = String((item as { value?: unknown }).value || '').trim();
    }
    return validPair(map['x-access-token'], map['x-game-token']);
  }
  if (h && typeof h === 'object') {
    const lower: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) lower[k.toLowerCase()] = v;
    return validPair(lower['x-access-token'], lower['x-game-token']);
  }
  return null;
}

export function parseSessionInput(input: unknown): GameSession | null {
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    const direct = validPair(obj.accessToken || obj.access_token || obj['x-access-token'] || obj['X-Access-Token'],
      obj.gameToken || obj.game_token || obj['x-game-token'] || obj['X-Game-Token']);
    if (direct) return direct;
    const fromHeaders = headersObjectToPair(obj.headers);
    if (fromHeaders) return fromHeaders;
    for (const nested of [obj.session, obj.data]) {
      if (nested && typeof nested === 'object') {
        const sub = parseSessionInput(nested);
        if (sub) return sub;
      }
    }
    return null;
  }

  const text = String(input || '').trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const parsed = parseSessionInput(JSON.parse(text));
      if (parsed) return parsed;
    } catch { /* fall through */ }
  }
  try {
    const u = new URL(text, DEFAULT_API_BASE);
    const vUrl = validPair(u.searchParams.get('accessToken'), u.searchParams.get('gameToken'));
    if (vUrl) return vUrl;
  } catch { /* not a URL */ }

  const clean = text.replace(/^﻿/, '');
  const at = clean.match(/(?:x-access-token|accessToken|access_token)\s*["']?\s*[:=]\s*["']?([0-9A-Za-z:_.%=-]{30,500})/i);
  const gt = clean.match(/(?:x-game-token|gameToken|game_token)\s*["']?\s*[:=]\s*["']?([0-9a-f]{32,128})/i);
  return validPair(at?.[1], gt?.[1]);
}

/**
 * 在已登录游戏页 Console 执行的会话提取脚本。
 * 结果全部在当前页面悬浮弹窗显示（不 console.log / alert）；
 * 主动读取游戏客户端/页面 iframe 参数，并通过官方接口主动验证（HTTP 200 且 code:1000）后才显示绿色通过状态。
 */
export const CONSOLE_SNIPPET = String.raw`
(function(){
  if (window.__osTokenCleanup) { try { window.__osTokenCleanup(); } catch (e) {} }
  var closed = false, finished = false, timer = null, retryTimer = null;
  var box = null, statusEl = null, ta = null, copyBtn = null, headEl = null;
  var clientAC = null;

  function decodeDeep(s) {
    s = String(s || '').trim().replace(/^["']+|["']+$/g, '');
    for (var i = 0; i < 3 && /%(?:25|3a)/i.test(s); i++) {
      try { s = decodeURIComponent(s); } catch (e) { break; }
    }
    return s.trim().replace(/^["']+|["']+$/g, '');
  }

  // accessToken 必须是「时间戳:用户ID:签名」三段结构；缺冒号或混配时服务端必报 Undefined offset
  function valid(a, g) {
    a = decodeDeep(a);
    g = String(g || '').trim().replace(/^["']+|["']+$/g, '');
    if (!/^\d{6,14}:\d{1,20}:[0-9a-f]{24,}$/i.test(a)) return null;
    if (!/^[0-9a-f]{32,128}$/i.test(g)) return null;
    return { accessToken: a, gameToken: g };
  }

  function fromHeaders(h) {
    var a = '', g = '';
    try {
      if (h && typeof h.forEach === 'function') {
        h.forEach(function(v, k) {
          k = String(k).toLowerCase();
          if (k === 'x-access-token') a = v;
          if (k === 'x-game-token') g = v;
        });
      } else if (h) {
        for (var key in h) {
          if (!Object.prototype.hasOwnProperty.call(h, key)) continue;
          var kl = String(key).toLowerCase();
          if (kl === 'x-access-token') a = h[key];
          if (kl === 'x-game-token') g = h[key];
        }
      }
    } catch (e) {}
    return valid(a, g);
  }

  function apiBase(fallback) {
    var b = fallback || '';
    if (clientAC && clientAC.baseUrl) b = clientAC.baseUrl;
    if (!b) { try { if (typeof window.api_root === 'function') b = window.api_root(); } catch (e) {} }
    return String(b || 'https://prod-pcr.senkoi-online.com').replace(/\/+$/, '');
  }

  function collectCandidates() {
    var out = [], seen = {};
    function push(p, base, tag) {
      if (!p) return;
      var key = p.accessToken + '|' + p.gameToken;
      if (seen[key]) return;
      seen[key] = true;
      out.push({ pair: p, base: base || '', tag: tag || '' });
    }

    // 1. 游戏客户端当前最新 Token 对（原子读取，绝不跨来源拼对）
    try {
      if (typeof window.__require === 'function') {
        var mod = window.__require('ApiClient');
        if (mod && mod.ApiClient) {
          clientAC = mod.ApiClient;
          push(valid(clientAC.accessToken, clientAC.gameToken), clientAC.baseUrl || '', 'ApiClient');
        }
      }
    } catch (e) {}

    // 2. index.html 自带的全局读取函数
    try {
      if (typeof window.access_token === 'function' && typeof window.game_token === 'function') {
        var b = '';
        try { if (typeof window.api_root === 'function') b = window.api_root() || ''; } catch (e) {}
        push(valid(window.access_token(), window.game_token()), b, '页面全局函数');
      }
    } catch (e) {}

    // 3. 当前 URL 与各级子 iframe 的 src 属性里的完整参数对（src 属性跨源可读）
    function fromUrl(u, tag) {
      if (!u) return;
      try {
        var url = new URL(String(u), location.href);
        if (url.searchParams.get('accessToken') && url.searchParams.get('gameToken')) {
          push(valid(url.searchParams.get('accessToken'), url.searchParams.get('gameToken')), url.searchParams.get('apiRoot') || '', tag);
        }
      } catch (e) {}
    }
    fromUrl(location.href, '当前 URL');
    fromUrl(document.URL, 'document URL');
    function scanIframes(w, depth) {
      if (depth > 4) return;
      try {
        var fr = w.document.querySelectorAll('iframe,frame');
        for (var i = 0; i < fr.length; i++) {
          try {
            var src = fr[i].getAttribute('src') || '';
            fromUrl(src, '子 iframe 地址');
            try { if (fr[i].contentWindow) scanIframes(fr[i].contentWindow, depth + 1); } catch (e) {}
          } catch (e) {}
        }
      } catch (e) {}
    }
    scanIframes(window, 0);

    // 4. 本地存储中同一对象里的完整参数对（严格校验格式）
    var stores = [];
    try { stores.push(window.localStorage); } catch (e) {}
    try { stores.push(window.sessionStorage); } catch (e) {}
    for (var s = 0; s < stores.length; s++) {
      try {
        var st = stores[s];
        if (!st) continue;
        for (var i = 0; i < st.length && i < 500; i++) {
          try {
            var v = JSON.parse(st.getItem(st.key(i)) || 'null');
            if (v && typeof v === 'object') push(valid(v.accessToken || v.access_token, v.gameToken || v.game_token), v.baseUrl || '', '本地存储');
          } catch (e) {}
        }
      } catch (e) {}
    }
    return out;
  }

  function clipAllowed() {
    try {
      var pp = document.permissionsPolicy || document.featurePolicy;
      if (pp && typeof pp.allowsFeature === 'function' && !pp.allowsFeature('clipboard-write')) return false;
    } catch (e) {}
    return true;
  }

  function execCopy() {
    try { ta.focus(); ta.select(); } catch (e) {}
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    return ok;
  }

  function copyText(text, cb) {
    if (clipAllowed() && navigator.clipboard && navigator.clipboard.writeText) {
      try {
        navigator.clipboard.writeText(text).then(function() { cb(true); }, function() { cb(execCopy()); });
        return;
      } catch (e) {}
    }
    cb(execCopy());
  }

  function buildBox() {
    try { var old = document.getElementById('__os_token_popup'); if (old) old.remove(); } catch (e) {}
    box = document.createElement('div');
    box.id = '__os_token_popup';
    box.setAttribute('style', 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(680px,92vw);background:#1e293b;color:#f8fafc;border:2px solid #38bdf8;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.65);padding:18px 20px;box-sizing:border-box;font:14px/1.6 system-ui,-apple-system,sans-serif;');
    var bar = document.createElement('div');
    bar.setAttribute('style', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;');
    headEl = document.createElement('div');
    headEl.textContent = '奥宴新史 · Token 提取';
    headEl.setAttribute('style', 'font-size:16px;font-weight:700;color:#e0f2fe;');
    var closeX = document.createElement('button');
    closeX.type = 'button'; closeX.textContent = '关闭 ×';
    closeX.setAttribute('style', 'cursor:pointer;border:0;background:#475569;color:#fff;border-radius:6px;padding:4px 10px;font-size:12px;');
    closeX.onclick = function() { closeAll(); };
    bar.appendChild(headEl); bar.appendChild(closeX);
    statusEl = document.createElement('div');
    statusEl.textContent = '正在主动读取并验证游戏 Token…';
    statusEl.setAttribute('style', 'margin-bottom:10px;color:#cbd5e1;white-space:pre-wrap;');
    ta = document.createElement('textarea');
    ta.readOnly = true; ta.rows = 5; ta.placeholder = '参数显示在这里';
    ta.setAttribute('style', 'width:100%;box-sizing:border-box;padding:8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#e2e8f0;font:12px/1.45 monospace;resize:vertical;');
    var row = document.createElement('div');
    row.setAttribute('style', 'display:flex;flex-wrap:wrap;gap:10px;margin-top:12px;align-items:center;');
    copyBtn = document.createElement('button');
    copyBtn.type = 'button'; copyBtn.textContent = '点此复制参数'; copyBtn.disabled = true;
    copyBtn.setAttribute('style', 'cursor:pointer;border:0;border-radius:6px;padding:9px 16px;font-size:14px;font-weight:700;background:#16a34a;color:#fff;opacity:.55;');
    copyBtn.onclick = function() {
      if (!ta.value) return;
      copyText(ta.value, function(ok) { copyBtn.textContent = ok ? '已复制 ✓（回 CLH 粘贴）' : '已选中，请按 Ctrl+C'; });
    };
    var tip = document.createElement('span');
    tip.textContent = '复制后回到 CLH 输入框按 Ctrl+V';
    tip.setAttribute('style', 'font-size:12px;color:#94a3b8;');
    row.appendChild(copyBtn); row.appendChild(tip);
    box.appendChild(bar); box.appendChild(statusEl); box.appendChild(ta); box.appendChild(row);
    (document.body || document.documentElement).appendChild(box);
  }

  function setTa(p) {
    var v = valid(p && p.accessToken, p && p.gameToken);
    if (!v || closed) return;
    ta.value = JSON.stringify(v);
    copyBtn.disabled = false; copyBtn.style.opacity = '1';
  }

  function setState(ok, msg, borderColor) {
    if (closed) return;
    box.style.borderColor = borderColor;
    headEl.textContent = ok ? '奥宴新史 · ✓ 已验证 Token' : '奥宴新史 · Token 提取';
    headEl.style.color = ok ? '#86efac' : '#fde68a';
    statusEl.style.color = ok ? '#bbf7d0' : borderColor === '#f59e0b' ? '#fde68a' : '#cbd5e1';
    statusEl.textContent = msg;
  }

  function writeBack(pair) {
    try {
      if (clientAC) {
        if (typeof clientAC.setToken === 'function') clientAC.setToken(pair.gameToken, pair.accessToken);
        else { clientAC.gameToken = pair.gameToken; clientAC.accessToken = pair.accessToken; }
      }
    } catch (e) {}
  }

  function verifyOne(c, cb) {
    var base = apiBase(c.base);
    var ctrl = null, doneFlag = false;
    try { if (typeof AbortController !== 'undefined') { ctrl = new AbortController(); setTimeout(function() { try { ctrl.abort(); } catch (e) {} }, 9000); } } catch (e) {}
    fetch(base + '/api/book/getQuestList', {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Access-Token': c.pair.accessToken, 'X-Game-Token': c.pair.gameToken },
      body: '{}',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function(res) {
      if (doneFlag) return; doneFlag = true;
      var gt = res.headers.get('x-game-token') || c.pair.gameToken;
      var at = res.headers.get('x-access-token') || c.pair.accessToken;
      return res.text().then(function(txt) {
        var j = null; try { j = JSON.parse(txt); } catch (e) {}
        var ok = res.status === 200 && j && j.code === 1000;
        var next = valid(at, gt);
        cb(ok && next ? { next: next } : null, 'HTTP ' + res.status + (j && j.code != null ? ' code=' + j.code : ''));
      });
    }).catch(function(e) {
      if (doneFlag) return; doneFlag = true;
      cb(null, '网络异常');
    });
  }

  function tryCandidates(list, idx, lastErr) {
    if (closed || finished) return;
    if (idx >= list.length) {
      finished = true; cleanupHooks();
      var first = list[0];
      setState(false, '⚠ 找到参数但接口预检未通过（最后错误：' + (lastErr || '无候选') + '）。\n已填入候选参数可复制尝试；若 CLH 仍提示鉴权失败，请刷新游戏页面重新登录后再执行一次提取。', '#f59e0b');
      return;
    }
    var c = list[idx];
    setTa(c.pair);
    setState(false, '正在主动调用官方接口验证参数 #' + (idx + 1) + '/' + list.length + '（来源：' + (c.tag || '本地') + '）…', '#38bdf8');
    verifyOne(c, function(res, errInfo) {
      if (closed || finished) return;
      if (!res) { tryCandidates(list, idx + 1, errInfo); return; }
      // 用返回头里轮换后的最新 Token 再确认一次，确保弹窗里这份 JSON 本身已验证可用
      var confirmPair = res.next;
      verifyOne({ pair: confirmPair, base: c.base }, function(res2) {
        if (closed || finished) return;
        if (!res2) { tryCandidates(list, idx + 1, '二次确认未通过'); return; }
        finished = true; cleanupHooks();
        var finalPair = res2.next || confirmPair;
        writeBack(finalPair);
        try { window.__osLastToken = JSON.stringify(finalPair); } catch (e) {}
        setTa(finalPair);
        setState(true, '✓ Token 已获取并通过官方接口实测验证（HTTP 200 / code 1000）。\n点击下方绿色按钮复制，回 CLH 粘贴后点「开始拉取」即可（无需切换 iframe 或查看 Console）。', '#22c55e');
      });
    });
  }

  function cleanupHooks() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
    // 恢复 XHR / fetch 钩子（若有安装）
    try {
      if (window.__osOrigXHR && window.__osOrigXHR.send) XMLHttpRequest.prototype.send = window.__osOrigXHR.send;
      if (window.__osOrigXHR && window.__osOrigXHR.open) XMLHttpRequest.prototype.open = window.__osOrigXHR.open;
      if (window.__osOrigFetch) window.fetch = window.__osOrigFetch;
      window.__osOrigXHR = null; window.__osOrigFetch = null;
    } catch (e) {}
  }

  function closeAll() {
    closed = true; finished = true;
    cleanupHooks();
    try { box.remove(); } catch (e) {}
    try { if (window.__osTokenCleanup === closeAll) window.__osTokenCleanup = null; } catch (e) {}
  }

  buildBox();
  try { window.__osTokenCleanup = closeAll; } catch (e) {}

  var initial = collectCandidates();
  if (initial.length) { tryCandidates(initial, 0, ''); return; }

  // 没读到本地参数时：保留被动请求头捕获兜底，并每秒重扫一次主动来源（各来源独立成对验证）
  setState(false, '暂未直接读到参数，正在重试主动读取并监听游戏接口请求…（确认游戏已进入主界面）', '#38bdf8');
  var capturedPairs = [];
  function pushCaptured(p) {
    if (!p || closed || finished) return;
    var found = false;
    for (var i = 0; i < capturedPairs.length; i++) if (capturedPairs[i].pair.accessToken === p.accessToken && capturedPairs[i].pair.gameToken === p.gameToken) found = true;
    if (!found) {
      capturedPairs.push({ pair: p, base: '', tag: '接口请求头' });
      if (!finished) tryCandidates(capturedPairs, capturedPairs.length - 1, '');
    }
  }
  try {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSetH = XMLHttpRequest.prototype.setRequestHeader;
    window.__osOrigXHR = { open: origOpen, send: null };
    var origSend = XMLHttpRequest.prototype.send;
    window.__osOrigXHR.send = origSend;
    XMLHttpRequest.prototype.open = function(m, u) {
      this.__oshUrl = String(u || ''); this.__osh = {};
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.setRequestHeader = function(k, v) {
      try { if (this.__osh) this.__osh[String(k).toLowerCase()] = String(v); } catch (e) {}
      return origSetH.apply(this, arguments);
    };
    var origFetch = window.fetch;
    window.__osOrigFetch = origFetch;
    window.fetch = function(u, o) {
      try {
        var p = fromHeaders(o && o.headers) || (u && u.headers ? fromHeaders(u.headers) : null);
        if (p) setTimeout(function() { pushCaptured(p); }, 0);
      } catch (e) {}
      return origFetch.apply(this, arguments);
    };
  } catch (e) {}

  var tries = 0;
  retryTimer = setInterval(function() {
    if (finished || closed) { cleanupHooks(); return; }
    tries++;
    var list = collectCandidates();
    if (list.length) {
      cleanupHooks();
      // 保留当前已安装的钩子状态由 cleanupHooks 恢复，随后主动验证
      tryCandidates(list, 0, '');
      return;
    }
    if (tries >= 2) {
      var host = location.host;
      setState(false, '仍在监听游戏接口请求…\n当前页面：' + host + '\n若长时间无结果，请把 Console 上下文切到 prod-edgeone.senkoi-online.com 下的 index.html 后再执行一次。', '#38bdf8');
    }
    if (tries >= 45) cleanupHooks();
  }, 1000);
  timer = setTimeout(function() {
    if (!finished) { finished = true; cleanupHooks(); }
  }, 60000);
})();
`;
