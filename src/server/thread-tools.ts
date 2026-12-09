import { createHash, randomUUID } from 'node:crypto';
import type { PermissionMode, ThreadMessageRecord, ThreadRecord } from '../shared/types.js';
import type { DynamicToolDefinition, TurnDispatchInput } from './drivers/types.js';
import { redactSecrets } from './drivers/types.js';
import type { DuolaWorkDatabase } from './db.js';
import { listProjects } from './projects.js';
import type { ThreadEngine } from './threads.js';
import type { ThreadSearch } from './thread-search.js';
import type { Delegations } from './delegations.js';
import type { ThreadTodosStore } from './thread-todos.js';

const str = { type: 'string' }, integer = { type: 'integer' }, bool = { type: 'boolean' };
const definitions: [string, string, Record<string, unknown>, string[]?][] = [
  ['orchestrator_capabilities', '查看可用成员、并发上限和单层子任务限制。', {}],
  ['delegate_task', '启动独立子任务，默认异步返回。完成后结果自动返回此对话。', {
    task: str, title: str, memberId: str, role: { type: 'string', enum: ['implementation', 'research', 'review', 'design', 'test', 'general'] },
    model: str, effort: str, isolation: { type: 'string', enum: ['shared', 'worktree'] },
    permissionMode: { type: 'string', enum: ['full_access', 'auto_accept_edits', 'approval_required', 'read_only'] },
    mode: { type: 'string', enum: ['async', 'wait'] }, timeoutMs: integer, outputSchema: { type: 'object' }, clientRequestId: str
  }, ['task']],
  ['task_status', '查看此对话派发的子任务进度与结构化结果。', { taskId: str }],
  ['task_cancel', '请求停止一个子任务。不会停止其他对话。', { taskId: str }, ['taskId']],
  ['submit_output', '提交当前子任务约定的结构化结果，验证不通过时按 errors 修正。', { output: {} }, ['output']],
  ['thread_list', '列出当前项目或全部项目的对话及其 Mate（含唯一短 ID、名称与归属）。', {
    projectId: str, allProjects: bool, includeMates: bool, limit: integer
  }],
  ['thread_search', '跨会话与只读历史全文检索。支持中文和英文关键词。', { query: str, projectId: str, limit: integer }, ['query']],
  ['thread_read', '按消息序号读取对话、Mate 或只读归档，支持传 threadId、唯一短 ID（如 M1/T2）或唯一名称。', {
    threadId: str, fromSeq: integer, limit: integer, maxChars: integer, textOffset: integer
  }, ['threadId']],
  ['thread_launch', '启动一个新会话执行任务。使用与子任务相同的并发、深度和权限限制。', {
    body: str, title: str, memberId: str, model: str, effort: str, isolation: { type: 'string', enum: ['shared', 'worktree'] }, clientRequestId: str
  }, ['body']],
  ['thread_send', '向任意对话或 Mate（支持 threadId、短 ID 如 M1/T2 或唯一名称）发送问题或消息；传 replyBack=true 可在对方回答完成后自动将答案回传并唤醒当前会话。', {
    threadId: str, body: str, replyBack: bool, clientRequestId: str
  }, ['threadId', 'body']],
  ['thread_transfer', '分叉历史，或将当前会话的结果汇总回目标会话。merge_back 转移上下文，代码合并需另行审查。', {
    action: { type: 'string', enum: ['fork', 'merge_back'] }, threadId: str, messageId: str, title: str, summary: str, clientRequestId: str
  }, ['action']],
  ['thread_todo_list', '查看当前会话家族共享的轻量待办列表（主会话与全部 Mate 共享）。', {
    includeDone: bool
  }],
  ['thread_todo_manage', '新增、完成、恢复或删除当前会话的轻量待办/暂存备忘（不用于正式派单）。', {
    action: { type: 'string', enum: ['add', 'complete', 'reopen', 'delete'] },
    title: str,
    todoId: str,
    sourceMessageId: str
  }, ['action']]
];

