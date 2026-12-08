import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGitService, gitTools } from './native-git.mjs';
import { serve } from './cnb-mcp-proxy.mjs';

if (process.argv[2] === '--fixture-server') {
  // Only this test entry point can substitute a local transport.
  const settings = [
    '-c', 'protocol.file.allow=always',
    '-c', 'url.' + pathToFileURL(process.argv[3]).href + '.insteadOf=https://cnb.cool/offline/project.git',
  ];
  await serve({ gitService: await createGitService({ extraSettings: settings }) });
} else {
  await test();
}

async function test() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'cnb-offline-'));
  const source = join(dir, 'source');
  const remote = join(dir, 'remote.git');
  const root = join(dir, 'workspaces');
  const fixture = 'offline-fixture-cnb-token';
  const env = {
    PATH: process.env.PATH, HOME: dir, CNB_TOKEN: fixture,
    CNB_API_ENDPOINT: 'https://api.cnb.cool', CNB_GIT_WORKSPACE_ROOT: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const exec = (command, args, options = {}) => execFileSync(command, args, {
    cwd: dir, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options,
  });
  const git = (...args) => exec('git', args);
  let child;
  let timer;
  try {
    await fs.mkdir(root);
    git('init', '--initial-branch=main', source);
    await fs.writeFile(join(source, 'hello.txt'), 'hello\n');
    await fs.symlink('../outside', join(source, 'link'));
    git('-C', source, 'add', '.');
    git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'seed');
    git('clone', '--bare', source, remote);
    git('-C', source, 'remote', 'add', 'origin', 'https://cnb.cool/offline/project.git');

    const credentials = exec('git', ['-c', 'credential.helper=',
      '-c', 'credential.https://cnb.cool.helper=!cnb git-credential',
      '-c', 'credential.https://cnb.cool.useHttpPath=true', 'credential', 'fill'], {
      cwd: source, input: 'protocol=https\nhost=cnb.cool\npath=offline/project.git\n\n',
    });
    assert(credentials.includes('username=cnb\n') && credentials.includes('password=' + fixture + '\n'),
      'Official helper must resolve the fixture token from a repository remote');

    const baseline = spawn('cnb', ['mcp', '--host', 'cnb.cool'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const init = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'offline-ci', version: '1' } };
    function connect(process) {
      let id = 0;
      const pending = new Map();
      const lines = createInterface({ input: process.stdout });
      lines.on('line', line => {
        assert(!line.includes(fixture), 'Credential appeared in MCP output');
        const result = JSON.parse(line);
        pending.get(result.id)?.(result);
        pending.delete(result.id);
      });
      process.stdin.on('error', () => {});
      return (method, params, notification = false) => new Promise(resolve => {
        const request = { jsonrpc: '2.0', method, params };
        if (!notification) {
          request.id = ++id;
          pending.set(id, resolve);
        }
        process.stdin.write(JSON.stringify(request) + '\n');
        if (notification) resolve();
      });
    }

    timer = setTimeout(() => {
      baseline.kill();
      child?.kill();
      console.error('Offline MCP test timed out');
      process.exit(1);
    }, 60_000);

    const direct = connect(baseline);
    const originalInit = await direct('initialize', init);
    await direct('notifications/initialized', {}, true);
    const original = (await direct('tools/list', {})).result.tools;
    baseline.stdin.end();
    await once(baseline, 'close');

    child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--fixture-server', remote],
      { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const request = connect(child);
    assert.deepEqual((await request('initialize', init)).result, originalInit.result);
    await request('notifications/initialized', {}, true);
    const tools = (await request('tools/list', {})).result.tools;
    assert.deepEqual(tools, [...original, ...gitTools]);

    const help = { name: 'cnb_run', arguments: { args: ['git', '--help'] } };
    const official = (await request('tools/call', help)).result;
    assert(!official.isError && JSON.stringify(official).includes('list-branches'));

    async function call(op, args, error) {
      const response = await request('tools/call', { name: 'cnb_git_' + op, arguments: args });
      assert(response.result, JSON.stringify(response));
      const { isError, content } = response.result;
      if (error) {
        assert(isError, JSON.stringify(response));
        assert.match(content[0].text, error);
        return;
      }
      assert(!isError, content[0].text);
      return JSON.parse(content[0].text);
    }

    await call('clone', { repo: 'https://example.test/path' }, /repository slug/);
    const { id, defaultBranch } = await call('clone', { repo: 'offline/project' });
    assert.equal(defaultBranch, 'main');
    const { id: second } = await call('clone', { repo: 'offline/project' });
    const active = call('clone', { repo: 'offline/project' });
    await call('clone', { repo: 'offline/project' }, /Another Git operation/);
    const { id: third } = await active;
    const { id: fourth } = await call('clone', { repo: 'offline/project' });
    const { id: fifth } = await call('clone', { repo: 'offline/project' });
    const listed = await call('list_workspaces', {});
    assert.equal(listed.total, 5);
    assert(listed.workspaces.some(item => item.id === fifth && item.repo === 'offline/project'));
    await call('cleanup', { id: third });
    await call('cleanup', { id: fourth });
    await call('cleanup', { id: fifth });
    assert.equal((await call('read', { id, path: 'hello.txt' })).content, 'hello\n');
    await call('write', { id, path: 'hello.txt', content: 'a' }, /working branch/);
    await call('checkout', { id, branch: 'main', from: 'main' }, /working branch/);
    await call('checkout', { id, branch: 'mcp/missing' }, /Local branch does not exist/);
    await call('checkout', { id, branch: 'mcp/release/test', from: 'main' }, /working branch/);
    await call('fetch', { id, branch: '--upload-pack=x' }, /Invalid branch/);
    await call('fetch', { id, branch: 'missing' }, /Remote branch does not exist/);
    for (const workspace of [id, second]) {
      await call('checkout', { id: workspace, branch: 'mcp/issue-3', from: 'main' });
    }
    for (const path of ['../outside', '.Git/config', '/tmp/secret', 'link', 'link/child']) {
      await call('read', { id, path }, /relative file path|Only regular files/);
      await call('write', { id, path, content: 'a' }, /relative file path|Only regular files/);
    }

    await call('write', { id, path: 'hello.txt', content: fixture }, /credential/);
    await call('apply_patch', { id, patch: 'diff --git a/link b/link\nnew file mode 120000\n' }, /regular text patches/);
    await call('apply_patch', { id, patch: 'diff --git a/.git/config b/.git/config\n--- a/.git/config\n+++ b/.git/config\n@@ -1 +1 @@\n-x\n+y\n' }, /relative file path/);
    await call('apply_patch', { id, patch: '--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-wrong\n+new\n' }, /patch does not apply|Patch is invalid/);
    await call('apply_patch', { id, patch: '--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-hello\n+new\n' });
    assert.match((await call('diff', { id })).diff, /\+new/);
    await call('write', { id, path: 'extra/next.txt', content: 'untracked\n' });
    assert.match((await call('status', { id })).status, /\?\? extra\/next.txt/);
    await call('checkout', { id, branch: 'mcp/other', from: 'main' }, /Commit or clean up/);
    await call('commit', { id, message: 'change hello', paths: ['hello.txt'] });
    await call('commit', { id, message: 'no changes', paths: ['hello.txt'] }, /No changes to commit/);
    const pushed = await call('push', { id });
    assert.equal(git('--git-dir=' + remote, 'show', 'mcp/issue-3:hello.txt'), 'new\n');
    assert.equal(git('--git-dir=' + remote, 'rev-parse', 'mcp/issue-3').trim(), pushed.sha);
    assert.equal(git('--git-dir=' + remote, 'show', 'main:hello.txt'), 'hello\n');
    assert.match((await call('status', { id })).status, /\?\? extra\/next.txt/);
    await call('write', { id, path: '说明.txt', content: '中文 UTF-8\n' });
    assert.equal((await call('read', { id, path: '说明.txt' })).content, '中文 UTF-8\n');
    await call('commit', { id, message: 'add new files', paths: ['extra/next.txt', '说明.txt'] });
    await call('checkout', { id, branch: 'mcp/other', from: 'main' });
    await call('checkout', { id, branch: 'mcp/issue-3' });

    await call('write', { id: second, path: 'hello.txt', content: 'diverged\n' });
    await call('commit', { id: second, message: 'parallel change', paths: ['hello.txt'] });
    await call('push', { id: second }, /Remote has diverged or advanced/);
    const fetched = await call('fetch', { id: second, branch: 'mcp/issue-3' });
    assert.equal(fetched.sha, pushed.sha);

    git('--git-dir=' + remote, 'symbolic-ref', 'HEAD', 'refs/heads/mcp/issue-3');
    await call('push', { id }, /default branch is prohibited/);
    await call('cleanup', { id }, /local changes|preservation/);
    await call('cleanup', { id, force: true });
    await call('status', { id }, /Unknown workspace/);
    child.stdin.end();
    assert.equal((await once(child, 'close'))[0], 0);
    assert.deepEqual(await fs.readdir(root), []);
    console.log('PASS: official CLI parity and credential helper; native Git lifecycle, branch protection, non-fast-forward, path and credential guards');
  } finally {
    clearTimeout(timer);
    child?.kill();
    await fs.rm(dir, { recursive: true, force: true });
  }
}
