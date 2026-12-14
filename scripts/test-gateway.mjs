import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createGateway } from './gateway.mjs';
import { loginAdmin } from './test-admin-helper.mjs';

const root = await fs.mkdtemp(join(tmpdir(), 'cnb-gateway-test-'));
const adminToken = 'fixture-admin-' + 'a'.repeat(40);
const keyHex = '12'.repeat(32);
let gateway, origin, sessionToken;
const children = [];
const launch = env => {
  assert(!env.GATEWAY_MASTER_KEY && !env.GATEWAY_ADMIN_TOKEN);
  children.push({ tunnel: env.CONTROL_PLANE_TUNNEL_ID, token: env.CNB_TOKEN, root: env.CNB_GIT_PERSISTENT_ROOT, health: env.HEALTH_LISTEN_ADDR });
  return spawn(process.execPath, ['-e', "require('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.env.HEALTH_LISTEN_ADDR.split(':')[1]),'127.0.0.1')"], { env, detached: true, stdio: 'ignore' });
};
async function start() {
  gateway = await createGateway({ root, keyHex, adminToken, launch, restartMs: 100 });
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening');
  origin = 'http://127.0.0.1:' + gateway.server.address().port;
  sessionToken=await loginAdmin(origin,adminToken);
}
const call = (path, method = 'GET', body, auth = true) => fetch(origin + path, { method, headers: { ...(auth ? { Authorization: 'Bearer ' + sessionToken } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const entry = n => ({ name: n, tunnelId: 'tunnel_' + n, cnbToken: 'fixture-cnb-' + n, runtimeKey: 'fixture-runtime-' + n, enabled: true });
const state = async () => (await (await call('/api/overview')).json()).connections;
async function waitFor(predicate) {
  for (let i = 0; i < 60; i++) {
    const current = await state(); if (predicate(current)) return current;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.fail('Gateway did not reach expected state');
}
try {
  await start();
  assert.equal((await call('/api/overview', 'GET', undefined, false)).status, 401);
  assert.equal((await call('/')).status, 401);
  assert.equal((await call('/admin')).status, 200);
  const a = await call('/api/connections', 'POST', entry('alpha')); assert.equal(a.status, 201); const { id: alpha } = await a.json();
  const b = await call('/api/connections', 'POST', entry('beta')); assert.equal(b.status, 201);
  assert.equal((await call('/api/connections', 'POST', entry('alpha'))).status, 400);
  await waitFor(cs => cs.length === 2 && cs.every(c => c.status === 'ready'));
  assert.equal(children.length, 2);
  assert.notEqual(children[0].root, children[1].root);
  assert.notEqual(children[0].health, children[1].health);
  assert.equal(children[0].token, 'fixture-cnb-alpha'); assert.equal(children[1].token, 'fixture-cnb-beta');
  const encrypted = await fs.readFile(join(root, 'connections.enc.json'), 'utf8');
  assert(!encrypted.includes('fixture-cnb') && !encrypted.includes('fixture-runtime'));
  const overview = await (await call('/api/overview')).text();
  assert(!overview.includes('fixture-cnb') && !overview.includes('fixture-runtime'));
  assert.equal((await call('/api/connections/' + alpha, 'PATCH', { cnbToken: 'new-token' })).status, 400);
  const path='/api/connections/'+alpha+'/rotate-cnb-token';
  const payload={cnbToken:'fixture-cnb-next',confirmSameAccount:true};
  assert.equal((await call(path,'POST',payload,false)).status,401);
  assert.equal((await call(path,'POST',payload)).status,200);
  await waitFor(rows=>rows.every(row=>row.status==='ready'));
  assert.equal(children.length,3);
  assert.equal(children[2].root,children[0].root);
  assert.equal(children[2].token,payload.cnbToken);
  assert.equal((await call('/api/connections/' + alpha, 'PATCH', { enabled: false })).status, 200);
  await waitFor(cs => cs[0].status === 'disabled' && cs[1].status === 'ready');
  await gateway.close(); gateway = undefined;
  await assert.rejects(createGateway({ root, keyHex: '34'.repeat(32), adminToken, launch }));
  await start();
  await waitFor(cs => cs[0].status === 'disabled' && cs[1].status === 'ready');
  assert.equal(children.length, 4);
  assert.equal(children[3].root, children[1].root);
  console.log('PASS: two concurrent Tunnel processes, isolated credentials/ports/roots, duplicate rejection, admin auth, encrypted store, independent disable and restart');
} finally {
  await gateway?.close();
  await fs.rm(root, { recursive: true, force: true });
}
