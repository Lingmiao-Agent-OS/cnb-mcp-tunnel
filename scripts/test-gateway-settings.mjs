import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.mjs';
import { createGate,acquireGate } from './request-gate.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

const root=await fs.mkdtemp(join(tmpdir(),'cnb-team-settings-'));
const adminPassword='settings-fixture-'+ 'x'.repeat(40);
let gateway,origin,adminToken,gate;
const admin=(path,method='GET',body,token=adminToken)=>fetch(origin+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
async function start(options={}){
  gateway=await createGateway({root,keyHex:'ab'.repeat(32),adminPassword,publicUrl:null,defaultPublicUrl:null,...options});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  origin='http://127.0.0.1:'+gateway.server.address().port;adminToken=await loginAdmin(origin,adminPassword);
}
async function stop(){await gateway.close();gateway=undefined;}
const overview=async()=>{const r=await admin('/api/overview');assert.equal(r.status,200);return r.json();};
const update=body=>admin('/api/settings/public-url','PATCH',body);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await delay(10);}assert.fail('Expected gate state not reached');}
try{
  // Fresh deployment: default 32, existing saved overrides are preserved.
  const previous=process.env.GATEWAY_MAX_CONCURRENT_REQUESTS,previousWorkers=process.env.GATEWAY_MAX_HTTP_WORKERS;
  delete process.env.GATEWAY_MAX_CONCURRENT_REQUESTS;delete process.env.GATEWAY_MAX_HTTP_WORKERS;
  try{
    await start();
    let value=await overview();assert.equal(value.concurrency.limit,32);assert.equal(value.http.workerLimit,64);assert.equal(value.publicMcpUrl,null);assert.equal(value.publicMcpUrlSource,'unset');
    assert(Object.hasOwn(value,'resources'));
    const unconfigured=await fetch(origin+'/.well-known/oauth-authorization-server');
    assert.equal(unconfigured.status,503);assert.equal((await unconfigured.json()).error,'oauth_not_configured');
    const added=await admin('/api/connections','POST',{type:'http',name:'settings test',cnbToken:'fixture',enabled:true});assert.equal(added.status,201);const identity=await added.json();
    assert.equal((await admin('/api/settings/public-url','PATCH',{publicMcpUrl:'https://evil.example/mcp'},identity.accessToken)).status,401);
    assert.equal((await admin('/api/settings/public-url','PATCH',{publicMcpUrl:'https://evil.example/mcp'},'')).status,401);
    for(const url of [false,0,{},'http://example.test/mcp','https://u:p@example.test/mcp','https://@example.test/mcp','https://example.test/mcp?token=x','https://example.test/mcp#x','https://example.test/admin','https:\\example.test\\mcp'])assert.equal((await update({publicMcpUrl:url})).status,400);
    assert.equal((await update({publicMcpUrl:'https://mcp.example.test/mcp',other:true})).status,400);
    const result=await update({publicMcpUrl:'https://team.example.test/mcp'});assert.equal(result.status,200);assert.equal((await result.json()).publicMcpUrl,'https://team.example.test');
    value=await overview();assert.equal(value.publicMcpUrl,'https://team.example.test');assert.equal(value.publicMcpUrlSource,'saved');assert.equal(value.concurrency.limit,32);
    assert.equal((await admin('/api/settings','PATCH',{limit:48})).status,200);
    assert.equal((await overview()).concurrency.limit,48);
    await stop();await start({publicUrl:'https://old.example.test/mcp',globalLimit:16,maxHttpWorkers:96});
    value=await overview();assert.equal(value.publicMcpUrl,'https://team.example.test');assert.equal(value.concurrency.limit,48);assert.equal(value.http.workerLimit,96);assert.equal(value.connections[0].id,identity.id);
    assert.equal((await update({publicMcpUrl:null})).status,200);
    await stop();await start({publicUrl:'https://old.example.test/mcp'});
    value=await overview();assert.equal(value.publicMcpUrl,'https://old.example.test');assert.equal(value.publicMcpUrlSource,'environment');assert.equal(value.concurrency.limit,48);
    // A persisted null from the old release must not disable OAuth on upgrade.
    await stop();
    await fs.writeFile(join(root,'public-mcp-url.json'),JSON.stringify({publicMcpUrl:null}));
    await start({defaultPublicUrl:'https://deployment.example.test'});
    value=await overview();assert.equal(value.publicMcpUrl,'https://deployment.example.test');assert.equal(value.publicMcpUrlSource,'deployment');
    const md=await fetch(origin+'/.well-known/oauth-authorization-server',{headers:{'X-Forwarded-Host':'evil.example','X-Forwarded-Proto':'https'}});
    assert.equal(md.status,200);const metadata=await md.json();
    assert.equal(metadata.issuer,'https://deployment.example.test');
    assert.equal(metadata.registration_endpoint,'https://deployment.example.test/oauth/register');
    assert.equal(metadata.client_id_metadata_document_supported,true);
    const resource=await fetch(origin+'/.well-known/oauth-protected-resource');assert.equal(resource.status,200);
    assert.equal((await resource.json()).resource,'https://deployment.example.test');
    assert.equal((await fetch(origin+'/')).status,401);
    assert.match((await fetch(origin+'/')).headers.get('www-authenticate'),/resource_metadata="https:\/\/deployment\.example\.test\//);
    assert.equal((await update({publicMcpUrl:'https://custom.example.test'})).status,200);
    assert.equal((await overview()).publicMcpUrl,'https://custom.example.test');
    assert.equal((await update({publicMcpUrl:null})).status,200);
    value=await overview();assert.equal(value.publicMcpUrl,'https://deployment.example.test');assert.equal(value.publicMcpUrlSource,'deployment');
    await stop();
    await fs.writeFile(join(root,'concurrency.json'),'{"limit":8}');
    await start();assert.equal((await overview()).concurrency.limit,8,'do not silently overwrite saved concurrency');await stop();
    await assert.rejects(createGateway({root,keyHex:'ab'.repeat(32),adminPassword,maxHttpWorkers:129}));
  }finally{
    if(previous===undefined)delete process.env.GATEWAY_MAX_CONCURRENT_REQUESTS;else process.env.GATEWAY_MAX_CONCURRENT_REQUESTS=previous;
    if(previousWorkers===undefined)delete process.env.GATEWAY_MAX_HTTP_WORKERS;else process.env.GATEWAY_MAX_HTTP_WORKERS=previousWorkers;
  }
  // Actual Unix-socket admission: 32 leases, 33rd queues, raise to 48,
  // lower without cancelling, then release. This is not a 32-worker load test.
  gate=await createGate();
  const release=await Promise.all(Array.from({length:32},()=>acquireGate(gate.path)));
  assert.equal(gate.stats().active,32);
  const extra=acquireGate(gate.path);await until(()=>gate.stats().queued===1);
  gate.setLimit(48);release.push(await extra);assert.equal(gate.stats().active,33);
  gate.setLimit(16);assert.equal(gate.stats().active,33);
  for(const fn of release)fn();
  await until(()=>gate.stats().active===0&&gate.stats().queued===0);
  console.log('PASS: team defaults, 32 simultaneous gate leases, 33rd queued, online limit changes, private URL validation, saved override/clear/restart and existing authorization preservation');
}finally{await gateway?.close();await gate?.close();await fs.rm(root,{recursive:true,force:true});}
