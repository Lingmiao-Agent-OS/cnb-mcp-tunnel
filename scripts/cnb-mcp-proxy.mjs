import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquireGate } from './request-gate.mjs';
import { createGitService, gitTools } from './native-git.mjs';

const maxLine = 2 * 1024 * 1024;

export async function* messages(stream) {
  let fragments = [];
  let size = 0;
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const segment = chunk.subarray(start, newline < 0 ? undefined : newline);
      size += segment.length;
      if (size > maxLine) throw new Error('MCP message exceeds limit');
      fragments.push(segment);
      if (newline < 0) break;
      const line = Buffer.concat(fragments).toString('utf8').trim();
      if (line) yield line;
      fragments = [];
      size = 0;
      start = newline + 1;
    }
  }
  if (size) throw new Error('Incomplete MCP message');
}

function send(stream, message) {
  return new Promise((resolve, reject) => {
    stream.write(message + '\n', error => error ? reject(error) : resolve());
  });
}

export async function serve({ gitService, cli = 'cnb' } = {}) {
  const git = gitService ?? await createGitService();
  const upstream = spawn(cli, ['mcp', '--host', process.env.CNB_HOST || 'cnb.cool'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  // A write callback or the child close event reports broken pipes.
  upstream.stdin.on('error', () => {});
  process.stdout.on('error', () => {});
  const listed = new Map();
  let nativeResponse;
  let closing = false;
  const gateAbort = new AbortController();
  const leases = new Map();
  function release(id) { leases.get(id)?.(); leases.delete(id); }

  function stop() {
    closing = true;
    gateAbort.abort();
    process.stdin.destroy();
    upstream.kill();
  }

  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const upstreamExit = once(upstream, 'close');
  // Spawn failures are observed either here or by the input loop.
  upstreamExit.catch(stop);

  async function clientToUpstream() {
    for await (const line of messages(process.stdin)) {
      const request = JSON.parse(line);
      if (request.method === 'tools/list' && Object.hasOwn(request, 'id')) {
        if (listed.size >= 64) {
          await send(process.stdout, JSON.stringify({
            jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Too many pending tool lists.' },
          }));
          continue;
        }
        listed.set(request.id, !request.params?.cursor);
      }
      if (process.env.CNB_MCP_GATE_SOCKET && request.method === 'tools/call' && Object.hasOwn(request, 'id')) {
        if (leases.has(request.id)) throw new Error('Duplicate pending request ID');
        try {
          const lease = await acquireGate(process.env.CNB_MCP_GATE_SOCKET,{signal:gateAbort.signal,onLost:stop});
          if (closing) { lease(); break; }
          leases.set(request.id,lease);
        } catch {
          if(closing) break;
          await send(process.stdout,JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32000,message:'Global MCP capacity unavailable; retry later'}}));
          continue;
        }
      }
      if (request.method === 'tools/call' && Object.hasOwn(request, 'id') &&
          gitTools.some(tool => tool.name === request.params?.name)) {
        const reply = result => send(process.stdout, JSON.stringify({
          jsonrpc: '2.0', id: request.id, result,
        }));
        if (nativeResponse) {
          await reply({ isError: true, content: [{ type: 'text', text: 'Another Git operation is in progress.' }] });
          release(request.id);
        } else {
          nativeResponse = git.call(request.params.name, request.params.arguments ?? {})
            .then(reply)
            .catch(stop)
            .finally(() => { release(request.id); nativeResponse = undefined; });
        }
        continue;
      }
      await send(upstream.stdin, line);
    }
    upstream.stdin.end();
  }

  async function upstreamToClient() {
    for await (const line of messages(upstream.stdout)) {
      const response = JSON.parse(line);
      if (!response.method && Object.hasOwn(response,'id')) release(response.id);
      if (!response.method && listed.has(response.id)) {
        const includeNative = listed.get(response.id);
        listed.delete(response.id);
        if (includeNative && Array.isArray(response.result?.tools)) {
          const names = new Set(response.result.tools.map(tool => tool.name));
          if (gitTools.some(tool => names.has(tool.name))) throw new Error('Duplicate MCP tool name');
          response.result.tools.push(...gitTools);
          await send(process.stdout, JSON.stringify(response));
          continue;
        }
      }
      await send(process.stdout, line);
    }
  }

  try {
    const client = clientToUpstream();
    const server = upstreamToClient();
    await Promise.all([client, server.then(() => process.stdin.destroy())]);
    const [status] = await upstreamExit;
    if (!closing && status !== 0) throw new Error('CNB MCP exited');
    await nativeResponse;
  } catch (error) {
    if (!closing || error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
  } finally {
    stop();
    await upstreamExit.catch(() => {});
    await git.close();
    for(const id of leases.keys()) release(id);
  }
}
