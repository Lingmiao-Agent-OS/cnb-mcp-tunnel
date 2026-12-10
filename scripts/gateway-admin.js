'use strict';
const $ = id => document.getElementById(id);
let token = '', editing = null, connections = [];
const showError = error => { $('message').textContent = error.message || '请求失败'; };
async function api(path, method = 'GET', data) {
  const r = await fetch(path, { method, headers: { Authorization: 'Bearer ' + token, ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const result = await r.json();
  if (!r.ok) throw new Error(result.error || '请求失败');
  return result;
}
function button(text, fn) {
  const b = document.createElement('button');
  b.className = 'secondary'; b.textContent = text;
  b.addEventListener('click', () => Promise.resolve(fn()).catch(showError));
  return b;
}
async function refresh() {
  const data = await api('/api/overview');
  connections = data.connections;
  $('total').textContent = connections.length;
  $('ready').textContent = connections.filter(x => x.status === 'ready').length;
  $('enabled').textContent = connections.filter(x => x.enabled).length;
  $('rss').textContent = Math.round(data.processRssBytes / 1048576) + ' MiB';
  $('connections').replaceChildren();
  for (const c of connections) {
    const row = document.createElement('tr');
    for (const value of [c.name, c.tunnelId, ({ready:'就绪',starting:'连接中',retrying:'重连中',disabled:'已停用',stopping:'停止中',blocked:'已阻塞'})[c.status] || c.status]) {
      const td = document.createElement('td'); td.textContent = value; row.append(td);
    }
    row.lastChild.className = c.status === 'ready' ? 'good' : c.enabled ? 'bad' : 'muted';
    const actions = document.createElement('td');
    actions.append(button('编辑', () => edit(c)), button(c.enabled ? '停用' : '启用', async () => {
      if (c.enabled && !window.confirm('仅停止此接入，保留工作区。确认？')) return;
      await api('/api/connections/' + c.id, 'PATCH', { enabled: !c.enabled }); await refresh();
    }));
    row.append(actions); $('connections').append(row);
  }
  $('logs').textContent = data.logs.map(l => l.time + '  ' + (connections.find(c => c.id === l.id)?.name || l.id) + '  ' + l.message).join('\n');
}
function edit(c) {
  editing = c || null;
  $('entry-form').reset();
  $('form-title').textContent = c ? '编辑接入' : '新增 Tunnel';
  $('name').value = c?.name || '';
  $('tunnel-id').value = c?.tunnelId || '';
  $('tunnel-id').disabled = !!c; $('cnb').disabled = !!c;
  $('cnb').required = !c; $('runtime').required = !c;
  $('entry-enabled').checked = c?.enabled ?? true;
  $('proxy-change').checked = !c; $('proxy-change').disabled = !c;
  $('editor').hidden = false;
}
$('login').addEventListener('click', async () => {
  try {
    token = $('admin-token').value; $('admin-token').value = '';
    await refresh(); $('auth').hidden = true; $('dashboard').hidden = false; $('logout').hidden = false; $('message').textContent = '';
  } catch (e) { token = ''; showError(e); }
});
$('logout').addEventListener('click', () => { token = ''; location.reload(); });
$('new').addEventListener('click', () => edit(null));
$('cancel').addEventListener('click', () => { $('entry-form').reset(); $('editor').hidden = true; });
$('refresh').addEventListener('click', () => refresh().catch(showError));
$('entry-form').addEventListener('submit', async event => {
  event.preventDefault();
  const data = { name: $('name').value, enabled: $('entry-enabled').checked };
  if (!editing) Object.assign(data, { tunnelId: $('tunnel-id').value, cnbToken: $('cnb').value });
  if (!editing || $('runtime').value) data.runtimeKey = $('runtime').value;
  if (!editing || $('proxy-change').checked) data.proxy = $('proxy').value;
  try {
    await api(editing ? '/api/connections/' + editing.id : '/api/connections', editing ? 'PATCH' : 'POST', data);
    $('entry-form').reset(); $('editor').hidden = true; $('message').textContent = ''; await refresh();
  } catch (e) { showError(e); }
});
setInterval(() => { if (token && $('dashboard').hidden === false) refresh().catch(showError); }, 10000);
