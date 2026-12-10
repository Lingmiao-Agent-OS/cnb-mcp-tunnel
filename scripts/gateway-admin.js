'use strict';

const $=id=>document.getElementById(id);
const tabs=[...document.querySelectorAll('[data-tab]')];
const labels={ready:'就绪',available:'可接入',starting:'连接中',retrying:'重连中',disabled:'已停用',stopping:'停止中',blocked:'已阻塞'};
const eventLabels={'administrator password changed':'管理员密码已修改','public MCP URL updated':'MCP 对外服务地址已更新','HTTP session limits updated':'HTTP 会话容量已更新'};
let token='',editing=null,connections=[],events=[],endpoint=null,endpointSource='unset',activeTab='overview';
let epoch=0,refreshSerial=0,refreshing=false,rowsKey='',logsKey='',limitDirty=false,sessionDirty=false;
let savingEntry=false,loginBusy=false,passwordBusy=false,limitBusy=false,endpointBusy=false,sessionBusy=false;
let confirmation=null,toastTimer=null;
const fmt=value=>Number.isFinite(value)?value.toLocaleString('zh-CN'):'—';
const write=(id,value)=>{$(id).textContent=String(value);};
function notice(id,message='',ok=false){
  const el=$(id);el.textContent=message;el.classList.toggle('ok',ok);
  if(id==='message'){
    clearTimeout(toastTimer);
    const toast=$('toast');toast.hidden=!message;toast.classList.toggle('ok',ok);
    write('toast-heading',ok?'操作成功':'操作提示');
    $('toast-symbol').setAttribute('href',ok?'#i-check':'#i-warning');
    if(message&&ok)toastTimer=setTimeout(()=>notice('message'),4500);
  }
}
$('dismiss-toast').addEventListener('click',()=>notice('message'));

// Validation uses the control's validity state but our own message and
// focus handling. All forms have novalidate, so no browser bubble is shown.
function checkForm(form,messageId){
  const fields=[...form.elements].filter(el=>el.willValidate&&!el.disabled);
  for(const field of fields)field.removeAttribute('aria-invalid');
  const field=fields.find(el=>!el.validity.valid);
  if(!field)return true;
  field.setAttribute('aria-invalid','true');
  const name=field.closest('label')?.firstChild?.textContent?.trim()||'该字段';
  const message=field.validity.valueMissing?'请填写'+name:
    field.validity.typeMismatch?'请输入有效的'+name:
    field.validity.rangeUnderflow||field.validity.rangeOverflow||field.validity.stepMismatch||field.validity.badInput?'请输入符合范围要求的'+name:'请检查'+name;
  notice(messageId,message);field.focus();return false;
}
for(const form of document.querySelectorAll('form')){
  form.addEventListener('input',event=>event.target.removeAttribute('aria-invalid'));
  form.addEventListener('reset',()=>{for(const el of form.elements)el.removeAttribute('aria-invalid');});
}

