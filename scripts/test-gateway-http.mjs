import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

const root=await fs.mkdtemp(join(tmpdir(),'gateway-http-test-'));
const adminToken='fixture-admin-'+'b'.repeat(40),keyHex='ab'.repeat(32);
const launched=[];
const code=[
  "import { createInterface } from 'node:readline';",
  "import { acquireGate } from "+JSON.stringify(new URL('./request-gate.mjs',import.meta.url).href)+";",
  "let initialized=false;",
  "const out=m=>console.log(JSON.stringify(m));",
  "for await(const line of createInterface({input:process.stdin})){",
  "const m=JSON.parse(line);if(m.method==='notifications/initialized'){initialized=true;continue;}",
  "let result;",
  "if(m.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fake',version:'1'}};",
  "else if(!initialized){out({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'not initialized'}});continue;}",
  "else if(m.method==='tools/list')result={tools:[{name:'who',inputSchema:{type:'object'}}]};",
  "else if(m.method==='tools/call'){const release=await acquireGate(process.env.CNB_MCP_GATE_SOCKET);await new Promise(r=>setTimeout(r,500));release();result={content:[{type:'text',text:process.env.CNB_TOKEN}]};}",
  "out({jsonrpc:'2.0',id:m.id,result});}",
].join('\n');
let gateway,origin,sessionToken;
async function start(){
  gateway=await createGateway({root,keyHex,adminToken,globalLimit:1,launchHttp:env=>{
    assert(!env.GATEWAY_MASTER_KEY&&!env.CONTROL_PLANE_API_KEY&&!env.GATEWAY_ADMIN_TOKEN);
    launched.push({token:env.CNB_TOKEN,root:env.CNB_GIT_PERSISTENT_ROOT});
    return spawn(process.execPath,['--input-type=module','-e',code],{env,detached:true,stdio:['pipe','pipe','ignore']});
  }});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');origin='http://127.0.0.1:'+gateway.server.address().port;
  sessionToken=await loginAdmin(origin,adminToken);
}
const admin=(path,method='GET',data)=>fetch(origin+path,{method,headers:{Authorization:'Bearer '+sessionToken,...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});
const add=async name=>{const r=await admin('/api/connections','POST',{type:'http',name,cnbToken:'fixture-'+name,enabled:true});assert.equal(r.status,201);return r.json();};
const mcp=(token,session,msg,extra={},method='POST')=>fetch(origin+'/mcp',{method,headers:{Authorization:'Bearer '+token,Accept:'application/json, text/event-stream',...(msg?{'Content-Type':'application/json'}:{}),...(session?{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-03-26'}:{}),...extra},...(msg?{body:JSON.stringify(msg)}:{})});
const req=(method,params={},id=1)=>({jsonrpc:'2.0',id,method,params});
const initialize=async token=>{
  const r=await mcp(token,null,req('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}));
  assert.equal(r.status,200);const session=r.headers.get('mcp-session-id');assert(session);
  assert.equal((await mcp(token,session,{jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
  return session;
};
try{
  await start();
  const a=await add('alpha'),b=await add('beta');
  assert.equal(a.accessToken.length,43);assert.notEqual(a.accessToken,b.accessToken);
  assert.equal(launched.length,0,'HTTP workers should be lazy');
  assert.equal((await mcp(adminToken,null,req('initialize'))).status,401);
  assert.equal((await mcp(a.accessToken,null,req('initialize'),{Origin:'https://evil.example'})).status,403);
  const sa=await initialize(a.accessToken),sa2=await initialize(a.accessToken),sb=await initialize(b.accessToken);
  assert.equal((await mcp(b.accessToken,sa,req('tools/list'))).status,404);
  assert.equal((await mcp(a.accessToken,sa,req('tools/list'),{'Mcp-Protocol-Version':'invalid'})).status,400);
  assert.equal((await mcp(a.accessToken,sa,null,{},'GET')).status,405);
  const list=await mcp(a.accessToken,sa,req('tools/list'));assert.equal(list.status,200);assert.equal((await list.json()).result.tools[0].name,'who');
  const list2=await mcp(a.accessToken,sa2,req('tools/list'));assert.equal(list2.status,200);assert.equal(launched.length,1);
  await mcp(b.accessToken,sb,req('tools/list'));
  assert.equal(launched.length,2);assert.notEqual(launched[0].root,launched[1].root);
  const p1=mcp(a.accessToken,sa,req('tools/call',{name:'who'},10)),p2=mcp(b.accessToken,sb,req('tools/call',{name:'who'},10));
  let observed=false;
  for(let i=0;i<20;i++){const v=await(await admin('/api/overview')).json();if(v.concurrency.active===1&&v.concurrency.queued===1){observed=true;break;}await new Promise(r=>setTimeout(r,20));}
  assert(observed,'global admission limit must queue second account');
  const path='/api/connections/'+b.id+'/rotate-cnb-token';
  const payload={cnbToken:'fixture-next',confirmSameAccount:true};
  assert.equal((await admin(path,'POST',payload)).status,409);
  const replies=await Promise.all([p1,p2]);const [ra,rb]=await Promise.all(replies.map(r=>r.json()));
  assert.equal(ra.id,10);assert.equal(ra.result.content[0].text,'fixture-alpha');assert.equal(rb.result.content[0].text,'fixture-beta');
  assert.equal((await admin('/api/settings','PATCH',{limit:2})).status,200);
  const rotated=await(await admin('/api/connections/'+a.id+'/rotate-access','POST')).json();
  assert(rotated.accessToken&&rotated.accessToken!==a.accessToken);
  assert.equal((await mcp(a.accessToken,sa,req('tools/list'))).status,401);
  assert.equal((await mcp(rotated.accessToken,sa,req('tools/list'))).status,404);
  const sa3=await initialize(rotated.accessToken);
  assert.equal((await mcp(rotated.accessToken,sa3,req('tools/list'))).status,200);
  assert.equal(launched[2].root,launched[0].root);
  assert.equal((await admin('/api/connections/'+a.id,'PATCH',{enabled:false})).status,200);
  assert.equal((await mcp(rotated.accessToken,sa3,req('tools/list'))).status,401);
  assert.equal((await mcp(b.accessToken,sb,req('tools/list'))).status,200);
  assert.equal((await mcp(b.accessToken,sb,null,{},'DELETE')).status,204);
  assert.equal((await mcp(b.accessToken,sb,req('tools/list'))).status,404);
  for(const invalid of [{cnbToken:'test'},{...payload,cnbToken:' '},{...payload,enabled:false}]){
    assert.equal((await admin(path,'POST',invalid)).status,400);
  }
  assert.deepEqual(await (await admin(path,'POST',payload)).json(),{id:b.id});
  assert(!(await (await admin('/api/overview')).text()).includes(payload.cnbToken));
  const removal='/api/connections/'+a.id+'/delete';
  const preview=async()=> (await admin(removal+'-preview','POST',{})).json();
  const folder=join(root,'accounts',a.id,'git','00000000-0000-4000-8000-000000000001');
  await fs.mkdir(folder,{recursive:true});
  await fs.writeFile(join(folder,'local.txt'),'preserve');
  const stale=await preview();
  assert.equal(stale.count,1);
  await admin('/api/connections/'+a.id,'PATCH',{enabled:true});
  assert.equal((await admin(removal,'POST',{previewId:stale.previewId,cleanup:false})).status,409);
  await admin('/api/connections/'+a.id,'PATCH',{enabled:false});
  assert.equal((await admin(removal,'POST',{previewId:stale.previewId,cleanup:false})).status,409);
  const plan=await preview();
  assert.equal((await admin(removal,'POST',{previewId:plan.previewId,cleanup:true})).status,409);
  assert.equal((await admin(removal,'POST',{previewId:plan.previewId,cleanup:false})).status,200);
  assert.equal((await admin(removal,'POST',{previewId:plan.previewId,cleanup:false})).status,409);
  assert.equal(await fs.readFile(join(folder,'local.txt'),'utf8'),'preserve');
  const history=(await (await admin('/api/overview')).json()).logs.filter(item=>item.id===a.id);
  assert.equal(history[0].name,'alpha');
  assert.equal(history[0].message,'接入已删除，已保留 1 个 Git 工作区');
  assert(history.every(item=>item.name==='alpha'&&item.category&&/[一-龥]/.test(item.message)));
  assert(!JSON.stringify(history).includes('fixture-alpha'));
  const raw=await fs.readFile(join(root,'connections.enc.json'),'utf8');assert(!raw.includes(a.accessToken)&&!raw.includes('fixture-alpha'));
  assert(!raw.includes(payload.cnbToken));
  await gateway.close();gateway=undefined;
  await start();
  const v=await(await admin('/api/overview')).json();assert.equal(v.concurrency.limit,2);
  assert.deepEqual(v.connections.map(entry=>entry.id),[b.id]);
  const sb2=await initialize(b.accessToken);assert.equal((await mcp(b.accessToken,sb2,req('tools/list'))).status,200);
  assert.equal(launched.at(-1).token,payload.cnbToken);
  assert.equal(launched.at(-1).root,launched[1].root);
  console.log('PASS: HTTP account isolation, lazy shared worker, initialized handshake, protocol/session validation, gate queue, token rotation/revocation, restart and settings persistence');
}finally{await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
