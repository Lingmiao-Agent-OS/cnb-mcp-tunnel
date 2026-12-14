import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createSessionStore,validateSessionLimits } from './http-session-store.mjs';
import { createGateway } from './gateway.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

let clock=1700000000000;
const tick=ms=>{clock+=ms;};
const store=createSessionStore({now:()=>clock});
function allocate(s,account,initialized=true){
  const v=s.create({account,authIdentity:'direct',path:'/',version:'2025-03-26'});
  if(v&&initialized)v.initialized=true;
  tick(1);return v;
}
for(const limits of [{perAccount:0,global:1},{perAccount:256,global:128},{perAccount:4097,global:8192},{perAccount:1,global:32769},{perAccount:1.5,global:2},{perAccount:1,global:2,extra:true}])assert.throws(()=>validateSessionLimits(limits));
assert.deepEqual(validateSessionLimits({perAccount:4096,global:32768}),{perAccount:4096,global:32768});
let oldest;
for(let a=0;a<8;a++)for(let i=0;i<256;i++){const s=allocate(store,'account-'+a);assert(s);oldest??=s;}
assert.equal(store.snapshot().total,2048);
assert(allocate(store,'account-8'));assert.equal(store.snapshot().total,2048);
assert.equal(store.lookup(oldest.id),null);assert.equal(store.snapshot().accounts['account-0'].evicted,1);
assert.equal(store.snapshot().rejected,0);
const small=createSessionStore({limits:{perAccount:2,global:3},now:()=>clock});
const busy=allocate(small,'a'),recent=allocate(small,'a',false),other=allocate(small,'b');
const unpin=small.pin(busy);
assert.equal(allocate(small,'a'),null,'never evict in-flight or fresh handshake');
assert.equal(small.snapshot().total,3);assert(small.lookup(other.id),'failed admission must not evict another account');
tick(10001);
const replacement=allocate(small,'a');assert(replacement);assert.equal(small.lookup(recent.id),null);
const release2=small.pin(replacement);
tick(31*60*1000);small.sweep();
assert.equal(small.snapshot().total,2);assert.equal(small.snapshot().active,2);
assert.equal(small.snapshot().accounts.b.expired,1);
unpin();unpin();release2();assert.equal(small.snapshot().active,0);
const incomplete=allocate(small,'c',false);tick(59000);
small.pin(incomplete)();tick(1000);
assert.equal(small.lookup(incomplete.id),null,'incomplete expiration is absolute, not extended by ping');
assert.equal(small.snapshot().accounts.c.expired,1);
const one=allocate(small,'d');const two=allocate(small,'e');
small.setLimits({perAccount:1,global:1});
assert(small.lookup(one.id));assert(small.lookup(two.id),'lowering does not immediately delete sessions');
const next=allocate(small,'f');assert(next);assert.equal(small.snapshot().total,1);
store.clear();small.clear();
console.log('PASS: default 2048 global capacity, account isolation, LRU admission, handshake grace, absolute incomplete TTL, pin protection, non-disruptive online limit reduction');