// Single application-owned confirmation dialog, with safe cancel as the
// default focus. No implicit retries of potentially completed mutations.
function confirmOperation({title,description,target,label,execute}){
  if(!token||confirmation)return Promise.resolve(null);
  return new Promise(resolve=>{
    const state={epoch,execute,resolve,busy:false,failed:false,label};
    confirmation=state;
    write('confirm-title',title);write('confirm-description',description);write('confirm-target',target);
    write('confirm-submit',label);write('confirm-cancel','取消');notice('confirm-message');
    $('confirm-submit').disabled=false;$('confirm-cancel').disabled=false;
    try{$('confirm-dialog').showModal();$('confirm-cancel').focus();}
    catch(error){confirmation=null;resolve(null);showError(error);}
  });
}
function finishConfirmation(value=null){
  const state=confirmation;
  confirmation=null;
  if($('confirm-dialog').open)$('confirm-dialog').close();
  notice('confirm-message');
  if(state)state.resolve(value);
}
$('confirm-cancel').addEventListener('click',()=>{if(confirmation&&!confirmation.busy)finishConfirmation();});
$('confirm-dialog').addEventListener('cancel',event=>{
  event.preventDefault();
  if(confirmation&&!confirmation.busy)finishConfirmation();
});
$('confirm-dialog').addEventListener('close',()=>{
  if(!$('confirm-dialog').open&&confirmation)finishConfirmation();
});
$('confirm-submit').addEventListener('click',async()=>{
  const state=confirmation;
  if(!state||state.busy||state.failed||state.epoch!==epoch)return;
  state.busy=true;$('confirm-submit').disabled=true;$('confirm-cancel').disabled=true;
  write('confirm-submit','处理中…');notice('confirm-message');
  try{
    const result=await state.execute();
    if(confirmation===state&&state.epoch===epoch)finishConfirmation({result});
  }catch(error){
    if(confirmation!==state||state.epoch!==epoch)return;
    state.busy=false;state.failed=true;
    // A failed/lost response may have followed a completed token rotation.
    // Close and inspect before starting another action.
    write('confirm-submit','未确认成功');write('confirm-cancel','关闭');
    $('confirm-cancel').disabled=false;
    notice('confirm-message',(error?.message||'请求失败')+'。请关闭弹窗并刷新状态核实结果。');
    $('confirm-cancel').focus();
  }
});
function showError(error){
  notice(token?'message':'login-message',error?.message||'请求失败');
}
function selectTab(name,{focus=false}={}){
  if(!tabs.some(t=>t.dataset.tab===name))return;
  activeTab=name;
  for(const t of tabs){
    const selected=t.dataset.tab===name;
    t.setAttribute('aria-selected',String(selected));t.tabIndex=selected?0:-1;
    $(t.getAttribute('aria-controls')).hidden=!selected;
    if(selected&&focus)t.focus();
  }
  notice('message');
  if(name==='connections')renderConnections();
  if(name==='logs')renderLogs();
}
for(const tab of tabs){
  tab.addEventListener('click',()=>selectTab(tab.dataset.tab));
  tab.addEventListener('keydown',event=>{
    const i=tabs.indexOf(tab);let n;
    if(event.key==='ArrowRight')n=(i+1)%tabs.length;
    else if(event.key==='ArrowLeft')n=(i+tabs.length-1)%tabs.length;
    else if(event.key==='Home')n=0;
    else if(event.key==='End')n=tabs.length-1;
    else return;
    event.preventDefault();selectTab(tabs[n].dataset.tab,{focus:true});
  });
}
for(const button of document.querySelectorAll('[data-go]'))button.addEventListener('click',()=>selectTab(button.dataset.go,{focus:true}));

