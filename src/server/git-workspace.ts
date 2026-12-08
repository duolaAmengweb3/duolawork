import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './drivers/types.js';
import { buildEnrichedPath } from './drivers/codex-driver.js';

const FILE_LIMIT = 500;
const DIFF_LIMIT = 200 * 1024;
const config = ['--literal-pathspecs', '--no-optional-locks', '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=' + os.devNull, '-c', 'submodule.recurse=false'];
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !name.startsWith('GIT_')));
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_NOSYSTEM: '1', LC_ALL: 'C', PATH: buildEnrichedPath() });

export function gitWorkspaceError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

function runGit(cwd: string, args: string[], options: { maxBuffer?: number; allowDifference?: boolean; filters?: string[]; timeoutMs?: number } = {}) {
  const maxBuffer = options.maxBuffer ?? 8 * 1024 * 1024;
  return new Promise<{ stdout: Buffer; truncated: boolean }>((resolve, reject) => {
    execFile('git', [...config, ...options.filters ?? [], ...args], { cwd, env, maxBuffer, timeout: options.timeoutMs ?? 15_000, encoding: 'buffer' },
      (error, stdout, stderr) => {
        if (!error || (options.allowDifference && error.code === 1)) resolve({ stdout, truncated: false });
        else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve({ stdout, truncated: true });
        else reject(Object.assign(new Error(redactSecrets(stderr.toString().trim(), 1000) || 'Git 操作失败'), { code: error.code }));
      });
  });
}

export async function discoverGitWorkspace(workspace: string | null) {
  if (!workspace || !path.isAbsolute(workspace)) return null;
  try {
    const cwd = await fs.realpath(workspace);
    const { stdout, truncated } = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    if (truncated || !stdout.length) return null;
    const root = await fs.realpath(stdout.toString().replace(/\r?\n$/, ''));
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        relative.split(path.sep).some(segment => segment.toLowerCase() === '.git')) return null;
    return root;
  } catch {
    return null;
  }
}

export async function isGitIgnoredDirectory(repoRoot: string, directory: string) {
  const relative = path.relative(repoRoot, directory);
  if (!relative) return false;
  // check-ignore accepts file names and does not implement Git pathspec magic.
  const { stdout } = await runGit(repoRoot, ['--no-literal-pathspecs', 'check-ignore', '--', relative], { allowDifference: true });
  return stdout.length > 0;
}

export async function safeFilters(root: string) {
  // Git can execute filters even for a status or a diff. Do not execute repository filter commands.
  const { stdout, truncated } = await runGit(root, ['config', '--null', '--name-only', '--get-regexp',
    '^filter\\..+\\.(clean|smudge|process|required)$'], { allowDifference: true });
  if (truncated) throw gitWorkspaceError(409, 'Git 过滤器配置过大');
  const keys = new Set(stdout.toString().split('\0').filter(Boolean));
  return [...keys].flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
}

async function safeFile(root: string, input: unknown) {
  if (typeof input !== 'string' || !input || input.includes('\0') || input.includes('\\') ||
      path.isAbsolute(input) || /^[a-z]:/i.test(input) ||
      input.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw gitWorkspaceError(400, '无效的 Git 文件路径');
  }
  const file = path.resolve(root, input);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw gitWorkspaceError(400, '文件必须位于工作区内');
  }
  let current = root;
  const segments = input.split('/');
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) break; // Git can diff or restore a deleted tracked file.
    if (stat.isSymbolicLink() || (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
      throw gitWorkspaceError(400, '此操作仅支持工作区内的普通文件');
    }
  }
  return { file, relative };
}

function records(stdout: Buffer) {
  return stdout.toString().split('\0').slice(0, -1);
}

function stats(stdout: Buffer) {
  const result = new Map<string, { additions: number; deletions: number; isBinary: boolean }>();
  for (const line of records(stdout)) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    if (match) result.set(match[3], { additions: Number(match[1]) || 0, deletions: Number(match[2]) || 0,
      isBinary: match[1] === '-' });
  }
  return result;
}

const noDiffDrivers = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];

