'use strict';
const $ = id => document.getElementById(id);
let token = '', editing = null, connections = [], endpoint = null;
function loggedOut(message=''){
  token=''; editing=null; connections=[]; endpoint=null;
  $('issued-token').value='';$('issued').hidden=true;
  $('entry-form').reset();$('editor').hidden=true;$('password-form').reset();
  $('connections').replaceChildren();$('logs').textContent='';
  $('dashboard').hidden=true;$('logout').hidden=true;$('auth').hidden=false;
  $('message').textContent=message;
}
const showError = error => { $('message').textContent = error.message || '请求失败'; };
async function api(path, method = 'GET', data) {
  const r = await fetch(path, { method, headers: { Authorization: 'Bearer ' + token, ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const result = await r.json();
  if(!r.ok){if(r.status===401&&token&&path!=='/api/admin/password')loggedOut('登录已失效，请重新登录');throw new Error(result.error||'请求失败');}
  return result;
}
function button(text, fn) {
  const b = document.createElement('button');
  b.className = 'secondary'; b.textContent = text;
  b.addEventListener('click', () => Promise.resolve(fn()).catch(showError));
  return b;
}
async function refresh() {
  const data = await api('/api/overview');
  connections = data.connections;
  endpoint=data.publicMcpUrl||null;
  $('public-endpoint').textContent=endpoint||'未配置 GATEWAY_PUBLIC_MCP_URL（仅本地测试）';
  $('total').textContent = connections.length;
  $('ready').textContent = connections.filter(x => ['ready','available'].includes(x.status)).length;
  $('enabled').textContent = connections.filter(x => x.enabled).length;
  $('gate-state').textContent='工具执行 '+data.concurrency.active+' / '+data.concurrency.limit+'，排队 '+data.concurrency.queued+'；HTTP Worker '+data.http.workers+'，会话 '+data.http.sessions;
  if(document.activeElement!==$('limit'))$('limit').value=data.concurrency.limit;
  $('rss').textContent = Math.round(data.processRssBytes / 1048576) + ' MiB';
  $('connections').replaceChildren();
  for (const c of connections) {
    const row = document.createElement('tr');
    for (const value of [c.name, c.type==='http'?'HTTP MCP':'Tunnel · '+c.tunnelId, ({ready:'就绪',available:'可接入',starting:'连接中',retrying:'重连中',disabled:'已停用',stopping:'停止中',blocked:'已阻塞'})[c.status] || c.status]) {
      const td = document.createElement('td'); td.textContent = value; row.append(td);
    }
    row.lastChild.className = ['ready','available'].includes(c.status) ? 'good' : c.enabled ? 'bad' : 'muted';
    const actions = document.createElement('td');
    actions.append(button('编辑', () => edit(c)), button(c.enabled ? '停用' : '启用', async () => {
      if (c.enabled && !window.confirm('仅停止此接入，保留工作区。确认？')) return;
      await api('/api/connections/' + c.id, 'PATCH', { enabled: !c.enabled }); await refresh();
    }));
    if(c.type==='http')actions.append(button('重签访问令牌',async()=>{if(!window.confirm('旧令牌及其会话将失效，确认？'))return;const result=await api('/api/connections/'+c.id+'/rotate-access','POST');showIssued(result.accessToken);await refresh();}));
    row.append(actions); $('connections').append(row);
  }
  $('logs').textContent = data.logs.map(l => l.time + '  ' + (connections.find(c => c.id === l.id)?.name || l.id) + '  ' + l.message).join('\n');
}
function showIssued(value){
  $('mcp-url').textContent=endpoint||location.origin+'/mcp';
  $('issued-token').value=value;$('issued').hidden=false;
}
$('hide-issued').addEventListener('click',()=>{$('issued-token').value='';$('issued').hidden=true;});
$('limit-form').addEventListener('submit',async event=>{
  event.preventDefault();try{await api('/api/settings','PATCH',{limit:Number($('limit').value)});await refresh();}catch(e){showError(e);}
});
function updateType(){
  const tunnel=$('type').value==='tunnel';
  for(const node of document.querySelectorAll('[data-tunnel]'))node.hidden=!tunnel;
  $('tunnel-id').required=tunnel&&!editing;
  $('runtime').required=tunnel&&!editing;
}
$('type').addEventListener('change',updateType);
function edit(c) {
  editing = c || null;
  $('entry-form').reset();
  $('form-title').textContent = c ? '编辑接入' : '新增接入';
  $('type').value=c?.type||'http';$('type').disabled=!!c;
  $('name').value = c?.name || '';
  $('tunnel-id').value = c?.tunnelId || '';
  $('tunnel-id').disabled = !!c; $('cnb').disabled = !!c;
  $('cnb').required = !c; $('runtime').required = !c;
  $('entry-enabled').checked = c?.enabled ?? true;
  $('proxy-change').checked = !c; $('proxy-change').disabled = !c;
  updateType();
  $('editor').hidden = false;
}
$('login').addEventListener('click', async () => {
  try {
    const password=$('admin-token').value; $('admin-token').value='';
    const result=await api('/api/admin/login','POST',{username:$('admin-user').value,password});
    token=result.sessionToken;
    await refresh(); $('auth').hidden = true; $('dashboard').hidden = false; $('logout').hidden = false; $('message').textContent = '';
  } catch (e) { loggedOut(e.message); }
});
$('admin-token').addEventListener('keydown',e=>{if(e.key==='Enter')$('login').click();});
$('logout').addEventListener('click', async () => { try{await api('/api/admin/logout','POST');}catch{}finally{loggedOut();} });
$('password-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const currentPassword=$('current-password').value,newPassword=$('new-password').value;
  if(newPassword!==$('confirm-password').value){showError(new Error('两次输入的新密码不一致'));return;}
  $('password-form').reset();
  try{await api('/api/admin/password','POST',{currentPassword,newPassword});loggedOut('密码已更新，请重新登录');}
  catch(e){showError(e);}
});
$('new').addEventListener('click', () => edit(null));
$('cancel').addEventListener('click', () => { $('entry-form').reset(); $('editor').hidden = true; });
$('refresh').addEventListener('click', () => refresh().catch(showError));
$('entry-form').addEventListener('submit', async event => {
  event.preventDefault();
  const data = { name: $('name').value, enabled: $('entry-enabled').checked };
  if(!editing)Object.assign(data,{type:$('type').value,cnbToken:$('cnb').value});
  if($('type').value==='tunnel'){
    if(!editing)data.tunnelId=$('tunnel-id').value;
    if(!editing||$('runtime').value)data.runtimeKey=$('runtime').value;
    if(!editing||$('proxy-change').checked)data.proxy=$('proxy').value;
  }
  try {
    const result=await api(editing ? '/api/connections/' + editing.id : '/api/connections', editing ? 'PATCH' : 'POST', data);
    if(result.accessToken)showIssued(result.accessToken);
    $('entry-form').reset(); $('editor').hidden = true; $('message').textContent = ''; await refresh();
  } catch (e) { showError(e); }
});
setInterval(() => { if (token && $('dashboard').hidden === false) refresh().catch(showError); }, 10000);
