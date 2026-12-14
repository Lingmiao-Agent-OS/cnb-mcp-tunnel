import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const host = 'cnb.cool';
const textLimit = 128 * 1024;
const MIB = 1024 * 1024;
const exec = promisify(execFile);
const maxPageSize = 25;
const maxRemotePageSize = 3;

function integerSetting(value, name, min, max) {
  const parsed = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : NaN;
  requireThat(Number.isSafeInteger(parsed) && parsed >= min && parsed <= max,
    name + ' must be an integer between ' + min + ' and ' + max + '.');
  return parsed;
}

// GNU du is included in the Debian runtime. Count allocated blocks, including
// .git objects and ignored files, without following repository symlinks.
async function diskBytes(path) {
  try {
    const { stdout } = await exec('du', ['-s', '-B1', '--', path], {
      timeout: 15_000, maxBuffer: textLimit, env: { PATH: process.env.PATH, LC_ALL: 'C' },
    });
    const bytes = Number(/^\d+/.exec(stdout)?.[0]);
    requireThat(Number.isSafeInteger(bytes) && bytes >= 0, 'Workspace usage is unavailable.');
    return bytes;
  } catch {
    throw new ToolError('Workspace usage is unavailable. Check the workspace volume.');
  }
}
const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const pathPart = /^[\p{L}\p{N}_. @+()-]+$/u;
const decoder = new TextDecoder('utf-8', { fatal: true });
const protectedNames = /^(main|master|trunk|develop|development|stable|release|production)(\/|$)/i;

const str = { type: 'string' };
const fields = {
  id: str, repo: str, branch: str, from: str, path: str, content: str, patch: str, message: str,
  paths: { type: 'array', items: str, minItems: 1, maxItems: 32 },
  force: { type: 'boolean' }, dryRun: { type: 'boolean' }, verifyRemote: { type: 'boolean' },
  offset: { type: 'integer', minimum: 0, maximum: 1000000 },
  limit: { type: 'integer', minimum: 1, maximum: maxPageSize },
  minIdleSeconds: { type: 'integer', minimum: 0, maximum: 31536000 },
};

const operations = {
  clone: ['Initialize an isolated shallow checkout of the CNB default branch, opportunistically reclaiming a verified idle workspace. Returns the new ID and any reclaimed IDs.', ['repo']],
  fetch: ['Fetch one CNB branch without changing the working tree.', ['id', 'branch']],
  checkout: ['Switch a clean workspace to an mcp/ branch. Use from to create it from a fetched branch.', ['id', 'branch'], ['from']],
  status: ['Show branch and working tree status.', ['id']],
  diff: ['Show tracked changes relative to HEAD. Untracked files appear in status.', ['id'], ['path']],
  read: ['Read a small UTF-8 regular file.', ['id', 'path']],
  write: ['Create or replace a small UTF-8 regular file.', ['id', 'path', 'content']],
  apply_patch: ['Apply a unified text patch to regular files.', ['id', 'patch']],
  commit: ['Commit only the listed regular file paths on an mcp/ branch.', ['id', 'message', 'paths']],
  push: ['Push the current mcp/ branch to the matching CNB branch (fast-forward only).', ['id']],
  list_workspaces: ['List recoverable workspace IDs, branch, HEAD, dirty state, idle time and disk usage. Optionally verify all local branch tips against live remote refs (limit at most 3).', [], ['offset', 'limit', 'verifyRemote']],
  gc: ['Preview safe idle-workspace cleanup (dryRun defaults to true). Set dryRun=false to remove only clean, remotely verified workspaces; use minIdleSeconds=0 for immediate candidates.', [], ['dryRun', 'minIdleSeconds', 'offset', 'limit']],
  cleanup: ['Remove a clean, remotely verified workspace. force=true explicitly discards local changes and unpushed commits.', ['id'], ['force']],
};

export const gitTools = Object.entries(operations).map(([op, [description, required, optional = []]]) => ({
  name: 'cnb_git_' + op,
  description,
  inputSchema: {
    type: 'object', required, additionalProperties: false,
    properties: Object.fromEntries([...required, ...optional].map(name => [name, fields[name]])),
  },
}));

