import { randomUUID } from 'node:crypto';
import type { TurnApproval, TurnApprovalRequest } from '../shared/types.js';
import type { DuolaWorkDatabase } from './db.js';
import { redactSecrets } from './drivers/types.js';
import { threadControlError } from './thread-queue.js';

type ApprovalContext = { threadId: string; attemptId: string; messageId: string };
type Pending = { resolve: (value: string | null) => void; timer: NodeJS.Timeout };

export class TurnApprovals {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly db: DuolaWorkDatabase,
    private readonly publish: (type: string, approval: TurnApproval) => void,
    private readonly timeoutMs = 10 * 60_000) {
    const now = new Date().toISOString();
    db.inTransaction(() => {
      db.sqlite.prepare(`
        UPDATE v2_thread_messages SET turn_status = 'canceled', body = '执行期间服务重启，待确认操作已取消', updated_at = ?
        WHERE turn_status IN ('running','queued') AND id IN (
          SELECT message_id FROM v2_pending_approvals WHERE status = 'pending'
        )
      `).run(now);
      db.sqlite.prepare(`
        UPDATE v2_dispatch_attempts SET status = 'failed', slot_held = 0, settled_at = ?, error_message = 'APPROVAL_EXPIRED_ON_RESTART'
        WHERE status IN ('prepared','dispatched','running','reconciling') AND id IN (
          SELECT attempt_id FROM v2_pending_approvals WHERE status = 'pending'
        )
      `).run(now);
      db.sqlite.prepare("UPDATE v2_pending_approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending'").run(now);
    });
  }

  list(threadId?: string) {
    const rows = threadId
      ? this.db.sqlite.prepare("SELECT * FROM v2_pending_approvals WHERE status = 'pending' AND thread_id = ? ORDER BY created_at").all(threadId)
      : this.db.sqlite.prepare("SELECT * FROM v2_pending_approvals WHERE status = 'pending' ORDER BY created_at").all();
    return rows.map(mapApproval);
  }

  request(context: ApprovalContext, input: TurnApprovalRequest): Promise<string | null> {
    const active = this.db.sqlite.prepare(`
      SELECT 1 FROM v2_thread_messages WHERE id = ? AND thread_id = ? AND attempt_id = ? AND turn_status = 'running'
    `).get(context.messageId, context.threadId, context.attemptId);
    if (!active) return Promise.resolve(null);
    const id = 'approval_' + randomUUID();
    const options = input.kind === 'secret' ? [] : input.options.slice(0, 12).map(option => ({
      id: option.id, label: redactSecrets(option.label, 150), allow: option.allow === true
    }));
    this.db.sqlite.prepare(`
      INSERT INTO v2_pending_approvals(id, thread_id, attempt_id, message_id, kind, title, summary, detail_json, options_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, context.threadId, context.attemptId, context.messageId, input.kind,
      redactSecrets(input.title, 150), redactSecrets(input.summary, 1000),
      input.detail ? JSON.stringify(redactSecrets(input.detail, 8000)) : null, JSON.stringify(options), new Date().toISOString());
    return new Promise(resolve => {
      const timer = setTimeout(() => this.finish(id, 'expired'), this.timeoutMs).unref();
      this.pending.set(id, { resolve, timer });
      this.publish('approval.created', this.get(id)!);
    });
  }

  respond(id: string, optionId: unknown) {
    const approval = this.requirePending(id);
    if (approval.kind === 'secret' && optionId !== 'cancel') throw threadControlError(400, '请使用私密输入接口');
    const option = approval.options.find(item => item.id === optionId);
    if (optionId !== 'cancel' && !option) throw threadControlError(400, '无效的确认选项');
    return this.finish(id, option ? (option.allow ? 'approved' : 'denied') : 'canceled', option?.id);
  }

  submitSecret(id: string, value: unknown) {
    const approval = this.requirePending(id);
    if (approval.kind !== 'secret' || typeof value !== 'string' || value.length === 0 || value.length > 8192 ||
        value.includes('\0')) throw threadControlError(400, '请输入有效的私密值');
    return this.finish(id, 'approved', undefined, value);
  }

  cancelAttempt(attemptId: string) {
    for (const { id } of this.db.sqlite.prepare("SELECT id FROM v2_pending_approvals WHERE attempt_id = ? AND status = 'pending'").all(attemptId)) {
      this.finish(String(id), 'canceled');
    }
  }

  close() {
    for (const id of this.pending.keys()) this.finish(id, 'expired');
  }

  private get(id: string) {
    const row = this.db.sqlite.prepare('SELECT * FROM v2_pending_approvals WHERE id = ?').get(id);
    return row && mapApproval(row);
  }

  private requirePending(id: string) {
    const approval = this.get(id);
    if (!approval) throw threadControlError(404, '确认请求不存在');
    if (!this.pending.has(id) || approval.status !== 'pending') throw threadControlError(409, '确认请求已结束');
    return approval;
  }

  private finish(id: string, status: TurnApproval['status'], chosen?: string, value?: string) {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.db.sqlite.prepare("UPDATE v2_pending_approvals SET status = ?, chosen_option = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, chosen ?? null, new Date().toISOString(), id);
    clearTimeout(waiting.timer);
    this.pending.delete(id);
    const approval = this.get(id)!;
    this.publish('approval.resolved', approval);
    waiting.resolve(value ?? chosen ?? null);
    return approval;
  }
}

function mapApproval(row: Record<string, unknown>): TurnApproval {
  return {
    id: String(row.id), threadId: String(row.thread_id), messageId: String(row.message_id),
    kind: row.kind as TurnApproval['kind'], title: String(row.title), summary: String(row.summary),
    detail: row.detail_json ? JSON.parse(String(row.detail_json)) : undefined,
    options: JSON.parse(String(row.options_json)), status: row.status as TurnApproval['status'],
    chosenOption: row.chosen_option ? String(row.chosen_option) : null,
    createdAt: String(row.created_at), resolvedAt: row.resolved_at ? String(row.resolved_at) : null
  };
}
