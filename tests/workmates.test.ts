import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';
import { getWorkMateStage, stageWorkMateWorkspace } from '../src/server/workmate-workspace.js';

function setup() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-workmates-'));
  const workspace = path.join(temp, 'workspace');
  fs.mkdirSync(workspace);
  const options = { dbPath: path.join(temp, 'test.sqlite'), filesDir: path.join(temp, 'files'), autoImportAgentHub: false };
  const app = new DuolaWorkApp(options);
  for (const id of ['writer', 'reviewer', 'second']) {
    app.db.upsertMember({
      id, name: id, platformId: 'mock', driverKind: 'mock', location: 'local', status: 'ready', statusMessage: '',
      config: {}, capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
    });
  }
  return { app, temp, workspace, options };
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function until(assertion: () => void) {
  let last: unknown;
  const deadline = Date.now() + 5000;
  do {
    try { assertion(); return; } catch (error) { last = error; }
    await delay(15);
  } while (Date.now() < deadline);
  throw last;
}

test('WorkMate wakes only on changed progress and reviews actual CSV once after completion', async () => {
  const { app, temp, workspace } = setup();
  const gate = latch();
  let main: ReturnType<typeof app.threads.sendUserMessage> | undefined;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const thread = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const base = url + '/api/v2/threads/' + thread.id;
    const mates = await Promise.all([fetch(base + '/workmates'), fetch(base + '/workmates')]);
    const [a, b] = await Promise.all(mates.map(response => response.json()));
    assert.equal(a.mates[0].thread.id, b.mates[0].thread.id);
    assert.deepEqual(app.threads.listThreads().map(item => item.id), [thread.id]);
    const mate = app.workmates.create(thread.id, { title: 'Audit', memberId: 'reviewer' });
    const seen: string[] = [];
    app.registry.mockDriver.handlers.set('writer', async () => {
      await gate.promise;
      return { text: '已交付 invoice.csv' };
    });
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      assert.equal(input.readOnly, true);
      assert.ok(!input.dynamicTools?.some(tool => tool.name === 'workmate_file_write'));
      await assert.rejects(input.onToolCall!('workmate_file_write', { path: 'invoice.csv', baseSha256: null, content: 'invalid' }), /只允许读取/);
      const file = await input.onToolCall!('workmate_file_read', { path: 'invoice.csv' }) as { content: string };
      assert.equal(file.content, 'code,amount\nA,17\nB,29\n');
      seen.push(input.prompt);
      return { text: '合计 46。<duolawork_file name="should-not-exist.txt">ignored</duolawork_file>' };
    });
    main = app.threads.sendUserMessage({ threadId: thread.id, body: '生成 invoice.csv 并核对金额合计' });
    const current = app.workmates.execution(thread.id)!;
    const request = await fetch(base + '/workmates/watch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mateThreadId: mate.thread.id, targetMessageId: current.id, intervalSeconds: 15, review: true, instructions: '金额合计应为 46' })
    });
    assert.equal(request.status, 201);
    const watch = await request.json();
    assert.equal(watch.status, 'active');
    assert.equal(app.workmates.flows(thread.id).length, 0);
    const time = Date.now();
    app.workmates.tick(time + 16000);
    assert.equal(app.workmates.flows(thread.id).length, 0);
    fs.writeFileSync(path.join(workspace, 'invoice.csv'), 'code,amount\nA,17\nB,29\n');
    app.workmates.tick(time + 32000);
    await until(() => assert.match(app.workmates.flows(thread.id).find(flow => flow.kind === 'check')?.status ?? '', /^applied$/));
    gate.resolve();
    await main;
    await until(() => assert.equal(app.workmates.flows(thread.id).filter(flow => flow.kind === 'review' && flow.status === 'applied').length, 1));
    app.workmates.tick(time + 100000);
    assert.equal(seen.length, 2);
    assert.match(seen[1], /code,amount\\nA,17\\nB,29/);
    assert.match(seen[1], /金额合计应为 46/);
    assert.equal(app.workmates.watches(thread.id)[0].status, 'finished');
    assert.equal(app.space.listSpace(mate.thread.id).items.length, 0);
    assert.equal(app.threads.getThread(thread.id)?.activeOwnerMemberId, 'writer');
  } finally {
    gate.resolve();
    await main?.catch(() => {});
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Queued WorkMate transfers survive a restart and an idempotency key starts one turn', async () => {
  const { app, temp, options } = setup();
  let reopened: DuolaWorkApp | undefined;
  try {
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer' });
    const mate = app.workmates.create(main.id, { title: 'Review', memberId: 'reviewer' }).thread;
    const input = { sourceThreadId: mate.id, targetThreadId: main.id, eventId: 'request-1', body: '交回的结论' };
    const first = app.workmates.send(input);
    assert.equal(app.workmates.send(input).id, first.id);
    assert.throws(() => app.workmates.send({ ...input, body: '别的结论' }), /已经用于另一条/);
    await app.close();
    reopened = new DuolaWorkApp(options);
    await reopened.listen(0, '127.0.0.1');
    await until(() => assert.equal(reopened!.workmates.flows(main.id)[0].status, 'applied'));
    assert.equal(reopened.registry.mockDriver.recordedPrompts.length, 1);
    assert.equal(reopened.workmates.send(input).id, first.id);
    assert.equal(reopened.threads.listMessages(main.id).filter(message => message.authorKind === 'agent').length, 1);
    const stranger = reopened.threads.createThread({ title: 'Other', activeOwnerMemberId: 'writer' });
    assert.throws(() => reopened!.workmates.send({ ...input, targetThreadId: stranger.id, eventId: 'wrong-scope' }), /同一主会话/);
  } finally {
    await reopened?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Concurrent Mate native-workspace adapters retain a stale draft as a separate file', async () => {
  const { app, temp, workspace } = setup();
  const before = latch();
  const letSecondPublish = latch();
  try {
    fs.writeFileSync(path.join(workspace, 'report.md'), 'original\n');
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const first = app.workmates.create(main.id, { title: 'First', memberId: 'reviewer' }).thread;
    const second = app.workmates.create(main.id, { title: 'Second', memberId: 'second' }).thread;
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      await before.promise;
      assert.notEqual(input.cwd, workspace);
      fs.writeFileSync(path.join(input.cwd, 'report.md'), 'first\n');
      return { text: 'first draft' };
    });
    app.registry.mockDriver.handlers.set('second', async input => {
      assert.notEqual(input.cwd, workspace);
      assert.equal(fs.readFileSync(path.join(input.cwd, 'report.md'), 'utf8'), 'original\n');
      fs.writeFileSync(path.join(input.cwd, 'report.md'), 'second\n');
      before.resolve();
      await letSecondPublish.promise;
      return { text: 'second draft' };
    });
    const a = app.threads.sendUserMessage({ threadId: first.id, body: '写第一版' });
    const b = app.threads.sendUserMessage({ threadId: second.id, body: '写第二版' });
    await a;
    letSecondPublish.resolve();
    const secondResult = await b;
    assert.equal(fs.readFileSync(path.join(workspace, 'report.md'), 'utf8'), 'first\n');
    const conflict = fs.readdirSync(workspace).find(file => file.startsWith('report.conflict-Second-'));
    assert.ok(conflict);
    assert.equal(fs.readFileSync(path.join(workspace, conflict), 'utf8'), 'second\n');
    assert.match(secondResult.agentMessage.body, /冲突保留稿/);
    assert.throws(() => app.workmates.workspaceRead(second.id, '../test.sqlite'), /工作目录内/);
  } finally {
    before.resolve();
    letSecondPublish.resolve();
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('A Mate can watch a specific task run and receives the committed artifact at completion', async () => {
  const { app, temp, workspace } = setup();
  const gate = latch();
  let active: Promise<unknown> | undefined;
  try {
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const lead = app.workmates.create(main.id, { title: 'Writer', memberId: 'writer' }).thread;
    const reviewer = app.workmates.create(main.id, { title: 'Reviewer', memberId: 'reviewer' }).thread;
    const { initialRun } = app.tasks.createOrUpdateTask({
      sourceThreadId: lead.id, leadMemberId: 'writer', title: '生成报告', spec: { goal: '交付一份原始报告' }, startImmediately: true
    });
    app.registry.mockDriver.handlers.set('writer', async () => {
      await gate.promise;
      return { text: '报告原文：两个来源分别为 17 和 29。' };
    });
    const evidence: string[] = [];
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      evidence.push(input.prompt);
      return { text: '报告来源齐全，合计 46。' };
    });
    await app.listen(0, '127.0.0.1');
    assert.ok(initialRun);
    active = app.tasks.driveRun(initialRun.id);
    app.workmates.watch({ mateThreadId: reviewer.id, targetRunId: initialRun.id, review: true, instructions: '核对实际报告' });
    gate.resolve();
    await active;
    await until(() => assert.ok(app.workmates.flows(main.id).some(flow => flow.kind === 'review' && flow.status === 'applied')));
    assert.equal(evidence.length, 1);
    assert.match(evidence[0], /报告原文/);
    assert.match(evidence[0], /17 和 29/);
  } finally {
    gate.resolve();
    await active?.catch(() => {});
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('A staged workspace reopens after a restart without duplicating an existing conflict draft', async () => {
  const { app, temp, workspace, options } = setup();
  let reopened: DuolaWorkApp | undefined;
  try {
    const report = path.join(workspace, 'report.md');
    fs.writeFileSync(report, 'base\n');
    const stage = stageWorkMateWorkspace(app.db, 'interrupted-publish', workspace, 'Mate');
    fs.writeFileSync(path.join(stage.cwd, 'report.md'), 'staged\n');
    fs.writeFileSync(report, 'saved in main\n');
    const initial = stage.publish()[0];
    assert.equal(initial.conflict, true);
    await app.close();
    reopened = new DuolaWorkApp(options);
    const recovered = getWorkMateStage(reopened.db, 'interrupted-publish')!;
    assert.deepEqual(recovered.publish(), [initial]);
    assert.equal(fs.readdirSync(workspace).length, 2);
    assert.equal(fs.readFileSync(report, 'utf8'), 'saved in main\n');
    assert.equal(fs.readFileSync(path.join(workspace, initial.path), 'utf8'), 'staged\n');
    recovered.clear();
  } finally {
    await reopened?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