class ToolError extends Error {}
function requireThat(condition, message) {
  if (!condition) throw new ToolError(message);
}

function validate(schema, args) {
  requireThat(args && typeof args === 'object' && !Array.isArray(args), 'Expected an arguments object.');
  for (const key of schema.required) requireThat(Object.hasOwn(args, key), 'Missing argument: ' + key);
  for (const [key, value] of Object.entries(args)) {
    requireThat(Object.hasOwn(schema.properties, key), 'Unknown argument.');
    if (key === 'paths') {
      requireThat(Array.isArray(value) && value.length >= 1 && value.length <= 32 &&
        value.every(path => typeof path === 'string'), 'Provide 1 to 32 paths.');
      for (const path of value) rejectSecret(path);
    } else if (schema.properties[key].type === 'boolean') {
      requireThat(typeof value === 'boolean', 'Invalid boolean argument: ' + key);
    } else if (schema.properties[key].type === 'integer') {
      const { minimum, maximum } = schema.properties[key];
      requireThat(Number.isSafeInteger(value) && value >= minimum && value <= maximum, 'Invalid integer argument: ' + key);
    } else {
      requireThat(typeof value === 'string' && Buffer.byteLength(value) <= textLimit &&
        !value.includes('\0') && Buffer.from(value).toString('utf8') === value, 'Invalid text argument: ' + key);
      rejectSecret(value);
    }
  }
}

function repositoryUrl(repo) {
  requireThat(repo.length <= 240 && /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)+[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repo) &&
    !repo.endsWith('.') && !repo.endsWith('.git'), 'Use a CNB repository slug such as group/project.');
  return 'https://' + host + '/' + repo + '.git';
}

function fileParts(path) {
  const parts = path.split('/');
  requireThat(path.length <= 512 && parts.length <= 24 && parts.every(part =>
    pathPart.test(part) && part.length <= 100 && !part.startsWith(' ') &&
    !/[ .]$/.test(part) && !/^\.git$/i.test(part) && !/^git~[0-9]+$/i.test(part)),
  'Use a supported relative file path outside Git metadata.');
  return parts;
}

async function safePath(dir, path, { createParents = false, missing = false } = {}) {
  const parts = fileParts(path);
  for (const [i, part] of parts.entries()) {
    dir = join(dir, part);
    const last = i === parts.length - 1;
    const stat = await fs.lstat(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) {
      requireThat(createParents || missing, 'Path does not exist.');
      if (!last && createParents) await fs.mkdir(dir, { mode: 0o700 });
      continue;
    }
    requireThat(last ? stat.isFile() && stat.nlink === 1 : stat.isDirectory(),
      'Only regular files in regular directories are supported.');
  }
  return dir;
}

const commandSettings = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.protectHFS=true',
  '-c', 'core.protectNTFS=true',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.https.allow=always',
  '-c', 'http.followRedirects=false',
  '-c', 'http.sslVerify=true',
  '-c', 'credential.helper=',
  '-c', 'credential.https://cnb.cool.helper=!cnb git-credential',
  '-c', 'credential.https://cnb.cool.useHttpPath=true',
  '-c', 'fetch.recurseSubmodules=false',
  '-c', 'submodule.recurse=false',
  '-c', 'maintenance.auto=false',
  '-c', 'gc.auto=0',
  '-c', 'commit.gpgSign=false',
  '-c', 'push.followTags=false',
  '-c', 'user.name=CNB MCP',
  '-c', 'user.email=cnb-mcp@users.noreply.cnb.cool',
];

