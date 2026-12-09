import { workspaceScope, workspaceScopeSuffix } from './workspace-service.js';
import { THREAD_ORCHESTRATION_NAMES, type ThreadTools } from './thread-tools.js';
import {DEBUG_TOOL_NAMES,type DebugTools} from './debug-tools.js';
import { actionBlocks } from './action-blocks.js';
import { outcomeSchema } from './task-outcomes.js';
import { chatTimeoutMessage } from '../shared/turn-timeout.js';
import { withReplyOrder } from '../shared/conversation-order.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ArtifactStore } from './artifacts.js';
import type { AuthSandbox } from './auth-sandbox.js';
import type { DuolaWorkDatabase } from './db.js';
import { CHAT_MAX_MS, type DriverRegistry } from './drivers/registry.js';
import {
  sanitizeToolSummary,
  redactSecrets,
  SPACE_AND_DUOLABASE_TOOLS,
  THREAD_TASK_TOOL_NAMES,
  type DynamicToolDefinition,
  type TurnImageAttachment
} from './drivers/types.js';
import {
  computeMessageRevision,
  isMessageDeliverable,
  type BuiltHandoffPacket,
  type HandoffEngine
} from './handoff.js';
import type { SpaceStore } from './space.js';
import { ThreadQueue, threadControlError } from './thread-queue.js';
import { TurnApprovals } from './turn-approvals.js';
import { SECRET_REQUEST_TOOL } from './drivers/turn-secrets.js';
import type { PreviewWorkspace } from './preview-workspace.js';
import { ensureWorkspaceProject, getProject } from './projects.js';
import { gitPull, discoverGitWorkspace } from './git-workspace.js';
import type { WorktreeManager } from './worktrees.js';
import { DEVELOPMENT_TOOLS, DEVELOPMENT_TOOL_NAMES, type DevelopmentTools } from './development-tools.js';
import { SUBMIT_PLAN_TOOL, PLAN_INSTRUCTIONS, normalizePlan, parsePlanReply, planMarkdown } from './plans.js';
import { getWorkMateStage, workMateFilesNote, readWorkMateFile, writeWorkMateFile } from './workmate-workspace.js';
import {
  canSelectWorkspaceDirectory,
  isExcludedClaudeVps,
  isPermissionMode,
  memberExecutionNodeId,
  resolveEffectiveDriverKind,
  supportsMemberPermissionMode,
  type ClarificationCardData,
  type ClarificationQuestionItem,
  type HandoffNoticeMeta,
  type MessageRelayKind,
  type MemberRecord,
  type MessageRelayMeta,
  type PermissionMode,
  type PlanProposal,
  type ProgressNoteItem,
  type ScopedTurnClaims,
  type ThreadMessageRecord,
  type ThreadRecord,
  type ThreeTierUsage,
  type TurnActivity,
  type TurnPhase,
  type ToolTraceItem
} from '../shared/types.js';

export const DEFAULT_WORKBENCH_PROTOCOL_VERSION = 'dw2-proto-2026-12-04-v7';

const SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;

