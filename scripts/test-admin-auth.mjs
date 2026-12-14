import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createGateway } from './gateway.mjs';
import { createAdminAuth } from './admin-auth.mjs';
import { publicMcpUrl } from './public-mcp-url.mjs';
const root=await fs.mkdtemp(join(tmpdir(),'gateway-auth-'));
const old='legacy-admin-'+ 'x'.repeat(40), next='updated-admin-'+ 'y'.repeat(40);
let gateway,origin;
const start=async options=>{
  gateway=await createGateway({root,keyHex:'17'.repeat(32),publicUrl:'https://mcp.example.test/mcp',...options});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  origin='http://127.0.0.1:'+gateway.server.address().port;
};
const api=(path,method='GET',body,token)=>fetch(origin+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
const login=(password,username='admin')=>api('/api/admin/login','POST',{username,password});
try{
  for(const value of ['http://example.test/mcp','https://x:y@example.test/mcp','https://example.test/mcp?secret=x','https://example.test/admin','https://example.test/mcp#x'])assert.throws(()=>publicMcpUrl(value));
  await start({adminToken:old});
  assert.equal((await api('/api/overview','GET',undefined,old)).status,401,'legacy raw token is no longer an admin bearer');
  assert.equal((await login(old,'other')).status,401);
  assert.equal((await login('wrong-password-123456')).status,401);
  for(const route of ['/admin','/admin/']){
    const page=await api(route);assert.equal(page.status,200);
    const markup=await page.text(),csp=page.headers.get('content-security-policy');
    const embedded=markup.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert(embedded&&embedded.includes('adminReady'));
    assert(!/<script\b[^>]*\bsrc=/i.test(markup));
    const hash=createHash('sha256').update(embedded,'utf8').digest('base64');
    assert(csp.includes("script-src 'sha256-"+hash+"'"));
    assert(csp.includes("form-action 'none'")&&!/script-src[^;]*unsafe-inline/.test(csp));
    assert.equal(page.headers.get('cache-control'),'no-store');
  }
  assert.equal((await api('/')).status,401);
  for(const route of ['/admin.js','/admin/admin.js']){
    const script=await api(route);assert.equal(script.status,200);assert.match(script.headers.get('content-type'),/javascript/);
  }
  console.log('PASS: admin HTML embeds exact CSP-hashed JavaScript, root remains MCP, legacy script routes work');
  const first=await login(old);assert.equal(first.status,200);const a=(await first.json()).sessionToken;
  const b=(await(await login(old)).json()).sessionToken;assert.notEqual(a,b);
  assert.match(a,/^adm_/);
  const overview=await(await api('/api/overview','GET',undefined,a)).json();
  assert.equal(overview.publicMcpUrl,'https://mcp.example.test');
  const added=await api('/api/connections','POST',{type:'http',name:'fixture',enabled:true,cnbToken:'fixture-cnb'},a);
  assert.equal(added.status,201);const entry=await added.json();
  assert.equal((await api('/api/overview','GET',undefined,entry.accessToken)).status,401);
  assert.equal((await api('/mcp','POST',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},a)).status,401);
  assert.equal((await api('/api/admin/password','POST',{currentPassword:'wrong-password-123456',newPassword:next},a)).status,401);
  assert.equal((await api('/api/admin/password','POST',{currentPassword:old,newPassword:'short'},a)).status,400);
  assert.equal((await api('/api/admin/password','POST',{currentPassword:old,newPassword:next},a)).status,200);
  for(const session of [a,b])assert.equal((await api('/api/overview','GET',undefined,session)).status,401);
  assert.equal((await login(old)).status,401);
  const c=(await(await login(next)).json()).sessionToken;
  const d=(await(await login(next)).json()).sessionToken;
  assert.equal((await api('/api/admin/logout','POST',undefined,c)).status,200);
  assert.equal((await api('/api/overview','GET',undefined,c)).status,401);
  assert.equal((await api('/api/overview','GET',undefined,d)).status,200);
  const authFile=await fs.readFile(join(root,'admin-auth.json'),'utf8');
  assert(!authFile.includes(old)&&!authFile.includes(next)&&!authFile.includes(d));
  assert.equal(JSON.parse(authFile).algorithm,'scrypt');
  await gateway.close();gateway=undefined;
  await start({adminToken:old}); // Old environment must not restore the password.
  assert.equal((await api('/api/overview','GET',undefined,d)).status,401);
  assert.equal((await login(old)).status,401);
  const e=(await(await login(next)).json()).sessionToken;
  assert.equal((await(await api('/api/overview','GET',undefined,e)).json()).connections[0].id,entry.id);
  await gateway.close();gateway=undefined;
  await start({}); // Bootstrap password can be removed after migration.
  assert.equal((await login(next)).status,200);
  // The SSO path must not mint a local bearer, trust public headers, or authorize MCP.
  await gateway.close();gateway=undefined;
  const ssoKey='ab'.repeat(32),ssoOrigin='https://cnb-admin.example.test';
  const adminFrameOrigin='https://console.example.test';
  await assert.rejects(createGateway({root,keyHex:'17'.repeat(32),ssoProxyKey:ssoKey,ssoOrigin,adminFrameOrigin:'*'}));
  for(const value of ['https://*.example.test','https://console.example.test;','https://console.example.test/','https://user@console.example.test'])await assert.rejects(createGateway({root,keyHex:'17'.repeat(32),ssoProxyKey:ssoKey,ssoOrigin,adminFrameOrigin:value}));
  await assert.rejects(createGateway({root,keyHex:'17'.repeat(32),adminFrameOrigin}));
  await start({ssoProxyKey:ssoKey,ssoOrigin,adminFrameOrigin});
  const headers={'X-Agent-OS-Admin-Key':ssoKey,'X-Agent-OS-Admin-User':'fixture-admin','X-Agent-OS-CSRF':'1'};
  const callSso=(path,method='GET',extra={},body)=>fetch(origin+path,{method,headers:{...headers,...extra,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const csp=r=>r.headers.get('content-security-policy');
  assert.match(csp(await api('/admin')),/frame-ancestors 'none';/);
  assert.ok(csp(await callSso('/admin','GET',{'X-Agent-OS-CSRF':''})).includes('frame-ancestors '+adminFrameOrigin+';'));
  assert.match(csp(await callSso('/admin','GET',{'X-Agent-OS-Admin-Key':'00'.repeat(32)})),/frame-ancestors 'none';/);
  assert.match(csp(await callSso('/admin.js')),/frame-ancestors 'none';/);
  for(const path of ['/admin','/admin/']){
    const page=await callSso(path,'GET',{'X-Agent-OS-CSRF':''});
    const embedded=(await page.text()).match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert(embedded);
    assert(csp(page).includes("script-src 'sha256-"+createHash('sha256').update(embedded,'utf8').digest('base64')+"'"));
    assert.equal(page.headers.get('referrer-policy'),'strict-origin');
  }
  assert.equal((await callSso('/api/admin/login','POST',{Origin:ssoOrigin},{username:'admin',password:next})).status,403);
  assert.equal((await api('/api/admin/session')).status,401);
  assert.equal((await callSso('/api/admin/session','GET',{'X-Agent-OS-Admin-Key':'00'.repeat(32)})).status,401);
  assert.equal((await callSso('/api/overview','GET',{'X-Agent-OS-Admin-User':''})).status,401);
  assert.equal((await callSso('/api/overview','GET',{'X-Agent-OS-CSRF':''})).status,401);
  const result=await callSso('/api/admin/session');assert.equal(result.status,200);assert.deepEqual(await result.json(),{sso:true});
  assert.equal((await callSso('/api/overview')).status,200);
  assert.equal((await callSso('/api/settings','PATCH',{}, {limit:32})).status,401);
  assert.equal((await callSso('/api/settings','PATCH',{Origin:'https://evil.example.test'}, {limit:32})).status,401);
  assert.equal((await callSso('/api/settings','PATCH',{Origin:ssoOrigin}, {limit:32})).status,200);
  assert.equal((await callSso('/api/admin/password','POST',{Origin:ssoOrigin},{currentPassword:next,newPassword:old})).status,403);
  assert.equal((await callSso('/api/admin/logout','POST',{Origin:ssoOrigin})).status,403);
  const mcpInit={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}};
  assert.equal((await callSso('/mcp','POST',{Origin:ssoOrigin},mcpInit)).status,403,'MCP origin guard runs first');
  assert.equal((await callSso('/mcp','POST',{},mcpInit)).status,401,'Valid admin proxy headers are not MCP credentials');
  assert.equal((await login(next)).status,200);
  assert.equal((await api('/api/overview','GET',undefined,'sso')).status,401);
  assert.equal((await callSso('/','POST',{},mcpInit)).status,401,'root MCP never trusts admin headers');
  assert.equal((await callSso('/api/settings/sessions','PATCH',{Origin:ssoOrigin},{perAccount:256,global:2048})).status,200);
  assert.equal((await callSso('/api/sessions')).status,200);
  // Establish a synthetic HTTP session; a frozen preview must not be usable by
  // another SSO administrator, a local administrator, or without CSRF.
  const init=await fetch(origin+'/',{method:'POST',headers:{Authorization:'Bearer '+entry.accessToken,Accept:'application/json, text/event-stream','Content-Type':'application/json'},body:JSON.stringify({...mcpInit,params:{...mcpInit.params,capabilities:{},clientInfo:{name:'fixture',version:'1'}}})});
  assert.equal(init.status,200);const sessionId=init.headers.get('mcp-session-id');assert(sessionId);await init.json();
  const notified=await fetch(origin+'/',{method:'POST',headers:{Authorization:'Bearer '+entry.accessToken,Accept:'application/json, text/event-stream','Content-Type':'application/json','Mcp-Session-Id':sessionId,'Mcp-Protocol-Version':'2025-03-26'},body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
  assert.equal(notified.status,202);
  const preview=await callSso('/api/sessions/reclaim/preview','POST',{Origin:ssoOrigin},{scope:'all',minIdleSeconds:0});
  assert.equal(preview.status,200);const {previewId}=await preview.json();assert(previewId);
  const other=await callSso('/api/sessions/reclaim','POST',{Origin:ssoOrigin,'X-Agent-OS-Admin-User':'different-admin'},{previewId});
  assert.equal(other.status,409);
  const local=(await(await login(next)).json()).sessionToken;
  assert.equal((await api('/api/sessions/reclaim','POST',{previewId},local)).status,409);
  assert.equal((await callSso('/api/sessions/reclaim','POST',{Origin:ssoOrigin,'X-Agent-OS-CSRF':''},{previewId})).status,401);
  const reclaimed=await callSso('/api/sessions/reclaim','POST',{Origin:ssoOrigin},{previewId});
  assert.equal(reclaimed.status,200);assert.equal((await reclaimed.json()).reclaimed,1);
  assert.equal((await callSso('/api/sessions/reclaim','POST',{Origin:ssoOrigin},{previewId})).status,409);
  await gateway.close();gateway=undefined;
  await start({});
  assert.equal((await callSso('/api/admin/session')).status,401,'SSO disabled by default');
  assert.match(csp(await callSso('/admin')),/frame-ancestors 'none';/);
  // Deterministic idle expiry and rate limit using a fake clock.
  const isolated=join(root,'clock');await fs.mkdir(isolated);let time=0;
  const auth=await createAdminAuth({root:isolated,bootstrapPassword:old,atomicWrite:fs.writeFile,now:()=>time});
  const session=(await auth.login({username:'admin',password:old})).sessionToken;
  assert(auth.authorized('Bearer '+session));
  time+=31*60*1000;assert(!auth.authorized('Bearer '+session));
  for(let i=0;i<8;i++)await assert.rejects(auth.login({username:'admin',password:'wrong-password-123456'}),e=>e.status===401);
  await assert.rejects(auth.login({username:'admin',password:old}),e=>e.status===429);
  time+=60001;assert((await auth.login({username:'admin',password:old})).sessionToken);
  auth.close();
  console.log('PASS: administrator password hashing, legacy migration, session isolation/expiry/logout, rotation/restart, login rate limit, unchanged MCP identity');
}finally{await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
