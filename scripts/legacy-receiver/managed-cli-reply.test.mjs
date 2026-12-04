import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { expandStopReply, recoverStoppedCliReply } from './managed-cli-reply.mjs';

const memberId = 'receiver';
const sessionId = '00000000-0000-0000-0000-000000000001';
const stepId = 'turn_fixture';
const content = 'DuolaWork collaboration ' + stepId + '\nPrepare an internal report.';
const promptDigest = createHash('sha256').update(content).digest('hex');
const body = '开头\n' + 'Daily report detail. '.repeat(510) + '\n全文结束';
const row = { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-04T05:33:42Z', content };
const final = {
  type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: 42, created_at: '2026-12-04T05:35:59Z', content: body
};
const full = { row, final };
const preview = { row, final: { ...final, content: body.slice(0, 2104), truncated_fields: ['content'] } };
const matchWork = ({ final }) => ({
  publicReply: { promptDigest, nativeInputDigest: promptDigest, text: final.truncated_fields ? '' : final.content }
});
const flight = { stepId, workSessionId: sessionId, at: '2026-12-04T05:33:41Z', nativeDispatch: { sessionId, promptDigest } };
const completion = {
  memberId, sessionId, stepId, dispatchDigest: promptDigest, observedAt: '2026-12-04T05:36:31Z',
  fullyIdle: true, terminationReason: 'NO_TOOL_CALL', publicReply: matchWork(preview).publicReply
};

test('Stop expands a preview-truncated native answer into the original completion receipt', async () => {
  const work = matchWork(preview);
  assert.equal(work.publicReply.text, '');
  const result = await expandStopReply({ preview, work, readFull: async () => full, matchWork });
  assert.deepEqual(result, matchWork(full));
  const unrelated = { ...full, row: { ...row, step_index: 43 } };
  assert.equal(await expandStopReply({ preview, work, readFull: async () => unrelated, matchWork }), work);
  assert.equal(await expandStopReply({
    preview: full, work: result, readFull: async () => assert.fail('short answer must use its recorded text'), matchWork
  }), result);
});

test('An idle empty receipt recovers its final answer after a delayed full journal write', async () => {
  let reads = 0;
  const result = await recoverStoppedCliReply({
    memberId, sessionId, flight, completion, replyProtocol: 'native-auto-v1', attempts: 2,
    readFull: async () => (++reads === 1 ? preview : full), readPrompt: text => text
  });
  assert.equal(reads, 2);
  assert.deepEqual(result, { text: body, nativeInputDigest: promptDigest });
});

test('Recovery rejects a foreign session, stale Stop, unrelated input, or unfinished model result', async () => {
  const cases = [
    { completion: { ...completion, stepId: 'turn_other' } },
    { completion: { ...completion, memberId: 'other' } },
    { completion: { ...completion, sessionId: 'other' } },
    { completion: { ...completion, observedAt: '2026-12-04T05:30:00Z' } },
    { completion: { ...completion, terminationReason: 'ERROR' } },
    { readFull: async () => ({ ...full, row: { ...row, content: 'Different request' } }) },
    { readFull: async () => ({ ...full, row: { ...row, created_at: '2026-12-04T05:30:00Z' } }) },
    { readFull: async () => ({ ...full, final: { ...final, tool_calls: [{}] } }) },
    { readFull: async () => ({ ...full, final: { ...final, created_at: '2026-12-04T05:40:00Z' } }) },
    { readFull: async () => preview }
  ];
  for (const override of cases) {
    assert.equal(await recoverStoppedCliReply({
      memberId, sessionId, flight, completion, replyProtocol: 'native-auto-v1',
      readFull: async () => full, readPrompt: text => text, ...override
    }), null);
  }
});
