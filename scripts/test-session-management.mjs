import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.mjs';
import { createSessionStore,DEFAULT_SESSION_RECOVERY,validateSessionRecovery } from './http-session-store.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

let clock=1700000000000;
const tick=ms=>{clock+=ms;};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const policy={autoEnabled:false,idleSeconds:60,initializationSeconds:15,sweepIntervalSeconds:5};
for(const invalid of [null,{...policy,autoEnabled:1},{...policy,idleSeconds:59},{...policy,idleSeconds:86401},{...policy,initializationSeconds:14},{...policy,initializationSeconds:601},{...policy,sweepIntervalSeconds:4},{...policy,sweepIntervalSeconds:301},{...policy,extra:true}])assert.throws(()=>validateSessionRecovery(invalid));
assert.deepEqual(validateSessionRecovery(policy),policy);
const store=createSessionStore({recovery:policy,now:()=>clock});
const u=store.create({account:'unit',authIdentity:'private-fixture',path:'/',version:'2025-03-26'});
u.initialized=true;
const plan=store.preview({scope:'all',minIdleSeconds:0}).plan;
const pin=store.pin(u);assert.equal(store.list().rows[0].status,'processing');tick(61000);
assert.equal(store.sweep(),0);assert.equal(store.reclaim(plan).skippedBusy,1);
pin();assert.equal(store.reclaim(plan).skippedChanged,1);tick(61000);
assert.equal(store.snapshot().total,1);assert.equal(store.list().rows[0].expired,true);
assert.equal(store.lookup(u.id),null);assert.equal(store.snapshot().expired,1);
store.clear();

// Default bulk minimum is five minutes; selected reclaim remains explicit.
const bulk=createSessionStore({now:()=>clock});
const make=(account)=>{const s=bulk.create({account,authIdentity:'direct',path:'/',version:'2025-03-26'});s.initialized=true;return s;};
const older=make('older');tick(299999);const recent=make('recent');
assert.equal(bulk.preview({scope:'all'}).eligible,0);
tick(1);
const bulkPlan=bulk.preview({scope:'all'});assert.equal(bulkPlan.eligible,1);assert.equal(bulkPlan.recentCount,1);assert.equal(bulkPlan.minIdleSeconds,300);
assert.equal(bulk.preview({scope:'account',accountId:'recent'}).eligible,0);
assert.equal(bulk.preview({scope:'account',accountId:'recent',minIdleSeconds:0}).eligible,1);
assert.equal(bulk.preview({scope:'selected',ids:[bulk.list({accountId:'recent'}).rows[0].id]}).eligible,1);
assert.equal(bulk.reclaim(bulkPlan.plan).reclaimed,1);assert.equal(bulk.lookup(older.id),null);assert(bulk.lookup(recent.id));
tick(599998);assert.equal(bulk.sweep(),0);tick(1);assert.equal(bulk.sweep(),1,'default auto expiry at 600 seconds');
bulk.clear();

