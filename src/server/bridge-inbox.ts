import type { DuolaWorkDatabase } from './db.js';
import { createHash } from 'node:crypto';
import type { DriverRegistry } from './drivers/registry.js';
import { redactSecrets } from './drivers/types.js';

interface Inbox {
  threadId: string;
  memberId: string;
  channelId: string;
  enabled: boolean;
  since: string;
  afterNumber: number;
  lastCheckedAt?: string;
  lastDeliveredAt?: string;
  lastError?: string | null;
}
const prefix = 'bridge-inbox:';
interface InboxThreadSink {
  getThread(id: string): {status: string} | null;
  getMessage?(id: string): unknown;
  emit?(event: {type: string; threadId: string; payload?: any}): void;
}

/** Native routines may publish after the requesting chat turn has already settled. */
export class BridgeInbox {
  private running = false;
  private stopped = false;
  constructor(private db: DuolaWorkDatabase, private threads: InboxThreadSink, private registry: Pick<DriverRegistry, 'getDriver'>) {}

  private append(inbox: Inbox, nativeId: string, body: string): boolean {
    const id = 'msg_bridge_' + createHash('sha256').update(inbox.threadId + '\0' + inbox.channelId + ':' + nativeId)
      .digest('hex').slice(0,32);
    const inserted = this.db.inTransaction(() => {
      if (this.db.sqlite.prepare('SELECT 1 FROM v2_thread_messages WHERE id=?').get(id)) return false;
      const row = this.db.sqlite.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM v2_thread_messages WHERE thread_id=?')
        .get(inbox.threadId) as {seq: number};
      const now = new Date().toISOString();
      this.db.sqlite.prepare(`INSERT INTO v2_thread_messages
        (id,thread_id,seq,author_kind,author_id,body,artifact_refs_json,turn_status,created_at,updated_at)
        VALUES (?,?,?,'agent',?,?,'[]','completed',?,?)`).run(id,inbox.threadId,row.seq,inbox.memberId,body,now,now);
      this.db.sqlite.prepare('UPDATE v2_threads SET updated_at=? WHERE id=?').run(now,inbox.threadId);
      return true;
    });
    if (inserted) this.threads.emit?.({type:'thread.message',threadId:inbox.threadId,payload:this.threads.getMessage?.(id)});
    return inserted;
  }

  private key(threadId: string, memberId: string) { return prefix + threadId + ':' + memberId; }
  public stop() { this.stopped = true; }
  public list(threadId?: string): Inbox[] {
    return (this.db.sqlite.prepare('SELECT value_json FROM v2_settings WHERE key LIKE ?').all(prefix + '%') as any[])
      .map(row => JSON.parse(row.value_json) as Inbox).filter(inbox => !threadId || inbox.threadId === threadId);
  }

  public configure(threadId: string, input: {memberId: string; channelId: string; enabled: boolean; since?: string}): Inbox {
    if (!this.threads.getThread(threadId)) throw new Error('对话不存在');
    const member = this.db.getMember(input.memberId);
    if (member?.driverKind !== 'remote-bridge' || member.config.remoteMode !== 'hub-channel') {
      throw new Error('此成员不支持原生群回传');
    }
    // The owner cannot accidentally attach an unrelated native channel to this thread.
    const bound = this.db.sqlite.prepare(`SELECT 1 FROM v2_member_workspace_sessions
      WHERE thread_id=? AND member_id=? AND json_extract(bridge_meta_json,'$.bridgeChannelId')=?`)
      .get(threadId, input.memberId, input.channelId);
    if (!bound) throw new Error('原生群不属于此对话与成员的已有绑定');
    const old = this.db.getSetting<Inbox | null>(this.key(threadId, input.memberId), null);
    if (input.since !== undefined && !Number.isFinite(Date.parse(input.since))) throw new Error('回传起始时间无效');
    const since = input.since === undefined ? old?.since ?? new Date().toISOString() : new Date(input.since).toISOString();
    const sameCursor = old?.channelId === input.channelId && since === old.since;
    const next: Inbox = {threadId, memberId: input.memberId, channelId: input.channelId,
      enabled: input.enabled, since, afterNumber: sameCursor ? old.afterNumber : 0,
      lastDeliveredAt: old?.lastDeliveredAt, lastError: null};
    this.db.setSetting(this.key(threadId, input.memberId), next);
    return next;
  }