const root=await fs.mkdtemp(join(tmpdir(),'http-session-capacity-'));
const releaseFile=join(root,'release-test-worker');
const adminPassword='session-test-admin-not-a-real-credential';
const launched=[];
const code=[
  "import { createInterface } from 'node:readline';",
  "import { access } from 'node:fs/promises';",
  "const release="+JSON.stringify(releaseFile)+";",
  "for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);if(!Object.hasOwn(m,'id'))continue;let result;",
  "if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};",
  "else if(m.method==='tools/list')result={tools:[{name:'who',inputSchema:{type:'object'}}]};",
  "else {while(true){try{await access(release);break;}catch{await new Promise(r=>setTimeout(r,10));}}result={content:[{type:'text',text:process.env.CNB_TOKEN}]};}",
  "console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));}",
].join('\n');
let gateway,origin,adminToken,pending=[];
async function start(){
  gateway=await createGateway({root,keyHex:'5f'.repeat(32),adminPassword,publicUrl:null,defaultPublicUrl:null,globalLimit:1,httpSessionNow:()=>clock,
    launchHttp:env=>{launched.push(env.CNB_GIT_PERSISTENT_ROOT);return spawn(process.execPath,['--input-type=module','-e',code],{env,detached:true,stdio:['pipe','pipe','ignore']});}});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  origin='http://127.0.0.1:'+gateway.server.address().port;adminToken=await loginAdmin(origin,adminPassword);
}
const admin=(path,method='GET',body,token=adminToken)=>fetch(origin+path,{method,headers:{Authorization:'Bearer '+token,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
const overview=async()=>{const r=await admin('/api/overview');assert.equal(r.status,200);return r.json();};
const settings=(perAccount,global,token)=>admin('/api/settings/sessions','PATCH',{perAccount,global},token);
const rpc=(method,params={},id=1)=>({jsonrpc:'2.0',id,method,params});
const mcp=(key,session,msg)=>fetch(origin+'/',{method:'POST',headers:{Authorization:'Bearer '+key,Accept:'application/json, text/event-stream','Content-Type':'application/json',...(session?{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-03-26'}:{})},body:JSON.stringify(msg)});
const init=rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}});
async function handshake(key,complete=true){
  const r=await mcp(key,null,init);assert.equal(r.status,200);const id=r.headers.get('mcp-session-id');assert(id);await r.json();
  if(complete)assert.equal((await mcp(key,id,{jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
  tick(1);return id;
}
async function add(name){
  const r=await admin('/api/connections','POST',{type:'http',name,enabled:true,cnbToken:'fixture-'+name});assert.equal(r.status,201);return r.json();
}
try{
  await start();
  const a=await add('alpha'),b=await add('beta');
  let o=await overview();assert.equal(o.http.accountSessionLimit,1024);assert.equal(o.http.sessionLimit,2048);
  assert.equal((await settings(512,4096,a.accessToken)).status,401);
  assert.equal((await settings(256,128)).status,400);
  const ids=[];
  for(let i=0;i<1068;i++)ids.push(await handshake(a.accessToken));
  o=await overview();assert.equal(o.http.sessions,1024);assert.equal(o.http.evictedSessions,44);assert.equal(o.http.rejectedSessions,0);assert.equal(launched.length,0);
  assert.equal(o.http.accountSessions[a.id].total,1024);
  assert.equal((await mcp(a.accessToken,ids[0],rpc('ping'))).status,404);
  assert.equal((await mcp(b.accessToken,ids.at(-1),rpc('ping'))).status,404);
  const incomplete=await handshake(b.accessToken,false);tick(60000);
  assert.equal((await mcp(b.accessToken,incomplete,{jsonrpc:'2.0',method:'notifications/initialized'})).status,404);
  assert.equal((await overview()).http.accountSessions[b.id].expired,1);
  // Two different sessions on the same account, one executing and one queued.
  // Freeze the worker's response until both requests have been admitted.
  pending=[mcp(a.accessToken,ids.at(-2),rpc('tools/call',{name:'who'},21)),mcp(a.accessToken,ids.at(-1),rpc('tools/call',{name:'who'},22))];
  for(const p of pending)p.catch(()=>{});
  let observed=false;
  for(let i=0;i<200;i++){
    const v=await overview();if(v.http.accountSessions[a.id].active===2&&v.http.workers===1){observed=true;break;}
    await new Promise(r=>setTimeout(r,10));
  }
  assert(observed,'queued and running calls must both pin sessions');
  tick(31*60*1000);
  assert.equal((await settings(2,2)).status,200);
  // Overview is now read-only; capacity admission performs lazy expiration.
  const rejected=await mcp(a.accessToken,null,init);assert.equal(rejected.status,429);assert.equal(rejected.headers.get('retry-after'),'5');await rejected.json();
  o=await overview();assert.equal(o.http.sessions,2);assert.equal(o.http.activeSessions,2);
  const globalRejected=await mcp(b.accessToken,null,init);assert.equal(globalRejected.status,429);await globalRejected.json();
  o=await overview();assert.equal(o.http.activeSessions,2);assert.equal(o.http.accountSessions[a.id].rejected,1);assert.equal(o.http.accountSessions[b.id].rejected,1);
  assert.equal(o.http.rejectedSessions,2);assert.equal(o.http.workerLimit,64);assert.equal(o.concurrency.limit,1);
  await fs.writeFile(releaseFile,'go');
  for(const response of await Promise.all(pending)){assert.equal(response.status,200);assert.equal((await response.json()).result.content[0].text,'fixture-alpha');}
  pending=[];
  assert.equal((await overview()).http.activeSessions,0);assert.equal(launched.length,1);
  const fresh=await handshake(a.accessToken);assert(fresh);assert.equal((await overview()).http.sessions,2);
  assert.equal((await settings(512,4096)).status,200);
  assert.deepEqual(JSON.parse(await fs.readFile(join(root,'session-limits.json'),'utf8')),{perAccount:512,global:4096});
  await gateway.close();gateway=undefined;await start();
  o=await overview();assert.equal(o.http.accountSessionLimit,512);assert.equal(o.http.sessionLimit,4096);assert.equal(o.http.sessions,0);assert.equal(o.http.rejectedSessions,0);
  assert.equal((await mcp(a.accessToken,fresh,rpc('ping'))).status,404);
  assert(await handshake(a.accessToken));assert.equal(o.http.workerLimit,64);assert.equal(o.concurrency.limit,1);
  console.log('PASS: 1068 real HTTP handshakes without DELETE, 1024 bounded sessions, zero unnecessary rejections or workers, expiry, running/queued protection, per-account/global rejection metrics, saved limits and restart');
}finally{
  await fs.writeFile(releaseFile,'go').catch(()=>{});
  await Promise.allSettled(pending);
  await gateway?.close();await fs.rm(root,{recursive:true,force:true});
}
