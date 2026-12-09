import type { ThreadMessageRecord } from './types.js';

/** Keep audit order intact; display a continuing reply after all of its steered inputs. */
export function withReplyOrder<T extends Pick<ThreadMessageRecord, 'id' | 'threadId' | 'seq' | 'authorKind' | 'replyMessageId' | 'displayOrder'>>(messages: readonly T[]): Array<T & { displayOrder?: number }> {
  const byId = new Map(messages.map(message => [message.id, message]));
  const order = new Map<string, number>();
  for (const message of messages) {
    const reply = message.replyMessageId && byId.get(message.replyMessageId);
    if (message.authorKind !== 'user' || !reply || reply.authorKind !== 'agent' || reply.threadId !== message.threadId || reply.seq >= message.seq) continue;
    order.set(reply.id, Math.max(order.get(reply.id) ?? reply.seq, message.seq + 0.5));
  }
  return messages.map(message => order.has(message.id) ? { ...message, displayOrder: order.get(message.id) } : message);
}