export const THREAD_READ_NAMES = new Set([
  'orchestrator_capabilities', 'task_status', 'thread_list', 'thread_search', 'thread_read', 'submit_output', 'thread_todo_list'
]);
export const WORKMATE_READ_NAMES = new Set([
  'workmate_file_read', 'workmate_material_read', 'workmate_context'
]);
export const isReadOnlyDynamicTool = (name: string) =>
  name === 'submit_plan' || THREAD_READ_NAMES.has(name) || WORKMATE_READ_NAMES.has(name);
export const THREAD_ORCHESTRATION_NAMES = new Set(definitions.map(([name]) => name));
export const THREAD_ORCHESTRATION_TOOLS: DynamicToolDefinition[] = definitions.map(([name, description, properties, required]) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required: required ?? [], additionalProperties: false }
}));

type ReplyBackRow = {
  id: string;
  caller_thread_id: string;
  target_thread_id: string;
  target_queue_id: string | null;
  after_seq: number;
};

export class ThreadTools {
  private closed = false;
  private readonly unsubscribe: () => void;
  public threadTodos?: ThreadTodosStore;

  constructor(
    private readonly db: DuolaWorkDatabase,
    private readonly threads: ThreadEngine,
    private readonly search: ThreadSearch,
    private readonly delegations: Delegations
  ) {
    this.unsubscribe = threads.subscribe(event => {
      if (this.closed || !event.threadId || !['thread.message_updated', 'thread.message'].includes(event.type)) return;
      const message = event.payload as ThreadMessageRecord | undefined;
      if (message?.authorKind === 'agent' && ['completed', 'failed'].includes(message.turnStatus)) {
        this.deliverReplyBacksForMessage(message);
      }
    });
    this.reconcilePendingReplyBacks();
  }

  close() {
    this.closed = true;
    this.unsubscribe();
  }