function clearIssued(){
  $('issued-token').value='';write('mcp-url','');write('issued-message','');
}
function clearEditor(){
  editing=null;$('entry-form').reset();notice('editor-message');
}
function loggedOut(message='',ok=false){
  epoch++;refreshSerial++;token='';connections=[];events=[];endpoint=null;endpointSource='unset';rowsKey='';logsKey='';limitDirty=false;sessionDirty=false;$('session-limit-form').reset();
  finishConfirmation();
  if($('endpoint-editor').open)$('endpoint-editor').close();
  $('endpoint-form').reset();notice('endpoint-message');
  if($('editor').open)$('editor').close();
  if($('issued').open)$('issued').close();
  clearIssued();clearEditor();$('password-form').reset();
  $('connections').replaceChildren();$('logs').replaceChildren();$('connection-search').value='';$('connection-type').value='';$('connection-status').value='';$('log-search').value='';
  $('admin-token').value='';$('admin-token').type='password';$('toggle-password').textContent='显示';$('toggle-password').setAttribute('aria-pressed','false');$('toggle-password').setAttribute('aria-label','显示密码');
  $('dashboard').hidden=true;$('auth').hidden=false;
  selectTab('overview');notice('login-message',message,ok);
}
async function api(path,method='GET',data){
  const captured=token;
  let r;
  try{
    r=await fetch(path,{method,headers:{...(captured?{Authorization:'Bearer '+captured}:{}),...(data!==undefined?{'Content-Type':'application/json'}:{})},...(data!==undefined?{body:JSON.stringify(data)}:{})});
  }catch{throw new Error('无法连接网关，请检查服务后重试');}
  let result;
  try{result=await r.json();}catch{throw new Error('服务返回异常，请刷新后重试');}
  if(!r.ok){
    if(r.status===401&&captured&&captured===token&&path!=='/api/admin/password')loggedOut('登录已失效，请重新登录');
    throw new Error(result.error||'请求失败');
  }
  return result;
}
const ready=c=>['ready','available'].includes(c.status);
function node(tag,className,text){
  const el=document.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=String(text);return el;
}
function button(text,fn,{danger=false}={}){
  const b=node('button','secondary compact'+(danger?' danger':''),text);b.type='button';
  b.addEventListener('click',async()=>{
    if(b.disabled)return;
    b.disabled=true;
    try{notice('message');await fn();}catch(error){showError(error);}finally{b.disabled=false;}
  });return b;
}
function cell(row,label,content){
  const td=node('td');td.dataset.label=label;
  td.append(content);row.append(td);
}
function renderConnections(){
  const query=$('connection-search').value.trim().toLowerCase(),type=$('connection-type').value,status=$('connection-status').value;
  const filtered=connections.filter(c=>(!query||(c.name+' '+(c.tunnelId||'')).toLowerCase().includes(query))&&(!type||c.type===type)&&(!status||(status==='enabled'?c.enabled:status==='disabled'?!c.enabled:c.enabled&&!ready(c))));
  const key=JSON.stringify([filtered,query,type,status,connections.length]);
  if(key===rowsKey)return;rowsKey=key;
  const fragment=document.createDocumentFragment();
  for(const c of filtered){
    const row=node('tr');row.dataset.connectionId=c.id;
    cell(row,'名称',node('div','conn-name',c.name));
    const detail=node('div');
    detail.append(node('div','type-tag',c.type==='http'?'HTTP MCP':'Tunnel'));
    if(c.type==='tunnel')detail.append(node('div','conn-detail',c.tunnelId||'—'));
    cell(row,'类型',detail);
    cell(row,'状态',node('span','pill '+(ready(c)?'good':c.enabled?'bad':'muted'),labels[c.status]||c.status));
    const sessionDetail=node('div','session-detail');
    if(c.type==='http'){
      const s=c.sessionStats;
      sessionDetail.append(node('strong','',fmt(s.total)+' / '+fmt(s.limit)+' 会话'),node('div','','活跃 '+fmt(s.active)+' · 待初始化 '+fmt(s.initializing)),node('div','','过期 '+fmt(s.expired)+' · 容量回收 '+fmt(s.evicted)),node('div',s.rejected>0?'rejected':'','拒绝 '+fmt(s.rejected)));
    }else sessionDetail.textContent='—';
    cell(row,'HTTP 会话',sessionDetail);
    const actions=node('div','row-actions');
    actions.append(button('编辑',()=>edit(c)),button(c.enabled?'停用':'启用',async()=>{
      const current=epoch,execute=()=>api('/api/connections/'+c.id,'PATCH',{enabled:!c.enabled});
      if(c.enabled){
        const accepted=await confirmOperation({title:'停用接入',description:'停用后此接入无法继续调用 MCP 工具，已有会话可能中断。Git 工作区和授权配置会保留，可随时重新启用。',target:c.name,label:'确认停用',execute});
        if(!accepted||current!==epoch)return;
      }else await execute();
      if(current!==epoch)return;
      notice('message',c.enabled?'接入已停用':'接入已启用',true);await refresh();
    },{danger:c.enabled}));
    if(c.type==='http')actions.append(button('重签访问令牌',async()=>{
      const current=epoch;
      const accepted=await confirmOperation({title:'重签访问令牌',description:'旧访问令牌及其会话将立即失效。新令牌仅展示一次，需要更新使用此接入的客户端配置。',target:c.name,label:'确认重签',execute:()=>api('/api/connections/'+c.id+'/rotate-access','POST')});
      if(!accepted||current!==epoch)return;showIssued(accepted.result.accessToken);await refresh();
    }));
    cell(row,'操作',actions);fragment.append(row);
  }
  $('connections').replaceChildren(fragment);
  $('connections-table').hidden=filtered.length===0;
  $('connections-empty').hidden=filtered.length!==0;
  write('connections-empty-text',connections.length?'没有符合当前筛选条件的接入。':'点击新增接入，创建第一条授权。');
  write('connection-count','显示 '+filtered.length+' / '+connections.length+' 条接入');
}
function renderLogs(){
  const query=$('log-search').value.trim().toLowerCase(),names=new Map(connections.map(c=>[c.id,c.name]));
  const records=events.map(e=>({time:e.time,name:names.get(e.id)||(e.id==='admin'?'管理员':e.id),event:eventLabels[e.message]||e.message}))
    .filter(e=>!query||(e.time+' '+e.name+' '+e.event).toLowerCase().includes(query));
  const key=JSON.stringify([records,events.length,query]);if(key===logsKey)return;logsKey=key;
  const fragment=document.createDocumentFragment();
  if(!records.length){
    const empty=node('div','empty');empty.append(node('h3','','暂无事件'),node('p','',query?'没有匹配的事件记录。':'连接或配置变化会显示在这里。'));fragment.append(empty);
  }
  for(const e of records){
    const time=new Date(e.time),row=node('div','log-entry');
    row.append(node('div','log-time',Number.isNaN(time.getTime())?e.time:time.toLocaleString('zh-CN',{hour12:false})),node('div','log-name',e.name),node('div','log-event',e.event));
    fragment.append(row);
  }
  $('logs').replaceChildren(fragment);write('log-count','显示 '+records.length+' / '+events.length+' 条事件');
}
function renderEndpoint(){
  const automatic=location.origin;
  const state=endpoint?'OAuth 自动发现已启用 · 尚未验证公网可达性':location.protocol==='https:'?'当前 HTTPS 地址 · 尚无可信服务端域名，请检查部署配置':'自动识别 · 当前 HTTP 地址（参考，适用于内网测试）';
  write('edit-endpoint','修改地址');
  for(const id of ['public-endpoint','overview-endpoint']){
    write(id,endpoint||automatic);$(id).classList.toggle('configured',!!endpoint);
    write(id+'-state',state);
  }
  write('endpoint-auto',automatic);
  write('endpoint-source',endpoint?(endpointSource==='environment'?'当前使用环境变量指定的地址':endpointSource==='deployment'?'当前使用部署默认地址':'当前使用后台保存的自定义地址'):'当前使用自动识别地址');
}
function updateMetrics(data){
  const {concurrency:c,http:h}=data;
  write('total',fmt(connections.length));write('ready',fmt(connections.filter(ready).length));
  write('enabled',fmt(connections.filter(x=>x.enabled).length));write('disabled-summary',connections.filter(x=>!x.enabled).length+' 条接入已停用');
  write('rss',Math.round(data.processRssBytes/1048576)+' MiB');
  write('http-count',fmt(connections.filter(x=>x.type==='http').length));write('tunnel-count',fmt(connections.filter(x=>x.type==='tunnel').length));
  renderEndpoint();
  write('overview-active',c.active+' / '+c.limit);write('overview-queued',fmt(c.queued));write('overview-workers',fmt(h.workers));write('overview-sessions',fmt(h.sessions)+' / '+fmt(h.sessionLimit));
  const ratio=c.limit>0?Math.min(100,Math.round(c.active/c.limit*100)):0;
  $('progress-fill').style.width=ratio+'%';$('progress-track').setAttribute('aria-valuenow',String(ratio));
  write('resource-active',fmt(c.active));write('resource-limit',fmt(c.limit));write('resource-queued',fmt(c.queued));write('resource-http',h.workers+' / '+(h.workerLimit??'—'));write('resource-session-count',fmt(h.sessions)+' / '+fmt(h.sessionLimit));
  write('gate-state','工具执行 '+c.active+' / '+c.limit+'，排队 '+c.queued+'；HTTP Worker '+h.workers+'，会话 '+h.sessions);
  if(!limitDirty&&document.activeElement!==$('limit'))$('limit').value=c.limit;
  write('session-total',fmt(h.sessions)+' / '+fmt(h.sessionLimit));
  write('session-active',fmt(h.activeSessions)+' / '+fmt(h.initializingSessions));
  write('session-reclaimed',fmt(h.expiredSessions)+' / '+fmt(h.evictedSessions));
  write('session-rejected',fmt(h.rejectedSessions));
  write('session-policy','已初始化空闲 '+fmt(h.sessionIdleSeconds/60)+' 分钟过期；未初始化 '+fmt(h.initializationTimeoutSeconds)+' 秒过期，新握手保护 '+fmt(h.handshakeGraceSeconds)+' 秒。容量紧张时优先过期、再最长空闲回收；正在处理或排队的会话不回收。');
  if(!sessionDirty&&!['session-account-limit','session-global-limit'].includes(document.activeElement?.id)){
    $('session-account-limit').value=h.accountSessionLimit;
    $('session-global-limit').value=h.sessionLimit;
  }
  const r=data.resources;
  const bytes=value=>value==='unlimited'?'不限':Number.isFinite(value)?(value>=1073741824?(value/1073741824).toFixed(2)+' GiB':(value/1048576).toFixed(0)+' MiB'):'未知';
  const amount=value=>value==='unlimited'?'不限':Number.isFinite(value)?fmt(value):'未知';
  write('resource-source',r?.source==='cgroup-v2'?'实际读取当前 cgroup v2，包含所在资源组内的子进程。':'当前系统未提供可读取的 cgroup v2 指标，实际资源上限请查看部署配置。');
  write('cgroup-memory',bytes(r?.memoryBytes));write('cgroup-memory-limit',bytes(r?.memoryLimitBytes));write('cgroup-swap',bytes(r?.memorySwapLimitBytes));
  write('cgroup-cpu',Number.isFinite(r?.cpuLimitCores)?r.cpuLimitCores.toLocaleString('zh-CN',{maximumFractionDigits:2})+' 核':amount(r?.cpuLimitCores));
  write('cgroup-pids',amount(r?.pids)+' / '+amount(r?.pidsLimit));
  write('updated','更新于 '+new Date().toLocaleTimeString('zh-CN',{hour12:false}));
}
async function refresh(){
  const current=epoch,serial=++refreshSerial;
  const data=await api('/api/overview');
  if(current!==epoch||serial!==refreshSerial||!token)return;
  connections=data.connections.map(c=>({...c,sessionStats:c.type==='http'?{total:0,active:0,initializing:0,expired:0,evicted:0,rejected:0,...(data.http.accountSessions?.[c.id]||{}),limit:data.http.accountSessionLimit}:null}));events=data.logs;endpoint=data.publicMcpUrl||null;endpointSource=data.publicMcpUrlSource||'unset';
  updateMetrics(data);
  if(activeTab==='connections')renderConnections();
  if(activeTab==='logs')renderLogs();
}
for(const id of ['connection-search','connection-type','connection-status'])$(id).addEventListener(id==='connection-search'?'input':'change',renderConnections);
$('log-search').addEventListener('input',renderLogs);
$('refresh').addEventListener('click',()=>refresh().catch(showError));
$('refresh-logs').addEventListener('click',()=>refresh().catch(showError));

