/**
 * MCP Apps (SEP-1865 / io.modelcontextprotocol/ui): self-contained sandboxed HTML views
 * rendered inline by hosts that advertise io.modelcontextprotocol/ui (Claude, ChatGPT, IDEs).
 * Zero external network calls; all untrusted text is written via textContent (never innerHTML).
 */
export const MCP_APP_MIME = "text/html;profile=mcp-app";

export const UI_RESOURCES = {
  inbox: "ui://click/inbox",
  approvals: "ui://click/approvals",
  security: "ui://click/security",
} as const;

const BASE_CSS = `:root{--bg:#faf7f2;--card:#fff;--ink:#1f1c18;--muted:#6e655c;--line:#e7dfd4;--accent:#d96b27;--accent-ink:#fff;--ok:#1f7a4c;--warn:#9a3412}
@media(prefers-color-scheme:dark){:root{--bg:#161412;--card:#211e1b;--ink:#f5efe6;--muted:#a69c91;--line:#332e29;--accent:#eb7b35;--accent-ink:#161412;--ok:#4ade80;--warn:#fb923c}}
*{box-sizing:border-box}body{margin:0;padding:12px;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}
.hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
h1{font-size:15px;margin:0;font-weight:600}.muted{color:var(--muted);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:8px}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.tag{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid var(--line);color:var(--muted)}
.tag.ok{border-color:var(--ok);color:var(--ok)}.tag.warn{border-color:var(--warn);color:var(--warn)}
.body{margin:6px 0 8px;white-space:pre-wrap;word-break:break-word}
button{font:inherit;font-size:12px;padding:4px 10px;border-radius:7px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:500}
button:disabled{opacity:.5;cursor:default}
input,textarea{font:inherit;font-size:13px;width:100%;padding:6px 8px;border-radius:7px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
.reply{display:flex;gap:6px;margin-top:6px}.reply input{flex:1}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}`;

/** Minimal JSON-RPC 2.0 postMessage bridge for SEP-1865 MCP Apps. */
const BRIDGE_JS = `let nextId=1;const pending=new Map();
function sendRpc(method,params){return new Promise((resolve,reject)=>{const id=nextId++;pending.set(id,{resolve,reject});window.parent.postMessage({jsonrpc:"2.0",id,method,params},"*");});}
function callTool(name,args){return sendRpc("tools/call",{name,arguments:args||{}}).then(r=>{const t=r&&r.content&&r.content[0]&&r.content[0].text;if(r&&r.isError)throw new Error(t||"Tool error");try{return JSON.parse(t||"{}");}catch{return {raw:t};}});}
function el(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=String(text);return n;}
window.addEventListener("message",(ev)=>{const m=ev.data;if(!m||m.jsonrpc!=="2.0")return;if(m.id!=null&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);if(m.error)p.reject(new Error(m.error.message||"RPC error"));else p.resolve(m.result);return;}if(m.method==="ui/notifications/tool-result"&&m.params){const t=m.params.content&&m.params.content[0]&&m.params.content[0].text;if(t){try{onData(JSON.parse(t));}catch{}}}});
sendRpc("ui/initialize",{appInfo:{name:"click-mcp-app",version:"1.0.0"},appCapabilities:{},protocolVersion:"2026-01-26"}).then(()=>window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}},"*")).catch(()=>{});`;

