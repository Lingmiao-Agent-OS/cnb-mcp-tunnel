import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

// Runs only in the offline image with the pinned, real CNB CLI and proxy.
// No real token, remote Git operation, or OpenAI connection.
const root=await fs.mkdtemp(join(tmpdir(),'gateway-cli-smoke-'));
const adminToken='offline-admin-'+'x'.repeat(40);
let gateway;
try{
  gateway=await createGateway({root,adminToken,keyHex:'ef'.repeat(32),globalLimit:1});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  const origin='http://127.0.0.1:'+gateway.server.address().port;
  const sessionToken=await loginAdmin(origin,adminToken);
  const admin=await fetch(origin+'/api/connections',{method:'POST',headers:{Authorization:'Bearer '+sessionToken,'Content-Type':'application/json'},body:JSON.stringify({type:'http',name:'offline CLI',cnbToken:'offline-fixture-cnb-token',enabled:true})});
  assert.equal(admin.status,201);const {accessToken}=await admin.json();
  let session;
  async function send(method,params,id){
    const response=await fetch(origin+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+accessToken,Accept:'application/json, text/event-stream','Content-Type':'application/json',...(session?{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-03-26'}:{})},body:JSON.stringify({jsonrpc:'2.0',method,...(params===undefined?{}:{params}),...(id===undefined?{}:{id})}),signal:AbortSignal.timeout(45000)});
    if(method==='initialize')session=response.headers.get('mcp-session-id');
    if(id===undefined){assert.equal(response.status,202);return;}
    const data=await response.text();assert.equal(response.status,200,data);
    assert(!data.includes('offline-fixture-cnb-token'),'Fixture CNB token leaked');
    const rpc=JSON.parse(data);assert.equal(rpc.id,id);assert(!rpc.error,JSON.stringify(rpc.error));return rpc.result;
  }
  await send('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'offline-real-cli',version:'1'}},1);
  assert(session);
  await send('notifications/initialized');
  const listed=await send('tools/list',{},2);
  const names=new Set(listed.tools.map(t=>t.name));
  for(const name of ['cnb_run','cnb_status','cnb_guide','cnb_git_clone','cnb_git_list_workspaces','cnb_git_push'])assert(names.has(name),name+' missing');
  const help=await send('tools/call',{name:'cnb_run',arguments:{args:['git','--help']}},3);
  assert(!help.isError&&JSON.stringify(help).includes('list-branches'));
  const native=await send('tools/call',{name:'cnb_git_list_workspaces',arguments:{}},4);
  assert(!native.isError);assert.equal(JSON.parse(native.content[0].text).total,0);
  console.log('PASS: HTTP MCP using actual pinned CNB CLI and native Git proxy; '+names.size+' tools, initialization and two local-only tool calls');
}finally{await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