function gitFailure(command, code, stderr) {
  const reasons = [
    [/non-fast-forward|fetch first|stale info/i, 'Remote has diverged or advanced. Fetch and reconcile before retrying.'],
    [/authentication failed|could not read username|unknown host: cnb\.cool/i, 'CNB authentication failed. Check CNB_TOKEN and repository access.'],
    [/403|permission denied|protected branch|pre-receive hook declined/i, 'CNB refused the operation. Check token permissions and branch rules.'],
    [/couldn.t find remote ref/i, 'Remote branch does not exist.'],
    [/patch does not apply|corrupt patch|unrecognized input/i, 'Patch is invalid or does not match the current working tree.'],
    [/no space left on device|disk quota exceeded/i, 'Workspace storage limit reached. Clean up a workspace.'],
    [/could not resolve host|failed to connect|ssl certificate|unable to access/i, 'Unable to connect to CNB. Check network and TLS.'],
  ];
  return new ToolError('git ' + command + ' failed (exit ' + code + '). ' +
    (reasons.find(([pattern]) => pattern.test(stderr))?.[1] ?? 'Check the arguments and workspace status.'));
}

function runGit(dir, command, args, { input, network = false, credential = process.env.CNB_TOKEN, index, home, extraSettings = [], timeoutMs } = {}) {
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1', GIT_LFS_SKIP_SMUDGE: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_CEILING_DIRECTORIES: dir,
    CNB_API_ENDPOINT: 'https://api.cnb.cool',
  };
  if (network && credential) env.CNB_TOKEN = credential;
  if (index) env.GIT_INDEX_FILE = index;

  return new Promise((resolve, reject) => {
    const child = spawn('git', [...commandSettings, ...extraSettings, command, ...args], {
      cwd: dir, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let failure;
    const stop = message => {
      failure ??= new ToolError('git ' + command + ': ' + message);
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
    };
    const timeout = setTimeout(() => stop('operation timed out.'), timeoutMs ?? (network ? 60_000 : 15_000));
    const collect = stream => {
      const chunks = [];
      let size = 0;
      stream.on('data', chunk => {
        size += chunk.length;
        if (size > textLimit) stop('output limit exceeded.');
        else chunks.push(chunk);
      });
      return () => Buffer.concat(chunks).toString('utf8');
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', () => stop('could not start Git.'));
    child.on('close', code => {
      clearTimeout(timeout);
      if (failure) reject(failure);
      else if (code !== 0) reject(gitFailure(command, code, stderr() + '\n' + stdout()));
      else resolve(stdout());
    });
  });
}

function branchRef(branch) {
  requireThat(branchPattern.test(branch) && branch.split('/').every(part =>
    part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')) &&
    !branch.includes('..'), 'Invalid branch name.');
  return 'refs/heads/' + branch;
}

function workingRef(branch) {
  requireThat(branch.startsWith('mcp/') && !protectedNames.test(branch.slice(4)),
    'Use a working branch under mcp/, for example mcp/issue-3.');
  return branchRef(branch);
}

function rejectSecret(value) {
  const token = process.env.CNB_TOKEN;
  requireThat(!token || !value.includes(token), 'The file or argument contains the configured CNB credential.');
}

export async function createGitService({
  extraSettings = [], now = Date.now,
  quotaMiB = process.env.CNB_GIT_WORKSPACE_QUOTA_MIB ?? '2048',
  idleTtlSeconds = process.env.CNB_GIT_IDLE_TTL_SECONDS ?? '86400',
  credential,
  persistentRoot = process.env.CNB_GIT_PERSISTENT_ROOT,
} = {}) {
  const quotaBytes = integerSetting(quotaMiB, 'CNB_GIT_WORKSPACE_QUOTA_MIB', 1, 1048576) * MIB;
  const idleTtl = integerSetting(idleTtlSeconds, 'CNB_GIT_IDLE_TTL_SECONDS', 0, 31536000);
  const root = persistentRoot || await fs.mkdtemp(join(process.env.CNB_GIT_WORKSPACE_ROOT || tmpdir(), 'cnb-git-'));
  if (persistentRoot) await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const home = join(root, 'home');
  await fs.mkdir(home, { mode: 0o700, recursive: !!persistentRoot });
  const workspaces = new Map();
  const metadata = join(root, '.workspace-metadata');
  const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (persistentRoot) {
    await fs.mkdir(metadata, { recursive: true, mode: 0o700 });
    for (const file of await fs.readdir(metadata)) {
      if (!file.endsWith('.json')) continue; // incomplete atomic writes are not active records
      const id = file.slice(0, -5);
      requireThat(validId.test(id), 'Invalid persistent workspace metadata.');
      const { repo, initialDefault, lastUsedAt } = JSON.parse(await fs.readFile(join(metadata, file), 'utf8'));
      repositoryUrl(repo); branchRef(initialDefault);
      requireThat(Number.isSafeInteger(lastUsedAt) && lastUsedAt >= 0, 'Invalid persistent workspace timestamp.');
      const dir = join(root, id);
      const stat = await fs.lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (!stat) continue; // cleanup may have completed before metadata unlink
      requireThat(stat.isDirectory() && (await fs.lstat(join(dir, '.git'))).isDirectory(), 'Invalid persistent workspace directory.');
      workspaces.set(id, { dir, repo, initialDefault, lastUsedAt });
    }
  }
  async function saveWorkspace(id, workspace) {
    if (!persistentRoot) return;
    const file = join(metadata, id + '.json');
    const temp = file + '.' + randomUUID() + '.tmp';
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ repo: workspace.repo, initialDefault: workspace.initialDefault, lastUsedAt: workspace.lastUsedAt }));
      await handle.sync();
    } finally { await handle.close(); }
    try { await fs.rename(temp, file); }
    finally { await fs.rm(temp, { force: true }); }
  }
  let busy = false;

  function runIn(workspace, command, params, options) {
    return runGit(workspace.dir, command, params, { ...options, credential, home, extraSettings });
  }

  function idleSeconds(workspace) {
    return Math.max(0, Math.floor((now() - workspace.lastUsedAt) / 1000));
  }

  async function inspect(id, workspace, verifyRemote = false) {
    const result = {
      id, repo: workspace.repo, branch: null, head: null,
      dirty: null, localBranches: [], remoteState: 'unverified',
      idleSeconds: idleSeconds(workspace), lastUsedAt: workspace.lastUsedAt,
      diskBytes: null, safeToRemove: false,
    };
    const run = (command, params, options) => runIn(workspace, command, params, options);
    try {
      result.diskBytes = await diskBytes(workspace.dir);
      result.branch = (await run('branch', ['--show-current'])).trim() || null;
      result.head = (await run('rev-parse', ['HEAD'])).trim();
      // Ignored/untracked files can contain local work too. Never silently discard them.
      result.dirty = Boolean(await run('status', [
        '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none',
      ]));
      result.localBranches = (await run('for-each-ref', ['--format=%(refname)%09%(objectname)', 'refs/heads/']))
        .trim().split('\n').filter(Boolean).map(line => {
          const [ref, sha] = line.split('\t');
          return { ref, sha };
        });
      if (!verifyRemote || result.dirty) return result;
      // Use current advertised refs, not stale remote-tracking refs or a previous
      // successful push. Exact tip equality is conservative with shallow history.
      const advertised = await run('ls-remote', ['--heads', 'origin'], { network: true, timeoutMs: 15_000 });
      const refs = new Map(advertised.trim().split('\n').filter(Boolean).map(line => {
        const [sha, ref] = line.split('\t');
        return [ref, sha];
      }));
      const allBranchesSaved = result.localBranches.every(({ ref, sha }) => refs.get(ref) === sha);
      const headSaved = result.branch
        ? refs.get('refs/heads/' + result.branch) === result.head
        : [...refs.values()].includes(result.head);
      result.remoteState = allBranchesSaved && headSaved ? 'saved' : 'not-confirmed';
      result.safeToRemove = result.remoteState === 'saved';
    } catch {
      // A timeout, oversized Git response, offline remote, or unreadable checkout
      // is never evidence that local work is disposable.
      result.remoteState = 'unverified';
      result.safeToRemove = false;
    }
    return result;
  }

  function page(items, args, remote = false) {
    const offset = args.offset ?? 0;
    const limit = args.limit ?? (remote ? maxRemotePageSize : maxPageSize);
    requireThat(!remote || limit <= maxRemotePageSize, 'Remote verification limit is at most 3 per call.');
    return { selected: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null };
  }

  async function remove(id, workspace) {
    await fs.rm(workspace.dir, { recursive: true, force: true });
    workspaces.delete(id);
    if (persistentRoot) await fs.rm(join(metadata, id + '.json'), { force: true });
  }

  async function collect(args, { automatic = false } = {}) {
    const minIdleSeconds = args.minIdleSeconds ?? (idleTtl || 86400);
    const dryRun = args.dryRun !== false;
    const candidates = [...workspaces].filter(([, workspace]) => idleSeconds(workspace) >= minIdleSeconds)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const { selected, nextOffset } = page(candidates, args, true);
    const checked = [];
    for (const [id, workspace] of selected) {
      const info = await inspect(id, workspace, true);
      if (info.safeToRemove && !dryRun) {
        await remove(id, workspace);
        info.removed = true;
      }
      checked.push(info);
    }
    // Deleting items shifts the remaining list; continue at the adjusted offset.
    const removed = checked.filter(info => info.removed).length;
    return { dryRun, automatic, totalCandidates: candidates.length, checked, removed,
      nextOffset: nextOffset === null ? null : nextOffset - removed };
  }

  // No fixed workspace count. Reject growth above the configured soft disk
  // budget; preserve existing work even if a Git operation temporarily exceeds it.
  // A filesystem/volume quota is still required for a hard physical limit.
  async function checkCapacity(extraBytes = 0) {
    const used = await diskBytes(root);
    requireThat(used < quotaBytes && used + extraBytes <= quotaBytes,
      'Workspace disk budget reached. List workspaces and safely clean up saved work, or increase CNB_GIT_WORKSPACE_QUOTA_MIB.');
  }

  let autoOffset = 0;
  async function reclaimIdle() {
    if (!idleTtl) return [];
    const result = await collect({ minIdleSeconds: idleTtl, dryRun: false, limit: 1, offset: autoOffset }, { automatic: true });
    // Rotate through protected idle workspaces instead of getting stuck at the first.
    autoOffset = result.nextOffset ?? 0;
    return result.checked.filter(info => info.removed).map(info => info.id);
  }

  async function execute(op, args) {
    if (op === 'list_workspaces') {
      const items = [...workspaces].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      const { selected, nextOffset } = page(items, args, args.verifyRemote === true);
      const entries = [];
      for (const [id, workspace] of selected) entries.push(await inspect(id, workspace, args.verifyRemote === true));
      return { workspaces: entries, total: items.length, nextOffset, diskBytes: await diskBytes(root), quotaBytes, idleTtlSeconds: idleTtl };
    }
    if (op === 'gc') return collect(args);
    const workspace = workspaces.get(args.id);
    requireThat(op === 'clone' || workspace, 'Unknown workspace ID.');
    const git = (command, params, options) =>
      runGit(workspace.dir, command, params, { ...options, home, extraSettings });
    const network = { network: true };

    async function defaultBranch(run) {
      const response = await run('ls-remote', ['--symref', 'origin', 'HEAD'], network);
      const branch = /^ref: refs\/heads\/([^\t\n]+)\tHEAD$/m.exec(response)?.[1];
      requireThat(branch, 'CNB did not advertise a default branch.');
      branchRef(branch);
      return branch;
    }

    async function fetch(run, branch) {
      await run('fetch', ['--depth=1', '--no-tags', 'origin',
        '+' + branchRef(branch) + ':refs/remotes/origin/' + branch], network);
    }

    async function currentBranch() {
      const branch = (await git('branch', ['--show-current'])).trim();
      workingRef(branch);
      return branch;
    }

    switch (op) {
      case 'clone': {
        const url = repositoryUrl(args.repo);
        const reclaimed = await reclaimIdle();
        await checkCapacity();
        const id = randomUUID();
        const dir = join(root, id);
        await fs.mkdir(dir, { mode: 0o700 });
        const run = (command, params, options) =>
          runGit(dir, command, params, { ...options, home, extraSettings });
        try {
          await run('init', ['--quiet', '--template=']);
          await run('remote', ['add', 'origin', url]);
          const branch = await defaultBranch(run);
          await fetch(run, branch);
          await run('checkout', ['--quiet', '--detach', 'refs/remotes/origin/' + branch]);
          // A failed/oversized clone has no user changes, so only its new directory
          // may be rolled back. Never evict existing work to accommodate a clone.
          await checkCapacity();
          const workspace = { dir, repo: args.repo, initialDefault: branch, lastUsedAt: now() };
          await saveWorkspace(id, workspace);
          workspaces.set(id, workspace);
          return { id, defaultBranch: branch, detached: true, reclaimed };
        } catch (error) {
          await fs.rm(dir, { recursive: true, force: true });
          throw error;
        }
      }
      case 'fetch':
        await checkCapacity();
        await fetch(git, args.branch);
        return { branch: args.branch, sha: (await git('rev-parse', ['refs/remotes/origin/' + args.branch])).trim() };
      case 'checkout': {
        const ref = workingRef(args.branch);
        requireThat(!(await git('status', ['--porcelain', '--untracked-files=all'])), 'Commit or clean up changes before checkout.');
        if (args.from !== undefined) {
          branchRef(args.from);
          await git('checkout', ['--quiet', '--no-overwrite-ignore', '-b', args.branch, 'refs/remotes/origin/' + args.from]);
        } else {
          const existing = await git('for-each-ref', ['--format=%(refname)', ref]);
          requireThat(existing.split('\n').includes(ref), 'Local branch does not exist. Specify from to create it.');
          await git('switch', ['--quiet', '--no-overwrite-ignore', '--no-guess', args.branch]);
        }
        return { branch: args.branch };
      }
      case 'status':
        return { status: await git('status', ['--short', '--branch', '--untracked-files=all']) };
      case 'diff':
        if (args.path !== undefined) fileParts(args.path);
        return { diff: await git('diff', ['--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--', ...(args.path ? [args.path] : [])]) };
      case 'read': {
        const path = await safePath(workspace.dir, args.path);
        const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          requireThat((await handle.stat()).size <= textLimit, 'File exceeds the read limit.');
          const buffer = Buffer.alloc(textLimit + 1);
          const { bytesRead } = await handle.read(buffer);
          requireThat(bytesRead <= textLimit, 'File exceeds the read limit.');
          let content;
          try { content = decoder.decode(buffer.subarray(0, bytesRead)); }
          catch { throw new ToolError('File is not UTF-8 text.'); }
          requireThat(!content.includes('\0'), 'File is not UTF-8 text.');
          return { content };
        } finally {
          await handle.close();
        }
      }
      case 'write': {
        await currentBranch();
        await checkCapacity(Buffer.byteLength(args.content));
        const path = await safePath(workspace.dir, args.path, { createParents: true });
        const mode = (await fs.stat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        }))?.mode ?? 0o644;
        const temp = join(workspace.dir, '.git', 'mcp-write-' + randomUUID());
        try {
          await fs.writeFile(temp, args.content, { flag: 'wx', mode: mode & 0o777 });
          await fs.rename(temp, path);
        } finally {
          await fs.rm(temp, { force: true });
        }
        return { path: args.path };
      }
      case 'apply_patch': {
        await currentBranch();
        await checkCapacity(Buffer.byteLength(args.patch));
        requireThat(!/^(?:rename |copy |similarity index |dissimilarity index |GIT binary patch|Binary files |(?:old|new|deleted file|new file) mode (?!100(?:644|755)$)|index .* (?:120000|160000)$)/m.test(args.patch),
          'Only regular text patches are supported. Renames, copies, symlinks, and binary patches are disabled.');
        const paths = await git('apply', ['--numstat', '-z', '-'], { input: args.patch });
        const entries = paths.split('\0').slice(0, -1);
        requireThat(entries.length > 0 && entries.length <= 32, 'Provide patch changes for 1 to 32 files.');
        for (const entry of entries) {
          const match = /^\d+\t\d+\t(.+)$/.exec(entry);
          requireThat(match, 'Invalid text patch path.');
          await safePath(workspace.dir, match[1], { missing: true });
        }
        await git('apply', ['--check', '-'], { input: args.patch });
        await git('apply', ['-'], { input: args.patch });
        return { files: entries.length };
      }
      case 'commit': {
        await currentBranch();
        requireThat(args.message.trim() && Buffer.byteLength(args.message) <= 4096, 'Provide a commit message up to 4096 bytes.');
        for (const path of args.paths) await safePath(workspace.dir, path, { missing: true });
        const index = join(workspace.dir, '.git', 'mcp-index-' + randomUUID());
        try {
          await fs.copyFile(join(workspace.dir, '.git', 'index'), index, constants.COPYFILE_EXCL);
          await git('add', ['--all', '--', ...args.paths], { index });
          requireThat(await git('diff', ['--cached', '--name-only', 'HEAD', '--'], { index }),
            'No changes to commit for the selected paths.');
          await git('commit', ['--quiet', '--file=-'], { index, input: args.message });
          await fs.rename(index, join(workspace.dir, '.git', 'index'));
        } finally {
          await fs.rm(index, { force: true });
        }
        return { sha: (await git('rev-parse', ['HEAD'])).trim() };
      }
      case 'push': {
        const branch = await currentBranch();
        const ref = workingRef(branch);
        requireThat(branch !== workspace.initialDefault && branch !== await defaultBranch(git),
          'Pushing to a repository default branch is prohibited.');
        await git('push', ['--porcelain', 'origin', ref + ':' + ref], network);
        return { branch, sha: (await git('rev-parse', ['HEAD'])).trim() };
      }
      case 'cleanup': {
        if (args.force !== true) {
          const info = await inspect(args.id, workspace, true);
          requireThat(info.safeToRemove,
            'Workspace has local changes or remote preservation could not be verified. Push/save your work first; force=true explicitly discards it.');
        }
        await remove(args.id, workspace);
        return { removed: args.id };
      }
    }
  }

  let pending;
  return {
    async prepareRemoval(ids) {
      requireThat(persistentRoot && !busy && ids.length===workspaces.size, 'Workspace inventory changed');
      for(const id of ids){
        const workspace=workspaces.get(id);
        requireThat(workspace && (await inspect(id,workspace,true)).safeToRemove,'Cannot verify workspace');
        requireThat(!(await runIn(workspace,'for-each-ref',['--count=1','refs/stash','refs/tags'])), 'Local refs remain');
      }
      return async()=>{
        for(const id of ids)await remove(id,workspaces.get(id));
      };
    },
    async call(name, args) {
      const tool = gitTools.find(item => item.name === name);
      if (!tool) return;
      try {
        requireThat(!busy, 'Another Git operation is in progress. Retry after it completes.');
        validate(tool.inputSchema, args);
        busy = true;
        try {
          pending = execute(name.slice('cnb_git_'.length), args);
          const result = await pending;
          // New structured metadata can contain nested strings as well.
          function checkResult(value) {
            if (typeof value === 'string') rejectSecret(value);
            else if (value && typeof value === 'object') Object.values(value).forEach(checkResult);
          }
          checkResult(result);
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } finally {
          const workspace = workspaces.get(args.id);
          try {
            if (workspace) { workspace.lastUsedAt = now(); await saveWorkspace(args.id, workspace); }
          } finally { busy = false; }
        }
      } catch (error) {
        const message = error instanceof ToolError ? error.message :
          error.code === 'ENOSPC' ? 'Workspace storage limit reached. Clean up a workspace.' :
          'Workspace operation failed. Check workspace status before retrying.';
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    },
    async close() {
      await pending?.catch(() => {});
      if (!persistentRoot) await fs.rm(root, { recursive: true, force: true });
    },
  };
}
