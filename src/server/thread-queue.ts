import { randomUUID } from 'node:crypto';
import type { QueuedThreadMessage, ThreadMessageRecord, ThreadQueueSnapshot } from '../shared/types.js';
import type { DuolaWorkDatabase } from './db.js';
import type { ThreadEngine } from './threads.js';
import type { SteerResult } from './drivers/types.js';

export function threadControlError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

export class ThreadQueue {
  private readonly working = new Set<string>();
  private readonly steering = new Set<string>();
  private readonly automatic = new Set<string>();
  private readonly awaitingSteerable = new Set<string>();
  private readonly steerableTurns = new Set<string>();
  private closed = false;

  constructor(private readonly db: DuolaWorkDatabase, private readonly threads: ThreadEngine) {
    // A restart cannot prove an in-flight send or steer failed before reaching the provider.
    db.sqlite.exec(`
      UPDATE v2_threads SET queue_paused_reason = 'restarted' WHERE EXISTS (
        SELECT 1 FROM v2_thread_queue q WHERE q.thread_id = v2_threads.id AND q.status = 'queued'
      );
      UPDATE v2_thread_queue SET status = CASE WHEN EXISTS (
        SELECT 1 FROM v2_thread_messages m WHERE m.thread_id = v2_thread_queue.thread_id
          AND m.client_request_id = 'queue:' || v2_thread_queue.id
      ) THEN 'consumed' ELSE 'uncertain' END WHERE status = 'dispatching';
    `);
  }

  close() {
    this.closed = true;
  }

  snapshot(threadId: string): ThreadQueueSnapshot {
    const row = this.db.sqlite.prepare('SELECT queue_paused_reason FROM v2_threads WHERE id = ?').get(threadId);
    if (!row) throw threadControlError(404, '对话不存在');
    const items = this.db.sqlite.prepare(
      "SELECT id, body, position, receipt_member_id AS receiptMemberId, status FROM v2_thread_queue WHERE thread_id = ? AND status IN ('queued','dispatching','uncertain') ORDER BY position, id"
    ).all(threadId) as unknown as QueuedThreadMessage[];
    return { items, pausedReason: row.queue_paused_reason as string | null };
  }

  private changed(threadId: string) {
    if (!this.closed) this.threads.emit({ type: 'thread.queue_updated', threadId, payload: this.snapshot(threadId) });
  }

  private ready(threadId: string) {
    return !this.closed && !this.working.has(threadId) && !this.steering.has(threadId) &&
      !this.threads.isStopping(threadId) && this.threads.getThread(threadId)?.status === 'active' &&
      !this.threads.activeTurnMessage(threadId) && !this.hasApproval(threadId);
  }

  private hasApproval(threadId: string) {
    return Boolean(this.db.sqlite.prepare("SELECT 1 FROM v2_pending_approvals WHERE thread_id = ? AND status = 'pending' LIMIT 1").get(threadId));
  }