  private reconcilePendingReplyBacks() {
    const rows = this.db.sqlite.prepare("SELECT * FROM v2_thread_reply_backs WHERE status = 'pending'").all() as ReplyBackRow[];
    for (const row of rows) {
      const target = this.threads.getThread(row.target_thread_id);
      if (!target || target.status !== 'active') {
        this.db.sqlite.prepare("UPDATE v2_thread_reply_backs SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(row.id);
        continue;
      }
      if (row.target_queue_id) {
        const qRow = this.db.sqlite.prepare('SELECT status FROM v2_thread_queue WHERE id = ?').get(row.target_queue_id) as { status: string } | undefined;
        if (qRow?.status === 'canceled') {
          this.db.sqlite.prepare("UPDATE v2_thread_reply_backs SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(row.id);
          continue;
        }
        const userRow = this.db.sqlite.prepare("SELECT paired_message_id FROM v2_thread_messages WHERE thread_id = ? AND client_request_id = ? LIMIT 1")
          .get(row.target_thread_id, 'queue:' + row.target_queue_id) as { paired_message_id: string | null } | undefined;
        if (userRow?.paired_message_id) {
          const msg = this.threads.getMessage(userRow.paired_message_id);
          if (msg && msg.authorKind === 'agent' && ['completed', 'failed'].includes(msg.turnStatus)) {
            this.deliverReplyBack(row, msg);
          }
        }
      } else {
        const agentRow = this.db.sqlite.prepare(`
          SELECT id FROM v2_thread_messages
          WHERE thread_id = ? AND seq > ? AND author_kind = 'agent' AND turn_status IN ('completed','failed')
          ORDER BY seq DESC LIMIT 1
        `).get(row.target_thread_id, row.after_seq) as { id: string } | undefined;
        const msg = agentRow ? this.threads.getMessage(agentRow.id) : null;
        if (msg) this.deliverReplyBack(row, msg);
      }
    }
  }

  private deliverReplyBacksForMessage(message: ThreadMessageRecord) {
    const rows = this.db.sqlite.prepare(
      "SELECT * FROM v2_thread_reply_backs WHERE target_thread_id = ? AND status = 'pending' ORDER BY created_at ASC"
    ).all(message.threadId) as ReplyBackRow[];
    if (rows.length === 0) return;

    for (const row of rows) {
      if (row.target_queue_id) {
        const qRow = this.db.sqlite.prepare('SELECT status FROM v2_thread_queue WHERE id = ?')
          .get(row.target_queue_id) as { status: string } | undefined;
        if (qRow?.status === 'canceled') {
          this.db.sqlite.prepare("UPDATE v2_thread_reply_backs SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(row.id);
          continue;
        }
        const userRow = this.db.sqlite.prepare(
          "SELECT paired_message_id FROM v2_thread_messages WHERE thread_id = ? AND client_request_id = ? LIMIT 1"
        ).get(row.target_thread_id, 'queue:' + row.target_queue_id) as { paired_message_id: string | null } | undefined;
        if (!userRow?.paired_message_id || userRow.paired_message_id !== message.id) continue;
        this.deliverReplyBack(row, message);
      } else if (message.seq > row.after_seq) {
        this.deliverReplyBack(row, message);
      }
    }
  }

  private deliverReplyBack(row: ReplyBackRow, message: ThreadMessageRecord) {
    if (this.closed) return;
    const caller = this.threads.getThread(row.caller_thread_id);
    if (!caller || caller.status !== 'active') return;
    const now = new Date().toISOString();
    const res = this.db.sqlite.prepare(
      "UPDATE v2_thread_reply_backs SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'"
    ).run(now, row.id);
    if (res.changes !== 1) return;

    const target = this.threads.getThread(row.target_thread_id);
    const label = target ? `${target.shortId ? target.shortId + ' ' : ''}「${target.title}」` : row.target_thread_id;
    const prefix = message.turnStatus === 'failed'
      ? `[来自 ${label}的回复（执行失败）]\n`
      : `[来自 ${label}的回复]\n`;
    const body = prefix + (message.body?.trim() ? message.body : '（已完成，无文本输出）').slice(0, 48000);
    this.threads.queue.enqueue(row.caller_thread_id, { body, clientRequestId: 'reply-back:' + row.id });
  }

  private familyMainId(threadId: string): string {
    const row = this.db.sqlite.prepare('SELECT main_thread_id FROM v2_workmates WHERE thread_id = ?')
      .get(threadId) as { main_thread_id: string } | undefined;
    return row?.main_thread_id ?? threadId;
  }

  private familyIds(threadId: string): Set<string> {
    const mainId = this.familyMainId(threadId);
    const rows = this.db.sqlite.prepare('SELECT thread_id FROM v2_workmates WHERE main_thread_id = ?')
      .all(mainId) as Array<{ thread_id: string }>;
    return new Set([mainId, ...rows.map(r => r.thread_id)]);
  }

  public resolveThreadTarget(callerThreadId: string, rawRef: string): ThreadRecord {
    const ref = rawRef.trim();
    if (!ref) throw new Error('请提供目标对话 ID 或名称');

    const byId = this.threads.getThread(ref);
    if (byId) return byId;

    const shortKey = ref.replace(/^#+/, '');
    if (shortKey) {
      const byShortRow = this.db.sqlite.prepare(
        "SELECT id FROM v2_threads WHERE LOWER(short_id) = LOWER(?) AND status = 'active' LIMIT 1"
      ).get(shortKey) as { id: string } | undefined;
      if (byShortRow) {
        const found = this.threads.getThread(byShortRow.id);
        if (found) return found;
      }
    }

    const family = this.familyIds(callerThreadId);
    const mainId = this.familyMainId(callerThreadId);
    if (ref === '主会话' || ref.toLowerCase() === 'main conversation') {
      const main = this.threads.getThread(mainId);
      if (main && main.status === 'active') return main;
    }

    const caller = this.threads.getThread(callerThreadId);
    const activeRows = this.db.sqlite.prepare("SELECT id FROM v2_threads WHERE status = 'active'").all() as Array<{ id: string }>;
    const allActive = activeRows.map(r => this.threads.getThread(r.id)).filter((t): t is ThreadRecord => Boolean(t));
    const lowerRef = ref.toLowerCase();
    const byTitle = allActive.filter(t => t.title.toLowerCase() === lowerRef);
    const pickUnique = (list: ThreadRecord[], scope: string): ThreadRecord | null => {
      if (list.length === 1) return list[0]!;
      if (list.length > 1) {
        const candidates = list.slice(0, 6).map(t => `${t.shortId ? `[${t.shortId}] ` : ''}${t.title}`).join('、');
        throw new Error(`${scope}存在多个同名对话「${ref}」，请改用唯一短 ID：${candidates}`);
      }
      return null;
    };

    const inFamily = pickUnique(byTitle.filter(t => family.has(t.id)), '当前会话组');
    if (inFamily) return inFamily;
    if (caller) {
      const inProject = pickUnique(byTitle.filter(t => t.projectId === caller.projectId), '当前项目');
      if (inProject) return inProject;
    }
    const global = pickUnique(byTitle, '所有项目');
    if (global) return global;

    throw new Error(`对话或 Mate 不存在：${ref}`);
  }

  tools(threadId: string, readOnly = false) {
    return THREAD_ORCHESTRATION_TOOLS.filter(tool => (!readOnly || THREAD_READ_NAMES.has(tool.name)) &&
      (!this.delegations.isChild(threadId) || !['delegate_task', 'thread_launch'].includes(tool.name)) &&
      (tool.name !== 'submit_output' || this.delegations.isChild(threadId)));
  }

  async tool(threadId: string, name: string, args: Record<string, unknown>, mode: PermissionMode, attemptId?: string, approve?: TurnDispatchInput['onApproval'], alive = () => true): Promise<unknown> {
    if (!this.tools(threadId, mode === 'read_only').some(tool => tool.name === name) || !alive()) {
      throw new Error('当前回合没有此会话工具权限');
    }
    if (!THREAD_READ_NAMES.has(name) && mode !== 'full_access') {
      const choice = await approve?.({
        kind: 'permission',
        title: '确认会话操作',
        summary: THREAD_ORCHESTRATION_TOOLS.find(tool => tool.name === name)!.description,
        detail: redactSecrets(JSON.stringify(args), 4000),
        options: [{ id: 'deny', label: '取消', allow: false }, { id: 'allow', label: '允许这一次', allow: true }]
      });
      if (choice !== 'allow' || !alive()) throw new Error('会话操作未获批准');
    }
    if (name === 'orchestrator_capabilities') {
      const result = this.delegations.capabilities(threadId);
      return { ...result, canDelegate: result.canDelegate && mode !== 'read_only' };
    }
    if (name === 'delegate_task' || name === 'thread_launch') {
      return this.delegations.delegate(threadId, name === 'thread_launch' ? { ...args, task: args.body } : args, attemptId);
    }
    if (name === 'task_status') return args.taskId ? this.delegations.status(threadId, args.taskId) : { tasks: this.delegations.list(threadId) };
    if (name === 'task_cancel') return this.delegations.cancel(threadId, args.taskId);
    if (name === 'submit_output') return this.delegations.submit(threadId, args.output);

    if (name === 'thread_list') {
      const allProjects = args.allProjects === true;
      const includeMates = args.includeMates !== false;
      const caller = this.threads.getThread(threadId);
      const projectFilter = allProjects
        ? (typeof args.projectId === 'string' && args.projectId ? args.projectId : null)
        : (typeof args.projectId === 'string' && args.projectId ? args.projectId : caller?.projectId ?? null);
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
      const projectById = new Map(listProjects(this.db).map(p => [p.id, p]));
      const mains = this.threads.listThreads().filter(t => !projectFilter || t.projectId === projectFilter);
      const mateRows = includeMates
        ? (this.db.sqlite.prepare(`
            SELECT w.thread_id, w.main_thread_id, w.is_default
            FROM v2_workmates w JOIN v2_threads t ON t.id = w.thread_id
            WHERE t.status = 'active'
            ORDER BY w.is_default DESC, t.created_at ASC
          `).all() as Array<{ thread_id: string; main_thread_id: string; is_default: number }>)
        : [];
      const matesByMain = new Map<string, Array<{ thread: ThreadRecord; isDefault: boolean }>>();
      for (const mr of mateRows) {
        const mt = this.threads.getThread(mr.thread_id);
        if (!mt) continue;
        const list = matesByMain.get(mr.main_thread_id) ?? [];
        list.push({ thread: mt, isDefault: Boolean(mr.is_default) });
        matesByMain.set(mr.main_thread_id, list);
      }

      const items: Array<Record<string, unknown>> = [];
      for (const main of mains) {
        if (items.length >= limit) break;
        const project = projectById.get(main.projectId);
        items.push({
          id: main.id,
          shortId: main.shortId ?? null,
          title: main.title,
          kind: 'main',
          mainThreadId: main.id,
          projectId: main.projectId,
          projectTitle: project?.title ?? main.projectId,
          workspacePath: main.workspacePath,
          branchName: main.branchName ?? null,
          updatedAt: main.updatedAt
        });
        for (const mate of matesByMain.get(main.id) ?? []) {
          if (items.length >= limit) break;
          items.push({
            id: mate.thread.id,
            shortId: mate.thread.shortId ?? null,
            title: mate.thread.title,
            kind: 'mate',
            mainThreadId: main.id,
            isDefault: mate.isDefault,
            projectId: main.projectId,
            projectTitle: project?.title ?? main.projectId,
            workspacePath: mate.thread.workspacePath,
            workspaceNodeId: mate.thread.workspaceNodeId,
            workspaceSource: mate.thread.workspace?.source,
            branchName: mate.thread.branchName ?? null,
            updatedAt: mate.thread.updatedAt
          });
        }
      }
      return { threads: items };
    }

    if (name === 'thread_search') return this.search.search(args);

    if (name === 'thread_read') {
      const ref = String(args.threadId ?? '').trim();
      const from = Math.max(1, Number(args.fromSeq) || 1);
      const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
      const archive = ref ? this.search.archive(ref) : null;
      if (archive) {
        const rows = archive.messages.filter(row => Number(row.seq) >= from).slice(0, limit);
        return {
          archive: archive.archive,
          readOnly: true,
          ...this.bounded(rows.map(row => ({ id: row.id, seq: row.seq, body: row.body, author: row.authorName })), args.maxChars, args.textOffset)
        };
      }
      const target = this.resolveThreadTarget(threadId, ref);
      const messages = this.threads.listMessages(target.id, { fromSeq: from, toSeq: from + limit - 1 }).map(message => ({
        id: message.id, seq: message.seq, body: message.body, author: message.authorKind, turnStatus: message.turnStatus
      }));
      return { thread: target, ...this.bounded(messages, args.maxChars, args.textOffset) };
    }

    if (name === 'thread_send') {
      const target = this.resolveThreadTarget(threadId, String(args.threadId ?? ''));
      if (target.id === threadId) throw new Error('请向其他会话发送，当前会话直接回复即可');
      if (target.status !== 'active') throw new Error('目标对话已归档');
      if (this.delegations.isChild(threadId) &&
        !this.db.sqlite.prepare('SELECT 1 FROM v2_delegations WHERE child_thread_id=? AND parent_thread_id=?').get(threadId, target.id)) {
        throw new Error('子任务只能向父对话回报');
      }
      const rawBody = typeof args.body === 'string' ? args.body.trim() : '';
      if (!rawBody || rawBody.length > 128000) throw new Error('请输入有效消息');

      const source = this.threads.getThread(threadId);
      const senderTag = source ? `[来自 ${source.shortId ? source.shortId + ' ' : ''}「${source.title}」]` : '';
      const outboundBody = senderTag && !rawBody.startsWith('[来自 ') ? `${senderTag} ${rawBody}` : rawBody;

      const maxRow = this.db.sqlite.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM v2_thread_messages WHERE thread_id = ?')
        .get(target.id) as { maxSeq: number };
      const sent = this.delegations.send(threadId, target.id, outboundBody, args.clientRequestId);

      let replyBackId: string | undefined;
      if (args.replyBack === true) {
        const existing = this.db.sqlite.prepare(
          'SELECT id FROM v2_thread_reply_backs WHERE caller_thread_id = ? AND target_thread_id = ? AND target_queue_id = ? LIMIT 1'
        ).get(threadId, target.id, sent.queueId) as { id: string } | undefined;
        if (existing) {
          replyBackId = existing.id;
        } else {
          replyBackId = 'rb_' + randomUUID();
          this.db.sqlite.prepare(`
            INSERT INTO v2_thread_reply_backs(id, caller_thread_id, target_thread_id, target_queue_id, after_seq, status, created_at)
            VALUES(?, ?, ?, ?, ?, 'pending', ?)
          `).run(replyBackId, threadId, target.id, sent.queueId, maxRow.maxSeq, new Date().toISOString());
        }
      }

      return {
        ...sent,
        targetShortId: target.shortId ?? null,
        targetTitle: target.title,
        replyBack: Boolean(args.replyBack),
        ...(replyBackId ? { replyBackId } : {})
      };
    }

    if (name === 'thread_transfer' && args.action === 'fork') {
      if (this.delegations.isChild(threadId)) throw new Error('子任务不能继续派生会话');
      const source = typeof args.threadId === 'string' && args.threadId.trim()
        ? this.resolveThreadTarget(threadId, args.threadId).id
        : threadId;
      const cutoff = typeof args.messageId === 'string' ? args.messageId : this.threads.listMessages(source).filter(message => message.turnStatus === 'completed').at(-1)?.id;
      if (!cutoff) throw new Error('没有可分叉的已完成消息');
      const fork = this.threads.forkThread(source, { upToMessageId: cutoff, title: typeof args.title === 'string' ? args.title : undefined });
      const levels: PermissionMode[] = ['read_only', 'approval_required', 'auto_accept_edits', 'full_access'];
      const updated = this.threads.updateThread(fork.id, { permissionMode: levels[Math.min(levels.indexOf(mode), levels.indexOf(fork.permissionMode ?? 'full_access'))] });
      this.delegations.adoptFork(threadId, fork.id);
      return { thread: updated, started: false };
    }

    if (name === 'thread_transfer' && args.action === 'merge_back') {
      const targetId = typeof args.threadId === 'string' && args.threadId.trim()
        ? this.resolveThreadTarget(threadId, args.threadId).id
        : String((this.db.sqlite.prepare('SELECT parent_thread_id FROM v2_delegations WHERE child_thread_id=?').get(threadId) as { parent_thread_id?: string } | undefined)?.parent_thread_id ?? '');
      if (!targetId || targetId === threadId) throw new Error('请选择汇总回的目标会话');
      if (this.delegations.isChild(threadId) &&
        !this.db.sqlite.prepare('SELECT 1 FROM v2_delegations WHERE child_thread_id=? AND parent_thread_id=?').get(threadId, targetId)) {
        throw new Error('子任务只能汇总回父对话');
      }
      const last = this.threads.listMessages(threadId).filter(message => message.authorKind === 'agent' && message.turnStatus === 'completed').at(-1);
      const summary = typeof args.summary === 'string' ? args.summary : last?.body;
      if (!summary?.trim()) throw new Error('请先提供汇总内容');
      const source = this.threads.getThread(threadId)!;
      const key = typeof args.clientRequestId === 'string' ? args.clientRequestId : 'merge-back:' + createHash('sha256').update(threadId + targetId + summary).digest('hex');
      return this.delegations.send(threadId, targetId, '来自会话「' + source.title + '」的汇总：\n' + summary.slice(0, 48000) + '\n工作树：' + (source.workspacePath ?? '未绑定') + '\n分支：' + (source.branchName ?? '无'), key);
    }

    if (name === 'thread_todo_list') {
      if (!this.threadTodos) throw new Error('待办服务暂未初始化');
      const mainThreadId = this.familyMainId(threadId);
      const all = this.threadTodos.list(threadId, { includeDone: true });
      const includeDone = args.includeDone === true;
      const openCount = all.filter(item => item.status === 'open').length;
      const doneCount = all.filter(item => item.status === 'done').length;
      return {
        mainThreadId,
        openCount,
        doneCount,
        todos: includeDone ? all : all.filter(item => item.status === 'open')
      };
    }

    if (name === 'thread_todo_manage') {
      if (!this.threadTodos) throw new Error('待办服务暂未初始化');
      const action = String(args.action || '');
      const mainThreadId = this.familyMainId(threadId);
      if (action === 'add') {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) throw new Error('新增待办时请提供 title');
        let sourceMessageId = typeof args.sourceMessageId === 'string' && args.sourceMessageId.trim()
          ? args.sourceMessageId.trim()
          : undefined;
        if (!sourceMessageId) {
          const latestUser = this.db.sqlite.prepare(
            "SELECT id FROM v2_thread_messages WHERE thread_id = ? AND author_kind = 'user' ORDER BY seq DESC LIMIT 1"
          ).get(threadId) as { id: string } | undefined;
          sourceMessageId = latestUser?.id;
        }
        const todo = this.threadTodos.create(threadId, {
          title,
          sourceThreadId: threadId,
          sourceMessageId,
          createdBy: 'agent'
        });
        const all = this.threadTodos.list(threadId, { includeDone: true });
        return {
          ok: true,
          mainThreadId,
          todo,
          openCount: all.filter(item => item.status === 'open').length,
          doneCount: all.filter(item => item.status === 'done').length,
          todos: all
        };
      }
      const todoId = typeof args.todoId === 'string' ? args.todoId.trim() : '';
      if (!todoId) throw new Error('请提供要操作的 todoId');
      if (action === 'complete' || action === 'reopen') {
        const todo = this.threadTodos.update(threadId, todoId, { status: action === 'complete' ? 'done' : 'open' });
        if (!todo) throw new Error('待办不存在或不属于当前会话');
        const all = this.threadTodos.list(threadId, { includeDone: true });
        return {
          ok: true,
          mainThreadId,
          todo,
          openCount: all.filter(item => item.status === 'open').length,
          doneCount: all.filter(item => item.status === 'done').length,
          todos: all
        };
      }
      if (action === 'delete') {
        const deleted = this.threadTodos.remove(threadId, todoId);
        if (!deleted) throw new Error('待办不存在或不属于当前会话');
        const all = this.threadTodos.list(threadId, { includeDone: true });
        return {
          ok: true,
          deleted: true,
          mainThreadId,
          openCount: all.filter(item => item.status === 'open').length,
          doneCount: all.filter(item => item.status === 'done').length,
          todos: all
        };
      }
      throw new Error('不支持的待办操作');
    }

    throw new Error('不支持的会话操作');
  }

  private bounded(rows: Record<string, unknown>[], value: unknown, offsetValue: unknown) {
    let budget = Math.max(1000, Math.min(48000, Number(value) || 16000));
    const messages: Record<string, unknown>[] = [];
    let nextSeq: number | undefined;
    let nextTextOffset: number | undefined;
    const offset = Math.max(0, Number(offsetValue) || 0);
    for (const row of rows) {
      const start = messages.length === 0 ? offset : 0;
      const original = String(row.body);
      const body = original.slice(start);
      if (budget <= 0) { nextSeq = Number(row.seq); break; }
      const text = body.slice(0, budget);
      budget -= text.length;
      messages.push({ ...row, body: text, truncated: text.length < body.length });
      if (text.length < body.length) {
        nextSeq = Number(row.seq);
        nextTextOffset = start + text.length;
        break;
      }
    }
    return { messages, nextSeq: nextSeq ?? (messages.length ? Number(messages.at(-1)!.seq) + 1 : undefined), nextTextOffset };
  }
}
