import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer, request as proxyRequest } from 'node:http';
import { chromium } from 'playwright';
import { createGateway } from './gateway.mjs';

const root=await fs.mkdtemp(join(tmpdir(),'gateway-ui-'));
const output=process.env.UI_OUTPUT||'gateway-ui-screenshots';
const adminToken='browser-fixture-'+'a'.repeat(32);
let browser,gateway,page,proxy;
try{
  await fs.mkdir(output,{recursive:true});
  gateway=await createGateway({root,keyHex:'45'.repeat(32),adminToken,publicUrl:null,launch:env=>spawn(process.execPath,['-e',"require('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.env.HEALTH_LISTEN_ADDR.split(':')[1]),'127.0.0.1')"],{env,detached:true,stdio:'ignore'})});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  // Reproduce an exact-path admin reverse proxy: the HTML and JSON API
  // are reachable, but neither old nor new standalone script path is routed.
  const proxyHits=[];
  proxy=createServer((req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    proxyHits.push({path,method:req.method,query:new URL(req.url,'http://localhost').search!==''});
    if(path!=='/admin'&&path!=='/admin/'&&!path.startsWith('/api/')){
      res.writeHead(404,{'Content-Type':'text/plain'});return res.end('not routed');
    }
    const upstream=proxyRequest({hostname:'127.0.0.1',port:gateway.server.address().port,path:req.url,method:req.method,headers:req.headers},response=>{
      res.writeHead(response.statusCode,response.headers);response.pipe(res);
    });
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
    req.pipe(upstream);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  const adminOrigin='http://127.0.0.1:'+proxy.address().port;
  browser=await chromium.launch({headless:true});
  assert.equal((await fetch(adminOrigin+'/admin/admin.js')).status,404);
  assert.equal((await fetch(adminOrigin+'/admin.js')).status,404);
  proxyHits.length=0;
  // A blocked script must never submit a password or enable the login button.
  const blockedPage=await browser.newPage({viewport:{width:900,height:720}});
  try{
    await blockedPage.route('**/admin',async route=>{
      const response=await route.fetch();
      const headers={...response.headers(),'content-security-policy':"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; form-action 'none'"};
      await route.fulfill({response,headers});
    });
    await blockedPage.goto(adminOrigin+'/admin');
    assert(await blockedPage.locator('#login').isDisabled());
    assert(await blockedPage.locator('#admin-token').isDisabled());
    assert.equal(await blockedPage.locator('html').getAttribute('data-admin-ready'),null);
    assert((await blockedPage.locator('#login-message').textContent()).includes('初始化'));
    assert.equal(await blockedPage.locator('#login-form').getAttribute('method'),'post');
    assert.equal(await blockedPage.locator('#admin-token').getAttribute('name'),null);
    await blockedPage.screenshot({path:join(output,'21-admin-bootstrap-blockedPage.png'),fullPage:true});
    assert(!proxyHits.some(hit=>hit.method==='POST'||hit.query));
  }finally{await blockedPage.close();}
  proxyHits.length=0;
  page=await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:1});
  const errors=[],nativeDialogs=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',dialog=>{nativeDialogs.push(dialog.type());void dialog.dismiss();});
  await page.addInitScript(()=>{
    window.__nativeInvalidCount=0;
    document.addEventListener('invalid',()=>window.__nativeInvalidCount++,true);
  });
  const writes=[];
  page.on('request',request=>{
    const path=new URL(request.url()).pathname;
    if(/\/api\/connections\/[^/]+(?:\/rotate-access)?$/.test(path)&&['PATCH','POST'].includes(request.method()))writes.push({path,method:request.method()});
  });
  const snap=name=>page.screenshot({path:join(output,name+'.png'),fullPage:true,animations:'disabled'});
  async function noOverflow(){
    const result=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:document.documentElement.clientWidth}));
    assert(result.scroll<=result.width+1,JSON.stringify(result));
  }
  async function centered(){
    const b=await page.locator('#login-stack').boundingBox(),v=page.viewportSize();
    assert(b&&Math.abs(b.x+b.width/2-v.width/2)<2,'login must be horizontally centered');
    assert(Math.abs(b.y+b.height/2-v.height/2)<2,'login must be vertically centered');
    await noOverflow();
  }
  async function tab(name){
    await page.locator('#tab-'+name).click();
    await page.locator('#panel-'+name).waitFor({state:'visible'});
    assert.equal(await page.locator('[role=tabpanel]:visible').count(),1,'exactly one tab panel visible');
    assert.equal(await page.locator('[role=tab][aria-selected=true]').count(),1);
    assert.equal(await page.locator('#tab-'+name).getAttribute('aria-selected'),'true');
    await noOverflow();
  }
  await page.goto(adminOrigin+'/admin');
  await page.waitForFunction(()=>document.documentElement.dataset.adminReady==='true');
  assert(await page.locator('#login').isEnabled());
  await centered();await snap('01-login-desktop');
  await page.setViewportSize({width:390,height:844});await centered();await snap('02-login-mobile');
  await page.setViewportSize({width:320,height:640});await centered();
  await page.setViewportSize({width:1440,height:900});
  await page.locator('#login').click();
  await page.waitForFunction(()=>document.querySelector('#login-message').textContent.includes('密码'));
  assert.equal(await page.locator('#admin-token').getAttribute('aria-invalid'),'true');
  await page.locator('#admin-token').fill('wrong-password-for-test');
  await page.locator('#login').click();await page.waitForFunction(()=>document.querySelector('#login-message').textContent.length>0);
  assert(await page.locator('#dashboard').isHidden());assert(await page.locator('#login-message').isVisible());
  await page.locator('#admin-token').fill(adminToken);
  await page.locator('#toggle-password').click();assert.equal(await page.locator('#admin-token').getAttribute('type'),'text');
  await page.locator('#toggle-password').click();assert.equal(await page.locator('#admin-token').getAttribute('type'),'password');
  await page.locator('#admin-token').press('Enter');await page.locator('#dashboard').waitFor({state:'visible'});
  assert(await page.locator('#auth').isHidden());assert(await page.locator('#panel-overview').isVisible());
  const fallback=new URL(page.url()).origin;
  assert.equal(await page.locator('#overview-endpoint').textContent(),fallback);
  assert((await page.locator('#overview-endpoint-state').textContent()).includes('参考'));
  assert.equal(await page.locator('#overview-active').textContent(),'0 / 32');
  await snap('03-overview-empty');
  await tab('resources');assert.equal(await page.locator('#limit').inputValue(),'32');
  assert.equal(await page.locator('#panel-resources #endpoint-form').count(),0,'resource settings must not contain endpoint editor');
  assert(await page.locator('#endpoint-editor').isHidden());
  await tab('overview');await page.locator('#edit-endpoint').click();
  await page.locator('#endpoint-editor').waitFor({state:'visible'});
  assert.equal(await page.locator('#endpoint-auto').textContent(),fallback);
  assert.equal(await page.locator('#endpoint-input').inputValue(),'');
  assert((await page.locator('#endpoint-source').textContent()).includes('自动识别'));
  await snap('14-endpoint-editor-desktop');
  await page.locator('#endpoint-input').fill('http://not-https.example.test/mcp');
  await page.locator('#save-endpoint').click();
  await page.waitForFunction(()=>document.querySelector('#endpoint-message').textContent.includes('HTTPS'));
  await page.locator('#endpoint-input').fill('https://cancelled.example.test/mcp');
  await page.locator('#cancel-endpoint').click();
  assert(await page.locator('#endpoint-editor').isHidden());
  assert.equal(await page.locator('#overview-endpoint').textContent(),fallback);
  await page.locator('#edit-endpoint').click();
  await page.locator('#endpoint-input').fill('https://cnb-mcp.example.test/mcp');
  await page.locator('#save-endpoint').click();
  await page.locator('#endpoint-editor').waitFor({state:'hidden'});
  assert.equal(await page.locator('#overview-endpoint').textContent(),'https://cnb-mcp.example.test');
  await page.locator('#edit-endpoint').click();
  assert.equal(await page.locator('#endpoint-input').inputValue(),'https://cnb-mcp.example.test');
  assert((await page.locator('#endpoint-source').textContent()).includes('后台保存'));
  await page.locator('#endpoint-input').fill('');
  await page.locator('#save-endpoint').click();
  await page.locator('#endpoint-editor').waitFor({state:'hidden'});
  assert.equal(await page.locator('#overview-endpoint').textContent(),fallback);
  assert((await page.locator('#overview-endpoint-state').textContent()).includes('自动识别'));
  await page.locator('#edit-endpoint').click();
  await page.locator('#endpoint-input').fill('https://cnb-mcp.example.test/mcp');
  await page.locator('#save-endpoint').click();
  await page.locator('#endpoint-editor').waitFor({state:'hidden'});
  assert.equal(await page.locator('#overview-endpoint').textContent(),'https://cnb-mcp.example.test');
  await page.locator('#copy-overview-url').click();
  await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('MCP 地址'));
  assert(await page.locator('#toast').isVisible());await page.locator('#dismiss-toast').click();assert(await page.locator('#toast').isHidden());
  await page.locator('#tab-overview').focus();await page.keyboard.press('ArrowRight');
  assert(await page.locator('#panel-connections').isVisible());assert.equal(await page.locator('[role=tabpanel]:visible').count(),1);
  async function addHttp(name){
    await page.locator('#new').click();
    assert.equal(await page.locator('#type').inputValue(),'http');
    await page.locator('#name').fill(name);await page.locator('#cnb').fill('synthetic-cnb-'+name);
    await page.locator('#save-entry').click();
    await page.locator('#issued').waitFor({state:'visible'});
    const issuedKey=await page.locator('#issued-token').inputValue();assert.equal(issuedKey.length,43);
    assert.equal(await page.locator('#mcp-url').textContent(),'https://cnb-mcp.example.test');
    await page.keyboard.press('Escape');assert(await page.locator('#issued').isVisible(),'one-time credentials should not close accidentally');
    await page.locator('#hide-issued').click();
    assert.equal(await page.locator('#issued-token').inputValue(),'');
    await page.getByRole('row').filter({hasText:name}).waitFor();return issuedKey;
  }
  await addHttp('CloudCLI 测试接入');const agentKey=await addHttp('Agent OS 测试接入');
  const cloudSession=page.getByRole('row').filter({hasText:'CloudCLI 测试接入'}).locator('[data-label="HTTP 会话"]');
  assert((await cloudSession.innerText()).includes('0 / 1,024 会话'));
  assert((await cloudSession.innerText()).includes('活跃 0'));assert((await cloudSession.innerText()).includes('过期 0'));assert((await cloudSession.innerText()).includes('拒绝 0'));
  // All dangerous operations use the same custom confirmation component.
  const cloud=page.getByRole('row').filter({hasText:'CloudCLI 测试接入'});
  async function changeCredential(mobile){
    const routePattern='**/api/connections/*/rotate-cnb-token';
    const field=page.locator('#cnb');
    await cloud.getByRole('button',{name:'编辑',exact:true}).click();
    assert.equal(await field.inputValue(),'');
    const replacement=mobile?'synthetic-mobile':'synthetic-desktop';
    let calls=0;
    await page.route(routePattern,async route=>{
      calls++;
      assert.deepEqual(route.request().postDataJSON(),{cnbToken:replacement,confirmSameAccount:true});
      if(!mobile)return route.fulfill({status:409,json:{error:'接入忙'}});
      await new Promise(resolve=>setTimeout(resolve,400));
      await route.continue();
    });
    async function openConfirmation(){
      await field.fill(replacement);
      await page.locator('#save-entry').click();
      await page.locator('#confirm-dialog').waitFor();
      assert.equal(await page.locator('#confirm-title').innerText(),'更换 CNB Token');
      assert(await page.locator('#confirm-cancel').evaluate(element=>element===document.activeElement));
      await noOverflow();
    }
    await openConfirmation();
    await page.locator('#confirm-cancel').click();
    assert.equal(calls,0);
    assert.equal(await field.inputValue(),'');
    await openConfirmation();
    await page.locator('#confirm-submit').click();
    assert(await page.locator('#confirm-submit').isDisabled());
    if(mobile){
      await page.keyboard.press('Escape');
      await page.locator('#editor').waitFor({state:'hidden'});
      assert(await page.locator('#issued').isHidden());
    }else{
      await page.getByText(/接入忙/).waitFor();
      await page.locator('#confirm-cancel').click();
      await page.locator('#cancel').click();
    }
    assert.equal(calls,1);
    await page.unroute(routePattern);
  }
  await changeCredential(false);
  assert.equal(await cloud.getByRole('button',{name:'删除',exact:true}).count(),0);
  const rotate=cloud.getByRole('button',{name:'重签访问令牌',exact:true});
  let count=writes.length;
  await rotate.click();await page.locator('#confirm-dialog').waitFor({state:'visible'});
  assert.equal(await page.locator('#confirm-title').textContent(),'重签访问令牌');
  assert.equal(await page.locator('#confirm-target').textContent(),'CloudCLI 测试接入');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'confirm-cancel');
  assert.equal(writes.length,count,'opening confirm must not mutate');
  await snap('16-rotate-confirm-desktop');
  await page.locator('#confirm-cancel').click();await page.locator('#confirm-dialog').waitFor({state:'hidden'});
  assert.equal(writes.length,count,'cancel must not rotate');
  await rotate.click();await page.keyboard.press('Escape');await page.locator('#confirm-dialog').waitFor({state:'hidden'});
  assert.equal(writes.length,count,'escape must not rotate');
  // Simulate an uncertain transport failure; no automatic retry.
  const rotateRoute='**/api/connections/*/rotate-access';
  await page.route(rotateRoute,route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'测试：服务暂不可用'})}));
  await rotate.click();await page.locator('#confirm-submit').click();
  await page.waitForFunction(()=>document.querySelector('#confirm-message').textContent.includes('服务暂不可用'));
  assert(await page.locator('#confirm-dialog').isVisible());assert(await page.locator('#confirm-submit').isDisabled());
  assert.equal(writes.length,count+1);
  await snap('17-confirm-error-desktop');await page.locator('#confirm-cancel').click();await page.unroute(rotateRoute);
  // Hold a real request before forwarding to check pending duplicate protection.
  let release;const blocked=new Promise(resolve=>{release=resolve;});
  await page.route(rotateRoute,async route=>{await blocked;await route.continue();});
  count=writes.length;
  try{
    await rotate.click();await page.locator('#confirm-submit').click();
    await page.waitForFunction(()=>document.querySelector('#confirm-submit').disabled&&document.querySelector('#confirm-cancel').disabled);
    await page.keyboard.press('Escape');assert(await page.locator('#confirm-dialog').isVisible());
    assert.equal(await page.locator('#confirm-submit').textContent(),'处理中…');
    await snap('18-confirm-pending-desktop');
  }finally{release();}
  await page.locator('#issued').waitFor({state:'visible'});
  await page.unroute(rotateRoute);
  assert(await page.locator('#confirm-dialog').isHidden());
  assert.equal((await page.locator('#issued-token').inputValue()).length,43);
  assert.equal(writes.length,count+1,'confirmation must send exactly one mutation');
  await page.locator('#hide-issued').click();assert.equal(await page.locator('#issued-token').inputValue(),'');
  // A missing field is handled by our inline feedback, never an HTML bubble.
  await page.locator('#new').click();await page.locator('#save-entry').click();
  await page.waitForFunction(()=>document.querySelector('#editor-message').textContent.includes('接入名称'));
  assert.equal(await page.locator('#name').getAttribute('aria-invalid'),'true');
  await page.locator('#cancel').click();
  await page.locator('#new').click();await page.locator('#type').selectOption('tunnel');
  await page.locator('#name').fill('开发组测试 Tunnel');await page.locator('#tunnel-id').fill('tunnel_fixture_alpha');
  await page.locator('#runtime').fill('synthetic-runtime');await page.locator('#cnb').fill('synthetic-cnb-tunnel');
  await page.locator('#save-entry').click();
  const tunnel=page.getByRole('row').filter({hasText:'开发组测试 Tunnel'});
  await tunnel.waitFor();
  for(let i=0;i<10;i++){
    await page.locator('#refresh').click();await page.waitForTimeout(250);
    if((await tunnel.innerText()).includes('就绪'))break;
  }
  assert((await tunnel.innerText()).includes('就绪'));
  await page.locator('#connection-type').selectOption('http');assert.equal(await page.locator('#connections tr').count(),2);
  await page.locator('#connection-search').fill('Agent OS');assert.equal(await page.locator('#connections tr').count(),1);
  await page.locator('#connection-search').fill('no-match');assert(await page.locator('#connections-empty').isVisible());
  await page.locator('#connection-search').fill('');await page.locator('#connection-type').selectOption('');
  assert.equal(await page.locator('#connections tr').count(),3);await snap('05-connections-desktop');
  await page.locator('#new').click();await snap('06-new-http-dialog');await page.keyboard.press('Escape');assert(await page.locator('#editor').isHidden());
  await tab('overview');await snap('04-overview-desktop');
  await tab('resources');await page.locator('#limit').fill('48');await page.locator('#limit-form button').click();
  await page.waitForFunction(()=>document.querySelector('#gate-state').textContent.includes('/ 48'));await snap('07-resources-desktop');assert.equal(await page.locator('#resource-limit').textContent(),'48');assert.equal(await page.locator('#resource-http').textContent(),'0 / 64');
  assert.equal(await page.locator('#panel-resources #session-limit-form').count(),0);
  await tab('sessions');
  assert.equal(await page.locator('#session-account-limit').inputValue(),'1024');assert.equal(await page.locator('#session-global-limit').inputValue(),'2048');
  await page.locator('#session-account-limit').fill('512');await page.locator('#session-global-limit').fill('100');
  await page.locator('#session-limit-form button').click();
  await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('不得小于'));
  await page.locator('#session-global-limit').fill('4096');await page.locator('#session-limit-form button').click();
  await page.waitForFunction(()=>document.querySelector('#session-total').textContent.includes('4,096'));
  assert.equal(await page.locator('#session-account-limit').inputValue(),'512');
  assert.equal(await page.locator('#resource-limit').textContent(),'48');assert.equal(await page.locator('#resource-http').textContent(),'0 / 64');
  assert.equal(await page.locator('#session-idle-minutes').inputValue(),'10');assert.equal(await page.locator('#session-init-seconds').inputValue(),'60');
  await page.locator('#session-auto-enabled').uncheck();assert(await page.locator('#session-sweep-seconds').isDisabled());
  await page.locator('#session-idle-minutes').fill('20');await page.locator('#session-init-seconds').fill('90');
  await page.locator('#session-recovery-form button').click();
  await page.waitForFunction(()=>document.querySelector('#session-policy').textContent.includes('定时回收：关闭'));
  await page.locator('#session-auto-enabled').check();await page.locator('#session-sweep-seconds').fill('15');
  await page.locator('#session-recovery-form button').click();
  await page.waitForFunction(()=>document.querySelector('#session-policy').textContent.includes('每 15 秒巡检'));
  async function makeSession(complete=true){
    const url='http://127.0.0.1:'+gateway.server.address().port+'/';
    const headers={Authorization:'Bearer '+agentKey,Accept:'application/json, text/event-stream','Content-Type':'application/json'};
    const r=await fetch(url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}}})});
    assert.equal(r.status,200);const id=r.headers.get('mcp-session-id');assert(id);await r.json();
    if(complete){const n=await fetch(url,{method:'POST',headers:{...headers,'Mcp-Session-Id':id,'Mcp-Protocol-Version':'2025-03-26'},body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});assert.equal(n.status,202);}
  }
  await makeSession();await makeSession();await makeSession();await makeSession(false);
  await page.locator('#refresh-sessions').click();
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===4);
  assert.equal(await page.locator('#session-idle').textContent(),'3');
  assert.equal(await page.locator('#session-initializing').textContent(),'1');
  await snap('22-session-management-desktop');
  await page.locator('#session-filter-account').selectOption({label:'Agent OS 测试接入'});
  await page.locator('#session-filter-state').selectOption('idle');
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===3);
  await page.locator('#session-rows tr').first().getByRole('button',{name:'回收',exact:true}).click();
  await page.locator('#confirm-dialog').waitFor({state:'visible'});assert((await page.locator('#confirm-description').textContent()).includes('预计回收 1 条'));
  await snap('24-session-reclaim-confirm');
  await page.locator('#confirm-cancel').click();await page.locator('#confirm-dialog').waitFor({state:'hidden'});
  assert.equal(await page.locator('#session-rows tr').count(),3);
  await page.locator('#session-rows tr').first().getByRole('button',{name:'回收',exact:true}).click();await page.locator('#confirm-submit').click();
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===2);
  await page.locator('#session-select-page').click();assert((await page.locator('#session-selected-count').textContent()).includes('已选 2 条'));
  await page.locator('#session-reclaim-selected').click();await page.locator('#confirm-submit').click();
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===0);
  await makeSession();await page.locator('#refresh-sessions').click();await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===1);
  assert.equal(await page.locator('#session-reclaim-min-idle').inputValue(),'5');
  await page.locator('#session-reclaim-account').click();
  await page.waitForFunction(()=>document.querySelector('#session-reclaim-result').textContent.includes('保留未达阈值'));
  assert(await page.locator('#confirm-dialog').isHidden());
  assert.equal(await page.locator('#session-rows tr').count(),1);
  await page.locator('#session-reclaim-min-idle').fill('0');
  await page.locator('#session-reclaim-account').click();await page.locator('#confirm-submit').click();
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===0);
  await makeSession();await page.locator('#refresh-sessions').click();await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===1);
  await page.locator('#session-reclaim-min-idle').fill('5');
  await page.locator('#session-reclaim-all').click();
  await page.waitForFunction(()=>document.querySelector('#session-reclaim-result').textContent.includes('空闲至少 5 分钟'));
  assert(await page.locator('#confirm-dialog').isHidden());
  assert.equal(await page.locator('#session-rows tr').count(),1);
  await page.locator('#session-reclaim-min-idle').fill('0');
  await page.locator('#session-reclaim-all').click();await page.locator('#confirm-submit').click();
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length===0);
  await page.locator('#session-filter-state').selectOption('');
  await makeSession();await page.locator('#refresh-sessions').click();
  await page.waitForFunction(()=>document.querySelectorAll('#session-rows tr').length>=1);
  await tab('connections');assert((await cloudSession.innerText()).includes('0 / 512 会话'));
  await tab('logs');assert((await page.locator('#logs .log-entry').count())>0);await snap('08-logs-desktop');
  await page.locator('#log-search').fill('no-match');assert(await page.locator('#logs .empty').isVisible());await page.locator('#log-search').fill('');
  await tab('settings');await snap('09-settings-desktop');
  await page.setViewportSize({width:390,height:844});
  await tab('sessions');await noOverflow();await snap('23-session-management-mobile');
  await page.setViewportSize({width:320,height:640});await noOverflow();await page.setViewportSize({width:390,height:844});
  await tab('resources');await noOverflow();
  await tab('overview');await snap('10-overview-mobile');
  await page.locator('#edit-endpoint').click();await noOverflow();await snap('15-endpoint-editor-mobile');await page.locator('#cancel-endpoint').click();
  await tab('connections');await snap('11-connections-mobile');
  await changeCredential(true);
  await page.locator('#new').click();await noOverflow();await snap('12-new-http-mobile');await page.locator('#cancel').click();
  await page.setViewportSize({width:320,height:640});await noOverflow();
  await page.setViewportSize({width:390,height:844});
  count=writes.length;
  await cloud.getByRole('button',{name:'停用',exact:true}).click();
  assert.equal(await page.locator('#confirm-title').textContent(),'停用接入');
  await noOverflow();await snap('19-disable-confirm-mobile');
  await page.locator('#confirm-cancel').click();assert.equal(writes.length,count);
  await cloud.getByRole('button',{name:'停用',exact:true}).click();
  await page.locator('#confirm-submit').click();
  await page.waitForFunction(()=>[...document.querySelectorAll('#connections tr')].some(row=>row.textContent.includes('CloudCLI')&&row.textContent.includes('已停用')));
  assert.equal(writes.length,count+1);
  assert(await page.locator('#toast').isVisible());
  await snap('20-success-toast-mobile');
  const remove=cloud.getByRole('button',{name:'删除',exact:true});
  await remove.click();
  await page.locator('#confirm-dialog').waitFor();
  assert.match(await page.locator('#confirm-target').innerText(),/CloudCLI/);
  assert(await page.locator('#cleanup-option').isHidden());
  await noOverflow();
  await page.locator('#confirm-cancel').click();
  await page.setViewportSize({width:1440,height:900});
  const deletion='**/api/connections/*/delete';
  await page.route(deletion,route=>route.fulfill({status:409,json:{error:'删除预览已失效'}}));
  await remove.click();
  await page.locator('#confirm-submit').click();
  await page.getByText(/删除预览已失效/).waitFor();
  assert(await page.locator('#confirm-submit').isDisabled());
  await page.locator('#confirm-cancel').click();
  await page.unroute(deletion);
  await page.setViewportSize({width:390,height:844});
  await page.locator('#connection-status').selectOption('disabled');assert.equal(await page.locator('#connections tr').count(),1);
  await page.locator('#connection-status').selectOption('');
  await remove.click();
  await page.locator('#confirm-submit').click();
  await cloud.waitFor({state:'detached'});
  await page.getByText('接入已删除',{exact:true}).first().waitFor();
  await tab('logs');
  const deleted=page.locator('#logs .log-entry').filter({hasText:'接入已删除'});
  await deleted.waitFor();
  assert.match(await deleted.innerText(),/CloudCLI 测试接入/);
  assert.match(await deleted.innerText(),/未关联 Git 工作区/);
  await noOverflow();await snap('21-logs-mobile');
  const shortId=(await deleted.locator('.log-id').innerText()).slice(-8);
  await page.locator('#log-search').fill(shortId);
  await page.locator('#log-category').selectOption('接入管理');
  assert(await deleted.isVisible());
  await page.locator('#log-category').selectOption('安全设置');
  assert(await deleted.isHidden());
  await page.locator('#log-category').selectOption('');
  await page.locator('#log-search').fill('接入已删除');
  assert.equal(await page.locator('#logs .log-entry').count(),1);
  await page.locator('#log-search').fill('');
  await page.setViewportSize({width:1440,height:900});
  await page.locator('#log-search').blur();
  await noOverflow();await snap('22-logs-desktop');
  await page.setViewportSize({width:390,height:844});

  await tab('settings');await noOverflow();await snap('13-settings-mobile');
  const newPassword='new-browser-password-'+'x'.repeat(32);
  await page.locator('#current-password').fill(adminToken);await page.locator('#new-password').fill(newPassword);await page.locator('#confirm-password').fill(newPassword);
  await page.locator('#password-form button').click();await page.locator('#auth').waitFor({state:'visible'});
  await centered();await page.locator('#admin-token').fill(newPassword);await page.locator('#login').click();
  await page.locator('#dashboard').waitFor({state:'visible'});assert(await page.locator('#panel-overview').isVisible());
  await page.locator('#logout').click();await page.locator('#auth').waitFor({state:'visible'});
  assert(proxyHits.some(hit=>hit.path==='/api/admin/login'&&hit.method==='POST'));
  assert(!proxyHits.some(hit=>hit.path==='/admin/admin.js'||hit.path==='/admin.js'||(hit.path==='/admin'&&hit.query)),'no separate script request or credential URL');
  assert.deepEqual(errors,[]);assert.deepEqual(nativeDialogs,[],'browser-native dialog must never open');assert.equal(await page.evaluate(()=>window.__nativeInvalidCount),0,'no native validation event');
  console.log('PASS: exact /admin reverse proxy with both JS routes denied, CSP blocked-script fail-closed, centered desktop/mobile login, wrong password, password toggle, keyboard tabs, six isolated panels, CRUD, filters, modal credential handling, responsive geometry, logs, compact home endpoint editor/save/cancel/clear, no endpoint card under resources, fallback/copy, 32 default and 48 configured concurrency, custom confirmation cancel/error/pending/rotation/disable, toast, zero native dialogs/validation bubbles, resource settings, session management filters/confirmation/cancel/single/batch/account/all and persisted recovery policy UI, password change and logout');
}catch(error){
  if(page)await page.screenshot({path:join(output,'failure.png'),fullPage:true}).catch(()=>{});
  throw error;
}finally{await browser?.close();if(proxy?.listening)await new Promise(resolve=>proxy.close(resolve));await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
