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
let browser,gateway;
try{
  await fs.mkdir(output,{recursive:true});
  gateway=await createGateway({root,keyHex:'45'.repeat(32),adminToken,publicUrl:'https://cnb-mcp.example.test/mcp',launch:env=>spawn(process.execPath,['-e',"require('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.env.HEALTH_LISTEN_ADDR.split(':')[1]),'127.0.0.1')"],{env,detached:true,stdio:'ignore'})});
  gateway.server.listen(0,'127.0.0.1');await once(gateway.server,'listening');
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1320,height:960},deviceScaleFactor:1});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+gateway.server.address().port);
  await page.screenshot({path:join(output,'admin-login.png')});
  await page.locator('#admin-token').fill(adminToken);
  await page.locator('#login').click();
  await page.locator('#dashboard').waitFor({state:'visible'});
  async function addHttp(name){
    await page.locator('#new').click();
    await page.locator('#type').selectOption('http');
    await page.locator('#name').fill(name);
    await page.locator('#cnb').fill('synthetic-cnb-'+name);
    await page.locator('#entry-form button[type=submit]').click();
    await page.locator('#issued').waitFor({state:'visible'});
    assert.equal((await page.locator('#issued-token').inputValue()).length,43);
    assert.equal(await page.locator('#mcp-url').textContent(),'https://cnb-mcp.example.test/mcp');
    await page.locator('#hide-issued').click();
    assert.equal(await page.locator('#issued-token').inputValue(),'');
    await page.getByRole('row').filter({hasText:name}).waitFor();
  }
  await addHttp('CloudCLI 测试接入');
  await addHttp('Agent OS 测试接入');
  await page.locator('#new').click();
  await page.locator('#type').selectOption('tunnel');
  await page.locator('#name').fill('开发组测试 Tunnel');
  await page.locator('#tunnel-id').fill('tunnel_fixture_alpha');
  await page.locator('#runtime').fill('synthetic-runtime');
  await page.locator('#cnb').fill('synthetic-cnb-tunnel');
  await page.locator('#entry-form button[type=submit]').click();
  const tunnel=page.getByRole('row').filter({hasText:'开发组测试 Tunnel'});
  await tunnel.waitFor();
  // Only synthetic health checks; refresh without waiting for the poll.
  for(let i=0;i<10;i++){
    await page.locator('#refresh').click();await page.waitForTimeout(200);
    if((await tunnel.innerText()).includes('就绪'))break;
  }
  assert((await tunnel.innerText()).includes('就绪'));
  await page.locator('#limit').fill('3');
  await page.locator('#limit-form button').click();
  await page.waitForFunction(()=>document.querySelector('#gate-state').textContent.includes('/ 3'));
  await page.screenshot({path:join(output,'dashboard-desktop.png'),fullPage:true});
  await page.locator('#new').click();
  await page.locator('#type').selectOption('http');
  await page.screenshot({path:join(output,'new-http-connection.png'),fullPage:true});
  await page.locator('#cancel').click();
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:join(output,'dashboard-mobile.png'),fullPage:true});
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('row').filter({hasText:'CloudCLI 测试接入'}).getByRole('button',{name:'停用',exact:true}).click();
  await page.waitForFunction(()=>[...document.querySelectorAll('#connections tr')].some(row=>row.textContent.includes('CloudCLI')&&row.textContent.includes('已停用')));
  await page.locator('#current-password').fill(adminToken);
  const newPassword='new-browser-password-'+ 'x'.repeat(32);
  await page.locator('#new-password').fill(newPassword);await page.locator('#confirm-password').fill(newPassword);
  await page.locator('#password-form button').click();
  await page.locator('#auth').waitFor({state:'visible'});
  await page.locator('#admin-token').fill(newPassword);await page.locator('#login').click();
  await page.locator('#dashboard').waitFor({state:'visible'});
  await page.locator('#logout').click();await page.locator('#auth').waitFor({state:'visible'});
  assert.deepEqual(errors,[]);
  console.log('PASS: actual admin page login, two HTTP accounts, Tunnel entry, resource setting, independent disable, desktop/mobile screenshots. Synthetic test data only.');
}finally{await browser?.close();await gateway?.close();await fs.rm(root,{recursive:true,force:true});}
