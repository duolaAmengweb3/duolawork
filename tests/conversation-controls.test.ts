import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { TurnApprovals } from '../src/server/turn-approvals.js';
import type { TurnApprovalRequest } from '../src/shared/types.js';

const request: TurnApprovalRequest = {
  kind: 'command', title: '执行测试命令', summary: '需要确认', detail: 'printf phase-one',
  options: [{ id: 'allow', label: '允许这一次', allow: true }, { id: 'deny', label: '拒绝', allow: false }]
};

async function eventually<T>(read: () => T | undefined | null | false): Promise<T> {
  const end = Date.now() + 4000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= end) throw new Error('Expected state did not arrive');
    await delay(10);
  }
}

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-phase1-test-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'), agentHubDir: root,
    autoImportAgentHub: false, staticWebDir: path.resolve('dist/web') });
  app.db.setSetting('duolabase', { enabled: false });
  const mock = new MockDriver();
  app.registry.register({
    kind: 'codex-app-server', checkHealth: () => mock.checkHealth(), ensureSession: input => mock.ensureSession(input),
    runTurn: (input, event) => mock.runTurn(input, event), reconcileAttempt: (member, attempt) => mock.reconcileAttempt(member, attempt),
    abortTurn: () => mock.abortTurn()
  });
  const member = app.db.upsertMember({ id: 'control-fixture', name: '本机测试成员', platformId: 'codex',
    location: 'local', driverKind: 'codex-app-server', status: 'ready', statusMessage: '', config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 } });
  const { url } = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); await fs.rm(root, { force: true, recursive: true }); });
  const api = async (endpoint: string, method = 'GET', body?: object, expected = 200) => {
    const response = await fetch(url + '/api/v2' + endpoint, { method,
      headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  };
  return { app, mock, url, member, api };
}

test('Queue is durable, deduplicated and editable, and advances only after successful approved turns', async t => {
  const { app, mock, member, api } = await fixture(t);
  const thread = app.threads.createThread({ title: '队列', activeOwnerMemberId: member.id, permissionMode: 'approval_required' });
  const base = '/threads/' + thread.id;
  let dispatches = 0;
  mock.handlers.set(member.id, async input => {
    if (++dispatches === 1) {
      assert.equal(input.permissionMode, 'approval_required');
      assert.equal(await input.onApproval?.(request), 'allow');
    } else if (dispatches === 2) throw new Error('second turn failed');
    return { text: '完成' };
  });
  const first = app.threads.sendUserMessage({ threadId: thread.id, body: '第一轮' });
  const card = await eventually(() => app.threads.approvals.list(thread.id)[0]);
  const add = (body: string, clientRequestId: string) => api(base + '/queue', 'POST', { body, clientRequestId }, 202);
  const second = await add('第二条', 'second');
  const third = await add('第三条', 'third');
  const removed = await add('取消的条目', 'removed');
  assert.equal((await add('重复请求', 'second')).id, second.id);
  await api(base + '/queue/' + third.id, 'PATCH', { body: '已编辑第三条', beforeItemId: second.id });
  await api(base + '/queue/' + removed.id, 'DELETE');
  assert.equal(dispatches, 1);
  assert.deepEqual((await api(base + '/queue')).items.map((item: any) => item.body), ['已编辑第三条', '第二条']);
  await api('/approvals/' + card.id + '/respond', 'POST', { optionId: 'allow' });
  await first;
  await eventually(() => app.threads.queue.snapshot(thread.id).pausedReason);
  assert.equal(dispatches, 2);
  assert.deepEqual(app.threads.queue.snapshot(thread.id).items.map(item => item.id), [second.id]);
  await api(base + '/queue/' + third.id, 'PATCH', { body: '不能修改已发消息' }, 409);
  await api(base + '/queue/resume', 'POST', {}, 202);
  await eventually(() => app.threads.listMessages(thread.id).find(message => message.seq === 6 && message.turnStatus === 'completed'));
  assert.equal(dispatches, 3);
});

test('Sending during a turn automatically steers once without waiting for its completion or offering send modes', async t => {
  const { app, mock, member, api } = await fixture(t);
  const thread = app.threads.createThread({ title: '自动插话', activeOwnerMemberId: member.id });
  let finishTurn!: (value: {text:string}) => void;
  let finishDelivery!: (value: 'steered') => void;
  let calls = 0;
  let started = false;
  mock.handlers.set(member.id, () => { started = true; return new Promise(resolve => { finishTurn = resolve; }); });
  const driver = app.registry.getDriver('codex-app-server');
  driver.steerTurn = async () => { calls++; return new Promise(resolve => { finishDelivery = resolve; }); };
  const run = app.threads.sendUserMessage({ threadId: thread.id, body: '第一条' });
  await eventually(() => started);
  const before = Date.now();
  const pending = await api('/threads/' + thread.id + '/queue', 'POST', {
    body: '补充新的要求', clientRequestId: 'auto-steer', autoDeliver: true
  }, 202);
  assert.ok(Date.now() - before < 1000, 'HTTP acceptance must not await the native turn');
  await eventually(() => calls === 1);
  const item = app.threads.queue.snapshot(thread.id).items[0];
  assert.equal(item.status, 'dispatching');
  await api('/threads/' + thread.id + '/queue/' + pending.id, 'DELETE', {}, 409);
  finishDelivery('steered');
  await eventually(() => app.threads.listMessages(thread.id).find(message => message.body === '补充新的要求'));
  assert.equal(app.threads.queue.snapshot(thread.id).items.length, 0);
  finishTurn({text:'已按新要求完成'});
  await run;
  await delay(50);
  assert.equal(calls, 1);
  assert.equal(app.threads.listMessages(thread.id).filter(message => message.body === '补充新的要求').length, 1);
  assert.equal(app.db.sqlite.prepare('SELECT count(*) n FROM v2_dispatch_attempts WHERE thread_id=?').get(thread.id)?.n, 1);
});

test('An unconfirmed delivery is retained without replay, while an unsent message can be withdrawn', async t => {
  const { app, mock, member, api } = await fixture(t);
  const thread = app.threads.createThread({ title:'送达核对', activeOwnerMemberId:member.id });
  let finish!: (value:{text:string}) => void;
  let started = false;
  let calls = 0;
  mock.handlers.set(member.id, () => { started = true; return new Promise(resolve => { finish=resolve; }); });
  app.registry.getDriver('codex-app-server').steerTurn = async () => { calls++; return 'delivery_unconfirmed'; };
  const run = app.threads.sendUserMessage({threadId:thread.id,body:'开始'});
  await eventually(() => started);
  const base='/threads/'+thread.id+'/queue';
  const queued = await api(base,'POST',{body:'先不发'},202);
  await api(base+'/'+queued.id,'DELETE');
  const uncertain=await api(base,'POST',{body:'已经交给执行端，但回执丢失',autoDeliver:true},202);
  await eventually(() => app.threads.queue.snapshot(thread.id).items[0]?.status==='uncertain');
  assert.equal(app.threads.queue.snapshot(thread.id).items[0].status,'uncertain');
  finish({text:'原回合已完成'});
  await run;
  await api(base+'/resume','POST',{},202);
  await delay(70);
  assert.equal(calls,1);
  assert.equal(app.threads.queue.snapshot(thread.id).items[0].id,uncertain.id);
  assert.equal(app.db.sqlite.prepare('SELECT count(*) n FROM v2_dispatch_attempts WHERE thread_id=?').get(thread.id)?.n,1);
  mock.handlers.set(member.id,async()=>({text:'下一条照常处理'}));
  await api(base,'POST',{body:'全新的下一条',autoDeliver:true},202);
  await eventually(()=>app.threads.listMessages(thread.id).some(message=>message.body==='下一条照常处理'));
  assert.equal(app.threads.queue.snapshot(thread.id).items[0].id,uncertain.id);
  const {status:unhandledDeleteStatus} = await api(base+'/'+uncertain.id,'DELETE',{},200).then(body=>({status:200,body}));
  assert.equal(unhandledDeleteStatus,200);
  assert.equal(app.threads.queue.snapshot(thread.id).items.length,0);
  // Also verify explicit retry on an uncertain item delivers it cleanly once and clears pausedReason.
  app.registry.getDriver('codex-app-server').steerTurn = async () => { calls++; return 'delivery_unconfirmed'; };
  let secondStarted = false;
  let finishSecond!: (value: { text: string }) => void;
  mock.handlers.set(member.id, () => { secondStarted = true; return new Promise(resolve => { finishSecond = resolve; }); });
  const secondRun = app.threads.sendUserMessage({threadId:thread.id,body:'第二轮'});
  await eventually(() => secondStarted);
  const retriable=await api(base,'POST',{body:'重发这条回执丢失的消息',autoDeliver:true},202);
  await eventually(() => app.threads.queue.snapshot(thread.id).items[0]?.status==='uncertain');
  finishSecond({text:'第二轮完成'});
  await secondRun;
  mock.handlers.set(member.id,async()=>({text:'重发已收到'}));
  await api(base+'/'+retriable.id+'/retry','POST',{},202);
  await eventually(()=>app.threads.listMessages(thread.id).some(message=>message.body==='重发已收到'));
  assert.equal(app.threads.queue.snapshot(thread.id).items.length,0);
  assert.equal(app.threads.queue.snapshot(thread.id).pausedReason,null);
});

test('Fork copies only settled interactive history and image references, and inherits permissions without automations', async t => {
  const { app, mock, member, api } = await fixture(t);
  await api('/settings/default-permission-mode', 'PATCH', { permissionMode: 'read_only' });
  const thread = app.threads.createThread({ title: '分支来源', activeOwnerMemberId: member.id });
  assert.equal(thread.permissionMode, 'read_only');
  app.workmates.create(thread.id, { title: '来源 Mate' });
  app.tasks.createOrUpdateTask({ sourceThreadId: thread.id, title: '来源定时任务', kind: 'scheduled', cronExpr: '0 20 * * *',
    leadMemberId: member.id, spec: { goal: '测试分支排除定时任务' } });
  const image = app.space.saveChatImageBuffer({ threadId: thread.id, name: 'fixture.png', mimeType:'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1cAAAAASUVORK5CYII=', 'base64') });
  const first = await app.threads.sendUserMessage({ threadId: thread.id, body: '第一轮\n![fixture](' + image.url + ')' });
  let laterStarted = false;
  mock.handlers.set(member.id, () => {
    laterStarted = true;
    return new Promise(resolve => setTimeout(() => resolve({ text: '晚于分叉点' }), 200));
  });
  const pending = app.threads.sendUserMessage({ threadId: thread.id, body: '另一轮' });
  await eventually(() => laterStarted);
  const running = app.threads.activeTurnMessage(thread.id)!;
  const fork = (upToMessageId: string, status: number) => api('/threads/' + thread.id + '/fork', 'POST', { upToMessageId }, status);
  await fork(running.id, 400);
  const { thread: branch, messages } = await fork(first.agentMessage.id, 201);
  assert.equal(branch.forkedFromMessageId, first.agentMessage.id);
  assert.equal(branch.permissionMode, 'read_only');
  assert.equal(app.db.sqlite.prepare('SELECT count(*) AS n FROM v2_workmates WHERE main_thread_id = ?').get(branch.id)?.n, 0);
  assert.equal(app.db.sqlite.prepare('SELECT count(*) AS n FROM v2_tasks WHERE source_thread_id = ?').get(branch.id)?.n, 0);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].attemptId, null);
  assert.ok(messages[0].body.includes('/api/v2/chat-images/'));
  assert.ok(!messages[0].body.includes(image.url));
  await pending;
});

