import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash,randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

const root=await fs.mkdtemp(join(tmpdir(),'cnb-oauth-test-'));
const issuer='https://mcp.example.test',otherIssuer='https://other.example.test';
const stable='https://chatgpt.com/connector_platform_oauth_redirect';
const cimd='https://chatgpt.com/oauth/client.json';
const legacyCallback='https://chatgpt.com/connector/oauth/fixture_abc';
const legacyCimd='https://chatgpt.com/oauth/fixture_abc/client.json';
const adminPassword='oauth-fixture-admin-'+ 'x'.repeat(40);
let gateway,origin,adminToken,clock=1700000000;
const fetched=[],launched=[];
const secrets=[];
const workerCode=[
  "import { createInterface } from 'node:readline';",
  "let initialized=false;for await(const line of createInterface({input:process.stdin})){",
  "const m=JSON.parse(line);if(m.method==='notifications/initialized'){initialized=true;continue;}let result;",
  "if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};",
  "else if(!initialized){console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'not initialized'}}));continue;}",
  "else if(m.method==='tools/list')result={tools:[{name:'who',inputSchema:{type:'object'}}]};",
  "else if(m.method==='tools/call')result={content:[{type:'text',text:process.env.CNB_TOKEN}]};",
  "console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));}",
].join('\n');
async function start(url=issuer+'/mcp'){
  gateway=await createGateway({root,keyHex:'ab'.repeat(32),adminPassword,publicUrl:url,oauthNow:()=>clock,
    fetchOAuthMetadata:async id=>{
      fetched.push(id);
      if(id===cimd)return {client_id:id,redirect_uris:[stable],token_endpoint_auth_method:'private_key_jwt',token_endpoint_auth_methods_supported:['none','private_key_jwt'],grant_types:['authorization_code','refresh_token'],response_types:['code']};
      if(id===legacyCimd)return {client_id:id,redirect_uris:[legacyCallback],token_endpoint_auth_method:'none'};
      return {client_id:id,redirect_uris:['https://evil.example/callback'],token_endpoint_auth_method:'none'};
    },
    launchHttp:env=>{
      assert(!env.GATEWAY_MASTER_KEY&&!env.GATEWAY_ADMIN_PASSWORD);
      launched.push({token:env.CNB_TOKEN,root:env.CNB_GIT_PERSISTENT_ROOT});
      return spawn(process.execPath,['--input-type=module','-e',workerCode],{env,detached:true,stdio:['pipe','pipe','ignore']});
    },
  });
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  origin='http://127.0.0.1:'+gateway.server.address().port;
  adminToken=await loginAdmin(origin,adminPassword);
}
async function stop(){await gateway.close();gateway=undefined;}
const request=(path,options={})=>fetch(origin+path,{redirect:'manual',...options});
const admin=(path,method='GET',data,token=adminToken)=>request(path,{method,headers:{Authorization:'Bearer '+token,...(data!==undefined?{'Content-Type':'application/json'}:{})},...(data!==undefined?{body:JSON.stringify(data)}:{})});
const form=(path,data,headers={})=>request(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(data)});
const register=async(method='none',redirect=stable)=>{
  const r=await request('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({redirect_uris:[redirect],token_endpoint_auth_method:method,grant_types:['authorization_code','refresh_token'],response_types:['code']})});
  if(r.status===201){const c=await r.json();if(c.client_secret)secrets.push(c.client_secret);return c;}
  return r;
};
const add=async name=>{
  const r=await admin('/api/connections','POST',{type:'http',name,cnbToken:'fixture-'+name,enabled:true});assert.equal(r.status,201);
  const a=await r.json();secrets.push(a.accessToken,'fixture-'+name);return a;
};
const pkce=()=>randomBytes(32).toString('base64url');
function query(client,redirect=stable,resource=issuer,extra={}){
  const verifier=pkce(),state=pkce();
  return {verifier,state,p:{client_id:client.client_id,redirect_uri:redirect,response_type:'code',resource,scope:'mcp',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',...extra}};
}
async function begin(client,redirect=stable,resource=issuer,extra={}){
  const q=query(client,redirect,resource,extra),r=await request('/oauth/authorize?'+new URLSearchParams(q.p));
  assert.equal(r.status,200,await r.clone().text());
  assert.equal(r.headers.get('referrer-policy'),'strict-origin');
  const html=await r.text(),flow=/name="flow" value="([^"]+)"/.exec(html)?.[1],cookie=r.headers.get('set-cookie');
  assert(flow&&cookie&&/HttpOnly/.test(cookie)&&/Secure/.test(cookie)&&/SameSite=Lax/.test(cookie));
  assert(html.includes('MCP 访问密钥')&&!html.includes('fixture-alpha')&&!html.includes('fixture-beta'));
  return {...q,client,redirect,resource,flow,cookie:cookie.split(';')[0]};
}
const submit=(f,key,decision='allow',headers={})=>form('/oauth/authorize',{flow:f.flow,decision,access_key:key},{Cookie:f.cookie,Origin:issuer,...headers});
function returned(r,f,expected){
  assert.equal(r.status,303);const u=new URL(r.headers.get('location'));
  assert.equal(u.origin+u.pathname,f.redirect);assert.equal(u.searchParams.get('state'),f.state);assert.equal(u.searchParams.get('iss'),issuer);
  assert(u.searchParams.has(expected));return u.searchParams.get(expected);
}
async function codeFor(client,key,redirect=stable,resource=issuer){
  const f=await begin(client,redirect,resource);
  const r=await submit(f,key),code=returned(r,f,'code');assert.match(code,/^oc_/);secrets.push(code);return {...f,code};
}
function clientAuth(client){
  if(client.token_endpoint_auth_method==='client_secret_basic')return {params:{},headers:{Authorization:'Basic '+Buffer.from(client.client_id+':'+client.client_secret).toString('base64')}};
  return {params:{client_id:client.client_id,...(client.client_secret?{client_secret:client.client_secret}:{})},headers:{}};
}
function exchange(f,overrides={}){
  const a=clientAuth(f.client);
  return form('/oauth/token',{...a.params,grant_type:'authorization_code',code:f.code,redirect_uri:f.redirect,code_verifier:f.verifier,resource:f.resource,...overrides},a.headers);
}
function refresh(client,token,resource=issuer,overrides={}){
  const a=clientAuth(client);
  return form('/oauth/token',{...a.params,grant_type:'refresh_token',refresh_token:token,resource,...overrides},a.headers);
}
async function tokens(r){
  assert.equal(r.status,200,await r.clone().text());const t=await r.json();
  assert.match(t.access_token,/^oa_/);assert.match(t.refresh_token,/^or_/);assert.equal(t.token_type,'Bearer');assert.equal(t.scope,'mcp');secrets.push(t.access_token,t.refresh_token);return t;
}
const rpc=(method,params={},id=1)=>({jsonrpc:'2.0',id,method,params});
const mcp=(token,session,msg,path='/',extra={})=>request(path,{method:'POST',headers:{...(token?{Authorization:'Bearer '+token}:{}),Accept:'application/json, text/event-stream','Content-Type':'application/json',...(session?{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-03-26'}:{}),...extra},body:JSON.stringify(msg)});
const init=rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'oauth-test',version:'1'}});
async function initialize(token,path='/'){
  const r=await mcp(token,null,init,path);assert.equal(r.status,200,await r.clone().text());
  const session=r.headers.get('mcp-session-id');assert(session);
  assert.equal((await mcp(token,session,{jsonrpc:'2.0',method:'notifications/initialized'},path)).status,202);return session;
}
try{
  await start();
  assert.equal((await request('/admin')).status,200);assert.equal((await request('/admin/admin.js')).status,200);
  const denied=await mcp(null,null,init);assert.equal(denied.status,401);
  assert.match(denied.headers.get('www-authenticate'),/resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource"/);
  assert.equal((await request('/?token=synthetic')).status,400);
  const pr=await(await request('/.well-known/oauth-protected-resource',{headers:{Host:'evil.example','X-Forwarded-Host':'evil.example'}})).json();
  assert.equal(pr.resource,issuer);assert.deepEqual(pr.authorization_servers,[issuer]);assert.deepEqual(pr.scopes_supported,['mcp']);
  const alias=await(await request('/.well-known/oauth-protected-resource/mcp')).json();assert.equal(alias.resource,issuer+'/mcp');
  const meta=await(await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(meta.issuer,issuer);assert.equal(meta.authorization_response_iss_parameter_supported,true);assert.equal(meta.client_id_metadata_document_supported,true);assert.deepEqual(meta.code_challenge_methods_supported,['S256']);
  assert.equal(meta.token_endpoint,issuer+'/oauth/token');
  const invalid=await register('none','https://evil.example/callback');assert.equal(invalid.status,400);
  const a=await add('alpha'),b=await add('beta');
  const c=await register();assert.match(c.client_id,/^cnb_/);assert.equal(c.token_endpoint_auth_method,'none');assert(!c.client_secret);
  const confidential=await register('client_secret_basic');assert(confidential.client_secret);
  const publicCimd={client_id:cimd,token_endpoint_auth_method:'none'};
  const legacy={client_id:legacyCimd,token_endpoint_auth_method:'none'};
  const untrusted={client_id:'https://evil.example/client.json'};
  const bogus=query(untrusted);
  assert.equal((await request('/oauth/authorize?'+new URLSearchParams(bogus.p))).status,400);assert.equal(fetched.length,0);
  const invalidCimd=query({client_id:'https://chatgpt.com/oauth/bad/client.json'});
  assert.equal((await request('/oauth/authorize?'+new URLSearchParams(invalidCimd.p))).status,400);
  const wrongRedirect=query(c,'https://evil.example/callback');
  const wr=await request('/oauth/authorize?'+new URLSearchParams(wrongRedirect.p));assert.equal(wr.status,400);assert(!wr.headers.has('location'));
  const plain=query(c,stable,issuer,{code_challenge_method:'plain'});
  const plainR=await request('/oauth/authorize?'+new URLSearchParams(plain.p));assert.equal(plainR.status,303);assert.equal(new URL(plainR.headers.get('location')).searchParams.get('iss'),issuer);assert.equal(new URL(plainR.headers.get('location')).searchParams.get('error'),'invalid_request');
  const canceled=await begin(c);
  assert.equal((await form('/oauth/authorize',{flow:canceled.flow,decision:'allow',access_key:a.accessToken},{Origin:issuer})).status,403);
  assert.equal((await submit(canceled,a.accessToken,'allow',{Origin:'https://evil.example'})).status,403);
  const nullOrigin=await submit(canceled,a.accessToken,'allow',{Origin:'null'});
  assert.equal(nullOrigin.status,403);assert.equal((await nullOrigin.json()).reason,'origin_mismatch');
  const missingCookie=await form('/oauth/authorize',{flow:canceled.flow,decision:'allow',access_key:a.accessToken},{Origin:issuer});
  assert.equal(missingCookie.status,403);assert.equal((await missingCookie.json()).reason,'missing_flow_cookie');
  assert.equal(returned(await submit(canceled,'','deny'),canceled,'error'),'access_denied');
  assert.equal((await submit(canceled,a.accessToken)).status,403);
  const f=await begin(c);
  assert.equal((await submit(f,adminPassword)).status,401);
  assert.equal((await submit(f,adminToken)).status,401);
  const code=returned(await submit(f,a.accessToken),f,'code');secrets.push(code);f.code=code;
  assert.equal((await exchange(f,{code_verifier:pkce()})).status,400);
  assert.equal((await exchange(f,{resource:issuer+'/mcp'})).status,400);
  assert.equal((await exchange(f,{redirect_uri:legacyCallback})).status,400);
  assert.equal((await exchange(f,{client_id:confidential.client_id})).status,401);
  const ta=await tokens(await exchange(f));
  const fb=await codeFor(publicCimd,b.accessToken);assert(fetched.includes(cimd));
  const tb=await tokens(await exchange(fb));
  const sa=await initialize(ta.access_token),sb=await initialize(tb.access_token);
  const la=await(await mcp(ta.access_token,sa,rpc('tools/list'))).json();assert.equal(la.result.tools[0].name,'who');
  assert.deepEqual(la.result.tools[0].securitySchemes,[{type:'oauth2',scopes:['mcp']}]);
  const ra=await(await mcp(ta.access_token,sa,rpc('tools/call',{name:'who'}))).json();
  const rb=await(await mcp(tb.access_token,sb,rpc('tools/call',{name:'who'}))).json();
  assert.equal(ra.result.content[0].text,'fixture-alpha');assert.equal(rb.result.content[0].text,'fixture-beta');
  assert.notEqual(launched[0].root,launched[1].root);
  assert.equal((await mcp(tb.access_token,sa,rpc('tools/list'))).status,404);
  const mp=await admin('/api/sessions/reclaim/preview','POST',{scope:'account',accountId:a.id,minIdleSeconds:0});
  assert.equal(mp.status,200);const preview=await mp.json();assert.equal(preview.eligible,1);
  const mr=await admin('/api/sessions/reclaim','POST',{previewId:preview.previewId});assert.equal(mr.status,200);assert.equal((await mr.json()).reclaimed,1);
  assert.equal((await mcp(ta.access_token,sa,rpc('tools/list'))).status,404);
  const recovered=await initialize(ta.access_token);
  assert.equal((await mcp(ta.access_token,recovered,rpc('tools/list'))).status,200);
  assert.equal((await mcp(tb.access_token,sb,rpc('tools/list'))).status,200);
  assert.equal(launched.length,2,'manual session reclaim does not revoke OAuth grants or recreate workers');
  assert.equal((await mcp(ta.access_token,null,init,'/mcp')).status,401,'root resource token must not be accepted by alias');
  assert.equal((await admin('/api/overview','GET',undefined,ta.access_token)).status,401);
  assert.equal((await mcp(adminToken,null,init)).status,401);
  const legacyDirect=await initialize(a.accessToken,'/mcp');assert(legacyDirect);
  const fl=await codeFor(legacy,a.accessToken,legacyCallback,issuer+'/mcp');assert(fetched.includes(legacyCimd));
  const tl=await tokens(await exchange(fl));assert(await initialize(tl.access_token,'/mcp'));
  assert.equal((await mcp(tl.access_token,null,init)).status,401);
  const fc=await codeFor(confidential,a.accessToken);
  const tc=await tokens(await exchange(fc));
  assert.equal((await exchange(fc)).status,400,'authorization code replay denied');
  assert.equal((await mcp(tc.access_token,null,init)).status,401,'code replay revoked grant');
  // All token material is hashed at rest. Check the closed database bytes.
  await stop();const db=await fs.readFile(join(root,'oauth-state.sqlite'));
  for(const value of secrets)assert(!db.includes(Buffer.from(value)),'raw credential leaked in OAuth store');
  await start();
  assert(await initialize(ta.access_token),'access survives gateway restart');
  const renewed=await tokens(await refresh(publicCimd,tb.refresh_token));
  assert.equal((await mcp(tb.access_token,null,init)).status,401);
  assert(await initialize(renewed.access_token));
  assert.equal((await refresh(publicCimd,tb.refresh_token)).status,400,'refresh replay denied');
  assert.equal((await mcp(renewed.access_token,null,init)).status,401,'refresh replay revoked grant family');
  // Expiry, per-person revoke, disable/re-enable, and endpoint migration.
  clock+=3601;
  assert.equal((await mcp(ta.access_token,null,init)).status,401);
  const newA=await tokens(await refresh(c,ta.refresh_token));
  assert(await initialize(newA.access_token));
  const newB=await tokens(await exchange(await codeFor(publicCimd,b.accessToken)));
  assert.equal((await admin('/api/connections/'+a.id,'PATCH',{enabled:false})).status,200);
  assert.equal((await mcp(newA.access_token,null,init)).status,401);
  assert.equal((await refresh(c,newA.refresh_token)).status,400);
  assert.equal((await admin('/api/connections/'+a.id,'PATCH',{enabled:true})).status,200);
  assert.equal((await mcp(newA.access_token,null,init)).status,401);
  assert(await initialize(a.accessToken),'legacy static key still works when re-enabled');
  const newA2=await tokens(await exchange(await codeFor(c,a.accessToken)));
  const existing=await initialize(newA2.access_token);
  const rotation=await admin('/api/connections/'+a.id+'/rotate-cnb-token','POST',{cnbToken:'fixture-replacement',confirmSameAccount:true});
  assert.equal(rotation.status,200);
  const response=await mcp(newA2.access_token,existing,rpc('tools/call',{name:'who'}));
  assert.equal((await response.json()).result.content[0].text,'fixture-replacement');
  const rotated=await(await admin('/api/connections/'+a.id+'/rotate-access','POST')).json();
  assert(rotated.accessToken!==a.accessToken);
  assert.equal((await mcp(newA2.access_token,null,init)).status,401);
  assert.equal((await refresh(c,newA2.refresh_token)).status,400);
  assert(await initialize(newB.access_token),'other person unaffected');
  assert(await initialize(rotated.accessToken));
  const revoke=await form('/oauth/revoke',{client_id:publicCimd.client_id,token:newB.refresh_token});assert.equal(revoke.status,200);
  assert.equal((await mcp(newB.access_token,null,init)).status,401);
  const fresh=await tokens(await exchange(await codeFor(c,rotated.accessToken)));
  assert.equal((await admin('/api/settings/public-url','PATCH',{publicMcpUrl:otherIssuer})).status,200);
  assert.equal((await mcp(fresh.access_token,null,init)).status,401);
  assert.equal((await admin('/api/settings/public-url','PATCH',{publicMcpUrl:issuer})).status,200);
  assert.equal((await mcp(fresh.access_token,null,init)).status,401,'old audience grants must not revive');
  const resetClient=await register();
  const sameIssuer=await tokens(await exchange(await codeFor(resetClient,rotated.accessToken)));
  assert.equal((await admin('/api/settings/public-url','PATCH',{publicMcpUrl:null})).status,200);
  assert.equal((await request('/.well-known/oauth-protected-resource')).status,200);
  assert(await initialize(sameIssuer.access_token),'reset to unchanged deployment origin must retain OAuth grants');
  assert(await initialize(rotated.accessToken),'direct clients remain compatible');
  console.log('PASS: root/legacy paths, OAuth discovery/issuer, DCR/CIMD, exact callbacks, PKCE, CSRF, two CNB identities, hashed durable grants, refresh replay/expiry, revocation and domain changes');
}finally{await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