export function normalizeShortId(raw: string): string {
  const cleaned = raw.trim().replace(/^#+/, '');
  if (!SHORT_ID_RE.test(cleaned)) {
    throw threadControlError(400, 'ID 仅支持 1-24 位字母、数字、短横线或下划线，且需以字母或数字开头');
  }
  return cleaned;
}

export function assertShortIdAvailable(db: DuolaWorkDatabase, shortId: string, excludeThreadId?: string): void {
  const row = excludeThreadId
    ? db.sqlite.prepare('SELECT id FROM v2_threads WHERE LOWER(short_id) = LOWER(?) AND id != ?').get(shortId, excludeThreadId)
    : db.sqlite.prepare('SELECT id FROM v2_threads WHERE LOWER(short_id) = LOWER(?)').get(shortId);
  if (row) {
    throw threadControlError(409, '该 ID 已被占用，请换一个');
  }
}

export function allocateShortId(db: DuolaWorkDatabase, prefix: 'M' | 'T'): string {
  const rows = db.sqlite.prepare('SELECT short_id FROM v2_threads WHERE short_id IS NOT NULL')
    .all() as Array<{ short_id: string }>;
  const usedLower = new Set(rows.map(row => row.short_id.toLowerCase()));
  let n = 1;
  while (usedLower.has(`${prefix.toLowerCase()}${n}`)) n += 1;
  return `${prefix}${n}`;
}

export type ServerEventListener = (event: {
  type: string;
  threadId?: string;
  taskId?: string;
  runId?: string;
  payload?: unknown;
}) => void;

export interface StructuredActionHandler {
  executeTool: (
    claims: ScopedTurnClaims,
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<unknown>;
  createOrUpdateTaskSync?: (
    claims: ScopedTurnClaims,
    args: Record<string, unknown>,
    newTaskId?: string
  ) => { task: { id: string } };
  getActiveTasksSummaryForThread: (threadId: string) => string[];
  getSpaceMaterialsSummaryForThread?: (
    threadId: string,
    options?: { includeLocalPaths?: boolean }
  ) => string;
}

const previousRecipientSql = `(
  SELECT u.target_member_id FROM v2_thread_messages u
  WHERE u.thread_id = m.thread_id AND u.seq < m.seq AND u.author_kind = 'user'
  ORDER BY u.seq DESC LIMIT 1
)`;

function stripReceiptTaskActions(text: string) {
  return actionBlocks(text, /<duolawork_(?:task|ask)>([\s\S]*?)<\/duolawork_(?:task|ask)>/gi).cleaned;
}

const workMateTools: DynamicToolDefinition[] = [
  { name: 'workmate_brief_update', description: '可选：记录同组共享目标、约束、取舍、分工或发现。不调用也可正常协作；讨论中的想法不要自动当作已确认要求。', inputSchema: {
    type: 'object', properties: { briefId: { type: 'string' }, create: { type: 'boolean' }, title: { type: 'string' }, goal: { type: 'string' },
      constraints: { type: 'array', items: { type: 'string' } }, decisions: { type: 'array', items: { type: 'string' } },
      deliverables: { type: 'array', items: { type: 'string' } }, baseVersion: { type: 'integer' }, sourceMessageId: { type: 'string' },
      assignments: { type: 'array', items: { type: 'object', properties: { threadId: { type: 'string' }, focus: { type: 'string' },
        roleTag: { type: 'string' }, statusText: { type: 'string' }, dependsOn: { type: 'array', items: { type: 'string' } } } } },
      note: { type: 'object', properties: { summary: { type: 'string' }, kind: { type: 'string', enum: ['finding', 'conflict'] } } }
    }
  } },
  { name: 'workmate_context', description: '读取主会话或同组 Mate 最近的对话与执行状态。', inputSchema: {
    type: 'object', properties: { threadId: { type: 'string' }, briefId: { type: 'string' }, fromSeq: { type: 'integer' }, toSeq: { type: 'integer' } }, required: ['threadId']
  } },
  { name: 'workmate_send', description: '按用户要求投递给同组另一会话。优先原生补充，不能实时带入时自动排队，不停止当前工作。', inputSchema: {
    type: 'object', properties: { threadId: { type: 'string' }, body: { type: 'string' }, briefId: { type: 'string' }, preferSteer: { type: 'boolean' } }, required: ['threadId', 'body']
  } },
  { name: 'workmate_watch', description: '按用户要求登记同组会话的定时检查、开发节点检查或完工验收。', inputSchema: {
    type: 'object', properties: {
      observerThreadId: { type: 'string', description: '接收检查的会话 ID，可为主会话或 Mate' },
      targetThreadId: { type: 'string', description: '要检查的会话 ID。绑定该会话下一轮普通执行，可在派发开发前登记' },
      targetMessageId: { type: 'string', description: '已开始的 Agent 对话回合 ID' },
      targetRunId: { type: 'string', description: '已有任务运行 ID' },
      intervalSeconds: { type: 'integer', minimum: 15 },
      checkpoints: { type: 'boolean', description: '每次执行 Agent 调用 workmate_checkpoint 时独立检查' },
      review: { type: 'boolean', description: '成功完工时验收' }, instructions: { type: 'string' },
      autoRework: { type: 'boolean', description: '仅在用户明确授权自动返工时启用' }
    },
    description: 'targetThreadId、targetMessageId 与 targetRunId 三选一。'
  } },
  { name: 'workmate_checkpoint', description: '提交本对话当前执行的一个已完成开发节点，自动通知已登记的检查会话，提交后继续推进。', inputSchema: {
    type: 'object', properties: {
      key: { type: 'string', description: '本回合内唯一的节点标识，重试复用同一值' },
      title: { type: 'string' }, summary: { type: 'string', description: '完成内容、验证结果及证据说明' },
      paths: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '提交给检查方的工作目录相对文件路径，会取当前文本快照' }
    }, required: ['key', 'title', 'summary']
  } },
  { name: 'workmate_file_read', description: '列出共享目录的文本文件，或读取指定文件及其 baseSha256。', inputSchema: {
    type: 'object', properties: { path: { type: 'string' } }
  } },
  { name: 'workmate_material_read', description: '按实际资料 ID 读取主会话的协作产物。', inputSchema: {
    type: 'object', properties: { kind: { type: 'string', enum: ['file', 'document', 'link'] }, id: { type: 'string' } }, required: ['kind', 'id']
  } },
  { name: 'workmate_file_write', description: '按读取时的 baseSha256 更新共享目录文件，版本不符时保留冲突稿。新建文件传 null。', inputSchema: {
    type: 'object', properties: { path: { type: 'string' }, baseSha256: { type: ['string', 'null'] }, content: { type: 'string' } },
    required: ['path', 'baseSha256', 'content']
  } }
];

function pendingOwnerSwitch(messages: ThreadMessageRecord[], targetMemberId: string) {
  const latest = messages.findLast((m) => m.authorKind === 'switch_notice');
  return latest?.handoffMeta?.status === 'pending' && latest.handoffMeta.toMemberId === targetMemberId
    ? latest
    : null;
}

export class ThreadEngine {
  public readonly queue: ThreadQueue;
  public readonly approvals: TurnApprovals;
  private readonly listeners = new Set<ServerEventListener>();
  private readonly liveTurns = new Map<string, { activity: TurnActivity; tools: ToolTraceItem[]; text: string; deltaSeq: number }>();
  private readonly stopping = new Set<string>();
  private readonly pendingInlineTaskManagement = new Map<string, Promise<string>>();
  private activityRevision = 0;
  public space?: SpaceStore;
  public debugging?:DebugTools;
  public threadTools?:ThreadTools;
  public preview?: PreviewWorkspace;
  public development?: DevelopmentTools;
  public probeWorkspace?: (member: MemberRecord, directory: string) => Promise<boolean>;
  public onWorkspaceCreated?: (thread: ThreadRecord) => void;
  private readonly inflightClientRequests = new Map<
    string,
    Promise<{
      userMessage: ThreadMessageRecord;
      agentMessage: ThreadMessageRecord;
      handoffBytes: number;
    }>
  >();
  public actionHandler?: StructuredActionHandler;
  public workMateContext?: (threadId: string, briefId?: string) => string;
  private readonly activeWorkMateBriefs = new Map<string, string | null>();
  private readonly activeReadOnlyTurns = new Set<string>();
  public workMateBriefFor(messageId: string) { return this.activeWorkMateBriefs.get(messageId); }
  public isReadOnlyTurn(messageId: string) { return this.activeReadOnlyTurns.has(messageId); }
  public workMateConfirmContext?: (threadId: string, context: string) => void;
  public workMateWorkspace?: (threadId: string) => Pick<ThreadRecord, 'workspacePath' | 'workspaceNodeId'> | undefined;

  constructor(
    private readonly db: DuolaWorkDatabase,
    private readonly artifacts: ArtifactStore,
    private readonly handoff: HandoffEngine,
    private readonly sandbox: AuthSandbox,
    private readonly registry: DriverRegistry,
    private readonly worktrees?: WorktreeManager
  ) {
    this.queue = new ThreadQueue(db, this);
    this.approvals = new TurnApprovals(db, (type, approval) => this.emit({ type, threadId: approval.threadId, payload: approval }));
  }

  public subscribe(fn: ServerEventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public getProtocolVersion(): string {
    return this.db.getSetting<string>(
      'workbench.protocol_version',
      DEFAULT_WORKBENCH_PROTOCOL_VERSION
    );
  }

  public bumpProtocolVersion(reason?: string): {
    version: string;
    updatedAt: string;
    memberCount: number;
  } {
    const version = `dw2-proto-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const updatedAt = new Date().toISOString();
    this.db.setSetting('workbench.protocol_version', version);
    this.db.setSetting('workbench.protocol_meta', {
      version,
      reason: reason?.trim() || 'manual_all_member_sync',
      updatedAt
    });
    this.emit({
      type: 'members.protocol_updated',
      payload: { version, updatedAt }
    });
    return {
      version,
      updatedAt,
      memberCount: this.db.listMembers().length
    };
  }

  public emit(event: Parameters<ServerEventListener>[0]): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // ignore listener failure
      }
    }
    if (event.type === 'thread.message_updated' && event.payload) this.queue.settled(event.payload as ThreadMessageRecord);
  }

  public createThread(input: {
    id?: string;
    title: string;
    activeOwnerMemberId: string;
    projectId?: string;
    workspacePath?: string | null;
    workspaceNodeId?: string | null;
    workspaceStrategy?: ThreadRecord['workspaceStrategy'];
    worktreePath?: string | null;
    branchName?: string | null;
    baseRef?: string | null;
    interactionMode?: ThreadRecord['interactionMode'];
    permissionMode?: PermissionMode;
    forkedFrom?: { threadId: string; messageId: string };
    initialDocTitle?: string;
    initialDocContent?: string;
    shortId?: string;
    shortIdPrefix?: 'M' | 'T';
  }): ThreadRecord {
    const member = this.db.getMember(input.activeOwnerMemberId);
    if (!member) {
      throw new Error(`未找到指定成员: ${input.activeOwnerMemberId}`);
    }
    if (isExcludedClaudeVps(member)) {
      throw new Error('按保护规则禁止在对话中绑定排除的 VPS Claude 实例');
    }

    const threadId = input.id ?? 'thr_' + randomUUID().slice(0, 12);
    const now = new Date().toISOString();

    return this.db.inTransaction(() => {
      const shortId = input.shortId !== undefined
        ? normalizeShortId(input.shortId)
        : allocateShortId(this.db, input.shortIdPrefix ?? 'T');
      if (input.shortId !== undefined) assertShortIdAvailable(this.db, shortId);
      try {
        this.db.sqlite
          .prepare(
            `INSERT INTO v2_threads (
              id, project_id, workspace_path, title, active_owner_member_id,
              bound_artifact_id, status, created_at, updated_at, workspace_node_id,
              permission_mode, forked_from_thread_id, forked_from_message_id,
              workspace_strategy, worktree_path, branch_name, base_ref, interaction_mode, short_id
            ) VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            threadId,
            input.projectId && input.projectId !== 'default' ? input.projectId
              : input.workspacePath && !input.workspaceNodeId ? ensureWorkspaceProject(this.db, input.workspacePath).id : 'default',
            input.workspacePath ?? null,
            input.title.trim() || '新对话',
            member.id,
            now,
            now,
            input.workspaceNodeId ?? null,
            input.permissionMode ?? this.defaultPermissionMode(),
            input.forkedFrom?.threadId ?? null,
            input.forkedFrom?.messageId ?? null,
            input.workspaceStrategy ?? 'root', input.worktreePath ?? null, input.branchName ?? null,
            input.baseRef ?? null, input.interactionMode ?? 'default', shortId
          );
      } catch (err) {
        if (String((err as Error).message).includes('idx_threads_short_id') || String((err as Error).message).includes('UNIQUE constraint failed: v2_threads.short_id')) {
          throw threadControlError(409, '该 ID 已被占用，请换一个');
        }
        throw err;
      }

      if (input.initialDocTitle !== undefined || input.initialDocContent !== undefined) {
        const art = this.artifacts.createArtifact({
          sourceThreadId: threadId,
          title: input.initialDocTitle ?? `${input.title.trim() || '新对话'}-文稿.md`,
          content:
            input.initialDocContent ??
            `# ${input.title.trim() || '新对话'}\n\n`,
          writerKind: 'user',
          writerId: 'owner'
        });

        this.db.sqlite
          .prepare(`UPDATE v2_threads SET bound_artifact_id = ? WHERE id = ?`)
          .run(art.id, threadId);
      }

      if (input.workspacePath) this.db.workspaces.set(threadId, input.workspaceNodeId ?? 'local', 'bound', input.workspacePath, {
        workspaceStrategy: input.workspaceStrategy, worktreePath: input.worktreePath,
        branchName: input.branchName, baseRef: input.baseRef
      });
      const created = this.getThread(threadId)!;
      const model=getProject(this.db,created.projectId)?.defaultModel;
      if(model)this.db.setSetting('inference:'+JSON.stringify([threadId,created.activeOwnerMemberId]),model);
      if (!input.forkedFrom) this.emit({ type: 'thread.created', threadId, payload: created });
      return created;
    });
  }

  public defaultPermissionMode(): PermissionMode {
    const stored = this.db.getSetting<unknown>('default_permission_mode', 'full_access');
    return isPermissionMode(stored) ? stored : 'full_access';
  }

  public async createWorkspaceThread(input: Parameters<ThreadEngine['createThread']>[0] & {
    branch?: string; startFromOrigin?: boolean;
  }) {
    const project = input.projectId ? getProject(this.db, input.projectId) : null;
    const owner = this.db.getMember(input.activeOwnerMemberId);
    const host = owner ? memberExecutionNodeId(owner) ?? 'local' : 'local';
    const workspacePath = input.workspacePath ?? (project ? this.db.workspaces.projectRoot(project.id, host) : null) ?? null;
    input = { ...input, workspaceNodeId: workspacePath && host !== 'local' ? host : null };

    const strategy = input.workspaceStrategy ?? (project?.defaultEnvMode === 'worktree' ? 'worktree' : 'root');
    if (!this.db.getMember(input.activeOwnerMemberId) || isExcludedClaudeVps(this.db.getMember(input.activeOwnerMemberId)!)) {
      throw threadControlError(400, '请选择可用的成员');
    }
    if (strategy === 'root') {
      if(project?.autoPull&&workspacePath&&!input.workspaceNodeId)await gitPull(workspacePath);
      return this.createThread({ ...input, workspacePath, workspaceStrategy: strategy });
    }
    if (input.workspaceNodeId) throw threadControlError(409, '请在工作区所在电脑创建工作树');
    const root = await discoverGitWorkspace(workspacePath);
    if (!root || !this.worktrees) throw threadControlError(409, '请先选择一个 Git 项目');
    const projectId = project?.id && project.id !== 'default' ? project.id : ensureWorkspaceProject(this.db, root).id;
    if (strategy === 'existing_worktree') {
      const selected = (await this.worktrees.list(root)).find(item => path.resolve(item.path) === path.resolve(workspacePath!));
      if (!selected || selected.bare) throw threadControlError(400, '请选择已存在的工作树目录');
      return this.createThread({ ...input, projectId, workspaceStrategy: strategy, workspacePath: selected.path,
        worktreePath: selected.path, branchName: selected.branch, baseRef: selected.head });
    }
    const created = await this.worktrees.createThreadWorktree({ repoPath: root, projectId,
      branch: input.branch || 'dw/' + randomUUID().slice(0, 10), baseRef: input.baseRef ?? undefined,
      startFromOrigin: input.startFromOrigin ?? project?.startFromOrigin ?? true });
    const thread = this.createThread({ ...input, projectId, workspaceStrategy: 'worktree', workspacePath: created.worktreePath,
      worktreePath: created.worktreePath, branchName: created.branchName, baseRef: created.baseRef });
    this.onWorkspaceCreated?.(thread);
    return thread;
  }

  public async worktreeStatus(threadId: string) {
    const thread = this.getThread(threadId);
    if (!thread) throw threadControlError(404, '对话不存在');
    const root = await discoverGitWorkspace(thread.workspacePath);
    const worktrees = root && this.worktrees ? await this.worktrees.list(root) : [];
    return { thread, isRepo: Boolean(root), worktrees, current: worktrees.find(item => path.resolve(item.path) === root) };
  }

  public async selectWorktree(threadId: string, selectedPath: unknown) {
    const original = this.getThread(threadId);
    if (!original || original.status !== 'active') throw threadControlError(404, '对话不存在');
    if (original.workspaceNodeId || this.activeTurnMessage(threadId)) throw threadControlError(409, '请等待当前回合结束后切换本机工作树');
    const status = await this.worktreeStatus(threadId);
    const selected = typeof selectedPath === 'string' && status.worktrees.find(item => path.resolve(item.path) === path.resolve(selectedPath));
    if (!selected || selected.bare) throw threadControlError(400, '请选择此项目已有的工作树');
    if (this.activeTurnMessage(threadId) || this.getThread(threadId)?.workspacePath !== original.workspacePath) throw threadControlError(409, '对话状态已变化，请刷新后重试');
    this.db.sqlite.prepare("UPDATE v2_threads SET workspace_path=?,worktree_path=?,workspace_strategy='existing_worktree',branch_name=?,base_ref=?,updated_at=? WHERE id=?")
      .run(selected.path,selected.path,selected.branch,selected.head,new Date().toISOString(),threadId);
    this.db.workspaces.set(threadId,'local','bound',selected.path,{workspaceStrategy:'existing_worktree',worktreePath:selected.path,branchName:selected.branch,baseRef:selected.head});
    const thread=this.getThread(threadId)!;
    this.emit({type:'thread.updated',threadId,payload:thread});
    return {thread};
  }

  public approvePlan(threadId:string,input:{messageId:string;memberId?:string;answers?:Record<string,unknown>}) {
    const message=this.getMessage(input.messageId);let thread=this.getThread(threadId);
    if(!thread||thread.status!=='active'||!message||message.threadId!==threadId||message.turnStatus!=='completed'||!message.plan) {
      throw threadControlError(400,'请选择已完成的方案');
    }
    let plan=message.plan;
    if(!plan.approvedAt){
      if(thread.interactionMode!=='plan')throw threadControlError(409,'请先切回方案模式再批准此方案');
      if(this.activeTurnMessage(threadId))throw threadControlError(409,'请等待当前调研结束后批准');
      if(thread.permissionMode==='read_only')throw threadControlError(409,'请先选择允许执行的权限档位');
      const member=this.db.getMember(input.memberId||thread.activeOwnerMemberId);
      if(!member||isExcludedClaudeVps(member)||!supportsMemberPermissionMode(member,thread.permissionMode??'full_access'))throw threadControlError(409,'所选执行成员不可用');
      const answers:Record<string,string>={};
      for(const question of plan.questions){
        const answer=input.answers?.[question.id];
        if(typeof answer!=='string'||!answer.trim()||answer.length>2000)throw threadControlError(400,'请先回答方案中的待确认问题');
        answers[question.id]=redactSecrets(answer.trim(),2000);
      }
      plan={...plan,approvedAt:new Date().toISOString(),executionMemberId:member.id,answers};
      const approved=plan;
      this.db.inTransaction(()=>{
        const current=this.getMessage(message.id);
        if(current?.plan?.approvedAt){plan=current.plan;return;}
        if(member.id!==thread!.activeOwnerMemberId)this.switchOwner(threadId,member.id);
        this.db.sqlite.prepare('UPDATE v2_thread_messages SET plan_json=? WHERE id=?').run(JSON.stringify(approved),message.id);
        this.db.sqlite.prepare("UPDATE v2_threads SET interaction_mode='default',updated_at=? WHERE id=? AND interaction_mode='plan'").run(approved.approvedAt!,threadId);
      });
      thread=this.getThread(threadId)!;
      this.emit({type:'thread.updated',threadId,payload:thread});
      this.emit({type:'thread.message_updated',threadId,payload:this.getMessage(message.id)});
    }
    const answers=Object.entries(plan.answers??{}).map(([id,answer])=>`${plan.questions.find(question=>question.id===id)?.question??id}：${answer}`).join('\n');
    return this.sendUserMessage({threadId,body:'请开始执行已批准的方案。'+(answers?'\n用户已确认：\n'+answers:''),
      receiptMemberId:plan.executionMemberId,idempotencyKey:'plan:'+message.id});
  }

  public async handoffWorktree(threadId: string, input: { branch: string; baseRef?: string; startFromOrigin?: boolean }, allowCurrentTurn = false) {
    const original = this.getThread(threadId);
    if (!original) throw threadControlError(404, '对话不存在');
    if (original.workspaceNodeId) throw threadControlError(409, '请在工作区所在电脑创建工作树');
    if (this.activeTurnMessage(threadId) && !allowCurrentTurn) throw threadControlError(409, '请等待当前回合结束后切换工作树');
    const root = await discoverGitWorkspace(getProject(this.db, original.projectId)?.workspaceRoot ?? original.workspacePath);
    if (!root || !this.worktrees) throw threadControlError(409, '此对话未绑定 Git 项目');
    const result = await this.worktrees.createThreadWorktree({ ...input, repoPath: root, projectId: original.projectId });
    const latest = this.getThread(threadId);
    if (!latest || latest.workspacePath !== original.workspacePath || latest.status !== 'active' ||
        (!allowCurrentTurn && this.activeTurnMessage(threadId))) throw threadControlError(409, '对话状态已变化，请刷新后选择已创建的工作树');
    this.db.sqlite.prepare(`UPDATE v2_threads SET workspace_path=?, worktree_path=?, workspace_strategy='worktree',
      branch_name=?, base_ref=?, updated_at=? WHERE id=?`).run(result.worktreePath, result.worktreePath,
        result.branchName, result.baseRef, new Date().toISOString(), threadId);
    this.db.workspaces.set(threadId,'local','bound',result.worktreePath,{workspaceStrategy:'worktree',worktreePath:result.worktreePath,branchName:result.branchName,baseRef:result.baseRef});
    const thread = this.getThread(threadId)!;
    this.onWorkspaceCreated?.(thread);
    this.emit({ type: 'thread.updated', threadId, payload: thread });
    return { ...result, thread, effectiveFrom: this.activeTurnMessage(threadId) ? 'next_turn' : 'now' };
  }

  public forkThread(threadId: string, input: { upToMessageId: string; title?: string; switchMemberId?: string }) {
    const original = this.getThread(threadId);
    if (!original) throw threadControlError(404, '对话不存在');
    const cutoff = this.getMessage(input.upToMessageId);
    if (!cutoff || cutoff.threadId !== threadId || cutoff.turnStatus !== 'completed' ||
      (cutoff.clarificationCard && !cutoff.clarificationCard.answeredAt) || !['user', 'agent'].includes(cutoff.authorKind)) {
      throw threadControlError(400, '请选择已完成的对话消息');
    }
    const fork = this.db.inTransaction(() => {
      const workspace = original;
      const created = this.createThread({
        title: input.title?.trim() || original.title + ' · 分支',
        projectId: original.projectId, workspacePath: workspace.workspacePath, workspaceNodeId: workspace.workspaceNodeId,
        activeOwnerMemberId: input.switchMemberId ?? original.activeOwnerMemberId, permissionMode: original.permissionMode,
        forkedFrom: { threadId, messageId: cutoff.id }
      });
      const copiedImages = new Map<string, string>();
      const insert = this.db.sqlite.prepare(`
        INSERT INTO v2_thread_messages(id, thread_id, seq, author_kind, author_id, target_member_id, body, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const sourceMessages = this.db.sqlite.prepare(`
        SELECT m.* FROM v2_thread_messages m
        WHERE m.thread_id = ? AND m.seq <= ? AND m.turn_status = 'completed' AND m.author_kind IN ('user','agent')
          AND NOT EXISTS (SELECT 1 FROM v2_thread_messages receipt
            WHERE receipt.thread_id = m.thread_id AND receipt.paired_message_id = m.id AND receipt.author_kind = 'task_receipt')
        ORDER BY m.seq
      `).all(threadId, cutoff.seq);
      if (!sourceMessages.some(message => message.id === cutoff.id)) throw threadControlError(400, '请选择普通对话消息');
      for (const row of sourceMessages) {
        const message = mapMessageRow(row);
        if (message.clarificationCard && !message.clarificationCard.answeredAt) continue;
        const body = message.body.replace(/(\/api\/v2\/chat-images\/)([\w-]+)/g, (ref, prefix: string, id: string) => {
          if (!copiedImages.has(id)) {
            const copyId = 'cimg_' + randomUUID();
            const result = this.db.sqlite.prepare(`
              INSERT INTO v2_chat_images(id, thread_id, name, mime_type, size_bytes, storage_rel_path, sha256, uploader_id, created_at)
              SELECT ?, ?, name, mime_type, size_bytes, storage_rel_path, sha256, uploader_id, created_at
              FROM v2_chat_images WHERE id = ? AND thread_id = ?
            `).run(copyId, created.id, id, threadId);
            if (result.changes) copiedImages.set(id, copyId);
          }
          return copiedImages.has(id) ? prefix + copiedImages.get(id) : ref;
        });
        const copiedMessageId='msg_'+randomUUID();
        insert.run(copiedMessageId, created.id, message.seq, message.authorKind,
          message.authorId, message.targetMemberId, body, message.createdAt, created.updatedAt);
        this.debugging?.html.copy(message.id,copiedMessageId,created.id);
      }
      return created;
    });
    const member=this.db.getMember(fork.activeOwnerMemberId);
    const cursor=this.handoff.getCursor(threadId,fork.activeOwnerMemberId);
    const latest=this.db.sqlite.prepare("SELECT MAX(seq) AS seq FROM v2_thread_messages WHERE thread_id=? AND author_kind IN ('user','agent')").get(threadId)?.seq;
    const attempt=this.db.sqlite.prepare("SELECT native_turn_id FROM v2_dispatch_attempts WHERE target_id=? AND status='succeeded' ORDER BY dispatched_at DESC LIMIT 1").get(cutoff.id);
    const kind=member&&resolveEffectiveDriverKind(member);
    const latestSafe=Number(latest)===cutoff.seq&&!this.activeTurnMessage(threadId)&&cursor?.lastSeenSeq===cutoff.seq;
    if(cursor?.nativeSessionId&&member&&fork.workspacePath===original.workspacePath&&
       (kind==='codex-app-server'&&(latestSafe||attempt?.native_turn_id)||kind==='claude-cli'&&latestSafe)){
      const metadata={...cursor.bridgeMeta,duolaworkWorkspace:fork.workspacePath,
        ...(kind==='claude-cli'?{claudeForkFromSession:cursor.nativeSessionId,claudeSessionInitialized:true}:
          {codexForkFromSession:cursor.nativeSessionId,...(attempt?.native_turn_id?{codexForkLastTurnId:String(attempt.native_turn_id)}:{})})};
      const nativeId=kind==='claude-cli'?randomUUID():cursor.nativeSessionId;
      const revisions=Object.fromEntries(this.listMessages(fork.id).map(message=>[message.id,computeMessageRevision(message)]));
      this.handoff.confirmHandoffDelivered(fork.id,member.id,cutoff.seq,nativeId,metadata,revisions,cursor.contextEpoch);
    }
    this.emit({ type: 'thread.created', threadId: fork.id, payload: fork });
    return fork;
  }

  public getThread(id: string): ThreadRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM v2_threads WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.db.workspaces.project(mapThreadRow(row)) : null;
  }

  public executionThread(threadId: string): ThreadRecord | null {
    const thread=this.getThread(threadId);
    if (!thread || thread.workspaceNodeId) return thread;
    const active=this.activeTurnMessage(threadId);
    const stage=active?.attemptId ? getWorkMateStage(this.db,active.attemptId) : null;
    return stage ? {...thread,workspacePath:stage.cwd} : thread;
  }

  public listThreads(): ThreadRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM v2_threads
         WHERE status = 'active'
         AND NOT EXISTS (SELECT 1 FROM v2_workmates WHERE thread_id = v2_threads.id)
         ORDER BY (pinned_at IS NOT NULL) DESC, pinned_at DESC, updated_at DESC`
      )
      .all() as Record<string, unknown>[];
    return rows.map(row => this.db.workspaces.project(mapThreadRow(row)));
  }

  public listMessages(threadId: string, range?: { fromSeq?: number; toSeq?: number }): ThreadMessageRecord[] {
    const clauses = ['thread_id = ?'];
    const args: (string | number)[] = [threadId];
    if (range?.fromSeq !== undefined) {
      clauses.push('seq >= ?');
      args.push(range.fromSeq);
    }
    if (range?.toSeq !== undefined) {
      clauses.push('seq <= ?');
      args.push(range.toSeq);
    }
    const rows = this.db.sqlite
      .prepare(
        `SELECT m.*, CASE WHEN m.turn_status IN ('canceled','failed') THEN
           (SELECT u.paired_message_id FROM v2_thread_messages u WHERE u.thread_id=m.thread_id AND u.client_request_id='continue:'||m.id) END AS continued_by,
           CASE WHEN m.author_kind = 'switch_notice' AND m.handoff_meta_json IS NOT NULL THEN ${previousRecipientSql} END AS previous_recipient
         FROM v2_thread_messages m WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`
      )
      .all(...args) as Record<string, unknown>[];
    const messages = rows.flatMap((row) => {
      const msg = mapMessageRow(row);
      const relayMeta = this.resolveRelayMeta(row);
      if (relayMeta) msg.relayMeta = relayMeta;
      const renders=this.debugging?.html.forMessage(msg.id);
      if(renders?.length)msg.htmlRenders=renders;
      if (row.continued_by) msg.continuedByMessageId = String(row.continued_by);
      const live = msg.turnStatus === 'running' && this.liveTurns.get(msg.id);
      if (live) {
        msg.activity = live.activity;
        msg.toolTrace = [...live.tools];
        if (live.text && (!msg.body || msg.body === '正在处理…')) {
          msg.body = live.text;
          msg.liveDeltaSeq = live.deltaSeq;
        }
      }
      // Older collapsed switches recorded the last selected member, even when they received no turn.
      if (msg.handoffMeta && typeof row.previous_recipient === 'string') {
        if (msg.handoffMeta.toMemberId === row.previous_recipient) return [];
        msg.handoffMeta.fromMemberId = row.previous_recipient;
      }
      return [msg];
    });
    return withReplyOrder(messages);
  }

  public appendSystemMessage(input: {
    threadId: string;
    authorKind: 'system_task_card' | 'switch_notice' | 'agent';
    authorId: string;
    body: string;
    artifactRefs?: string[];
    taskCard?: ThreadMessageRecord['taskCard'];
    handoffMeta?: HandoffNoticeMeta | null;
  }): ThreadMessageRecord {
    const msg = this.db.inTransaction(() => {
      const nextSeq = this.nextMessageSeq(input.threadId);
      const id = 'msg_' + randomUUID().slice(0, 12);
      const now = new Date().toISOString();
      this.db.sqlite
        .prepare(
          `INSERT INTO v2_thread_messages (
            id, thread_id, seq, author_kind, author_id, target_member_id, attempt_id,
            body, artifact_refs_json, task_card_json, handoff_meta_json, turn_status, usage_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, 'completed', NULL, ?, ?)`
        )
        .run(
          id,
          input.threadId,
          nextSeq,
          input.authorKind,
          input.authorId,
          input.body,
          JSON.stringify(input.artifactRefs ?? []),
          input.taskCard ? JSON.stringify(input.taskCard) : null,
          input.handoffMeta ? JSON.stringify(input.handoffMeta) : null,
          now,
          now
        );
      this.db.sqlite
        .prepare(`UPDATE v2_threads SET updated_at = ? WHERE id = ?`)
        .run(now, input.threadId);
      return this.getMessage(id)!;
    });
    this.emit({ type: 'thread.message', threadId: input.threadId, payload: msg });
    return msg;
  }

  /**
   * Switches the active conversational owner without disturbing any in-flight turn of the previous owner.
   * Zero model calls occur on switch.
   */
  public switchOwner(threadId: string, nextOwnerMemberId: string): ThreadRecord {
    const thread = this.getThread(threadId);
    if (!thread) throw new Error(`对话不存在: ${threadId}`);
    const nextMember = this.db.getMember(nextOwnerMemberId);
    if (!nextMember) throw new Error(`成员不存在: ${nextOwnerMemberId}`);
    if (isExcludedClaudeVps(nextMember)) {
      throw new Error('禁止切换至被排除的 VPS Claude 实例');
    }
    if (thread.activeOwnerMemberId === nextOwnerMemberId) {
      return thread;
    }

    const previousOwnerId = thread.activeOwnerMemberId;
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(`UPDATE v2_threads SET active_owner_member_id = ?, updated_at = ? WHERE id = ?`)
      .run(nextOwnerMemberId, now, threadId);

    const latest = this.db.sqlite
      .prepare(
        `SELECT id, author_kind, handoff_meta_json, ${previousRecipientSql} AS previous_recipient
         FROM v2_thread_messages m WHERE thread_id = ?
         ORDER BY seq DESC LIMIT 1`
      )
      .get(threadId) as
      | { id: string; author_kind: string; handoff_meta_json: string | null; previous_recipient: string | null }
      | undefined;

    let existingMeta: HandoffNoticeMeta | null = null;
    if (latest?.handoff_meta_json) {
      try {
        existingMeta = JSON.parse(latest.handoff_meta_json) as HandoffNoticeMeta;
      } catch {
        existingMeta = null;
      }
    }

    const originalOwnerId = latest?.previous_recipient ?? existingMeta?.fromMemberId ?? previousOwnerId;
    if (latest?.author_kind === 'switch_notice' && existingMeta?.status === 'pending' &&
        originalOwnerId === nextOwnerMemberId) {
      // No turn was sent to an intermediate owner. Withdraw the outstanding handoff.
      this.db.sqlite.prepare('DELETE FROM v2_thread_messages WHERE id = ?').run(latest.id);
    } else if (latest?.author_kind === 'switch_notice' && existingMeta?.status !== 'delivered') {
      const pendingMeta: HandoffNoticeMeta = {
        status: 'pending',
        fromMemberId: originalOwnerId,
        toMemberId: nextOwnerMemberId,
        reason: 'member_switch'
      };
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages SET body = ?, handoff_meta_json = ?, updated_at = ? WHERE id = ?`
        )
        .run(`已切换至 ${nextMember.name}`, JSON.stringify(pendingMeta), now, latest.id);
      const updatedNotice = this.getMessage(latest.id);
      if (updatedNotice) {
        this.emit({ type: 'thread.message_updated', threadId, payload: updatedNotice });
      }
    } else {
      this.appendSystemMessage({
        threadId,
        authorKind: 'switch_notice',
        authorId: 'system',
        body: `已切换至 ${nextMember.name}`,
        handoffMeta: {
          status: 'pending',
          fromMemberId: previousOwnerId,
          toMemberId: nextOwnerMemberId,
          reason: 'member_switch'
        }
      });
    }

    this.db.workspaces.refreshFamily(threadId);
    const updated = this.getThread(threadId)!;
    this.emit({ type: 'thread.owner_switched', threadId, payload: updated });
    return updated;
  }

  /**
   * Updates editable thread metadata such as title, bound workspace folder, or status.
   */
  public updateThread(
    threadId: string,
    patch: {
      title?: string;
      workspacePath?: string | null;
      workspaceNodeId?: string | null;
      projectId?: string;
      status?: 'active' | 'archived';
      pinned?: boolean;
      permissionMode?: PermissionMode;
      interactionMode?: ThreadRecord['interactionMode'];
      shortId?: string;
    }
  ): ThreadRecord {
    const existing = this.getThread(threadId);
    if (!existing) throw new Error(`对话不存在: ${threadId}`);
    if (patch.interactionMode !== undefined && patch.interactionMode !== existing.interactionMode && this.activeTurnMessage(threadId)) {
      throw threadControlError(409,'请等待当前回合结束后切换方案模式');
    }
    const nextShortId = patch.shortId !== undefined
      ? (() => {
          const normalized = normalizeShortId(patch.shortId);
          assertShortIdAvailable(this.db, normalized, threadId);
          return normalized;
        })()
      : existing.shortId ?? null;

    const nextTitle =
      typeof patch.title === 'string' && patch.title.trim()
        ? patch.title.trim().slice(0, 80)
        : existing.title;
    const nextWorkspace =
      patch.workspacePath === undefined
        ? existing.workspacePath
        : patch.workspacePath
          ? String(patch.workspacePath).trim() || null
          : null;
    const nextWorkspaceNodeId =
      patch.workspaceNodeId === undefined
        ? existing.workspaceNodeId ?? null
        : patch.workspaceNodeId
          ? String(patch.workspaceNodeId).trim() || null
          : null;
    const nextStatus =
      patch.status === 'active' || patch.status === 'archived' ? patch.status : existing.status;
    const now = new Date().toISOString();
    const projectId = patch.projectId ?? existing.projectId;
    const nextPinnedAt =
      patch.pinned === undefined
        ? existing.pinnedAt
        : patch.pinned
          ? existing.pinnedAt ?? now
          : null;

    try {
      this.db.sqlite
        .prepare(
          `UPDATE v2_threads
           SET title = ?, workspace_path = ?, workspace_node_id = ?, status = ?, pinned_at = ?, permission_mode = ?, updated_at = ?, project_id = ?, interaction_mode = ?, short_id = ?
           WHERE id = ?`
        )
        .run(nextTitle, nextWorkspace, nextWorkspaceNodeId, nextStatus, nextPinnedAt,
          patch.permissionMode ?? existing.permissionMode ?? 'full_access', now, projectId,
          patch.interactionMode ?? existing.interactionMode ?? 'default', nextShortId, threadId);
    } catch (err) {
      if (String((err as Error).message).includes('idx_threads_short_id') || String((err as Error).message).includes('UNIQUE constraint failed: v2_threads.short_id')) {
        throw threadControlError(409, '该 ID 已被占用，请换一个');
      }
      throw err;
    }

    if (patch.workspacePath !== undefined || patch.workspaceNodeId !== undefined) {
      const member = this.db.getMember(existing.activeOwnerMemberId)!;
      this.db.workspaces.set(threadId, patch.workspaceNodeId !== undefined ? nextWorkspaceNodeId ?? 'local' : memberExecutionNodeId(member) ?? 'local',
        nextWorkspace ? 'bound' : 'unbound', nextWorkspace);
    }
    const updated = this.getThread(threadId)!;
    this.emit({ type: 'thread.updated' , threadId, payload: updated });
    return updated;
  }

  /**
   * Requests cooperative cancellation of the latest in-flight dispatch attempt on a thread.
   */
  public isStopping(threadId: string) { return this.stopping.has(threadId); }

  public async abortActiveTurn(threadId: string) {
    if (this.stopping.has(threadId)) throw threadControlError(409, '当前回合正在停止');
    this.stopping.add(threadId);
    try {
      return await this.abortThreadTurn(threadId);
    } finally {
      this.stopping.delete(threadId);
    }
  }

  private async abortThreadTurn(threadId: string): Promise<{
    aborted: boolean;
    nativeStopped: boolean | null;
    message: ThreadMessageRecord | null;
  }> {
    const attemptRow = this.db.sqlite
      .prepare(
        `SELECT * FROM v2_dispatch_attempts
         WHERE thread_id = ? AND status IN ('prepared', 'dispatched', 'running', 'reconciling')
         ORDER BY dispatched_at DESC LIMIT 1`
      )
      .get(threadId) as Record<string, unknown> | undefined;

    const now = new Date().toISOString();
    let aborted = false;
    let nativeStopped: boolean | null = null;

    const activeMsgRow = this.db.sqlite
      .prepare(
        `SELECT id FROM v2_thread_messages
         WHERE thread_id = ? AND author_kind = 'agent' AND turn_status IN ('queued', 'running')
         ORDER BY seq DESC LIMIT 1`
      )
      .get(threadId) as { id: string } | undefined;

    if (activeMsgRow) {
      this.queue.pause(threadId, 'canceled');
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET turn_status = 'canceled',
               body = CASE WHEN trim(body) = '' THEN '已停止本轮生成' ELSE body END,
               updated_at = ?
           WHERE id = ? AND turn_status IN ('queued', 'running')`
        )
        .run(now, activeMsgRow.id);
    }

    if (attemptRow) {
      const attemptId = String(attemptRow.id);
      const attempt = this.registry.getAttempt(attemptId);
      const member = attempt ? this.db.getMember(attempt.memberId) : null;
      this.db.sqlite
        .prepare(
          `UPDATE v2_dispatch_attempts
           SET status = 'failed', slot_held = 0, error_message = '已由用户停止', settled_at = ?
           WHERE id = ? AND status IN ('prepared', 'dispatched', 'running', 'reconciling')`
        )
        .run(now, attemptId);
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET turn_status = 'canceled',
               body = CASE WHEN trim(body) = '' THEN '已停止本轮生成' ELSE body END,
               updated_at = ?
           WHERE attempt_id = ? AND turn_status IN ('queued', 'running')`
        )
        .run(now, attemptId);
      this.registry.cancelDispatchedAttempt(attemptId, 'ATTEMPT_CANCELED');
      if (attempt && member && (attempt.status === 'dispatched' || attempt.status === 'running' || attempt.status === 'reconciling')) {
        try {
          aborted = await this.registry.getDriver(member.driverKind).abortTurn(member, attempt);
        } catch {
          aborted = false;
        }
        nativeStopped = aborted;
      } else if (attempt) {
        aborted = true;
      }
      if (attempt) {
        this.registry.releaseMemberSlot(attempt.memberId, attempt.id);
      }
    }

    const msgRow = this.db.sqlite
      .prepare(
        `SELECT id FROM v2_thread_messages
         WHERE thread_id = ? AND author_kind = 'agent' AND turn_status IN ('queued', 'running', 'canceled')
         ORDER BY seq DESC LIMIT 1`
      )
      .get(threadId) as { id: string } | undefined;

    if (msgRow) {
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET turn_status = 'canceled',
               body = CASE WHEN trim(body) = '' THEN '已停止本轮生成' ELSE body END,
               updated_at = ?
           WHERE id = ? AND turn_status IN ('running', 'canceled')`
        )
        .run(now, msgRow.id);
      const msg = this.getMessage(msgRow.id);
      if (msg) {
        this.emit({ type: 'thread.message_updated', threadId, payload: msg });
      }
      if (nativeStopped === false) this.queue.pause(threadId, 'stop_unconfirmed');
      return { aborted: aborted || Boolean(attemptRow), nativeStopped, message: msg };
    }

    return { aborted, nativeStopped, message: null };
  }

  public getRequestMessage(threadId: string, key: string) {
    const row = this.db.sqlite.prepare('SELECT paired_message_id FROM v2_thread_messages WHERE thread_id = ? AND client_request_id = ?')
      .get(threadId, key) as { paired_message_id: string | null } | undefined;
    const message = row?.paired_message_id ? this.getMessage(row.paired_message_id) : null;
    if (message) message.activity = this.liveTurns.get(message.id)?.activity;
    return message;
  }

  public requestHasAttempt(attemptId: string) {
    return this.registry.getAttempt(attemptId) !== null;
  }

  public requestHasStarted(attemptId: string) {
    const attempt = this.registry.getAttempt(attemptId);
    return attempt?.status === 'running' || attempt?.status === 'succeeded';
  }

  public isWorkMateStopUncertain(messageId: string) {
    const message = this.getMessage(messageId);
    const attempt = message?.attemptId ? this.registry.getAttempt(message.attemptId) : null;
    return Boolean(message && message.turnStatus !== 'completed' && attempt &&
      attempt.errorMessage !== 'WorkMate 确认停止旧回合' && attempt.status !== 'succeeded');
  }

  public activeTurnMessage(threadId: string): ThreadMessageRecord | null {
    const row = this.db.sqlite.prepare(`
      SELECT * FROM v2_thread_messages WHERE thread_id = ? AND author_kind = 'agent'
        AND turn_status IN ('running','queued') ORDER BY seq DESC LIMIT 1
    `).get(threadId);
    return row ? mapMessageRow(row) : null;
  }

  public async steerActiveTurn(message: ThreadMessageRecord, body: string, key: string, recordMessage: boolean | string = true) {
    const attempt = message.attemptId ? this.registry.getAttempt(message.attemptId) : null;
    const member = attempt && this.db.getMember(attempt.memberId);
    if (!attempt || !member) return 'queued';
    // Image attachments need their node-local bytes hydrated by the next dispatch.
    if (/!\[[^\]]*\]\([^)]*\/api\/v2\/chat-images\//.test(body)) return 'queued';
    const driver = this.registry.getDriver(member.driverKind);
    if (!driver.steerTurn) return 'stop_and_send';
    const result = await driver.steerTurn(member, attempt, body, key);
    if (result === 'steered' && recordMessage) {
      const storedBody = typeof recordMessage === 'string' ? recordMessage : body;
      const now = new Date().toISOString();
      const id = 'msg_' + randomUUID();
      this.db.sqlite.prepare(`
        INSERT INTO v2_thread_messages(id, thread_id, seq, author_kind, author_id, target_member_id, body,
          client_request_id, paired_message_id, created_at, updated_at)
        VALUES (?, ?, ?, 'user', 'owner', ?, ?, ?, ?, ?, ?)
      `).run(id, message.threadId, this.nextMessageSeq(message.threadId), attempt.memberId, storedBody,
        'queue:' + key, message.id, now, now);
      this.emit({ type: 'thread.message', threadId: message.threadId, payload: this.getMessage(id) });
    }
    return result;
  }

  public async stopForWorkMate(threadId: string, messageId: string, allowOtherDrivers = false) {
    const message = this.getMessage(messageId);
    if (!message || message.threadId !== threadId || !['queued', 'running'].includes(message.turnStatus)) return true;
    const attempt = message.attemptId ? this.registry.getAttempt(message.attemptId) : null;
    if (attempt && attempt.status !== 'prepared') {
      const member = this.db.getMember(attempt.memberId);
      if (!member || (!allowOtherDrivers && !['codex-app-server', 'claude-cli', 'acp-stdio'].includes(member.driverKind))) return false;
      if (!await this.registry.getDriver(member.driverKind).abortTurn(member, attempt).catch(() => false)) return false;
    }
    const timestamp = new Date().toISOString();
    this.db.inTransaction(() => {
      this.db.sqlite.prepare(`UPDATE v2_thread_messages SET turn_status = 'canceled', updated_at = ?,
        body = CASE WHEN trim(body) = '' THEN '已停止本轮生成' ELSE body END
        WHERE id = ? AND turn_status IN ('running','queued')`).run(timestamp, messageId);
      if (attempt) this.db.sqlite.prepare(`UPDATE v2_dispatch_attempts SET status = 'failed', slot_held = 0,
        error_message = 'WorkMate 确认停止旧回合', settled_at = ? WHERE id = ? AND status <> 'succeeded'`).run(timestamp, attempt.id);
    });
    if (attempt) {
      this.registry.cancelDispatchedAttempt(attempt.id, 'ATTEMPT_CANCELED');
      this.registry.releaseMemberSlot(attempt.memberId, attempt.id);
    }
    this.emit({ type: 'thread.message_updated', threadId, payload: this.getMessage(messageId) });
    return true;
  }

  public async continueInterruptedTurn(threadId: string, messageId: string) {
    const source = this.getMessage(messageId);
    if (!source || source.threadId !== threadId || source.authorKind !== 'agent') throw new Error('找不到这条执行记录');
    const key = 'continue:' + messageId;
    const existing = () => this.db.sqlite.prepare(
      'SELECT paired_message_id FROM v2_thread_messages WHERE thread_id=? AND client_request_id=?'
    ).get(threadId, key);
    if (existing()) return { status: 'continued' };
    if (source.turnStatus === 'completed') return { status: 'completed' };
    if (!['failed', 'canceled'].includes(source.turnStatus)) return { status: 'waiting' };

    const superseded = () => Boolean(this.db.sqlite.prepare("SELECT 1 FROM v2_thread_messages WHERE thread_id=? AND seq>? AND author_kind IN ('user','agent') LIMIT 1").get(threadId, source.seq));
    if (superseded()) return { status: 'superseded' };
    const attempt = source.attemptId && this.registry.getAttempt(source.attemptId);
    const executor = this.db.getMember(source.authorId);
    if (attempt && executor && ['remote-node', 'webhook-bot', 'remote-bridge'].includes(executor.driverKind)) {
      const receipt = await this.registry.getDriver(executor.driverKind).reconcileAttempt(executor, attempt);
      if (receipt.state === 'completed' && receipt.text?.trim()) {
        this.db.inTransaction(() => {
          // The user explicitly requested this stopped result. Passive replay still respects Stop.
          if (source.turnStatus === 'canceled') this.db.sqlite.prepare(
            `UPDATE v2_thread_messages SET turn_status='failed' WHERE id=? AND attempt_id=? AND turn_status='canceled'`
          ).run(messageId, attempt.id);
          this.registry.recoverLateThreadReply(attempt, receipt);
          this.syncReconciledThreadTurns();
        });
      }
      if (receipt.state === 'still_running') {
        if (!receipt.errorMessage) return { status: source.turnStatus === 'canceled' ? 'stopping' : 'waiting' };
        if (this.getThread(threadId)?.activeOwnerMemberId === source.authorId) return { status: 'unreachable' };
      }
    }
    // A completion or a second click may have arrived while we were checking the original request.
    if (existing()) return { status: 'continued' };
    if (this.getMessage(messageId)?.turnStatus === 'completed') return { status: 'completed' };
    if (this.db.sqlite.prepare(`SELECT 1 FROM v2_thread_messages WHERE thread_id=? AND turn_status IN ('queued','running')`).get(threadId)) {
      return { status: 'busy' };
    }

    if (superseded()) return { status: 'superseded' };
    // Follow earlier continuation requests to retain the user's original goal and image references.
    let preceding = source;
    let requestText = '';
    let returnMember: string | undefined;
    for (;;) {
      const request = this.db.sqlite.prepare(
        `SELECT body,client_request_id,author_kind,target_member_id FROM v2_thread_messages
         WHERE thread_id=? AND (paired_message_id=? OR (paired_message_id IS NULL AND author_kind='user' AND seq<?))
         ORDER BY (paired_message_id IS NOT NULL) DESC, seq DESC LIMIT 1`
      ).get(threadId, preceding.id, preceding.seq) as { body: string; client_request_id: string | null; author_kind: string; target_member_id: string } | undefined;
      if (!request) break;
      requestText = request.body;
      if (request.author_kind === 'task_receipt') returnMember = request.target_member_id;
      const previous = request.client_request_id?.startsWith('continue:') && this.getMessage(request.client_request_id.slice(9));
      if (!previous || previous.threadId !== threadId || previous.seq >= preceding.seq) break;
      preceding = previous;
    }
    const ownerId = returnMember ?? this.getThread(threadId)?.activeOwnerMemberId;
    const owner = ownerId && this.db.getMember(ownerId);
    if (!owner || !['ready','busy'].includes(owner.status)) return { status: 'unavailable' };
    const operations = (source.toolTrace ?? []).slice(-12).map(t => [t.name, t.summary].filter(Boolean).join(' ')).join('、');
    const context = [
      '用户要求继续这个中断的任务。原始请求：' + requestText,
      '上一轮留下的记录：' + (source.body || '没有最终回复'),
      operations && '近期工具记录（仅表示调用过）：' + operations,
      '先核对已有文件和外部操作回执，再继续剩余工作。已完成的步骤跳过。发文、发送、支付等操作若结果不明，先查证；无法确认时告知用户，切勿重复提交。'
    ].filter(Boolean).join('\n');
    const execution = this.executeSendUserMessage({ threadId, body: '从上次中断处继续', receiptMemberId: returnMember, continuationContext: context }, key);
    if (!existing()) await execution;
    else void execution.catch(() => {}); // The normal message lifecycle persists and emits its result.
    return { status: 'continued' };
  }

  /**
   * Sends a user message EXCLUSIVELY to `thread.activeOwnerMemberId`.
   * - Mentions like `@Grok` or `@Codex` in `body` are treated strictly as plain text (0 bystander wakeups).
   * - Captures `pinnedBaseArtifactVersion` at dispatch time so if the user switches owners and edits the doc
   *   while this turn is running, a late artifact write from this turn lands safely in `conflict_branch`!
   * - Advances `handoff.last_seen_seq` ONLY after confirmed turn delivery.
   */
  public async sendUserMessage(input: {
    threadId: string;
    body: string;
    receiptMemberId?: string;
    idempotencyKey?: string;
    timeoutMs?: number;
    continuationContext?: string;
    clarifyReply?: { messageId: string; summary: string };
    workMate?: 'message' | 'observe' | 'rework';
    workMateBriefId?: string;
    unattended?: boolean;
  }): Promise<{
    userMessage: ThreadMessageRecord;
    agentMessage: ThreadMessageRecord;
    handoffBytes: number;
  }> {
    if (!input.workMate && this.db.sqlite.prepare(`SELECT 1 FROM v2_workmate_flows
      WHERE target_thread_id = ? AND status = 'stopping' LIMIT 1`).get(input.threadId)) {
      throw new Error('正在确认旧回合退出，请稍后再发送');
    }
    const cleanClientKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
        ? input.idempotencyKey.trim()
        : null;

    if (cleanClientKey?.startsWith('task-return:') || (!input.workMate && cleanClientKey?.startsWith('workmate:'))) {
      throw new Error('无效的消息请求标识');
    }
    if (!cleanClientKey) {
      return this.executeSendUserMessage(input, null);
    }

    const inflightKey = `${input.threadId}:${cleanClientKey}`;
    const existingPromise = this.inflightClientRequests.get(inflightKey);
    if (existingPromise) {
      return existingPromise;
    }

    const runPromise = this.executeSendUserMessage(input, cleanClientKey).finally(() => {
      if (this.inflightClientRequests.get(inflightKey) === runPromise) {
        this.inflightClientRequests.delete(inflightKey);
      }
    });
    this.inflightClientRequests.set(inflightKey, runPromise);
    return runPromise;
  }

  // A delivery wakes the delegator without changing the user's selected conversation owner.
  public receiveTaskResult(threadId: string, memberId: string, runId: string, context: string) {
    return this.executeSendUserMessage({ threadId, receiptMemberId: memberId,
      body: context, isTaskReceipt: true }, 'task-return:' + runId);
  }

  private async executeSendUserMessage(
    input: {
      threadId: string;
      body: string;
      receiptMemberId?: string;
      isTaskReceipt?: boolean;
      idempotencyKey?: string;
      timeoutMs?: number;
      continuationContext?: string;
      clarifyReply?: { messageId: string; summary: string };
      workMate?: 'message' | 'observe' | 'rework';
    workMateBriefId?: string;
      unattended?: boolean;
    },
    cleanClientKey: string | null
  ): Promise<{
    userMessage: ThreadMessageRecord;
    agentMessage: ThreadMessageRecord;
    handoffBytes: number;
  }> {
    const thread = this.getThread(input.threadId);
    if (!thread) throw new Error(`对话不存在: ${input.threadId}`);
    if (!input.isTaskReceipt && this.isStopping(thread.id)) throw threadControlError(409, '当前回合正在停止');
    const activeMessage = this.activeTurnMessage(thread.id);
    if (!input.isTaskReceipt && activeMessage &&
      (!cleanClientKey || this.getRequestMessage(thread.id, cleanClientKey)?.id !== activeMessage.id)) {
      throw threadControlError(409, '当前对话正在执行，请将下一条消息加入待发队列');
    }
    const clarification = input.clarifyReply?.messageId ? this.getMessage(input.clarifyReply.messageId) : null;
    const clarifyingMemberId = clarification?.threadId === thread.id && clarification.clarificationCard
      ? clarification.authorId : undefined;
    const targetMember = this.db.getMember(input.receiptMemberId ?? clarifyingMemberId ?? thread.activeOwnerMemberId);
    if (!targetMember) throw new Error(`负责人不存在: ${thread.activeOwnerMemberId}`);
    const humanTurn = !input.isTaskReceipt && !input.unattended && (!input.workMate || input.workMate === 'message');
    const permissionMode = humanTurn ? thread.permissionMode ?? 'full_access' : 'full_access';
    if (!supportsMemberPermissionMode(targetMember, permissionMode)) {
      throw threadControlError(409, '当前成员不支持所选权限，请切换权限档位或成员');
    }
    const readOnly = permissionMode === 'read_only' || thread.interactionMode === 'plan';
    const planning = thread.interactionMode === 'plan';
    if(planning&&!supportsMemberPermissionMode(targetMember,'read_only'))throw threadControlError(409,'当前成员暂不支持只读调研，请先切换编程成员');

    const cleanBody = input.body.trim();
    if (!cleanBody) throw new Error('消息内容不能为空');
    const observing = input.workMate === 'observe';
    const revising = input.workMate === 'rework';
    const resolvedWorkspace = this.db.workspaces.resolve(thread.id, targetMember.id);
    const workspace = observing ? undefined : {
      workspacePath: resolvedWorkspace.effectivePath, workspaceNodeId: resolvedWorkspace.effectiveNodeId
    };
    let nativeWorkspaceScope = workspaceScope(resolvedWorkspace.targetHostKey, workspace?.workspacePath ?? null);

    let reusedUserMsg: ThreadMessageRecord | null = null;
    let reusedAgentMsg: ThreadMessageRecord | null = null;
    let retryAttemptKeySuffix = '';

    if (cleanClientKey) {
      const existingRow = this.db.sqlite
        .prepare(
          `SELECT id, paired_message_id FROM v2_thread_messages
           WHERE thread_id = ? AND client_request_id = ? LIMIT 1`
        )
        .get(thread.id, cleanClientKey) as { id: string; paired_message_id: string | null } | undefined;

      if (existingRow) {
        const preAgent = existingRow.paired_message_id
          ? this.getMessage(existingRow.paired_message_id)
          : null;
        if (preAgent?.turnStatus === 'running') {
          this.syncReconciledThreadTurns();
        }
        const curUser = this.getMessage(existingRow.id);
        let curAgent = existingRow.paired_message_id
          ? this.getMessage(existingRow.paired_message_id)
          : null;
        const recoverUndispatched = Boolean(input.workMate && curAgent?.turnStatus === 'running' &&
          (!curAgent.attemptId || !this.registry.getAttempt(curAgent.attemptId)));
        if (
          curUser &&
          curAgent &&
          !recoverUndispatched &&
          (curAgent.turnStatus === 'completed' || curAgent.turnStatus === 'canceled' || curAgent.turnStatus === 'running' ||
            (curAgent.turnStatus === 'failed' && curAgent.attemptId &&
              ['timed_out', 'late_ignored'].includes(this.registry.getAttempt(curAgent.attemptId)?.status ?? '')))
        ) {
          if (curAgent.turnStatus === 'completed') {
            const flagRow = this.db.sqlite
              .prepare(`SELECT inline_actions_applied FROM v2_thread_messages WHERE id = ?`)
              .get(curAgent.id) as { inline_actions_applied: number } | undefined;
            if (flagRow && Number(flagRow.inline_actions_applied) === 0 && curAgent.attemptId) {
              const att = this.registry.getAttempt(curAgent.attemptId);
              if (att && att.responseText !== null) {
                const retryClaims = this.sandbox.issueScopedToken({
                  principalKind: 'thread_owner',
                  memberId: curAgent.authorId,
                  attemptId: att.id,
                  threadId: thread.id,
                  allowedArtifactIds: att.baseArtifactId ? [att.baseArtifactId] : [],
                  toolPolicy: 'duolabase_full'
                });
                try {
                  const updatedBody = await this.applyInlineArtifactAndActions(
                    att.responseText,
                    retryClaims,
                    att.baseArtifactId,
                    att.baseArtifactVersion,
                    curAgent.id
                  );
                  this.db.sqlite
                    .prepare(`UPDATE v2_thread_messages SET body = ?, updated_at = ? WHERE id = ?`)
                    .run(updatedBody, new Date().toISOString(), curAgent.id);
                  curAgent = this.getMessage(curAgent.id);
                } finally {
                  this.sandbox.revokeToken(retryClaims.token);
                }
              }
            }
          }
          if (curAgent) {
            return {
              userMessage: curUser,
              agentMessage: curAgent,
              handoffBytes: curAgent.handoffMeta?.handoffBytes ?? 0
            };
          }
        }
        if (curUser && curAgent) {
          reusedUserMsg = curUser;
          reusedAgentMsg = curAgent;
          if (!recoverUndispatched) retryAttemptKeySuffix = `:retry:${Date.now()}`;
        }
      }
    }


    if (reusedAgentMsg) {
      this.db.sqlite.prepare(
        `UPDATE v2_thread_messages SET body = '', turn_status = 'running', author_id = ?, target_member_id = ?, updated_at = ?
         WHERE id = ?`
      ).run(targetMember.id, targetMember.id, new Date().toISOString(), reusedAgentMsg.id);
      reusedAgentMsg = this.getMessage(reusedAgentMsg.id)!;
    }

    const allExistingMessages = this.listMessages(thread.id);
    const priorMessages = reusedUserMsg
      ? allExistingMessages.filter((m) => m.seq < reusedUserMsg!.seq)
      : allExistingMessages;
    const boundArtifact = thread.boundArtifactId
      ? this.artifacts.getArtifact(thread.boundArtifactId)
      : null;
    const pinnedArtifactId = boundArtifact?.id ?? null;
    const pinnedArtifactVersion = boundArtifact?.headVersion ?? null;

    const { userMsg, placeholderAgentMsg, autoRenamed } =
      reusedUserMsg && reusedAgentMsg
        ? { userMsg: reusedUserMsg, placeholderAgentMsg: reusedAgentMsg, autoRenamed: false }
        : this.db.inTransaction(() => {
            const uSeq = this.nextMessageSeq(thread.id);
            const aSeq = uSeq + 1;
            const now = new Date().toISOString();
            const uId = 'msg_' + randomUUID().slice(0, 12);
            const aId = 'msg_' + randomUUID().slice(0, 12);

            this.db.sqlite
              .prepare(
                `INSERT INTO v2_thread_messages (
                  id, thread_id, seq, author_kind, author_id, target_member_id, attempt_id,
                  body, artifact_refs_json, task_card_json, turn_status, usage_json,
                  client_request_id, paired_message_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, '[]', NULL, 'completed', NULL, ?, ?, ?, ?)`
              )
              .run(uId, thread.id, uSeq, input.isTaskReceipt ? 'task_receipt' : 'user', input.isTaskReceipt ? 'system' : 'owner', targetMember.id, cleanBody, cleanClientKey, aId, now, now);

            this.db.sqlite
              .prepare(
                `INSERT INTO v2_thread_messages (
                  id, thread_id, seq, author_kind, author_id, target_member_id, attempt_id,
                  body, artifact_refs_json, task_card_json, turn_status, usage_json, created_at, updated_at
                ) VALUES (?, ?, ?, 'agent', ?, ?, NULL, '', '[]', NULL, 'running', NULL, ?, ?)`
              )
              .run(aId, thread.id, aSeq, targetMember.id, targetMember.id, now, now);

            const isDefaultTitle = /^新(?:工作)?对话(?:\s+\d+)?$/.test(thread.title);
            const autoTitle = isDefaultTitle && !input.receiptMemberId ? cleanBody.replace(/\s+/g, ' ').slice(0, 22) : '';
            if (autoTitle) {
              this.db.sqlite
                .prepare(`UPDATE v2_threads SET title = ?, updated_at = ? WHERE id = ?`)
                .run(autoTitle, now, thread.id);
            } else {
              this.db.sqlite
                .prepare(`UPDATE v2_threads SET updated_at = ? WHERE id = ?`)
                .run(now, thread.id);
            }

            return {
              userMsg: this.getMessage(uId)!,
              placeholderAgentMsg: this.getMessage(aId)!,
              autoRenamed: Boolean(autoTitle)
            };
          });

    let clarifiedUpdatedMsg: ThreadMessageRecord | null = null;
    if (input.clarifyReply?.messageId) {
      const targetClarifyMsg = clarification;
      if (
        targetClarifyMsg &&
        targetClarifyMsg.threadId === thread.id &&
        targetClarifyMsg.clarificationCard &&
        !targetClarifyMsg.clarificationCard.answered
      ) {
        const nowAns = new Date().toISOString();
        const settledCard: ClarificationCardData = {
          ...targetClarifyMsg.clarificationCard,
          answered: true,
          answeredByMessageId: userMsg.id,
          answeredSummary: input.clarifyReply.summary || cleanBody.slice(0, 120),
          answeredAt: nowAns
        };
        this.db.sqlite
          .prepare(
            `UPDATE v2_thread_messages SET clarification_card_json = ?, updated_at = ? WHERE id = ?`
          )
          .run(JSON.stringify(settledCard), nowAns, targetClarifyMsg.id);
        clarifiedUpdatedMsg = this.getMessage(targetClarifyMsg.id);
      }
    }

    if (clarifiedUpdatedMsg) {
      this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: clarifiedUpdatedMsg });
    }
    if (autoRenamed) {
      const updatedThread = this.getThread(thread.id);
      if (updatedThread) {
        this.emit({ type: 'thread.updated', threadId: thread.id, payload: updatedThread });
      }
    }
    if (!reusedUserMsg) {
      this.emit({ type: 'thread.message', threadId: thread.id, payload: userMsg });
      this.emit({ type: 'thread.message', threadId: thread.id, payload: placeholderAgentMsg });
    } else {
      this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: placeholderAgentMsg });
    }

    const attemptId = 'att_' + randomUUID().slice(0, 12);
    let claims: ReturnType<AuthSandbox['issueScopedToken']> | null = null;
    const toolTrace: ToolTraceItem[] = [];
    const progressNotes: ProgressNoteItem[] = [];
    let liveSegmentBuf = '';
    let liveSegmentAfterTool = 0;
    const pushProgressNote = (raw: string, afterToolIndex: number) => {
      const clean = redactSecrets(raw.trim(), 1200).trim();
      if (!clean || progressNotes.length >= 24) return;
      progressNotes.push({ text: clean, afterToolIndex });
    };
    let live: { activity: TurnActivity; tools: ToolTraceItem[]; text: string; deltaSeq: number } | null = null;
    let activePacket: BuiltHandoffPacket | null = null;
    let toolClarificationCard: ClarificationCardData | null = null;
    let proposedPlan: PlanProposal | null = null;
    try {
      if (workspace?.workspacePath && this.probeWorkspace && !await this.probeWorkspace(targetMember,workspace.workspacePath).catch(()=>false)) {
        workspace.workspacePath=null;
        resolvedWorkspace.effectivePath=null;
        resolvedWorkspace.compatibility='root_unavailable';
        nativeWorkspaceScope=workspaceScope(resolvedWorkspace.targetHostKey,null);
      }
      await Promise.resolve();

      const beforeDispatchMsg = this.getMessage(placeholderAgentMsg.id);
      if (beforeDispatchMsg?.turnStatus === 'canceled') {
        return {
          userMessage: userMsg,
          agentMessage: beforeDispatchMsg,
          handoffBytes: 0
        };
      }

      const activeTasksSummary =
        this.actionHandler?.getActiveTasksSummaryForThread(thread.id) ?? [];

      const allMembers = this.db.listMembers();
      const memberNameById = new Map(allMembers.map((m) => [m.id, m.name]));
      const memberNamesSummary = allMembers.slice(0, 14)
        .map(member => member.name + (member.status === 'ready' || member.status === 'busy' ? '' : '(' + member.status + ')'))
        .join('、');
      const effectiveDriverKind = resolveEffectiveDriverKind(targetMember);
      const canReadHistoryTool =
        effectiveDriverKind === 'codex-app-server' || effectiveDriverKind === 'mock';

      const pendingSwitchNotice = pendingOwnerSwitch(priorMessages, targetMember.id);

      const protocolVersion = this.getProtocolVersion();
      const cursor = this.handoff.getCursor(thread.id, targetMember.id, nativeWorkspaceScope);
      const existingBridgeMeta = cursor?.bridgeMeta ?? null;
      const workspacePath = workspace?.workspacePath ?? null;
      const workspaceNodeId = workspace?.workspaceNodeId ?? null;
      const workspaceChanged =
        ((thread.worktreePath || existingBridgeMeta?.duolaworkWorkspace !== undefined) &&
          existingBridgeMeta?.duolaworkWorkspace !== workspacePath) ||
        (existingBridgeMeta?.duolaworkWorkspaceNodeId !== undefined &&
          existingBridgeMeta.duolaworkWorkspaceNodeId !== workspaceNodeId);
      const needsProtocolSync = !cursor || cursor.contextEpoch !== protocolVersion;

      const stateBlocks = {
        members: !observing && !revising ? memberNamesSummary : '',
        space: !observing && !revising ? (this.actionHandler?.getSpaceMaterialsSummaryForThread?.(thread.id, {
          includeLocalPaths: targetMember.location === 'local' || targetMember.location === 'local-node'
        }) ?? '') : '',
        workmates: !revising ? (() => { try { return this.workMateContext?.(thread.id, input.workMateBriefId) ?? ''; } catch { return ''; } })() : ''
      };
      try { if (this.activeWorkMateBriefs.size > 256) this.activeWorkMateBriefs.delete(this.activeWorkMateBriefs.keys().next().value!); this.activeWorkMateBriefs.set(placeholderAgentMsg.id, JSON.parse(stateBlocks.workmates || '{}').briefContext?.delivered?.briefId ?? null); } catch { /* Optional context. */ }
      if (observing || readOnly) this.activeReadOnlyTurns.add(placeholderAgentMsg.id);
      const stateSignatures = {
        members: createHash('sha256').update(stateBlocks.members).digest('hex'),
        space: createHash('sha256').update(stateBlocks.space).digest('hex'),
        workmates: createHash('sha256').update(stateBlocks.workmates).digest('hex'),
        artifact: createHash('sha256').update(JSON.stringify([pinnedArtifactId, pinnedArtifactVersion, boundArtifact?.title])).digest('hex'),
        tasks: createHash('sha256').update(JSON.stringify(activeTasksSummary)).digest('hex')
      };
      const previousState = existingBridgeMeta?.duolaworkPromptState as Partial<typeof stateSignatures> | undefined;
      const shouldShare = (key: keyof typeof stateSignatures, full = false) =>
        full || needsProtocolSync || Boolean(pendingSwitchNotice) || previousState?.[key] !== stateSignatures[key];

      const remoteRevision = revising && targetMember.driverKind === 'remote-bridge';
      const afterStageMsg = this.getMessage(placeholderAgentMsg.id);
      if (afterStageMsg?.turnStatus === 'canceled') {
        return {
          userMessage: userMsg,
          agentMessage: afterStageMsg,
          handoffBytes: 0
        };
      }

      const buildPacket = (forceFullContext: boolean): BuiltHandoffPacket | null =>
        observing || revising ? null : this.handoff.buildPromptWithBoundedHandoff({
          threadId: thread.id,
          targetMemberId: targetMember.id,
          workspaceScopeKey: nativeWorkspaceScope,
          fromMemberId: pendingSwitchNotice?.handoffMeta?.fromMemberId ?? null,
          currentUserSeq: userMsg.seq,
          currentUserBody: input.continuationContext || cleanBody,
          priorMessages,
          boundArtifact: shouldShare('artifact', forceFullContext) ? boundArtifact : null,
          activeTasksSummary: shouldShare('tasks', forceFullContext) ? activeTasksSummary : [],
          memberNameById,
          canReadHistoryTool,
          tokenBudgetMember: targetMember,
          forceFullContext
        });

      const protocolBrief = [
        ...(['host_unconfigured', 'root_unavailable'].includes(resolvedWorkspace.compatibility)
          ? ['当前执行空间尚未关联项目文件。可继续讨论；涉及原项目的读取或修改时先确认文件确实存在，通过工作区选择关联项目后再操作。'] : []),
        `<duolawork_v2_protocol version="${protocolVersion}">`,
        'DuolaWork 当前对话由你承接。按 <context_handoff> 续接。',
        '资料优先用空间工具；标签兜底：duolawork_folder(path)、duolawork_file(name,folder,encoding)、duolawork_artifact(title,folder)、duolawork_link(title,url,folder)。图片用 chat_attach_image。',
        '经 DuolaBase 连接器或 Vault HTTP 代理使用授权凭证，禁止输出密钥。',
        '派单目标、成员或周期不明确时先确认，禁止猜 Cron。用确认工具或 <duolawork_ask>{"title":"派单前确认","questions":[{"question":"多久执行一次？","options":["每天","每周"]}]}</duolawork_ask>。',
        '确认后用派单工具或 <duolawork_task>{"title":"任务","kind":"once","leadMemberId":"成员名","goal":"交付要求"}</duolawork_task>。定时用 kind="scheduled"、五段 cronExpr 和 timezone。material outcome 填 materialKind、name、folderPath，指定正文用 expectedText；external 需核验条件。',
        '更新任务传 taskId，查看、暂停、恢复或删除用 task_manage。无工具时在任务标签传 action 和 taskId。',
        '用 WorkMate 工具验收；无工具时用 <duolawork_watch>{"targetMessageId":"回合ID","intervalSeconds":600,"review":true,"instructions":"验收要求"}</duolawork_watch>。',
        '用户提到暂存想法、稍后确认事项或未决策点时，可用 thread_todo_manage / thread_todo_list 维护当前会话待办。',
        '</duolawork_v2_protocol>'
      ].join('\n');

      const formatPromptForDriver = (packet: BuiltHandoffPacket | null, full = false): string => {
        if (observing) return (stateBlocks.workmates ? '[WorkMate 背景资料，仅供只读核对]\n' + stateBlocks.workmates + '\n\n' : '') + cleanBody;
        if (remoteRevision) return cleanBody + '\n\n若修订现有共享文本，分别输出 <duolawork_edit>{"path":"原稿相对路径","content":"修订后的完整正文"}</duolawork_edit>。若原稿证据不全，说明缺失内容。';
        if (revising) return cleanBody + '\n\n请在当前工作目录下使用相对路径直接修订。';
        const parts: string[] = [];
        const sync = needsProtocolSync || full;
        if (planning) parts.push(PLAN_INSTRUCTIONS);
        else if (readOnly) parts.push('本对话为只读模式。仅阅读和分析，不执行修改或派单，不输出操作标签。');
        else if (sync) parts.push(protocolBrief);
        if (targetMember.driverKind === 'remote-bridge') parts.push('严禁调用旧版 Agent Hub (1.9.6) 的 schedule / board_task；通过 DuolaWork 派单。');
        if (stateBlocks.members && shouldShare('members', full)) parts.push('[成员] ' + stateBlocks.members);
        if (shouldShare('space', full) && (stateBlocks.space || (!sync && previousState?.space)))
          parts.push('[协作空间资料]\n' + (stateBlocks.space || '当前为空。'));
        if (shouldShare('workmates', full) && (stateBlocks.workmates || (!sync && previousState?.workmates))) {
          parts.push('[WorkMate] ' + (stateBlocks.workmates
            ? stateBlocks.workmates + '\n用 workmate_send 对齐或交接，workmate_watch 按执行会话、消息或任务登记检查，workmate_checkpoint 提交节点证据后继续。共享文件写入带 baseSha256。'
            : '当前无活跃协作。'));
        }
        if (input.isTaskReceipt) parts.push('这是系统返回的任务交付。请向用户汇总结果，本轮不管理任务。');
        if (packet) parts.push(packet.fullPrompt);
        return parts.join('\n\n');
      };

      const initialPacket = buildPacket(false);
      activePacket = initialPacket;
      let fullFallbackPacket: BuiltHandoffPacket | null = null;
      let didSessionResetInEnsure = false;

      this.db.sqlite
        .prepare(`UPDATE v2_thread_messages SET attempt_id = ? WHERE id = ?`)
        .run(attemptId, placeholderAgentMsg.id);

      claims = this.sandbox.issueScopedToken({
        principalKind: 'thread_owner',
        memberId: targetMember.id,
        attemptId,
        threadId: thread.id,
        allowedArtifactIds: pinnedArtifactId ? [pinnedArtifactId] : [],
        ttlMs: Math.max(30 * 60_000, input.timeoutMs ?? CHAT_MAX_MS) + 60_000,
        toolPolicy: observing || revising || readOnly ? 'none' : 'duolabase_full'
      });

      const cwd = workspacePath || path.join(os.tmpdir(), 'duolawork-v2-workspaces', thread.id);

      const interactive = !input.isTaskReceipt && !input.workMate;
      const userCanEnterSecret = interactive && !readOnly &&
        ['codex-app-server', 'acp-stdio', 'claude-cli'].includes(effectiveDriverKind);
      const dynamicTools = readOnly ? planning ? [SUBMIT_PLAN_TOOL] : [] : observing || revising
        ? workMateTools.filter(tool => ['workmate_file_read', 'workmate_material_read', 'workmate_context'].includes(tool.name))
        : this.buildThreadOwnerTools(thread).filter(tool => !input.isTaskReceipt || !THREAD_TASK_TOOL_NAMES.has(tool.name));
      if (userCanEnterSecret) dynamicTools.push(SECRET_REQUEST_TOOL);
      const previewTools = interactive && !readOnly ? this.preview?.tools(thread.id) ?? [] : [];
      dynamicTools.push(...previewTools);
      const debugTools=interactive&&!readOnly?this.debugging?.tools(thread.id)??[]:[];
      dynamicTools.push(...debugTools);
      const threadTools=interactive?this.threadTools?.tools(thread.id,readOnly)??[]:[];
      dynamicTools.push(...threadTools);
      const promptForDriver = formatPromptForDriver(initialPacket);

      // Extract any user-attached chat/space images referenced in this message for multimodal delivery
      const turnImages: TurnImageAttachment[] = [];
      if (this.space) {
        const seenImgKeys = new Set<string>();
        const imgRefRegex = /!\[[^\]]*\]\((\/api\/v2\/(?:chat-images|space\/files)\/([^)?#\s]+))\)/g;
        let im: RegExpExecArray | null;
        while ((im = imgRefRegex.exec(input.continuationContext || cleanBody)) !== null && turnImages.length < 6) {
          const fullUrl = im[1];
          const rawId = decodeURIComponent(im[2]);
          if (seenImgKeys.has(fullUrl)) continue;
          seenImgKeys.add(fullUrl);
          try {
            if (fullUrl.startsWith('/api/v2/chat-images/')) {
              const found = this.space.getChatImageWithPath(rawId);
              if (found && found.image.threadId === thread.id && found.image.sizeBytes <= 10 * 1024 * 1024) {
                turnImages.push({
                  id: found.image.id,
                  name: found.image.name,
                  mimeType: found.image.mimeType,
                  dataBase64: fs.readFileSync(found.absPath).toString('base64'),
                  localPath: found.absPath
                });
              }
            } else if (fullUrl.startsWith('/api/v2/space/files/')) {
              const found = this.space.getFileWithPath(rawId);
              if (
                found &&
                found.file.threadId === thread.id &&
                found.file.mimeType.startsWith('image/') &&
                found.file.sizeBytes <= 10 * 1024 * 1024
              ) {
                turnImages.push({
                  id: found.file.id,
                  name: found.file.name,
                  mimeType: found.file.mimeType,
                  dataBase64: fs.readFileSync(found.absPath).toString('base64'),
                  localPath: found.absPath
                });
              }
            }
          } catch {
            // ignore unreadable image attachment
          }
        }
      }

      const toolIndexes = new Map<string, number>();
      const curLive = { activity: { phase: 'processing', revision: ++this.activityRevision } as TurnActivity, tools: toolTrace, text: '', deltaSeq: 0 };
      live = curLive;
      this.liveTurns.set(placeholderAgentMsg.id, curLive);
      const setActivity = (phase: TurnPhase) => {
        if (curLive.activity.phase === phase || this.liveTurns.get(placeholderAgentMsg.id) !== curLive) return;
        curLive.activity = { phase, revision: ++this.activityRevision };
        this.emit({
          type: 'thread.activity', threadId: thread.id,
          payload: { messageId: placeholderAgentMsg.id, activity: curLive.activity }
        });
      };

      const dispatchIdempotencyKey = cleanClientKey
        ? `${cleanClientKey}${retryAttemptKeySuffix}`
        : `thread_msg:${userMsg.id}`;
      const activeClaims = claims;
      const { attempt, result } = await this.registry.dispatchTurn({
        attemptId,
        background: observing,
        idempotencyKey: dispatchIdempotencyKey,
        targetKind: 'thread_message',
        targetId: placeholderAgentMsg.id,
        threadId: thread.id,
        member: targetMember,
        scopeKey: `thread:${thread.id}:${targetMember.id}:${workspaceScopeSuffix(nativeWorkspaceScope)}`,
        cwd,
        workspace: {kind:workspacePath ? 'bound' : 'scratch',root:workspacePath??undefined,shared:false},
        existingNativeSessionId: observing || revising || workspaceChanged
          ? null : cursor?.nativeSessionId ?? null,
        existingBridgeMeta: observing || revising ? null : existingBridgeMeta,
        readOnly: observing || readOnly,
        workspaceOnly: revising,
        baseArtifactId: pinnedArtifactId,
        baseArtifactVersion: pinnedArtifactVersion,
        prompt: promptForDriver,
        handoffBytes: initialPacket?.handoffBytes ?? 0,
        toolPolicy: claims.toolPolicy,
        resolvePrompt: ({ forceFullContext, sessionWasReset }) => {
          didSessionResetInEnsure = sessionWasReset;
          activePacket = forceFullContext ? buildPacket(true) : initialPacket;
          fullFallbackPacket = forceFullContext ? activePacket : buildPacket(true);
          return {
            prompt: formatPromptForDriver(activePacket, forceFullContext),
            fallbackFullPrompt: formatPromptForDriver(fullFallbackPacket, true),
            handoffBytes: activePacket?.handoffBytes ?? 0,
            fallbackHandoffBytes: fullFallbackPacket?.handoffBytes ?? 0
          };
        },
        timeoutMs: input.timeoutMs,
        permissionMode,
        ...(humanTurn ? {
          onApproval: (request: import('../shared/types.js').TurnApprovalRequest) =>
            (request.kind === 'secret' ? userCanEnterSecret : request.kind === 'mcp_connection' || request.kind === 'browser' ||
              permissionMode === 'approval_required' || permissionMode === 'auto_accept_edits')
              ? this.approvals.request({ threadId: thread.id, attemptId, messageId: placeholderAgentMsg.id }, request)
              : Promise.resolve(null),
          cancelApprovals: () => this.approvals.cancelAttempt(attemptId)
        } : {}),
        dynamicTools,
        ...(turnImages.length > 0 ? { images: turnImages } : {}),
        onToolCall: async (toolName, args, _toolAttemptId, approve) => {
          if(toolName==='submit_plan'){
            if(!planning||this.getMessage(placeholderAgentMsg.id)?.turnStatus!=='running')throw new Error('当前回合不可提交方案');
            proposedPlan=normalizePlan(args);
            return{ok:true,status:'awaiting_user_approval',note:'方案已保存，等待用户回答问题并批准后执行，请结束本轮。'};
          }
          if(THREAD_ORCHESTRATION_NAMES.has(toolName)){
            if(!threadTools.some(tool=>tool.name===toolName))throw new Error('当前回合没有此会话工具权限');
            return this.threadTools!.tool(thread.id,toolName,args,readOnly?'read_only':permissionMode,_toolAttemptId,approve,
              ()=>this.getMessage(placeholderAgentMsg.id)?.turnStatus==='running'&&(this.getThread(thread.id)?.permissionMode??'full_access')===permissionMode);
          }
          if (readOnly) throw new Error('只读回合禁止更改会话或外部资源');
          if (DEVELOPMENT_TOOL_NAMES.has(toolName)) {
            if (!this.development || !dynamicTools.some(tool => tool.name === toolName)) throw new Error('当前回合没有项目工具权限');
            return this.development.tool(thread.id, toolName, args, permissionMode, approve,
              () => this.getMessage(placeholderAgentMsg.id)?.turnStatus === 'running' &&
                (this.getThread(thread.id)?.permissionMode ?? 'full_access') === permissionMode);
          }
          if(DEBUG_TOOL_NAMES.has(toolName)){
            if(!debugTools.some(tool=>tool.name===toolName))throw new Error('当前回合没有调试工具权限');
            return this.debugging!.tool(thread.id,placeholderAgentMsg.id,toolName,args,permissionMode,approve,
              ()=>this.getMessage(placeholderAgentMsg.id)?.turnStatus==='running'&&(this.getThread(thread.id)?.permissionMode??'full_access')===permissionMode);
          }
          if (toolName.startsWith('preview_')) {
            if (!previewTools.some(tool => tool.name === toolName)) throw new Error('当前回合没有预览浏览器权限');
            return this.preview!.tool(thread.id, toolName, args, permissionMode, approve,
              () => this.getMessage(placeholderAgentMsg.id)?.turnStatus === 'running' &&
                (this.getThread(thread.id)?.permissionMode ?? 'full_access') === permissionMode);
          }
          if (!this.actionHandler) throw new Error('Action handler not bound');
          if ((observing || revising) && !dynamicTools.some(tool => tool.name === toolName)) throw new Error('巡检、验收和返工回合只允许读取协作产物');
          if (toolName === 'task_ask_clarification') {
            await this.actionHandler.executeTool(activeClaims, toolName, args);
            const parsedCard = normalizeClarificationCard(args);
            if (!parsedCard) {
              throw new Error('确认卡片至少需要包含 1～3 个有效问题 (questions)');
            }
            toolClarificationCard = parsedCard;
            return {
              ok: true,
              status: 'clarification_card_queued',
              note: '已生成派单前需求确认卡片，请勿在本回合调用 task_create_or_update，等待用户确认后再立项。'
            };
          }
          if (toolClarificationCard && (toolName === 'task_create_or_update' ||
              (toolName === 'task_manage' && args.action !== 'list'))) {
            return {
              skipped: true,
              reason: '当前回合已发起任务确认卡片，请等待用户确认后再操作'
            };
          }
          // Pin baseArtifactVersion if agent calls artifact_write without explicit expectedBaseVersion
          if (toolName === 'artifact_write' && args.expectedBaseVersion === undefined && pinnedArtifactVersion !== null) {
            args = { ...args, expectedBaseVersion: pinnedArtifactVersion };
          }
          return this.actionHandler.executeTool(activeClaims, toolName, args);
        },
        onEvent: (ev) => {
          if (ev.kind === 'started') {
            this.queue.onTurnSteerable(thread.id);
          } else if (ev.kind === 'waiting_for_receipt') {
            this.markWaitingForReceipt(placeholderAgentMsg.id);
          } else if (ev.kind === 'activity' && ev.phase) {
            // A reasoning block can finish after a tool or text stream has already started.
            if (ev.phase !== 'processing' || ['thinking', 'queued', 'waiting_approval', 'reconnecting'].includes(curLive.activity.phase)) setActivity(ev.phase);
          } else if (ev.kind === 'delta' && ev.text) {
            setActivity('writing');
            const safeChunk = redactSecrets(ev.text, 16_000);
            if (safeChunk && this.liveTurns.get(placeholderAgentMsg.id) === curLive) {
              if (curLive.text.length < 120_000) {
                curLive.text += safeChunk.slice(0, 120_000 - curLive.text.length);
              }
              if (liveSegmentBuf.length < 48_000) {
                liveSegmentBuf += safeChunk.slice(0, 48_000 - liveSegmentBuf.length);
              }
              curLive.deltaSeq += 1;
            }
            this.emit({
              type: 'thread.delta',
              threadId: thread.id,
              payload: { messageId: placeholderAgentMsg.id, text: safeChunk, seq: curLive.deltaSeq }
            });
          } else if (ev.kind === 'tool' && ev.toolName) {
            const sumKind = ev.toolName === '执行命令' || ev.toolName === 'Bash' ? 'command' : 'tool';
            const cleanSummary = ev.toolSummary ? sanitizeToolSummary(sumKind, ev.toolSummary) : undefined;
            const item: ToolTraceItem = {
              ...(ev.toolId ? { id: ev.toolId } : {}),
              name: redactSecrets(ev.toolName, 240),
              ...(cleanSummary ? { summary: cleanSummary } : {}),
              status: ev.toolStatus ?? 'running'
            };
            const existingIdx = item.id ? toolIndexes.get(item.id) : undefined;
            if (existingIdx !== undefined) {
              toolTrace[existingIdx] = { ...toolTrace[existingIdx], ...item };
            } else {
              if (liveSegmentBuf.trim()) {
                pushProgressNote(liveSegmentBuf, liveSegmentAfterTool);
                liveSegmentBuf = '';
              }
              if (item.id) toolIndexes.set(item.id, toolTrace.length);
              toolTrace.push(item);
              liveSegmentAfterTool = toolTrace.length;
            }
            if (item.status === 'running') setActivity('executing');
            else if (curLive.activity.phase === 'executing' && !toolTrace.some(t => t.status === 'running')) setActivity('processing');
            this.emit({
              type: 'thread.tool',
              threadId: thread.id,
              payload: toolTrace.length <= 20
                ? { messageId: placeholderAgentMsg.id, toolTrace: [...toolTrace] }
                : { messageId: placeholderAgentMsg.id, index: existingIdx ?? toolTrace.length - 1,
                    item: toolTrace[existingIdx ?? toolTrace.length - 1] }
            });
          }
        }
      });

      const effectivePacket =
        result.sessionReset && fullFallbackPacket ? fullFallbackPacket : activePacket;

      const settledToolTrace = toolTrace.map((t) =>
        t.status === 'running' ? { ...t, status: 'done' as const } : t
      );

      const postDispatchMsg = this.getMessage(placeholderAgentMsg.id);
      if (postDispatchMsg?.turnStatus === 'canceled') {
        return {
          userMessage: userMsg,
          agentMessage: postDispatchMsg,
          handoffBytes: effectivePacket?.handoffBytes ?? 0
        };
      }

      const responseText = observing || revising || readOnly ? result.text : input.isTaskReceipt
        ? stripReceiptTaskActions(result.text) : await this.applyWorkMateWatchTags(result.text, activeClaims);
      let cleanedBody = observing || revising || readOnly ? responseText : await this.applyInlineArtifactAndActions(
        responseText,
        activeClaims,
        pinnedArtifactId,
        pinnedArtifactVersion,
        placeholderAgentMsg.id,
        toolClarificationCard
      );
      if(planning){
        proposedPlan ||= parsePlanReply(cleanedBody);
        if(proposedPlan)cleanedBody=planMarkdown(proposedPlan);
      }
      if (remoteRevision) cleanedBody = this.applyRemoteRevision(cleanedBody, workspacePath, targetMember.name);
      const published: Array<{path:string;conflict:boolean;removed?:boolean;deletionConflict?:boolean}> = [];
      if (result.publishedFiles?.length) {
        published.push(...result.publishedFiles);
        for (const file of result.publishedFiles.filter(file=>file.conflict || file.deletionConflict)) {
          this.db.sqlite.prepare(`INSERT OR IGNORE INTO v2_workmate_conflicts(workspace,path,original_path,created_at)
            VALUES(?,?,?,?)`).run(JSON.stringify([workspaceNodeId,workspacePath]),file.path,file.originalPath ?? file.path,new Date().toISOString());
        }
      }
      if (published.length) {
        cleanedBody += workMateFilesNote(published);
        this.emit({ type: 'thread.space_updated', threadId: thread.id });
      }

      const seg = liveSegmentBuf.trim();
      const finalClean = cleanedBody.trim();
      const finalRaw = responseText.trim();
      if (seg && seg !== finalClean && seg !== finalRaw) {
        if (finalClean && seg.endsWith(finalClean)) {
          pushProgressNote(seg.slice(0, seg.length - finalClean.length), liveSegmentAfterTool);
        } else if (finalRaw && seg.endsWith(finalRaw)) {
          pushProgressNote(seg.slice(0, seg.length - finalRaw.length), liveSegmentAfterTool);
        } else if ((!finalClean || !finalClean.includes(seg)) && (!finalRaw || !finalRaw.includes(seg))) {
          pushProgressNote(seg, liveSegmentAfterTool);
        }
      }
      const persistedNotes = progressNotes.filter((n) => n.text !== finalClean);

      const now = new Date().toISOString();
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET body = ?, turn_status = 'completed', usage_json = ?, tool_trace_json = ?, commentary_json = ?, updated_at = ?, plan_json = ?, completion_state = ?,
               inline_actions_applied = CASE WHEN ? THEN 1 ELSE inline_actions_applied END
           WHERE id = ? AND turn_status != 'canceled'`
        )
        .run(
          cleanedBody,
          JSON.stringify(attempt.usage),
          settledToolTrace.length > 0 ? JSON.stringify(settledToolTrace) : null,
          persistedNotes.length > 0 ? JSON.stringify(persistedNotes) : null,
          now,
          proposedPlan ? JSON.stringify(proposedPlan) : null,
          result.completionState ?? null,
          Number(observing || revising),
          placeholderAgentMsg.id
        );

      let finalMsg = this.getMessage(placeholderAgentMsg.id)!;
      if (finalMsg.turnStatus !== 'canceled' && stateBlocks.workmates) {
        try { this.workMateConfirmContext?.(thread.id, stateBlocks.workmates); } catch { /* Enrichment must never fail a completed turn. */ }
      }
      if (finalMsg.turnStatus !== 'canceled' && effectivePacket) {
        const deliveredRevisionsPatch: Record<string, string> = {
          ...effectivePacket.coveredMessageRevisions,
          [userMsg.id]: computeMessageRevision(userMsg),
          [finalMsg.id]: computeMessageRevision(finalMsg)
        };
        // Advance handoff cursor ONLY after confirmed delivery (and persist bridgeMeta + deliveredRevisions + protocolEpoch to SQLite)!
        this.handoff.confirmHandoffDelivered(
          thread.id,
          targetMember.id,
          placeholderAgentMsg.seq,
          result.nativeSessionId,
          { ...(result.bridgeMeta ?? existingBridgeMeta), duolaworkPromptState: stateSignatures,
            duolaworkWorkspace: workspacePath, duolaworkWorkspaceNodeId: workspaceNodeId },
          deliveredRevisionsPatch,
          protocolVersion,
          nativeWorkspaceScope
        );

        const deliveredReason: HandoffNoticeMeta['reason'] =
          didSessionResetInEnsure || result.sessionReset
            ? 'session_reset'
            : effectivePacket.lateArrivalSeqs.length > 0
              ? 'late_arrival'
              : effectivePacket.meta.reason;

        const deliveredMeta: HandoffNoticeMeta = {
          ...effectivePacket.meta,
          status: 'delivered',
          reason: pendingSwitchNotice ? 'member_switch' : deliveredReason,
          deliveredAt: now
        };

        if (pendingSwitchNotice) {
          this.db.sqlite
            .prepare(`UPDATE v2_thread_messages SET handoff_meta_json = ?, updated_at = ?
                      WHERE id = ? AND json_extract(handoff_meta_json, '$.status') = 'pending'`)
            .run(JSON.stringify(deliveredMeta), now, pendingSwitchNotice.id);
          const updatedNotice = this.getMessage(pendingSwitchNotice.id);
          if (updatedNotice) {
            this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: updatedNotice });
          }
        } else if (
          effectivePacket.handoffRequired &&
          (didSessionResetInEnsure ||
            result.sessionReset ||
            effectivePacket.lateArrivalSeqs.length > 0 ||
            (effectivePacket.strategy === 'full_thread_summary' && effectivePacket.includedCount > 0))
        ) {
          this.db.sqlite
            .prepare(`UPDATE v2_thread_messages SET handoff_meta_json = ? WHERE id = ?`)
            .run(JSON.stringify(deliveredMeta), placeholderAgentMsg.id);
          finalMsg = this.getMessage(placeholderAgentMsg.id)!;
        }

        this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: finalMsg });
      }
      if ((observing || revising) && finalMsg.turnStatus !== 'canceled') this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: finalMsg });

      return {
        userMessage: userMsg,
        agentMessage: finalMsg,
        handoffBytes: effectivePacket?.handoffBytes ?? 0
      };
    } catch (err) {
      const now = new Date().toISOString();
      const errText = (err as Error).message || '请求未完成';
      const currentMsg = this.getMessage(placeholderAgentMsg.id);
      if (this.registry.getAttempt(attemptId)?.status === 'reconciling' && currentMsg?.turnStatus === 'running') {
        this.db.sqlite.prepare(`UPDATE v2_thread_messages SET body=?, tool_trace_json=?, updated_at=? WHERE id=? AND turn_status='running'`)
          .run('正在恢复执行连接', JSON.stringify(toolTrace), now, currentMsg.id);
        const recovering = this.getMessage(currentMsg.id)!;
        this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: recovering });
        return { userMessage: userMsg, agentMessage: recovering, handoffBytes: activePacket?.handoffBytes ?? 0 };
      }
      if (currentMsg?.turnStatus === 'completed') {
        return { userMessage: userMsg, agentMessage: currentMsg, handoffBytes: activePacket?.handoffBytes ?? 0 };
      }
      if (liveSegmentBuf.trim()) {
        pushProgressNote(liveSegmentBuf, liveSegmentAfterTool);
        liveSegmentBuf = '';
      }
      if (
        currentMsg?.turnStatus === 'canceled' ||
        (/interrupted|cancel/i.test(errText) && this.db.sqlite.prepare(`SELECT 1 FROM v2_workmate_flows
          WHERE stop_message_id = ? AND status = 'stopping' LIMIT 1`).get(placeholderAgentMsg.id)) ||
        /ATTEMPT_CANCELED|已由用户停止|已停止本轮生成|任务已取消|回合已取消/i.test(errText)
      ) {
        const canceledTrace = toolTrace.map((t) =>
          t.status === 'running' ? { ...t, status: 'error' as const } : t
        );
        this.db.sqlite
          .prepare(
            `UPDATE v2_thread_messages
             SET turn_status = 'canceled',
                 body = CASE WHEN trim(body) = '' THEN '已停止本轮生成' ELSE body END,
                 tool_trace_json = COALESCE(?, tool_trace_json),
                 commentary_json = COALESCE(?, commentary_json),
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            canceledTrace.length > 0 ? JSON.stringify(canceledTrace) : null,
            progressNotes.length > 0 ? JSON.stringify(progressNotes) : null,
            now,
            placeholderAgentMsg.id
          );
        const canceledMsg = this.getMessage(placeholderAgentMsg.id)!;
        this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: canceledMsg });
        return {
          userMessage: userMsg,
          agentMessage: canceledMsg,
          handoffBytes: activePacket?.handoffBytes ?? 0
        };
      }
      const failedTrace = toolTrace.map((t) =>
        t.status === 'running' ? { ...t, status: 'error' as const } : t
      );
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET body = ?, turn_status = 'failed', tool_trace_json = ?, commentary_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          errText === 'ATTEMPT_TIMED_OUT'
            ? chatTimeoutMessage(this.registry.getAttempt(attemptId)?.errorMessage)
            : `暂时未能收到回复：${errText}`,
          failedTrace.length > 0 ? JSON.stringify(failedTrace) : null,
          progressNotes.length > 0 ? JSON.stringify(progressNotes) : null,
          now,
          placeholderAgentMsg.id
        );
      const failedMsg = this.getMessage(placeholderAgentMsg.id)!;
      this.emit({ type: 'thread.message_updated', threadId: thread.id, payload: failedMsg });
      if (err && typeof err === 'object') {
        (err as Record<string, unknown>).persistedUserMessageId = userMsg.id;
      }
      throw err;
    } finally {
      this.activeReadOnlyTurns.delete(placeholderAgentMsg.id);
      this.activeWorkMateBriefs.delete(placeholderAgentMsg.id);
      if (live && this.liveTurns.get(placeholderAgentMsg.id) === live) this.liveTurns.delete(placeholderAgentMsg.id);
      if (claims) this.sandbox.revokeToken(claims.token);
    }
  }

  public markWaitingForReceipt(messageId: string): void {
    const changed = this.db.sqlite.prepare(
      `UPDATE v2_thread_messages SET body = '执行结束，等待回执', updated_at = ?
       WHERE id = ? AND turn_status = 'running' AND body = ''`
    ).run(new Date().toISOString(), messageId);
    if (changed.changes) {
      const message = this.getMessage(messageId)!;
      this.emit({ type: 'thread.message_updated', threadId: message.threadId, payload: message });
    }
  }

  /**
   * Synchronizes any reconciled attempts back into their pinned `v2_thread_messages` rows
   * and advances the member's handoff cursor (including `bridge_meta_json` & settled revisions)
   * without re-running the model!
   */
  private applyRemoteRevision(text: string, workspaceRoot: string | null, writer: string) {
    const edits = actionBlocks(text, /<duolawork_edit>([\s\S]*?)<\/duolawork_edit>/gi);
    if (edits.matches.length && !workspaceRoot) throw new Error('远端返工需要绑定工作目录');
    for (const match of edits.matches) {
      const edit = JSON.parse(match[1]) as { path?: string; content?: string };
      if (typeof edit.path !== 'string' || typeof edit.content !== 'string') throw new Error('远端返工返回的文件格式无效');
      const file = readWorkMateFile(workspaceRoot!, edit.path);
      if (file.baseSha256 === null) throw new Error('找不到本次返工的原稿：' + edit.path);
      writeWorkMateFile(workspaceRoot!, edit.path, file.baseSha256, edit.content, writer);
    }
    return edits.cleaned.trim() || '已返回修订稿';
  }

  public syncReconciledThreadTurns(): ThreadMessageRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT m.id AS msg_id, m.thread_id, m.seq, m.author_id, m.turn_status, m.inline_actions_applied,
                a.id AS att_id, a.response_text, a.native_session_id, a.usage_json,
                a.bridge_meta_json, a.dispatched_at,
                a.base_artifact_id, a.base_artifact_version, f.kind AS workmate_kind
         FROM v2_thread_messages m
         JOIN v2_dispatch_attempts a ON m.attempt_id = a.id
         LEFT JOIN v2_workmate_flows f ON a.idempotency_key = 'workmate:' || f.id
         WHERE (
           m.turn_status IN ('running', 'failed')
           OR (
             m.author_kind = 'agent'
             AND m.turn_status = 'completed'
             AND m.inline_actions_applied = 0
             AND (
               a.response_text LIKE '%<duolawork_artifact%'
               OR a.response_text LIKE '%<duolawork_task%'
               OR a.response_text LIKE '%<duolawork_folder%'
               OR a.response_text LIKE '%<duolawork_file%'
               OR a.response_text LIKE '%<duolawork_link%'
             )
           )
         )
           AND a.status = 'succeeded'
           AND a.response_text IS NOT NULL`
      )
      .all() as Record<string, unknown>[];

    const updated: ThreadMessageRecord[] = [];
    for (const r of rows) {
      const msgId = String(r.msg_id);
      if (this.liveTurns.has(msgId)) continue;
      const threadId = String(r.thread_id);
      const memberId = String(r.author_id);
      const seqNum = Number(r.seq);
      const dispatchedAt = r.dispatched_at ? String(r.dispatched_at) : '';
      let rawText = String(r.response_text);
      if (this.db.sqlite.prepare("SELECT 1 FROM v2_thread_messages WHERE paired_message_id = ? AND author_kind = 'task_receipt'").get(msgId)) {
        rawText = stripReceiptTaskActions(rawText);
      }
      if (r.workmate_kind === 'review' || r.workmate_kind === 'check') {
        this.db.sqlite.prepare(`UPDATE v2_thread_messages SET body = ?, turn_status = 'completed', usage_json = ?,
          inline_actions_applied = 1, updated_at = ? WHERE id = ?`).run(rawText, String(r.usage_json), new Date().toISOString(), msgId);
        const message = this.getMessage(msgId)!;
        this.emit({ type: 'thread.message_updated', threadId, payload: message });
        updated.push(message);
        continue;
      }
      const attemptId = String(r.att_id);
      const staging = getWorkMateStage(this.db, attemptId);
      if (staging && this.db.getSetting('workmate.stage-error:' + attemptId, false)) continue;
      let stagedNote = '';
      const author = this.db.getMember(memberId);
      try {
        if (r.workmate_kind === 'rework' && author?.driverKind === 'remote-bridge') {
          rawText = this.applyRemoteRevision(rawText, staging?.cwd ?? this.db.workspaces.resolve(threadId).effectivePath, author.name);
        }
        if (staging) stagedNote = workMateFilesNote(staging.publish());
      } catch (error) {
        this.db.inTransaction(() => {
          staging?.markFailed();
          const note = staging ? '，草稿保留在 ' + staging.cwd : '';
          this.db.sqlite.prepare(`UPDATE v2_thread_messages SET turn_status = 'failed', body = ?, updated_at = ? WHERE id = ?`)
            .run('共享文件恢复失败' + note + '。' + (error as Error).message, new Date().toISOString(), msgId);
        });
        this.emit({ type: 'thread.message_updated', threadId, payload: this.getMessage(msgId) });
        continue;
      }
      const pinnedArtId = r.base_artifact_id ? String(r.base_artifact_id) : null;
      const pinnedArtVer =
        r.base_artifact_version !== null && r.base_artifact_version !== undefined
          ? Number(r.base_artifact_version)
          : null;

      const recClaims = this.sandbox.issueScopedToken({
        principalKind: 'thread_owner',
        memberId,
        attemptId: String(r.att_id),
        threadId,
        allowedArtifactIds: pinnedArtId ? [pinnedArtId] : [],
        toolPolicy: 'duolabase_full'
      });

      let cleanText: string;
      try {
        cleanText = r.workmate_kind === 'rework' ? rawText : this.applyInlineArtifactAndActionsSync(
          rawText,
          recClaims,
          pinnedArtId,
          pinnedArtVer,
          msgId
        );
      } finally {
        this.sandbox.revokeToken(recClaims.token);
      }

      let parsedBridgeMeta: Record<string, unknown> | null | undefined = undefined;
      if (typeof r.bridge_meta_json === 'string' && r.bridge_meta_json) {
        try {
          parsedBridgeMeta = JSON.parse(r.bridge_meta_json) as Record<string, unknown>;
        } catch {
          parsedBridgeMeta = undefined;
        }
      }

      const now = new Date().toISOString();
      const recoveredFiles = Array.isArray(parsedBridgeMeta?.duolaworkPublishedFiles)
        ? parsedBridgeMeta.duolaworkPublishedFiles as NonNullable<import('./drivers/types.js').TurnExecutionResult['publishedFiles']> : [];
      if (recoveredFiles.length) {
        stagedNote += workMateFilesNote(recoveredFiles);
        if (typeof parsedBridgeMeta?.duolaworkWorkspace === 'string' && typeof parsedBridgeMeta?.duolaworkWorkspaceNodeId === 'string') {
          for (const file of recoveredFiles.filter(file=>file.conflict || file.deletionConflict)) {
            this.db.sqlite.prepare(`INSERT OR IGNORE INTO v2_workmate_conflicts(workspace,path,original_path,created_at)
              VALUES(?,?,?,?)`).run(JSON.stringify([parsedBridgeMeta.duolaworkWorkspaceNodeId,parsedBridgeMeta.duolaworkWorkspace]),
                file.path,file.originalPath??file.path,now);
          }
        }
      }
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET body = ?, turn_status = 'completed', usage_json = ?, updated_at = ?, completion_state = ?,
               inline_actions_applied = CASE WHEN ? THEN 1 ELSE inline_actions_applied END
           WHERE id = ?`
        )
        .run(cleanText + stagedNote, String(r.usage_json), now,
          ['incomplete','needs_user'].includes(String(parsedBridgeMeta?.duolaworkCompletionState)) ? String(parsedBridgeMeta?.duolaworkCompletionState) : null,
          Number(r.workmate_kind === 'rework'), msgId);

      const reconciledMsg = this.getMessage(msgId)!;
      if (staging || r.workmate_kind === 'rework') {
        staging?.clear();
        this.emit({ type: 'thread.message_updated', threadId, payload: reconciledMsg });
        updated.push(reconciledMsg);
        continue;
      }
      const recoveredScope = typeof parsedBridgeMeta?.duolaworkWorkspaceScope === 'string'
        ? parsedBridgeMeta.duolaworkWorkspaceScope : undefined;
      if ((this.handoff.getCursor(threadId, memberId,recoveredScope)?.lastSeenSeq ?? 0) > seqNum) {
        // A newer turn already established the native session and its handoff cursor.
        this.emit({ type: 'thread.message_updated', threadId, payload: reconciledMsg });
        updated.push(reconciledMsg);
        continue;
      }
      const threadMsgs = this.listMessages(threadId, { toSeq: seqNum });
      const deliveredRevisionsPatch: Record<string, string> = {};
      for (const tm of threadMsgs) {
        if (!isMessageDeliverable(tm)) continue;
        if (tm.id === msgId || !dispatchedAt || tm.updatedAt <= dispatchedAt) {
          deliveredRevisionsPatch[tm.id] = computeMessageRevision(tm);
        }
      }

      this.handoff.confirmHandoffDelivered(
        threadId,
        memberId,
        seqNum,
        r.native_session_id ? String(r.native_session_id) : null,
        parsedBridgeMeta,
        deliveredRevisionsPatch,
        this.getProtocolVersion(),
        recoveredScope
      );
      const pendingNotice = pendingOwnerSwitch(threadMsgs, memberId);
      if (pendingNotice?.handoffMeta) {
        const settledMeta: HandoffNoticeMeta = {
          ...pendingNotice.handoffMeta,
          status: 'delivered',
          strategy: pendingNotice.handoffMeta.strategy ?? 'delta_since_target_last_seen',
          reason: 'member_switch',
          deliveredAt: now
        };
        this.db.sqlite
          .prepare(`UPDATE v2_thread_messages SET handoff_meta_json = ?, updated_at = ? WHERE id = ?`)
          .run(JSON.stringify(settledMeta), now, pendingNotice.id);
        const updatedNotice = this.getMessage(pendingNotice.id);
        if (updatedNotice) {
          this.emit({ type: 'thread.message_updated', threadId, payload: updatedNotice });
        }
      }
      this.emit({ type: 'thread.message_updated', threadId, payload: reconciledMsg });
      updated.push(reconciledMsg);
    }

    // Also settle any thread messages still marked `running` whose linked attempt failed / timed out.
    const failedRows = this.db.sqlite
      .prepare(
        `SELECT m.id AS msg_id, m.thread_id, m.body, a.status AS att_status, a.error_message
         FROM v2_thread_messages m
         JOIN v2_dispatch_attempts a ON m.attempt_id = a.id
         WHERE m.turn_status = 'running'
           AND a.status IN ('failed', 'timed_out', 'late_ignored')`
      )
      .all() as Array<{
        msg_id: string;
        thread_id: string;
        body: string;
        att_status: string;
        error_message: string | null;
      }>;

    for (const r of failedRows) {
      const now = new Date().toISOString();
      const reason =
        r.error_message?.trim() ||
        (r.att_status === 'timed_out' ? '执行超时，请重试' : '应用重启或远端中断，未能收到回复，请重试');
      const fallbackBody = ['timed_out', 'late_ignored'].includes(r.att_status)
        ? chatTimeoutMessage(r.error_message)
        : (r.body === '正在恢复执行连接' || r.body === '执行结束，等待回执' ? '' : String(r.body || '').trim()) || `暂时未能收到回复：${reason}`;
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET body = ?, turn_status = 'failed', updated_at = ?
           WHERE id = ? AND turn_status = 'running'`
        )
        .run(fallbackBody, now, r.msg_id);
      const settled = this.getMessage(r.msg_id);
      if (settled) {
        this.emit({ type: 'thread.message_updated', threadId: r.thread_id, payload: settled });
        updated.push(settled);
      }
    }

    // Settle orphan `running` messages with missing attempt rows (e.g. crashed before dispatch).
    const orphanCutoff = new Date(Date.now() - 30_000).toISOString();
    const orphanRows = this.db.sqlite
      .prepare(
        `SELECT m.id AS msg_id, m.thread_id, m.body
         FROM v2_thread_messages m
         LEFT JOIN v2_dispatch_attempts a ON m.attempt_id = a.id
         WHERE m.turn_status = 'running'
           AND m.author_kind = 'agent'
           AND a.id IS NULL
           AND m.created_at < ?`
      )
      .all(orphanCutoff) as Array<{ msg_id: string; thread_id: string; body: string }>;

    for (const r of orphanRows) {
      const now = new Date().toISOString();
      const fallbackBody = String(r.body || '').trim()
        ? String(r.body)
        : '暂时未能收到回复：应用重启导致本轮执行中断，请重新发送';
      this.db.sqlite
        .prepare(
          `UPDATE v2_thread_messages
           SET body = ?, turn_status = 'failed', updated_at = ?
           WHERE id = ? AND turn_status = 'running'`
        )
        .run(fallbackBody, now, r.msg_id);
      const settled = this.getMessage(r.msg_id);
      if (settled) {
        this.emit({ type: 'thread.message_updated', threadId: r.thread_id, payload: settled });
        updated.push(settled);
      }
    }

    return updated;
  }

  /**
   * Read-only preview of what context handoff packet would be sent right now for `memberId`.
   */
  public previewPendingHandoff(
    threadId: string,
    memberId?: string
  ): {
    meta: HandoffNoticeMeta;
    cursor: { lastSeenSeq: number; hasNativeSession: boolean };
  } {
    const thread = this.getThread(threadId);
    if (!thread) throw new Error(`对话不存在: ${threadId}`);
    const targetMemberId = memberId || thread.activeOwnerMemberId;
    const targetMember = this.db.getMember(targetMemberId);
    if (!targetMember) throw new Error(`成员不存在: ${targetMemberId}`);

    const priorMessages = this.listMessages(threadId);
    const boundArtifact = thread.boundArtifactId
      ? this.artifacts.getArtifact(thread.boundArtifactId)
      : null;
    const activeTasksSummary =
      this.actionHandler?.getActiveTasksSummaryForThread(thread.id) ?? [];
    const memberNameById = new Map(this.db.listMembers().map((m) => [m.id, m.name]));
    const effectiveDriverKind = resolveEffectiveDriverKind(targetMember);
    const canReadHistoryTool =
      effectiveDriverKind === 'codex-app-server' || effectiveDriverKind === 'mock';

    const pendingFrom = pendingOwnerSwitch(priorMessages, targetMemberId)?.handoffMeta?.fromMemberId ?? null;

    const nextSeq = (priorMessages[priorMessages.length - 1]?.seq ?? 0) + 1;
    const packet = this.handoff.buildPromptWithBoundedHandoff({
      threadId,
      targetMemberId,
      fromMemberId: pendingFrom,
      currentUserSeq: nextSeq,
      currentUserBody: '(下一条消息)',
      priorMessages,
      boundArtifact,
      activeTasksSummary,
      memberNameById,
      canReadHistoryTool,
      tokenBudgetMember: targetMember
    });
    const cursor = this.handoff.getCursor(threadId, targetMemberId);
    return {
      meta: {
        ...packet.meta,
        status: 'pending',
        fromMemberId: pendingFrom
      },
      cursor: {
        lastSeenSeq: cursor?.lastSeenSeq ?? 0,
        hasNativeSession: Boolean(cursor?.nativeSessionId)
      }
    };
  }

  private getActionReceipt(actionKey: string): string | null {
    const row = this.db.sqlite
      .prepare(`SELECT result_id FROM v2_inline_action_receipts WHERE action_key = ?`)
      .get(actionKey) as { result_id: string } | undefined;
    return row ? String(row.result_id) : null;
  }

  private saveActionReceipt(
    actionKey: string,
    messageId: string,
    actionKind: string,
    resultId: string
  ): void {
    this.db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO v2_inline_action_receipts (
          action_key, message_id, action_kind, result_id, created_at
        ) VALUES (?, ?, ?, ?, ?)`
      )
      .run(actionKey, messageId, actionKind, resultId, new Date().toISOString());
  }

  private applyInlineTaskManagement(
    claims: ScopedTurnClaims,
    args: Record<string, unknown>,
    actionKey: string,
    messageId: string
  ): Promise<string> {
    const active = this.pendingInlineTaskManagement.get(actionKey);
    if (active) return active;
    const execution = (async () => {
      let result = 'ok';
      try {
        if (args.action !== 'pause' && args.action !== 'resume' && args.action !== 'delete') {
          throw new Error('任务标签的操作仅支持 pause、resume、delete');
        }
        await this.actionHandler!.executeTool(claims, 'task_manage', args);
      } catch (err) {
        result = redactSecrets((err as Error).message);
      }
      this.saveActionReceipt(actionKey, messageId, 'task_manage', result);
      return result;
    })().finally(() => this.pendingInlineTaskManagement.delete(actionKey));
    this.pendingInlineTaskManagement.set(actionKey, execution);
    return execution;
  }

  private processInlineArtifactsWithReceipts(
    rawText: string,
    claims: ScopedTurnClaims,
    pinnedArtifactId: string | null,
    pinnedArtifactVersion: number | null,
    keyOwner: string
  ): { cleaned: string; hadUnhandledError: boolean } {
    let currentArtifactId = pinnedArtifactId;
    let currentBaseVer = pinnedArtifactVersion;
    let spaceChanged = false;
    const unsavedDocuments: string[] = [];
    let blockIndex = 0;
    let folderIndex = 0;
    let fileIndex = 0;
    let linkIndex = 0;
    let hadUnhandledError = false;

    let cleaned = rawText;

    // 1. Inline <duolawork_folder path="a/b" /> or <duolawork_folder>a/b</duolawork_folder>
    cleaned = stripInlineFolderBlocks(cleaned, (folderPath) => {
      const idx = folderIndex++;
      const actionKey = `inline_folder:${keyOwner}:${idx}`;
      if (this.getActionReceipt(actionKey)) return;
      if (!this.space || !folderPath) return;
      try {
        const created = this.space.ensureFolderPath(claims.threadId, folderPath);
        this.saveActionReceipt(actionKey, keyOwner, 'folder_create', created.id);
        spaceChanged = true;
      } catch {
        hadUnhandledError = true;
      }
    });

    // 2. Inline <duolawork_artifact title="..." folder="...">Markdown</duolawork_artifact>
    cleaned = stripInlineArtifactBlock(cleaned, (title, content, folderPath) => {
      const idx = blockIndex++;
      const actionKey = `inline_artifact:${keyOwner}:${idx}`;
      const existingReceiptId = this.getActionReceipt(actionKey);
      if (existingReceiptId) {
        currentArtifactId = existingReceiptId;
        currentBaseVer = this.artifacts.getArtifact(existingReceiptId)?.headVersion ?? currentBaseVer;
        return;
      }

      try {
        this.db.inTransaction(() => {
          if (this.space && (folderPath || title)) {
            const existingBound = currentArtifactId ? this.artifacts.getArtifact(currentArtifactId) : null;
            const matchesBound =
              Boolean(existingBound) &&
              !folderPath &&
              (!title || existingBound!.title.toLowerCase() === title.toLowerCase());
            if (matchesBound && currentArtifactId && currentBaseVer !== null) {
              const written = this.artifacts.writeArtifact({
                artifactId: currentArtifactId,
                expectedBaseVersion: currentBaseVer,
                title: title || undefined,
                content,
                writerKind: 'agent',
                writerId: claims.memberId,
                attemptId: claims.attemptId
              });
              currentBaseVer = written.artifact.headVersion;
              this.saveActionReceipt(actionKey, keyOwner, 'artifact_write', currentArtifactId);
              spaceChanged = true;
              return;
            }
            const saved = this.space.saveOrUpdateDocumentForAgent({
              threadId: claims.threadId,
              title: title || existingBound?.title || '对话文稿.md',
              content,
              folderPath: folderPath || undefined,
              writerId: claims.memberId,
              attemptId: claims.attemptId
            });
            currentArtifactId = saved.artifact.id;
            currentBaseVer = saved.artifact.headVersion;
            this.saveActionReceipt(
              actionKey,
              keyOwner,
              saved.created ? 'artifact_create' : 'artifact_write',
              saved.artifact.id
            );
            spaceChanged = true;
            return;
          }

          if (!currentArtifactId) {
            const curThread = this.getThread(claims.threadId);
            if (curThread?.boundArtifactId) {
              const bound = this.artifacts.getArtifact(curThread.boundArtifactId);
              if (bound) {
                currentArtifactId = bound.id;
                currentBaseVer = bound.headVersion;
              }
            }
          }

          if (currentArtifactId && currentBaseVer !== null) {
            const written = this.artifacts.writeArtifact({
              artifactId: currentArtifactId,
              expectedBaseVersion: currentBaseVer,
              title: title || undefined,
              content,
              writerKind: 'agent',
              writerId: claims.memberId,
              attemptId: claims.attemptId
            });
            currentBaseVer = written.artifact.headVersion;
            this.saveActionReceipt(actionKey, keyOwner, 'artifact_write', currentArtifactId);
            spaceChanged = true;
          } else {
            const created = this.artifacts.createArtifact({
              sourceThreadId: claims.threadId,
              title: title || '对话文稿.md',
              content,
              writerKind: 'agent',
              writerId: claims.memberId,
              attemptId: claims.attemptId
            });
            currentArtifactId = created.id;
            currentBaseVer = created.headVersion;
            this.db.sqlite
              .prepare(`UPDATE v2_threads SET bound_artifact_id = COALESCE(bound_artifact_id, ?) WHERE id = ?`)
              .run(created.id, claims.threadId);
            this.saveActionReceipt(actionKey, keyOwner, 'artifact_create', created.id);
            spaceChanged = true;
          }
        });
      } catch (error) {
        unsavedDocuments.push('文档「' + (title || '对话文稿') + '」未能保存：' + (error as Error).message + '\n\n' + content);
      }
    });

    // 3. Inline <duolawork_file name="..." folder="..." mime="..." encoding="utf8|base64">...</duolawork_file>
    cleaned = stripInlineFileBlocks(cleaned, (spec) => {
      const idx = fileIndex++;
      const actionKey = `inline_file:${keyOwner}:${idx}`;
      if (this.getActionReceipt(actionKey)) return;
      if (!this.space || !spec.name) return;
      try {
        const isBase64 = (spec.encoding || '').toLowerCase() === 'base64';
        const saved = this.space.saveOrUpdateFileForAgent({
          threadId: claims.threadId,
          name: spec.name,
          content: isBase64 ? undefined : spec.body,
          dataBase64: isBase64 ? spec.body : undefined,
          mimeType: spec.mimeType,
          folderPath: spec.folderPath,
          uploaderId: claims.memberId,
          replaceExisting: true
        });
        this.saveActionReceipt(actionKey, keyOwner, 'file_save', saved.file.id);
        spaceChanged = true;
      } catch {
        hadUnhandledError = true;
      }
    });

    // 4. Inline <duolawork_link title="..." url="..." folder="...">note</duolawork_link>
    cleaned = stripInlineLinkBlocks(cleaned, (spec) => {
      const idx = linkIndex++;
      const actionKey = `inline_link:${keyOwner}:${idx}`;
      if (this.getActionReceipt(actionKey)) return;
      if (!this.space || !spec.url) return;
      try {
        const folderId = this.space.resolveTargetFolderId(claims.threadId, {
          folderPath: spec.folderPath
        });
        const link = this.space.createLink({
          threadId: claims.threadId,
          title: spec.title || spec.url,
          url: spec.url,
          note: spec.note,
          folderId
        });
        this.saveActionReceipt(actionKey, keyOwner, 'link_save', link.id);
        spaceChanged = true;
      } catch {
        hadUnhandledError = true;
      }
    });

    if (spaceChanged) {
      this.emit({ type: 'thread.space_updated', threadId: claims.threadId });
    }
    return { cleaned: [cleaned,...unsavedDocuments].filter(Boolean).join('\n\n'), hadUnhandledError };
  }

  private applyInlineArtifactAndActionsSync(
    rawText: string,
    claims: ScopedTurnClaims,
    pinnedArtifactId: string | null,
    pinnedArtifactVersion: number | null,
    agentMessageId?: string,
    presetClarificationCard?: ClarificationCardData | null
  ): string {
    const keyOwner = agentMessageId || `attempt:${claims.attemptId}`;
    const artRes = this.processInlineArtifactsWithReceipts(
      rawText,
      claims,
      pinnedArtifactId,
      pinnedArtifactVersion,
      keyOwner
    );
    let cleaned = artRes.cleaned;
    let hadTransientFailure = artRes.hadUnhandledError;

    const clarifyRes = this.extractInlineClarificationSync(cleaned);
    cleaned = clarifyRes.cleaned;
    const activeClarifyCard = presetClarificationCard ?? clarifyRes.card;
    if (activeClarifyCard) {
      // Mutual exclusion: never create/dispatch tasks in the same turn as a pre-dispatch clarification card!
      const strippedTasks = this.extractInlineTasksSync(cleaned);
      cleaned = strippedTasks.cleaned;
      if (agentMessageId) {
        this.db.sqlite
          .prepare(
            `UPDATE v2_thread_messages
             SET clarification_card_json = COALESCE(clarification_card_json, ?), inline_actions_applied = 1
             WHERE id = ?`
          )
          .run(JSON.stringify(activeClarifyCard), agentMessageId);
      }
      return cleaned.trim() || '在正式派发任务前，请先确认以下细节：';
    }

    const extracted = this.extractInlineTasksSync(cleaned);
    cleaned = extracted.cleaned;
    const errors = [...extracted.errors];
    let createdCount = 0;
    let managedCount = 0;

    if (extracted.items.length > 0 && this.actionHandler) {
      for (let i = 0; i < extracted.items.length; i++) {
        const entry = extracted.items[i];
        const actionKey = `inline_task:${keyOwner}:${i}`;
        const existingTaskId = this.getActionReceipt(actionKey);
        if (entry.action !== undefined) {
          if (existingTaskId === 'ok') managedCount += 1;
          else if (existingTaskId) errors.push(existingTaskId);
          else {
            hadTransientFailure = true;
            void this.applyInlineTaskManagement(claims, entry, actionKey, keyOwner)
              .then(() => this.syncReconciledThreadTurns()).catch(() => {});
          }
          continue;
        }
        if (existingTaskId) {
          createdCount += 1;
          continue;
        }
        const deterministicTaskId =
          typeof entry.taskId === 'string' && entry.taskId.trim()
            ? entry.taskId.trim()
            : 'task_' + createHash('sha256').update(actionKey).digest('hex').slice(0, 10);

        try {
          if (this.actionHandler.createOrUpdateTaskSync) {
            this.db.inTransaction(() => {
              const created = this.actionHandler!.createOrUpdateTaskSync!(claims, entry, deterministicTaskId);
              this.saveActionReceipt(actionKey, keyOwner, 'task_create', created.task.id);
            });
            createdCount += 1;
          } else {
            hadTransientFailure = true;
            void this.actionHandler
              .executeTool(claims, 'task_create_or_update', { ...entry, taskId: deterministicTaskId })
              .then((out: any) => {
                this.saveActionReceipt(
                  actionKey,
                  keyOwner,
                  'task_create',
                  String(out?.task?.id || deterministicTaskId)
                );
              })
              .catch(() => {});
          }
        } catch (err) {
          const statusCode = (err as { statusCode?: number })?.statusCode;
          if (statusCode === 400 || statusCode === 403 || statusCode === 404) {
            errors.push((err as Error).message || '任务参数校验失败');
          } else {
            hadTransientFailure = true;
            errors.push((err as Error).message || '创建任务暂时失败');
          }
        }
      }
    }

    if (agentMessageId && !hadTransientFailure) {
      this.db.sqlite
        .prepare(`UPDATE v2_thread_messages SET inline_actions_applied = 1 WHERE id = ?`)
        .run(agentMessageId);
    }

    if (errors.length > 0) {
      const label = extracted.items.some(entry => entry.action !== undefined) ? '任务操作失败' : '自动创建任务失败';
      cleaned = `${cleaned ? `${cleaned}\n\n` : ''}> ⚠️ ${label}：${errors.join('；')}`;
    }
    if (cleaned.trim()) return cleaned.trim();
    if (managedCount > 0) return `已处理 ${managedCount} 项任务操作。`;
    if (createdCount > 0) return `已创建 ${createdCount} 项协作任务。`;
    return rawText.trim();
  }

  private async applyInlineArtifactAndActions(
    rawText: string,
    claims: ScopedTurnClaims,
    pinnedArtifactId: string | null,
    pinnedArtifactVersion: number | null,
    agentMessageId?: string,
    presetClarificationCard?: ClarificationCardData | null
  ): Promise<string> {
    const keyOwner = agentMessageId || `attempt:${claims.attemptId}`;
    const artRes = this.processInlineArtifactsWithReceipts(
      rawText,
      claims,
      pinnedArtifactId,
      pinnedArtifactVersion,
      keyOwner
    );
    let cleaned = artRes.cleaned;
    let hadTransientFailure = artRes.hadUnhandledError;

    const clarifyRes = this.extractInlineClarificationSync(cleaned);
    cleaned = clarifyRes.cleaned;
    const activeClarifyCard = presetClarificationCard ?? clarifyRes.card;
    if (activeClarifyCard) {
      // Mutual exclusion: never create/dispatch tasks in the same turn as a pre-dispatch clarification card!
      const strippedTasks = this.extractInlineTasksSync(cleaned);
      cleaned = strippedTasks.cleaned;
      if (agentMessageId) {
        this.db.sqlite
          .prepare(
            `UPDATE v2_thread_messages
             SET clarification_card_json = COALESCE(clarification_card_json, ?), inline_actions_applied = 1
             WHERE id = ?`
          )
          .run(JSON.stringify(activeClarifyCard), agentMessageId);
      }
      return cleaned.trim() || '在正式派发任务前，请先确认以下细节：';
    }

    const extracted = this.extractInlineTasksSync(cleaned);
    cleaned = extracted.cleaned;
    const errors = [...extracted.errors];
    let createdCount = 0;
    let managedCount = 0;

    if (extracted.items.length > 0 && this.actionHandler) {
      for (let i = 0; i < extracted.items.length; i++) {
        const entry = extracted.items[i];
        const actionKey = `inline_task:${keyOwner}:${i}`;
        const existingTaskId = this.getActionReceipt(actionKey);
        if (entry.action !== undefined) {
          const result = existingTaskId ?? await this.applyInlineTaskManagement(claims, entry, actionKey, keyOwner);
          if (result === 'ok') managedCount += 1;
          else errors.push(result);
          continue;
        }
        if (existingTaskId) {
          createdCount += 1;
          continue;
        }
        const deterministicTaskId =
          typeof entry.taskId === 'string' && entry.taskId.trim()
            ? entry.taskId.trim()
            : 'task_' + createHash('sha256').update(actionKey).digest('hex').slice(0, 10);

        try {
          if (this.actionHandler.createOrUpdateTaskSync) {
            this.db.inTransaction(() => {
              const created = this.actionHandler!.createOrUpdateTaskSync!(claims, entry, deterministicTaskId);
              this.saveActionReceipt(actionKey, keyOwner, 'task_create', created.task.id);
            });
          } else {
            const out = (await this.actionHandler.executeTool(claims, 'task_create_or_update', {
              ...entry,
              taskId: deterministicTaskId
            })) as { task?: { id?: string } } | undefined;
            this.saveActionReceipt(
              actionKey,
              keyOwner,
              'task_create',
              String(out?.task?.id || deterministicTaskId)
            );
          }
          createdCount += 1;
        } catch (err) {
          const statusCode = (err as { statusCode?: number })?.statusCode;
          if (statusCode === 400 || statusCode === 403 || statusCode === 404) {
            errors.push((err as Error).message || '任务参数校验失败');
          } else {
            hadTransientFailure = true;
            errors.push((err as Error).message || '创建任务暂时失败');
          }
        }
      }
    }

    if (agentMessageId && !hadTransientFailure) {
      this.db.sqlite
        .prepare(`UPDATE v2_thread_messages SET inline_actions_applied = 1 WHERE id = ?`)
        .run(agentMessageId);
    }

    if (errors.length > 0) {
      const label = extracted.items.some(entry => entry.action !== undefined) ? '任务操作失败' : '自动创建任务失败';
      cleaned = `${cleaned ? `${cleaned}\n\n` : ''}> ⚠️ ${label}：${errors.join('；')}`;
    }

    if (cleaned.trim()) return cleaned.trim();
    if (managedCount > 0) return `已处理 ${managedCount} 项任务操作。`;
    if (createdCount > 0) return `已创建 ${createdCount} 项协作任务。`;
    return rawText.trim();
  }

  private extractInlineClarificationSync(text: string): {
    cleaned: string;
    card: ClarificationCardData | null;
  } {
    const { matches, cleaned } = actionBlocks(text, /<duolawork_ask>([\s\S]*?)<\/duolawork_ask>/gi);
    if (matches.length === 0) {
      return { cleaned: text, card: null };
    }
    let card: ClarificationCardData | null = null;
    for (const match of matches) {
      if (card) continue;
      const rawPayload = match[1]
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      try {
        const parsed = JSON.parse(rawPayload) as unknown;
        card = normalizeClarificationCard(parsed);
      } catch {
        // ignore malformed ask block rather than polluting chat with raw JSON
      }
    }
    return { cleaned, card };
  }

  private extractInlineTasksSync(text: string): {
    cleaned: string;
    items: Array<Record<string, unknown>>;
    errors: string[];
  } {
    const { matches, cleaned } = actionBlocks(text, /<duolawork_task>([\s\S]*?)<\/duolawork_task>/gi);
    if (matches.length === 0) {
      return { cleaned: text, items: [], errors: [] };
    }
    const items: Array<Record<string, unknown>> = [];
    const errors: string[] = [];

    for (const match of matches) {
      const rawPayload = match[1]
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      try {
        const parsed = JSON.parse(rawPayload) as unknown;
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const entry of arr) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            errors.push('任务指令须为 JSON 对象');
            continue;
          }
          items.push(entry as Record<string, unknown>);
        }
      } catch (err) {
        errors.push(`任务指令 JSON 格式有误 (${(err as Error).message})`);
      }
    }
    return { cleaned, items, errors };
  }

  private async applyInlineTaskBlocks(
    text: string,
    claims: ScopedTurnClaims
  ): Promise<{ cleaned: string; createdCount: number; errors: string[] }> {
    const { matches, cleaned } = actionBlocks(text, /<duolawork_task>([\s\S]*?)<\/duolawork_task>/gi);
    if (matches.length === 0 || !this.actionHandler) {
      return { cleaned: text, createdCount: 0, errors: [] };
    }
    let createdCount = 0;
    const errors: string[] = [];

    for (const match of matches) {
      const rawPayload = match[1]
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      try {
        const parsed = JSON.parse(rawPayload) as unknown;
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const entry of arr) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            errors.push('任务指令须为 JSON 对象');
            continue;
          }
          await this.actionHandler.executeTool(
            claims,
            'task_create_or_update',
            entry as Record<string, unknown>
          );
          createdCount += 1;
        }
      } catch (err) {
        errors.push((err as Error).message || 'JSON 解析或校验失败');
      }
    }
    return { cleaned, createdCount, errors };
  }

  private async applyWorkMateWatchTags(raw: string, claims: ScopedTurnClaims) {
    const matches = [...raw.matchAll(/<duolawork_watch>([\s\S]*?)<\/duolawork_watch>/gi)];
    if (matches.length === 0 || !this.actionHandler) return raw;
    const receipts: string[] = [];
    for (const match of matches.slice(0, 5)) {
      try {
        const args = JSON.parse(match[1]) as Record<string, unknown>;
        await this.actionHandler.executeTool(claims, 'workmate_watch', args);
        receipts.push('已保存 Mate 唤醒安排。');
      } catch (error) {
        receipts.push('未能保存 Mate 唤醒安排。' + (error as Error).message);
      }
    }
    return [raw.replace(/<duolawork_watch>[\s\S]*?<\/duolawork_watch>/gi, '').trim(), ...receipts].filter(Boolean).join('\n\n');
  }

  private buildThreadOwnerTools(thread: ThreadRecord): DynamicToolDefinition[] {
    return [
      ...(thread.workspacePath && !thread.workspaceNodeId ? DEVELOPMENT_TOOLS : []),
      ...workMateTools,
      {
        name: 'artifact_read',
        description: '读取当前对话关联的右侧文稿内容与最新版本号。',
        inputSchema: {
          type: 'object',
          properties: { artifactId: { type: 'string' } },
          required: ['artifactId'],
          additionalProperties: false
        }
      },
      {
        name: 'artifact_write',
        description: '使用乐观锁更新当前对话关联的右侧文稿。旧版本写入会自动存为冲突分支而不覆盖新稿。',
        inputSchema: {
          type: 'object',
          properties: {
            artifactId: { type: 'string' },
            expectedBaseVersion: { type: 'integer' },
            title: { type: 'string' },
            content: { type: 'string' }
          },
          required: ['artifactId', 'content'],
          additionalProperties: false
        }
      },
      {
        name: 'thread_read_history',
        description: '按序号范围分页补读早期折叠的对话历史原文。',
        inputSchema: {
          type: 'object',
          properties: {
            fromSeq: { type: 'integer' },
            toSeq: { type: 'integer' }
          },
          required: ['fromSeq', 'toSeq'],
          additionalProperties: false
        }
      },
      {
        name: 'task_ask_clarification',
        description:
          '当用户请求安排/分配任务但需求范围、侧重方向、产出形式或频率存在模糊点时，先弹出 1～3 个问题的确认卡片让用户选择确认，切勿在同一回合直接调用 task_create_or_update。若需求已十分明确或用户刚确认完，则无需调用此工具。',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            targetMemberName: { type: 'string' },
            summary: { type: 'string' },
            questions: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              items: {
                type: 'object',
                properties: {
                  question: { type: 'string' },
                  options: { type: 'array', items: { type: 'string' } },
                  multiSelect: { type: 'boolean' }
                },
                required: ['question', 'options']
              }
            }
          },
          required: ['questions']
        }
      },
      {
        name: 'task_create_or_update',
        description: '需求明确后创建任务（需 title、goal），或传 taskId 原地更新。外部操作用 external，资料用 material，文字用 reply。默认在本会话执行，用户指定同组会话时填 targetThreadId。',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '更新已有任务的 ID' },
            outcome: outcomeSchema,
            title: { type: 'string' },
            kind: { type: 'string', enum: ['once', 'scheduled'] },
            cronExpr: { type: ['string', 'null'] },
            intervalSeconds: { type: ['number', 'null'] },
            timezone: { type: 'string' },
            leadMemberId: { type: 'string' },
            targetThreadId: { type: 'string', description: '用户明确指定的执行会话（同组主会话或 Mate 的 ID 或准确名称）' },
            goal: { type: 'string' },
            acceptanceCriteria: { type: 'string' },
            startImmediately: { type: 'boolean' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  outcome: outcomeSchema,
                  stepOrder: { type: 'integer' },
                  title: { type: 'string' },
                  assigneeMemberId: { type: 'string' },
                  dependsOnOrders: { type: 'array', items: { type: 'integer' } },
                  brief: { type: 'string' },
                  acceptanceCriteria: { type: 'string' }
                },
                required: ['stepOrder', 'title', 'assigneeMemberId', 'brief', 'acceptanceCriteria']
              }
            }
          }
        }
      },
      {
        name: 'task_manage',
        description: '列出本对话组的任务。按用户要求暂停、恢复或删除指定任务，操作时必须传 taskId。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'pause', 'resume', 'delete'] },
            taskId: { type: 'string' }
          },
          required: ['action']
        }
      },
      ...SPACE_AND_DUOLABASE_TOOLS
    ];
  }

  public getMessage(id: string): ThreadMessageRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM v2_thread_messages WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if(!row)return null;
    const message=mapMessageRow(row);
    const relayMeta = this.resolveRelayMeta(row);
    if (relayMeta) message.relayMeta = relayMeta;
    const renders=this.debugging?.html.forMessage(id);
    if(renders?.length)message.htmlRenders=renders;
    const live = message.turnStatus === 'running' && this.liveTurns.get(message.id);
    if (live) {
      message.activity = live.activity;
      message.toolTrace = [...live.tools];
      if (live.text && (!message.body || message.body === '正在处理…')) {
        message.body = live.text;
        message.liveDeltaSeq = live.deltaSeq;
      }
    }
    return message;
  }

  private resolveRelayMeta(row: Record<string, unknown>): MessageRelayMeta | null {
    if (row.author_kind !== 'user') return null;
    const clientRequestId = typeof row.client_request_id === 'string' ? row.client_request_id : '';
    if (!clientRequestId) return null;
    const toSourceInfo = (threadId: string | null | undefined) => {
      if (!threadId) return null;
      const t = this.getThread(threadId);
      if (!t) return null;
      return {
        threadId: t.id,
        shortId: t.shortId ?? null,
        title: t.title,
        memberId: t.activeOwnerMemberId
      };
    };

    try {
      if (clientRequestId.startsWith('workmate:')) {
        const flowId = clientRequestId.slice(9);
        const flow = this.db.sqlite
          .prepare('SELECT source_thread_id, kind FROM v2_workmate_flows WHERE id = ?')
          .get(flowId) as { source_thread_id: string; kind: string } | undefined;
        if (!flow) return null;
        if (flow.source_thread_id === String(row.thread_id) && flow.kind === 'task') return null;
        const src = toSourceInfo(flow.source_thread_id);
        const isMate = Boolean(
          this.db.sqlite.prepare('SELECT 1 FROM v2_workmates WHERE thread_id = ?').get(flow.source_thread_id)
        );
        const kindMap: Record<string, MessageRelayKind> = {
          check: 'mate_check',
          checkpoint: 'mate_checkpoint',
          review: 'mate_review',
          rework: 'mate_rework',
          task: 'mate_handoff',
          message: isMate ? 'mate_report' : 'mate_handoff'
        };
        return {
          kind: kindMap[flow.kind] ?? (isMate ? 'mate_report' : 'mate_handoff'),
          sourceThreadId: src?.threadId ?? flow.source_thread_id,
          sourceShortId: src?.shortId ?? null,
          sourceTitle: src?.title ?? (isMate ? 'Mate' : '主会话'),
          sourceMemberId: src?.memberId ?? null
        };
      }

      if (clientRequestId.startsWith('queue:')) {
        const queueId = clientRequestId.slice(6);
        const qRow = this.db.sqlite
          .prepare('SELECT client_request_id FROM v2_thread_queue WHERE id = ?')
          .get(queueId) as { client_request_id: string | null } | undefined;
        const qKey = qRow?.client_request_id ?? '';
        if (qKey.startsWith('reply-back:')) {
          const rbId = qKey.slice(11);
          const rb = this.db.sqlite
            .prepare('SELECT target_thread_id FROM v2_thread_reply_backs WHERE id = ?')
            .get(rbId) as { target_thread_id: string } | undefined;
          const src = toSourceInfo(rb?.target_thread_id);
          return {
            kind: 'reply_back',
            sourceThreadId: src?.threadId ?? rb?.target_thread_id,
            sourceShortId: src?.shortId ?? null,
            sourceTitle: src?.title ?? '协作成员',
            sourceMemberId: src?.memberId ?? null
          };
        }
        if (qKey.startsWith('delegation-result:')) {
          const dlgId = qKey.slice(18);
          const dlg = this.db.sqlite
            .prepare('SELECT child_thread_id, title, member_id FROM v2_delegations WHERE id = ?')
            .get(dlgId) as { child_thread_id: string; title: string; member_id: string } | undefined;
          const src = toSourceInfo(dlg?.child_thread_id);
          return {
            kind: 'delegation_result',
            sourceThreadId: src?.threadId ?? dlg?.child_thread_id,
            sourceShortId: src?.shortId ?? null,
            sourceTitle: src?.title ?? dlg?.title ?? '子任务',
            sourceMemberId: src?.memberId ?? dlg?.member_id ?? null
          };
        }
        const body = typeof row.body === 'string' ? row.body : '';
        const tagMatch = /^\[来自\s+(?:([A-Za-z0-9_-]+)\s+)?「([^」]+)」(的回复(?:（执行失败）)?)?\]/.exec(body);
        if (tagMatch) {
          const shortTag = tagMatch[1]?.trim();
          const titleTag = tagMatch[2]!.trim();
          let srcRow: { id: string } | undefined;
          if (shortTag) {
            srcRow = this.db.sqlite
              .prepare('SELECT id FROM v2_threads WHERE LOWER(short_id) = LOWER(?) LIMIT 1')
              .get(shortTag) as { id: string } | undefined;
          }
          if (!srcRow) {
            const byTitle = this.db.sqlite
              .prepare("SELECT id FROM v2_threads WHERE LOWER(title) = LOWER(?) AND status = 'active' LIMIT 2")
              .all(titleTag) as Array<{ id: string }>;
            if (byTitle.length === 1) srcRow = byTitle[0];
          }
          const src = toSourceInfo(srcRow?.id);
          return {
            kind: tagMatch[3] ? 'reply_back' : 'thread_send',
            sourceThreadId: src?.threadId,
            sourceShortId: src?.shortId ?? (shortTag || null),
            sourceTitle: src?.title ?? titleTag,
            sourceMemberId: src?.memberId ?? null
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  private nextMessageSeq(threadId: string): number {
    const row = this.db.sqlite
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM v2_thread_messages WHERE thread_id = ?`)
      .get(threadId) as { max_seq: number };
    return Number(row.max_seq) + 1;
  }
}



function parseTagAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(rawAttrs)) !== null) {
    attrs[m[1].toLowerCase()] = (m[2] ?? m[3] ?? '').trim();
  }
  return attrs;
}

function stripInlineArtifactBlock(
  text: string,
  onBlock: (title: string | undefined, content: string, folderPath?: string) => void
): string {
  const regex = /<duolawork_artifact(\s+[^>]*)?>([\s\S]*?)<\/duolawork_artifact>/gi;
  const { matches, cleaned } = actionBlocks(text, regex);
  for (const match of matches) {
    const attrs = parseTagAttrs(match[1] || '');
    onBlock(
      attrs.title || undefined,
      match[2].trim(),
      attrs.folder || attrs.folderpath || attrs.dir || undefined
    );
  }
  return cleaned;
}

function stripInlineFolderBlocks(
  text: string,
  onBlock: (folderPath: string) => void
): string {
  const selfClosing = /<duolawork_folder(\s+[^>]*)\/>/gi;
  const paired = /<duolawork_folder(\s+[^>]*)?>([\s\S]*?)<\/duolawork_folder>/gi;
  const singles = actionBlocks(text, selfClosing);
  for (const match of singles.matches) {
    const attrs = parseTagAttrs(match[1] || '');
    const p = attrs.path || attrs.title || attrs.name || '';
    if (p) onBlock(p);
  }
  const { matches, cleaned } = actionBlocks(singles.cleaned, paired);
  for (const match of matches) {
    const attrs = parseTagAttrs(match[1] || '');
    const p = attrs.path || attrs.title || attrs.name || match[2].trim();
    if (p) onBlock(p);
  }
  return cleaned;
}

function stripInlineFileBlocks(
  text: string,
  onBlock: (spec: {
    name: string;
    body: string;
    folderPath?: string;
    mimeType?: string;
    encoding?: string;
  }) => void
): string {
  const regex = /<duolawork_file(\s+[^>]*)?>([\s\S]*?)<\/duolawork_file>/gi;
  const { matches, cleaned } = actionBlocks(text, regex);
  for (const match of matches) {
    const attrs = parseTagAttrs(match[1] || '');
    const name = attrs.name || attrs.title || attrs.filename || '';
    if (name) {
      onBlock({
        name,
        body: match[2].replace(/^\r?\n/, '').replace(/\r?\n$/, ''),
        folderPath: attrs.folder || attrs.folderpath || attrs.dir || undefined,
        mimeType: attrs.mime || attrs.mimetype || attrs.type || undefined,
        encoding: attrs.encoding || 'utf8'
      });
    }
  }
  return cleaned;
}

function stripInlineLinkBlocks(
  text: string,
  onBlock: (spec: { title?: string; url: string; note: string; folderPath?: string }) => void
): string {
  const regex = /<duolawork_link(\s+[^>]*)?>([\s\S]*?)<\/duolawork_link>/gi;
  const { matches, cleaned } = actionBlocks(text, regex);
  for (const match of matches) {
    const attrs = parseTagAttrs(match[1] || '');
    const url = attrs.url || attrs.href || '';
    if (url) {
      onBlock({
        title: attrs.title || undefined,
        url,
        note: match[2].trim(),
        folderPath: attrs.folder || attrs.folderpath || attrs.dir || undefined
      });
    }
  }
  return cleaned;
}

function mapThreadRow(row: Record<string, unknown>): ThreadRecord {
  return {
    id: String(row.id),
    shortId: row.short_id ? String(row.short_id) : null,
    projectId: String(row.project_id),
    workspacePath: row.workspace_path ? String(row.workspace_path) : null,
    workspaceNodeId: row.workspace_node_id ? String(row.workspace_node_id) : null,
    workspaceStrategy: (row.workspace_strategy as ThreadRecord['workspaceStrategy']) ?? 'root',
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    baseRef: row.base_ref ? String(row.base_ref) : null,
    interactionMode: row.interaction_mode === 'plan' ? 'plan' : 'default',
    title: String(row.title),
    activeOwnerMemberId: String(row.active_owner_member_id),
    permissionMode: isPermissionMode(row.permission_mode) ? row.permission_mode : 'full_access',
    forkedFromThreadId: row.forked_from_thread_id ? String(row.forked_from_thread_id) : null,
    forkedFromMessageId: row.forked_from_message_id ? String(row.forked_from_message_id) : null,
    boundArtifactId: row.bound_artifact_id ? String(row.bound_artifact_id) : null,
    status: row.status as ThreadRecord['status'],
    pinnedAt: row.pinned_at ? String(row.pinned_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function normalizeClarificationCard(raw: unknown): ClarificationCardData | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = Array.isArray(raw)
    ? ({ questions: raw } as Record<string, unknown>)
    : (raw as Record<string, unknown>);
  const rawQuestions = Array.isArray(obj.questions) ? obj.questions : [];
  const questions: ClarificationQuestionItem[] = [];

  for (const item of rawQuestions) {
    if (!item || typeof item !== 'object') continue;
    const qObj = item as Record<string, unknown>;
    const question = String(qObj.question || qObj.label || qObj.title || '').trim();
    if (!question) continue;
    const rawOpts = Array.isArray(qObj.options)
      ? qObj.options
      : Array.isArray(qObj.choices)
        ? qObj.choices
        : [];
    const options = rawOpts
      .map((o) => (typeof o === 'string' ? o.trim() : String((o as any)?.label || '').trim()))
      .filter(Boolean)
      .slice(0, 5);
    questions.push({
      id: `q${questions.length + 1}`,
      question,
      options,
      ...(qObj.multiSelect === true || qObj.is_multi_select === true ? { multiSelect: true } : {})
    });
    if (questions.length >= 3) break;
  }

  if (questions.length === 0) return null;

  const title = String(obj.title || '派单前需求确认').trim() || '派单前需求确认';
  const targetMemberName = String(obj.targetMemberName || obj.targetMember || obj.assignee || '').trim();
  const summary = String(obj.summary || '').trim();

  return {
    title,
    ...(targetMemberName ? { targetMemberName } : {}),
    ...(summary ? { summary } : {}),
    questions
  };
}

function mapMessageRow(row: Record<string, unknown>): ThreadMessageRecord {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    seq: Number(row.seq),
    authorKind: row.author_kind as ThreadMessageRecord['authorKind'],
    authorId: String(row.author_id),
    targetMemberId: row.target_member_id ? String(row.target_member_id) : null,
    attemptId: row.attempt_id ? String(row.attempt_id) : null,
    ...(row.author_kind === 'user' && row.paired_message_id ? { replyMessageId: String(row.paired_message_id) } : {}),
    body: String(row.body),
    plan: row.plan_json ? JSON.parse(String(row.plan_json)) as PlanProposal : null,
    artifactRefs: JSON.parse(String(row.artifact_refs_json || '[]')) as string[],
    toolTrace: row.tool_trace_json
      ? (JSON.parse(String(row.tool_trace_json)) as ToolTraceItem[])
      : undefined,
    progressNotes: row.commentary_json
      ? (JSON.parse(String(row.commentary_json)) as ProgressNoteItem[])
      : undefined,
    handoffMeta: row.handoff_meta_json
      ? (JSON.parse(String(row.handoff_meta_json)) as HandoffNoticeMeta)
      : null,
    clarificationCard: row.clarification_card_json
      ? (JSON.parse(String(row.clarification_card_json)) as ClarificationCardData)
      : null,
    taskCard: row.task_card_json
      ? (JSON.parse(String(row.task_card_json)) as ThreadMessageRecord['taskCard'])
      : null,
    turnStatus: row.turn_status as ThreadMessageRecord['turnStatus'],
    ...(row.completion_state === 'incomplete' || row.completion_state === 'needs_user' ? { completionState: row.completion_state } : {}),
    usage: row.usage_json ? (JSON.parse(String(row.usage_json)) as ThreeTierUsage) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
