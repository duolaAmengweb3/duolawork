import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';
import { getWorkMateStage, stageWorkMateWorkspace, stageWorkMateWorkspaceAsync } from '../src/server/workmate-workspace.js';

function setup() {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-workmates-')));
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

test('A busy WorkMate receives only the latest pending periodic check, then gets a separate final review', async () => {
  const { app, temp, workspace } = setup();
  const working = latch();
  const busy = latch();
  try {
    await app.listen(0, '127.0.0.1');
    const main = app.threads.createThread({ title: '开发', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const mate = app.workmates.create(main.id, { title: '验收', memberId: 'reviewer' }).thread;
    const reports: string[] = [];
    app.registry.mockDriver.handlers.set('writer', async () => {
      await working.promise;
      return { text: '已交付' };
    });
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      if (input.readOnly) reports.push(input.prompt);
      else await busy.promise;
      return { text: '已核对' };
    });
    const execution = app.threads.sendUserMessage({ threadId: main.id, body: '生成 results.csv' });
    const otherWork = app.threads.sendUserMessage({ threadId: mate.id, body: '先做另一个任务' });
    void execution.catch(() => {});
    void otherWork.catch(() => {});
    await until(() => {
      assert.equal(app.workmates.execution(main.id)?.turnStatus, 'running');
      assert.equal(app.workmates.execution(mate.id)?.turnStatus, 'running');
    });
    app.workmates.watch({ observerThreadId: mate.id, targetMessageId: app.workmates.execution(main.id)!.id,
      intervalSeconds: 15, review: true });
    const start = Date.now();
    for (let revision = 1; revision <= 3; revision++) {
      fs.writeFileSync(path.join(workspace, 'results.csv'), `amount\nREVISION-${revision}\n`);
      app.workmates.tick(start + revision * 16000);
      await delay(0);
    }
    assert.equal(reports.length, 0);
    busy.resolve();
    await otherWork;
    await until(() => {
      const checks = app.workmates.flows(main.id).filter(flow => flow.kind === 'check');
      assert.ok(checks.length > 0 && checks.every(flow => flow.completed));
    });
    assert.equal(reports.length, 1);
    assert.match(reports[0], /REVISION-3/);
    assert.equal(app.workmates.execution(main.id)?.turnStatus, 'running');
    const check = app.threads.listMessages(mate.id).findLast(message => message.authorKind === 'agent');
    assert.ok(check?.attemptId);
    assert.equal(app.registry.getAttempt(check.attemptId)?.handoffBytes, 0);

    working.resolve();
    await execution;
    await until(() => assert.equal(reports.length, 2));
    assert.match(reports[1], /本次执行已完成/);
  } finally {
    busy.resolve();
    working.resolve();
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('An Agent registers milestone checks for the next Mate turn and the main conversation reviews a snapshot while work continues', async () => {
  const { app, temp, workspace } = setup();
  const gate = latch();
  try {
    await app.listen(0, '127.0.0.1');
    const main = app.threads.createThread({ title: '统筹', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const mate = app.workmates.create(main.id, { title: '开发', memberId: 'reviewer' }).thread;
    const reports: string[] = [];
    app.registry.mockDriver.handlers.set('writer', async input => {
      if (input.readOnly) {
        reports.push(input.prompt);
        return { text: '已核对实际证据' };
      }
      const watch = await input.onToolCall!('workmate_watch', { targetThreadId: mate.id, checkpoints: true, review: true,
        instructions: '逐节点检查金额合计' }) as { observerThreadId: string; targetThreadId: string };
      assert.equal(watch.observerThreadId, main.id);
      assert.equal(watch.targetThreadId, mate.id);
      await input.onToolCall!('workmate_send', { threadId: mate.id, body: '继续开发并在节点一提交证据' });
      return { text: '已安排' };
    });
    let checkpointPublished = false;
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      const file = path.join(input.cwd, 'report.csv');
      fs.writeFileSync(file, 'amount\n17\n');
      const checkpoint = { key: 'phase-1', title: '阶段一', summary: '写入第一笔', paths: ['report.csv'] };
      const first = await input.onToolCall!('workmate_checkpoint', checkpoint);
      const retried = await input.onToolCall!('workmate_checkpoint', checkpoint);
      assert.deepEqual(retried, first);
      checkpointPublished = true;
      // Changing the draft immediately after reporting must leave the checkpoint snapshot intact.
      fs.writeFileSync(file, 'amount\n17\n29\n');
      await gate.promise;
      return { text: '两笔都已交付' };
    });

    await app.threads.sendUserMessage({ threadId: main.id, body: '让开发搭档执行，我在这里按节点检查并验收' });
    await until(() => assert.equal(reports.length, 1));
    assert.equal(checkpointPublished, true);
    assert.equal(app.workmates.execution(mate.id)?.turnStatus, 'running');
    assert.match(reports[0], /阶段一/);
    assert.match(reports[0], /amount\\n17\\n/);
    const checkpointFiles = JSON.parse(reports[0].split('节点证据快照：')[1]);
    assert.equal(checkpointFiles.find((file:{path:string})=>file.path==='report.csv')?.content,'amount\n17\n');
    assert.equal(app.workmates.watches(main.id)[0].targetMessageId, app.workmates.execution(mate.id)?.id);
    gate.resolve();
    await until(() => assert.equal(reports.length, 2));
    assert.match(reports[1], /本次执行已完成/);
    assert.match(reports[1], /29/);
    assert.equal(app.workmates.flows(main.id).filter(flow => flow.kind === 'checkpoint').length, 1);
    assert.equal(app.workmates.flows(main.id).filter(flow => flow.kind === 'review').length, 1);
    assert.equal(app.workmates.watches(main.id)[0].status, 'finished');
  } finally { gate.resolve(); await app.close(); fs.rmSync(temp, { recursive: true, force: true }); }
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

test('Existing conversations get a default Mate and any original message can be forwarded to a sibling', async () => {
  const { app, temp } = setup();
  try {
    const work = app.threads.createThread({ title: '旧工作', activeOwnerMemberId: 'writer' });
    const another = app.threads.createThread({ title: '旧资料', activeOwnerMemberId: 'writer' });
    const { url } = await app.listen(0, '127.0.0.1');
    const boot = await (await fetch(url + '/api/v2/bootstrap')).json();
    assert.deepEqual(new Set(boot.mates.filter((item: { isDefault: boolean }) => item.isDefault).map((item: { mainThreadId: string }) => item.mainThreadId)),
      new Set([work.id, another.id]));
    const createUrl = url + '/api/v2/threads/' + work.id + '/workmates';
    const created = await Promise.all([1, 2].map(async () => {
      const response = await fetch(createUrl, { method: 'POST' });
      assert.equal(response.status, 201);
      return (await response.json()).thread;
    }));
    assert.deepEqual(created.map(thread => thread.title).sort(), ['Mate 1', 'Mate 2']);
    assert.ok(created.every(thread => thread.activeOwnerMemberId === work.activeOwnerMemberId));
    const one = app.workmates.create(work.id, { title: '调研', memberId: 'reviewer' }).thread;
    const two = app.workmates.create(work.id, { title: '编稿', memberId: 'second' }).thread;
    const original = await app.threads.sendUserMessage({ threadId: one.id, body: '第一条确证信息' });
    await app.threads.sendUserMessage({ threadId: one.id, body: '后来发送的信息' });
    const endpoint = url + '/api/v2/threads/' + one.id + '/workmates/flow';
    const sent = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetThreadId: two.id, messageId: original.userMessage.id, eventId: 'old-message' }) });
    assert.equal(sent.status, 202);
    await until(() => assert.equal(app.workmates.flows(work.id)[0]?.status, 'applied'));
    const delivered = app.registry.mockDriver.recordedPrompts.findLast(prompt => prompt.memberId === 'second');
    assert.match(delivered!.prompt, /第一条确证信息/);
    assert.doesNotMatch(delivered!.prompt, /后来发送的信息/);
    const archive = app.workmates.familyHistory(two.id, one.id, original.userMessage.seq, original.userMessage.seq);
    assert.equal(archive.messages[0].body, '第一条确证信息');
  } finally { await app.close(); fs.rmSync(temp, { recursive: true, force: true }); }
});

test('Renaming the default Mate preserves its conversation and custom Mate titles', async () => {
  const { app, temp, options } = setup();
  let reopened: DuolaWorkApp | undefined;
  try {
    const main = app.threads.createThread({ title: '旧工作', activeOwnerMemberId: 'writer' });
    const defaultMate = app.workmates.create(main.id, { isDefault: true }).thread;
    app.threads.updateThread(defaultMate.id, { title: '主 Mate' });
    const message = app.threads.appendSystemMessage({ threadId: defaultMate.id, authorKind: 'agent', authorId: 'writer', body: '已有回复' });
    const customMate = app.workmates.create(main.id, { title: '主 Mate' }).thread;
    await app.close();

    reopened = new DuolaWorkApp(options);
    assert.equal(reopened.workmates.list(main.id).find(mate => mate.isDefault)?.thread.id, defaultMate.id);
    assert.equal(reopened.threads.getThread(defaultMate.id)?.title, 'Mate（默认）');
    assert.equal(reopened.threads.getMessage(message.id)?.body, '已有回复');
    assert.equal(reopened.threads.getThread(customMate.id)?.title, '主 Mate');
  } finally {
    await (reopened ?? app).close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('A handoff saved during a running task continues that step with a new member and its previous submission', async () => {
  const { app, temp } = setup();
  const gate = latch();
  let active: Promise<unknown> | undefined;
  try {
    const main = app.threads.createThread({ title: '主会话', activeOwnerMemberId: 'writer' });
    const mate = app.workmates.create(main.id, { title: '任务', memberId: 'writer' }).thread;
    app.registry.mockDriver.handlers.set('writer', async input => {
      if (input.scopeKey.startsWith('task_lead:')) return { text: '{"verdict":"accept","comments":"核对通过"}' };
      await gate.promise;
      return { text: '第一位成员留下的已完成草稿' };
    });
    let secondCalls = 0;
    app.registry.mockDriver.handlers.set('second', async input => {
      secondCalls++;
      assert.match(input.prompt, /第一位成员留下的已完成草稿/);
      assert.match(input.prompt, /按新口径继续/);
      return { text: '接力后的新版交付' };
    });
    const { initialRun } = app.tasks.createOrUpdateTask({ sourceThreadId: mate.id, leadMemberId: 'writer', title: '整理输入',
      spec: { goal: '整理任务', acceptanceCriteria: '交付正文' }, startImmediately: true });
    assert.ok(initialRun);
    active = app.tasks.driveRun(initialRun.id);
    const step = app.tasks.listSteps(initialRun.id)[0];
    assert.equal(step.status, 'running');
    assert.equal(app.tasks.queueMateStepUpdate(initialRun.id, step.id, '按新口径继续', 'second').queued, true);
    gate.resolve();
    await active;
    await until(() => assert.equal(app.tasks.getRun(initialRun.id)?.status, 'completed'));
    assert.equal(secondCalls, 1);
    assert.equal(app.tasks.getStep(step.id)?.assigneeMemberId, 'second');
    assert.equal(app.tasks.listSubmissions(step.id).length, 2);
  } finally { gate.resolve(); await active?.catch(() => {}); await app.close(); fs.rmSync(temp, { recursive: true, force: true }); }
});

test('Authorized revisions stay in the local drafting scope and stop after three reviewer rejections', async () => {
  const { app, temp, workspace } = setup();
  try {
    const thread = app.threads.createThread({ title: '主会话', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const mate = app.workmates.create(thread.id, { title: '验收', memberId: 'reviewer' }).thread;
    let rounds = 0;
    app.registry.mockDriver.handlers.set('writer', async input => {
      if (input.workspaceOnly) {
        rounds++;
        assert.notEqual(input.cwd, workspace);
        assert.equal(input.mcpServers?.length ?? 0, 0);
        fs.writeFileSync(path.join(input.cwd, 'report.md'), '# 第 ' + rounds + ' 版报告');
      }
      return { text: '报告已提交' };
    });
    app.registry.mockDriver.handlers.set('reviewer', async () => ({
      text: '验收未达标。<duolawork_verdict>{"verdict":"changes_requested","findings":"核对并补充一项口径"}</duolawork_verdict>'
    }));
    const first = await app.threads.sendUserMessage({ threadId: thread.id, body: '撰写报告' });
    app.workmates.watch({ mateThreadId: mate.id, targetMessageId: first.agentMessage.id, review: true, autoRework: true });
    await until(() => assert.ok(app.threads.listMessages(mate.id).some(message => message.body.includes('已到达 3 轮'))));
    const flows = app.workmates.flows(thread.id);
    assert.equal(flows.filter(flow => flow.kind === 'rework').length, 3);
    assert.equal(flows.filter(flow => flow.kind === 'review').length, 4);
    assert.equal(rounds, 3);
    assert.equal(fs.readFileSync(path.join(workspace, 'report.md'), 'utf8'), '# 第 3 版报告');
  } finally { await app.close(); fs.rmSync(temp, { recursive: true, force: true }); }
});

test('Main and Mate stage complete file trees and preserve binary, large, and concurrent changes', async () => {
  const { app, temp, workspace } = setup();
  const writerEntered = latch();
  const release = latch();
  let primary: Promise<unknown> | undefined;
  try {
    for (let i = 0; i < 110; i++) fs.writeFileSync(path.join(workspace, 'input-' + i + '.txt'), String(i));
    fs.writeFileSync(path.join(workspace, 'chart.png'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(workspace, 'obsolete.txt'), 'old');
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const mate = app.workmates.create(main.id, { title: 'Mate', memberId: 'reviewer' });
    app.registry.mockDriver.handlers.set('writer', async input => {
      assert.notEqual(input.cwd, workspace);
      assert.equal(fs.readFileSync(path.join(input.cwd, 'input-109.txt'), 'utf8'), '109');
      fs.writeFileSync(path.join(input.cwd, 'chart.png'), Buffer.from([4, 5, 6]));
      fs.writeFileSync(path.join(input.cwd, 'export.csv'), Buffer.alloc(800_000, 0x31));
      fs.writeFileSync(path.join(input.cwd, 'bundle.zip'), Buffer.from([20, 42, 0]));
      fs.unlinkSync(path.join(input.cwd, 'obsolete.txt'));
      writerEntered.resolve();
      await release.promise;
      return { text: '已交付' };
    });
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      fs.writeFileSync(path.join(input.cwd, 'chart.png'), Buffer.from([7, 8, 9]));
      fs.writeFileSync(path.join(input.cwd, 'obsolete.txt'), 'peer version');
      return { text: '已交付' };
    });
    primary = app.threads.sendUserMessage({ threadId: main.id, body: '请生成 CSV 和图表' });
    await Promise.race([writerEntered.promise, primary]);
    await app.threads.sendUserMessage({ threadId: mate.thread.id, body: '修订图表' });
    release.resolve();
    await primary;
    assert.deepEqual(fs.readFileSync(path.join(workspace, 'chart.png')), Buffer.from([7, 8, 9]));
    const [conflict] = app.workmates.workspaceConflicts(main.id);
    assert.deepEqual(fs.readFileSync(path.join(workspace, conflict.path)), Buffer.from([4, 5, 6]));
    assert.equal((await app.workmates.compareConflict(main.id, conflict.path)).proposed.editable, false);
    assert.deepEqual(fs.readFileSync(path.join(workspace, 'export.csv')), Buffer.alloc(800_000, 0x31));
    assert.deepEqual(fs.readFileSync(path.join(workspace, 'bundle.zip')), Buffer.from([20, 42, 0]));
    assert.equal(fs.readFileSync(path.join(workspace, 'obsolete.txt'), 'utf8'), 'peer version');
    assert.match(app.workmates.execution(main.id)!.body, /已有新改动，保留原件/);
  } finally {
    release.resolve();
    await primary?.catch(() => {});
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Natural assignments appear in the current or explicitly selected conversation and a blocked card does not delay another', async () => {
  const { app, temp, workspace } = setup();
  try {
    const { url } = await app.listen(0);
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const custom = app.workmates.create(main.id, { title: '调研', memberId: 'reviewer' }).thread;
    const scopes: string[] = [];
    app.registry.mockDriver.handlers.set('writer', async input => {
      if (input.scopeKey.startsWith('step:')) {
        scopes.push(input.scopeKey);
        if (input.prompt.includes('独立目标甲')) return { text: '<duolawork_blocked>等人确认数据口径</duolawork_blocked>' };
        assert.doesNotMatch(input.prompt, /独立目标甲/);
        return { text: '已交付第二项' };
      }
      return { text: '已派出三项。<duolawork_task>' + JSON.stringify([
        { title: '甲任务', goal: '独立目标甲' },
        { title: '乙任务', goal: '独立目标乙' },
        { title: '调研任务', goal: '独立目标丙', mateThreadId: '调研' }
      ]) + '</duolawork_task>' };
    });
    app.registry.mockDriver.handlers.set('reviewer', async () => ({ text: '调研交付' }));
    await app.threads.sendUserMessage({ threadId: main.id, body: '请异步派三个任务，其中第三个交给调研 Mate' });
    await until(() => {
      const byTitle = Object.fromEntries(app.tasks.listTasks().map(task => [task.title, task]));
      assert.equal(app.tasks.listRuns(byTitle['甲任务'].id)[0]?.status, 'waiting_user');
      assert.equal(app.tasks.listRuns(byTitle['乙任务'].id)[0]?.status, 'completed');
      assert.equal(app.tasks.listRuns(byTitle['调研任务'].id)[0]?.status, 'completed');
    });
    const family = await (await fetch(url + '/api/v2/threads/' + main.id + '/workmates')).json();
    assert.equal(family.tasks.find((task: any) => task.title === '甲任务').executionThreadId, main.id);
    assert.equal(family.tasks.find((task: any) => task.title === '乙任务').executionThreadId, main.id);
    assert.equal(family.tasks.find((task: any) => task.title === '调研任务').executionThreadId, custom.id);
    const cross = family.tasks.find((task: any) => task.title === '调研任务');
    assert.equal(cross.sourceThreadId, custom.id);
    assert.deepEqual(app.threads.listMessages(main.id).filter(message => message.taskCard?.taskId === cross.id)
      .map(message => message.taskCard!.kind), ['handoff']);
    assert.ok(app.threads.listMessages(custom.id).some(message => message.taskCard?.taskId === cross.id && message.taskCard?.kind === 'delivered'));
    assert.equal(new Set(scopes).size, 2);
  } finally {
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Task assignment stays in the selected main or Mate through clarification', async () => {
  const { app, temp, workspace } = setup();
  try {
    const { url } = await app.listen(0);
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const mate = app.workmates.create(main.id, { title: '调研', memberId: 'reviewer' }).thread;
    app.registry.mockDriver.handlers.set('reviewer', async input => {
      if (input.scopeKey.startsWith('step:')) return { text: '调研完成' };
      if (input.prompt.includes('确认范围为市场')) {
        return { text: '<duolawork_task>{"title":"调研交付","targetThreadId":"主会话","goal":"整理市场资料"}</duolawork_task>' };
      }
      return { text: '<duolawork_ask>{"title":"确认范围","questions":[{"question":"范围？","options":["市场","产品"]}]}</duolawork_ask>' };
    });
    app.registry.mockDriver.handlers.set('writer', async input => input.scopeKey.startsWith('step:')
      ? { text: '主会话交付完成' }
      : { text: '<duolawork_task>{"title":"主会话交付","goal":"完成方案"}</duolawork_task>' });
    const assign = (source: string, targetThreadId: string, memberId: string) => fetch(url + '/api/v2/threads/' + source + '/workmates/flow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetThreadId, memberId, eventId: source, body: '请立项', assignTask: true })
    });
    assert.equal((await assign(main.id, mate.id, 'reviewer')).status, 202);
    let questionId = '';
    await until(() => {
      questionId = app.threads.listMessages(mate.id).find(message => message.clarificationCard && message.turnStatus === 'completed')?.id ?? '';
      assert.ok(questionId);
    });
    await app.threads.sendUserMessage({ threadId: mate.id, body: '确认范围为市场', clarifyReply: { messageId: questionId, summary: '市场' } });
    assert.equal((await assign(mate.id, main.id, 'writer')).status, 202);
    await until(() => {
      const tasks = app.tasks.listTasks();
      for (const [title, origin, destination] of [['调研交付', main.id, mate.id], ['主会话交付', mate.id, main.id]]) {
        const task = tasks.find(item => item.title === title);
        assert.equal(task?.sourceThreadId, destination);
        assert.ok(app.threads.listMessages(origin).some(message => message.taskCard?.taskId === task!.id && message.taskCard.kind === 'handoff'));
        assert.ok(app.threads.listMessages(destination).some(message => message.taskCard?.taskId === task!.id && message.taskCard.kind === 'delivered'));
      }
    });
  } finally {
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Main and Mate share folders, versioned documents and material links within their group', async () => {
  const { app, temp, workspace } = setup();
  try {
    const { url } = await app.listen(0);
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'writer', workspacePath: workspace });
    const mate = app.workmates.create(main.id, { title: '编辑', memberId: 'reviewer' }).thread;
    const unrelated = app.threads.createThread({ title: 'Other', activeOwnerMemberId: 'writer' });
    const folder = app.space.createFolder({ threadId: mate.id, title: '共享文档' });
    const doc = app.space.createDocument({ threadId: mate.id, folderId: folder.id, title: '说明.md', content: '第一版' });
    assert.equal(app.space.getFolderPath(main.id, folder.id), '共享文档');
    assert.equal(app.space.readMaterialForAgent(main.id, 'document', doc.id).content, '第一版');
    assert.throws(() => app.space.readMaterialForAgent(unrelated.id, 'document', doc.id), /资料不存在/);
    const write = (base: number, content: string) => app.space.saveOrUpdateDocumentForAgent({
      threadId: main.id, documentId: doc.id, title: doc.title, content, folderId: folder.id, expectedBaseVersion: base, writerId: 'writer'
    });
    assert.equal(write(1, '第二版').artifact.headVersion, 2);
    assert.throws(() => write(1, '过期写入'), /文档已更新/);
    const { task } = app.tasks.createOrUpdateTask({
      sourceThreadId: main.id, leadMemberId: 'writer', title: '审阅文档', startImmediately: false, spec: { goal: '审阅' }
    });
    app.space.associateMaterialWithTask({ threadId: mate.id, kind: 'document', id: doc.id, taskId: task.id, role: 'input' });
    assert.match(app.space.getTaskLinkedMaterialsDigest(task.id, main.id), /说明.md/);
    const readSpace = async (threadId: string) => (await fetch(url + '/api/v2/threads/' + threadId + '/space')).json();
    const [mainSpace, mateSpace] = await Promise.all([readSpace(main.id), readSpace(mate.id)]);
    assert.deepEqual(mainSpace, mateSpace);
    assert.equal(mainSpace.items.filter((item: any) => item.id === doc.id).length, 1);
    assert.equal(mainSpace.items.find((item: any) => item.id === doc.id).version, 2);
    assert.equal(mainSpace.tasks.find((item: any) => item.id === task.id).executionThreadId, main.id);
    const { task: mateTask } = app.tasks.createOrUpdateTask({
      sourceThreadId: mate.id, leadMemberId: 'reviewer', title: '更新共享目录', startImmediately: false, spec: { goal: '修改内容' }
    });
    assert.equal(mateTask.spec.workspaceRepoPath, workspace);
    app.space.deleteFolder(folder.id);
    assert.equal(app.space.listSpace(mate.id).items.find(item => item.id === doc.id)?.folderId, null);
  } finally {
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Remote wake-up configuration is persisted per member and can be disabled', async () => {
  const { app, temp, options } = setup();
  let reopened: DuolaWorkApp | undefined;
  try {
    app.db.upsertMember({ id: 'remote', name: 'Remote', platformId: 'antigravity', driverKind: 'remote-bridge', location: 'remote-bridge',
      status: 'ready', statusMessage: '', config: { remoteMode: 'native-runtime' },
      capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: false, maxConcurrentRuns: 1 } });
    const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'remote' });
    const { url } = await app.listen(0);
    const endpoint = url + '/api/v2/members/remote/remote-observer';
    const save = (values: object) => fetch(endpoint, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
    assert.equal((await save({ sshHost: '-oBad', command: '/opt/bin/agy' })).status, 400);
    assert.equal((await save({ sshHost: 'remote-host', command: '/opt/bin/agy' })).status, 200);
    assert.equal(app.workmates.list(main.id)[0].canObserve, true);
    reopened = new DuolaWorkApp(options);
    assert.deepEqual(reopened.db.getRemoteObserver('remote'), { sshHost: 'remote-host', command: '/opt/bin/agy' });
    assert.equal((await save({ enabled: false })).status, 200);
    assert.equal(reopened.workmates.list(main.id)[0].canObserve, false);
  } finally {
    await reopened?.close();
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Solo workspace main thread skips staging, preserves native session resume, and acknowledges Prefer: respond-async immediately', async () => {
  const { app, temp, workspace } = setup();
  const entered = latch();
  const gate = latch();
  try {
    fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello\n');
    const main = app.threads.createThread({ title: 'Solo Workspace', activeOwnerMemberId: 'writer', workspacePath: workspace });
    // Creating the untouched default Mate when viewing the workspace must not enable staging on solo main chats.
    assert.equal(app.workmates.list(main.id).length, 1);
    assert.equal(app.workmates.stagingWorkspacePath(main.id), null);

    const seen: Array<{ cwd: string; nativeSessionId: string }> = [];
    app.registry.mockDriver.handlers.set('writer', async input => {
      seen.push({ cwd: input.cwd, nativeSessionId: input.nativeSessionId });
      if (seen.length === 1) {
        entered.resolve();
        await gate.promise;
      }
      return { text: `reply-${seen.length}` };
    });

    const { url } = await app.listen(0, '127.0.0.1');
    const res = await fetch(`${url}/api/v2/threads/${main.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' },
      body: JSON.stringify({ body: 'first turn', idempotencyKey: 'solo-async-1' })
    });
    assert.equal(res.status, 202);
    const ack = await res.json();
    assert.ok(ack.messageId);

    await entered.promise;
    gate.resolve();
    await until(() => {
      const done = app.threads.listMessages(main.id).filter(m => m.authorKind === 'agent' && m.turnStatus === 'completed');
      assert.equal(done.length, 1);
    });

    await app.threads.sendUserMessage({ threadId: main.id, body: 'second turn', idempotencyKey: 'solo-async-2' });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].cwd, workspace);
    assert.equal(seen[1].cwd, workspace);
    assert.equal(seen[1].nativeSessionId, seen[0].nativeSessionId);
  } finally {
    gate.resolve();
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('stageWorkMateWorkspaceAsync skips build caches and returns null cleanly when file or byte limits are exceeded', async () => {
  const { app, temp, workspace } = setup();
  try {
    fs.mkdirSync(path.join(workspace, '.deriveddata', 'Build'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.deriveddata', 'Build', 'huge.bin'), Buffer.alloc(1024, 0xaa));
    fs.mkdirSync(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'export const ok = true;\n');

    const staged = await stageWorkMateWorkspaceAsync(app.db, 'att-skip-caches', workspace, 'Mate');
    assert.ok(staged);
    assert.equal(fs.existsSync(path.join(staged.cwd, 'src', 'app.ts')), true);
    assert.equal(fs.existsSync(path.join(staged.cwd, '.deriveddata')), false);
    assert.equal(fs.existsSync(path.join(staged.cwd, 'node_modules')), false);
    await staged.clearAsync();

    fs.writeFileSync(path.join(workspace, 'src', 'extra.ts'), 'export const extra = true;\n');
    const overFiles = await stageWorkMateWorkspaceAsync(app.db, 'att-over-files', workspace, 'Mate', {
      maxFiles: 1,
      maxTotalBytes: 1024 * 1024,
      maxSingleFileBytes: 1024 * 1024
    });
    assert.equal(overFiles, null);
    assert.equal(app.db.getSetting('workmate.stage:att-over-files', null), null);

    const overBytes = await stageWorkMateWorkspaceAsync(app.db, 'att-over-bytes', workspace, 'Mate', {
      maxFiles: 100,
      maxTotalBytes: 10,
      maxSingleFileBytes: 1024 * 1024
    });
    assert.equal(overBytes, null);
    assert.equal(app.db.getSetting('workmate.stage:att-over-bytes', null), null);
  } finally {
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
