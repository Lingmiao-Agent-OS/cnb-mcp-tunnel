import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const host = 'cnb.cool';
const textLimit = 128 * 1024;
const workspaceLimit = 4;
const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const pathPart = /^[\p{L}\p{N}_. @+()-]+$/u;
const decoder = new TextDecoder('utf-8', { fatal: true });
const protectedNames = /^(main|master|trunk|develop|development|stable|release|production)(\/|$)/i;

const str = { type: 'string' };
const fields = {
  id: str, repo: str, branch: str, from: str, path: str, content: str, patch: str, message: str,
  paths: { type: 'array', items: str, minItems: 1, maxItems: 32 },
};

const operations = {
  clone: ['Initialize an isolated shallow checkout of the CNB default branch.', ['repo']],
  fetch: ['Fetch one CNB branch without changing the working tree.', ['id', 'branch']],
  checkout: ['Switch a clean workspace to an mcp/ branch. Use from to create it from a fetched branch.', ['id', 'branch'], ['from']],
  status: ['Show branch and working tree status.', ['id']],
  diff: ['Show tracked changes relative to HEAD. Untracked files appear in status.', ['id'], ['path']],
  read: ['Read a small UTF-8 regular file.', ['id', 'path']],
  write: ['Create or replace a small UTF-8 regular file.', ['id', 'path', 'content']],
  apply_patch: ['Apply a unified text patch to regular files.', ['id', 'patch']],
  commit: ['Commit only the listed regular file paths on an mcp/ branch.', ['id', 'message', 'paths']],
  push: ['Push the current mcp/ branch to the matching CNB branch (fast-forward only).', ['id']],
  cleanup: ['Delete a workspace and discard its local changes and commits.', ['id']],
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

function runGit(dir, command, args, { input, network = false, index, home, extraSettings = [] } = {}) {
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1', GIT_LFS_SKIP_SMUDGE: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_CEILING_DIRECTORIES: dir,
    CNB_API_ENDPOINT: 'https://api.cnb.cool',
  };
  if (network && process.env.CNB_TOKEN) env.CNB_TOKEN = process.env.CNB_TOKEN;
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
    const timeout = setTimeout(() => stop('operation timed out.'), network ? 60_000 : 15_000);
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

export async function createGitService({ extraSettings = [] } = {}) {
  const root = await fs.mkdtemp(join(process.env.CNB_GIT_WORKSPACE_ROOT || tmpdir(), 'cnb-git-'));
  const home = join(root, 'home');
  await fs.mkdir(home, { mode: 0o700 });
  const workspaces = new Map();
  let busy = false;

  async function execute(op, args) {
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
        requireThat(workspaces.size < workspaceLimit, 'Workspace limit reached. Clean up an existing workspace.');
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
          workspaces.set(id, { dir, initialDefault: branch });
          return { id, defaultBranch: branch, detached: true };
        } catch (error) {
          await fs.rm(dir, { recursive: true, force: true });
          throw error;
        }
      }
      case 'fetch':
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
      case 'cleanup':
        await fs.rm(workspace.dir, { recursive: true, force: true });
        workspaces.delete(args.id);
        return { removed: args.id };
    }
  }

  let pending;
  return {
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
          for (const value of Object.values(result)) {
            if (typeof value === 'string') rejectSecret(value);
          }
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } finally {
          busy = false;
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
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
