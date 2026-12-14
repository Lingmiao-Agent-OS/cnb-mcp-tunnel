'use strict';

const $=id=>document.getElementById(id);
const tabs=[...document.querySelectorAll('[data-tab]')];
const labels={ready:'就绪',available:'可接入',starting:'连接中',retrying:'重连中',disabled:'已停用',stopping:'停止中',blocked:'已阻塞'};
const logDate=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const logTones={'接入管理':'access','安全设置':'security','会话回收':'session','网关设置':'settings','隧道运行':'tunnel','运行异常':'error'};
let token='',editing=null,connections=[],events=[],endpoint=null,endpointSource='unset',activeTab='overview';
let epoch=0,refreshSerial=0,refreshing=false,rowsKey='',logsKey='',limitDirty=false,sessionDirty=false;
let savingEntry=false,loginBusy=false,passwordBusy=false,limitBusy=false,endpointBusy=false,sessionBusy=false;
let confirmation=null,toastTimer=null;
let recoveryDirty=false,recoveryBusy=false,reclaimBusy=false,sessionSerial=0,sessionOffset=0,sessionPageTotal=0,sessionRows=[],sessionAccountKey='';
const selectedSessions=new Set(),sessionPageSize=25;
const sessionFilters=['session-filter-account','session-filter-state','session-filter-created','session-filter-activity','session-sort'];
const sessionStateLabels={running:'执行中',queued:'排队中',processing:'处理中',initializing:'待初始化',idle:'空闲'};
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
function confirmOperation({title,description,target,label,allowCleanup=false,execute}){
  if(!token||confirmation)return Promise.resolve(null);
  return new Promise(resolve=>{
    const state={epoch,execute,resolve,busy:false,failed:false,label};
    confirmation=state;
    $('cleanup-option').hidden=!allowCleanup;
    $('cleanup-workspaces').checked=false;
    $('cleanup-workspaces').disabled=!allowCleanup;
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
  $('cleanup-workspaces').disabled=true;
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
  if(name==='sessions'&&token)refreshSessions().catch(showError);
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
  recoveryDirty=false;$('session-recovery-form').reset();sessionSerial++;sessionOffset=0;sessionPageTotal=0;sessionRows=[];sessionAccountKey='';selectedSessions.clear();$('session-rows').replaceChildren();$('session-filter-account').replaceChildren(new Option('全部账号',''));for(const id of sessionFilters.slice(1))$(id).selectedIndex=0;write('session-reclaim-result','');$('session-reclaim-min-idle').value='5';
  finishConfirmation();
  if($('endpoint-editor').open)$('endpoint-editor').close();
  $('endpoint-form').reset();notice('endpoint-message');
  if($('editor').open)$('editor').close();
  if($('issued').open)$('issued').close();
  clearIssued();clearEditor();$('password-form').reset();
  $('connections').replaceChildren();$('logs').replaceChildren();$('connection-search').value='';$('connection-type').value='';$('connection-status').value='';$('log-search').value='';$('log-category').value='';
  $('admin-token').value='';$('admin-token').type='password';$('toggle-password').textContent='显示';$('toggle-password').setAttribute('aria-pressed','false');$('toggle-password').setAttribute('aria-label','显示密码');
  $('dashboard').hidden=true;$('auth').hidden=false;$('password-form').hidden=false;$('sso-password-note').hidden=true;write('account-label','admin');write('account-kind','本地管理员');
  selectTab('overview');notice('login-message',message,ok);
}
async function api(path,method='GET',data){
  const captured=token;
  let r;
  try{
    r=await fetch(path,{method,...(captured==='sso'?{referrerPolicy:'strict-origin'}:{}),headers:{...(captured==='sso'?{'X-Agent-OS-CSRF':'1'}:captured?{Authorization:'Bearer '+captured}:{}),...(data!==undefined?{'Content-Type':'application/json'}:{})},...(data!==undefined?{body:JSON.stringify(data)}:{})});
  }catch{throw new Error('无法连接网关，请检查服务后重试');}
  if(captured==='sso'&&captured===token&&(r.status===401||r.status===403)&&path!=='/api/admin/password'){
    loggedOut('统一登录已失效或权限被撤销，请重新认证');
    if(window.self!==window.top)location.replace('/_agent-os/embed');
    throw new Error('统一登录已失效或权限被撤销，请重新认证');
  }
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
      sessionDetail.append(node('strong','',fmt(s.total)+' / '+fmt(s.limit)+' 会话'),node('div','','活跃 '+fmt(s.active)+' · 待初始化 '+fmt(s.initializing)),node('div','','过期 '+fmt(s.expired)+' · 容量回收 '+fmt(s.evicted)+' · 手动 '+fmt(s.manual??0)),node('div',s.rejected>0?'rejected':'','拒绝 '+fmt(s.rejected)));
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
    if(c.status==='disabled')actions.append(button('删除',async()=>{
      const current=epoch;
      const path='/api/connections/'+c.id+'/delete';
      const preview=await api(path+'-preview','POST',{});
      if(current!==epoch)return;
      const accepted=await confirmOperation({
        title:'删除已停用接入',target:preview.name+' · '+c.id,
        description:'将永久删除此接入及网关保存的凭据，原授权无法恢复。关联 Git 工作区 '+preview.count+' 个，默认保留。重新添加接入不会自动关联旧工作区。',
        label:'确认删除',allowCleanup:preview.count>0,
        execute:()=>api(path,'POST',{previewId:preview.previewId,cleanup:$('cleanup-workspaces').checked})
      });
      if(!accepted||current!==epoch)return;
      const incomplete=accepted.result.incomplete;
      notice('message',incomplete?'接入已删除，部分工作区清理失败，请联系运维检查':'接入已删除',!incomplete);
      await refresh();
    },{danger:true}));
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
  const category=$('log-category').value;
  const records=events.filter(item=>!category||item.category===category).map(item=>{
    const date=new Date(item.time);
    const time=Number.isNaN(date.getTime())?'时间未知':logDate.format(date).replaceAll('/','-');
    const name=item.name||names.get(item.id)||(item.id==='admin'?'网关':'已删除的接入');
    return {...item,time,name};
  })
    .filter(item=>!query||[item.time,item.category,item.name,item.id,item.message].join(' ').toLowerCase().includes(query));
  const key=JSON.stringify([records,events.length,query]);if(key===logsKey)return;logsKey=key;
  const fragment=document.createDocumentFragment();
  if(!records.length){
    const empty=node('div','empty');
    empty.append(node('h3','','暂无事件'),node('p','',query||category?'没有匹配的记录，请调整筛选条件。':'接入和配置发生变化后，记录会显示在这里。'));fragment.append(empty);
  }
  for(const e of records){
    const row=node('div','log-entry');
    const subject=node('div','log-name',e.name);
    if(e.id!=='admin')subject.append(node('span','log-id','编号 '+e.id.slice(0,8)));
    row.append(node('time','log-time',e.time),node('span','log-tag '+logTones[e.category],e.category),subject,node('div','log-event',e.message));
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
  write('resource-active',fmt(c.active));write('resource-limit',fmt(c.limit));write('resource-queued',fmt(c.queued));write('resource-http',h.workers+' / '+(h.workerLimit??'—'));
  write('gate-state','工具执行 '+c.active+' / '+c.limit+'，排队 '+c.queued+ '；HTTP Worker '+h.workers);
  if(!limitDirty&&document.activeElement!==$('limit'))$('limit').value=c.limit;
  write('session-total',fmt(h.sessions)+' / '+fmt(h.sessionLimit));
  write('session-active',fmt(h.activeSessions));
  write('session-idle',fmt(h.idleSessions));
  write('session-initializing',fmt(h.waitingInitializationSessions));
  write('session-reclaimed',fmt(h.expiredSessions+h.evictedSessions+h.manualReclaimedSessions));
  write('session-rejected',fmt(h.rejectedSessions));
  const p=h.sessionRecovery;
  write('session-policy','定时回收：'+(p.autoEnabled?'开启，每 '+fmt(p.sweepIntervalSeconds)+' 秒巡检':'关闭')+'；空闲 '+fmt(p.idleSeconds/60)+' 分钟过期；初始化 '+fmt(p.initializationSeconds)+' 秒；新握手保护 '+fmt(h.handshakeGraceSeconds)+' 秒。');
  write('session-counter-detail','过期回收 '+fmt(h.expiredSessions)+' · 容量回收 '+fmt(h.evictedSessions)+' · 手动回收 '+fmt(h.manualReclaimedSessions)+' · 本次进程启动后累计，重启清零。');
  if(!recoveryDirty&&!recoveryBusy)fillRecovery(p);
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
  connections=data.connections.map(c=>({...c,sessionStats:c.type==='http'?{total:0,active:0,initializing:0,expired:0,evicted:0,manual:0,rejected:0,...(data.http.accountSessions?.[c.id]||{}),limit:data.http.accountSessionLimit}:null}));events=data.logs;endpoint=data.publicMcpUrl||null;endpointSource=data.publicMcpUrlSource||'unset';
  updateMetrics(data);syncSessionAccounts();
  if(activeTab==='sessions')await refreshSessions();
  if(activeTab==='connections')renderConnections();
  if(activeTab==='logs')renderLogs();
}
for(const id of ['connection-search','connection-type','connection-status'])$(id).addEventListener(id==='connection-search'?'input':'change',renderConnections);
$('log-search').addEventListener('input',renderLogs);
$('log-category').addEventListener('change',renderLogs);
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
  if(token==='sso'){loggedOut();location.assign('/oauth2/sign_out?rd=%2Fsigned-out');return;}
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
function fillRecovery(p){
  $('session-auto-enabled').checked=p.autoEnabled;
  $('session-idle-minutes').value=p.idleSeconds/60;
  $('session-init-seconds').value=p.initializationSeconds;
  $('session-sweep-seconds').value=p.sweepIntervalSeconds;
  $('session-sweep-seconds').disabled=!p.autoEnabled;
}
for(const id of ['session-auto-enabled','session-idle-minutes','session-init-seconds','session-sweep-seconds']){
  $(id).addEventListener('input',()=>{recoveryDirty=true;$('session-sweep-seconds').disabled=!$('session-auto-enabled').checked;});
}
$('session-recovery-form').addEventListener('submit',async event=>{
  event.preventDefault();if(recoveryBusy||!checkForm(event.currentTarget,'message'))return;
  const value={autoEnabled:$('session-auto-enabled').checked,idleSeconds:Math.round(Number($('session-idle-minutes').value)*60),initializationSeconds:Number($('session-init-seconds').value),sweepIntervalSeconds:Number($('session-sweep-seconds').value)};
  recoveryBusy=true;const current=epoch,submit=event.currentTarget.querySelector('button[type=submit]');submit.disabled=true;
  try{
    const saved=await api('/api/settings/session-recovery','PATCH',value);
    if(current!==epoch)return;
    recoveryDirty=false;fillRecovery(saved);notice('message','回收策略已保存，无需重启',true);await refresh();
  }catch(error){if(current===epoch)showError(error);}finally{recoveryBusy=false;submit.disabled=false;}
});
function syncSessionAccounts(){
  const items=connections.filter(c=>c.type==='http').map(c=>({id:c.id,name:c.name}));
  const key=JSON.stringify(items);
  if(key===sessionAccountKey)return;
  sessionAccountKey=key;const select=$('session-filter-account'),previous=select.value;
  select.replaceChildren(new Option('全部账号',''),...items.map(c=>new Option(c.name,c.id)));
  if(items.some(c=>c.id===previous))select.value=previous;
  else if(previous){sessionOffset=0;selectedSessions.clear();}
  updateSessionSelection();
}
function updateSessionSelection(){
  const selectable=sessionRows.filter(s=>s.reclaimable),allSelected=selectable.length>0&&selectable.every(s=>selectedSessions.has(s.id));
  write('session-selected-count','已选 '+fmt(selectedSessions.size)+' 条（仅当前页）');
  write('session-select-page',allSelected?'取消本页选择':'选择本页');
  $('session-select-page').disabled=reclaimBusy||!selectable.length;
  $('session-reclaim-selected').disabled=reclaimBusy||!selectedSessions.size;
  $('session-reclaim-account').disabled=reclaimBusy||!$('session-filter-account').value;
  $('session-reclaim-all').disabled=reclaimBusy;$('session-reclaim-min-idle').disabled=reclaimBusy;
  for(const item of $('session-rows').querySelectorAll('input[data-session-handle]')){
    const s=sessionRows.find(x=>x.id===item.dataset.sessionHandle);
    item.checked=selectedSessions.has(item.dataset.sessionHandle);item.disabled=reclaimBusy||!s?.reclaimable;
  }
  for(const item of $('session-rows').querySelectorAll('button[data-session-handle]'))item.disabled=reclaimBusy;
}
function sessionTime(value){return new Date(value).toLocaleString('zh-CN',{hour12:false});}
function sessionDuration(s){
  if(s===null)return '—';
  return s<60?s+' 秒':s<3600?Math.floor(s/60)+' 分钟 '+s%60+' 秒':Math.floor(s/3600)+' 小时 '+Math.floor(s%3600/60)+' 分钟';
}
function renderSessionRows(){
  const names=new Map(connections.map(c=>[c.id,c.name])),fragment=document.createDocumentFragment();
  const visible=new Set(sessionRows.filter(s=>s.reclaimable).map(s=>s.id));
  for(const id of selectedSessions)if(!visible.has(id))selectedSessions.delete(id);
  for(const s of sessionRows){
    const row=node('tr');row.dataset.sessionHandle=s.id;
    const check=node('input');check.type='checkbox';check.dataset.sessionHandle=s.id;check.setAttribute('aria-label','选择会话 '+s.shortId);
    check.addEventListener('change',()=>{if(check.checked)selectedSessions.add(s.id);else selectedSessions.delete(s.id);updateSessionSelection();});
    cell(row,'选择',check);
    const detail=node('div','session-row-detail');detail.append(node('strong','',names.get(s.accountId)||'未知接入'),node('div','',s.shortId+' · '+s.authType));cell(row,'名称',detail);
    const status=node('div','session-state');status.append(node('span','pill '+(s.inFlight?'good':s.status==='initializing'?'bad':'muted'),sessionStateLabels[s.status]||s.status));
    if(s.inFlight)status.append(node('small','',fmt(s.inFlight)+' 个处理中请求'));
    else if(s.expired)status.append(node('small','','已超时'));
    cell(row,'状态',status);
    const times=node('div','session-row-detail');times.append(node('div','','创建 '+sessionTime(s.createdAt)),node('div','','活动 '+sessionTime(s.lastActivityAt)),node('div','','空闲 '+sessionDuration(s.idleSeconds)));cell(row,'时间',times);
    if(s.reclaimable){
      const b=button('回收',()=>reclaimSessions({scope:'selected',ids:[s.id]},(names.get(s.accountId)||'接入')+' / '+s.shortId),{danger:true});
      b.dataset.sessionHandle=s.id;cell(row,'操作',b);
    }else cell(row,'操作',node('span','muted','受保护'));
    fragment.append(row);
  }
  $('session-rows').replaceChildren(fragment);
  $('sessions-table').hidden=!sessionRows.length;$('sessions-empty').hidden=!!sessionRows.length;
  write('session-page-info',sessionPageTotal?'显示 '+fmt(sessionOffset+1)+'–'+fmt(sessionOffset+sessionRows.length)+' / '+fmt(sessionPageTotal)+' 条':'共 0 条');
  $('session-prev').disabled=sessionOffset===0;
  $('session-next').disabled=sessionOffset+sessionPageSize>=sessionPageTotal;
  updateSessionSelection();
}
async function refreshSessions(){
  const current=epoch,serial=++sessionSerial;
  const params=new URLSearchParams({accountId:$('session-filter-account').value,status:$('session-filter-state').value,createdWithin:$('session-filter-created').value,activityWithin:$('session-filter-activity').value,sort:$('session-sort').value,offset:String(sessionOffset),limit:String(sessionPageSize)});
  const result=await api('/api/sessions?'+params);
  if(current!==epoch||serial!==sessionSerial||activeTab!=='sessions'||!token)return;
  if(!result.rows.length&&result.total&&sessionOffset>=result.total){sessionOffset=Math.floor((result.total-1)/sessionPageSize)*sessionPageSize;return refreshSessions();}
  sessionRows=result.rows;sessionPageTotal=result.total;renderSessionRows();
}
for(const id of sessionFilters)$(id).addEventListener('change',()=>{
  sessionOffset=0;sessionPageTotal=0;selectedSessions.clear();sessionRows=[];renderSessionRows();refreshSessions().catch(showError);
});
for(const [id,step] of [['session-prev',-1],['session-next',1]])$(id).addEventListener('click',()=>{
  sessionOffset=Math.max(0,sessionOffset+step*sessionPageSize);selectedSessions.clear();refreshSessions().catch(showError);
});
$('refresh-sessions').addEventListener('click',()=>refresh().catch(showError));
$('session-select-page').addEventListener('click',()=>{
  const candidates=sessionRows.filter(s=>s.reclaimable);
  if(candidates.every(s=>selectedSessions.has(s.id)))selectedSessions.clear();
  else for(const s of candidates)selectedSessions.add(s.id);
  updateSessionSelection();
});
async function reclaimSessions(query,target){
  if(reclaimBusy||!token)return;
  if(query.scope!=='selected'){
    const field=$('session-reclaim-min-idle'),minutes=field.valueAsNumber;
    field.removeAttribute('aria-invalid');
    if(!Number.isInteger(minutes)||minutes<0||minutes>1440){field.setAttribute('aria-invalid','true');field.focus();showError(new Error('最短空闲时间须为 0–1440 的整数分钟'));return;}
    query={...query,minIdleSeconds:minutes*60};
  }
  reclaimBusy=true;const current=epoch;updateSessionSelection();
  try{
    const p=await api('/api/sessions/reclaim/preview','POST',query);
    if(current!==epoch)return;
    const condition='条件：'+(p.minIdleSeconds>0?'空闲至少 '+fmt(p.minIdleSeconds/60)+' 分钟':'不限空闲时长')+'；保留未达阈值 '+fmt(p.recentCount)+' 条，受保护 '+fmt(p.protectedCount)+' 条，已消失 '+fmt(p.missing)+' 条。';
    if(!p.eligible){const summary='没有可回收的会话。'+condition;write('session-reclaim-result',summary);notice('message',summary);return;}
    const result=await confirmOperation({title:'回收会话',description:'预计回收 '+fmt(p.eligible)+' 条。'+condition+'仅处理本次预览中的空闲会话，新活动、执行及排队中的会话会跳过；不会取消构建或删除 Git 工作区。',target,label:'确认回收',execute:()=>api('/api/sessions/reclaim','POST',{previewId:p.previewId})});
    if(current!==epoch||!result)return;
    const r=result.result,skipped=r.previewCount-r.reclaimed;
    const summary='已回收 '+fmt(r.reclaimed)+' 条，跳过 '+fmt(skipped)+' 条（处理中 '+fmt(r.skippedBusy)+'、新活动 '+fmt(r.skippedChanged)+'、已消失 '+fmt(r.skippedMissing)+'、其他保护 '+fmt(r.skippedProtected)+'）。';
    write('session-reclaim-result',summary);notice('message',summary,true);selectedSessions.clear();await refresh();
  }catch(error){if(current===epoch)showError(error);}finally{reclaimBusy=false;updateSessionSelection();}
}
$('session-reclaim-selected').addEventListener('click',()=>reclaimSessions({scope:'selected',ids:[...selectedSessions]},'本页所选 '+selectedSessions.size+' 条'));
$('session-reclaim-account').addEventListener('click',()=>{
  const accountId=$('session-filter-account').value;if(accountId)void reclaimSessions({scope:'account',accountId},connections.find(c=>c.id===accountId)?.name||'当前账号');
});
$('session-reclaim-all').addEventListener('click',()=>reclaimSessions({scope:'all'},'全部 HTTP 接入（不受当前筛选限制）'));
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
  $('tunnel-id').disabled=!!c;$('cnb').required=!c;
  $('cnb').placeholder=c?'已配置，输入新 Token 可更换':'请输入 CNB Token';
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
    if(wasEditing&&$('cnb').value){
      if(data.name!==wasEditing.name||data.enabled!==wasEditing.enabled||'runtimeKey' in data||'proxy' in data){
        notice('editor-message','请将更换 CNB Token 与其他修改分开保存。');return;
      }
      const cnbToken=$('cnb').value;
      if(/\s/.test(cnbToken)){notice('editor-message','CNB Token 不能包含空白字符。');return;}
      const impact=wasEditing.type==='http'?'保留 MCP 访问令牌、OAuth 授权和会话。下次调用将使用新 Token。':'已启用的 Tunnel 将重启，可能中断正在执行的任务。';
      const accepted=await confirmOperation({
        title:'更换 CNB Token',target:wasEditing.name+' · '+wasEditing.id.slice(0,8),
        description:'请确认新 Token 属于原 CNB 账号。网关不会验证归属或有效性。原 Git 工作区将保留。'+impact,
        label:'确认同一账号并更换',
        execute:()=>api('/api/connections/'+wasEditing.id+'/rotate-cnb-token','POST',{cnbToken,confirmSameAccount:true})
      });
      if(current!==epoch)return;
      $('cnb').value='';
      if(!accepted)return;
      $('editor').close();clearEditor();notice('message','CNB Token 已保存',true);await refresh();return;
    }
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

async function restoreSso(){
  const initial=epoch;
  try{
    const r=await fetch('/api/admin/session',{headers:{'X-Agent-OS-CSRF':'1'},cache:'no-store',redirect:'error'});
    if(!r.ok||!(await r.json()).sso){
      if(window.self!==window.top)location.replace('/_agent-os/embed');
      return;
    }
    if(initial!==epoch||loginBusy||token)return;
    token='sso';epoch++;selectTab('overview');await refresh();
    if(token!=='sso')return;
    $('password-form').hidden=true;$('sso-password-note').hidden=false;write('account-label','Agent-OS 管理员');write('account-kind','Agent-OS 统一身份');
    $('auth').hidden=true;$('dashboard').hidden=false;notice('login-message');
  }catch(error){if(token==='sso')loggedOut('统一登录连接失败，请重新打开管理入口');}
}
void restoreSso();
