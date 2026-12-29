(()=>{var x=String.raw`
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
`;var T=l=>{let t=String(l||"");return/^[A-Za-z0-9_-]{1,48}$/.test(t)?t:null};function C(l,{tab:t="characters",favorites:e=new Set,query:n="",availability:i="all"}={}){let r=String(n||"").trim().toLowerCase();return(l.characters||[]).filter(s=>(t!=="favorites"||e.has(s.id))&&(i!=="saved"||s.collected)&&(i!=="missing"||!s.collected)&&(!r||[s.id,s.name,s.nameJp||"",s.unitId||""].join(" ").toLowerCase().includes(r)))}function S(l,t){try{let e=JSON.parse(String(l||"[]")),n=Array.isArray(e)?e.map(T).filter(Boolean):[],i=t?.characters?new Set(t.characters.map(r=>String(r.id))):null;return new Set(i?n.filter(r=>i.has(r)):n)}catch{return new Set}}function w(l){let[t,e,n]=String(l||"").replace(/^#/,"").split("/"),i=["characters","favorites"],r=i.includes(t)?T(e):null,a=["presentation","stories","voices"].includes(n)?n:"presentation";return{tab:i.includes(t)?t:"characters",id:r,section:a}}var L=(l,t,e="presentation")=>`#${l}${t?`/${t}/${e}`:""}`,M=(l,t)=>{let e=new Set,n=(l.stories||[]).filter(i=>!(i.character===t.id||(i.characters||[]).includes(t.id))||e.has(i.id)?!1:(e.add(i.id),!0));return{portraits:t.portraits||[],cg:t.cg||[],stories:n,voices:t.voices||[],motions:[]}},E={label:"\u6226\u56FD\u604B\u59EB\u30AA\u30F3\u30E9\u30A4\u30F3 \u5965\u5BB4\u65B0\u53F2",title:"\u6226\u604B\u30FB\u5965\u5BB4\u65B0\u53F2",favoriteKey:"oenshinshix-favorites-v1",glyph:"\u2694\uFE0F",description:"\u9274\u8D4F\u6B66\u5C06\u7ACB\u7ED8\u3001\u4E3B\u7EBF\u4E0E\u6D3B\u52A8\u5267\u60C5\u3001\u672A\u89E3\u9501 H \u573A\u666F\uFF08\u7ACB\u7ED8\u3001\u80CC\u666F\u3001CG\u3001H \u52A8\u753B\u3001\u8BED\u97F3\u3001BGM \u5168\u5957\u6F14\u51FA\uFF09\u3002",roleDescription:"\u6B66\u5C06\u7ACB\u7ED8\u3001CG \u80CC\u666F\u3001\u5267\u60C5\uFF08ADV \u7ACB\u7ED8\u6F14\u51FA + H \u52A8\u6001\u5E27\u6F14\u51FA + \u8BED\u97F3\u4E0E BGM\uFF09\u4E0E\u8BED\u97F3\u8BD5\u542C",note:"\u5267\u672C\u4E0E\u8D44\u6E90 CDN \u5747\u516C\u5F00\u533F\u540D\u8BBF\u95EE\u3002\u5267\u672C JSON \u4F1A\u5728\u300C\u66F4\u65B0\u76EE\u5F55\u300D\u65F6\u5168\u91CF\u7F13\u5B58\uFF08\u542B\u672A\u89E3\u9501\u5267\u60C5\uFF09\uFF1B\u89D2\u8272\u7ACB\u7ED8\u3001CG\u3001\u8BED\u97F3\u7B49\u5A92\u4F53\u6309\u9700\u4E0B\u8F7D\u540E\u5373\u53EF\u5B8C\u6574\u79BB\u7EBF\u64AD\u653E\u3002",voiceDescription:"\u5267\u60C5\u914D\u97F3\uFF08\u6765\u81EA\u5DF2\u62C9\u53D6\u5267\u60C5\u7D20\u6750\u7684\u8BED\u97F3\u6587\u4EF6\uFF09\uFF0C\u70B9\u51FB\u5373\u53EF\u8BD5\u542C\u3002",requiresCompleteStories:!0,hideRoleRarity:!0,storyPositionPrefix:"oenshinshix-position-v1-",features:{presentation:!0,sections:!0,voices:!0,stories:!0,motions:!1,dynamicCg:!1,staticCg:!0,discovery:!0,rarity:!1,artists:!1},scopes:{all:{label:"\u5168\u90E8\u8D44\u6E90",savedFrom:["portraits","cg"]},portraits:{label:"\u7ACB\u7ED8\u4E0E\u5934\u50CF",savedFrom:["portraits"]},cg:{label:"CG \u4E0E\u80CC\u666F",savedFrom:["cg"]},stories:{label:"\u5267\u60C5\u7D20\u6750\u4E0E\u8BED\u97F3",savedFrom:["stories"]}},discoveryIds:!1,discoveryLabel:"\u62C9\u53D6\u65B0\u89D2\u8272 / \u66F4\u65B0\u76EE\u5F55",discoveryHint:"\u7C98\u8D34\u6E38\u620F\u4F1A\u8BDD\u53C2\u6570\uFF08accessToken \u4E0E gameToken \u7684 JSON\uFF09\u5373\u53EF\u540C\u6B65\u89D2\u8272\u5361\u76EE\u5F55\u4E0E\u5168\u90E8\u672A\u89E3\u9501\u5267\u672C\u7D22\u5F15\uFF08\u542B\u4E3B\u7EBF\u3001\u6D3B\u52A8\u4E0E H \u5267\u60C5\uFF09\u5E76\u7F13\u5B58\u5267\u672C\u3002\u5267\u672C\u4E0E\u5A92\u4F53 CDN \u65E0\u9700\u9274\u6743\uFF0Ctoken \u4EC5\u7528\u4E8E\u540C\u6B65\u89D2\u8272/\u7AE0\u8282\u6E05\u5355\u3002\u70B9\u51FB\u300C\u590D\u5236\u63D0\u53D6\u4EE3\u7801\u300D\u5230\u6E38\u620F\u9875 Console \u6267\u884C\u540E\uFF0C\u811A\u672C\u4F1A\u81EA\u52A8\u4E3B\u52A8\u63D0\u53D6\u5E76\u5411\u5B98\u65B9\u63A5\u53E3\u5B9E\u6D4B\u9A8C\u8BC1\uFF08HTTP 200 / code 1000\uFF09\uFF0C\u901A\u8FC7\u9875\u9762\u5185\u60AC\u6D6E\u5F39\u7A97\u63D0\u4F9B\u4E00\u952E\u590D\u5236\u3002",missingStoryMessage:"\u8BE5\u89D2\u8272\u6682\u65E0\u5DF2\u7F13\u5B58\u5267\u672C\uFF0C\u70B9\u51FB\u4E0A\u65B9\u300C\u62C9\u53D6\u65B0\u89D2\u8272 / \u66F4\u65B0\u76EE\u5F55\u300D\u540C\u6B65\u76EE\u5F55\u5E76\u7F13\u5B58\u5267\u672C\uFF08\u542B\u672A\u89E3\u9501\uFF09\u3002",discoverySession:{buttonLabel:"\u590D\u5236\u63D0\u53D6\u4EE3\u7801",siteUrl:"https://play.games.dmm.co.jp/game/oenshinshix",siteLabel:"\u6253\u5F00\u6E38\u620F\u9875 \u2197",code:x,help:["1. \u70B9\u51FB\u300C\u590D\u5236\u63D0\u53D6\u4EE3\u7801\u300D\u5E76\u300C\u6253\u5F00\u6E38\u620F\u9875\u300D\uFF0C\u767B\u5F55\u540E\u70B9\u300C\u30B2\u30FC\u30E0\u3092\u59CB\u3081\u308B\u300D\u8FDB\u5165\u6E38\u620F\u4E3B\u754C\u9762\u3002","2. \u6309 F12 \u6253\u5F00 Console\uFF08\u63A7\u5236\u53F0\uFF09\u3002\u76F4\u63A5\u6267\u884C\uFF08\u82E5 Console \u62E6\u622A\u7C98\u8D34\u63D0\u793A allow pasting\uFF0C\u5148\u624B\u52A8\u8F93\u5165\u4E00\u6B21\uFF09\u3002\u811A\u672C\u65E0\u9700\u7CBE\u786E\u5207\u6362 iframe\uFF1A\u5728 game_frame (ifr) \u6216\u5185\u5C42 index.html \u4E0A\u4E0B\u6587\u5747\u53EF\u3002","3. \u6267\u884C\u540E\u6E38\u620F\u753B\u9762\u4E0A\u4F1A\u7ACB\u5373\u5F39\u51FA\u60AC\u6D6E\u7A97\uFF0C\u811A\u672C\u4E3B\u52A8\u8BFB\u53D6 ApiClient / iframe \u5730\u5740\u4E2D\u7684\u53C2\u6570\u5E76\u5411\u5B98\u65B9\u63A5\u53E3\u53D1\u8BF7\u6C42\u5B9E\u6D4B\u9A8C\u8BC1\uFF08\u4E0D\u4F1A\u518D\u628A\u65E0\u5173 token \u62FC\u9519\uFF09\u3002","4. \u5F39\u7A97\u53D8\u7EFF\u663E\u793A\u300C\u2713 \u5DF2\u9A8C\u8BC1 Token / code 1000\u300D\u540E\uFF0C\u70B9\u300C\u70B9\u6B64\u590D\u5236\u53C2\u6570\u300D\u6309\u94AE\u590D\u5236\uFF08\u82E5\u672A\u53D8\u7EFF\u4F46\u6709\u8B66\u544A\u8272\u53C2\u6570\uFF0C\u4E5F\u53EF\u590D\u5236\u56DE CLH \u8BA9\u670D\u52A1\u7AEF\u518D\u6821\u9A8C\uFF09\u3002","5. \u56DE\u5230\u672C\u5BF9\u8BDD\u6846\u628A JSON \u7C98\u8D34\u5230\u4E0B\u65B9\u8F93\u5165\u6846\uFF0C\u70B9\u300C\u5F00\u59CB\u62C9\u53D6\u300D\u3002\u5168\u7A0B\u7ED3\u679C\u90FD\u5728\u5F39\u7A97\u91CC\u770B\uFF0C\u4E0D\u9700\u8981\u770B Console \u8F93\u51FA\u3002"].join(`
`)},catalogCharacters:C,readFavorites:S,readRoute:w,routeHash:L,roleContent:M,portraitStatus:l=>{let t=[`\u5267\u60C5 ${l.storyCount||l.stories?.length||0} \u7BC7`];return l.kind==="unit"&&t.push(`\u7ACB\u7ED8 ${l.portraits?.length||0} \u5F20`),t.push(`\u80CC\u666F/CG ${l.cg?.length||0} \u5F20`,`\u8BED\u97F3 ${l.voices?.length||0} \u6761`),t.join(" \xB7 ")}};function d(l,t=""){let e=document.createElement(l);return t&&(e.className=t),e}function y(l){return String(l??"").replace(/<[^>]+>/g,"").replace(/\$\{?[a-zA-Z]+\}?/g,t=>/name|hero/i.test(t)?"\u5263\u4E1E":t).replace(/\r\n/g,`
`).trim()}var p=class{host;options;viewport;bgColorEl;bgLayer;charaLayer;stillLayer;animLayer;fxLayer;missingBox;bgImg=null;stillImg=null;bgmAudio;voiceAudio;seAudios=new Set;bgmKey=null;currentVoiceId=null;muted=!1;highlightEnabled=!1;bgFile=null;bgColor="#000000";stillFile=null;animId=null;animMode=null;missing=new Set;chars=new Map;charaModels=new Map;stillAnims=new Map;imgPromises=new Map;animTimer=null;animFrames=[];animFrameIdx=0;constructor(t,e){this.host=t,this.options=e,this.bgmAudio=new Audio,this.bgmAudio.loop=!0,this.bgmAudio.preload="auto",this.voiceAudio=new Audio,this.voiceAudio.preload="auto",this.buildDom()}assetUrl(t){return this.options.asset(String(t).split("\\").join("/"))}buildDom(){let t=d("div","os-viewport-wrap");this.viewport=d("div","os-viewport"),t.appendChild(this.viewport),this.bgColorEl=d("div","os-bgcolor"),this.bgColorEl.style.zIndex="0",this.bgColorEl.style.backgroundColor="#000",this.bgLayer=d("div","os-layer"),this.bgLayer.style.zIndex="1",this.charaLayer=d("div","os-layer"),this.charaLayer.style.zIndex="10",this.stillLayer=d("div","os-layer"),this.stillLayer.style.zIndex="25",this.animLayer=d("div","os-layer"),this.animLayer.style.zIndex="30",this.fxLayer=d("div","os-fx"),this.missingBox=d("div","os-badge-missing"),this.viewport.append(this.bgColorEl,this.bgLayer,this.charaLayer,this.stillLayer,this.animLayer,this.fxLayer,this.missingBox),this.host.appendChild(t),this.viewport.addEventListener("click",()=>{})}get viewportEl(){return this.viewport}addMissing(t){this.missing.has(t)||(this.missing.add(t),this.renderMissingBadges())}renderMissingBadges(){this.missingBox.replaceChildren();let t=[...this.missing],e=t.slice(0,3);for(let n of e){let i=document.createElement("span");i.textContent=n.length>40?n.slice(0,38)+"\u2026":n,this.missingBox.appendChild(i)}if(t.length>3){let n=document.createElement("span");n.textContent=`\u2026\u53E6\u6709 ${t.length-3} \u9879\u5A92\u4F53\u672A\u4E0B\u8F7D\uFF08\u89D2\u8272\u9875\u70B9\u300C\u5267\u60C5\u7D20\u6750\u300D\u53EF\u8865\u9F50\uFF09`,this.missingBox.appendChild(n)}}preloadImage(t){let e=this.imgPromises.get(t);if(e)return e;let n=new Promise(i=>{let r=new Image,s=()=>i();r.onload=s,r.onerror=s,setTimeout(s,6e3),r.src=this.assetUrl(t),r.decode&&r.decode().then(s).catch(s)});return this.imgPromises.set(t,n),n}async preloadAll(t,e,n){await Promise.all([...t.map(async i=>{if(!this.charaModels.has(i))try{let r=await fetch(this.assetUrl(i));r.ok&&this.charaModels.set(i,await r.json())}catch{return null}}),...e.map(async i=>{if(!this.stillAnims.has(i))try{let r=await fetch(this.assetUrl(i));r.ok&&this.stillAnims.set(i,await r.json())}catch{}}),...n.map(i=>this.preloadImage(i.file))])}applyTransition(t){let e=t.transitionMs>0?`${t.transitionMs}ms`:"0s",n=`left ${e} linear, top ${e} linear, width ${e} linear, height ${e} linear, transform ${e} linear`;for(let i of t.parts)i.el.style.transition=n;for(let i of t.emotionImgs)i&&(i.style.transition=n);t.root.style.transition=t.transitionMs>0?`opacity ${t.transitionMs}ms linear, filter .2s linear`:"opacity .25s linear, filter .2s linear"}layoutSlot(t){let e=.8*t.scale;this.applyTransition(t);let n=(i,r)=>{i.style.left=`${((640+t.x+r.cx*e)/12.8).toFixed(4)}%`,i.style.top=`${((360-t.y-r.cy*e)/7.2).toFixed(4)}%`,i.style.width=`${(r.w*e/12.8).toFixed(4)}%`,i.style.height=`${(r.h*e/7.2).toFixed(4)}%`,i.style.transform=`translate(-50%,-50%) rotate(${t.rotation}deg)`};for(let i of t.parts)n(i.el,i.meta);t.emotionImgs.forEach((i,r)=>{if(!i)return;let s=t.model?.emotions?.[r];s&&(r===t.emotion?(i.style.display="block",n(i,s)):i.style.display="none")}),t.root.style.opacity=String(Math.max(0,Math.min(1,t.opacity))),t.root.style.zIndex=String(t.zIndex),t.root.style.filter=this.highlightEnabled&&!t.highlighted?"brightness(0.52)":"brightness(1)",t.root.style.display=t.opacity<=.001&&t.transitionMs===0?"none":"block"}setCharaModel(t,e){let n=this.chars.get(t),i=this.manifest?.chara?.[e];if(n&&n.assetId!==e&&(n.root.remove(),this.chars.delete(t),n=void 0),!i)return this.addMissing(`\u7ACB\u7ED8 ${e}`),null;let r=this.charaModels.get(i);if(!r)return this.addMissing(`\u7ACB\u7ED8\u6A21\u578B ${e}`),null;if(!n){let s=d("div");s.style.position="absolute",s.style.inset="0",s.style.pointerEvents="none",s.style.zIndex="10",s.dataset.slot=String(t),s.dataset.asset=e,this.charaLayer.appendChild(s),n={index:t,assetId:e,root:s,parts:[],emotionImgs:[],model:r,emotion:0,x:0,y:0,scale:1,rotation:0,opacity:1,zIndex:10+t,transitionMs:0,highlighted:!0,durationTransition:0};for(let a of r.bodies||[]){let c=d("img");c.src=this.assetUrl(a.file),c.draggable=!1,s.appendChild(c),n.parts.push({el:c,meta:a})}n.emotionImgs=(r.emotions||[]).map((a,c)=>{if(!a)return null;let h=d("img");return h.src=this.assetUrl(a.file),h.dataset.emotion=String(c),h.draggable=!1,h.style.display="none",s.appendChild(h),h}),this.chars.set(t,n)}return n}clearSlotEl(t){t.root.style.display="block"}charaCmd(t,e,n){let i=Number(e[1]||0),r=e[2]!==void 0&&!n&&Number(e[2])||0;if(t==="set"){let a=String(e[3]??""),c=this.setCharaModel(i,a);if(!c)return;let h=c.opacity;c.opacity=h,n?c.transitionMs=0:c.transitionMs=Math.min(r||300,1500),this.layoutSlot(c);return}let s=this.chars.get(i);s&&(t==="display"?(s.transitionMs=0,e.length>3&&(s.x=Number(e[3])||0),e.length>4&&e[4]!==null&&e[4]!==void 0&&(s.y=Number(e[4])||0),s.opacity=Number(e[2])?1:0,this.clearSlotEl(s),this.layoutSlot(s)):t==="pos"?(s.transitionMs=0,s.x=Number(e[2])||0,e[3]!==null&&e[3]!==void 0&&(s.y=Number(e[3])||0),this.layoutSlot(s)):t==="move"?(s.transitionMs=n?0:Math.min(Number(e[4])||300,1500),s.x=Number(e[2])||0,s.y=Number(e[3])||0,this.layoutSlot(s)):t==="scale"?(s.transitionMs=0,s.scale=.001*(Number(e[2])||1e3),this.layoutSlot(s)):t==="scale_anim"?(s.transitionMs=n?0:Math.min(Number(e[4])||300,1500),s.scale=.001*(Number(e[2])||1e3),this.layoutSlot(s)):t==="fade_in"?(s.transitionMs=n?0:Math.min(Number(e[2])||300,1500),s.opacity=1,this.layoutSlot(s)):t==="fade_out"?(s.transitionMs=n?0:Math.min(Number(e[2])||300,1500),s.opacity=0,this.layoutSlot(s)):t==="emotion"?(s.transitionMs=n?0:120,s.emotion=Math.max(0,Number(e[2])||0),this.layoutSlot(s)):t==="z"?(s.zIndex=Number(e[2])||s.zIndex,s.root.style.zIndex=String(s.zIndex)):t==="rotation"&&(s.rotation=Number(e[2])||0,this.layoutSlot(s)))}highlight(t){this.highlightEnabled=!0;let e=(Array.isArray(t)?t:[]).map(Number);for(let n of this.chars.values())n.highlighted=e.includes(n.index),n.root.style.filter=n.highlighted?"brightness(1)":"brightness(0.52)"}setBg(t){let e=this.manifest?.bg?.[t];if(!e){this.addMissing(`\u80CC\u666F ${t}`);return}if(this.bgImg&&this.bgImg.dataset.file===e.file)return;let n=d("img","os-sprite");n.src=this.assetUrl(e.file),n.dataset.file=e.file,n.style.left=`${((640+(e.ox||0))/12.8).toFixed(4)}%`,n.style.top=`${((360-(e.oy||0))/7.2).toFixed(4)}%`,n.style.width=`${(e.w/12.8).toFixed(4)}%`,n.style.height=`${(e.h/7.2).toFixed(4)}%`,this.bgLayer.replaceChildren(n),this.bgImg=n,this.bgFile=e.file,this.bgColor=null,this.bgColorEl.style.backgroundColor="transparent",this.animId||this.clearStill()}setBgColor(t){this.bgColor=t,this.bgFile=null,this.bgColorEl.style.backgroundColor=t,this.bgImg&&(this.bgLayer.replaceChildren(),this.bgImg=null)}setStill(t,e){let n=this.manifest?.[t]?.[e];if(!n){this.addMissing(`${t==="still"?"CG":"\u7CBE\u7075\u56FE"} ${e}`);return}let i=d("img","os-sprite");i.src=this.assetUrl(n.file),i.dataset.file=n.file,i.style.left=`${((640+(n.ox||0))/12.8).toFixed(4)}%`,i.style.top=`${((360-(n.oy||0))/7.2).toFixed(4)}%`,i.style.width=`${(n.w/12.8).toFixed(4)}%`,i.style.height=`${(n.h/7.2).toFixed(4)}%`,this.stillLayer.replaceChildren(i),this.stillImg=i,this.stillFile=n.file}clearStill(){(this.stillImg||this.stillLayer.childNodes.length)&&(this.stillLayer.replaceChildren(),this.stillImg=null,this.stillFile=null)}clearChars(){for(let t of this.chars.values())t.opacity=0,t.transitionMs=0,this.layoutSlot(t)}setStillAnimMode(t,e){let n=this.manifest?.stillAnim?.[t];if(!n){this.addMissing(`H\u52A8\u753B ${t}`);return}if(e==="flash1"||e==="flash2"){this.flash("#ffffff",e==="flash2"?.95:.75,360);return}let i=this.stillAnims.get(n);if(!i){this.addMissing(`H\u52A8\u753B\u6A21\u578B ${t}`);return}if(this.stopAnimTimer(),this.animId=String(t),this.animMode=e,this.animLayer.dataset.animId=String(t),this.animLayer.dataset.mode=e,e==="anim1"||e==="anim2"){let r=(e==="anim1"?i.anim1:i.anim2)||[];if(this.animFrames=r.filter(Boolean),!this.animFrames.length)return;for(let a of this.animFrames)this.preloadImage(a);this.animFrameIdx=0;let s=d("img","os-sprite");s.dataset.animFrame="0",s.classList.add("os-anim-frame"),s.src=this.assetUrl(this.animFrames[0]),this.animLayer.replaceChildren(s),this.animTimer=setInterval(()=>{this.animFrames.length&&(this.animFrameIdx=(this.animFrameIdx+1)%this.animFrames.length,s.src=this.assetUrl(this.animFrames[this.animFrameIdx]),s.dataset.animFrame=String(this.animFrameIdx))},45)}else{let r=e==="wait2"?i.wait2||i.wait1:e==="fin"&&i.fin||i.wait1,s=d("img","os-sprite");s.classList.add("os-anim-frame"),s.style.opacity="1",s.src=this.assetUrl(r),s.dataset.stillMode=e,this.animLayer.replaceChildren(s)}}stopAnimTimer(){this.animTimer!==null&&(clearInterval(this.animTimer),this.animTimer=null)}flash(t="#ffffff",e=.85,n=260){this.fxLayer.style.transition="opacity .06s linear",this.fxLayer.style.background=t,this.fxLayer.style.opacity=String(e),setTimeout(()=>{this.fxLayer.style.transition=`opacity ${n}ms ease-out`,this.fxLayer.style.opacity="0"},70)}shake(t=450){this.viewport.classList.remove("os-shake"),this.viewport.offsetWidth,this.viewport.classList.add("os-shake"),setTimeout(()=>this.viewport.classList.remove("os-shake"),Math.min(t,1500))}playBgm(t,e=.55){let n=this.manifest?.bgm?.[t];if(!n){this.addMissing(`BGM ${t}`);return}this.bgmKey===t&&!this.bgmAudio.paused||(this.bgmKey=t,this.bgmAudio.src=this.assetUrl(n),this.bgmAudio.load(),this.bgmAudio.loop=!0,this.bgmAudio.volume=Math.max(0,Math.min(1,e)),this.bgmAudio.muted=this.muted,this.bgmAudio.play().catch(()=>{}))}stopBgm(){this.bgmKey=null;try{this.bgmAudio.pause()}catch{return}}playVo(t){let e=this.manifest?.vo?.[t];if(!e){this.addMissing(`\u8BED\u97F3 ${t}`);return}try{this.voiceAudio.pause()}catch{}this.currentVoiceId=t,this.voiceAudio.src=this.assetUrl(e),this.voiceAudio.load(),this.voiceAudio.muted=this.muted,this.voiceAudio.play().catch(()=>{})}stopVo(){try{this.voiceAudio.pause()}catch{}this.currentVoiceId=null}playSe(t){let e=this.manifest?.se?.[t];if(!e){this.addMissing(`\u97F3\u6548 ${t}`);return}let n=new Audio(this.assetUrl(e));n.volume=.6,n.muted=this.muted,this.seAudios.add(n),n.onended=()=>this.seAudios.delete(n),n.onerror=()=>this.seAudios.delete(n),n.play().catch(()=>{})}stopSe(){for(let t of this.seAudios)try{t.pause()}catch{}this.seAudios.clear()}voiceBusy(){return!this.voiceAudio.paused&&!this.voiceAudio.ended&&this.voiceAudio.readyState>1}setMuted(t){this.muted=t,this.bgmAudio.muted=t,this.voiceAudio.muted=t;for(let e of this.seAudios)e.muted=t}setManifest(t){this.manifest=t}stats(){let t=0;for(let e of this.chars.values())e.opacity>.05&&t++;return{charaCount:this.chars.size,visibleCharaCount:t,bgFile:this.bgFile,bgColor:this.bgColor,stillFile:this.stillFile,animId:this.animId,animMode:this.animMode,bgmPlaying:!this.bgmAudio.paused,bgmKey:this.bgmKey,voicePlaying:this.voiceBusy(),currentVoiceId:this.currentVoiceId,missing:[...this.missing]}}resetStage(){this.stopAnimTimer(),this.animFrames=[],this.animLayer.replaceChildren(),this.animLayer.dataset.animId="",this.animLayer.dataset.mode="",this.animId=null,this.animMode=null,this.clearStill();for(let t of this.chars.values())t.root.remove();this.chars.clear(),this.bgLayer.replaceChildren(),this.bgImg=null,this.bgFile=null,this.bgColor="#000000",this.bgColorEl.style.backgroundColor="#000000",this.highlightEnabled=!1,this.missing.clear(),this.missingBox.replaceChildren(),this.stopVo(),this.stopBgm(),this.stopSe(),this.fxLayer.style.opacity="0"}destroy(){this.resetStage(),this.charaModels.clear(),this.stillAnims.clear(),this.imgPromises.clear();try{this.bgmAudio.src="",this.voiceAudio.src=""}catch{}}};var o={UPDATE_VIEW:0,SET:1,DISPLAY:2,POS:3,Z_INDEX:4,MOVE:5,ROTATION:6,SCALE:8,SCALE_ANIM:9,FADE_IN:10,FADE_OUT:11,PLAY:12,STOP:13,WAIT:14,CLICK:15,SELECT:16,JUMP:17,MESSAGE_DISPLAY:18,MESSAGE_CLEAR:19,Z_CUSTOM:20,SET_MOTION:22,SET_EMOTION:23,SET_COLOR_RGB:32,SCREEN_CHANGE:34,SCREEN_CLEAR:35,AUDIO_FADE_IN:37,AUDIO_FADE_OUT:38,SHAKE:39,LOOP_SHAKE:40,STOP_LOOP_SHAKE:41,SET_STILL:42,SET_BG:43,HIGHLIGHT:46};function m(l,t=""){let e=document.createElement("button");return e.type="button",e.className=`os-btn ${t}`.trim(),e.textContent=l,e}var b=l=>new Promise(t=>{setTimeout(t,l)});function v(){return{bg:{},still:{},sprite:{},chara:{},stillAnim:{},bgm:{},se:{},vo:{}}}var f=class{host;options;metadata;root;stage;data=null;index=0;lineToIndex=new Map;currentSpeaker="";currentText="";backlog=[];waitingClick=!1;running=!1;ready=!1;loadPromise=null;destroyed=!1;autoMode=!1;skipMode=!1;ended=!1;gen=0;typeTimer=null;typeFull="";autoTimer=null;choiceResolver=null;topTitle;viewport;textBox;speakerEl;textEl;nextEl;rangeEl;posLabel;autoBtn;skipBtn;muteBtn;endOverlay=null;modal=null;constructor(t,e,n){this.host=t,this.options=e||{},this.metadata=n||{},t.__oenshinPlayer=this,window.__activeOenshinPlayer=this,this.root=document.createElement("div"),this.root.className="os-reader";let i=document.createElement("div");i.className="os-topbar",this.topTitle=document.createElement("div"),this.topTitle.className="os-title",this.topTitle.textContent=this.metadata?.title||"\u5267\u60C5\u64AD\u653E";let r=document.createElement("div");r.className="os-controls",this.autoBtn=m("\u81EA\u52A8"),this.autoBtn.addEventListener("click",()=>this.toggleAuto()),this.skipBtn=m("\u5FEB\u8FDB"),this.skipBtn.addEventListener("click",()=>this.toggleSkip());let s=m("\u53F0\u8BCD\u8BB0\u5F55");s.addEventListener("click",()=>this.openBacklog()),this.muteBtn=m("\u9759\u97F3"),this.muteBtn.addEventListener("click",()=>{this.stage.setMuted(!this.stage.muted),this.muteBtn.classList.toggle("active",this.stage.muted),this.muteBtn.textContent=this.stage.muted?"\u5DF2\u9759\u97F3":"\u9759\u97F3"});let a=m("\u5168\u5C4F");a.addEventListener("click",()=>{let u=this.root.querySelector(".os-viewport-wrap");u&&(document.fullscreenElement?document.exitFullscreen().catch(()=>{}):u.requestFullscreen&&u.requestFullscreen().catch(()=>{}))}),r.append(this.autoBtn,this.skipBtn,s,this.muteBtn,a),i.append(this.topTitle,r),this.root.appendChild(i),this.stage=new p(this.root,{asset:u=>this.assetUrl(u)}),this.viewport=this.stage.viewportEl,this.textBox=document.createElement("div"),this.textBox.className="os-textbox",this.speakerEl=document.createElement("div"),this.speakerEl.className="os-speaker",this.textEl=document.createElement("div"),this.textEl.className="os-text",this.nextEl=document.createElement("span"),this.nextEl.className="os-next",this.nextEl.textContent="\u25BC",this.nextEl.hidden=!0,this.textBox.append(this.speakerEl,this.textEl,this.nextEl),this.viewport.appendChild(this.textBox),this.host.appendChild(this.root);let c=document.createElement("div");c.className="os-bottombar",this.rangeEl=document.createElement("input"),this.rangeEl.type="range",this.rangeEl.min="0",this.rangeEl.max="100",this.rangeEl.value="0",this.rangeEl.title="\u62D6\u52A8\u8DF3\u8F6C\u5230\u5BF9\u5E94\u6F14\u51FA\u4F4D\u7F6E\uFF08\u81EA\u52A8\u91CD\u73B0\u6B64\u524D\u573A\u666F\u72B6\u6001\uFF09",this.posLabel=document.createElement("span"),this.posLabel.textContent="0 / 0";let h=m("\u8DF3\u8F6C");h.addEventListener("click",()=>this.seekTo(Number(this.rangeEl.value)||0)),this.rangeEl.addEventListener("change",()=>this.seekTo(Number(this.rangeEl.value)||0));let g=m("\u4ECE\u5934\u64AD\u653E");g.addEventListener("click",()=>this.seekTo(0)),c.append(this.rangeEl,this.posLabel,h,g),this.root.appendChild(c),this.viewport.addEventListener("click",u=>{let k=u.target;k&&k.closest(".os-choices")||this.click()})}assetUrl(t){let e=this.options?.asset;return typeof e=="function"?e(t):`${this.options?.assetRoot||""}${t.split("/").map(encodeURIComponent).join("/")}`}load(t){if(!t||!Array.isArray(t.tokens))return Promise.reject(new Error("\u5267\u672C\u6587\u4EF6\u683C\u5F0F\u65E0\u6548\u3002"));let e=this.loadInternal(t);return this.loadPromise=e,e}async loadInternal(t){this.ready=!1,this.data=t,this.lineToIndex.clear(),t.tokens.forEach((r,s)=>{typeof r?.line=="number"&&!this.lineToIndex.has(r.line)&&this.lineToIndex.set(r.line,s)}),this.stage.setManifest(t.manifest||v()),t.title&&(this.topTitle.textContent=t.title),this.rangeEl.max=String(Math.max(1,t.tokens.length));let e=t.manifest||v(),n=[...Object.values(e.bg||{}),...Object.values(e.still||{})],i=this.stage.preloadAll(Object.values(e.chara||{}),Object.values(e.stillAnim||{}),n);await Promise.race([i,b(1e4)]),!this.destroyed&&(await this.seekTo(0),this.destroyed||(this.ready=!0))}fail(t){let e=t?.message||String(t);this.textEl.textContent=`\u64AD\u653E\u51FA\u9519\uFF1A${e}`}clearTimers(){this.typeTimer!==null&&(clearInterval(this.typeTimer),this.typeTimer=null),this.autoTimer!==null&&(clearTimeout(this.autoTimer),this.autoTimer=null)}renderFullText(){this.textEl.textContent=this.currentText,this.currentSpeaker?(this.speakerEl.textContent=this.currentSpeaker,this.speakerEl.classList.remove("hidden")):(this.speakerEl.textContent="",this.speakerEl.classList.add("hidden"))}startTypewriter(t){if(this.typeTimer!==null&&(clearInterval(this.typeTimer),this.typeTimer=null),this.typeFull=t,this.renderFullText(),this.skipMode||!t)return;let e=0;this.textEl.textContent="",this.typeTimer=setInterval(()=>{e+=2,e>=t.length?(this.textEl.textContent=t,this.typeTimer!==null&&(clearInterval(this.typeTimer),this.typeTimer=null),this.typeFull=""):this.textEl.textContent=t.slice(0,e)},22)}finishTyping(){this.typeTimer!==null&&(clearInterval(this.typeTimer),this.typeTimer=null,this.typeFull&&(this.textEl.textContent=this.typeFull),this.typeFull="")}commitLine(){let t=this.currentText.trim();if(!t)return;let e=this.backlog[this.backlog.length-1];(!e||e.text!==t||e.name!==this.currentSpeaker)&&(this.backlog.push({name:this.currentSpeaker,text:t}),this.backlog.length>600&&this.backlog.shift())}showEnd(){this.ended=!0,this.waitingClick=!1,this.nextEl.hidden=!0,this.commitLine(),this.stage.stopVo(),this.endOverlay&&this.endOverlay.remove();let t=document.createElement("div");t.className="os-end-overlay";let e=document.createElement("h3");e.textContent="\u5267\u60C5\u64AD\u653E\u5B8C\u6BD5";let n=document.createElement("div");n.style.display="flex",n.style.gap="12px";let i=m("\u91CD\u65B0\u64AD\u653E");i.addEventListener("click",s=>{s.stopPropagation(),t.remove(),this.seekTo(0)});let r=m("\u5173\u95ED");r.addEventListener("click",s=>{s.stopPropagation();let a=this.host.closest("dialog");a&&a.close()}),n.append(i,r),t.append(e,n),this.viewport.appendChild(t),this.endOverlay=t,this.updateProgressUi()}updateProgressUi(){let t=this.data?.tokens?.length||0;this.rangeEl.value=String(Math.min(this.index,t)),this.posLabel.textContent=`${this.index} / ${t}`}savePosition(){try{let t=this.options?.positionKey;t&&localStorage.setItem(String(t),String(this.index))}catch{}}scheduleAuto(){if(this.autoTimer!==null&&(clearTimeout(this.autoTimer),this.autoTimer=null),!this.autoMode&&!this.skipMode||!this.waitingClick)return;let t=this.skipMode?90:Math.min(3200,Math.max(900,this.currentText.length*65));this.autoTimer=setTimeout(async()=>{if(this.autoTimer=null,!(!this.waitingClick||this.destroyed)){if(!this.skipMode&&this.stage.voiceBusy())for(let e=0;e<40&&this.stage.voiceBusy()&&this.autoMode&&!this.destroyed;e++)await b(200);this.waitingClick&&!this.destroyed&&this.click()}},t)}toggleAuto(){this.autoMode=!this.autoMode,this.autoMode&&(this.skipMode=!1),this.autoBtn.classList.toggle("active",this.autoMode),this.skipBtn.classList.remove("active"),this.autoMode&&this.waitingClick&&(this.typeTimer!==null&&this.finishTyping(),this.scheduleAuto())}toggleSkip(){this.skipMode=!this.skipMode,this.skipMode&&(this.autoMode=!1),this.skipBtn.classList.toggle("active",this.skipMode),this.autoBtn.classList.remove("active"),this.skipMode&&this.waitingClick&&this.click()}click(){if(!(this.destroyed||!this.data)&&!this.endOverlay){if(this.typeTimer!==null&&!this.skipMode)return this.finishTyping(),this.waitingClick,void 0;!this.waitingClick&&this.running||(this.waitingClick=!1,this.autoTimer!==null&&(clearTimeout(this.autoTimer),this.autoTimer=null),this.nextEl.hidden=!0,this.stage.stopVo(),this.updateProgressUi(),this.runLoop())}}async seekTo(t){if(this.destroyed||!this.data)return;this.gen++;let e=this.gen;this.running=!1,this.clearTimers(),this.stage.resetStage(),this.endOverlay&&(this.endOverlay.remove(),this.endOverlay=null),this.backlog=[],this.currentSpeaker="",this.currentText="",this.waitingClick=!1,this.ended=!1,this.nextEl.hidden=!0,this.textEl.textContent="",this.speakerEl.classList.add("hidden");let n=this.data.tokens.length,i=Math.max(0,Math.min(n,Math.floor(t))),r=null;for(let s=0;s<i;s++){if(this.destroyed||e!==this.gen)return;let a=this.data.tokens[s];if(a?.type===0)this.applyTextToken(a,!0);else if(a?.type===1){if(a.commandIdx===o.PLAY&&String(a.params?.[0])==="bgm"&&(r=String(a.params?.[3]??"")),a.commandIdx===o.AUDIO_FADE_IN){let c=(a.params||[]).map(String).find(h=>(this.data?.manifest?.bgm||{})[h]);c&&(r=c)}a.commandIdx===o.STOP&&String(a.params?.[0])==="bgm"&&(r=null),this.execCommand(a,!0,!1)}}r&&this.stage.playBgm(r),this.renderFullText(),this.index=i,this.updateProgressUi(),await this.runLoop()}applyTextToken(t,e){let n=y(t.name||""),i=y(t.message||""),r=t.textType===void 0||t.textType===null?0:Number(t.textType);r===2?this.currentText=this.currentText?`${this.currentText}${i}`:i:((r!==0||this.currentText)&&this.commitLine(),this.currentText=i,n&&(this.currentSpeaker=n)),n&&r===0&&(this.currentSpeaker=n),e||(this.renderFullText(),this.startTypewriter(this.currentText))}execCommand(t,e,n){let i=Array.isArray(t.params)?t.params:[],r=this.data?.manifest||v();switch(t.commandIdx){case o.UPDATE_VIEW:break;case o.SET:{let s=String(i[0]||"");s==="chara"?this.stage.charaCmd("set",i,e):s==="bg"?this.stage.setBg(String(i[3]??"")):s==="still"?this.stage.setStill("still",String(i[3]??"")):s==="sprite"&&this.stage.setStill("sprite",String(i[3]??""));break}case o.DISPLAY:{let s=String(i[0]||"");if(s==="chara")this.stage.charaCmd("display",i,e);else if((s==="still"||s==="sprite")&&Number(i[2])===1){let a=this.stage.stillFile}break}case o.POS:String(i[0])==="chara"&&this.stage.charaCmd("pos",i,e);break;case o.Z_INDEX:String(i[0])==="chara"&&this.stage.charaCmd("z",i,e);break;case o.MOVE:String(i[0])==="chara"&&this.stage.charaCmd("move",i,e);break;case o.ROTATION:String(i[0])==="chara"&&this.stage.charaCmd("rotation",i,e);break;case o.SCALE:String(i[0])==="chara"&&this.stage.charaCmd("scale",i,e);break;case o.SCALE_ANIM:String(i[0])==="chara"&&this.stage.charaCmd("scale_anim",i,e);break;case o.FADE_IN:String(i[0])==="chara"&&this.stage.charaCmd("fade_in",i,e);break;case o.FADE_OUT:String(i[0])==="chara"&&this.stage.charaCmd("fade_out",i,e);break;case o.PLAY:{let s=String(i[0]||""),a=String(i[3]??i[2]??"");if(!a)break;s==="bgm"?n&&this.stage.playBgm(a):s==="vo"?n&&this.stage.playVo(a):s==="se"&&n&&this.stage.playSe(a);break}case o.STOP:{let s=String(i[0]||"");s==="bgm"?this.stage.stopBgm():s==="vo"?this.stage.stopVo():s==="se"&&this.stage.stopSe();break}case o.MESSAGE_DISPLAY:{this.textBox.classList.toggle("hidden",Number(i[0])===1);break}case o.MESSAGE_CLEAR:this.currentText="",this.currentSpeaker="",e||(this.textEl.textContent="");break;case o.SET_EMOTION:String(i[0])==="chara"&&this.stage.charaCmd("emotion",i,e);break;case o.SET_COLOR_RGB:{if(String(i[0]||"")==="bg"&&i.length>=6){let s=((Number(i[3])||0)+(Number(i[4])||0)+(Number(i[5])||0))/3,a=Math.max(.3,Math.min(1.8,1+s/255));this.stage.bgLayer.style.filter=`brightness(${a.toFixed(3)})`}break}case o.SCREEN_CHANGE:this.stage.flash(Number(i[0])===1?"#000000":"#ffffff",.7,280);break;case o.SCREEN_CLEAR:this.stage.clearChars(),this.stage.clearStill();break;case o.AUDIO_FADE_IN:{if(n){let s=i.map(String).find(a=>r.bgm&&r.bgm[a]);s&&this.stage.playBgm(s)}break}case o.AUDIO_FADE_OUT:this.stage.stopBgm();break;case o.SHAKE:this.stage.shake(Number(i[1])||400);break;case o.LOOP_SHAKE:this.stage.shake(900);break;case o.STOP_LOOP_SHAKE:this.viewport.classList.remove("os-shake");break;case o.SET_STILL:this.stage.setStillAnimMode(String(i[0]??""),String(i[1]||"wait1"));break;case o.SET_BG:{let s=String(i[0]??"");(s.startsWith("#")||s.startsWith("rgb"))&&this.stage.setBgColor(s);break}case o.HIGHLIGHT:this.stage.highlight(i);break;case o.SELECT:break;case o.JUMP:{for(let s of[i[0],i[1],i[2]]){let a=Number(s);if(Number.isInteger(a)&&this.lineToIndex.has(a))return this.lineToIndex.get(a);if(Number.isInteger(a)&&a>=0&&a<(this.data?.tokens?.length||0)&&s!==i[1])return a}break}default:break}return null}runLoop(){if(this.running)return Promise.resolve();this.running=!0;let t=this.gen;return this.runLoopInner(t).finally(()=>{this.running=!1})}async runLoopInner(t){let e=this.data?.tokens||[],n=0;for(;!this.destroyed&&t===this.gen&&this.index<e.length&&!(++n>15e3);){let i=e[this.index++];if(i?.type===0){this.applyTextToken(i,!1);continue}if(i?.type===1){if(i.commandIdx===o.WAIT){if(!this.skipMode){let s=Math.min(Number(i.params?.[0])||60,500);s>0&&await b(s)}continue}if(i.commandIdx===o.CLICK){this.commitLine(),this.waitingClick=!0,this.nextEl.hidden=!1,this.savePosition(),this.updateProgressUi(),this.scheduleAuto();return}let r=this.execCommand(i,!1,!0);r!==null&&r>=0&&r<e.length&&r!==this.index&&(this.index=r);continue}}t===this.gen&&!this.destroyed&&this.index>=e.length&&this.showEnd()}async openBacklog(){this.modal&&this.modal.remove(),this.commitLine();let t=document.createElement("dialog");t.className="os-backlog-dlg",t.setAttribute("aria-label","\u53F0\u8BCD\u8BB0\u5F55");let e=t,n=document.createElement("div");n.className="os-modal-head";let i=document.createElement("span");i.textContent=`\u53F0\u8BCD\u8BB0\u5F55\uFF08${this.backlog.length} \u6761\uFF09`;let r=m("\u5173\u95ED"),s=()=>{t.open&&t.close(),t.remove(),this.modal===t&&(this.modal=null)};r.addEventListener("click",s),t.addEventListener("close",()=>{this.modal===t&&(this.modal=null),t.remove()}),t.addEventListener("click",c=>{let h=t.getBoundingClientRect();(c.clientX<h.left||c.clientX>h.right||c.clientY<h.top||c.clientY>h.bottom)&&s()}),n.append(i,r);let a=document.createElement("div");a.className="os-backlog-list";for(let c of[...this.backlog].reverse()){let h=document.createElement("div");h.className="os-backlog-item";let g=document.createElement("div");g.className="os-backlog-name",g.textContent=c.name||"\uFF08\u65C1\u767D\uFF09";let u=document.createElement("div");u.className="os-backlog-msg",u.textContent=c.text,h.append(g,u),a.appendChild(h)}this.backlog.length||(a.textContent="\u6682\u65E0\u53F0\u8BCD\u8BB0\u5F55\u3002"),e.appendChild(n),e.appendChild(a),this.root.appendChild(t),this.modal=t,t.showModal()}getState(){return{id:this.data?.id||this.metadata?.id||"",title:this.topTitle.textContent,index:this.index,total:this.data?.tokens?.length||0,speaker:this.currentSpeaker,text:this.currentText,displayedText:this.textEl?.textContent||"",waitingClick:this.waitingClick,typing:this.typeTimer!==null,autoMode:this.autoMode,skipMode:this.skipMode,ended:this.ended,backlogCount:this.backlog.length,stage:this.stage.stats()}}destroy(){this.destroyed=!0,this.gen++,this.clearTimers(),this.choiceResolver&&(this.choiceResolver(-1),this.choiceResolver=null),this.modal&&(this.modal.open&&this.modal.close(),this.modal.remove(),this.modal=null),this.stage.destroy(),this.root.remove();try{window.__activeOenshinPlayer===this&&(window.__activeOenshinPlayer=void 0),this.host.__oenshinPlayer=void 0}catch{}}};globalThis.CharacterVault.register("oenshinshix",{...E,storyHostId:"oenshin-reader",storyEngine:()=>"oenshin-adv",createStoryPlayer:(l,t,e)=>new f(l,t,e)});})();