export async function gitWorkspaceStatus(root: string) {
  const filters = await safeFilters(root);
  const status = await runGit(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--no-renames'], { filters });
  let branch = '', ahead = 0, behind = 0, stagedCount = 0, unstagedCount = 0, untrackedCount = 0, count = 0;
  const files: { path: string; status: string; staged: boolean; unstaged: boolean; additions: number; deletions: number; isBinary: boolean }[] = [];
  for (const line of records(status.stdout)) {
    if (line.startsWith('# branch.head ')) branch = line.slice(14);
    else if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+) -(\d+)/.exec(line);
      if (match) [ahead, behind] = [Number(match[1]), Number(match[2])];
    } else {
      const regular = /^1 (\S\S)(?: \S+){6} ([\s\S]+)$/.exec(line);
      const conflict = /^u (\S\S)(?: \S+){8} ([\s\S]+)$/.exec(line);
      const match = regular ?? conflict;
      const untracked = line.startsWith('? ');
      if (!match && !untracked) continue;
      const name = untracked ? line.slice(2) : match![2];
      const xy = match?.[1] ?? '??';
      const staged = !untracked && xy[0] !== '.';
      const unstaged = untracked || xy[1] !== '.';
      if (staged) stagedCount++;
      if (unstaged) unstagedCount++;
      if (untracked) untrackedCount++;
      if (++count <= FILE_LIMIT) files.push({ path: name, status: untracked ? 'U' : conflict ? '!' :
        xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : 'M', staged, unstaged, additions: 0, deletions: 0, isBinary: false });
    }
  }
  const [staged, unstaged, branches] = await Promise.all([
    runGit(root, ['diff', '--cached', '--numstat', '-z', ...noDiffDrivers], { filters }),
    runGit(root, ['diff', '--numstat', '-z', ...noDiffDrivers], { filters }),
    runGit(root, ['for-each-ref', '--count=200', '--format=%(refname:short)', 'refs/heads/'])
  ]);
  const [index, worktree] = [stats(staged.stdout), stats(unstaged.stdout)];
  for (const file of files) {
    for (const changes of [index.get(file.path), worktree.get(file.path)]) {
      if (!changes) continue;
      file.additions += changes.additions;
      file.deletions += changes.deletions;
      file.isBinary ||= changes.isBinary;
    }
  }
  return { isRepo: true, branch, ahead, behind, stagedCount, unstagedCount, untrackedCount, count, files,
    branches: branches.stdout.toString().trim().split('\n').filter(Boolean), truncated: status.truncated || count > FILE_LIMIT };
}

export async function gitWorkspaceDiff(root: string, input: unknown) {
  const { file, relative } = await safeFile(root, input);
  const filters = await safeFilters(root);
  const [tracked, knownUntracked] = await Promise.all([
    runGit(root, ['ls-files', '-z', '--', relative]),
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', relative])
  ]);
  const untracked = !records(tracked.stdout).includes(relative) && records(knownUntracked.stdout).includes(relative);
  // A deleted tracked file may be absent from the index. Compare both sides for existing and deleted files.
  const commands = untracked
    ? [['--no-index', ...noDiffDrivers, '--', os.devNull, file]]
    : [['--cached', ...noDiffDrivers, '--', relative], [...noDiffDrivers, '--', relative]];
  const options = { filters, allowDifference: untracked, maxBuffer: DIFF_LIMIT + 8192 };
  const metrics = await Promise.all(commands.map(args => runGit(root, ['diff', '--numstat', '-z', ...args], options)));
  const allStats = metrics.flatMap(result => [...stats(result.stdout).values()]);
  const isBinary = allStats.some(item => item.isBinary);
  const results = isBinary ? [] : await Promise.all(commands.map(args => runGit(root, ['diff', ...args], options)));
  const combined = Buffer.concat(results.map(result => result.stdout));
  let end = Math.min(combined.length, DIFF_LIMIT);
  while (end < combined.length && (combined[end] & 0xc0) === 0x80) end--;
  return { path: relative, diff: combined.subarray(0, end).toString(), isBinary, untracked,
    additions: allStats.reduce((n, item) => n + item.additions, 0), deletions: allStats.reduce((n, item) => n + item.deletions, 0),
    truncated: combined.length > DIFF_LIMIT || results.some(result => result.truncated) };
}