test('Private input stays in memory and a 0600 file, masks streaming and persisted output, and expires after restart', async t => {
  const { app, mock, member, api } = await fixture(t);
  const thread = app.threads.createThread({ title: '私密输入', activeOwnerMemberId: member.id });
  const value = 'fixture-private-pin-684720';
  let file = '';
  const events: unknown[] = [];
  app.threads.subscribe(event => events.push(event));
  mock.handlers.set(member.id, async (input, emit) => {
    const result = await input.onToolCall?.('user_secret_request', { label: '临时 PIN', reason: '测试私密交付' }) as { file: string };
    file = result.file;
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal(await fs.readFile(file, 'utf8'), value);
    emit?.({ kind: 'delta', text: value.slice(0, 10) });
    emit?.({ kind: 'delta', text: value.slice(10) });
    return { text: '处理完毕 ' + value };
  });
  const run = app.threads.sendUserMessage({ threadId: thread.id, body: '请求临时 PIN' });
  const approval = await eventually(() => app.threads.approvals.list(thread.id)[0]);
  assert.equal(approval.kind, 'secret');
  assert.equal((await api('/approvals/' + approval.id + '/secret', 'POST', { value })).ok, true);
  assert.equal((await run).agentMessage.body, '处理完毕 [REDACTED]');
  assert.ok(!JSON.stringify(events).includes(value.slice(0, 10)));
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  assert.ok(!JSON.stringify(app.db.sqlite.prepare('SELECT * FROM v2_pending_approvals').all()).includes(value));
  assert.ok(!JSON.stringify(app.db.sqlite.prepare('SELECT response_text FROM v2_dispatch_attempts').all()).includes(value));

  const finished = app.threads.listMessages(thread.id).at(-1)!;
  app.db.sqlite.prepare("UPDATE v2_thread_messages SET turn_status = 'running' WHERE id = ?").run(finished.id);
  app.db.sqlite.prepare("UPDATE v2_pending_approvals SET status = 'pending', resolved_at = NULL WHERE id = ?").run(approval.id);
  app.db.sqlite.prepare("UPDATE v2_dispatch_attempts SET status = 'running' WHERE id = ?").run(finished.attemptId);
  const restarted = new TurnApprovals(app.db, () => {});
  assert.deepEqual(restarted.list(), []);
  assert.throws(() => restarted.submitSecret(approval.id, 'new-value'), { statusCode: 409 });
  assert.equal(app.threads.getMessage(finished.id)?.turnStatus, 'canceled');
  assert.equal(app.registry.getAttempt(finished.attemptId!)?.status, 'failed');
});

