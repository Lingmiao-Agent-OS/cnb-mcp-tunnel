import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';

// Narrow first-party OAuth authorization-code adapter for ChatGPT MCP.
// No arbitrary IdP, redirect or client metadata URLs are accepted.
// The gateway's existing per-connection secret is the user authentication
// credential; OAuth tokens never contain or expose the upstream CNB token.
const SCOPE='mcp', ACCESS_SECONDS=3600, REFRESH_SECONDS=30*24*3600;
const FLOW_SECONDS=600, CODE_SECONDS=300;
const STABLE_CLIENT='https://chatgpt.com/oauth/client.json';
const STABLE_REDIRECT='https://chatgpt.com/connector_platform_oauth_redirect';
const CALLBACK=/^https:\/\/chatgpt\.com\/connector\/oauth\/([A-Za-z0-9_-]{1,180})$/;
const CIMD=/^https:\/\/chatgpt\.com\/oauth\/([A-Za-z0-9_-]{1,180})\/client\.json$/;
const GEMINI_REDIRECT=/^https:\/\/oauth-redirect(?:-(?:sandbox|test))?\.googleusercontent\.com\/[ra](?:\/[A-Za-z0-9._~%-]{1,256}){1,4}$/;
const VERTEX_REDIRECT='https://vertexaisearch.cloud.google.com/oauth-redirect';
const ALLOWED_SCOPES=new Set([SCOPE,'offline_access']);
const CLIENT_METHODS=['none','client_secret_basic','client_secret_post'];
const random=()=>randomBytes(32).toString('base64url');
const digest=value=>createHash('sha256').update(value).digest('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const epoch=()=>Math.floor(Date.now()/1000);
const opaque=(value,prefix)=>typeof value==='string'&&value.startsWith(prefix)&&/^[A-Za-z0-9_-]{43}$/.test(value.slice(prefix.length));
const oauthError=(error,status=400)=>Object.assign(new Error(error),{oauthError:error,status});
const fail=(error,status)=>{throw oauthError(error,status);};
const isObject=x=>x&&typeof x==='object'&&!Array.isArray(x);
const escapeHtml=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isGeminiRedirect=value=>typeof value==='string'&&!value.includes('..')&&(GEMINI_REDIRECT.test(value)||value===VERTEX_REDIRECT);
const allowedRedirect=value=>typeof value==='string'&&(value===STABLE_REDIRECT||CALLBACK.test(value)||isGeminiRedirect(value));
const cimdRedirect=id=>id===STABLE_CLIENT?STABLE_REDIRECT:(CIMD.test(id||'')?'https://chatgpt.com/connector/oauth/'+CIMD.exec(id)[1]:null);
const cookieName=id=>'__Secure-cnb_oauth_'+id;
const cookie=(id,value,age)=>cookieName(id)+'='+value+'; Path=/oauth/authorize; Max-Age='+age+'; Secure; HttpOnly; SameSite=Lax';
function cookieValue(header,name){
  if(typeof header!=='string')return null;
  const matches=header.split(';').map(v=>v.trim()).filter(v=>v.startsWith(name+'='));
  return matches.length===1?matches[0].slice(name.length+1):null;
}
function normalizedResource(value,issuer){
  if(!issuer||typeof value!=='string')return null;
  if(value===issuer||value===issuer+'/')return issuer;
  if(value===issuer+'/mcp')return value;
  return null;
}
function scopeValid(value){
  if(value===undefined||value==='')return true;
  if(typeof value!=='string')return false;
  const items=value.trim().split(/\s+/).filter(Boolean);
  return items.length>0&&items.every(s=>ALLOWED_SCOPES.has(s));
}
function send(res,status,body,headers={}){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Pragma':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',...headers});
  res.end(JSON.stringify(body));
}
function redirect(res,flow,params,extra={}){
  const url=new URL(flow.redirect);
  for(const [k,v] of Object.entries({...params,state:flow.state,iss:flow.issuer}))url.searchParams.set(k,v);
  res.writeHead(303,{'Location':url.href,'Cache-Control':'no-store','Referrer-Policy':'no-referrer',...extra});
  res.end();
}
async function readLimited(stream,limit=65536){
  const chunks=[];let size=0;
  for await(const chunk of stream){size+=chunk.length;if(size>limit)fail('invalid_request',413);chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks).toString('utf8');
}
async function body(req,kind){
  const type=(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
  if(type!==kind)fail('invalid_request',415);
  const raw=await readLimited(req);
  if(kind==='application/json'){
    let value;try{value=JSON.parse(raw);}catch{fail('invalid_request');}
    if(!isObject(value))fail('invalid_request');return value;
  }
  return params(new URLSearchParams(raw));
}
function params(search){
  const out=Object.create(null);
  for(const [key,value] of search){
    if(Object.hasOwn(out,key)||key.length>100||value.length>4096)fail('invalid_request');
    out[key]=value;
  }
  return out;
}
async function fetchChatGptMetadata(id){
  // Caller permits only the documented ChatGPT host and exact metadata paths.
  // No redirect following, bounded response size and timeout; no credentials.
  const response=await fetch(id,{redirect:'error',signal:AbortSignal.timeout(5000),headers:{Accept:'application/json'}});
  if(!response.ok||!response.body)fail('invalid_client');
  const reader=response.body.getReader();let size=0;const chunks=[];
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      size+=value.length;if(size>65536)fail('invalid_client');chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }finally{await reader.cancel().catch(()=>{});}
}