export async function discardGitFile(root: string, input: unknown, expected: unknown) {
  const { file, relative } = await safeFile(root, input);
  const filters = await safeFilters(root);
  const { stdout } = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', relative], { filters });
  const entry = records(stdout).find(record => record.slice(3) === relative);
  if (!entry || entry.startsWith('!! ')) throw gitWorkspaceError(409, '该文件没有可撤销的改动');
  const untracked = entry.startsWith('?? ');
  if ((expected !== undefined && expected !== (untracked ? 'untracked' : 'tracked'))) {
    throw gitWorkspaceError(409, '文件状态已变更，请刷新后重新确认');
  }
  if (untracked) {
    await safeFile(root, relative);
    await fs.unlink(file);
  } else {
    await runGit(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', relative], { filters })
      .catch(error => { throw gitWorkspaceError(409, error.message); });
  }
  return { ok: true, untracked };
}

export async function switchGitBranch(root: string, name: unknown, create: boolean) {
  if (typeof name !== 'string' || name.length > 200 || !/^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u.test(name)) {
    throw gitWorkspaceError(400, '无效的分支名称');
  }
  await runGit(root, ['check-ref-format', '--branch', name])
    .catch(() => { throw gitWorkspaceError(400, '无效的分支名称'); });
  const filters = await safeFilters(root);
  const args = create ? ['-c', name] : ['--', name];
  await runGit(root, ['switch', '--no-guess', ...args], { filters })
    .catch(error => { throw gitWorkspaceError(409, '无法切换分支。请检查未保存改动或分支是否存在。\n' + error.message); });
  return { ok: true, branch: name };
}

const mutations = new Map<string, Promise<void>>();
async function mutate<T>(root: string, operation: () => Promise<T>) {
  const prior = mutations.get(root) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = prior.then(() => current);
  mutations.set(root, tail);
  await prior;
  try { return await operation(); }
  finally { release(); if (mutations.get(root) === tail) mutations.delete(root); }
}

export async function gitStage(root: string, input: { paths?: unknown; all?: boolean }, unstage = false) {
  return mutate(root, async () => {
    const filters = await safeFilters(root);
    const paths = Array.isArray(input.paths) ? input.paths : [];
    if (!input.all && (!paths.length || paths.length > 1000)) throw gitWorkspaceError(400, '请选择要暂存的文件');
    let names: string[];
    if (input.all) {
      const {stdout,truncated} = await runGit(root, ['status','--porcelain=v1','-z','--untracked-files=all','--no-renames'], {filters});
      if (truncated) throw gitWorkspaceError(409, '改动过多，请按文件操作');
      names = records(stdout).map(line => line.slice(3));
    } else names = paths.map(item => typeof item === 'string' ? item : '');
    for (const name of names) await safeFile(root, name);
    const scope = input.all ? ['.'] : names;
    if (unstage) {
      const hasHead = await runGit(root, ['rev-parse','--verify','HEAD']).then(() => true, () => false);
      await runGit(root, hasHead ? ['restore','--staged','--',...scope] : ['rm','--cached','--ignore-unmatch','-r','--',...scope], {filters});
    } else await runGit(root, ['add','-A','--',...scope], {filters});
    return {ok:true};
  });
}

async function commitIdentity(root: string) {
  const {GIT_CONFIG_GLOBAL:_global, ...identityEnv} = env;
  const values = await Promise.all(['name','email'].map(async field => {
    const local = (await runGit(root, ['config','--local','--get','user.'+field], {allowDifference:true})).stdout.toString().trim();
    if (local) return '';
    return new Promise<string>(resolve => {
    execFile('git', ['config','--global','--get','user.'+field], {env:identityEnv,encoding:'utf8',timeout:3000},
      (_error,stdout) => resolve(stdout.trim()));
    });
  }));
  return values.flatMap((value,index) => value ? ['-c', `user.${index ? 'email' : 'name'}=${value}`] : []);
}

export async function gitCommit(root: string, message: unknown) {
  if (typeof message !== 'string' || !message.trim() || message.length > 8000 || message.includes('\0')) {
    throw gitWorkspaceError(400, '请输入提交说明');
  }
  return mutate(root, async () => {
    const filters = await safeFilters(root);
    const {stdout} = await runGit(root, ['diff','--cached','--name-only','-z'], {filters});
    if (!stdout.length) throw gitWorkspaceError(409, '请先暂存要提交的改动');
    await runGit(root, [...await commitIdentity(root), 'commit','--no-gpg-sign','-m',message.trim()], {filters});
    const head = (await runGit(root, ['rev-parse','HEAD'])).stdout.toString().trim();
    return {ok:true,head};
  });
}

export async function gitPush(root: string, setUpstream = true) {
  return mutate(root, async () => {
    const branch = (await runGit(root, ['symbolic-ref','--short','HEAD'])).stdout.toString().trim();
    const result = await runGit(root, ['-c','credential.helper=','-c','credential.helper=!gh auth git-credential',
      'push', ...(setUpstream ? ['--set-upstream','--','origin',branch] : [])], {timeoutMs:60_000});
    return {ok:true, output:redactSecrets(result.stdout.toString(), 2000)};
  });
}

export async function gitPull(root: string, rebase = false) {
  return mutate(root, async () => {
    const filters = await safeFilters(root);
    const result = await runGit(root, ['-c','credential.helper=','-c','credential.helper=!gh auth git-credential',
      'pull',rebase ? '--rebase' : '--ff-only'], {filters,timeoutMs:60_000});
    return {ok:true, output:redactSecrets(result.stdout.toString(),2000)};
  });
}

export async function gitLog(root: string) {
  const {stdout} = await runGit(root, ['log','-40','--format=%H%x00%s%x00%an%x00%aI%x00']);
  const fields = stdout.toString().split('\0');
  const commits: {sha:string;subject:string;author:string;createdAt:string}[] = [];
  for (let index=0; index+3<fields.length; index+=4) commits.push({sha:fields[index].trim(),subject:fields[index+1],author:fields[index+2],createdAt:fields[index+3]});
  return {commits};
}
