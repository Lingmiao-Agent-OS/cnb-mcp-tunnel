import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttps } from 'node:https';
import { request as forward } from 'node:http';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createGateway } from './gateway.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

const root=await fs.mkdtemp(join(tmpdir(),'cnb-oauth-browser-'));
const out=process.env.UI_OUTPUT||'gateway-ui-screenshots';
const redirect='https://chatgpt.com/connector/oauth/browser_fixture';
const adminPassword='oauth-browser-fixture-not-a-real-password';
let gateway,proxy,browser,issuer,upstream,forceOldPolicy=false;
const posts=[],callbacks=[];
const worker=[
  "import { createInterface } from 'node:readline';",
  "for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);if(!Object.hasOwn(m,'id'))continue;let result;",
  "if(m.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};",
  "else if(m.method==='tools/list')result={tools:[{name:'fixture_read',inputSchema:{type:'object'}}]};",
  "else result={content:[{type:'text',text:process.env.CNB_TOKEN}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));}",
].join('\n');
try{
  await fs.mkdir(out,{recursive:true});
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',join(root,'tls.key'),'-out',join(root,'tls.crt')],{stdio:'ignore'});
  proxy=createHttps({key:await fs.readFile(join(root,'tls.key')),cert:await fs.readFile(join(root,'tls.crt'))},(req,res)=>{
    const path=new URL(req.url,'https://localhost').pathname;
    if(path==='/__oauth_test_callback'){
      res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});return res.end('Isolated OAuth callback fixture');
    }
    if(path==='/oauth/authorize'&&req.method==='POST')posts.push({origin:req.headers.origin,referer:req.headers.referer,hasCookie:!!req.headers.cookie});
    const request=forward({hostname:'127.0.0.1',port:gateway.server.address().port,path:req.url,method:req.method,headers:{...req.headers,'x-forwarded-proto':'https'}},response=>{
      const headers={...response.headers};
      if(forceOldPolicy&&path==='/oauth/authorize'&&req.method==='GET')headers['referrer-policy']='no-referrer';
      if(response.statusCode===303&&headers.location){
        const target=new URL(headers.location);
        // Test real callback construction and navigation without sending any
        // synthetic OAuth material to an external ChatGPT endpoint.
        if(target.origin+target.pathname!==redirect){res.writeHead(502);res.end();response.resume();return;}
        callbacks.push({target,policy:headers['referrer-policy']});
        headers.location=issuer+'/__oauth_test_callback'+target.search;
      }
      res.writeHead(response.statusCode,headers);response.pipe(res);
    });
    request.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
    req.pipe(request);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  issuer='https://127.0.0.1:'+proxy.address().port;
  gateway=await createGateway({root:join(root,'data'),keyHex:'36'.repeat(32),adminPassword,publicUrl:issuer,
    launchHttp:env=>spawn(process.execPath,['--input-type=module','-e',worker],{env,detached:true,stdio:['pipe','pipe','ignore']})});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  upstream='http://127.0.0.1:'+gateway.server.address().port;
  const adminToken=await loginAdmin(upstream,adminPassword);
  const json=(path,data,headers={})=>fetch(upstream+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data),redirect:'manual'});
  const r=await json('/api/connections',{type:'http',name:'OAuth browser fixture',cnbToken:'fixture-cnb-identity',enabled:true},{Authorization:'Bearer '+adminToken});
  assert.equal(r.status,201);const {accessToken:key}=await r.json();
  const dcr=await json('/oauth/register',{redirect_uris:[redirect],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']});
  assert.equal(dcr.status,201);const client=await dcr.json();
  const fresh=()=>{
    const verifier=randomBytes(32).toString('base64url'),state=randomBytes(32).toString('base64url');
    const query=new URLSearchParams({client_id:client.client_id,redirect_uri:redirect,response_type:'code',scope:'mcp',resource:issuer+'/',state,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    return {url:issuer+'/oauth/authorize?'+query,verifier,state};
  };
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:900,height:720}});
  const page=await context.newPage();
  const begin=async f=>{
    const response=await page.goto(f.url);assert.equal(response.status(),200);
    assert(await page.locator('#access-key').isVisible());
  };
  const submit=async value=>{
    await page.locator('#access-key').fill(value);
    const [response]=await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'确认授权'}).click()]);
    return response;
  };
  // Reproduce the previous header on a real Chromium form submission.
  forceOldPolicy=true;
  await begin(fresh());assert.equal((await submit(key)).status(),403);
  assert.equal(posts.at(-1).origin,'null','legacy referrer policy must reproduce null Origin');
  assert.equal(callbacks.length,0);
  assert((await page.locator('body').innerText()).includes('origin_mismatch'));
  await page.screenshot({path:join(out,'oauth-old-policy-reproduced.png')});
  forceOldPolicy=false;

  // Current policy, real browser Cookie and Origin, invalid key then retry.
  const f=fresh();await begin(f);
  await page.screenshot({path:join(out,'oauth-authorize.png')});
  assert.equal((await submit('invalid-fixture-key')).status(),401);
  assert.equal(posts.at(-1).origin,issuer);
  assert(posts.at(-1).hasCookie);
  assert(!String(posts.at(-1).referer||'').includes('?'),'Referer must not expose authorization query');
  assert((await page.locator('body').innerText()).includes('访问密钥无效'));
  await page.screenshot({path:join(out,'oauth-invalid-key.png')});
  assert.equal((await submit(key)).status(),200);
  assert.equal(posts.at(-1).origin,issuer);
  const cb=callbacks.at(-1);assert(cb);assert.equal(cb.policy,'no-referrer');
  assert.equal(cb.target.origin+cb.target.pathname,redirect);
  assert.equal(cb.target.searchParams.get('state'),f.state);
  assert.equal(cb.target.searchParams.get('iss'),issuer);
  assert(!cb.target.href.includes(key));
  const code=cb.target.searchParams.get('code');assert.match(code,/^oc_/);
  const exchange=await fetch(upstream+'/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:client.client_id,grant_type:'authorization_code',code,redirect_uri:redirect,code_verifier:f.verifier,resource:issuer+'/'})});
  assert.equal(exchange.status,200);const token=(await exchange.json()).access_token;
  const headers={Authorization:'Bearer '+token,Accept:'application/json, text/event-stream'};
  const init=await json('/',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}}},headers);
  assert.equal(init.status,200);const session=init.headers.get('mcp-session-id');assert(session);
  Object.assign(headers,{'Mcp-Session-Id':session,'Mcp-Protocol-Version':'2025-03-26'});
  assert.equal((await json('/',{jsonrpc:'2.0',method:'notifications/initialized'},headers)).status,202);
  const list=await json('/',{jsonrpc:'2.0',id:2,method:'tools/list',params:{}},headers);
  assert.equal(list.status,200);assert.equal((await list.json()).result.tools[0].name,'fixture_read');
  const call=await json('/',{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'fixture_read',arguments:{}}},headers);
  assert.equal(call.status,200);assert.equal((await call.json()).result.content[0].text,'fixture-cnb-identity');

  // Missing cookies must still be rejected; no Origin/CSRF bypass.
  await begin(fresh());await context.clearCookies();const count=callbacks.length;
  assert.equal((await submit(key)).status(),403);
  assert.equal(posts.at(-1).origin,issuer);assert(!posts.at(-1).hasCookie);
  assert.equal(callbacks.length,count);
  assert((await page.locator('body').innerText()).includes('missing_flow_cookie'));
  await page.screenshot({path:join(out,'oauth-missing-cookie.png')});
  await context.close();
  console.log('PASS: real Chromium HTTPS form reproduces legacy null Origin; strict-origin fixes authorization, wrong-key retry, exact callback, PKCE token exchange and MCP tool call; missing cookie remains rejected');
}finally{
  await browser?.close();
  if(proxy?.listening)await new Promise(resolve=>proxy.close(resolve));
  await gateway?.close();
  await fs.rm(root,{recursive:true,force:true});
}