  enqueue(threadId: string, input: { body?: unknown; receiptMemberId?: unknown; clientRequestId?: unknown; autoDeliver?: unknown }) {
    const { items } = this.snapshot(threadId);
    if (this.threads.getThread(threadId)?.status !== 'active') throw threadControlError(409, '对话已归档');
    const key = typeof input.clientRequestId === 'string' ? input.clientRequestId.trim().slice(0, 160) || null : null;
    const existing = key && this.db.sqlite.prepare('SELECT id FROM v2_thread_queue WHERE thread_id = ? AND client_request_id = ?').get(threadId, key);
    if (existing) return String(existing.id);
    const body = this.text(input.body);
    if (items.length >= 100) throw threadControlError(409, '待发队列已满');
    const recipient = typeof input.receiptMemberId === 'string' ? input.receiptMemberId : null;
    if (recipient && !this.db.getMember(recipient)) throw threadControlError(400, '成员不存在');
    const id = 'queue_' + randomUUID();
    const now = new Date().toISOString();
    this.db.sqlite.prepare(`
      INSERT INTO v2_thread_queue (id, thread_id, position, body, receipt_member_id, client_request_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, threadId, (items.at(-1)?.position ?? 0) + 1, body, recipient, key, now, now);
    this.changed(threadId);
    if (input.autoDeliver === true) {
      this.automatic.add(id);
      this.tryAutomatic(threadId);
    }
    this.kick(threadId);
    return id;
  }

  edit(threadId: string, id: string, patch: { body?: unknown; beforeItemId?: unknown; moveToEnd?: unknown }) {
    const entry = this.item(threadId, id);
    const order = this.snapshot(threadId).items.filter(item => item.id !== id);
    if (patch.beforeItemId !== undefined && patch.beforeItemId !== id) {
      const index = order.findIndex(item => item.id === patch.beforeItemId);
      if (index < 0) throw threadControlError(409, '待移动到的消息已变化');
      order.splice(index, 0, entry);
    } else if (patch.moveToEnd === true) order.push(entry);
    else order.splice(this.snapshot(threadId).items.findIndex(item => item.id === id), 0, entry);
    this.db.inTransaction(() => {
      this.db.sqlite.prepare('UPDATE v2_thread_queue SET body = ?, updated_at = ? WHERE id = ?')
        .run(patch.body === undefined ? entry.body : this.text(patch.body), new Date().toISOString(), id);
      const move = this.db.sqlite.prepare('UPDATE v2_thread_queue SET position = ? WHERE id = ?');
      order.forEach((item, index) => move.run(index + 1, item.id));
    });
    this.changed(threadId);
  }

  remove(threadId: string, id: string) {
    this.item(threadId, id, ['queued', 'uncertain']);
    this.status(id, 'canceled');
    if (!this.snapshot(threadId).items.some(item => item.status === 'queued')) this.setPause(threadId, null);
    this.changed(threadId);
  }

  retry(threadId: string, id: string) {
    this.item(threadId, id, ['uncertain']);
    this.status(id, 'queued');
    this.setPause(threadId, null);
    this.changed(threadId);
    if (this.threads.activeTurnMessage(threadId)) {
      this.automatic.add(id);
      this.tryAutomatic(threadId);
    }
    this.kick(threadId);
  }

  resume(threadId: string) {
    this.snapshot(threadId);
    this.setPause(threadId, null);
    this.kick(threadId);
  }

  pause(threadId: string, reason: string) {
    if (!this.closed && this.snapshot(threadId).items.length) this.setPause(threadId, reason);
  }

  settled(message: ThreadMessageRecord) {
    if (message.authorKind === 'agent' && message.turnStatus === 'running') {
      this.tryAutomatic(message.threadId);
      return;
    }
    if (this.closed || message.authorKind !== 'agent' || !['completed', 'failed', 'canceled'].includes(message.turnStatus)) return;
    this.steerableTurns.delete(message.id);
    const { items } = this.snapshot(message.threadId);
    const hasQueued = items.some(item => item.status === 'queued');
    if (!hasQueued && !this.working.has(message.threadId)) return;
    if (message.turnStatus !== 'completed') {
      if (hasQueued) this.setPause(message.threadId, message.turnStatus);
    }
    else this.kick(message.threadId);
  }

  onTurnSteerable(threadId: string) {
    if (this.closed) return;
    const active = this.threads.activeTurnMessage(threadId);
    if (active) this.steerableTurns.add(active.id);
    if (!this.awaitingSteerable.size) return;
    let moved = false;
    for (const item of this.snapshot(threadId).items) {
      if (item.status === 'queued' && this.awaitingSteerable.delete(item.id)) {
        this.automatic.add(item.id);
        moved = true;
      }
    }
    if (moved) this.tryAutomatic(threadId);
  }

  async steer(threadId: string, id: string, stopAndSend: boolean, isAuto = false) {
    const entry = this.item(threadId, id);
    if (this.steering.has(threadId) || this.threads.isStopping(threadId)) throw threadControlError(409, '当前对话正在处理插话或停止');
    if (this.working.has(threadId) && !this.threads.activeTurnMessage(threadId)) throw threadControlError(409, '待发消息正在启动');
    if (this.hasApproval(threadId)) throw threadControlError(409, '请先处理当前确认卡片');
    const active = this.threads.activeTurnMessage(threadId);
    if (!active) {
      this.promote(threadId, id);
      this.resume(threadId);
      return 'queued';
    }
    const alreadySteerable = this.steerableTurns.has(active.id);
    this.steering.add(threadId);
    this.status(id, 'dispatching');
    this.changed(threadId);
    let result: SteerResult = 'stop_and_send';
    try {
      if (stopAndSend) {
        result = await this.threads.stopForWorkMate(threadId, active.id, true) ? 'queued' : 'stop_unconfirmed';
      } else if (!entry.receiptMemberId || entry.receiptMemberId === active.authorId) {
        result = await this.threads.steerActiveTurn(active, entry.body, id);
      }
    } catch (error) {
      result = 'delivery_unconfirmed';
      console.warn('Message delivery confirmation failed', { threadId, queueId: id, error: (error as Error).message });
    } finally {
      this.steering.delete(threadId);
      this.status(id, result === 'steered' ? 'consumed' : result === 'delivery_unconfirmed' ? 'uncertain' : 'queued');
      this.db.setSetting('queue.delivery:' + id, { result, updatedAt: new Date().toISOString(), messageId: active.id });
      if (result === 'queued' || result === 'stop_unconfirmed') this.promote(threadId, id);
      if (result === 'delivery_unconfirmed') { this.changed(threadId); this.kick(threadId); }
      else if (result === 'stop_unconfirmed') this.setPause(threadId, 'stop_unconfirmed');
      else if (result === 'queued' && stopAndSend) this.resume(threadId);
      else {
        if (result === 'queued' && !stopAndSend && isAuto && this.threads.activeTurnMessage(threadId)?.id === active.id) {
          if (!alreadySteerable && this.steerableTurns.has(active.id)) this.automatic.add(id);
          else if (!this.steerableTurns.has(active.id)) this.awaitingSteerable.add(id);
        }
        this.changed(threadId);
        this.kick(threadId);
      }
    }
    return result;
  }

  private tryAutomatic(threadId: string) {
    queueMicrotask(() => {
      if (this.closed || this.steering.has(threadId) || this.hasApproval(threadId) || this.threads.isStopping(threadId)) return;
      const { items, pausedReason } = this.snapshot(threadId);
      const next = items.find(item=>item.status==='queued');
      if (!next || next.status !== 'queued' || pausedReason || !this.automatic.has(next.id) || !this.threads.activeTurnMessage(threadId)) return;
      this.automatic.delete(next.id);
      void this.steer(threadId, next.id, false, true).then(() => this.tryAutomatic(threadId));
    });
  }

  private text(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256_000) throw threadControlError(400, '请输入有效的消息内容');
    return value.trim();
  }

  private item(threadId: string, id: string, allowed: Array<'queued' | 'uncertain'> = ['queued']) {
    const entry = this.snapshot(threadId).items.find(item => item.id === id);
    if (entry && (entry.status === 'queued' || entry.status === 'uncertain') && allowed.includes(entry.status)) return entry;
    if (entry?.status === 'dispatching') throw threadControlError(409, '消息正在送达，无法撤回');
    if (entry) throw threadControlError(409, '当前消息等待确认，请重发或清除');
    if (this.db.sqlite.prepare('SELECT 1 FROM v2_thread_queue WHERE thread_id = ? AND id = ?').get(threadId, id)) {
      throw threadControlError(409, '消息已发出或已取消');
    }
    throw threadControlError(404, '待发消息不存在');
  }

  private status(id: string, status: 'queued' | 'dispatching' | 'consumed' | 'canceled' | 'uncertain') {
    if (status !== 'queued') {
      this.automatic.delete(id);
      this.awaitingSteerable.delete(id);
    }
    this.db.sqlite.prepare('UPDATE v2_thread_queue SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
  }

  private promote(threadId: string, id: string) {
    const first = this.snapshot(threadId).items[0];
    if (first && first.id !== id) this.edit(threadId, id, { beforeItemId: first.id });
  }

  private setPause(threadId: string, reason: string | null) {
    const updated = this.db.sqlite.prepare('UPDATE v2_threads SET queue_paused_reason = ? WHERE id = ? AND queue_paused_reason IS NOT ?')
      .run(reason, threadId, reason);
    if (updated.changes) this.changed(threadId);
  }

  private kick(threadId: string) {
    queueMicrotask(() => {
      if (!this.ready(threadId)) return;
      const { items, pausedReason } = this.snapshot(threadId);
      const next = items.find(item=>item.status==='queued');
      if (!next || next.status !== 'queued' || pausedReason) return;
      this.working.add(threadId);
      this.status(next.id, 'dispatching');
      this.changed(threadId);
      const key = 'queue:' + next.id;
      void this.threads.sendUserMessage({ threadId, body: next.body, receiptMemberId: next.receiptMemberId ?? undefined, idempotencyKey: key })
        .catch(() => { if (!this.closed) this.setPause(threadId, 'failed'); })
        .finally(() => {
          if (this.closed) return;
          this.status(next.id, this.threads.getRequestMessage(threadId, key) ? 'consumed' : 'queued');
          this.working.delete(threadId);
          this.changed(threadId);
          this.kick(threadId);
        });
    });
  }
}
