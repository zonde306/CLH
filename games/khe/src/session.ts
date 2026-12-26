/** 会话参数解析与浏览器控制台提取代码（纯模块，可被浏览器 viewer 打包共享）。 */

export interface ParsedSessionInput {
  token?: string; // 主 token（ptok 或 plat_jwt）
  ptok?: string;
  platJwt?: string;
  heroId?: string;
  source?: string;
}

export function decodeJwtPayload(jwt: string): any {
  try {
    const part = String(jwt || '').split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const B = (globalThis as any).Buffer;
    const text = B
      ? B.from(b64, 'base64').toString('utf8')
      : new TextDecoder().decode(Uint8Array.from(atob(b64), ch => ch.charCodeAt(0)));
    return JSON.parse(text);
  } catch { return null; }
}

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

export function parseSessionInput(input: unknown): ParsedSessionInput | null {
  if (!input) return null;
  if (typeof input === 'string') {
    const s = input.trim();
    if (!s) return null;
    try {
      const j = JSON.parse(s);
      return parseSessionInput(j);
    } catch { /* not JSON */ }
    try {
      if (s.includes('%')) {
        const d = decodeURIComponent(s);
        if (d !== s && (d.includes('token') || d.startsWith('{'))) return parseSessionInput(d);
      }
    } catch { /* ignore */ }
    const m = s.match(JWT_RE);
    if (m && m.length) {
      const plat = m.find(t => { const p = decodeJwtPayload(t); return p && p.server_id === undefined && p.platform_id; }) || m[0];
      const ptok = m.find(t => t !== plat && decodeJwtPayload(t)?.server_id !== undefined);
      if (ptok) return { token: ptok, ptok, platJwt: plat === ptok ? undefined : plat };
      return { token: plat, platJwt: plat };
    }
    // query string 形式：token=...&ptok=...&heroId=...
    if (s.includes('token=') || s.includes('ptok=')) {
      const usp = new URLSearchParams(s.replace(/^[?#]/, '').replace(/^.*[?#]/, ''));
      const ptok = usp.get('ptok') || '';
      const tok = usp.get('token') || '';
      const heroId = usp.get('heroId') || undefined;
      const out: ParsedSessionInput = {};
      if (ptok) out.ptok = ptok;
      if (tok || ptok) { out.token = tok || ptok; if (!out.ptok) out.platJwt = tok; }
      if (heroId) out.heroId = heroId;
      return out.token ? out : null;
    }
    return null;
  }
  if (typeof input === 'object') {
    const o = input as any;
    const sess = o.session && typeof o.session === 'object' ? { ...o.session, ...o } : o;
    if (sess.sessionJson) {
      const inner = parseSessionInput(sess.sessionJson);
      if (inner) {
        if (sess.heroId && !inner.heroId) inner.heroId = String(sess.heroId);
        return inner;
      }
    }
    let token = String(sess.token || sess.jwt || '').trim();
    let ptok = String(sess.ptok || '').trim();
    let platJwt = String(sess.platJwt || '').trim();
    if (!token && !ptok && !platJwt && (sess.userId || sess.sessionToken)) return null;
    if (!token && !ptok && !platJwt) {
      // 对象里其它字段再找一次 JWT（如 {sessionText: "..."}）
      for (const v of Object.values(o)) {
        if (typeof v === 'string' && v.includes('eyJ')) {
          const p = parseSessionInput(v);
          if (p) { token = p.token || ''; ptok = p.ptok || ''; platJwt = p.platJwt || ''; break; }
        }
      }
    }
    if (!token && ptok) token = ptok;
    if (!token && platJwt) token = platJwt;
    if (!token) return null;
    const tPay = decodeJwtPayload(token);
    // 若传入的 token 实为 plat_jwt（无 server_id）且没有独立 ptok，让它走完整无头链路
    const isPlatToken = tPay && tPay.server_id === undefined && tPay.platform_id !== undefined;
    if (isPlatToken && !platJwt) {
      platJwt = token;
      token = '';
    }
    const out: ParsedSessionInput = {};
    if (ptok) out.ptok = ptok;
    if (platJwt) out.platJwt = platJwt;
    if (token) {
      out.token = token;
      if (!out.ptok && decodeJwtPayload(token)?.server_id !== undefined) out.ptok = token;
    } else if (out.ptok) {
      out.token = out.ptok;
    } else if (out.platJwt) {
      out.token = out.platJwt;
    }
    const hid = sess.heroId || sess.res_id || sess.resId;
    if (hid) out.heroId = String(hid);
    return (out.token || out.ptok || out.platJwt) ? out : null;
  }
  return null;
}

/** 浏览器控制台提取代码：不依赖 alert/confirm/prompt，不依赖 console.log 可见性，非 top iframe 内用悬浮 DOM 面板展示结果。 */
export const CONSOLE_SNIPPET = [
  ';(function(){',
  '  if (window.__kheTokenExtractor) { try { window.__kheTokenExtractor.show(); return; } catch (e) {} }',
  '  var P = { found: {}, timers: [], el: null, ta: null, st: null, hint: null, done: false };',
  '  function esc(s){ return String(s == null ? "" : s); }',
  '  function mkPanel(){',
  '    var root = document.documentElement || document.body;',
  '    if (!root) return;',
  '    var d = document.createElement("div");',
  '    d.style.cssText = "position:fixed;top:14px;right:14px;z-index:2147483647;width:440px;max-width:92vw;background:#0f172a;color:#e2e8f0;border:2px solid #22c55e;border-radius:10px;padding:12px 14px;box-shadow:0 8px 32px rgba(0,0,0,.45);font:13px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif";',
  '    var h = document.createElement("div"); h.style.cssText = "font-weight:700;font-size:14px;margin-bottom:6px;color:#86efac"; h.textContent = "神妖伝 XH2 · 会话参数提取"; d.appendChild(h);',
  '    var st = document.createElement("div"); st.style.cssText = "margin-bottom:8px;white-space:pre-wrap;color:#cbd5e1"; st.textContent = "正在扫描当前窗口与已加载页面中的 token，并监听后续登录/小游戏请求（最长 90 秒）…"; d.appendChild(st);',
  '    var ta = document.createElement("textarea"); ta.readOnly = true; ta.placeholder = "捕获到参数后会自动填入这里"; ta.style.cssText = "width:100%;height:92px;box-sizing:border-box;background:#020617;color:#f8fafc;border:1px solid #334155;border-radius:6px;padding:6px;font:12px/1.4 monospace;resize:vertical"; d.appendChild(ta);',
  '    var bar = document.createElement("div"); bar.style.cssText = "display:flex;gap:8px;margin-top:8px;flex-wrap:wrap";',
  '    var b1 = document.createElement("button"); b1.type = "button"; b1.textContent = "点此复制参数"; b1.style.cssText = "background:#22c55e;color:#052e16;border:0;border-radius:6px;padding:6px 14px;font-weight:700;cursor:pointer";',
  '    b1.onclick = function(){ ta.focus(); ta.select(); var ok = false; try { ok = document.execCommand("copy"); } catch(e){} if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(ta.value).then(function(){ b1.textContent = "已复制 ✓"; setTimeout(function(){ b1.textContent = "点此复制参数"; }, 1800); }, function(){}); } if (ok) { b1.textContent = "已复制 ✓"; setTimeout(function(){ b1.textContent = "点此复制参数"; }, 1800); } };',
  '    var b2 = document.createElement("button"); b2.type = "button"; b2.textContent = "关闭提示框"; b2.style.cssText = "background:#334155;color:#e2e8f0;border:0;border-radius:6px;padding:6px 12px;cursor:pointer";',
  '    b2.onclick = function(){ d.style.display = "none"; };',
  '    bar.appendChild(b1); bar.appendChild(b2); d.appendChild(bar);',
  '    var hint = document.createElement("div"); hint.style.cssText = "margin-top:8px;font-size:12px;color:#94a3b8"; hint.textContent = "提示：跨源 iframe 内 Chrome 禁用 alert/prompt 与顶层剪贴板时，直接点上方「点此复制参数」即可；也可手动 Ctrl+A / Ctrl+C 复制文本框内容。"; d.appendChild(hint);',
  '    root.appendChild(d);',
  '    P.el = d; P.ta = ta; P.st = st;',
  '    P.show = function(){ d.style.display = "block"; };',
  '  }',
  '  function looksJwt(t){ return typeof t === "string" && /^eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/.test(t.trim()); }',
  '  function scanTextForJwt(s, tag){',
  '    if (!s || typeof s !== "string" || s.indexOf("eyJ") < 0) return;',
  '    var re = /eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}/g, m;',
  '    while ((m = re.exec(s))) { classify(m[0], tag); }',
  '  }',
  '  function classify(tok, tag){',
  '    tok = esc(tok).trim(); if (!looksJwt(tok)) return;',
  '    try {',
  '      var p = JSON.parse(decodeURIComponent(escape(atob(tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))));',
  '      if (p && p.server_id !== undefined) { P.found.ptok = tok; } else if (p && p.platform_id !== undefined) { P.found.platJwt = tok; } else { P.found.platJwt = P.found.platJwt || tok; }',
  '    } catch (e) { P.found.platJwt = P.found.platJwt || tok; }',
  '    if (!P.found.token) P.found.token = P.found.ptok || P.found.platJwt || tok;',
  '    update(tag);',
  '  }',
  '  function update(src){',
  '    var out = { kind: "khe-session" };',
  '    if (P.found.ptok) out.ptok = P.found.ptok;',
  '    if (P.found.platJwt) out.platJwt = P.found.platJwt;',
  '    var mainTok = P.found.ptok || P.found.platJwt || P.found.token;',
  '    if (mainTok) out.token = mainTok;',
  '    if (P.found.heroId) out.heroId = P.found.heroId;',
  '    if (!mainTok) return;',
  '    var s = JSON.stringify(out);',
  '    if (P.ta) { P.ta.value = s; P.ta.style.borderColor = "#22c55e"; }',
  '    if (P.st) P.st.textContent = "✓ 已捕获会话 token（来源：" + (src || "缓存") + "）\\n请点下方「点此复制参数」，回 CLH 对话框粘贴并点击「开始拉取」。（本提示框 60 秒内仍可捕获更完整的 ptok，可稍后再次复制）";',
  '    try { console.log("[khe] session captured via " + (src || "") + ", length=" + s.length); } catch (e) {}',
  '    try { if (!P.done && navigator.clipboard && navigator.clipboard.writeText) { P.done = true; navigator.clipboard.writeText(s).catch(function(){}); } } catch (e) {}',
  '  }',
  '  function scanObjForHero(o){',
  '    try { if (o && typeof o === "object") { if (o.heroId) P.found.heroId = String(o.heroId); else if (o.res_id) P.found.heroId = String(o.res_id); } } catch (e) {}',
  '  }',
  '  function scanWindow(w, depth){',
  '    if (!w) return;',
  '    try {',
  '      var LC = w.LoadingConst;',
  '      if (LC) {',
  '        if (looksJwt(LC.TOKEN)) classify(LC.TOKEN, "LoadingConst.TOKEN");',
  '        var sn = LC.snUserInfoJson;',
  '        if (typeof sn === "string") { try { sn = JSON.parse(decodeURIComponent(sn)); } catch(e2){ try { sn = JSON.parse(sn); } catch(e3){} } }',
  '        if (sn && sn.token) classify(sn.token, "snUserInfoJson");',
  '      }',
  '    } catch (e) {}',
  '    try { var hp = w.htgPlatSdk; if (hp) { var u = (typeof hp.getUrlParam === "function" ? hp.getUrlParam("token") : "") || (hp.urlParam && hp.urlParam.token); if (u) classify(u, "urlParam.token"); } } catch (e) {}',
  '    try { scanTextForJwt(w.location.href, "location"); } catch (e) {}',
  '    try {',
  '      for (var si = 0; si < 2; si++) {',
  '        var st = si === 0 ? w.localStorage : w.sessionStorage; if (!st) continue;',
  '        for (var i = 0; i < st.length; i++) { var k = st.key(i) || ""; var v = st.getItem(k) || ""; if (/token|jwt|user|login|auth/i.test(k)) { scanTextForJwt(v, "storage:" + k); scanTextForJwt(k, "key"); } }',
  '      }',
  '    } catch (e) {}',
  '    try {',
  '      var inst = w.HtgInstance || w.App || w.app; if (inst) scanObjForHero(inst);',
  '      var cfg = w.getConfig || w.g || w.__INIT_CONFIG__; if (cfg && cfg.heroId) P.found.heroId = String(cfg.heroId);',
  '    } catch (e) {}',
  '    if (depth < 2) { try { var fs = w.document.querySelectorAll("iframe"); for (var j = 0; j < fs.length; j++) { try { if (fs[j].contentWindow) scanWindow(fs[j].contentWindow, depth + 1); } catch (e) {} } } catch (e) {} }',
  '  }',
  '  function hookWindow(w){',
  '    try {',
  '      if (!w || w.__kheHooked) return; w.__kheHooked = true;',
  '      if (w.fetch) {',
  '        var of = w.fetch.bind(w);',
  '        w.fetch = function(input, init){',
  '          try {',
  '            var url = typeof input === "string" ? input : (input && input.url) || "";',
  '            var headers = (init && init.headers) || (input && input.headers);',
  '            if (headers) {',
  '              var tok = null;',
  '              if (typeof headers.get === "function") tok = headers.get("token");',
  '              else if (Array.isArray(headers)) { for (var i=0;i<headers.length;i++) if (String(headers[i][0]).toLowerCase()==="token") tok = headers[i][1]; }',
  '              else { for (var k in headers) if (String(k).toLowerCase() === "token") tok = headers[k]; }',
  '              if (tok && url.indexOf("ingame") >= 0) classify(tok, "fetch header");',
  '            }',
  '            var body = init && init.body;',
  '            if (body && (url.indexOf("initData2") >= 0 || url.indexOf("getServiceToken") >= 0 || url.indexOf("getJsonContent") >= 0)) {',
  '              var bs = typeof body === "string" ? body : (body.toString ? body.toString() : "");',
  '              scanBodyForPtok(bs);',
  '            }',
  '          } catch (e) {}',
  '          return of(input, init);',
  '        };',
  '      }',
  '      if (w.XMLHttpRequest) {',
  '        var XP = w.XMLHttpRequest.prototype;',
  '        if (!XP.__kheOpen) {',
  '          var oo = XP.open, os = XP.send, oh = XP.setRequestHeader;',
  '          XP.open = function(m, u){ this.__kUrl = String(u || ""); this.__kH = {}; return oo.apply(this, arguments); };',
  '          XP.setRequestHeader = function(k, v){ try { if (this.__kH) this.__kH[String(k).toLowerCase()] = String(v); } catch(e){} return oh.apply(this, arguments); };',
  '          XP.send = function(body){',
  '            try {',
  '              var u = this.__kUrl || "";',
  '              if (this.__kH && this.__kH.token && u.indexOf("ingame") >= 0) classify(this.__kH.token, "xhr token header");',
  '              if (u.indexOf("getConfig") >= 0 && this.__kH && this.__kH.token) classify(this.__kH.token, "getConfig header");',
  '              if (body && typeof body === "string" && (u.indexOf("initData2") >= 0 || u.indexOf("getServiceToken") >= 0)) scanBodyForPtok(body);',
  '            } catch (e) {}',
  '            return os.apply(this, arguments);',
  '          };',
  '          XP.__kheOpen = true;',
  '        }',
  '      }',
  '    } catch (e) {}',
  '  }',
  '  function scanBodyForPtok(bs){',
  '    try { var usp = new URLSearchParams(bs); var t = usp.get("token"); if (t) { classify(t, "initData2 body"); P.found.ptok = t; } var h = usp.get("heroId"); if (h) P.found.heroId = h; } catch (e) {}',
  '  }',
  '  function hookAll(){',
  '    hookWindow(window);',
  '    try { if (window.parent !== window) hookWindow(window.parent); } catch (e) {}',
  '    try { var fs = document.querySelectorAll("iframe"); for (var i = 0; i < fs.length; i++) { try { hookWindow(fs[i].contentWindow); } catch (e) {} } } catch (e) {}',
  '  }',
  '  window.__kheTokenExtractor = { show: function(){ if (P.el) P.el.style.display = "block"; }, P: P };',
  '  mkPanel();',
  '  scanWindow(window, 0);',
  '  hookAll();',
  '  var tick = 0;',
  '  var iv = setInterval(function(){ tick++; if (tick > 45) { clearInterval(iv); return; } try { scanWindow(window, 0); hookAll(); } catch (e) {} }, 2000);',
  '  if (!P.found.ptok && !P.found.platJwt && P.st) {',
  '    var hasCross = false; try { var frs = document.querySelectorAll("iframe"); for (var q = 0; q < frs.length; q++) { try { if (frs[q].contentWindow && !frs[q].contentWindow.location.href) hasCross = true; frs[q].contentWindow.location.href = frs[q].contentWindow.location.href; } catch (e) { if (e) hasCross = true; } } } catch (e) {}',
  '    P.st.textContent = "暂未在已扫描作用域直接命中内存中的 token，正在后台监听游戏请求（90 秒）…\\n若 10 秒后仍无结果：请在游戏内点一次菜单或 H 小游戏入口触发请求；若你是在顶层页面(top)执行且提示跨源，请在 Console 顶部上下文下拉框切换到游戏 iframe（含 osapi / game_frame / ingame 字样）后重新粘贴执行。";',
  '  }',
  '})();'
].join('\n');