$('toggle-password').addEventListener('click',()=>{
  const visible=$('admin-token').type==='password';$('admin-token').type=visible?'text':'password';
  write('toggle-password',visible?'隐藏':'显示');$('toggle-password').setAttribute('aria-pressed',String(visible));$('toggle-password').setAttribute('aria-label',visible?'隐藏密码':'显示密码');
});
$('login-form').addEventListener('submit',async event=>{
  event.preventDefault();if(loginBusy||!checkForm(event.currentTarget,'login-message'))return;loginBusy=true;$('login').disabled=true;write('login','登录中…');notice('login-message');
  try{
    const password=$('admin-token').value;$('admin-token').value='';
    const result=await api('/api/admin/login','POST',{username:$('admin-user').value,password});
    token=result.sessionToken;epoch++;selectTab('overview');await refresh();
    if(!token)throw new Error('登录已失效，请重新登录');
    $('auth').hidden=true;$('dashboard').hidden=false;notice('login-message');$('tab-overview').focus();
  }catch(error){loggedOut(error.message);}
  finally{loginBusy=false;$('login').disabled=false;write('login','登录');}
});
$('logout').addEventListener('click',async()=>{
  try{await api('/api/admin/logout','POST');}catch{}finally{loggedOut();}
});
for(const [buttonId,textId] of [['copy-overview-url','overview-endpoint'],['copy-public-url','public-endpoint']]){
  $(buttonId).addEventListener('click',async()=>{
    const element=$(textId),value=element.textContent;
    try{await navigator.clipboard.writeText(value);notice('message','已复制 MCP 地址',true);}
    catch{
      const range=document.createRange();range.selectNodeContents(element);const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
      notice('message','已选中 MCP 地址，请使用复制快捷键',true);
    }
  });
}
$('edit-endpoint').addEventListener('click',()=>{
  if(endpointBusy||$('endpoint-editor').open)return;
  $('endpoint-input').value=endpointSource==='saved'?endpoint:'';
  $('endpoint-input').placeholder=location.protocol==='https:'?location.origin:'https://example.com';
  renderEndpoint();notice('endpoint-message');$('endpoint-editor').showModal();$('endpoint-input').focus();
});
$('cancel-endpoint').addEventListener('click',()=>{if(!endpointBusy&&$('endpoint-editor').open)$('endpoint-editor').close();});
$('endpoint-editor').addEventListener('cancel',event=>{if(endpointBusy)event.preventDefault();});
$('endpoint-editor').addEventListener('close',()=>{
  if(!$('endpoint-editor').open){$('endpoint-form').reset();notice('endpoint-message');}
});
$('endpoint-form').addEventListener('submit',async event=>{
  event.preventDefault();if(endpointBusy||!checkForm(event.currentTarget,'endpoint-message'))return;endpointBusy=true;
  const current=epoch,submit=$('save-endpoint'),cancel=$('cancel-endpoint');
  submit.disabled=true;cancel.disabled=true;notice('endpoint-message');
  try{
    const value=$('endpoint-input').value.trim();
    const result=await api('/api/settings/public-url','PATCH',{publicMcpUrl:value||null});
    if(current!==epoch)return;
    // The PATCH response is authoritative. Invalidate any in-flight overview
    // so its older snapshot cannot undo the just-saved address.
    refreshSerial++;
    endpoint=result.publicMcpUrl||null;endpointSource=result.publicMcpUrlSource||'saved';
    renderEndpoint();$('endpoint-editor').close();
    notice('message',value?'MCP 服务地址已保存':endpoint?'已恢复部署默认 MCP 地址':'已恢复自动识别 MCP 地址',true);
  }catch(error){if(current===epoch)notice('endpoint-message',error.message);}
  finally{endpointBusy=false;submit.disabled=false;cancel.disabled=false;}
});
$('limit').addEventListener('input',()=>{limitDirty=true;});
$('limit-form').addEventListener('submit',async event=>{
  event.preventDefault();if(limitBusy||!checkForm(event.currentTarget,'message'))return;limitBusy=true;const submit=event.currentTarget.querySelector('button[type=submit]');submit.disabled=true;
  try{
    await api('/api/settings','PATCH',{limit:Number($('limit').value)});limitDirty=false;notice('message','资源设置已保存',true);await refresh();
  }catch(error){showError(error);}finally{limitBusy=false;submit.disabled=false;}
});
for(const id of ['session-account-limit','session-global-limit'])$(id).addEventListener('input',()=>{sessionDirty=true;});
$('session-limit-form').addEventListener('submit',async event=>{
  event.preventDefault();if(sessionBusy||!checkForm(event.currentTarget,'message'))return;
  const perAccount=Number($('session-account-limit').value),global=Number($('session-global-limit').value);
  if(global<perAccount){showError(new Error('全局会话上限不得小于单账号会话上限'));return;}
  sessionBusy=true;const current=epoch,submit=event.currentTarget.querySelector('button[type=submit]');submit.disabled=true;
  try{
    const saved=await api('/api/settings/sessions','PATCH',{perAccount,global});
    if(current!==epoch)return;
    sessionDirty=false;$('session-account-limit').value=saved.perAccount;$('session-global-limit').value=saved.global;
    notice('message','会话容量已保存，无需重启',true);await refresh();
  }catch(error){if(current===epoch)showError(error);}finally{sessionBusy=false;submit.disabled=false;}
});
$('password-form').addEventListener('submit',async event=>{
  event.preventDefault();if(passwordBusy||!checkForm(event.currentTarget,'message'))return;
  const currentPassword=$('current-password').value,newPassword=$('new-password').value;
  if(newPassword!==$('confirm-password').value){showError(new Error('两次输入的新密码不一致'));return;}
  passwordBusy=true;const submit=event.currentTarget.querySelector('button[type=submit]');submit.disabled=true;$('password-form').reset();
  try{await api('/api/admin/password','POST',{currentPassword,newPassword});loggedOut('密码已更新，请重新登录',true);}
  catch(error){showError(error);}finally{passwordBusy=false;submit.disabled=false;}
});
function updateType(){
  const tunnel=$('type').value==='tunnel';
  for(const el of document.querySelectorAll('[data-tunnel]'))el.hidden=!tunnel;
  $('tunnel-id').required=tunnel&&!editing;$('runtime').required=tunnel&&!editing;
}
$('type').addEventListener('change',updateType);
function edit(c){
  if(savingEntry)return;clearEditor();editing=c||null;
  write('form-title',c?'编辑接入':'新增接入');
  $('type').value=c?.type||'http';$('type').disabled=!!c;
  $('name').value=c?.name||'';$('tunnel-id').value=c?.tunnelId||'';
  $('tunnel-id').disabled=!!c;$('cnb').disabled=!!c;$('cnb').required=!c;
  $('cnb').placeholder=c?'已配置（不可在此更换）':'请输入 CNB Token';
  $('entry-enabled').checked=c?.enabled??true;$('proxy-change').checked=!c;$('proxy-change').disabled=!c;
  updateType();$('editor').showModal();$('name').focus();
}
$('new').addEventListener('click',()=>edit(null));
function closeEditor(){if(!savingEntry&&$('editor').open)$('editor').close();}
$('cancel').addEventListener('click',closeEditor);$('close-editor').addEventListener('click',closeEditor);
$('editor').addEventListener('cancel',event=>{if(savingEntry)event.preventDefault();});
$('editor').addEventListener('close',()=>{if(!$('editor').open)clearEditor();});
function showIssued(value){
  clearIssued();write('mcp-url',endpoint||location.origin);$('issued-token').value=value;
  if(!$('issued').open)$('issued').showModal();
}
$('issued').addEventListener('cancel',event=>event.preventDefault());
$('issued').addEventListener('close',()=>{if(!$('issued').open)clearIssued();});
$('hide-issued').addEventListener('click',()=>{clearIssued();$('issued').close();});
$('copy-issued').addEventListener('click',async()=>{
  if(!$('issued-token').value)return;
  try{await navigator.clipboard.writeText($('issued-token').value);write('issued-message','已复制访问密钥');}
  catch{$('issued-token').focus();$('issued-token').select();write('issued-message','已选中密钥，请使用系统复制快捷键');}
});
$('entry-form').addEventListener('submit',async event=>{
  event.preventDefault();if(savingEntry||!checkForm(event.currentTarget,'editor-message'))return;savingEntry=true;
  $('save-entry').disabled=true;$('cancel').disabled=true;$('close-editor').disabled=true;notice('editor-message');
  const current=epoch,wasEditing=editing;
  const data={name:$('name').value,enabled:$('entry-enabled').checked};
  if(!editing)Object.assign(data,{type:$('type').value,cnbToken:$('cnb').value});
  if($('type').value==='tunnel'){
    if(!editing)data.tunnelId=$('tunnel-id').value;
    if(!editing||$('runtime').value)data.runtimeKey=$('runtime').value;
    if(!editing||$('proxy-change').checked)data.proxy=$('proxy').value;
  }
  try{
    const result=await api(wasEditing?'/api/connections/'+wasEditing.id:'/api/connections',wasEditing?'PATCH':'POST',data);
    if(current!==epoch)return;
    $('editor').close();clearEditor();
    if(result.accessToken)showIssued(result.accessToken);
    notice('message',wasEditing?'接入已更新':'接入已创建',true);await refresh();
  }catch(error){if(current===epoch)notice($('editor').open?'editor-message':'message',error.message);}
  finally{savingEntry=false;$('save-entry').disabled=false;$('cancel').disabled=false;$('close-editor').disabled=false;}
});
setInterval(async()=>{
  if(!token||$('dashboard').hidden||refreshing)return;
  refreshing=true;
  try{await refresh();}catch(error){showError(error);}finally{refreshing=false;}
},10000);

// Enable credential inputs only after all event handlers have been installed.
// Without script execution the form has no named credentials, uses POST,
// and remains disabled. CSP form-action 'none' is intentional.
for(const id of ['admin-user','admin-token','toggle-password','login'])$(id).disabled=false;
notice('login-message');
document.documentElement.dataset.adminReady='true';
