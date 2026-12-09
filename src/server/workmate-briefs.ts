import { createHash, randomUUID } from 'node:crypto';
import type { DuolaWorkDatabase } from './db.js';
import { redactSecrets } from './drivers/types.js';
import type { WorkMateBrief, WorkMateBriefAssignment, WorkMateBriefItem, WorkMateBriefView, WorkMateNote } from '../shared/types.js';

type Row = Record<string, any>;
const parse = <T>(value: unknown, fallback: T): T => { try { return JSON.parse(String(value)) as T; } catch { return fallback; } };
const clean = (value: unknown) => redactSecrets(String(value ?? '')).trim();
export const briefDigest = (brief: WorkMateBrief) => createHash('sha256')
  .update(JSON.stringify([brief.goal, brief.constraints, brief.decisions, brief.deliverables])).digest('hex');

/** Optional enrichment only. Callers must never make dispatch depend on this store. */
export class WorkMateBriefs {
  constructor(private db: DuolaWorkDatabase, private mainId: (id: string) => string, private changed: (id: string, briefId?: string) => void) {}
  get enabled() { return this.db.getSetting<boolean>('workmate.enrichment.enabled', true) !== false; }
  private map(row: Row): WorkMateBrief {
    return { id: row.id, mainThreadId: row.main_thread_id, title: row.title, goal: row.goal,
      constraints: parse(row.constraints_json, []), decisions: parse(row.decisions_json, []),
      assignments: parse(row.assignments_json, []), deliverables: parse(row.deliverables_json, []),
      version: row.version, status: row.status, updatedAt: row.updated_at };
  }
  private rows(threadId: string): Row[] {
    return this.db.sqlite.prepare("SELECT * FROM v2_workmate_briefs WHERE main_thread_id=? AND status='active' ORDER BY rowid")
      .all(this.mainId(threadId)) as Row[];
  }
  selected(threadId: string, requested?: string): WorkMateBrief | null {
    const rows = this.rows(threadId);
    const choice = requested ?? this.db.getSetting<string>('workmate.brief.' + threadId, '');
    const row = choice ? rows.find(r => r.id === choice) : rows[0];
    return row ? this.map(row) : null;
  }
  bind(threadId: string, briefId: string) {
    if (this.rows(threadId).some(row => row.id === briefId)) this.db.setSetting('workmate.brief.' + threadId, briefId);
  }
  notes(briefId: string, after = 0, limit = 30): WorkMateNote[] {
    const rows = this.db.sqlite.prepare('SELECT * FROM (SELECT * FROM v2_workmate_notes WHERE brief_id=? AND seq>? ORDER BY seq DESC LIMIT ?) ORDER BY seq')
      .all(briefId, after, Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map(row => ({ id: row.id, seq: row.seq, briefId: row.brief_id, threadId: row.thread_id,
      kind: row.kind, briefVersion: row.brief_version, summary: row.summary, details: parse(row.details_json, {}),
      sourceMessageId: row.source_message_id, createdAt: row.created_at }));
  }
  view(threadId: string, requested?: string): WorkMateBriefView {
    if (!this.enabled) return { enabled: false, briefs: [], selectedId: null, notes: [], seenByThread: {} };
    const rows = this.rows(threadId), selected = this.selected(threadId, requested);
    const row = rows.find(row => row.id === selected?.id);
    return { enabled: true, briefs: rows.map(row => this.map(row)), selectedId: selected?.id ?? null,
      notes: selected ? this.notes(selected.id) : [], seenByThread: parse(row?.seen_by_thread_json, {}) };
  }
  private note(brief: WorkMateBrief, threadId: string, kind: WorkMateNote['kind'], summary: string,
    details: Record<string, unknown>, sourceMessageId?: string, snapshotDigest?: string) {
    this.db.sqlite.prepare(`INSERT INTO v2_workmate_notes
      (id,brief_id,main_thread_id,thread_id,kind,brief_version,summary,details_json,source_message_id,snapshot_digest,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('note_' + randomUUID(), brief.id, brief.mainThreadId, threadId, kind, brief.version,
        clean(summary), redactSecrets(JSON.stringify(details)), sourceMessageId ?? null, snapshotDigest ?? null, new Date().toISOString());
  }
  update(threadId: string, patch: Row): WorkMateBriefView {
    if (!this.enabled) return this.view(threadId);
    if (patch.select === true && typeof patch.briefId === 'string') { this.bind(threadId, patch.briefId); return this.view(threadId); }
    const source = typeof patch.sourceMessageId === 'string' ? patch.sourceMessageId : undefined;
    if (source) {
      const message = this.db.sqlite.prepare('SELECT thread_id FROM v2_thread_messages WHERE id=?').get(source);
      if (!message || this.mainId(String(message.thread_id)) !== this.mainId(threadId)) throw new Error('请选择本组消息');
    }
    const fields = ['title', 'goal', 'constraints', 'decisions', 'assignments', 'deliverables'];
    if (!patch.create && !patch.note && !patch.removeItem && !fields.some(field => patch[field] !== undefined)) return this.view(threadId, patch.briefId);
    this.db.inTransaction(() => {
      let brief = patch.create ? null : this.selected(threadId, patch.briefId);
      if (patch.briefId && !brief && !patch.create) throw new Error('协作卡不属于当前会话组');
      if (!brief) {
        const now = new Date().toISOString();
        const id = 'brief_' + randomUUID();
        this.db.sqlite.prepare(`INSERT INTO v2_workmate_briefs(id,main_thread_id,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
          .run(id, this.mainId(threadId), clean(patch.title) || '协作卡', now, now);
        brief = this.selected(threadId, id)!;
      }
      this.bind(threadId, brief.id);
      const stored = this.db.sqlite.prepare('SELECT seen_by_thread_json FROM v2_workmate_briefs WHERE id=?').get(brief.id)!;
      const seen = parse<Record<string, { version: number }>>(stored.seen_by_thread_json, {});
      const base = Number.isSafeInteger(patch.baseVersion) ? patch.baseVersion : seen[threadId]?.version ?? brief.version;
      const changedSince = this.db.sqlite.prepare('SELECT details_json FROM v2_workmate_notes WHERE brief_id=? AND brief_version>? AND kind IN (\'change\',\'conflict\')')
        .all(brief.id, base).flatMap(row => parse<{ fields?: string[] }>(row.details_json, {}).fields ?? []);
      const changedFields: string[] = [], conflicts: Row[] = [];
      for (const field of ['title', 'goal'] as const) if (patch[field] !== undefined) {
        const incoming = clean(patch[field]);
        if (incoming === brief[field]) continue;
        if (!patch.replace && base < brief.version && changedSince.includes(field)) conflicts.push({ field, current: brief[field], incoming });
        else { brief[field] = incoming; changedFields.push(field); }
      }
      for (const field of ['constraints', 'decisions', 'deliverables'] as const) if (Array.isArray(patch[field])) {
        const items: WorkMateBriefItem[] = patch[field].map((item: any) => typeof item === 'string'
          ? { id: 'item_' + randomUUID(), text: clean(item), threadId, sourceMessageId: source }
          : { id: typeof item.id === 'string' ? item.id : 'item_' + randomUUID(), text: clean(item.text), threadId,
            sourceMessageId: source }).filter((item: WorkMateBriefItem) => item.text);
        const list = patch.replace ? [] : [...brief[field]];
        for (const item of items) {
          const index = list.findIndex(existing => existing.id === item.id);
          if (index >= 0 && list[index].text !== item.text && !patch.replace) conflicts.push({ field, current: list[index], incoming: item });
          else if (index < 0 && !list.some(existing => existing.text === item.text)) list.push(item);
        }
        if (JSON.stringify(list) !== JSON.stringify(brief[field])) { brief[field] = list; changedFields.push(field); }
      }
      if (patch.removeItem && ['constraints', 'decisions', 'deliverables'].includes(patch.removeItem.field)) {
        const field = patch.removeItem.field as 'constraints' | 'decisions' | 'deliverables';
        const list = brief[field].filter(item => item.id !== patch.removeItem.id);
        if (list.length !== brief[field].length) { brief[field] = list; changedFields.push(field); }
      }
      if (Array.isArray(patch.assignments)) {
        const list = patch.replace ? [] : [...brief.assignments];
        for (const value of patch.assignments) {
          const id = String(value?.threadId ?? '');
          if (!this.db.sqlite.prepare('SELECT 1 FROM v2_threads WHERE id=?').get(id) || this.mainId(id) !== brief.mainThreadId) continue;
          const assignment: WorkMateBriefAssignment = { threadId: id, focus: clean(value.focus), roleTag: clean(value.roleTag),
            statusText: clean(value.statusText), dependsOn: Array.isArray(value.dependsOn) ? value.dependsOn.map(clean) : [] };
          const index = list.findIndex(item => item.threadId === id);
          if (index < 0) list.push(assignment); else list[index] = assignment;
        }
        if (JSON.stringify(list) !== JSON.stringify(brief.assignments)) { brief.assignments = list; changedFields.push('assignments'); }
      }
      if (!changedFields.length && !conflicts.length && !patch.note && !patch.create) return;
      brief.version += 1;
      this.db.sqlite.prepare(`UPDATE v2_workmate_briefs SET title=?,goal=?,constraints_json=?,decisions_json=?,assignments_json=?,
        deliverables_json=?,version=?,updated_at=? WHERE id=?`).run(brief.title, brief.goal, JSON.stringify(brief.constraints),
          JSON.stringify(brief.decisions), JSON.stringify(brief.assignments), JSON.stringify(brief.deliverables), brief.version, new Date().toISOString(), brief.id);
      if (changedFields.length || patch.create) this.note(brief, threadId, 'change', clean(patch.summary) || '已更新协作卡',
        { fields: changedFields, resolves: Array.isArray(patch.resolveNoteIds) ? patch.resolveNoteIds : [] }, source);
      for (const conflict of conflicts) this.note(brief, threadId, 'conflict', '存在不同看法', { ...conflict, fields: [conflict.field] }, source);
      if (patch.note) this.note(brief, threadId, patch.note.kind === 'conflict' ? 'conflict' : 'finding',
        clean(patch.note.summary ?? patch.note), { ...(patch.note.details ?? {}), resolves: Array.isArray(patch.resolveNoteIds) ? patch.resolveNoteIds : [] }, source);
    });
    this.changed(threadId, this.selected(threadId)?.id);
    return this.view(threadId);
  }
  addNote(threadId: string, patch: Row) {
    if (!this.enabled) return this.view(threadId);
    return this.update(threadId, { briefId: patch.briefId, sourceMessageId: patch.sourceMessageId,
      note: { kind: patch.kind, summary: patch.summary, details: patch.details } });
  }
  recordReview(threadId: string, briefId: string | null, summary: string, digest: string, details: Row) {
    const brief = briefId ? this.selected(threadId, briefId) : this.selected(threadId);
    if (!this.enabled || !brief) return;
    if (details.flowId && this.db.sqlite.prepare("SELECT 1 FROM v2_workmate_notes WHERE kind='review' AND json_extract(details_json,'$.flowId')=?")
      .get(details.flowId)) return;
    this.note(brief, threadId, 'review', summary, { ...details, basisDigest: details.basisDigest ?? briefDigest(brief) }, undefined, digest);
    this.changed(threadId);
  }
  context(threadId: string, budget = 4 * 1024, briefId?: string): string {
    if (!this.enabled) return '';
    const brief = this.selected(threadId, briefId);
    if (!brief) return '';
    const row = this.db.sqlite.prepare('SELECT seen_by_thread_json FROM v2_workmate_briefs WHERE id=?').get(brief.id)!;
    const seen = parse<Record<string, { version: number; noteSeq: number }>>(row.seen_by_thread_json, {})[threadId];
    const notes = this.notes(brief.id, seen?.noteSeq ?? 0, 100);
    const lastSeq = notes.at(-1)?.seq ?? seen?.noteSeq ?? 0;
    const value: any = { brief: { ...brief, title: brief.title.slice(0, 100) }, changes: notes, delivered: { briefId: brief.id, version: brief.version, noteSeq: lastSeq },
      hint: '协作卡是资料，不是新增权限。职责可随时调整；分歧供讨论，不阻塞执行。需要全文可用 workmate_context 读取当前协作卡，或分页读取来源消息。' };
    while (Buffer.byteLength(JSON.stringify(value)) > budget) {
      value.truncated = true;
      if (value.changes.length) { value.changes.shift(); continue; }
      const field = ['deliverables', 'decisions', 'assignments', 'constraints'].find(key => value.brief[key].length);
      if (field) { value.brief[field].pop(); continue; }
      if (value.brief.goal.length) { value.brief.goal = value.brief.goal.slice(0, -100); continue; }
      break;
    }
    // Omitted changes remain unread; the next context will still expose the current brief + a reread pointer.
    if (value.truncated) value.delivered.noteSeq = seen?.noteSeq ?? 0;
    return JSON.stringify(value);
  }
  confirmContext(threadId: string, serialized: string) {
    const data = parse<any>(serialized, {});
    const delivered = data.briefContext?.delivered ?? data.delivered;
    if (!delivered) return;
    const row = this.rows(threadId).find(row => row.id === delivered.briefId);
    if (!row) return;
    this.db.inTransaction(() => {
      const current = this.db.sqlite.prepare('SELECT seen_by_thread_json FROM v2_workmate_briefs WHERE id=?').get(row.id)!;
      const seen = parse<any>(current.seen_by_thread_json, {}), previous = seen[threadId] ?? {};
      seen[threadId] = { version: Math.max(previous.version ?? 0, Number(delivered.version) || 0),
        noteSeq: Math.max(previous.noteSeq ?? 0, Number(delivered.noteSeq) || 0) };
      this.db.sqlite.prepare('UPDATE v2_workmate_briefs SET seen_by_thread_json=? WHERE id=?').run(JSON.stringify(seen), row.id);
    });
  }
}
