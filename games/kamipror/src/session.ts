/** Session token parsing and browser console extraction snippet (pure module, browser + Node safe). */

export const GAME_SITE_URL = 'https://play.games.dmm.co.jp/game/kamipror';

function validSessionId(value: unknown): string | null {
  const text = String(value || '').trim().replace(/^['"]|['"]$/g, '');
  if (!/^[A-Za-z0-9+/=_-]{120,1000}$/.test(text)) return null;
  // Laravel encrypted cookie payloads are base64 of {"iv":..., "value":..., "mac":...}
  if (text.startsWith('eyJ')) return text;
  return text.length >= 200 && text.length <= 600 ? text : null;
}

export function parseSessionInput(input: unknown): { sessionId: string } | null {
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    const direct = validSessionId(obj.sessionId || obj.sid || obj.token || obj.session || obj['X-KH-Session'] || obj['x-kh-session']);
    if (direct) return { sessionId: direct };
    for (const key of ['session', 'data', 'headers']) {
      if (obj[key] && typeof obj[key] === 'object') {
        const nested = parseSessionInput(obj[key]);
        if (nested) return nested;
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
    } catch { /* fall through to regex extraction */ }
  }
  const fieldMatch = text.match(/(?:sessionId|"session"|"sid"|"token"|x-kh-session)\s*["']?\s*[:=]\s*["']([A-Za-z0-9+/=_-]{120,1000})["']/i);
  if (fieldMatch) {
    const sid = validSessionId(fieldMatch[1]);
    if (sid) return { sessionId: sid };
  }
  // Scan for an embedded Laravel base64 token (may appear inside console log text).
  const candidates = text.match(/eyJ[A-Za-z0-9+/=_-]{120,900}/g) || [];
  for (const candidate of candidates) {
    const sid = validSessionId(candidate);
    if (sid) return { sessionId: sid };
  }
  return validSessionId(text) ? { sessionId: text } : null;
}

/**
 * Run in the DevTools Console. Always shows an on-page overlay immediately
 * (never relies on console.log / alert / prompt):
 * - If kh / X-KH-Session is reachable: polls kh and hooks XHR/fetch for 90s.
 * - If not reachable (e.g. Console context is "top" on play.games.dmm.co.jp):
 *   immediately shows step-by-step instructions to switch Console context to
 *   the inner frame on r.kamihimeproject.net (app.html).
 */
export const CONSOLE_SNIPPET = `(function(){
var done=false, timer=null, clock=null, left=90, open=null, setH=null, of=null, boxState="running";
function valid(s){return typeof s==="string"&&s.length>=120&&s.length<=1000&&/^[A-Za-z0-9+\\/=_-]+$/.test(s)?s:null;}
function make(tag, text, style){
  var n=document.createElement(tag);
  if(text) n.textContent=text;
  if(style) n.setAttribute("style", style);
  return n;
}
function hostParent(){
  return document.body || document.documentElement;
}
function box(){
  var b=document.getElementById("__kamipror_session_box");
  if(b) return b;
  b=make("div","", "position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#1e293b;color:#f8fafc;padding:16px 18px;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.7);font:14px/1.55 system-ui,sans-serif;width:min(680px,92vw);box-sizing:border-box;border:2px solid #38bdf8;");
  b.id="__kamipror_session_box";
  b.setAttribute("data-state","running");
  hostParent().appendChild(b);
  return b;
}
function mkBtn(label, bg, onClick){
  var b=make("button", label, "cursor:pointer;border:0;border-radius:6px;padding:8px 14px;font-size:13px;font-weight:600;color:#fff;background:"+bg+";");
  b.type="button";
  b.onclick=onClick;
  return b;
}
function restore(){
  try{
    if(open) XMLHttpRequest.prototype.open=open;
    if(setH) XMLHttpRequest.prototype.setRequestHeader=setH;
    if(of) window.fetch=of;
  }catch(e){}
}
function showRunning(){
  var b=box();
  var host = (typeof location!=="undefined" && location && location.hostname) ? location.hostname : "当前页面";
  var khObj = findKh(window, 0);
  var hasKh = !!khObj;
  var directOk = !!fromKh();
  b.setAttribute("data-state","running");
  b.style.borderColor = "#38bdf8";
  b.style.background = "#0f172a";
  var htmlHeader = directOk ? "⏳ 已读取到 sessionId，正在生成 Token…" : (hasKh ? "⏳ 已找到游戏 kh 对象，正在读取 sessionId…" : (host.indexOf("kamihimeproject.net")>=0 ? "⏳ 正在等待游戏会话初始化…" : "⚠ 当前 Console 在顶层网页（top），不在游戏框架里"));
  var guide = "";
  if(!hasKh){
    guide =
      '<div style="font-size:14px;font-weight:700;color:#fde047;margin:8px 0 6px;">当前上下文读不到 kh（top 页面与游戏 iframe 跨域隔离）。</div>' +
      '<div style="font-size:13px;color:#f1f5f9;line-height:1.7;">' +
      '请按下面 3 步切换控制台上下文（不用刷新游戏）：<br>' +
      '<b>①</b> 看 DevTools 的 <b>Console</b> 标签栏，点左上角上下文下拉框（现在写的是 <b>top</b>，值是 play.games.dmm.co.jp）。<br>' +
      '<b>②</b> 在下拉列表里选 <b style="color:#86efac">game_frame（osapi.games.dmm.com）</b> 或 <b style="color:#86efac">app.html（r.kamihimeproject.net）</b>（这两个框架都有 kh 会话，二选一即可，别选 top）。<br>' +
      '<b>③</b> 切过去后，回 CLH 重新点一次「复制控制台提取代码」，粘贴到新上下文里按回车即可。<br>' +
      '<span style="color:#94a3b8;font-size:12px;">（如果控制台被关过，也可以右键游戏画面里的画布 →「检查」，会自动选中对应框架。）</span></div>';
  }
  b.innerHTML =
    '<div style="font-weight:700;font-size:16px;color:'+(hasKh?'#7dd3fc':'#fbbf24')+';margin-bottom:6px;">'+htmlHeader+'</div>' +
    '<div style="font-size:12px;color:#cbd5e1;margin-bottom:6px;">当前代码运行位置：'+host+'</div>' +
    guide +
    '<div class="__kp_status" style="margin-top:10px;font-size:12px;color:#94a3b8;">后台持续监听中（剩余 <span class="__kp_left">'+left+'</span> 秒）：若已在正确框架但 kh 暂未就绪，可在游戏画面里点一下菜单触发请求。</div>' +
    '<div style="margin-top:10px;text-align:right;"><button type="button" class="__kp_close" style="cursor:pointer;border:0;border-radius:6px;padding:6px 12px;background:#475569;color:#fff;font-size:12px;">关闭</button></div>';
  try{ var closeBtn=b.querySelector(".__kp_close"); if(closeBtn) closeBtn.onclick=function(){ b.remove(); }; }catch(e){}
  updateLeft();
}
function updateLeft(){
  try{
    var el=box().querySelector(".__kp_left");
    if(el) el.textContent=String(left);
  }catch(e){}
}
function finish(sid){
  sid=valid(sid);
  if(done||!sid) return;
  done=true;
  if(timer) clearInterval(timer);
  if(clock) clearInterval(clock);
  restore();
  try{ window.__kamiprorSessionId=sid; }catch(e){}
  var b=box();
  boxState="ok";
  b.setAttribute("data-state","ok");
  b.style.borderColor="#22c55e";
  b.style.background="#052e16";
  b.style.color="#f0fdf4";
  b.innerHTML="";
  var h=make("div","✓ 已提取神姫R会话 Token！","font-weight:700;font-size:16px;color:#4ade80;margin-bottom:8px;");
  var ta=make("textarea","","width:100%;height:72px;font:12px/1.4 monospace;box-sizing:border-box;padding:6px;background:#022c22;color:#ecfccb;border:1px solid #16a34a;border-radius:6px;word-break:break-all;");
  ta.readOnly=true;
  ta.value=sid;
  var row=make("div","","display:flex;flex-wrap:wrap;gap:10px;margin-top:10px;align-items:center;");
  var tip=make("span","正在自动复制…","font-size:12px;color:#d1fae5;");
  function copyAll(){
    var ok=false;
    try{ ta.focus(); ta.select(); ok=document.execCommand("copy"); }catch(e){}
    try{ if(typeof copy==="function"){ copy(sid); ok=true; } }catch(e){}
    try{ if(navigator.clipboard&&navigator.clipboard.writeText){ navigator.clipboard.writeText(sid).then(function(){ tip.textContent="✓ 已复制到剪贴板！回 CLH 对话框 Ctrl+V 粘贴即可"; },function(){ tip.textContent=ok?"✓ 已复制！回 CLH 对话框 Ctrl+V 粘贴":"已全选文本，请按 Ctrl+C 复制后回 CLH 粘贴"; }); } }catch(e){}
    if(ok) tip.textContent="✓ 已复制！回 CLH 对话框 Ctrl+V 粘贴（或手动 Ctrl+C）";
    else tip.textContent="已尝试复制；若剪贴板为空请直接按 Ctrl+C（文本已全选）";
  }
  var copyBtn=mkBtn("点此复制 Token","#16a34a",function(){ copyAll(); });
  var closeBtn=mkBtn("关闭","#475569",function(){ b.remove(); });
  row.appendChild(copyBtn); row.appendChild(closeBtn); row.appendChild(tip);
  b.appendChild(h); b.appendChild(ta); b.appendChild(row);
  copyAll();
  try{ ta.focus(); ta.select(); }catch(e){}
}
function eachKh(cb){
  var seen=[];
  function walk(w, depth){
    if(!w || depth>5) return;
    for(var i=0;i<seen.length;i++) if(seen[i]===w) return;
    seen.push(w);
    try{ if(w.kh) cb(w.kh); }catch(e){}
    var n=0;
    try{ n=w.frames.length; }catch(e){ return; }
    for(var j=0;j<n;j++){
      try{ walk(w.frames[j], depth+1); }catch(e){}
    }
  }
  walk(window, 0);
  try{
    if(window.parent && window.parent!==window){
      var pk=null;
      try{ pk=window.parent.kh; }catch(e){}
      if(pk) cb(pk);
    }
  }catch(e){}
}
function findKh(){
  var found=null;
  eachKh(function(k){ if(!found) found=k; });
  return found;
}
function readKhSid(k){
  if(!k) return null;
  try{
    if(k.Session && typeof k.Session.getSessionId==="function"){
      var s0=valid(k.Session.getSessionId()); if(s0) return s0;
    }
  }catch(e){}
  try{
    var gs=(typeof k.createInstance==="function" && k.createInstance("gameSession")) || k.gameSession;
    if(gs && typeof gs.getSessionId==="function"){ var s1=valid(gs.getSessionId()); if(s1) return s1; }
  }catch(e){}
  try{ if(k.env && k.env.sessionId){ var s2=valid(k.env.sessionId); if(s2) return s2; } }catch(e){}
  return null;
}
function fromKh(){
  var out=null;
  eachKh(function(k){ if(!out) out=readKhSid(k); });
  return out;
}
try{
  showRunning();
  try{
    open=XMLHttpRequest.prototype.open;
    setH=XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader=function(k,v){ try{ if(String(k).toLowerCase()==="x-kh-session") finish(v); }catch(e){} return setH.apply(this,arguments); };
    of=window.fetch;
    if(of) window.fetch=function(u,o){
      try{
        var h=o&&o.headers;
        if(h){
          var v=(typeof Headers!=="undefined" && h instanceof Headers)?h.get("X-KH-Session"):(h["X-KH-Session"]||h["x-kh-session"]);
          if(v) finish(v);
        }
      }catch(e){}
      return of.apply(this,arguments);
    };
  }catch(e){}
  var direct=fromKh();
  if(direct){ finish(direct); return; }
  timer=setInterval(function(){ var v=fromKh(); if(v) finish(v); },800);
  clock=setInterval(function(){
    left--;
    if(left<=0){
      if(timer) clearInterval(timer);
      if(clock) clearInterval(clock);
      restore();
      if(!done){
        try{
          var b=box();
          if(boxState==="running"){
            var st=b.querySelector(".__kp_status");
            if(st) st.textContent="90 秒监听已结束，未捕获到 Token。请确认已切换到域名 r.kamihimeproject.net（app.html）的上下文后重新粘贴代码执行。";
          }
        }catch(e){}
      }
      return;
    }
    updateLeft();
  },1000);
}catch(err){
  try{
    var b=box();
    b.innerHTML='<div style="color:#fca5a5;font-weight:700;">提取脚本执行异常：'+String(err&&err.message||err)+'</div><div style="font-size:12px;color:#cbd5e1;margin-top:6px;">请确认在 game_frame（osapi.games.dmm.com）或 app.html（r.kamihimeproject.net）上下文里执行。</div>';
  }catch(e2){}
}
})()`;
