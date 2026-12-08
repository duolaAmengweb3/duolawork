import fs from 'node:fs';
import path from 'node:path';
import { WorkspaceLeases } from './workspace-leases.js';
import { createHash } from 'node:crypto';
import type { DuolaWorkDatabase } from './db.js';
import { canSelectWorkspaceDirectory, memberExecutionNodeId, type ThreadRecord, type ResolvedThreadWorkspace, type HostWorkspaceBinding } from '../shared/types.js';

export function workspaceScope(host: string | null, directory: string | null) {
  return JSON.stringify([host, directory ?? '@scratch']);
}

export function workspaceScopeSuffix(scope: string) {
  return createHash('sha256').update(scope).digest('hex').slice(0, 20);
}

export class WorkspaceService {
  public readonly leases = new WorkspaceLeases();
  constructor(private readonly db: DuolaWorkDatabase) {
    db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS v2_thread_workspace_bindings (
        thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
        host_key TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('bound','unbound')),
        workspace_path TEXT, workspace_strategy TEXT NOT NULL DEFAULT 'root',
        worktree_path TEXT, branch_name TEXT, base_ref TEXT, updated_at TEXT NOT NULL,
        CHECK((mode='bound' AND workspace_path IS NOT NULL) OR (mode='unbound' AND workspace_path IS NULL)),
        PRIMARY KEY(thread_id,host_key)
      );
      CREATE TABLE IF NOT EXISTS v2_project_workspace_roots (
        project_id TEXT NOT NULL REFERENCES v2_projects(id) ON DELETE CASCADE,
        host_key TEXT NOT NULL, workspace_root TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id,host_key)
      );
      CREATE TABLE IF NOT EXISTS v2_member_workspace_sessions (
        thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES v2_members(id), workspace_scope_key TEXT NOT NULL,
        native_session_id TEXT, bridge_meta_json TEXT, last_seen_seq INTEGER NOT NULL DEFAULT 0,
        context_epoch TEXT NOT NULL DEFAULT '', delivered_revisions_json TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(thread_id,member_id,workspace_scope_key)
      );
    `);
    if (!db.getSetting('workspace.hosts.migrated', false)) this.migrate();
  }

  private migrate() {
    this.db.inTransaction(() => {
      this.db.sqlite.exec(`INSERT OR IGNORE INTO v2_project_workspace_roots
        SELECT id,'local',workspace_root,updated_at FROM v2_projects WHERE workspace_root IS NOT NULL;
        INSERT OR IGNORE INTO v2_thread_workspace_bindings
        SELECT id,COALESCE(workspace_node_id,'local'),'bound',workspace_path,workspace_strategy,
          worktree_path,branch_name,base_ref,updated_at FROM v2_threads WHERE workspace_path IS NOT NULL;`);
      // Node kind and hostname are labels. Retaining node IDs also preserves separately paired computers.
      const cursors = this.db.sqlite.prepare(`SELECT c.*,t.workspace_path,t.workspace_node_id
        FROM v2_handoff_cursors c JOIN v2_threads t ON t.id=c.thread_id`).all();
      const seed = this.db.sqlite.prepare(`INSERT OR IGNORE INTO v2_member_workspace_sessions
        (thread_id,member_id,workspace_scope_key,native_session_id,bridge_meta_json,last_seen_seq,context_epoch,delivered_revisions_json,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`);
      for (const cursor of cursors) {
        const member = this.db.getMember(String(cursor.member_id));
        if (!member) continue;
        const host = memberExecutionNodeId(member) ?? 'local';
        let meta: Record<string,unknown> | null = null;
        try { meta = cursor.bridge_meta_json ? JSON.parse(String(cursor.bridge_meta_json)) : null; }
        catch { /* An old malformed cursor must not prevent the workspace migration. */ }
        const directory = typeof meta?.duolaworkWorkspace === 'string' ? meta.duolaworkWorkspace
          : (cursor.workspace_node_id ?? 'local') === host ? cursor.workspace_path as string | null : null;
        if (directory && (meta?.duolaworkWorkspaceNodeId ?? cursor.workspace_node_id ?? 'local') !== host) continue;
        seed.run(cursor.thread_id, cursor.member_id, workspaceScope(host, directory), cursor.native_session_id,
          cursor.bridge_meta_json, cursor.last_seen_seq, cursor.context_epoch, cursor.delivered_revisions_json, cursor.updated_at);
      }
      this.db.setSetting('workspace.hosts.migrated', true);
    });
  }

  mainThreadId(threadId: string) {
    return String(this.db.sqlite.prepare('SELECT main_thread_id FROM v2_workmates WHERE thread_id=?').get(threadId)?.main_thread_id ?? threadId);
  }

  private bindings(threadId: string) {
    return this.db.sqlite.prepare(`SELECT thread_id AS threadId,host_key AS hostKey,mode,workspace_path AS workspacePath,
      workspace_strategy AS workspaceStrategy,worktree_path AS worktreePath,branch_name AS branchName,base_ref AS baseRef,
      updated_at AS updatedAt FROM v2_thread_workspace_bindings WHERE thread_id=?`).all(threadId) as unknown as HostWorkspaceBinding[];
  }

  hostLabel(host: string | null) {
    if (!host) return '当前 Agent';
    return host === 'local' ? '本机' : String(this.db.sqlite.prepare('SELECT name FROM v2_nodes WHERE id=?').get(host)?.name ?? '执行节点');
  }

  resolve(threadId: string, memberId?: string): ResolvedThreadWorkspace {
    const thread = this.db.sqlite.prepare('SELECT active_owner_member_id FROM v2_threads WHERE id=?').get(threadId);
    if (!thread) throw new Error('对话不存在');
    const member = this.db.getMember(memberId ?? String(thread.active_owner_member_id));
    const host = member && canSelectWorkspaceDirectory(member) ? memberExecutionNodeId(member) ?? 'local' : null;
    const mainThreadId = this.mainThreadId(threadId);
    const allBindings = this.bindings(threadId);
    const parentBindings = mainThreadId !== threadId ? this.bindings(mainThreadId) : [];
    const own = allBindings.find(binding => binding.hostKey === host);
    const binding = own ?? parentBindings.find(binding => binding.hostKey === host);
    let source: ResolvedThreadWorkspace['source'] = binding?.mode === 'unbound' ? 'explicit_unbound'
      : binding ? own ? 'self' : 'inherited_main' : 'scratch';
    let compatibility: ResolvedThreadWorkspace['compatibility'] = host ? 'ready' : 'unsupported';
    let effectivePath = binding?.workspacePath ?? null;
    const node = host && host !== 'local' ? this.db.sqlite.prepare('SELECT * FROM v2_nodes WHERE id=?').get(host) : null;
    const caps = node ? JSON.parse(String(node.capabilities_json)) : null;
    const otherHostBindings = [...allBindings, ...parentBindings.filter(parent => !allBindings.some(own => own.hostKey === parent.hostKey))]
      .filter(binding => binding.hostKey !== host && binding.mode === 'bound')
      .map(binding => ({hostKey:binding.hostKey,hostLabel:this.hostLabel(binding.hostKey),workspacePath:binding.workspacePath!}));
    if (host && !binding && otherHostBindings.length) compatibility = 'host_unconfigured';
    if (effectivePath) {
      if (host === 'local') {
        try {
          effectivePath = fs.realpathSync(effectivePath);
          if (!fs.statSync(effectivePath).isDirectory()) throw new Error();
          fs.accessSync(effectivePath, fs.constants.R_OK | fs.constants.X_OK);
        } catch { effectivePath = null; compatibility = 'root_unavailable'; }
      } else {
        const paths = /^[A-Za-z]:|^\\\\/.test(effectivePath) ? path.win32 : path.posix;
        if (!caps?.allowWorkspaceBrowse || !caps?.allowedWorkspaceRoots?.some((root: string) => {
          const relative = paths.relative(root, effectivePath!);
          return !paths.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + paths.sep);
        })) { effectivePath = null; compatibility = 'root_unavailable'; }
      }
    }
    if (host && host !== 'local' && (!node || node.status !== 'online')) compatibility = 'host_offline';
    return {threadId,mainThreadId,isMate:mainThreadId!==threadId,targetHostKey:host,targetHostLabel:this.hostLabel(host),
      effectiveHostKey:host,effectivePath,effectiveNodeId:host && host !== 'local' ? host : null,source,compatibility,
      otherHostBindings,allBindings:allBindings.map(binding=>({...binding,hostLabel:this.hostLabel(binding.hostKey)})),
      canBrowseTargetHost:host === 'local' || Boolean(caps?.allowWorkspaceBrowse && caps.allowedWorkspaceRoots?.length)};
  }

  project(thread: ThreadRecord): ThreadRecord {
    const workspace = this.resolve(thread.id);
    const binding = this.bindings(thread.id).find(binding => binding.hostKey === workspace.targetHostKey)
      ?? this.bindings(workspace.mainThreadId).find(binding => binding.hostKey === workspace.targetHostKey);
    return {...thread, workspace, workspacePath:workspace.effectivePath, workspaceNodeId:workspace.effectiveNodeId,
      workspaceStrategy:binding?.workspaceStrategy ?? 'root', worktreePath:binding?.worktreePath ?? null,
      branchName:binding?.branchName ?? null,baseRef:binding?.baseRef ?? null};
  }

  set(threadId: string, host: string, mode: 'bound' | 'unbound' | 'inherit' | 'reset_all', directory: string | null,
    metadata: Partial<HostWorkspaceBinding> = {}) {
    if (!host || mode === 'bound' && !directory) throw new Error('请选择有效的工作目录');
    this.db.inTransaction(() => {
      if (mode === 'inherit' || mode === 'reset_all') {
        if (mode === 'inherit' && this.mainThreadId(threadId) === threadId) throw new Error('此操作仅适用于 Mate');
        if (mode === 'reset_all' && this.mainThreadId(threadId) !== threadId) throw new Error('请在主会话重置工作区');
        this.db.sqlite.prepare('DELETE FROM v2_thread_workspace_bindings WHERE thread_id=?' + (mode==='inherit'?' AND host_key=?':''))
          .run(...(mode==='inherit'?[threadId,host]:[threadId]));
      } else {
        this.db.sqlite.prepare(`INSERT INTO v2_thread_workspace_bindings VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(thread_id,host_key) DO UPDATE SET mode=excluded.mode,workspace_path=excluded.workspace_path,
          workspace_strategy=excluded.workspace_strategy,worktree_path=excluded.worktree_path,branch_name=excluded.branch_name,
          base_ref=excluded.base_ref,updated_at=excluded.updated_at`).run(threadId,host,mode,mode==='bound'?directory:null,
          metadata.workspaceStrategy??'root',metadata.worktreePath??null,metadata.branchName??null,metadata.baseRef??null,new Date().toISOString());
      }
      this.refreshFamily(threadId);
    });
    return this.resolve(threadId);
  }

  refreshFamily(threadId: string) {
    const main = this.mainThreadId(threadId);
    const ids = this.db.sqlite.prepare('SELECT thread_id FROM v2_workmates WHERE main_thread_id=?').all(main);
    for (const id of [main,...ids.map(row=>String(row.thread_id))]) {
      const resolved = this.resolve(id);
      this.db.sqlite.prepare('UPDATE v2_threads SET workspace_path=?,workspace_node_id=? WHERE id=?')
        .run(resolved.effectivePath,resolved.effectivePath ? resolved.effectiveNodeId : null,id);
    }
  }

  projectRoot(projectId: string, host: string) {
    return this.db.sqlite.prepare('SELECT workspace_root FROM v2_project_workspace_roots WHERE project_id=? AND host_key=?')
      .get(projectId,host)?.workspace_root as string | undefined;
  }

  setProjectRoot(projectId: string, host: string, directory: string) {
    this.db.sqlite.prepare(`INSERT INTO v2_project_workspace_roots VALUES(?,?,?,?) ON CONFLICT(project_id,host_key)
      DO UPDATE SET workspace_root=excluded.workspace_root,updated_at=excluded.updated_at`).run(projectId,host,directory,new Date().toISOString());
    if (host === 'local') this.db.sqlite.prepare('UPDATE v2_projects SET workspace_root=? WHERE id=?').run(directory,projectId);
  }

  shared(threadId: string, directory: string, host: string) {
    const paths = /^[A-Za-z]:|^\\\\/.test(directory) ? path.win32 : path.posix;
    const contains = (parent:string,child:string) => {
      const relative=paths.relative(parent,child);
      return !paths.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+paths.sep);
    };
    const main = this.mainThreadId(threadId);
    const mates = this.db.sqlite.prepare(`SELECT w.thread_id FROM v2_workmates w JOIN v2_threads t ON t.id=w.thread_id
      WHERE w.main_thread_id=? AND t.status='active' AND (w.is_default=0 OR EXISTS(SELECT 1 FROM v2_thread_messages WHERE thread_id=t.id))`).all(main);
    const candidates = this.db.sqlite.prepare("SELECT id FROM v2_threads WHERE status='active' AND id<>?").all(threadId);
    return candidates.some(row=> {
      const id = String(row.id);
      const resolved = this.resolve(id);
      return resolved.targetHostKey===host && resolved.effectivePath!==null &&
        (contains(resolved.effectivePath,directory) || contains(directory,resolved.effectivePath)) &&
        (id===main || mates.some(mate=>mate.thread_id===id) || this.mainThreadId(id)!==main);
    });
  }
}
