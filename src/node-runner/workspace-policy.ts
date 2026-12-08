import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MemberRecord } from '../shared/types.js';

const run = promisify(execFile);
export function isPathWithinRoot(root: string, directory: string) {
  const relative = path.relative(root, directory);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export async function allowedWorkspaceDirectory(roots: string[], directory: string) {
  if (!path.isAbsolute(directory) || directory.includes('\0')) throw new Error('请选择项目的绝对目录');
  const canonical = await fs.realpath(directory);
  const allowed = await Promise.all(roots.map(root => fs.realpath(root).catch(() => null)));
  if (!allowed.some(root => root && isPathWithinRoot(root, canonical))) throw new Error('目录不在此执行节点开放的范围内');
  if (!(await fs.stat(canonical)).isDirectory()) throw new Error('请选择文件夹');
  return canonical;
}

export async function probeMemberWorkspace(member: Pick<MemberRecord,'config'>, directories: string[]) {
  const command = String(member.config.command ?? '');
  if (path.basename(command) === 'ssh') {
    if (member.config.agyQuotaTransport !== 'ssh-forced-command' && member.config.workspaceProbeTransport !== 'ssh-forced-command') {
      return directories.map(() => false);
    }
    const args = Array.isArray(member.config.args) ? member.config.args.map(String) : [];
    const payload = Buffer.from(JSON.stringify({ paths: directories })).toString('base64url');
    const { stdout } = await run(command, ['-o','BatchMode=yes','-o','ConnectTimeout=5',...args,
      'duolawork-workspace-probe',payload], { timeout: 10000, maxBuffer: 128 * 1024 });
    const result = JSON.parse(stdout);
    if (!Array.isArray(result.accessible) || result.accessible.length !== directories.length) throw new Error('执行账号目录探测未返回有效结果');
    return result.accessible.map((value: unknown) => value === true) as boolean[];
  }
  return Promise.all(directories.map(directory => fs.access(directory, constants.R_OK | constants.W_OK | constants.X_OK)
    .then(() => true, () => false)));
}

export async function validateWorkspaceRoots(roots: unknown): Promise<string[]> {
  if (!Array.isArray(roots) || roots.length > 16 || roots.some(root=>typeof root !== 'string')) throw new Error('最多可配置 16 个项目根目录');
  const forbiddenPaths = ['/', '/etc','/root','/var','/proc','/sys','/boot','/dev',path.join(os.homedir(),'.ssh'),
    path.join(os.homedir(),'.gnupg'),path.join(os.homedir(),'.config','duolawork-node'),path.join(os.homedir(),'.config','agent-hub')];
  const forbidden = await Promise.all(forbiddenPaths.map(directory => fs.realpath(directory).catch(()=>directory)));
  const result: string[] = [];
  for (const root of roots) {
    const canonical = await fs.realpath(root);
    if (forbidden.some((blocked,index) => canonical === blocked || !['/','/var'].includes(forbiddenPaths[index]) && isPathWithinRoot(blocked, canonical))) {
      throw new Error('请选择项目目录，系统和凭证目录不支持开放');
    }
    if (!(await fs.stat(canonical)).isDirectory()) throw new Error('项目根目录必须为文件夹');
    await fs.access(canonical, constants.R_OK | constants.W_OK | constants.X_OK);
    result.push(canonical);
  }
  return [...new Set(result)];
}

export function validateFolderName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length>120 ||
    name==='.' || name==='..' || /[\\/\x00-\x1f<>:"|?*]/.test(name)) throw new Error('请输入有效的文件夹名称');
  return name;
}
