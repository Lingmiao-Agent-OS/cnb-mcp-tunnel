import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createAdminAuth, createProxyAdminAuth } from './admin-auth.mjs';
import { createChatGptOAuth } from './chatgpt-oauth.mjs';
import { publicMcpUrl } from './public-mcp-url.mjs';
import { readResourceLimits } from './resource-limits.mjs';
import { createGate } from './request-gate.mjs';
import { createGitService } from './native-git.mjs';
import { createHttpMcp } from './http-mcp.mjs';
import { DEFAULT_SESSION_LIMITS,validateSessionLimits,DEFAULT_SESSION_RECOVERY,validateSessionRecovery,DEFAULT_MANUAL_MIN_IDLE_SECONDS,validateManualMinIdleSeconds,SESSION_STATES,SESSION_SORTS } from './http-session-store.mjs';
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

const MAX_BODY = 64 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = message => { throw Object.assign(new Error(message), { public: true }); };
const secret = (value, field) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) fail('Invalid ' + field);
  return value;
};
function validProxy(value) {
  if (value === '' || value === undefined) return '';
  secret(value, 'proxy');
  let url;
  try { url = new URL(value); } catch { fail('Invalid proxy URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.pathname !== '/' || url.search || url.hash) fail('Invalid proxy URL');
  return value;
}
function normalize(input, old) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid configuration');
  const type = old?.type || input.type || 'tunnel';
  if(!['tunnel','http'].includes(type))fail('Invalid connection type');
  if(type==='http'){
    const allowed=old?['name','enabled']:['type','name','enabled','cnbToken','accessHash','authRevision'];
    if(Object.keys(input).some(k=>!allowed.includes(k)))fail('Unsupported HTTP connection field');
    const data={...old,...input};
    const name=secret(data.name,'name');
    if(name.length>80||typeof data.enabled!=='boolean'||!/^([0-9a-f]{64})$/.test(data.accessHash||''))fail('Invalid HTTP connection');
    const authRevision=data.authRevision??data.accessHash;
    if(!/^[0-9a-f]{64}$/.test(authRevision))fail('Invalid authorization revision');
    return {id:old?.id??randomUUID(),type,name,enabled:data.enabled,cnbToken:secret(data.cnbToken,'CNB Token'),accessHash:data.accessHash,authRevision};
  }
  const allowed = old ? ['name', 'runtimeKey', 'proxy', 'enabled'] : ['type', 'name', 'tunnelId', 'runtimeKey', 'cnbToken', 'proxy', 'enabled'];
  if (Object.keys(input).some(k => !allowed.includes(k))) fail('Unsupported field; CNB credential and Tunnel ID are immutable. Create a new connection for a different identity.');
  const data = { ...old, ...input };
  const name = secret(data.name, 'name');
  if (name.length > 80) fail('Name is too long');
  if (!/^tunnel_[a-zA-Z0-9_-]{1,128}$/.test(data.tunnelId)) fail('Invalid Tunnel ID');
  if (typeof data.enabled !== 'boolean') fail('enabled must be boolean');
  return {
    id: old?.id ?? randomUUID(), type:'tunnel', name, tunnelId: data.tunnelId,
    runtimeKey: secret(data.runtimeKey, 'Runtime API Key'),
    cnbToken: secret(data.cnbToken, 'CNB Token'),
    proxy: validProxy(data.proxy), enabled: data.enabled,
  };
}
async function atomicWrite(path, contents) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(contents); await handle.sync(); }
  finally { await handle.close(); }
  try { await fs.rename(temp, path); }
  finally { await fs.rm(temp, { force: true }); }
}
function seal(key, entries) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from('cnb-mcp-gateway-v1'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(entries), 'utf8'), cipher.final()]);
  return JSON.stringify({ v: 1, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') });
}
function unseal(key, raw) {
  const doc = JSON.parse(raw);
  if (doc.v !== 1) throw new Error('Unsupported gateway store');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(doc.nonce, 'base64'));
  decipher.setAAD(Buffer.from('cnb-mcp-gateway-v1'));
  decipher.setAuthTag(Buffer.from(doc.tag, 'base64'));
  const data = JSON.parse(Buffer.concat([decipher.update(Buffer.from(doc.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
  if (!Array.isArray(data)) throw new Error('Invalid gateway store');
  const ids = new Set(), tunnels = new Set(), hashes=new Set();
  const normalized=[];
  for (const entry of data) {
    if (!/^[0-9a-f-]{36}$/.test(entry.id) || ids.has(entry.id)) throw new Error('Invalid connection identity');
    const { id, ...rest } = entry;
    const item={...normalize(rest),id};
    if(item.type==='tunnel'){if(tunnels.has(item.tunnelId))throw new Error('Duplicate tunnel');tunnels.add(item.tunnelId);}
    else {if(hashes.has(item.accessHash))throw new Error('Duplicate HTTP credential');hashes.add(item.accessHash);}
    ids.add(id); normalized.push(item);
  }
  return normalized;
}
async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) fail('Request too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail('Invalid JSON'); }
}
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
};
const killGroup = (child, signal) => {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
};
export async function createGateway({
  root, keyHex, adminToken, adminPassword, publicUrl=process.env.GATEWAY_PUBLIC_MCP_URL,
  defaultPublicUrl=process.env.GATEWAY_DEFAULT_PUBLIC_MCP_URL,
  ssoProxyKey=process.env.GATEWAY_SSO_PROXY_KEY,ssoOrigin=process.env.GATEWAY_SSO_ORIGIN,
  adminFrameOrigin=process.env.GATEWAY_ADMIN_FRAME_ORIGIN,
  launch = env => spawn('/usr/local/bin/tunnel-client', ['run'], { env, detached: true, stdio: 'ignore' }),
  firstPort = 18080,
  restartMs = 3000,
  launchHttp, httpIdleMs, globalLimit=Number(process.env.GATEWAY_MAX_CONCURRENT_REQUESTS||32),
  maxHttpWorkers=Number(process.env.GATEWAY_MAX_HTTP_WORKERS||64),
  fetchOAuthMetadata, oauthNow,httpSessionNow,
} = {}) {
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex || ''))
    throw new Error('GATEWAY_MASTER_KEY (64 hex characters) is required');
  if(!Number.isInteger(maxHttpWorkers)||maxHttpWorkers<1||maxHttpWorkers>128)throw new Error('GATEWAY_MAX_HTTP_WORKERS must be 1–128');
  const proxyAdmin=createProxyAdminAuth({key:ssoProxyKey,origin:ssoOrigin});
  if(adminFrameOrigin){
    let allowed;
    try{allowed=new URL(adminFrameOrigin);}catch{throw new Error('Invalid GATEWAY_ADMIN_FRAME_ORIGIN');}
    if(!ssoProxyKey||!ssoOrigin||allowed.protocol!=='https:'||allowed.origin!==adminFrameOrigin||allowed.username||allowed.password||adminFrameOrigin===ssoOrigin||!(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(allowed.hostname)))throw new Error('GATEWAY_ADMIN_FRAME_ORIGIN requires SSO and a distinct exact HTTPS console origin');
  }
  const key = Buffer.from(keyHex, 'hex');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const endpointPath=join(root,'public-mcp-url.json');
  // Trusted deployment configuration, never a request Host/X-Forwarded-Host.
  // Old saved null values mean use the deployment default, not disable OAuth.
  const configuredUrl=publicMcpUrl(publicUrl);
  const deploymentUrl=configuredUrl||publicMcpUrl(defaultPublicUrl);
  const deploymentSource=configuredUrl?'environment':deploymentUrl?'deployment':'unset';
  let endpoint=deploymentUrl,endpointSource=deploymentSource;
  try{
    const saved=JSON.parse(await fs.readFile(endpointPath,'utf8'));
    if(!saved||typeof saved!=='object'||Array.isArray(saved)||!Object.hasOwn(saved,'publicMcpUrl'))throw new Error('Invalid saved public MCP URL');
    const override=publicMcpUrl(saved.publicMcpUrl);
    if(override){endpoint=override;endpointSource='saved';}
  }catch(e){
    if(e.code!=='ENOENT')throw e;

  }
  const path = join(root, 'connections.enc.json');
  let entries;
  try { entries = unseal(key, await fs.readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; entries = []; }
  const admin=await createAdminAuth({root,bootstrapPassword:adminPassword||adminToken,atomicWrite});
  const slots = new Map(), logs = [];
  const limitPath=join(root,'concurrency.json');
  try { globalLimit=JSON.parse(await fs.readFile(limitPath,'utf8')).limit; } catch(e){if(e.code!=='ENOENT')throw e;}
  const sessionLimitPath=join(root,'session-limits.json');
  let sessionLimits=DEFAULT_SESSION_LIMITS;
  try{sessionLimits=validateSessionLimits(JSON.parse(await fs.readFile(sessionLimitPath,'utf8')));}
  catch(e){if(e.code!=='ENOENT')throw e;}
  const recoveryPath=join(root,'session-recovery.json');
  let sessionRecovery=DEFAULT_SESSION_RECOVERY;
  try{sessionRecovery=validateSessionRecovery(JSON.parse(await fs.readFile(recoveryPath,'utf8')));}
  catch(e){if(e.code!=='ENOENT')throw e;}
  const hash=value=>createHash('sha256').update(value).digest('hex');
  const sessionClock=httpSessionNow||Date.now,previews=new Map();
  const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
  function validateAccount(id){
    if(!uuid(id)||!entries.some(e=>e.id===id&&e.type==='http'))fail('Unknown HTTP connection');
    return id;
  }
  function sessionQuery(params){
    const allowed=['accountId','status','sort','offset','limit','createdWithin','activityWithin'];
    for(const key of params.keys())if(!allowed.includes(key)||params.getAll(key).length!==1)fail('Invalid session query');
    const accountId=params.get('accountId')||'',status=params.get('status')||'',sort=params.get('sort')||'active';
    if(accountId)validateAccount(accountId);
    if(status&&!['active',...SESSION_STATES].includes(status)||!SESSION_SORTS.includes(sort))fail('Invalid session filter');
    const integer=(key,fallback,min,max)=>{
      const raw=params.get(key);if(raw===null)return fallback;
      if(!/^\d{1,8}$/.test(raw)||Number(raw)<min||Number(raw)>max)fail('Invalid session query range');
      return Number(raw);
    };
    return {accountId,status,sort,offset:integer('offset',0,0,32768),limit:integer('limit',25,1,100),createdWithin:integer('createdWithin',0,0,2592000),activityWithin:integer('activityWithin',0,0,2592000)};
  }
  function reclaimQuery(input){
    if(!input||typeof input!=='object'||Array.isArray(input))fail('Invalid reclaim scope');
    let minIdleSeconds;
    try{minIdleSeconds=validateManualMinIdleSeconds(Object.hasOwn(input,'minIdleSeconds')?input.minIdleSeconds:input.scope==='selected'?0:DEFAULT_MANUAL_MIN_IDLE_SECONDS);}catch(e){fail(e.message);}
    const keys=Object.keys(input).filter(key=>key!=='minIdleSeconds');
    if(input.scope==='all'&&keys.length===1)return {scope:'all',minIdleSeconds};
    if(input.scope==='account'&&keys.length===2)return {scope:'account',accountId:validateAccount(input.accountId),minIdleSeconds};
    if(input.scope==='selected'&&keys.length===2&&Array.isArray(input.ids)&&input.ids.length>=1&&input.ids.length<=100&&input.ids.every(uuid)&&new Set(input.ids).size===input.ids.length)return {scope:'selected',ids:input.ids,minIdleSeconds};
    fail('Invalid reclaim scope or selection');
  }
  function prunePreviews(){
    const t=sessionClock();
    for(const [id,p] of previews)if(p.expires<=t)previews.delete(id);
  }
  function authenticateKey(value){
    if(typeof value!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value))return null;
    const digest=Buffer.from(hash(value),'hex');
    return entries.find(e=>e.type==='http'&&e.enabled&&timingSafeEqual(Buffer.from(e.accessHash,'hex'),digest));
  }
  const oauth=createChatGptOAuth({root,getIssuer:()=>endpoint,getAccount:id=>entries.find(e=>e.id===id),authenticateKey,...(fetchOAuthMetadata?{fetchMetadata:fetchOAuthMetadata}:{}),...(oauthNow?{now:oauthNow}:{})});
  let gate;
  try{gate=await createGate({limit:globalLimit});}catch(e){oauth.close();throw e;}
  function authorize(header,path='/mcp'){
    if(typeof header!=='string'||!/^Bearer /i.test(header))return null;
    const value=header.slice(7);
    return authenticateKey(value)||oauth.verify(value,path);
  }
  const http=createHttpMcp({envFor:entry=>makeEnv(entry),authorize,authChallenge:(path,invalid)=>oauth.challenge(path,invalid),oauthEnabled:()=>!!endpoint,allowedOrigin:origin=>origin==='https://chatgpt.com'||origin==='https://gemini.google.com'||origin===endpoint,maxWorkers:maxHttpWorkers,sessionLimits,sessionRecovery,onSessionReclaim:(kind,n)=>event('admin',(kind==='expired'?'过期回收':'容量回收')+' '+n+' 条会话','会话回收'),...(httpSessionNow?{sessionNow:httpSessionNow}:{}), ...(launchHttp?{launch:launchHttp}:{}),...(httpIdleMs?{idleMs:httpIdleMs}:{})});
  let closing = false, mutation = Promise.resolve();
  function event(id,message,category='接入管理',name=entries.find(entry=>entry.id===id)?.name) {
    logs.unshift({time:new Date().toISOString(),id,name,category,message});
    if (logs.length > 500) logs.pop();
  }
  const deletionPlans=new WeakMap();
  async function workspaceIds(id){
    let folder=root;
    for(const segment of ['accounts',id,'git']){
      folder=join(folder,segment);
      const stat=await fs.lstat(folder).catch(error=>{
        if(error.code!=='ENOENT')throw error;
      });
      if(!stat)return [];
      if(!stat.isDirectory())fail('工作区路径异常');
    }
    const files=await fs.readdir(folder);
    if(files.some(file=>!uuid(file)&&!['home','.workspace-metadata'].includes(file)))fail('存在未识别的工作区，请先检查');
    return files.filter(uuid).sort();
  }
  async function persist(next) { await atomicWrite(path, seal(key, next)); entries = next; }
  function allocatePort() {
    const used = new Set([...slots.values()].map(s => s.port));
    for (let port = firstPort; port < firstPort + 10000 && port < 65536; port++) if (!used.has(port)) return port;
    throw new Error('Health port capacity exhausted');
  }
  async function makeEnv(entry,port) {
    const home = join(root, 'accounts', entry.id, 'home');
    const git = join(root, 'accounts', entry.id, 'git');
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await fs.mkdir(git, { recursive: true, mode: 0o700 });
    // Never spread process.env: sibling credentials and gateway master/admin keys must not enter children.
    return {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home,
      LANG: 'C.UTF-8', CNB_HOST: 'cnb.cool', CNB_API_ENDPOINT: 'https://api.cnb.cool',
      CNB_TOKEN: entry.cnbToken,
      CNB_MCP_GATE_SOCKET: gate.path,
      ...(entry.type==='tunnel'?{
        CONTROL_PLANE_TUNNEL_ID:entry.tunnelId,CONTROL_PLANE_API_KEY:entry.runtimeKey,
        MCP_COMMAND:'/usr/local/bin/cnb-mcp.sh',MCP_STDIO_FAILURE_POLICY:'exit',MCP_MAX_CONCURRENT_REQUESTS:'1',
        HEALTH_LISTEN_ADDR:'127.0.0.1:'+port,
      }:{}),
      CNB_GIT_PERSISTENT_ROOT: git,
      CNB_GIT_WORKSPACE_QUOTA_MIB: process.env.CNB_GIT_WORKSPACE_QUOTA_MIB || '2048',
      CNB_GIT_IDLE_TTL_SECONDS: process.env.CNB_GIT_IDLE_TTL_SECONDS || '86400',
      ...(entry.proxy ? { CONTROL_PLANE_HTTP_PROXY: entry.proxy } : {}),
    };
  }
  async function start(entry) {
    if (closing || !entry.enabled || entry.type==='http' || slots.has(entry.id)) return;
    const port=allocatePort();
    const env=await makeEnv(entry,port);
    const slot = { port, child: null, timer: null, stopping: false, closed: null, ready: false };
    slots.set(entry.id, slot);
    function spawnOnce() {
      if (closing || slot.stopping) return;
      let child;
      try { child = launch(env); }
      catch { event(entry.id, '隧道启动失败，稍后将自动重试','运行异常'); slot.timer = setTimeout(spawnOnce, restartMs); return; }
      slot.child = child;
      slot.closed = new Promise(resolve => {
        child.once('error', () => event(entry.id, '隧道进程启动失败，请检查运行环境','运行异常'));
        child.once('close', () => {
          // Reap remaining descendants before any replacement starts.
          try { killGroup(child, 'SIGKILL'); }
          catch { slot.stopping = true; event(entry.id, '旧进程未能清理，已暂停重启，请联系运维','运行异常'); }
          slot.child = null; slot.ready = false;
          if(slot.stopping)event(entry.id,'隧道已停止','隧道运行');
          else event(entry.id,'隧道意外退出，稍后将自动重连','运行异常');
          if (!closing && !slot.stopping) slot.timer = setTimeout(spawnOnce, restartMs);
          resolve();
        });
      });
      event(entry.id,'正在启动隧道','隧道运行');
    }
    spawnOnce();
  }
  async function stop(id) {
    const slot = slots.get(id);
    if (!slot) return;
    slot.stopping = true; clearTimeout(slot.timer);
    if (slot.child) {
      killGroup(slot.child, 'SIGTERM');
      await Promise.race([slot.closed, sleep(3000)]);
      if (slot.child) {
        killGroup(slot.child, 'SIGKILL');
        await Promise.race([slot.closed, sleep(3000)]);
      }
      if (slot.child) throw new Error('Process termination not confirmed');
    }
    slots.delete(id);
  }
  async function probe(slot) {
    if (!slot?.child || slot.stopping) return false;
    try {
      const response = await fetch('http://127.0.0.1:' + slot.port + '/readyz', { signal: AbortSignal.timeout(800), redirect: 'error' });
      await response.body?.cancel();
      return response.ok && !!slot.child && !slot.stopping;
    } catch { return false; }
  }
  async function overview() {
    return Promise.all(entries.map(async e => {
      if(e.type==='http')return {id:e.id,name:e.name,type:'http',enabled:e.enabled,status:e.enabled?'available':'disabled'};
      const slot = slots.get(e.id);
      const ready = await probe(slot);
      return { id: e.id, name: e.name, type:'tunnel', tunnelId: '••••' + e.tunnelId.slice(-6), enabled: e.enabled,
        proxyConfigured: !!e.proxy, status: !e.enabled ? (slot?.child ? 'stopping' : 'disabled') :
          ready ? 'ready' : slot?.child ? 'starting' : slot?.stopping ? 'blocked' : 'retrying' };
    }));
  }
  const adminTemplate = await fs.readFile(new URL('./gateway-admin.html', import.meta.url),'utf8');
  // Keep /admin self-contained: some reverse proxies publish exactly /admin,
  // not /admin/* or /admin.js. The script is a trusted packaged static asset,
  // never request-derived. Use its exact CSP hash rather than unsafe-inline.
  const adminJs=(await fs.readFile(new URL('./gateway-admin.js', import.meta.url),'utf8')).replace(/\r\n?/g,'\n');
  const adminScriptMarker='<!-- GATEWAY_ADMIN_SCRIPT -->';
  if(adminTemplate.split(adminScriptMarker).length!==2||/<\/?script\b|<!--|\x00/i.test(adminJs))throw new Error('Invalid packaged admin assets');
  const inlineScript='\n'+adminJs+'\n';
  const adminScriptHash=createHash('sha256').update(inlineScript,'utf8').digest('base64');
  const adminHtml=adminTemplate.replace(adminScriptMarker,()=>'<script>'+inlineScript+'</script>');
  const adminCsp="default-src 'none'; script-src 'sha256-"+adminScriptHash+"'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && ['/healthz', '/readyz'].includes(url.pathname)) return json(res, closing ? 503 : 200, { ok: !closing });
      if (req.method === 'GET' && ['/admin', '/admin/', '/admin/admin.js', '/admin.js'].includes(url.pathname)) {
        const trustedPage=!url.pathname.endsWith('.js')&&proxyAdmin.trustedNavigation(req);
        const frameCsp=adminFrameOrigin&&trustedPage?adminCsp.replace("frame-ancestors 'none';",'frame-ancestors '+adminFrameOrigin+';'):adminCsp;
        res.writeHead(200, {
          'Content-Type': !url.pathname.endsWith('.js') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
          'Content-Security-Policy': frameCsp,
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': trustedPage?'strict-origin':'no-referrer', 'Cache-Control': 'no-store',
        });
        return res.end(!url.pathname.endsWith('.js') ? adminHtml : adminJs);
      }
      if(oauth.matches(url.pathname)){
        if(closing)return json(res,503,{error:'Gateway shutting down'});
        return await oauth.handle(req,res,url);
      }
      if(url.pathname==='/'||url.pathname==='/mcp'){
        if(url.search)return json(res,400,{error:'MCP credentials must not be in the URL'});
        return await http.handle(req,res,url.pathname);
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
      const adminHeader=req.headers.authorization;
      const sso=proxyAdmin(req);
      const requireRequestAdmin=()=>{if(!sso)admin.requireAdmin(adminHeader);};
      // Never hash undefined for SSO. Keep local previews bound to their local session,
      // and bind proxy previews to the verified administrator subject in a distinct namespace.
      const previewOwner=()=>sso?hash('agent-os-sso:'+req.headers['x-agent-os-admin-user']):hash(adminHeader);
      if(req.method==='GET'&&url.pathname==='/api/admin/session'){
        if(!sso)return json(res,401,{error:'Unauthorized'});
        return json(res,200,{sso:true});
      }
      if(req.method==='POST'&&url.pathname==='/api/admin/login'){
        if(proxyAdmin.trustedIdentity(req))return json(res,403,{error:'Use Agent-OS SSO on this management host'});
        if(closing)return json(res,503,{error:'Gateway shutting down'});
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        return json(res,200,await admin.login(await readBody(req)));
      }
      if(!sso&&!admin.authorized(adminHeader))return json(res,401,{error:'Unauthorized'});
      if(req.method==='POST'&&url.pathname==='/api/admin/logout'){
        if(sso)return json(res,403,{error:'Sign out through Agent-OS authentication proxy'});
        admin.logout(adminHeader);return json(res,200,{ok:true});
      }
      if(req.method==='POST'&&url.pathname==='/api/admin/password'){
        if(sso)return json(res,403,{error:'Local password changes require local recovery login'});
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          await admin.change(adminHeader,input);
          event('admin','已修改管理员密码','安全设置');
          return {ok:true};
        });
        mutation=task.catch(()=>{});return json(res,200,await task);
      }
      if (req.method === 'GET' && url.pathname === '/api/overview') {
        return json(res, 200, { connections: await overview(), logs, processRssBytes: process.memoryUsage().rss, concurrency:gate.stats(), http:http.stats(), publicMcpUrl:endpoint,publicMcpUrlSource:endpointSource,resources:await readResourceLimits() });
      }
      if(req.method==='PATCH'&&url.pathname==='/api/settings/public-url'){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==1||!Object.hasOwn(input,'publicMcpUrl')||(input.publicMcpUrl!==null&&typeof input.publicMcpUrl!=='string'))fail('Provide publicMcpUrl as an HTTPS URL or null');
        let next;
        try{next=publicMcpUrl(input.publicMcpUrl);}catch{fail('Enter an HTTPS origin, without credentials, query or fragment');}
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();
          await atomicWrite(endpointPath,JSON.stringify({publicMcpUrl:next}));
          endpoint=next||deploymentUrl;endpointSource=next?'saved':deploymentSource;oauth.sync();
          event('admin','已更新 MCP 对外服务地址','网关设置');
          return {publicMcpUrl:endpoint,publicMcpUrlSource:endpointSource};
        });
        mutation=task.catch(()=>{});return json(res,200,await task);
      }
      if(req.method==='GET'&&url.pathname==='/api/sessions'){
        return json(res,200,http.listSessions(sessionQuery(url.searchParams)));
      }
      if(req.method==='POST'&&url.pathname==='/api/sessions/reclaim/preview'){
        if(closing)return json(res,503,{error:'Gateway shutting down'});
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const query=reclaimQuery(await readBody(req));
        requireRequestAdmin();
        const owner=previewOwner();prunePreviews();
        for(const [id,p] of previews)if(p.owner===owner)previews.delete(id);
        const {plan,...summary}=http.previewReclaim(query);
        if(!plan.length)return json(res,200,{...summary,previewId:null,expiresInSeconds:120});
        if(previews.size>=8)return json(res,429,{error:'Too many active reclaim previews; retry later'});
        const previewId=randomUUID();
        previews.set(previewId,{owner,expires:sessionClock()+120000,scope:query.scope,accountId:query.accountId,minIdleSeconds:query.minIdleSeconds,plan});
        return json(res,200,{...summary,previewId,expiresInSeconds:120});
      }
      if(req.method==='POST'&&url.pathname==='/api/sessions/reclaim'){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==1||!uuid(input.previewId))fail('Invalid reclaim preview');
        const task=mutation.then(()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();prunePreviews();
          const p=previews.get(input.previewId);
          if(!p||p.owner!==previewOwner())return {expired:true};
          previews.delete(input.previewId);
          const result=http.reclaimSessions(p.plan);
          const skipped=result.previewCount-result.reclaimed;
          const scope={all:'全部空闲会话',account:'指定接入',selected:'所选会话'}[p.scope];
          const threshold=p.minIdleSeconds?'至少空闲 '+p.minIdleSeconds+' 秒':'不限空闲时长';
          event(p.accountId||'admin','手动回收 '+result.reclaimed+' 条会话'+(skipped?'，跳过 '+skipped+' 条':'')+'（'+scope+'，'+threshold+'）','会话回收');
          return result;
        });
        mutation=task.catch(()=>{});
        const result=await task;
        return result.expired?json(res,409,{error:'回收预览已失效，请重新预览'}):json(res,200,result);
      }
      if(req.method==='PATCH'&&url.pathname==='/api/settings/session-recovery'){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);let next;
        try{next=validateSessionRecovery(input);}catch(e){fail(e.message);}
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();
          await atomicWrite(recoveryPath,JSON.stringify(next));
          const effective=http.setSessionRecovery(next);
          event('admin',effective.autoEnabled?'已开启自动回收，每 '+effective.sweepIntervalSeconds+' 秒检查一次，空闲 '+effective.idleSeconds/60+' 分钟后回收':'已关闭定时自动回收','网关设置');
          return effective;
        });
        mutation=task.catch(()=>{});return json(res,200,await task);
      }
      if(req.method==='PATCH'&&url.pathname==='/api/settings/sessions'){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        let next;
        try{next=validateSessionLimits(input);}catch(e){fail(e.message);}
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();
          await atomicWrite(sessionLimitPath,JSON.stringify(next));
          const effective=http.setSessionLimits(next);
          event('admin','会话上限已调整为每个账号 '+effective.perAccount+' 条、全局 '+effective.global+' 条','网关设置');
          return effective;
        });
        mutation=task.catch(()=>{});return json(res,200,await task);
      }
      if(req.method==='PATCH'&&url.pathname==='/api/settings'){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        if(!Number.isInteger(input?.limit)||input.limit<1||input.limit>128||Object.keys(input).length!==1)fail('Concurrency must be 1–128');
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();
          await atomicWrite(limitPath,JSON.stringify({limit:input.limit}));
          gate.setLimit(input.limit);
          event('admin','工具调用并发上限已设为 '+input.limit,'网关设置');
          return gate.stats();
        });
        mutation=task.catch(()=>{});return json(res,200,await task);
      }
      const deletion=/^\/api\/connections\/([0-9a-f-]{36})\/delete(-preview)?$/.exec(url.pathname);
      if(deletion&&req.method==='POST'){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        requireRequestAdmin();
        const entry=entries.find(item=>item.id===deletion[1]);
        if(!entry||entry.enabled||slots.has(entry.id))return json(res,409,{error:'只能删除已停用的接入'});
        const ids=await workspaceIds(entry.id);
        if(deletion[2]){
          const previewId=randomUUID();
          deletionPlans.set(entry,{previewId,owner:previewOwner(),ids,expires:Date.now()+120000});
          return json(res,200,{previewId,count:ids.length,name:entry.name});
        }
        const plan=deletionPlans.get(entry);
        const valid=()=>plan&&plan===deletionPlans.get(entry)&&plan.owner===previewOwner()&&
          plan.expires>Date.now()&&input?.previewId===plan.previewId&&entries.includes(entry);
        if(!valid()||typeof input.cleanup!=='boolean'||Object.keys(input).length!==2||plan.ids.join()!==ids.join())
          return json(res,409,{error:'删除预览已失效，请重新检查'});
        let cleanup;
        if(input.cleanup&&ids.length){
          try{
            const git=await createGitService({persistentRoot:join(root,'accounts',entry.id,'git'),credential:entry.cnbToken});
            cleanup=await git.prepareRemoval(ids);
          }catch{
            return json(res,409,{error:'工作区有本地改动、未推送内容或无法核验远端。未删除接入，可保留工作区后重试'});
          }
        }
        const task=mutation.then(async()=>{
          requireRequestAdmin();
          if(closing||!valid()||(await workspaceIds(entry.id)).join()!==ids.join())fail('接入或工作区状态已变更，请重新检查');
          deletionPlans.delete(entry);
          if(entry.type==='http'){
            oauth.revokeAccount(entry.id);
            await http.invalidate(entry.id);
          }
          await persist(entries.filter(item=>item!==entry));
          const outcome=ids.length?(cleanup?'已清理':'已保留')+' '+ids.length+' 个 Git 工作区':'未关联 Git 工作区';
          if(cleanup){
            try{await cleanup();}
            catch{
              event(entry.id,'接入已删除，但工作区未全部清理，请联系运维检查','运行异常',entry.name);
              return {incomplete:true};
            }
          }
          event(entry.id,'接入已删除，'+outcome,'接入管理',entry.name);
          return {removed:true};
        });
        mutation=task.catch(()=>{});
        return json(res,200,await task);
      }
      const credentialId=req.method==='POST'&&/^\/api\/connections\/([0-9a-f-]{36})\/rotate-cnb-token$/.exec(url.pathname)?.[1];
      if(credentialId){
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,415,{error:'JSON required'});
        const input=await readBody(req);
        if(input?.confirmSameAccount!==true||Object.keys(input).length!==2)fail('Confirm the same CNB account');
        const cnbToken=secret(input.cnbToken,'CNB Token');
        if(/\s/.test(cnbToken))fail('Invalid CNB Token');
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();
          const old=entries.find(entry=>entry.id===credentialId);
          if(!old)fail('Unknown connection');
          if(old.cnbToken===cnbToken)return {id:old.id};
          const next={...old,cnbToken};
          const save=()=>{
            requireRequestAdmin();
            return persist(entries.map(entry=>entry===old?next:entry));
          };
          if(old.type==='http'){
            if(!await http.rotateCredential(old,save))return null;
          }else{
            await save();
            await stop(old.id);
            await start(next);
          }
          event(old.id,'已更换 CNB 令牌，原工作区和授权保留','安全设置');
          return {id:old.id};
        });
        mutation=task.catch(()=>{});
        const result=await task;
        return result?json(res,200,result):json(res,409,{error:'该接入正在处理请求，请稍后再试'});
      }
      const rotateId=req.method==='POST'&&/^\/api\/connections\/([0-9a-f-]{36})\/rotate-access$/.exec(url.pathname)?.[1];
      if(rotateId){
        const task=mutation.then(async()=>{
          if(closing)fail('Gateway shutting down');
          requireRequestAdmin();
          const old=entries.find(e=>e.id===rotateId&&e.type==='http');
          if(!old)fail('Unknown HTTP connection');
          const accessToken=randomBytes(32).toString('base64url');
          await persist(entries.map(e=>e.id===old.id?{...e,accessHash:hash(accessToken),authRevision:randomBytes(32).toString('hex')}:e));
          oauth.revokeAccount(old.id);
          await http.invalidate(old.id);
          event(old.id,'已重签 MCP 访问令牌，旧令牌和原授权已失效','安全设置');
          return {id:old.id,accessToken};
        });
        mutation=task.catch(()=>{});return json(res,200,await task);
      }
      const id = /^\/api\/connections\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
      const create = req.method === 'POST' && url.pathname === '/api/connections';
      const update = req.method === 'PATCH' && id;
      if (!create && !update) return json(res, 404, { error: 'Not found' });
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'JSON required' });
      const input = await readBody(req);
      const task = mutation.then(async () => {
        if (closing) fail('Gateway shutting down');
        requireRequestAdmin();
        const old = update ? entries.find(e => e.id === id) : undefined;
        if (update && !old) fail('Unknown connection');
        let accessToken;
        let fields=input;
        if(create&&input?.type==='http'){
          if(Object.hasOwn(input,'accessHash')||Object.hasOwn(input,'authRevision'))fail('HTTP access tokens are issued by the gateway');
          accessToken=randomBytes(32).toString('base64url');
          fields={...input,accessHash:hash(accessToken),authRevision:randomBytes(32).toString('hex')};
        }
        const entry=normalize(fields,old);
        if(entry.type==='http'&&old&&old.enabled!==entry.enabled)entry.authRevision=randomBytes(32).toString('hex');
        if (entry.type==='tunnel' && entries.some(e => e.type==='tunnel'&&e.id !== entry.id && e.tunnelId === entry.tunnelId)) fail('Duplicate Tunnel ID');
        const changed = !old || ['runtimeKey','proxy','enabled'].some(k => old[k] !== entry[k]);
        await persist(old ? entries.map(e => e.id === entry.id ? entry : e) : [...entries, entry]);
        if (changed) {
          if(entry.type==='http'){oauth.revokeAccount(entry.id);await http.invalidate(entry.id);}
          else {await stop(entry.id);await start(entry);}
        }
        if(!old)event(entry.id,entry.enabled?'已新增并启用接入':'已新增接入，当前未启用');
        else if(old.enabled!==entry.enabled)event(entry.id,entry.enabled?'已启用接入':'已停用接入，工作区已保留');
        else event(entry.id,'已更新接入配置');
        return { id: entry.id,...(accessToken?{accessToken}:{}) };
      });
      mutation = task.catch(() => {});
      return json(res, create ? 201 : 200, await task);
    } catch (error) {
      if (!res.headersSent) json(res, error.status || (error.public ? 400 : 500), { error: error.public ? error.message : 'Operation failed; check gateway state' });
      else res.end();
    }
  });
  server.requestTimeout = 15_000;
  try { for (const entry of entries) await start(entry); }
  catch(e){closing=true;await Promise.allSettled([...slots.keys()].map(stop));await http.close();await gate.close();oauth.close();throw e;}
  return {
    server,
    async close() {
      closing = true;
      await mutation;
      admin.close();previews.clear();
      await Promise.all([...slots.keys()].map(stop));
      await http.close();
      await gate.close();
      try{if (server.listening) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));}finally{oauth.close();}
    },
  };
}