test('Expired approvals fail closed and a scheduled run ignores the conversation permission mode', async t => {
  const { app, mock, member } = await fixture(t);
  const thread = app.threads.createThread({ title: '审批隔离', activeOwnerMemberId: member.id, permissionMode: 'approval_required' });
  const fastExpiry = new TurnApprovals(app.db, () => {}, 15);
  mock.handlers.set(member.id, async input => {
    const attempt = app.registry.getAttempt(input.attemptId)!;
    const choice = await fastExpiry.request({ threadId: thread.id, attemptId: attempt.id, messageId: attempt.targetId }, request);
    assert.equal(choice, null);
    return { text: '已过期' };
  });
  await app.threads.sendUserMessage({ threadId: thread.id, body: '测试超时' });
  assert.equal(app.db.sqlite.prepare('SELECT status FROM v2_pending_approvals WHERE thread_id = ?').get(thread.id)?.status, 'expired');
  mock.handlers.set(member.id, async input => {
    assert.ok(input.permissionMode === undefined || input.permissionMode === 'full_access');
    assert.equal(input.onApproval, undefined);
    assert.ok(!input.dynamicTools?.some(tool => tool.name === 'user_secret_request'));
    return { text: '无人值守任务执行完成' };
  });
  const { task } = app.tasks.createOrUpdateTask({ sourceThreadId: thread.id, title: '隔离的定时任务', kind: 'scheduled', cronExpr: '0 20 * * *',
    leadMemberId: member.id, spec: { goal: '交付简短结果' } });
  const { run } = app.tasks.requestManualRun(task.id);
  const settled = await app.tasks.driveRun(run.id);
  assert.equal(settled.status, 'completed', JSON.stringify(settled));
  assert.equal(app.threads.approvals.list(thread.id).length, 0);
});

