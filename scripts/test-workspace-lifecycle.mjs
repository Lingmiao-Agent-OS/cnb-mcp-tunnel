import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitService } from './native-git.mjs';

// Real local Git repositories only. No official CLI, external network, or tokens.
const root = await fs.mkdtemp(join(tmpdir(), 'cnb-git-lifecycle-'));
const source = join(root, 'source');
const remote = join(root, 'remote.git');
const workdir = join(root, 'workspaces');
const oldRoot = process.env.CNB_GIT_WORKSPACE_ROOT;
process.env.CNB_GIT_WORKSPACE_ROOT = workdir;
const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const settings = ['-c', 'protocol.file.allow=always', '-c', 'url.' + pathToFileURL(remote).href + '.insteadOf=https://cnb.cool/offline/project.git'];
let clock = 1_000_000;
let service;
async function call(op, args = {}, error) {
  const result = await service.call('cnb_git_' + op, args);
  if (error) {
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match(result.content[0].text, error);
    return;
  }
  assert(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const clone = async () => (await call('clone', { repo: 'offline/project' })).id;
const branch = (id, name, from = 'main') => call('checkout', { id, branch: name, from });
try {
  await fs.mkdir(workdir);
  git('init', '--initial-branch=main', source);
  await fs.writeFile(join(source, 'hello.txt'), 'hello\n');
  await fs.writeFile(join(source, '.gitignore'), '*.local\n');
  git('-C', source, 'add', '.');
  git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'seed');
  git('clone', '--bare', source, remote);
  service = await createGitService({ extraSettings: settings, now: () => clock, idleTtlSeconds: 60, quotaMiB: 32 });

  // More than four concurrent checkouts, pagination and rediscovery.
  const [saved, dirty, ahead, hidden, detached, ignored] = await (async () => {
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await clone());
    return ids;
  })();
  const listed = await call('list_workspaces', { limit: 2 });
  assert.equal(listed.total, 6);
  assert.equal(listed.nextOffset, 2);
  assert(listed.diskBytes > 0 && listed.quotaBytes === 32 * 1024 * 1024);
  assert.equal((await call('list_workspaces', { offset: 2, limit: 2 })).workspaces.length, 2);
  assert.equal((await call('list_workspaces', { verifyRemote: true, limit: 1 })).workspaces[0].remoteState, 'saved');
  await call('list_workspaces', { verifyRemote: true, limit: 4 }, /at most 3/);
  await call('gc', { dryRun: 'false' }, /boolean/);
  await branch(saved, 'mcp/saved');
  await call('write', { id: saved, path: 'hello.txt', content: 'saved\n' });
  await call('commit', { id: saved, message: 'save', paths: ['hello.txt'] });
  await call('push', { id: saved });
  await branch(dirty, 'mcp/dirty');
  await call('write', { id: dirty, path: 'untracked.txt', content: 'keep me' });
  await branch(ahead, 'mcp/ahead');
  await call('write', { id: ahead, path: 'hello.txt', content: 'not pushed\n' });
  await call('commit', { id: ahead, message: 'local only', paths: ['hello.txt'] });
  await branch(hidden, 'mcp/hidden');
  await call('write', { id: hidden, path: 'hello.txt', content: 'hidden commit\n' });
  await call('commit', { id: hidden, message: 'hidden branch', paths: ['hello.txt'] });
  await branch(hidden, 'mcp/current');
  await call('push', { id: hidden });
  await branch(ignored, 'mcp/ignored');
  await call('push', { id: ignored });
  await call('write', { id: ignored, path: 'secret.local', content: 'ignored local file' });

  assert.equal((await call('gc')).totalCandidates, 0);
  clock += 61_000;
  const preview = await call('gc', { limit: 3 });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.removed, 0);
  assert.equal(preview.checked.find(w => w.id === saved).safeToRemove, true);
  assert.equal(preview.checked.find(w => w.id === dirty).dirty, true);
  assert.equal(preview.checked.find(w => w.id === ahead).safeToRemove, false);
  const cleaned = await call('gc', { dryRun: false, limit: 3 });
  assert.equal(cleaned.removed, 1);
  assert.equal(cleaned.nextOffset, 2);
  await call('status', { id: saved }, /Unknown workspace/);
  await call('cleanup', { id: dirty }, /local changes|preservation/);
  await call('cleanup', { id: ahead }, /local changes|preservation/);
  await call('cleanup', { id: hidden }, /local changes|preservation/);
  await call('cleanup', { id: ignored }, /local changes|preservation/);
  // The detached, unchanged checkout is still eligible; other active IDs have
  // been touched by the cleanup attempts, so clone only reclaims this idle one.
  const nextClone = await call('clone', { repo: 'offline/project' });
  const newest = nextClone.id;
  assert.deepEqual(nextClone.reclaimed, [detached]);
  await call('status', { id: detached }, /Unknown workspace/);
  assert.equal((await call('list_workspaces')).total, 5);
  // A remote failure must not authorize even a pristine checkout.
  await fs.rename(remote, remote + '.offline');
  await call('cleanup', { id: newest }, /local changes|preservation/);
  await fs.rename(remote + '.offline', remote);
  // A branch verified by list can be deleted or advanced after that snapshot.
  await branch(newest, 'mcp/stale');
  await call('push', { id: newest });
  const confirmed = await call('list_workspaces', { offset: 4, limit: 1, verifyRemote: true });
  assert.equal(confirmed.workspaces[0].id, newest);
  assert.equal(confirmed.workspaces[0].safeToRemove, true);
  git('--git-dir=' + remote, 'update-ref', '-d', 'refs/heads/mcp/stale');
  await call('cleanup', { id: newest }, /preservation/);
  await call('push', { id: newest });
  await call('cleanup', { id: newest });
  await call('cleanup', { id: ahead, force: true });
  await call('status', { id: ahead }, /Unknown workspace/);
  await service.close();

  // With automatic GC disabled, even an idle saved workspace is retained.
  service = await createGitService({ extraSettings: settings, now: () => clock, quotaMiB: 1, idleTtlSeconds: 0 });
  const kept = await clone();
  clock += 86_401_000;
  const additional = await call('clone', { repo: 'offline/project' });
  assert.deepEqual(additional.reclaimed, []);
  await call('cleanup', { id: additional.id });
  // A soft-budget rejection rolls back only the new clone directory.
  await fs.writeFile(join(source, 'large.bin'), Buffer.alloc(2 * 1024 * 1024, 97));
  git('-C', source, 'add', '.');
  git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'large');
  git('-C', source, 'push', remote, 'main');
  await call('clone', { repo: 'offline/project' }, /disk budget reached/);
  assert.equal((await call('list_workspaces')).total, 1);
  assert.equal((await call('read', { id: kept, path: 'hello.txt' })).content, 'hello\n');
  await service.close();
  service = undefined;
  assert.deepEqual(await fs.readdir(workdir), []);
  // Gateway mode preserves IDs, dirty files and local commits across graceful restart.
  const persistentRoot = join(root, 'persistent');
  service = await createGitService({ extraSettings: settings, persistentRoot, quotaMiB: 32, idleTtlSeconds: 0 });
  const persistentId = await clone();
  await branch(persistentId, 'mcp/persist');
  await call('write', { id: persistentId, path: 'hello.txt', content: 'local commit\n' });
  const committed = await call('commit', { id: persistentId, message: 'local commit', paths: ['hello.txt'] });
  await call('write', { id: persistentId, path: 'dirty.txt', content: 'dirty data' });
  await service.close();
  service = await createGitService({ extraSettings: settings, persistentRoot, quotaMiB: 32, idleTtlSeconds: 0 });
  assert.equal((await call('list_workspaces')).workspaces[0].head, committed.sha);
  assert.equal((await call('read', { id: persistentId, path: 'dirty.txt' })).content, 'dirty data');
  await call('cleanup', { id: persistentId }, /local changes|preservation/);
  await assert.rejects(service.prepareRemoval([persistentId]));
  await fs.unlink(join(persistentRoot,persistentId,'dirty.txt'));
  await assert.rejects(service.prepareRemoval([persistentId]));
  await call('push',{id:persistentId});
  const cleanup=await service.prepareRemoval([persistentId]);
  await cleanup();
  assert.equal((await call('list_workspaces')).total,0);
  await service.close();
  service = undefined;
  service = await createGitService({ extraSettings: settings, persistentRoot: join(root, 'other-account'), quotaMiB: 32, idleTtlSeconds: 0 });
  await call('status', { id: persistentId }, /Unknown workspace/);
  await service.close();
  service = undefined;
  console.log('PASS: persistent workspaces survive restart and separate roots do not share IDs');
  console.log('PASS: unlimited-count workspaces, rediscovery, pagination, dry-run, ignored/dirty/unpushed/multi-branch protection, idle GC, remote failure, force cleanup and quota rollback');
} finally {
  await service?.close();
  if (oldRoot === undefined) delete process.env.CNB_GIT_WORKSPACE_ROOT;
  else process.env.CNB_GIT_WORKSPACE_ROOT = oldRoot;
  await fs.rm(root, { recursive: true, force: true });
}