export function createChatGptOAuth({root,getIssuer,getAccount,authenticateKey,fetchMetadata=fetchChatGptMetadata,now=epoch}){
  const path=join(root,'oauth-state.sqlite');
  const db=new DatabaseSync(path);
  chmodSync(path,0o600);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;');
  db.exec([
    'CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), issuer TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, method TEXT NOT NULL, secret_hash TEXT, redirects TEXT NOT NULL, issued INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS codes (digest TEXT PRIMARY KEY, client TEXT NOT NULL, redirect TEXT NOT NULL, challenge TEXT NOT NULL, resource TEXT NOT NULL, account TEXT NOT NULL, revision TEXT NOT NULL, expires INTEGER NOT NULL, used_family TEXT)',
    'CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, client TEXT NOT NULL, resource TEXT NOT NULL, account TEXT NOT NULL, revision TEXT NOT NULL, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS access_tokens (digest TEXT PRIMARY KEY, family TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS refresh_tokens (digest TEXT PRIMARY KEY, family TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE, used INTEGER NOT NULL DEFAULT 0)',
    'CREATE INDEX IF NOT EXISTS access_family ON access_tokens(family)',
    'CREATE INDEX IF NOT EXISTS refresh_family ON refresh_tokens(family)',
    'CREATE INDEX IF NOT EXISTS grants_account ON grants(account)',
  ].join(';')+';');
  const flows=new Map(),metadataCache=new Map(),metadataPending=new Map(),rates=new Map();
  let issuer=db.prepare('SELECT issuer FROM config WHERE id=1').get()?.issuer??null,closed=false;
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  const get=(sql,...args)=>db.prepare(sql).get(...args);
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const out=fn();db.exec('COMMIT');return out;}
    catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}
  }
  function synchronize(){
    const next=getIssuer()||'';
    if(next===issuer)return;
    transaction(()=>{
      run('DELETE FROM codes');run('DELETE FROM grants');run('DELETE FROM clients');
      run('INSERT INTO config(id,issuer) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET issuer=excluded.issuer',next);
    });
    issuer=next;flows.clear();metadataCache.clear();
  }
  synchronize();
  function currentAccount(id,revision){
    const account=getAccount(id);
    return account&&account.enabled&&account.type==='http'&&account.authRevision===revision?account:null;
  }
  function prune(){
    const t=now();
    for(const [id,f] of flows)if(f.expires<=t)flows.delete(id);
    for(const [id,m] of metadataCache)if(m.expires<=t)metadataCache.delete(id);
    for(const [id,r] of rates)if(r.end<=t)rates.delete(id);
    run('DELETE FROM codes WHERE expires<=?',t);
    run('DELETE FROM grants WHERE expires<=?',t);
    run('DELETE FROM access_tokens WHERE expires<=?',t);
  }
  function rate(name,limit){
    const t=now(),old=rates.get(name);
    const entry=old&&old.end>t?old:{count:0,end:t+60};
    entry.count++;rates.set(name,entry);
    if(entry.count>limit)fail('temporarily_unavailable',429);
  }
  function storedClient(id){
    if(!opaque(id,'cnb_'))return null;
    const item=get('SELECT * FROM clients WHERE id=?',id);
    return item?{id:item.id,method:item.method,secretHash:item.secret_hash,redirects:JSON.parse(item.redirects)}:null;
  }
  async function authorizationClient(id){
    const expected=cimdRedirect(id);
    if(!expected)return storedClient(id);
    const cached=metadataCache.get(id);
    if(cached&&cached.expires>now())return cached.client;
    if(metadataPending.has(id))return metadataPending.get(id);
    if(metadataPending.size>=8)fail('temporarily_unavailable',503);
    rate('metadata',24);
    const pending=(async()=>{
      try{
        const m=await fetchMetadata(id);
        const methods=Array.isArray(m?.token_endpoint_auth_methods_supported)?m.token_endpoint_auth_methods_supported:[m?.token_endpoint_auth_method];
        if(!isObject(m)||m.client_id!==id||!Array.isArray(m.redirect_uris)||m.redirect_uris.length!==1||m.redirect_uris[0]!==expected||!methods.includes('none')||
          (m.response_types!==undefined&&(!Array.isArray(m.response_types)||!m.response_types.includes('code')))||
          (m.grant_types!==undefined&&(!Array.isArray(m.grant_types)||!m.grant_types.includes('authorization_code'))))fail('invalid_client');
        const client={id,method:'none',redirects:[expected]};
        if(metadataCache.size>=128)metadataCache.delete(metadataCache.keys().next().value);
        if(!closed)metadataCache.set(id,{client,expires:now()+300});
        return client;
      }catch(e){if(e.oauthError)throw e;fail('invalid_client');}
    })();
    metadataPending.set(id,pending);
    try{return await pending;}finally{metadataPending.delete(id);}
  }
  function tokenClient(req,p){
    let id=p.client_id,secret=p.client_secret;
    const header=req.headers.authorization;
    let usedBasic=false;
    if(header!==undefined){
      if(typeof header!=='string'||!/^Basic [A-Za-z0-9+/]+={0,2}$/i.test(header)||id!==undefined||secret!==undefined)fail('invalid_client',401);
      const decoded=Buffer.from(header.slice(6),'base64').toString('utf8'),i=decoded.indexOf(':');
      if(i<=0)fail('invalid_client',401);
      id=decoded.slice(0,i);secret=decoded.slice(i+1);usedBasic=true;
    }
    if(p.client_assertion!==undefined||p.client_assertion_type!==undefined)fail('invalid_client',401);
    // CIMD identity was validated when authorizing the code. Token redemption
    // must also match the exact client bound into that code/refresh grant.
    const client=cimdRedirect(id)?{id,method:'none'}:storedClient(id);
    if(!client)fail('invalid_client',401);
    if(client.method==='none'){
      if(secret!==undefined||usedBasic)fail('invalid_client',401);
    }else{
      if((client.method==='client_secret_basic')!==usedBasic||!opaque(secret,'cs_')||!equal(digest(secret),client.secretHash))fail('invalid_client',401);
    }
    return client;
  }
  function metadata(path){
    synchronize();if(!issuer)return null;
    if(path==='/.well-known/oauth-authorization-server')return {
      issuer,authorization_endpoint:issuer+'/oauth/authorize',token_endpoint:issuer+'/oauth/token',registration_endpoint:issuer+'/oauth/register',revocation_endpoint:issuer+'/oauth/revoke',
      response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],token_endpoint_auth_methods_supported:CLIENT_METHODS,
      revocation_endpoint_auth_methods_supported:CLIENT_METHODS,code_challenge_methods_supported:['S256'],scopes_supported:[SCOPE],
      client_id_metadata_document_supported:true,authorization_response_iss_parameter_supported:true,
    };
    return {resource:issuer+(path.endsWith('/mcp')?'/mcp':''),authorization_servers:[issuer],scopes_supported:[SCOPE],bearer_methods_supported:['header'],resource_name:'CNB MCP Gateway'};
  }
  function challenge(path,invalid=false){
    synchronize();
    if(!issuer)return 'Bearer';
    return 'Bearer '+(invalid?'error="invalid_token", ':'')+'resource_metadata="'+issuer+'/.well-known/oauth-protected-resource'+(path==='/mcp'?'/mcp':'')+'", scope="'+SCOPE+'"';
  }
  function verify(token,path){
    if(closed||!opaque(token,'oa_'))return null;
    synchronize();if(!issuer)return null;
    const g=get('SELECT g.*, a.expires AS access_expires FROM access_tokens a JOIN grants g ON a.family=g.id WHERE a.digest=?',digest(token));
    if(!g||g.access_expires<=now()||g.expires<=now()||g.resource!==(issuer+(path==='/mcp'?'/mcp':'')))return null;
    const account=currentAccount(g.account,g.revision);
    return account?{...account,oauthFamily:g.id}:null;
  }
  function grantTokens(family,resource,expires){
    if(get('SELECT count(*) AS n FROM refresh_tokens WHERE family=?',family).n>=4096)fail('temporarily_unavailable',503);
    const access='oa_'+random(),refresh='or_'+random();
    const seconds=Math.min(ACCESS_SECONDS,expires-now());
    if(seconds<1)fail('invalid_grant');
    run('INSERT INTO access_tokens(digest,family,expires) VALUES(?,?,?)',digest(access),family,now()+seconds);
    run('INSERT INTO refresh_tokens(digest,family,used) VALUES(?,?,0)',digest(refresh),family);
    return {access_token:access,token_type:'Bearer',expires_in:seconds,refresh_token:refresh,scope:SCOPE};
  }
  function register(p){
    if(!Array.isArray(p.redirect_uris)||p.redirect_uris.length<1||p.redirect_uris.length>16||!p.redirect_uris.every(allowedRedirect)||new Set(p.redirect_uris).size!==p.redirect_uris.length)fail('invalid_redirect_uri');
    const method=p.token_endpoint_auth_method||'none';
    if(!CLIENT_METHODS.includes(method)||!scopeValid(p.scope)||
      (p.response_types!==undefined&&(!Array.isArray(p.response_types)||p.response_types.length!==1||p.response_types[0]!=='code'))||
      (p.grant_types!==undefined&&(!Array.isArray(p.grant_types)||!p.grant_types.includes('authorization_code')||!p.grant_types.every(g=>['authorization_code','refresh_token'].includes(g)))))fail('invalid_client_metadata');
    // No URI supplied by a dynamically registered client is ever fetched.
    if(get('SELECT count(*) AS n FROM clients').n>=1024)fail('temporarily_unavailable',503);
    const id='cnb_'+random(),secret=method==='none'?null:'cs_'+random(),t=now();
    run('INSERT INTO clients(id,method,secret_hash,redirects,issued) VALUES(?,?,?,?,?)',id,method,secret?digest(secret):null,JSON.stringify(p.redirect_uris),t);
    return {client_id:id,client_id_issued_at:t,...(secret?{client_secret:secret,client_secret_expires_at:0}:{}),redirect_uris:p.redirect_uris,client_name:p.redirect_uris.every(isGeminiRedirect)?'Gemini':'ChatGPT',token_endpoint_auth_method:method,grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:SCOPE};
  }
  function page(res,id,flow,message='',status=200,initialCookie=null){
    // A native HTML form POST under no-referrer serializes Origin as null
    // (Fetch standard). strict-origin retains the same HTTPS Origin without
    // exposing authorization query parameters in Referer. OAuth callbacks
    // still use no-referrer. Never weaken the Origin or flow-cookie checks.
    const clientLabel=isGeminiRedirect(flow.redirect)?'Gemini':'ChatGPT';
    const headers={'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Pragma':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'strict-origin','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://gemini.google.com https://*.google.com https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com https://oauth-redirect-test.googleusercontent.com https://vertexaisearch.cloud.google.com; frame-ancestors 'none'; base-uri 'none'"};
    if(initialCookie)headers['Set-Cookie']=initialCookie;
    res.writeHead(status,headers);
    res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CNB MCP 授权</title><style>'+
    '*{box-sizing:border-box}body{margin:0;background:#f4f7fa;color:#172536;font:14px/1.65 system-ui,-apple-system,sans-serif;min-height:100vh;display:grid;place-items:center;padding:20px}main{max-width:440px;width:100%;background:white;border:1px solid #dfe6ee;border-radius:18px;padding:30px;box-shadow:0 16px 45px #1725360e}h1{font-size:23px;margin:0 0 8px}p{margin:10px 0;color:#536478;overflow-wrap:anywhere}label{display:block;font-weight:600;margin:20px 0 8px}input{width:100%;height:45px;padding:10px;border:1px solid #cbd6e2;border-radius:8px;font:inherit}button{border:1px solid #dfe6ee;border-radius:8px;padding:11px 16px;font:inherit;cursor:pointer;background:white;color:#43556a}button.primary{background:#087e77;border-color:#087e77;color:white;font-weight:650;flex:1}.actions{display:flex;gap:10px;margin-top:20px}.note{background:#f0f7f5;border-radius:10px;padding:12px;margin:16px 0;font-size:13px}.err{background:#fff0eb;color:#9f3f2e;padding:10px;border-radius:8px}small{display:block;color:#667589;margin-top:16px}button:focus-visible,input:focus-visible{outline:2px solid #087e77;outline-offset:3px}</style></head><body><main><h1>CNB MCP 授权</h1><p>授权 '+clientLabel+' 使用你的独立 CNB 接入。</p><div class="note"><strong>服务地址</strong><br>'+escapeHtml(flow.resource)+'<br>权限：使用此接入对应的 CNB 工具</div>'+
    (message?'<p class="err" role="alert">'+escapeHtml(message)+'</p>':'')+
    '<form method="post" action="/oauth/authorize" novalidate><input type="hidden" name="flow" value="'+escapeHtml(id)+'"><label for="access-key">MCP 访问密钥</label><input id="access-key" type="password" name="access_key" autocomplete="off" maxlength="43" placeholder="请输入管理员分配的访问密钥"><div class="actions"><button type="submit" name="decision" value="deny">取消</button><button class="primary" type="submit" name="decision" value="allow">确认授权</button></div></form><small>不需要管理员账号或原始 CNB Token。密钥不会发送给 '+clientLabel+'；'+clientLabel+' 只接收本次授权的 OAuth 令牌。</small></main></body></html>');
  }
  function authorizationFailure(req,res,status,reason){
    const messages={
      origin_mismatch:'授权请求来源校验失败。请返回客户端（ChatGPT / Gemini）重新连接；若仍失败，请管理员检查反向代理是否覆盖了授权页的 Referrer-Policy 或 Origin 请求头。',
      invalid_flow:'授权流程无效或已过期。请返回客户端（ChatGPT / Gemini）重新发起连接。',
      missing_flow_cookie:'授权会话未能验证。请允许当前站点的 Cookie，并返回客户端（ChatGPT / Gemini）重新发起连接。',
      invalid_form:'授权表单请求不完整。请返回客户端（ChatGPT / Gemini）重新发起连接。',
    };
    const description=messages[reason]||messages.invalid_form;
    if(!String(req.headers.accept||'').includes('text/html')){
      return send(res,status,{error:'invalid_request',error_description:description,reason});
    }
    // Human-facing failure page; no echoed credentials, headers, callback,
    // state, flow ID or request URL. Do not redirect unverified requests.
    res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Pragma':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"});
    res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CNB MCP 授权未完成</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7fa;color:#172536;font:14px/1.7 system-ui,sans-serif;padding:20px;box-sizing:border-box}main{width:100%;max-width:440px;box-sizing:border-box;padding:28px;background:white;border:1px solid #dfe6ee;border-radius:16px}h1{font-size:22px;margin:0 0 12px}p{color:#536478}code{font-size:12px;color:#657789}</style></head><body><main><h1>CNB MCP 授权未完成</h1><p role="alert">'+escapeHtml(description)+'</p><p>错误标识：<code>'+escapeHtml(reason)+'</code></p></main></body></html>');
  }
  function exchange(req,p){
    const client=tokenClient(req,p),t=now();
    if(!scopeValid(p.scope))fail('invalid_scope');
    prune();
    if(p.grant_type==='authorization_code'){
      if(!opaque(p.code,'oc_')||typeof p.code_verifier!=='string'||!/^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier))fail('invalid_grant');
      const resource=p.resource===undefined?null:normalizedResource(p.resource,issuer);
      if(p.resource!==undefined&&!resource)fail('invalid_target');
      const outcome=transaction(()=>{
        const c=get('SELECT * FROM codes WHERE digest=?',digest(p.code));
        if(!c||c.expires<=t||c.client!==client.id||c.redirect!==p.redirect_uri||(resource!==null&&c.resource!==resource)||
          !equal(createHash('sha256').update(p.code_verifier).digest('base64url'),c.challenge)||!currentAccount(c.account,c.revision))return null;
        if(c.used_family){run('DELETE FROM grants WHERE id=?',c.used_family);return null;}
        if(get('SELECT count(*) AS n FROM grants').n>=4096)fail('temporarily_unavailable',503);
        const family='og_'+random(),expires=t+REFRESH_SECONDS;
        run('INSERT INTO grants(id,client,resource,account,revision,expires) VALUES(?,?,?,?,?,?)',family,c.client,c.resource,c.account,c.revision,expires);
        run('UPDATE codes SET used_family=? WHERE digest=?',family,digest(p.code));
        return grantTokens(family,c.resource,expires);
      });
      if(!outcome)fail('invalid_grant');return outcome;
    }
    if(p.grant_type==='refresh_token'){
      if(!opaque(p.refresh_token,'or_'))fail('invalid_grant');
      const outcome=transaction(()=>{
        const g=get('SELECT g.*, r.used FROM refresh_tokens r JOIN grants g ON r.family=g.id WHERE r.digest=?',digest(p.refresh_token));
        if(!g||g.expires<=t||g.client!==client.id||!currentAccount(g.account,g.revision))return null;
        // An omitted refresh resource cannot broaden the original audience.
        if(p.resource!==undefined&&normalizedResource(p.resource,issuer)!==g.resource)return null;
        if(!normalizedResource(g.resource,issuer))return null;
        if(g.used){run('DELETE FROM grants WHERE id=?',g.id);return null;}
        run('UPDATE refresh_tokens SET used=1 WHERE digest=?',digest(p.refresh_token));
        // Retire the previous access token when rotating the refresh token.
        // Clients can re-initialize the MCP session if a concurrent call expires.
        run('DELETE FROM access_tokens WHERE family=?',g.id);
        return grantTokens(g.id,g.resource,g.expires);
      });
      if(!outcome)fail('invalid_grant');return outcome;
    }
    fail('unsupported_grant_type');
  }
  function revoke(req,p){
    const client=tokenClient(req,p);
    if(opaque(p.token,'oa_')||opaque(p.token,'or_')){
      const table=p.token.startsWith('oa_')?'access_tokens':'refresh_tokens';
      const family=get('SELECT g.id FROM '+table+' t JOIN grants g ON t.family=g.id WHERE t.digest=? AND g.client=?',digest(p.token),client.id);
      if(family)run('DELETE FROM grants WHERE id=?',family.id);
    }
    return {};
  }
  const paths=new Set(['/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp','/.well-known/oauth-authorization-server','/oauth/register','/oauth/authorize','/oauth/token','/oauth/revoke']);
  return {
    matches:path=>paths.has(path),
    challenge,verify,
    sync:synchronize,
    revokeAccount(id){transaction(()=>{run('DELETE FROM codes WHERE account=?',id);run('DELETE FROM grants WHERE account=?',id);});},
    async handle(req,res,url){
      try{
        if(closed)fail('temporarily_unavailable',503);
        synchronize();if(!issuer)return send(res,503,{error:'oauth_not_configured',error_description:'No trusted HTTPS public origin is configured for this deployment'});
        const path=url.pathname;
        if(path.startsWith('/.well-known/')){
          if(req.method!=='GET')return send(res,405,{error:'invalid_request'},{Allow:'GET'});
          return send(res,200,metadata(path));
        }
        if(path==='/oauth/authorize'&&req.method==='GET'){
          rate('authorize-get',120);prune();
          const p=params(url.searchParams),requestedIssuer=issuer,client=await authorizationClient(p.client_id);
          synchronize();
          if(!issuer||issuer!==requestedIssuer||!client||!allowedRedirect(p.redirect_uri)||!client.redirects.includes(p.redirect_uri))fail('invalid_request');
          const f={issuer,client:client.id,redirect:p.redirect_uri,state:p.state||'',resource:p.resource===undefined?issuer:normalizedResource(p.resource,issuer),challenge:p.code_challenge,expires:now()+FLOW_SECONDS,attempts:0};
          if(typeof p.state!=='string'||!p.state||p.state.length>4096)fail('invalid_request');
          if(p.response_type!=='code')return redirect(res,f,{error:'unsupported_response_type'});
          if(!f.resource)return redirect(res,f,{error:'invalid_target'});
          if(!scopeValid(p.scope))return redirect(res,f,{error:'invalid_scope'});
          if(p.code_challenge_method!=='S256'||!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge||''))return redirect(res,f,{error:'invalid_request'});
          if(flows.size>=256)fail('temporarily_unavailable',503);
          const id=random(),proof=random();f.proofHash=digest(proof);flows.set(id,f);
          return page(res,id,f,'',200,cookie(id,proof,FLOW_SECONDS));
        }
        if(req.method!=='POST')return send(res,405,{error:'invalid_request'},{Allow:path==='/oauth/authorize'?'GET, POST':'POST'});
        if(path!=='/oauth/authorize'&&url.search)fail('invalid_request');
        if(path==='/oauth/authorize'){
          rate('authorize-post',120);
          if(req.headers.origin!==undefined&&req.headers.origin!==issuer)return authorizationFailure(req,res,403,'origin_mismatch');
          const p=await body(req,'application/x-www-form-urlencoded');synchronize();
          const id=p.flow;
          if(!/^[A-Za-z0-9_-]{43}$/.test(id||''))return authorizationFailure(req,res,400,'invalid_form');
          const f=flows.get(id),proof=cookieValue(req.headers.cookie,cookieName(id));
          if(!f||f.expires<=now()||f.issuer!==issuer)return authorizationFailure(req,res,403,'invalid_flow');
          if(!proof||!equal(digest(proof),f.proofHash))return authorizationFailure(req,res,403,'missing_flow_cookie');
          const end=()=>{flows.delete(id);return {'Set-Cookie':cookie(id,'',0)};};
          if(p.decision==='deny')return redirect(res,f,{error:'access_denied'},end());
          if(p.decision!=='allow')return authorizationFailure(req,res,400,'invalid_form');
          f.attempts++;
          const account=authenticateKey(p.access_key);
          if(!account){
            if(f.attempts>=5){return redirect(res,f,{error:'access_denied'},end());}
            return page(res,id,f,'访问密钥无效或接入已停用，请检查后重试。',401);
          }
          const code='oc_'+random();prune();
          if(get('SELECT count(*) AS n FROM codes').n>=2048)fail('temporarily_unavailable',503);
          run('INSERT INTO codes(digest,client,redirect,challenge,resource,account,revision,expires,used_family) VALUES(?,?,?,?,?,?,?,?,NULL)',digest(code),f.client,f.redirect,f.challenge,f.resource,account.id,account.authRevision,now()+CODE_SECONDS);
          return redirect(res,f,{code},end());
        }
        if(path==='/oauth/register'){
          rate('register',32);const p=await body(req,'application/json');synchronize();if(!issuer)fail('temporarily_unavailable',503);
          return send(res,201,register(p));
        }
        rate('token',360);const p=await body(req,'application/x-www-form-urlencoded');synchronize();if(!issuer)fail('temporarily_unavailable',503);
        if(path==='/oauth/token')return send(res,200,exchange(req,p));
        if(path==='/oauth/revoke')return send(res,200,revoke(req,p));
        return send(res,404,{error:'not_found'});
      }catch(e){
        if(res.headersSent)return res.end();
        return send(res,e.status||500,{error:e.oauthError||'server_error'},e.status===401&&e.oauthError==='invalid_client'?{'WWW-Authenticate':'Basic realm="CNB MCP OAuth"'}:{});
      }
    },
    close(){closed=true;flows.clear();metadataCache.clear();db.close();}
  };
}
