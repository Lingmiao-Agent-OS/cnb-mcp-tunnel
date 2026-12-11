import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A lease is an open Unix socket. A worker crash releases its lease; no
// command, credentials, or tool arguments ever cross this socket.
export async function createGate({ limit = 32, maxQueued = 128 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 128) throw new Error('Invalid global concurrency limit');
  const dir = await fs.mkdtemp(join(tmpdir(), 'cnb-gate-'));
  const path = join(dir, 'gate.sock');
  const active = new Set(), queued = [], sockets = new Set();
  let closing = false;
  function drain() {
    while (!closing && active.size < limit && queued.length) {
      const socket = queued.shift();
      if (socket.destroyed) continue;
      active.add(socket);
      socket.write('ok\n');
    }
  }
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', () => socket.destroy()); // no request payload accepted
    socket.once('close', () => {
      sockets.delete(socket); active.delete(socket);
      const i = queued.indexOf(socket); if (i >= 0) queued.splice(i, 1);
      drain();
    });
    if (closing || (active.size >= limit && queued.length >= maxQueued)) return socket.end('busy\n');
    queued.push(socket); drain();
  });
  try { server.listen(path); await once(server, 'listening'); }
  catch (e) { await fs.rm(dir, {recursive:true, force:true}); throw e; }
  return {
    path,
    stats: () => ({ active: active.size, queued: queued.length, limit }),
    setLimit(value) {
      if (!Number.isInteger(value) || value < 1 || value > 128) throw new Error('Invalid global concurrency limit');
      limit = value; drain();
    },
    async close() {
      closing = true;
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      await fs.rm(dir, { recursive:true, force:true });
    },
  };
}

export function acquireGate(path, { signal, timeoutMs = 60000, onLost = () => {} } = {}) {
  if (!path) return Promise.resolve(() => {});
  if (signal?.aborted) return Promise.reject(new Error('Cancelled'));
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let granted = false, released = false, settled = false, received = '';
    const timer = setTimeout(() => fail(), timeoutMs);
    function clear() { clearTimeout(timer); signal?.removeEventListener('abort', fail); }
    function fail() {
      if (settled) return;
      settled = true; released = true; clear(); socket.destroy();
      reject(new Error('Global MCP capacity unavailable; retry later'));
    }
    function release() { if (released) return; released = true; clear(); socket.destroy(); }
    signal?.addEventListener('abort', fail, { once: true });
    socket.on('error', () => { if (!granted) fail(); else if (!released) { release(); onLost(); } });
    socket.once('close', () => { if (!granted) fail(); else if (!released) { release(); onLost(); } });
    socket.on('data', chunk => {
      if (granted) return;
      received += chunk.toString('utf8');
      if (received.length > 16 || (received.includes('\n') && received !== 'ok\n')) return fail();
      if (received === 'ok\n') {
        granted = settled = true; clear(); resolve(release);
      }
    });
  });
}
