import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { createGateway } from './gateway.mjs';

const root=await fs.mkdtemp(join(tmpdir(),'gateway-ui-'));
const output=process.env.UI_OUTPUT||'gateway-ui-screenshots';
const adminToken='browser-fixture-'+'a'.repeat(32);
let browser,gateway,page;
try{
  await fs.mkdir(output,{recursive:true});
  gateway=await createGateway({root,keyHex:'45'.repeat(32),adminToken,publicUrl:null,launch:env=>spawn(process.execPath,['-e',"require('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.env.HEALTH_LISTEN_ADDR.split(':')[1]),'127.0.0.1')"],{env,detached:true,stdio:'ignore'})});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:1});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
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
  await page.goto('http://127.0.0.1:'+gateway.server.address().port+'/admin');
  await centered();await snap('01-login-desktop');
  await page.setViewportSize({width:390,height:844});await centered();await snap('02-login-mobile');
  await page.setViewportSize({width:320,height:640});await centered();
  await page.setViewportSize({width:1440,height:900});
  await page.locator('#admin-token').fill('wrong-password-for-test');
  await page.locator('#login').click();await page.waitForFunction(()=>document.querySelector('#login-message').textContent.length>0);
  assert(await page.locator('#dashboard').isHidden());assert(await page.locator('#login-message').isVisible());
  await page.locator('#admin-token').fill(adminToken);
  await page.locator('#toggle-password').click();assert.equal(await page.locator('#admin-token').getAttribute('type'),'text');
  await page.locator('#toggle-password').click();assert.equal(await page.locator('#admin-token').getAttribute('type'),'password');
  await page.locator('#admin-token').press('Enter');await page.locator('#dashboard').waitFor({state:'visible'});
  assert(await page.locator('#auth').isHidden());assert(await page.locator('#panel-overview').isVisible());
  const fallback=new URL(page.url()).origin+'/mcp';
  assert.equal(await page.locator('#overview-endpoint').textContent(),fallback);
  assert((await page.locator('#overview-endpoint-state').textContent()).includes('参考'));
  assert.equal(await page.locator('#overview-active').textContent(),'0 / 32');
  await snap('03-overview-empty');
  await tab('resources');assert.equal(await page.locator('#limit').inputValue(),'32');
  await page.locator('#endpoint-input').fill('http://not-https.example.test/mcp');
  await page.locator('#endpoint-form button[type=submit]').click();
  await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('HTTPS'));
  await page.locator('#endpoint-input').fill('https://cnb-mcp.example.test/mcp');
  await page.locator('#endpoint-form button[type=submit]').click();
  await page.waitForFunction(()=>document.querySelector('#overview-endpoint').textContent==='https://cnb-mcp.example.test/mcp');
  assert((await page.locator('#endpoint-source').textContent()).includes('后台保存'));
  await tab('overview');assert.equal(await page.locator('#overview-endpoint').textContent(),'https://cnb-mcp.example.test/mcp');
  await page.locator('#copy-overview-url').click();
  await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('MCP 地址'));
  await page.locator('#tab-overview').focus();await page.keyboard.press('ArrowRight');
  assert(await page.locator('#panel-connections').isVisible());assert.equal(await page.locator('[role=tabpanel]:visible').count(),1);
  async function addHttp(name){
    await page.locator('#new').click();
    assert.equal(await page.locator('#type').inputValue(),'http');
    await page.locator('#name').fill(name);await page.locator('#cnb').fill('synthetic-cnb-'+name);
    await page.locator('#save-entry').click();
    await page.locator('#issued').waitFor({state:'visible'});
    assert.equal((await page.locator('#issued-token').inputValue()).length,43);
    assert.equal(await page.locator('#mcp-url').textContent(),'https://cnb-mcp.example.test/mcp');
    await page.keyboard.press('Escape');assert(await page.locator('#issued').isVisible(),'one-time credentials should not close accidentally');
    await page.locator('#hide-issued').click();
    assert.equal(await page.locator('#issued-token').inputValue(),'');
    await page.getByRole('row').filter({hasText:name}).waitFor();
  }
  await addHttp('CloudCLI 测试接入');await addHttp('Agent OS 测试接入');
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
  await tab('logs');assert((await page.locator('#logs .log-entry').count())>0);await snap('08-logs-desktop');
  await page.locator('#log-search').fill('no-match');assert(await page.locator('#logs .empty').isVisible());await page.locator('#log-search').fill('');
  await tab('settings');await snap('09-settings-desktop');
  await page.setViewportSize({width:390,height:844});
  await tab('overview');await snap('10-overview-mobile');
  await tab('connections');await snap('11-connections-mobile');
  await page.locator('#new').click();await noOverflow();await snap('12-new-http-mobile');await page.locator('#cancel').click();
  await page.setViewportSize({width:320,height:640});await noOverflow();
  await page.setViewportSize({width:390,height:844});
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('row').filter({hasText:'CloudCLI 测试接入'}).getByRole('button',{name:'停用',exact:true}).click();
  await page.waitForFunction(()=>[...document.querySelectorAll('#connections tr')].some(row=>row.textContent.includes('CloudCLI')&&row.textContent.includes('已停用')));
  await page.locator('#connection-status').selectOption('disabled');assert.equal(await page.locator('#connections tr').count(),1);
  await page.locator('#connection-status').selectOption('');
  await tab('settings');await noOverflow();await snap('13-settings-mobile');
  const newPassword='new-browser-password-'+'x'.repeat(32);
  await page.locator('#current-password').fill(adminToken);await page.locator('#new-password').fill(newPassword);await page.locator('#confirm-password').fill(newPassword);
  await page.locator('#password-form button').click();await page.locator('#auth').waitFor({state:'visible'});
  await centered();await page.locator('#admin-token').fill(newPassword);await page.locator('#login').click();
  await page.locator('#dashboard').waitFor({state:'visible'});assert(await page.locator('#panel-overview').isVisible());
  await page.locator('#logout').click();await page.locator('#auth').waitFor({state:'visible'});
  assert.deepEqual(errors,[]);
  console.log('PASS: centered desktop/mobile login, wrong password, password toggle, keyboard tabs, five isolated panels, CRUD, filters, modal credential handling, responsive geometry, logs, online public URL/fallback/copy, 32 default and 48 configured concurrency, resource settings, password change and logout');
}catch(error){
  if(page)await page.screenshot({path:join(output,'failure.png'),fullPage:true}).catch(()=>{});
  throw error;
}finally{await browser?.close();await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
