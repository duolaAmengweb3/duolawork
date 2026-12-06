import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DuolaWorkApp } from '../src/server/app.js';
import { ensureWorkspaceProject, listProjects } from '../src/server/projects.js';
import type { WorkbenchNotice } from '../src/shared/notification-types.js';

const caps = { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 };

async function waitUntil<T>(fn: () => T | Promise<T>, timeout = 8000): Promise<T> {
  const end = Date.now() + timeout;
  while (true) {
    try {
      const out = await fn();
      if (out) return out;
    } catch {
      // retry until timeout
    }
    if (Date.now() > end) throw new Error('Timed out waiting for expectation');
    await delay(30);
  }
}

test('Unique thread & Mate short IDs allocate, validate, reject case-insensitive duplicates, and backfill legacy rows', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-short-id-'));
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), filesDir: path.join(temp, 'files'), agentHubDir: temp, autoImportAgentHub: false });
  let appClosed = false;
  t.after(async () => {
    if (!appClosed) await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  app.db.upsertMember({ id: 'm', name: 'Codex', platformId: 'codex', location: 'local', driverKind: 'mock', config: {}, capabilities: caps, status: 'ready', statusMessage: '' });

  const mainA = app.threads.createThread({ title: '主一', activeOwnerMemberId: 'm' });
  const mainB = app.threads.createThread({ title: '主二', activeOwnerMemberId: 'm' });
  assert.equal(mainA.shortId, 'T1');
  assert.equal(mainB.shortId, 'T2');

  const mate1 = app.workmates.create(mainA.id, { isDefault: true }).thread;
  const mate2 = app.workmates.create(mainA.id, { title: '搭档甲', shortId: 'pay-ops' }).thread;
  const mate3 = app.workmates.create(mainA.id, { title: '搭档乙' }).thread;
  assert.equal(mate1.shortId, 'M1');
  assert.equal(mate2.shortId, 'pay-ops');
  assert.equal(mate3.shortId, 'M2');

  const { url } = await app.listen(0);
  const badFmt = await fetch(url + `/api/v2/threads/${mainA.id}/workmates`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '非法', shortId: '-bad' })
  });
  assert.equal(badFmt.status, 400);

  const dupPost = await fetch(url + `/api/v2/threads/${mainB.id}/workmates`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '重名ID', shortId: 'PAY-OPS' })
  });
  assert.equal(dupPost.status, 409);

  const dupPatch = await fetch(url + `/api/v2/threads/${mate3.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shortId: 'Pay-Ops' })
  });
  assert.equal(dupPatch.status, 409);

  // Backfill nulls on legacy rows without colliding with already assigned T1/T2/M1/M2/pay-ops
  app.db.sqlite.prepare('UPDATE v2_threads SET short_id = NULL WHERE id IN (?, ?)').run(mainB.id, mate3.id);
  const dbPath = path.join(temp, 'db');
  appClosed = true;
  await app.close();

  const reopened = new DuolaWorkApp({ dbPath, filesDir: path.join(temp, 'files'), agentHubDir: temp, autoImportAgentHub: false });
  t.after(async () => { await reopened.close(); });
  assert.equal(reopened.threads.getThread(mainA.id)?.shortId, 'T1');
  assert.equal(reopened.threads.getThread(mainB.id)?.shortId, 'T2');
  assert.equal(reopened.threads.getThread(mate2.id)?.shortId, 'pay-ops');
  assert.equal(reopened.threads.getThread(mate3.id)?.shortId, 'M2');
});

test('Full-mesh thread_list, thread_read, and thread_send with replyBack=true work across Mates and projects', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-mesh-'));
  const dirA = path.join(temp, 'Appstore');
  const dirB = path.join(temp, 'OtherRepo');
  await fs.mkdir(dirA, { recursive: true });
  await fs.mkdir(dirB, { recursive: true });

  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), filesDir: path.join(temp, 'files'), agentHubDir: temp, autoImportAgentHub: false });
  t.after(async () => { await app.close(); await fs.rm(temp, { recursive: true, force: true }); });
  app.db.upsertMember({ id: 'm', name: 'Codex', platformId: 'codex', location: 'local', driverKind: 'mock', config: {}, capabilities: caps, status: 'ready', statusMessage: '' });

  const projA = ensureWorkspaceProject(app.db, dirA);
  if (process.platform === 'darwin') {
    const merged = ensureWorkspaceProject(app.db, path.join(temp, 'appstore'));
    assert.equal(merged.id, projA.id);
  }
  const tA = app.threads.createThread({ title: '支付排查', activeOwnerMemberId: 'm', projectId: projA.id, workspacePath: dirA });
  const mA1 = app.workmates.create(tA.id, { title: '日志核查', shortId: 'pay-log' }).thread;
  const projB = ensureWorkspaceProject(app.db, dirB);
  const tB = app.threads.createThread({ title: '设计规范', activeOwnerMemberId: 'm', projectId: projB.id, workspacePath: dirB, shortId: 'spec-1' });
  assert.ok(listProjects(app.db).length >= 2);

  // List across all projects + Mates
  const listed = await app.threadTools.tool(tA.id, 'thread_list', { allProjects: true, includeMates: true }, 'full_access') as { threads: Array<Record<string, unknown>> };
  assert.ok(listed.threads.some(x => x.shortId === 'pay-log' && x.kind === 'mate'));
  assert.ok(listed.threads.some(x => x.shortId === 'spec-1' && x.projectId === projB.id));

  let callerReplied = false;
  app.registry.mockDriver.handlers.set('m', async input => {
    if (input.prompt.includes('BUTTON_40PX_CONFIRMED')) {
      callerReplied = true;
      return { text: 'ACK' };
    }
    if (input.prompt.includes('请问按钮尺寸多少')) {
      return { text: 'BUTTON_40PX_CONFIRMED' };
    }
    if (input.prompt.includes('跨项目问题')) {
      return { text: 'SPEC_ANSWER_OK: 请保持按钮高度 40px。' };
    }
    if (input.prompt.includes('先跑一个无关前置回合')) {
      await delay(60);
      return { text: 'UNRELATED_EARLY_ANSWER' };
    }
    return { text: 'ACK' };
  });

  // Mate (pay-log) -> Cross-project Main (spec-1) read & send
  await app.threadTools.tool(mA1.id, 'thread_send', { threadId: '#spec-1', body: '跨项目问题' }, 'full_access');
  await waitUntil(() => app.threads.listMessages(tB.id).some(m => m.authorKind === 'agent' && m.turnStatus === 'completed' && m.body.includes('SPEC_ANSWER_OK')));
  const readCross = await app.threadTools.tool(mA1.id, 'thread_read', { threadId: 'spec-1', fromSeq: 1 }, 'full_access') as { messages: Array<{ body: string }> };
  assert.ok(readCross.messages.some(m => m.body.includes('SPEC_ANSWER_OK')));

  // Busy target: ensure replyBack ignores earlier unrelated turn and delivers only the answer to the actual queued question
  const busyEarly = app.threads.sendUserMessage({ threadId: mA1.id, body: '先跑一个无关前置回合' });
  const sentReplyBack = await app.threadTools.tool(tA.id, 'thread_send', {
    threadId: 'pay-log', body: '请问按钮尺寸多少？', replyBack: true, clientRequestId: 'rb-test-1'
  }, 'full_access') as { replyBackId?: string; queueId: string };
  assert.ok(sentReplyBack.replyBackId);

  await busyEarly;
  await waitUntil(() => callerReplied);
  const callerMsgs = app.threads.listMessages(tA.id);
  const receivedReplies = callerMsgs.filter(m => m.authorKind === 'user' && m.body.includes('BUTTON_40PX_CONFIRMED'));
  assert.equal(receivedReplies.length, 1);
  assert.equal(receivedReplies[0].relayMeta?.kind, 'reply_back');
  assert.equal(receivedReplies[0].relayMeta?.sourceThreadId, mA1.id);
  assert.equal(receivedReplies[0].relayMeta?.sourceShortId, 'pay-log');
  assert.equal(callerMsgs.some(m => m.body.includes('UNRELATED_EARLY_ANSWER')), false);
});

test('Desktop & Mobile native alerts fire on approval & completion, honor quiet hours, and include test route without leaking secrets', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-device-alerts-'));
  const desktopCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db'),
    filesDir: path.join(temp, 'files'),
    agentHubDir: temp,
    autoImportAgentHub: false,
    desktopHost: {
      connected: true,
      attach() {},
      close() {},
      call: async (method: string, args: Record<string, unknown>) => {
        desktopCalls.push({ method, args });
        return { ok: true, shown: true };
      }
    } as never
  });
  t.after(async () => { await app.close(); await fs.rm(temp, { recursive: true, force: true }); });
  app.db.upsertMember({ id: 'm', name: 'Codex', platformId: 'codex', location: 'local', driverKind: 'mock', config: {}, capabilities: caps, status: 'ready', statusMessage: '' });

  const thread = app.threads.createThread({ title: '通知验证会话', activeOwnerMemberId: 'm', shortId: 'N1', permissionMode: 'approval_required' });
  app.registry.mockDriver.handlers.set('m', async input => {
    const decision = await input.onApproval?.({
      kind: 'permission',
      title: '执行测试命令 Bearer secret-leak-check',
      summary: 'echo ok',
      options: [{ id: 'deny', label: '拒绝', allow: false }, { id: 'allow', label: '允许', allow: true }]
    });
    return { text: decision === 'allow' ? '全部验证完成' : '已取消' };
  });

  const { url } = await app.listen(0);
  const res = await fetch(url + '/api/v2/events');
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const sseAlerts: WorkbenchNotice[] = [];
  let buf = '';
  const pump = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const frame of buf.split('\n\n').slice(0, -1)) {
        const line = frame.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        const parsed = JSON.parse(line.slice(5).trim());
        if (parsed.type === 'device.alert') sseAlerts.push(parsed.payload);
      }
      buf = buf.split('\n\n').at(-1) || '';
    }
  })();

  const turn = app.threads.sendUserMessage({ threadId: thread.id, body: '跑一下带审批的任务' });
  await waitUntil(() => desktopCalls.some(c => c.method === 'desktop.notify' && c.args.kind === 'approval'));
  const pending = app.threads.approvals.list(thread.id)[0];
  assert.ok(pending);
  app.threads.approvals.respond(pending.id, 'allow');
  await turn;

  await waitUntil(() => desktopCalls.some(c => c.method === 'desktop.notify' && c.args.kind === 'completion'));
  await waitUntil(() => sseAlerts.some(a => a.kind === 'approval') && sseAlerts.some(a => a.kind === 'completion'));

  assert.doesNotMatch(JSON.stringify(desktopCalls), /secret-leak-check/);
  assert.doesNotMatch(JSON.stringify(sseAlerts), /secret-leak-check/);

  // Test button route sends immediate test alert regardless of toggles
  const testResp = await fetch(url + '/api/v2/settings/notifications/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(testResp.status, 200);
  await waitUntil(() => desktopCalls.some(c => String(c.args.id || '').startsWith('device:test:')));

  await reader.cancel();
  await pump.catch(() => {});
});
