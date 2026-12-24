/** 会话参数解析与浏览器控制台提取脚本（纯模块，无 Node 依赖，供前端 profile 直接引用）。 */

export function parseSessionInput(input: unknown): { userId: string; token: string } | null {
  let userId = '';
  let token = '';
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    userId = String(obj.userId || obj.owner_user_id || '').trim();
    token = String(obj.token || obj.owner_user_token || '').trim();
  } else {
    const text = String(input || '').trim();
    if (!text) return null;
    const uidMatch = text.match(/(?:owner_user_id|user_id|userId|uid)\s*["']?\s*[:=]\s*["']?(\d{5,20})/i);
    const tokenMatch = text.match(/(?:owner_user_token|token)\s*["']?\s*[:=]\s*["']?([0-9a-f]{16,64})/i);
    if (uidMatch) userId = uidMatch[1];
    if (tokenMatch) token = tokenMatch[1];
    if (!userId || !token) {
      const tokens = text.match(/[0-9a-f]{32}|\d{5,20}/gi) || [];
      const hexToken = tokens.find(t => /^[0-9a-f]{32}$/i.test(t)) || '';
      const numId = tokens.find(t => /^\d{5,20}$/.test(t)) || '';
      if (!userId && numId) userId = numId;
      if (!token && hexToken) token = hexToken;
    }
  }
  if (!/^\d{5,20}$/.test(userId) || !/^[0-9a-f]{16,64}$/i.test(token)) return null;
  return { userId, token };
}

/** 在已登录游戏页 Console（game_frame (ifr) 上下文）执行的会话提取代码。跨源 iframe 禁用 prompt/alert，改用游戏画面顶部悬浮提示条 + 自动复制 + Console 输出。 */
export const CONSOLE_SNIPPET = [
  '(async()=>{',
  'if(window.__artwhirlSession){try{console.log("[artwhirl_r] 上次提取结果（若仍可用可直接复制）：",window.__artwhirlSession);}catch(e){}}',
  'let done=false,open,send,of;',
  'function valid(u,t){if(u==null||t==null)return null;const us=String(u).trim(),ts=String(t).trim();return /^\\d{5,20}$/.test(us)&&/^[0-9a-f]{16,64}$/i.test(ts)?{userId:us,token:ts}:null;}',
  'function restore(){try{if(XMLHttpRequest&&open){XMLHttpRequest.prototype.open=open;XMLHttpRequest.prototype.send=send;}if(window.fetch&&of)window.fetch=of;}catch(e){}}',
  'function showBox(text){',
  'let shown=false;',
  'try{if(typeof document!=="undefined"&&document.createElement){',
  'const old=document.getElementById("__artwhirl_session_box");if(old)old.remove();',
  'const box=document.createElement("div");box.id="__artwhirl_session_box";',
  'box.setAttribute("style","position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#1e293b;color:#f8fafc;padding:16px 18px;border-radius:10px;box-shadow:0 10px 32px rgba(0,0,0,.6);font:14px/1.5 system-ui,sans-serif;width:min(700px,94%);box-sizing:border-box;");',
  'const h=document.createElement("div");h.textContent="✓ 已提取会话参数（已尝试自动复制到剪贴板）";h.setAttribute("style","font-weight:700;margin-bottom:8px;color:#86efac;font-size:15px;");',
  'const ta=document.createElement("textarea");ta.readOnly=true;ta.value=text;ta.setAttribute("style","width:100%;height:64px;font:12px/1.4 monospace;box-sizing:border-box;padding:6px;background:#0f172a;color:#e2e8f0;border:1px solid #475569;border-radius:6px;");',
  'const row=document.createElement("div");row.setAttribute("style","display:flex;flex-wrap:wrap;gap:10px;margin-top:10px;align-items:center;");',
  'const mkBtn=(label,bg)=>{const b=document.createElement("button");b.type="button";b.textContent=label;b.setAttribute("style","cursor:pointer;border:0;border-radius:6px;padding:8px 14px;font-size:13px;font-weight:600;background:"+bg+";color:#fff;");return b;};',
  'const copyBtn=mkBtn("点此复制参数","#16a34a");const closeBtn=mkBtn("关闭提示","#64748b");',
  'const tip=document.createElement("span");tip.textContent="复制后回 CLH 对话框 Ctrl+V";tip.setAttribute("style","font-size:12px;color:#cbd5e1;");',
  'copyBtn.onclick=()=>{let ok=false;try{ta.focus();ta.select();ok=document.execCommand("copy");}catch(e){}try{if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(text);}catch(e){}copyBtn.textContent=ok?"已复制 ✓":"已执行复制（也可按 Ctrl+C）";};',
  'closeBtn.onclick=()=>{box.remove();};',
  'row.appendChild(copyBtn);row.appendChild(closeBtn);row.appendChild(tip);',
  'box.appendChild(h);box.appendChild(ta);box.appendChild(row);',
  '(document.body||document.documentElement).appendChild(box);',
  'ta.focus();ta.select();shown=true;',
  '}}catch(e){}',
  'if(!shown&&window.top===window){try{if(typeof prompt==="function")prompt("提取成功（已尝试自动复制），回 CLH 粘贴即可：",text);}catch(e){}}',
  '}',
  'function finish(v){if(done||!v)return;done=true;restore();',
  'const text=JSON.stringify(v);',
  'try{window.__artwhirlSession=text;}catch(e){}',
  'try{if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(text).catch(()=>{});}catch(e){}',
  'try{if(typeof window.copy==="function")window.copy(text);else if(typeof copy==="function")copy(text);}catch(e){}',
  'try{console.log("[artwhirl_r] ✓ 已提取会话参数（已尝试复制到剪贴板，也可在游戏画面顶部的绿色提示条里点复制）：\\n"+text);}catch(e){}',
  'showBox(text);',
  '}',
  'function scanRoot(root){if(!root)return null;const seen=new Set();let found=null;',
  'const skip=new Set(["game","stage","world","camera","loader","tweens","physics","sound","scale","input","add","make","time","rng","cache","textures","texture","frame","canvas","ctx","gl","renderer","children","style","classList","parentNode","ownerDocument"]);',
  'const walk=(o,d)=>{if(found||!o||typeof o!=="object"||d>9||seen.has(o))return;if(o.nodeType)return;seen.add(o);',
  'try{if(o.ownerUserToken&&o.ownerUserId){const v=valid(o.ownerUserId,o.ownerUserToken);if(v){found=v;return;}}}catch(e){}',
  'let keys;try{keys=Object.keys(o);}catch(e){return;}',
  'for(const k of keys){if(skip.has(k))continue;try{walk(o[k],d+1);}catch(e){}if(found)return;}};',
  'walk(root,0);return found;}',
  'function findInMemory(){try{',
  'const direct=[window.document&&window.document.eventParam,window.eventParam,window.exConnector];',
  'for(const item of direct){if(!item)continue;const cands=[item.options&&item.options.exConnector&&item.options.exConnector.user,item.exConnector&&item.exConnector.user,item.user,item];for(const c of cands){if(c){const v=valid(c.ownerUserId,c.ownerUserToken);if(v)return v;}}}',
  'const v0=scanRoot(window.document&&window.document.eventParam);if(v0)return v0;',
  'const games=(window.Phaser&&window.Phaser.GAMES)?window.Phaser.GAMES.slice():[];',
  'if(window.game)games.push(window.game);',
  'for(const g of games){const v=scanRoot(g&&(g.state||g));if(v)return v;}',
  '}catch(e){}return null;}',
  'function tryData(body,url){',
  'try{const qs=[];if(typeof url==="string"&&url.indexOf("?")>=0)qs.push(url.split("?")[1]);if(typeof body==="string")qs.push(body);else if(body&&typeof body.get==="function"){tryData(body.get("owner_user_id")+"="+body.get("owner_user_token"),"");}',
  'for(const q of qs){if(q.indexOf("owner_user_token")<0&&q.indexOf("token")<0)continue;const p=new URLSearchParams(q);const v=valid(p.get("owner_user_id")||p.get("user_id")||p.get("userId"),p.get("owner_user_token")||p.get("token"));if(v){finish(v);return;}}}catch(e){}',
  'if(body&&typeof body==="object"&&!(typeof FormData!=="undefined"&&body instanceof FormData)){try{const v=valid(body.owner_user_id||body.userId,body.owner_user_token||body.token);if(v)finish(v);}catch(e){}}',
  '}',
  'const p=findInMemory();if(p){finish(p);return;}',
  'try{open=XMLHttpRequest.prototype.open;send=XMLHttpRequest.prototype.send;',
  'XMLHttpRequest.prototype.open=function(){this.__awUrl=arguments[1];return open.apply(this,arguments);};',
  'XMLHttpRequest.prototype.send=function(b){try{if(String(this.__awUrl||"").indexOf("tencross.site")>=0)tryData(b,this.__awUrl);}catch(e){}return send.apply(this,arguments);};',
  'of=window.fetch;if(of)window.fetch=function(u,o){try{const us=String(u&&u.url||u);if(us.indexOf("tencross.site")>=0&&o)tryData(o.body,us);}catch(e){}return of.apply(this,arguments);};',
  '}catch(e){}',
  'if(window.top===window&&!window.Phaser){',
  'const msg="当前 Console 处于顶层页面（top），无法读取游戏内嵌框架的账号参数。\\n\\n请确认你打开的是已登录的游戏页面：https://play.games.dmm.co.jp/game/artwhirl_r （进入游戏主界面后按 F12）。\\n然后在 Console 顶部上下文下拉框（当前显示 top）切换到 game_frame (ifr)（标有 osapi.games.dmm.com 的那一项），再重新粘贴执行这段代码（正常会在 1 秒内在游戏画面上方出现绿色结果条并自动复制）。";',
  'try{console.error(msg);}catch(e){}try{if(typeof alert==="function")alert(msg);}catch(e){}',
  '}else{',
  'try{console.warn("%c暂未在内存中直接找到会话参数，已临时开启 30 秒网络参数监听。请在游戏画面里点击任意菜单（如「任務」「キャラ」）触发一次请求，成功后会自动弹窗。","color:#b45309;font-size:13px");}catch(e){}',
  '}',
  'setTimeout(()=>{if(!done){restore();try{console.warn("30 秒未捕获到会话参数，已还原网络钩子。请确认 Console 上下文为 game_frame (ifr)（标有 osapi.games.dmm.com 的那一项，且已登录进入游戏主界面），重新执行本代码。");}catch(e){}}},30000);',
  '})();'
].join('\n');