  public async tick(): Promise<number> {
    if (this.running || this.stopped) return 0;
    this.running = true;
    let delivered = 0;
    try {
      for (const inbox of this.list().filter(row => row.enabled)) {
        const key = this.key(inbox.threadId, inbox.memberId);
        const member = this.db.getMember(inbox.memberId);
        if (!member || this.threads.getThread(inbox.threadId)?.status !== 'active') continue;
        const driver = this.registry.getDriver(member.driverKind) as any;
        if (typeof driver.readChannelInbox !== 'function') continue;
        try {
          const messages: any[] = [];
          let before: number | undefined;
          let complete = false;
          // Read backwards until the durable cursor; never advance across an unread page.
          for (let page = 0; page < 20; page++) {
            const result = await driver.readChannelInbox(member, inbox.channelId, before);
            if (this.stopped) return delivered;
            if (result.channel?.id !== inbox.channelId) throw new Error('原生群回传范围不符');
            const rows = Array.isArray(result.messages) ? result.messages : [];
            messages.push(...rows.filter((m: any) => Number(m.number) > inbox.afterNumber));
            if (!result.before || rows.some((m: any) => Number(m.number) <= inbox.afterNumber)) { complete = true; break; }
            if (before !== undefined && result.before >= before) throw new Error('原生群分页未前进');
            before = result.before;
          }
          if (!complete) throw new Error('原生群回传分页超限，游标未推进');
          const active = this.db.getSetting<Inbox | null>(key, null);
          if (!active?.enabled || active.channelId !== inbox.channelId || active.since !== inbox.since ||
              this.threads.getThread(inbox.threadId)?.status !== 'active') continue;
          const unique = [...new Map(messages.map(m => [m.id, m])).values()]
            .sort((a, b) => Number(a.number) - Number(b.number));
          for (const message of unique) {
            const body = String(message.body ?? '').trim();
            if (message.authorId === member.id && message.scopeId === inbox.channelId &&
                message.type === 'message' && message.purpose === 'result' && !message.hidden &&
                !message.usageTurnId && body && Date.parse(message.createdAt) >= Date.parse(inbox.since)) {
              // Only explicit replies to this thread's own settled dispatches are accepted.
              const parent = this.db.sqlite.prepare(`SELECT status,response_text FROM v2_dispatch_attempts
                WHERE thread_id=? AND member_id=? AND target_kind='thread_message'
                  AND json_extract(bridge_meta_json,'$.bridgeChannelId')=?
                  AND json_extract(bridge_meta_json,'$.bridgeMessageId')=? LIMIT 1`)
                .get(inbox.threadId, member.id, inbox.channelId, String(message.replyTo ?? '')) as any;
              const alreadyDelivered = this.db.sqlite.prepare(`SELECT 1 FROM v2_thread_messages
                WHERE thread_id=? AND author_kind='agent' AND author_id=? AND body=? LIMIT 1`)
                .get(inbox.threadId, member.id, body);
              if (parent && !['pending','prepared','queued','dispatched','running','reconciling'].includes(parent.status) &&
                  String(parent.response_text ?? '').trim() !== body && !alreadyDelivered) {
                if (this.append(inbox, message.id, body)) {
                  inbox.lastDeliveredAt = new Date().toISOString();
                  delivered++;
                }
              }
            }
            inbox.afterNumber = Math.max(inbox.afterNumber, Number(message.number) || 0);
            this.db.setSetting(key, inbox);
          }
          inbox.lastCheckedAt = new Date().toISOString();
          inbox.lastError = null;
        } catch (error) {
          if (this.stopped) return delivered;
          inbox.lastCheckedAt = new Date().toISOString();
          inbox.lastError = redactSecrets((error as Error).message);
        }
        // A disabled or reconfigured subscription must not be re-enabled by a slow in-flight read.
        const current = this.db.getSetting<Inbox | null>(key, null);
        if (current?.channelId === inbox.channelId && current.since === inbox.since && current.enabled) {
          this.db.setSetting(key, inbox);
        }
      }
    } finally { this.running = false; }
    return delivered;
  }
}