test('Browser renders real approval and queue controls, then forks from the settled transcript', async t => {
  const { app, mock, member, url } = await fixture(t);
  const thread = app.threads.createThread({ title:'操作验证', activeOwnerMemberId: member.id });
  let count = 0;
  mock.handlers.set(member.id, async input => ({
    text: ++count === 1 && await input.onApproval?.(request) === 'allow' ? '已批准测试操作' : '已发送队列消息'
  }));
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(9000);
    await page.goto(url);
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Agent 设置' });
    await settings.getByRole('button', { name: '关键操作先问我', exact: true }).click();
    await settings.getByRole('button', { name: '关闭 Agent 设置' }).click();
    await eventually(() => app.threads.getThread(thread.id)?.permissionMode === 'approval_required');
    const composer = page.locator('.chat-composer textarea');
    await composer.fill('执行第一条操作');
    await page.getByRole('button', { name: '发送消息' }).click();
    const approval = page.getByTestId('turn-approval');
    await approval.getByText('执行测试命令', { exact: true }).waitFor();
    await composer.fill('随后执行下一条');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const queue = page.getByRole('region', { name: '待送达消息' });
    await queue.getByText('随后执行下一条', { exact: true }).waitFor();
    assert.equal(count, 1);
    assert.equal(await queue.getByRole('button', { name: '马上插话' }).count(), 0);
    assert.equal(await queue.getByRole('button', { name: '撤回', exact: true }).count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const captures = process.env.DUOLAWORK_PHASE1_CAPTURES;
    if (captures) {
      await page.screenshot({ path: path.join(captures, 'phase1-approval-queue-mobile.png') });
      const desktop = await browser.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: 'dark' });
      await desktop.goto(url);
      await desktop.getByTestId('turn-approval').waitFor();
      await desktop.locator('.chat-composer').waitFor();
      await desktop.screenshot({ path: path.join(captures, 'phase1-approval-queue-desktop.png') });
      await desktop.close();
    }
    await approval.getByRole('button', { name: '允许这一次' }).click();
    await page.getByText('已发送队列消息', { exact: true }).waitFor();
    const replied = page.locator('.chat-message').filter({ hasText: '已批准测试操作' });
    await replied.getByRole('button', { name: '从这里分叉' }).click();
    await page.getByRole('heading', { name:'操作验证 · 分支' }).waitFor();
    assert.equal(await page.getByText('已发送队列消息', { exact: true }).count(), 0);
  } finally { await browser.close(); }
});
