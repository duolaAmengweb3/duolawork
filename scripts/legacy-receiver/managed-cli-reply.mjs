import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const digest = text => createHash('sha256').update(text).digest('hex');
const normalStop = reason => ['model_stop', 'no_tool_call'].includes(String(reason).toLowerCase());
const sameRow = (a, b) => a && b && Number.isSafeInteger(a.step_index) && a.step_index === b.step_index &&
  a.created_at === b.created_at && a.source === b.source && a.type === b.type;

export async function expandStopReply({ preview, work, readFull, matchWork }) {
  if (work?.publicReply?.text || preview?.row?.type !== 'USER_INPUT') return work;
  const full = await readFull().catch(() => null);
  if (!sameRow(preview.row, full?.row)) return work;
  const expanded = matchWork(full);
  return expanded?.publicReply?.text ? expanded : work;
}

export async function recoverStoppedCliReply({
  memberId, sessionId, flight, completion, readFull, readPrompt, decodeEnvelope, replyProtocol, attempts = 1
}) {
  const promptDigest = flight?.nativeDispatch?.promptDigest ?? flight?.publicReplyPromptDigest;
  const recordedAt = Date.parse(completion?.observedAt);
  const dispatchedAt = Date.parse(flight?.at);
  if (!completion?.fullyIdle || !normalStop(completion.terminationReason) ||
      completion.memberId !== memberId || completion.sessionId !== sessionId ||
      completion.stepId !== flight?.stepId || flight.workSessionId !== sessionId ||
      !/^[a-f0-9]{64}$/.test(promptDigest ?? '') || completion.dispatchDigest !== promptDigest ||
      !(recordedAt >= dispatchedAt)) return null;

  const receipt = completion.publicReply;
  const renderedDigest = receipt?.promptDigest === promptDigest ? receipt.nativeInputDigest : null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await delay(250);
    const observed = await readFull().catch(() => null);
    const row = observed?.row;
    const final = observed?.final;
    if (!row || row.type !== 'USER_INPUT' || row.source !== 'USER_EXPLICIT' ||
        row.truncated_fields?.includes('content')) continue;
    const inputDigest = digest(readPrompt(row.content));
    const inputAt = Date.parse(row.created_at);
    if ((inputDigest !== promptDigest && inputDigest !== renderedDigest) ||
        !(inputAt >= Math.floor(dispatchedAt / 1000) * 1000 && inputAt <= recordedAt)) return null;
    if (final?.type !== 'PLANNER_RESPONSE' || final.source !== 'MODEL' ||
        final.status !== 'DONE' || !Number.isSafeInteger(row.step_index) ||
        !(final.step_index > row.step_index) ||
        !(Date.parse(final.created_at) >= inputAt && Date.parse(final.created_at) <= recordedAt) ||
        final.tool_calls?.length || final.truncated_fields?.includes('content') ||
        typeof final.content !== 'string') continue;
    const text = replyProtocol === 'native-auto-v1' ? final.content.trim()
      : ['native-envelope-v1', 'native-envelope-v2'].includes(replyProtocol)
        ? decodeEnvelope(final.content.trim(), flight.stepId, replyProtocol === 'native-envelope-v2') : null;
    if (text) return { text, nativeInputDigest: inputDigest };
  }
  return null;
}
