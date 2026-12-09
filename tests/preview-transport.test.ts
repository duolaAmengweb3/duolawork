import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';

test('CDP transport announces a live/replayed iframe once and resumes filtered auto-attached targets', async () => {
  const { WebContentsCDPTransport } = createRequire(import.meta.url)('../desktop/preview-cdp-transport.cjs');
  const normal = { type: 'iframe', targetId: 'normal-target', url: 'https://example.test/frame' };
  const badge = { type: 'iframe', targetId: 'badge-target', url: 'https://example.test/recaptcha/enterprise/anchor?size=invisible' };
  const children = new Map([['normal', normal], ['badge', badge]]);
  const debug = Object.assign(new EventEmitter(), { isAttached: () => true,
    async sendCommand(method: string, _args: unknown, sessionId: string) {
      calls.push({ method, sessionId });
      if (method === 'Target.setAutoAttach') {
        assert.equal((_args as any).waitForDebuggerOnStart, false, 'Attaching to native views must not suspend page frames');
        for (const [id, info] of children) debug.emit('message', {}, 'Target.attachedToTarget', { sessionId: id, targetInfo: info });
      }
      return {};
    } });
  const calls: Array<{ method: string; sessionId: string }> = [];
  const wc = { id: 1, debugger: debug, isDestroyed: () => false, getURL: () => 'https://example.test/', getTitle: () => 'Fixture' };
  const transport = new WebContentsCDPTransport(wc, 'main', { getChildSessions: () => children });
  const messages: any[] = [];
  transport.onmessage = (message: any) => messages.push(message);
  transport.send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId: transport.pageSessionId });
  await setImmediate();
  assert.equal(messages.filter(message => message.method === 'Target.attachedToTarget').length, 1);
  assert.equal(messages.find(message => message.method === 'Target.attachedToTarget').params.sessionId, 'normal');
  assert.deepEqual(calls.filter(call => call.method === 'Runtime.runIfWaitingForDebugger'), [{ method: 'Runtime.runIfWaitingForDebugger', sessionId: 'badge' }]);
  debug.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'normal' });
  debug.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'normal', targetInfo: normal });
  assert.equal(messages.filter(message => message.method === 'Target.attachedToTarget').length, 2);
  transport.close('done');
  assert.equal(debug.listenerCount('message'), 0);
  assert.equal(transport.childSessionsSent.size, 0);
});
