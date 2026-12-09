import assert from 'node:assert/strict';
import test from 'node:test';
import { withReplyOrder } from '../src/shared/conversation-order.js';

test('Steered follow-ups precede their continuing reply without changing audit sequence, normal replies or other threads', () => {
  const message = (id: string, seq: number, authorKind: 'user' | 'agent', replyMessageId?: string, threadId = 'a') => ({ id, seq, authorKind, replyMessageId, threadId });
  const original = message('question', 1, 'user', 'answer');
  const answer = message('answer', 2, 'agent');
  const first = message('steer-1', 3, 'user', 'answer');
  const second = message('steer-2', 4, 'user', 'answer');
  const next = message('next', 5, 'user', 'next-answer');
  const nextAnswer = message('next-answer', 6, 'agent');
  const input = [original, answer, first, second, next, nextAnswer];
  const output = withReplyOrder(input);
  assert.deepEqual(output.slice().sort((a, b) => (a.displayOrder ?? a.seq) - (b.displayOrder ?? b.seq)).map(m => m.id), ['question', 'steer-1', 'steer-2', 'answer', 'next', 'next-answer']);
  assert.deepEqual(input.map(m => m.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(output.map(m => m.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal('displayOrder' in answer, false);
  assert.equal(output[5], nextAnswer);
  const missing = message('missing', 7, 'user', 'not-in-page');
  const wrongThread = message('cross-thread', 8, 'user', 'answer', 'b');
  assert.deepEqual(withReplyOrder([answer, missing, wrongThread]), [answer, missing, wrongThread]);
});
