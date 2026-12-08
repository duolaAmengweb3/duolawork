import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import type { DuolaWorkDatabase } from './db.js';
import type { ExecutionNodeHub } from './node-hub.js';
import { canSelectWorkspaceDirectory, memberExecutionNodeId, type MemberRecord } from '../shared/types.js';
import { listLocalWorkspaceDirectories } from './workspace-directories.js';
import { validateFolderName } from '../node-runner/workspace-policy.js';

export class WorkspaceAccess {
  constructor(private readonly db: DuolaWorkDatabase, private readonly nodes: ExecutionNodeHub) {}

  async directory(threadId: string, requested: string | null, memberId?: string) {
    try { return await this.readDirectory(threadId,requested,memberId); }
    catch (error) { throw Object.assign(error as Error,{statusCode:400}); }
  }

  private async readDirectory(threadId: string, requested: string | null, memberId?: string) {
    const workspace = this.db.workspaces.resolve(threadId,memberId);
    const owner = memberId ?? String(this.db.sqlite.prepare('SELECT active_owner_member_id FROM v2_threads WHERE id=?').get(threadId)?.active_owner_member_id);
    const member = this.db.getMember(owner);
    if (!member || !canSelectWorkspaceDirectory(member)) throw new Error('当前 Agent 不支持文件工作区');
    const nodeId = memberExecutionNodeId(member);
    const bound = workspace.effectivePath;
    if (!nodeId) {
      const directory = await listLocalWorkspaceDirectories(requested, bound, this.db.getSetting<string[]>('workspace.local.roots', []));
      const entries = await Promise.all(directory.entries.map(async entry => ({...entry,
        accessible:await fs.access(entry.path,constants.R_OK|constants.W_OK|constants.X_OK).then(()=>true,()=>false)})));
      return {...directory,entries,hostKey:'local',hostLabel:workspace.targetHostLabel,memberId:owner,
        accessible:await fs.access(directory.path,constants.R_OK|constants.W_OK|constants.X_OK).then(()=>true,()=>false),
        canCreateFolder:await fs.access(directory.path,constants.W_OK|constants.X_OK).then(()=>true,()=>false)};
    }
    const node = this.nodes.getNode(nodeId);
    if (!node || !this.nodes.isNodeOnline(nodeId)) throw new Error('执行电脑暂未连接，请稍后重试');
    if (!node.capabilities.allowWorkspaceBrowse || !node.capabilities.allowedWorkspaceRoots?.length) throw new Error('请先在节点设置中开放项目根目录');
    const listing = bound && requested === null
      ? await this.nodes.listNodeDirectory(nodeId,bound,owner).catch(()=>this.nodes.listNodeDirectory(nodeId,'',owner))
      : await this.nodes.listNodeDirectory(nodeId,requested ?? '',owner);
    const paths = /^[A-Za-z]:|^\\\\/.test(listing.root) ? path.win32 : path.posix;
    const roots = listing.workspaceRoots ?? node.capabilities.allowedWorkspaceRoots;
    const home = listing.workspaceRoot ?? roots.filter(root=> {
      const relative = paths.relative(root,listing.root);
      return !paths.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+paths.sep);
    }).sort((a,b)=>b.length-a.length)[0] ?? listing.root;
    const parent = paths.dirname(listing.root);
    return {path:listing.root,home,roots,parent:listing.root===home||parent===listing.root?null:parent,
      entries:listing.entries.filter(entry=>entry.kind==='dir').map(entry=>({name:entry.name,path:paths.join(listing.root,entry.name),accessible:entry.accessible !== false})),
      hostKey:nodeId,hostLabel:node.name,memberId:owner,accessible:listing.accessible !== false,canCreateFolder:listing.accessible !== false};
  }

  async probe(member: MemberRecord, directory: string) {
    const nodeId = memberExecutionNodeId(member);
    if (nodeId) return this.nodes.probeMemberWorkspace(nodeId,member.id,directory);
    try { await fs.access(directory,constants.R_OK|constants.W_OK|constants.X_OK); return true; } catch { return false; }
  }

  async mkdir(threadId: string, parent: string, inputName: unknown) {
    const name = validateFolderName(inputName);
    const directory = await this.directory(threadId,parent);
    if (!directory.canCreateFolder) throw new Error('当前 Agent 无法在此目录创建文件夹');
    if (directory.hostKey !== 'local') return this.nodes.createWorkspaceDirectory(directory.hostKey,directory.memberId,parent,name);
    const created = path.join(directory.path,name);
    await fs.mkdir(created,{mode:0o770});
    return {path:await fs.realpath(created),created:true};
  }
}