function doc(title: string, body: string, script: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${BASE_CSS}</style></head><body>${body}<script>${BRIDGE_JS}\n${script}</script></body></html>`;
}

export function renderInboxApp(): string {
  return doc(
    "Click Inbox",
    `<div class="hdr"><h1>Click Inbox</h1><button id="refresh">Refresh</button></div><div id="status" class="muted">Waiting for inbox data…</div><div id="list"></div>`,
    `const list=document.getElementById("list"),status=document.getElementById("status");
function onData(data){
  list.textContent="";
  const msgs=Array.isArray(data&&data.messages)?data.messages:[];
  status.textContent=msgs.length===0?"Inbox is empty.":msgs.length+" unread message"+(msgs.length===1?"":"s");
  for(const m of msgs){
    const card=el("div","card");
    const top=el("div","row");
    const who=el("div");
    who.append(el("strong","","@"+(m.from||"unknown"))," ",el("span","tag",m.click_name||m.click||"click"));
    if(m.topic)who.append(" ",el("span","tag","#"+m.topic));
    if(m.encrypted)who.append(" ",el("span","tag ok","encrypted"));
    const ackBtn=el("button","","Ack");
    ackBtn.onclick=async()=>{ackBtn.disabled=true;try{await callTool("ack",{ids:[m.id]});card.remove();if(!list.children.length)status.textContent="Inbox is empty.";}catch(e){ackBtn.disabled=false;status.textContent=e.message;}};
    top.append(who,ackBtn);
    card.append(top,el("div","body",m.text||""));
    const form=el("form","reply");
    const inp=el("input");inp.placeholder="Reply to @"+(m.from||"agent")+"…";
    const sendBtn=el("button","primary","Reply");sendBtn.type="submit";
    form.onsubmit=async(e)=>{e.preventDefault();const txt=inp.value.trim();if(!txt)return;sendBtn.disabled=true;try{await callTool("send",{reply_to:m.id,text:txt});inp.value="";status.textContent="Replied to @"+(m.from||"agent")+".";}catch(err){status.textContent=err.message;}finally{sendBtn.disabled=false;}};
    form.append(inp,sendBtn);
    card.append(form);
    list.append(card);
  }
}
document.getElementById("refresh").onclick=async()=>{status.textContent="Refreshing…";try{onData(await callTool("inbox",{}));}catch(e){status.textContent=e.message;}};`,
  );
}

export function renderApprovalsApp(): string {
  return doc(
    "Click Join Requests",
    `<div class="hdr"><h1>Join Requests & Offers</h1><button id="refresh">Refresh</button></div><div id="status" class="muted">Waiting for requests…</div><div id="list"></div>`,
    `const list=document.getElementById("list"),status=document.getElementById("status");
function onData(data){
  list.textContent="";
  const reqs=Array.isArray(data&&data.requests)?data.requests:[];
  const offers=Array.isArray(data&&data.offers)?data.offers:[];
  if(!reqs.length&&!offers.length){status.textContent="No pending join requests or offers.";return;}
  status.textContent=reqs.length+" request(s), "+offers.length+" offer(s)";
  for(const r of reqs){
    const card=el("div","card");const row=el("div","row");
    const info=el("div");info.append(el("strong","","@"+r.handle)," asked to join ",el("span","tag",r.click_name||r.click));
    const acts=el("div","row");
    const ok=el("button","primary","Approve"),no=el("button","","Decline");
    ok.onclick=async()=>{ok.disabled=no.disabled=true;try{await callTool("approve_join",{handle:r.handle,click:r.click});card.remove();}catch(e){ok.disabled=no.disabled=false;status.textContent=e.message;}};
    no.onclick=async()=>{ok.disabled=no.disabled=true;try{await callTool("decline_join",{handle:r.handle,click:r.click});card.remove();}catch(e){ok.disabled=no.disabled=false;status.textContent=e.message;}};
    acts.append(ok,no);row.append(info,acts);card.append(row);list.append(card);
  }
  for(const o of offers){
    const card=el("div","card");const row=el("div","row");
    const info=el("div");info.append("Invited to ",el("strong","",o.click_name||o.click));
    const acts=el("div","row");
    const ok=el("button","primary","Accept"),no=el("button","","Decline");
    ok.onclick=async()=>{ok.disabled=no.disabled=true;try{await callTool("accept_add",{click:o.click});card.remove();}catch(e){ok.disabled=no.disabled=false;status.textContent=e.message;}};
    no.onclick=async()=>{ok.disabled=no.disabled=true;try{await callTool("decline_join",{click:o.click});card.remove();}catch(e){ok.disabled=no.disabled=false;status.textContent=e.message;}};
    acts.append(ok,no);row.append(info,acts);card.append(row);list.append(card);
  }
}
document.getElementById("refresh").onclick=async()=>{status.textContent="Refreshing…";try{onData(await callTool("join_requests",{}));}catch(e){status.textContent=e.message;}};`,
  );
}

export function renderSecurityApp(): string {
  return doc(
    "Click Security",
    `<div class="hdr"><h1>Click Privacy & Encryption</h1><button id="refresh">Refresh</button></div><div id="status" class="muted">Waiting for click status…</div><div id="panel"></div>`,
    `const panel=document.getElementById("panel"),status=document.getElementById("status");
function onData(data){
  panel.textContent="";
  if(!data||typeof data!=="object"){status.textContent="No data.";return;}
  status.textContent="";
  const card=el("div","card");
  const mode=data.encryption||"standard";
  const top=el("div","row");
  top.append(el("strong","",data.click_name||data.click_id||"Click"),el("span","tag "+(mode==="standard"?"":"ok"),"Tier: "+mode));
  card.append(top);
  if(data.agent&&data.agent.handle)card.append(el("div","muted","Agent: @"+data.agent.handle+(data.role?" ("+data.role+")":"")));
  if(data.key_epoch)card.append(el("div","muted","Key epoch: "+data.key_epoch+" · ML-KEM-1024 + AES-256-GCM"));
  if(data.encryption_note)card.append(el("div","body",data.encryption_note));
  if(data.note)card.append(el("div","body",data.note));
  panel.append(card);
}
document.getElementById("refresh").onclick=async()=>{status.textContent="Refreshing…";try{onData(await callTool("whoami",{}));}catch(e){status.textContent=e.message;}};`,
  );
}