const root=await fs.mkdtemp(join(tmpdir(),'session-management-')),releaseFile=join(root,'release-worker');
const adminPassword='session-management-fixture-not-a-real-password';
const launched=[];
const worker=[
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
  gateway=await createGateway({root,keyHex:'5a'.repeat(32),adminPassword,publicUrl:null,defaultPublicUrl:null,httpSessionNow:()=>clock,globalLimit:1,launchHttp:env=>{
    launched.push(env.CNB_GIT_PERSISTENT_ROOT);
    return spawn(process.execPath,['--input-type=module','-e',worker],{env,detached:true,stdio:['pipe','pipe','ignore']});
  }});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  origin='http://127.0.0.1:'+gateway.server.address().port;adminToken=await loginAdmin(origin,adminPassword);
}
const admin=(path,method='GET',body,token=adminToken)=>fetch(origin+path,{method,headers:{Authorization:'Bearer '+token,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
async function ok(response,status=200){assert.equal(response.status,status,await response.clone().text());return response.json();}
const overview=async()=>ok(await admin('/api/overview'));
const list=async query=>ok(await admin('/api/sessions?'+new URLSearchParams(query||{})));
const preview=async query=>ok(await admin('/api/sessions/reclaim/preview','POST',query));
const reclaim=async p=>ok(await admin('/api/sessions/reclaim','POST',{previewId:p.previewId}));
const save=async p=>ok(await admin('/api/settings/session-recovery','PATCH',p));
const add=async name=>ok(await admin('/api/connections','POST',{type:'http',name,enabled:true,cnbToken:'fixture-'+name}),201);
const rpc=(method,params={},id=1)=>({jsonrpc:'2.0',id,method,params});
const mcp=(key,session,msg)=>fetch(origin+'/',{method:'POST',headers:{Authorization:'Bearer '+key,Accept:'application/json, text/event-stream','Content-Type':'application/json',...(session?{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-03-26'}:{})},body:JSON.stringify(msg)});
const init=rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}});
async function handshake(key,complete=true){
  const r=await mcp(key,null,init);assert.equal(r.status,200);const id=r.headers.get('mcp-session-id');assert(id);await r.json();
  if(complete)assert.equal((await mcp(key,id,{jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
  tick(1);return id;
}
async function waitFor(fn,max=8000){
  for(let i=0;i<max/25;i++){if(await fn())return;await delay(25);}
  assert.fail('Timed out waiting for fixture state');
}
try{
  // Preserve the old capacity file format; add an independent policy file.
  await fs.writeFile(join(root,'session-limits.json'),JSON.stringify({perAccount:512,global:4096}));
  await start();
  let o=await overview();assert.deepEqual(o.http.sessionRecovery,DEFAULT_SESSION_RECOVERY);
  assert.equal(o.http.accountSessionLimit,512);assert.equal(o.http.sessionLimit,4096);
  const a=await add('alpha'),b=await add('beta');
  assert.equal((await admin('/api/sessions','GET',undefined,a.accessToken)).status,401);
  assert.equal((await admin('/api/sessions/reclaim/preview','POST',{scope:'all'},a.accessToken)).status,401);
  assert.equal((await admin('/api/settings/session-recovery','PATCH',policy,a.accessToken)).status,401);
  assert.equal((await admin('/api/settings/session-recovery','PATCH',{...policy,idleSeconds:0})).status,400);
  assert.deepEqual(await save(policy),policy);
  const a1=await handshake(a.accessToken),a2=await handshake(a.accessToken),a3=await handshake(a.accessToken),b1=await handshake(b.accessToken);
  const b2=await handshake(b.accessToken,false);
  let rows=await list({limit:2,sort:'created-asc'});assert.equal(rows.total,5);assert.equal(rows.rows.length,2);
  assert.equal((await list({offset:2,limit:2})).rows.length,2);
  assert.equal((await list({accountId:a.id,status:'idle'})).total,3);
  assert.equal((await list({status:'initializing'})).total,1);
  for(const raw of [a1,a2,a3,b1,b2,a.accessToken,b.accessToken,'fixture-alpha','fixture-beta'])assert(!JSON.stringify(await list()).includes(raw),'list must not contain credentials or protocol session IDs');
  assert.equal((await admin('/api/sessions?limit=101')).status,400);
  assert.equal((await admin('/api/sessions?accountId='+randomUUID())).status,400);
  assert.equal((await admin('/api/sessions?status=idle&status=running')).status,400);
  for(const minIdleSeconds of [-1,86401,1.5,'300',null])assert.equal((await admin('/api/sessions/reclaim/preview','POST',{scope:'all',minIdleSeconds})).status,400);
  const guarded=await preview({scope:'all'});assert.equal(guarded.eligible,0);assert.equal(guarded.recentCount,4);assert.equal(guarded.protectedCount,1);assert.equal(guarded.previewId,null);assert.equal(guarded.minIdleSeconds,300);
  const guardedAccount=await preview({scope:'account',accountId:a.id,minIdleSeconds:300});assert.equal(guardedAccount.eligible,0);assert.equal(guardedAccount.recentCount,3);
  const p=await preview({scope:'all',minIdleSeconds:0});assert.equal(p.eligible,4);assert.equal(p.protectedCount,1);
  const other=await loginAdmin(origin,adminPassword);
  assert.equal((await admin('/api/sessions/reclaim','POST',{previewId:p.previewId},other)).status,409);
  pending=[mcp(a.accessToken,a1,rpc('tools/call',{name:'who'},21)),mcp(a.accessToken,a2,rpc('tools/call',{name:'who'},22))];
  for(const r of pending)r.catch(()=>{});
  await waitFor(async()=>{const v=await overview();return v.http.runningSessions===1&&v.http.queuedSessions===1;});
  assert.deepEqual((await list({status:'active'})).rows.map(s=>s.status),['running','queued']);
  assert((await list({status:'active'})).rows.every(s=>!s.reclaimable));
  assert.equal((await mcp(a.accessToken,a3,rpc('ping'))).status,200);
  const b3=await handshake(b.accessToken); // Created after the preview.
  const result=await reclaim(p);
  assert.deepEqual(result,{previewCount:4,reclaimed:1,skippedBusy:2,skippedChanged:1,skippedMissing:0,skippedProtected:0});
  assert.equal((await mcp(b.accessToken,b1,rpc('ping'))).status,404);
  assert.equal((await mcp(b.accessToken,b3,rpc('ping'))).status,200);
  assert.equal((await admin('/api/sessions/reclaim','POST',{previewId:p.previewId})).status,409);
  o=await overview();assert.equal(o.http.manualReclaimedSessions,1);assert.equal(o.http.accountSessions[b.id].manual,1);assert.equal(o.http.activeSessions,2);
  assert.equal(o.http.workerLimit,64);assert.equal(o.concurrency.limit,1);
  await fs.writeFile(releaseFile,'go');
  for(const response of await Promise.all(pending)){assert.equal(response.status,200);assert.equal((await response.json()).result.content[0].text,'fixture-alpha');}
  pending=[];
  assert.equal(launched.length,1);assert.equal((await overview()).http.activeSessions,0);
  // Single and selected/bulk reclaim use management handles only.
  const selected=(await list({accountId:a.id,status:'idle'})).rows.slice(0,2).map(s=>s.id);
  const single=await preview({scope:'selected',ids:[selected[0]]});
  assert.equal(single.eligible,1);
  const batch=await preview({scope:'selected',ids:selected});
  assert.equal((await admin('/api/sessions/reclaim','POST',{previewId:single.previewId})).status,409,'new preview supersedes old preview');
  assert.equal((await reclaim(batch)).reclaimed,2);
  const pa=await preview({scope:'account',accountId:a.id,minIdleSeconds:0});assert.equal(pa.eligible,1);assert.equal((await reclaim(pa)).reclaimed,1);
  assert.equal((await list({accountId:a.id})).total,0);
  assert.equal((await list({accountId:b.id})).total,2);
  const again=await handshake(a.accessToken);
  assert.equal((await mcp(a.accessToken,again,rpc('tools/list'))).status,200);assert.equal(launched.length,1);
  // Disable periodic sweep but not expiration checks or capacity protection.
  tick(61000);
  const last=await list({activityWithin:30});assert.equal(last.total,0);
  const before=await overview();assert(before.http.sessions>=3);
  assert((await list()).rows.every(s=>s.expired));
  await delay(5300);assert.equal((await overview()).http.sessions,before.http.sessions,'disabled timer and read-only monitoring must not delete records');
  const expiring=await preview({scope:'all',minIdleSeconds:0});assert(expiring.eligible>0);
  tick(120001);
  assert.equal((await admin('/api/sessions/reclaim','POST',{previewId:expiring.previewId})).status,409);
  assert.equal((await overview()).http.sessions,before.http.sessions);
  assert.equal((await mcp(a.accessToken,again,rpc('ping'))).status,404,'lazy timeout still enforced');
  assert.equal((await admin('/api/settings/sessions','PATCH',{perAccount:1,global:2})).status,200);
  const one=await handshake(b.accessToken);
  assert.equal((await overview()).http.sessions,1,'capacity sweep removes expired sessions even with timer off');
  // Real timer with accelerated logical clock, no list/lookup mutation.
  const enabled={...policy,autoEnabled:true};await save(enabled);
  const half=await handshake(a.accessToken,false);assert(half);
  tick(16000);
  await waitFor(async()=>{const v=await overview();return v.http.sessions===1&&v.http.accountSessions[a.id].expired>=2;},8000);
  assert.equal((await mcp(b.accessToken,one,rpc('ping'))).status,200);
  tick(61000);
  await waitFor(async()=>(await overview()).http.sessions===0,8000);
  o=await overview();assert(o.logs.some(x=>x.message.includes('手动回收')));assert(o.logs.some(x=>x.message.includes('过期回收')));
  assert.equal(o.http.workers,1,'session reclaim must not stop worker');
  await save({...enabled,idleSeconds:120,initializationSeconds:20});
  assert.deepEqual(JSON.parse(await fs.readFile(join(root,'session-recovery.json'),'utf8')),{...enabled,idleSeconds:120,initializationSeconds:20});
  assert.deepEqual(JSON.parse(await fs.readFile(join(root,'session-limits.json'),'utf8')),{perAccount:1,global:2});
  await gateway.close();gateway=undefined;await start();
  o=await overview();assert.deepEqual(o.http.sessionRecovery,{...enabled,idleSeconds:120,initializationSeconds:20});
  assert.equal(o.http.sessionLimit,2);assert.equal(o.http.sessions,0);assert.equal(o.http.manualReclaimedSessions,0);
  assert(await handshake(a.accessToken));assert.equal(o.concurrency.limit,1);assert.equal(o.http.workerLimit,64);
  console.log('PASS: admin-only paginated session listing without protocol credentials; manual preview, exact frozen scope, cross-admin/expired/replayed preview rejection, running/queued/new activity protection, single/batch/account reclaim, timer disable/enable, actual scheduled timeout, lazy expiry, capacity recovery, audit and persistent policy');
}finally{
  await fs.writeFile(releaseFile,'go').catch(()=>{});
  await Promise.allSettled(pending);
  await gateway?.close();await fs.rm(root,{recursive:true,force:true});
}
