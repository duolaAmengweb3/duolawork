import { randomUUID } from 'node:crypto';
import type { ThreadTodoRecord, ThreadTodoStatus } from '../shared/types.js';
import type { DuolaWorkDatabase } from './db.js';

type TodoRow = {
  id: string;
  main_thread_id: string;
  title: string;
  status: ThreadTodoStatus;
  source_thread_id: string | null;
  source_message_id: string | null;
  source_label: string | null;
  created_by: 'user' | 'agent';
  position: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
};

function statusError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

function formatMessageTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export class ThreadTodosStore {
  constructor(
    private readonly db: DuolaWorkDatabase,
    private readonly resolveMainThreadId: (threadId: string) => string,
    private readonly onChange?: (mainThreadId: string, todos: ThreadTodoRecord[]) => void
  ) {}

  /** Resolve a UUID or case-insensitive short ID (e.g. T15 / M15) to the family's canonical main thread ID. */
  public resolveFamilyMainId(rawThreadId: string): string {
    const ref = String(rawThreadId || '').trim();
    if (!ref) throw statusError(404, '对话不存在');

    let row = this.db.sqlite.prepare('SELECT id FROM v2_threads WHERE id = ? LIMIT 1').get(ref) as { id: string } | undefined;
    if (!row) {
      const shortRef = ref.replace(/^#+/, '');
      if (shortRef) {
        row = this.db.sqlite.prepare(
          "SELECT id FROM v2_threads WHERE LOWER(short_id) = LOWER(?) AND status = 'active' LIMIT 1"
        ).get(shortRef) as { id: string } | undefined;
      }
    }
    if (!row) throw statusError(404, '对话不存在');
    return this.resolveMainThreadId(row.id);
  }

  public list(threadId: string, opts?: { includeDone?: boolean }): ThreadTodoRecord[] {
    const mainThreadId = this.resolveFamilyMainId(threadId);
    const includeDone = opts?.includeDone !== false;
    const rows = this.db.sqlite.prepare(`
      SELECT id, main_thread_id, title, status, source_thread_id, source_message_id, source_label,
             created_by, position, created_at, updated_at, completed_at
      FROM v2_thread_todos
      WHERE main_thread_id = ? ${includeDone ? '' : "AND status = 'open'"}
      ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, position ASC, created_at DESC
    `).all(mainThreadId) as TodoRow[];
    return rows.map((row) => this.mapRow(row));
  }

  public create(
    threadId: string,
    input: {
      title: string;
      sourceThreadId?: string | null;
      sourceMessageId?: string | null;
      createdBy?: 'user' | 'agent';
    }
  ): ThreadTodoRecord {
    const mainThreadId = this.resolveFamilyMainId(threadId);
    const title = String(input.title || '').trim();
    if (!title || title.length > 500) {
      throw statusError(400, '待办内容需为 1–500 个字符');
    }

    const minPosRow = this.db.sqlite.prepare(
      "SELECT MIN(position) AS min_pos FROM v2_thread_todos WHERE main_thread_id = ? AND status = 'open'"
    ).get(mainThreadId) as { min_pos: number | null } | undefined;
    const position = minPosRow && minPosRow.min_pos !== null ? minPosRow.min_pos - 1 : 0;

    let resolvedSourceThreadId: string | null = input.sourceThreadId ? String(input.sourceThreadId).trim() || null : null;
    const resolvedSourceMessageId: string | null = input.sourceMessageId ? String(input.sourceMessageId).trim() || null : null;
    let sourceLabel: string | null = null;

    if (resolvedSourceMessageId) {
      const msgRow = this.db.sqlite.prepare(
        `SELECT m.id, m.thread_id, m.created_at, t.short_id
         FROM v2_thread_messages m
         JOIN v2_threads t ON t.id = m.thread_id
         WHERE m.id = ? LIMIT 1`
      ).get(resolvedSourceMessageId) as { id: string; thread_id: string; created_at: string; short_id: string | null } | undefined;
      if (msgRow) {
        resolvedSourceThreadId = msgRow.thread_id;
        const hhmm = formatMessageTime(msgRow.created_at);
        const msgMainId = this.resolveMainThreadId(msgRow.thread_id);
        if (msgRow.thread_id !== msgMainId && msgRow.short_id) {
          sourceLabel = hhmm ? `${msgRow.short_id} · ${hhmm}` : msgRow.short_id;
        } else {
          sourceLabel = hhmm || msgRow.short_id || null;
        }
      }
    }

    const now = Date.now();
    const id = 'todo_' + randomUUID();
    const createdBy = input.createdBy === 'agent' ? 'agent' : 'user';
    this.db.sqlite.prepare(`
      INSERT INTO v2_thread_todos (
        id, main_thread_id, title, status, source_thread_id, source_message_id, source_label,
        created_by, position, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      id,
      mainThreadId,
      title,
      resolvedSourceThreadId,
      resolvedSourceMessageId,
      sourceLabel,
      createdBy,
      position,
      now,
      now
    );

    const created = this.getRow(mainThreadId, id)!;
    this.onChange?.(mainThreadId, this.list(mainThreadId, { includeDone: true }));
    return created;
  }

  public update(
    threadId: string,
    todoId: string,
    patch: { title?: string; status?: ThreadTodoStatus }
  ): ThreadTodoRecord | null {
    const mainThreadId = this.resolveFamilyMainId(threadId);
    const existing = this.getRow(mainThreadId, todoId);
    if (!existing) return null;

    let nextTitle = existing.title;
    if (patch.title !== undefined) {
      const cleaned = String(patch.title || '').trim();
      if (!cleaned || cleaned.length > 500) {
        throw statusError(400, '待办内容需为 1–500 个字符');
      }
      nextTitle = cleaned;
    }

    let nextStatus: ThreadTodoStatus = existing.status;
    let nextCompletedAt: number | null = existing.completedAt ?? null;
    const now = Date.now();

    if (patch.status !== undefined) {
      if (patch.status !== 'open' && patch.status !== 'done') {
        throw statusError(400, '无效的待办状态');
      }
      nextStatus = patch.status;
      if (patch.status === 'done' && existing.status !== 'done') {
        nextCompletedAt = now;
      } else if (patch.status === 'open') {
        nextCompletedAt = null;
      }
    }

    this.db.sqlite.prepare(`
      UPDATE v2_thread_todos
      SET title = ?, status = ?, updated_at = ?, completed_at = ?
      WHERE id = ? AND main_thread_id = ?
    `).run(nextTitle, nextStatus, now, nextCompletedAt, todoId, mainThreadId);

    const updated = this.getRow(mainThreadId, todoId);
    this.onChange?.(mainThreadId, this.list(mainThreadId, { includeDone: true }));
    return updated;
  }

  public remove(threadId: string, todoId: string): boolean {
    const mainThreadId = this.resolveFamilyMainId(threadId);
    const result = this.db.sqlite.prepare(
      'DELETE FROM v2_thread_todos WHERE id = ? AND main_thread_id = ?'
    ).run(todoId, mainThreadId);
    if (result.changes > 0) {
      this.onChange?.(mainThreadId, this.list(mainThreadId, { includeDone: true }));
      return true;
    }
    return false;
  }

  private getRow(mainThreadId: string, todoId: string): ThreadTodoRecord | null {
    const row = this.db.sqlite.prepare(
      'SELECT * FROM v2_thread_todos WHERE id = ? AND main_thread_id = ? LIMIT 1'
    ).get(todoId, mainThreadId) as TodoRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  private mapRow(row: TodoRow): ThreadTodoRecord {
    return {
      id: row.id,
      mainThreadId: row.main_thread_id,
      title: row.title,
      status: row.status,
      sourceThreadId: row.source_thread_id,
      sourceMessageId: row.source_message_id,
      sourceLabel: row.source_label,
      createdBy: row.created_by,
      position: row.position,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at
    };
  }
}
