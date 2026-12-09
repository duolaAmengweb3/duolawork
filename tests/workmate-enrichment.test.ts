import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DuolaWorkApp } from '../src/server/app.js';
import { THREAD_READ_NAMES, isReadOnlyDynamicTool } from '../src/server/thread-tools.js';
import { workMateEvidence } from '../src/server/workmate-evidence.js';

function setup() {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-enrichment-'))), workspace = path.join(temp, 'workspace');
  fs.mkdirSync(workspace);
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'test.sqlite'), filesDir: path.join(temp, 'files'), autoImportAgentHub: false });
  for (const id of ['main', 'a', 'b', 'c']) app.db.upsertMember({ id, name: id, platformId: 'mock', driverKind: 'mock', location: 'local', status: 'ready', statusMessage: '', config: {}, capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 } });
  const main = app.threads.createThread({ title: '主', activeOwnerMemberId: 'main', workspacePath: workspace });
  const mates = ['a', 'b', 'c'].map(id => app.workmates.create(main.id, { title: id, memberId: id }).thread);
  return { app, temp, workspace, main, mates, async close() { await app.close(); fs.rmSync(temp, { recursive: true, force: true }); } };
}
function latch() { let resolve!: () => void; const promise = new Promise<void>(r => resolve = r); return { promise, resolve }; }
async function until(fn: () => void) { let last: unknown; for (let i = 0; i < 200; i++) { try { fn(); return; } catch (e) { last = e; } await delay(10); } throw last; }
function selected(view: ReturnType<DuolaWorkApp['workmates']['briefView']>) { return view.briefs.find(b => b.id === view.selectedId)!; }

test('G01 / AC03,05,09,10: concurrent writes merge, disagreements survive, role swaps and independent cards never gate', async () => {
  const s = setup(), { app, main, mates } = s;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const first = selected(app.workmates.briefs.update(main.id, { goal: '交付表格', constraints: ['保留来源'] }));
    const post = (id: string, patch: object) => fetch(`${url}/api/v2/threads/${id}/workmates/brief`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ briefId: first.id, baseVersion: first.version, ...patch }) });
    const responses = await Promise.all([post(main.id, { goal: '交付 CSV', decisions: ['无需额外审批'] }), post(mates[0].id, { goal: '交付 XLSX', constraints: ['金额保留两位'] })]);
    assert.deepEqual(responses.map(r => r.status), [200, 200]);
    const view = app.workmates.briefView(main.id), brief = selected(view);
    assert.ok(view.notes.some(n => n.kind === 'conflict' && n.details.incoming === '交付 XLSX'));
    assert.deepEqual(brief.constraints.map(i => i.text), ['保留来源', '金额保留两位']);
    const shared = app.workmates.scopeTools(main.id); assert.match(shared, /金额保留两位/);
    app.workmates.briefs.update(mates[0].id, { assignments: [main, ...mates].map((t, i) => ({ threadId: t.id, focus: String(i), roleTag: i === 1 ? '统筹' : '执行', dependsOn: i > 1 ? [mates[0].id] : [] })) });
    assert.equal(selected(app.workmates.briefView(main.id)).assignments.length, 4);
    const independent = selected(app.workmates.briefs.update(mates[1].id, { create: true, goal: '独立研究', constraints: ['仅第二任务'] }));
    assert.notEqual(independent.id, brief.id);
    assert.doesNotMatch(app.workmates.scopeTools(mates[1].id), /金额保留两位/);
    assert.doesNotMatch(app.workmates.scopeTools(main.id), /仅第二任务/);
    const item = selected(app.workmates.briefView(main.id)).constraints[0];
    app.workmates.briefs.update(main.id, { removeItem: { field: 'constraints', id: item.id } });
    assert.ok(!selected(app.workmates.briefView(main.id)).constraints.some(i => i.id === item.id));
    const other = app.threads.createThread({ title: '其他组', activeOwnerMemberId: 'main' });
    await assert.rejects(async () => app.workmates.briefs.update(other.id, { briefId: first.id, goal: '越组' }), /不属于/);
  } finally { await s.close(); }
});

test('G02 / AC01,02,11: native supplement and background synchronization never stop, duplicate turns or add background bubbles', async () => {
  const s = setup(), { app, main, mates } = s, gate = latch(); let running: Promise<unknown> | undefined;
  try {
    await app.listen(0, '127.0.0.1');
    app.workmates.briefs.update(main.id, { goal: '任务', constraints: ['原要求'] });
    const steers: string[] = [];
    (app.registry.mockDriver as any).steerTurn = async (_m: unknown, _a: unknown, body: string) => { steers.push(body); return 'steered'; };
    let aborts = 0; app.registry.mockDriver.abortTurn = async () => { aborts++; return true; };
    app.registry.mockDriver.handlers.set('a', async (_input, onEvent) => { onEvent?.({ kind: 'delta', text: '进行中' }); await gate.promise; assert.equal(aborts, 0); return { text: '完成' }; });
    running = app.threads.sendUserMessage({ threadId: mates[0].id, body: '开始' });
    await until(() => assert.equal(app.registry.mockDriver.recordedPrompts.length, 1));
    const count = app.threads.listMessages(mates[0].id).length;
    app.workmates.briefs.update(main.id, { constraints: ['新增口径'] });
    await until(() => assert.ok(steers.some(p => p.includes('新增口径'))));
    assert.equal(app.threads.listMessages(mates[0].id).length, count);
    app.workmates.send({ sourceThreadId: main.id, targetThreadId: mates[0].id, eventId: 'explicit', body: '顺手补充' });
    await until(() => assert.equal(app.workmates.flows(main.id)[0].usedSteer, true));
    assert.equal(app.registry.mockDriver.recordedPrompts.length, 1);
    const steeredUserBubble = app.threads.listMessages(mates[0].id).filter(m => m.authorKind === 'user').at(-1)!;
    assert.equal(steeredUserBubble.body, '顺手补充');
    assert.doesNotMatch(steeredUserBubble.body, /"mainThreadId"|\[共享协作卡\]/);
    gate.resolve(); await running;
    assert.equal(app.workmates.flows(main.id)[0].completed, true);
  } finally { gate.resolve(); await running?.catch(() => {}); await s.close(); }
});

test('G02,03 / AC02,06: no steer support queues naturally, lazy models work, old completions only warn', async () => {
  const s = setup(), { app, main, mates } = s, gate = latch(); let running: Promise<unknown> | undefined;
  try {
    await app.listen(0, '127.0.0.1');
    app.workmates.briefs.update(main.id, { goal: '原目标' });
    let turns = 0; const prompts: string[] = [];
    app.registry.mockDriver.handlers.set('a', async input => { prompts.push(input.prompt); if (++turns === 1) await gate.promise; return { text: '已交付' }; });
    running = app.threads.sendUserMessage({ threadId: mates[0].id, body: '原工作' });
    await until(() => assert.equal(turns, 1));
    const sent = app.workmates.send({ sourceThreadId: main.id, targetThreadId: mates[0].id, eventId: 'queued', body: '补充' });
    app.workmates.briefs.update(main.id, { constraints: ['最新要求'] });
    await delay(30); assert.equal(turns, 1); assert.equal(app.workmates.flows(main.id)[0].status, 'queued');
    gate.resolve(); await running;
    await until(() => assert.equal(app.workmates.flows(main.id)[0].completed, true));
    assert.match(prompts[1], /最新要求/);
    const basis = app.workmates.flows(main.id).find(f => f.id === sent.id)!;
    app.workmates.briefs.update(main.id, { constraints: ['后来改口'] });
    const old = app.workmates.flows(main.id).find(f => f.id === sent.id)!;
    assert.equal(old.completed, true); assert.ok(old.currentBriefVersion! > basis.briefVersion!);
    app.workmates.briefs.update(mates[0].id, { constraints: ['Mate 反向补充'] });
    await app.threads.sendUserMessage({ threadId: main.id, body: '继续' });
    assert.match(app.registry.mockDriver.recordedPrompts.at(-1)!.prompt, /Mate 反向补充/);
  } finally { gate.resolve(); await running?.catch(() => {}); await s.close(); }
});

test('Ambiguous native steer is visible and never automatically replayed or stopped', async () => {
  const s = setup(), { app, main, mates } = s, gate = latch(); let running: Promise<unknown> | undefined;
  try {
    await app.listen(0, '127.0.0.1'); let calls = 0;
    (app.registry.mockDriver as any).steerTurn = async () => { calls++; return 'delivery_unconfirmed'; };
    app.registry.mockDriver.handlers.set('a', async () => { await gate.promise; return { text: '完成' }; });
    running = app.threads.sendUserMessage({ threadId: mates[0].id, body: '开始' });
    await until(() => assert.equal(app.registry.mockDriver.recordedPrompts.length, 1));
    app.workmates.send({ sourceThreadId: main.id, targetThreadId: mates[0].id, eventId: 'unknown', body: '补充' });
    await until(() => assert.equal(app.workmates.flows(main.id)[0].deliveryUnconfirmed, true));
    for (let i = 0; i < 4; i++) app.workmates.tick();
    gate.resolve(); await running; await delay(30);
    assert.equal(calls, 1); assert.equal(app.registry.mockDriver.recordedPrompts.length, 1);
    assert.equal(app.workmates.flows(main.id)[0].deliveryUnconfirmed, true);
  } finally { gate.resolve(); await running?.catch(() => {}); await s.close(); }
});

test('G03 / AC11: cursors acknowledge the exact supplied version; budgets and broken/disabled enrichment never gate normal chat', async () => {
  const s = setup(), { app, main } = s, gate = latch(); let running: Promise<unknown> | undefined;
  try {
    await app.listen(0, '127.0.0.1');
    const brief = selected(app.workmates.briefs.update(main.id, { goal: '初版' }));
    app.registry.mockDriver.handlers.set('main', async () => { await gate.promise; return { text: '好' }; });
    running = app.threads.sendUserMessage({ threadId: main.id, body: '开始' });
    await until(() => assert.equal(app.registry.mockDriver.recordedPrompts.length, 1));
    app.workmates.briefs.update(main.id, { constraints: ['进行中新增'] });
    gate.resolve(); await running;
    assert.equal(app.workmates.briefView(main.id).seenByThread[main.id].version, brief.version);
    assert.match(app.workmates.scopeTools(main.id), /进行中新增/);
    app.workmates.briefs.update(main.id, { title: '长'.repeat(10000), goal: '长'.repeat(15000), constraints: ['重'.repeat(10000)], note: { summary: '新'.repeat(10000) } });
    const context = app.workmates.scopeTools(main.id);
    assert.ok(Buffer.byteLength(context) <= 6144); assert.match(context, /truncated/); assert.match(context, /workmate_context/);
    app.db.setSetting('workmate.enrichment.enabled', false);
    assert.equal(app.workmates.briefView(main.id).enabled, false);
    await app.threads.sendUserMessage({ threadId: main.id, body: '关掉增强后照常' });
    app.db.setSetting('workmate.enrichment.enabled', true);
    app.workmates.briefs.context = () => { throw new Error('injected store error'); };
    await app.threads.sendUserMessage({ threadId: main.id, body: '存储故障照常' });
    assert.equal(app.threads.listMessages(main.id).at(-1)?.turnStatus, 'completed');
  } finally { gate.resolve(); await running?.catch(() => {}); await s.close(); }
});

test('AC07,08: review sees real Git changes and full-read tools, staleness stays advisory and explicit re-review works', async () => {
  const s = setup(), { app, main, mates, workspace } = s;
  try {
    await app.listen(0, '127.0.0.1');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
    git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'test');
    fs.writeFileSync(path.join(workspace, 'result.csv'), 'amount\n1\n'); git('add', '.'); git('commit', '-m', 'base');
    fs.writeFileSync(path.join(workspace, 'result.csv'), 'amount\n2\n');
    fs.writeFileSync(path.join(workspace, '.env'), 'TOKEN=must-not-inline');
    const evidence = workMateEvidence(workspace); assert.equal(evidence.available, true); assert.match(evidence.diffStat, /result.csv/); assert.doesNotMatch(evidence.excerpt, /must-not-inline/);
    const original = selected(app.workmates.briefs.update(main.id, { goal: '核对金额', constraints: ['合计等于 2'] }));
    const reviewView = () => app.workmates.briefView(main.id, original.id);
    app.registry.mockDriver.handlers.set('main', async () => ({ text: '交付 result.csv' }));
    app.registry.mockDriver.handlers.set('a', async input => {
      assert.equal(input.readOnly, true); assert.match(input.prompt, /合计等于 2/); assert.match(input.prompt, /result.csv/); assert.match(input.prompt, /工作区 Git/);
      assert.equal(input.prompt.match(/\[共享协作卡\]/g)?.length ?? 0, 0);
      assert.equal(input.prompt.match(/"briefContext":/g)?.length ?? 0, 1);
      assert.doesNotMatch(input.prompt, /\[review_snapshot\]/);
      assert.ok(input.dynamicTools?.some(t => t.name === 'workmate_context'));
      assert.doesNotMatch(input.prompt, /无关任务约束/);
      await input.onToolCall!('workmate_context', { threadId: main.id, briefId: original.id });
      assert.ok(!input.dynamicTools?.some(t => t.name === 'workmate_brief_update'));
      return { text: '验收通过，金额为 2' };
    });
    const done = await app.threads.sendUserMessage({ threadId: main.id, body: '核对产物' });
    app.workmates.watch({ observerThreadId: mates[0].id, targetMessageId: done.agentMessage.id, review: true });
    app.workmates.briefs.update(main.id, { create: true, goal: '主会话另一个任务', constraints: ['无关任务约束 主'] });
    const observerOther = selected(app.workmates.briefs.update(mates[0].id, { create: true, goal: '观察侧另一个任务', constraints: ['无关任务约束 观察侧'] }));
    await until(() => assert.equal(reviewView().notes.filter(n => n.kind === 'review').length, 1));
    const reviewPromptMsg = app.threads.listMessages(mates[0].id).find(m => m.authorKind === 'user' && m.body.includes('独立验收实际产物'));
    assert.ok(reviewPromptMsg);
    assert.doesNotMatch(reviewPromptMsg!.body, /\[review_snapshot\]/);
    assert.equal(app.workmates.briefView(mates[0].id).selectedId, observerOther.id);
    let review = reviewView().notes.find(n => n.kind === 'review')!; assert.equal(review.stale, false);
    app.workmates.briefs.update(main.id, { briefId: original.id, assignments: [{ threadId: main.id, focus: '执行', roleTag: '执行' }, { threadId: mates[0].id, focus: '统筹', roleTag: '统筹' }] });
    assert.equal(reviewView().notes.find(n => n.id === review.id)?.stale, false);
    fs.writeFileSync(path.join(workspace, 'result.csv'), 'amount\n3\n'); await delay(760);
    assert.equal(reviewView().notes.find(n => n.id === review.id)?.stale, true);
    app.workmates.reviewAgain(main.id, String(review.details.flowId));
    await until(() => assert.equal(reviewView().notes.filter(n => n.kind === 'review').length, 2));
    app.workmates.briefs.update(main.id, { briefId: original.id, decisions: ['增加来源核对'] });
    assert.ok(reviewView().notes.filter(n => n.kind === 'review').every(n => n.stale));
    await app.threads.sendUserMessage({ threadId: main.id, body: '直接采用现有结论并继续' });
    assert.equal(app.threads.listMessages(main.id).at(-1)?.turnStatus, 'completed');
  } finally { await s.close(); }
});

test('Foreground turns overtake queued background observations without aborting the current run', async () => {
  const s = setup(), { app, main, mates } = s, gate = latch(); const pending: Promise<unknown>[] = [];
  try {
    await app.listen(0, '127.0.0.1');
    const order: string[] = [];
    app.registry.mockDriver.handlers.set('main', async input => { order.push(input.readOnly ? 'background' : input.prompt.includes('前台消息') ? 'foreground' : 'first'); if (order.length === 1) await gate.promise; return { text: '完成' }; });
    const a = app.threads.sendUserMessage({ threadId: main.id, body: '占用槽位' }); pending.push(a);
    await until(() => assert.equal(order.length, 1));
    const bg = app.threads.createThread({ title: 'background', activeOwnerMemberId: 'main' });
    const fg = app.threads.createThread({ title: 'foreground', activeOwnerMemberId: 'main' });
    pending.push(app.threads.sendUserMessage({ threadId: bg.id, body: '检查', workMate: 'observe' }));
    await delay(20);
    pending.push(app.threads.sendUserMessage({ threadId: fg.id, body: '前台消息' }));
    await delay(20); assert.deepEqual(order, ['first']); gate.resolve(); await Promise.all(pending);
    assert.deepEqual(order, ['first', 'foreground', 'background']);
  } finally { gate.resolve(); await Promise.allSettled(pending); await s.close(); }
});

test('Audit fixes: read-only turns never get steered, tool whitelist & defense-in-depth hold, no-op/resolve/review/null inputs & Chinese/unborn Git evidence behave cleanly', async () => {
  const s = setup(), { app, temp, main, mates } = s, gate = latch(); let obsRun: Promise<unknown> | undefined;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const brief = selected(app.workmates.briefs.update(main.id, { goal: '稳定口径' }));

    // 1. Read-only observe turn never receives steered writes or background brief steers; writes queue cleanly until observe finishes.
    const steers: string[] = [];
    (app.registry.mockDriver as any).steerTurn = async (_m: unknown, _a: unknown, body: string) => { steers.push(body); return 'steered'; };
    const seenModes: Array<{ readOnly?: boolean; prompt: string }> = [];
    app.registry.mockDriver.handlers.set('a', async input => {
      seenModes.push({ readOnly: input.readOnly, prompt: input.prompt });
      if (input.readOnly) await gate.promise;
      return { text: input.readOnly ? '巡检完成' : '已写代码' };
    });
    obsRun = app.threads.sendUserMessage({ threadId: mates[0].id, body: '只读核对', workMate: 'observe', workMateBriefId: brief.id });
    await until(() => assert.equal(seenModes.length, 1));
    assert.equal(seenModes[0].readOnly, true);
    app.workmates.briefs.update(main.id, { constraints: ['等待观察结束后执行'] });
    const queuedWrite = app.workmates.send({ sourceThreadId: main.id, targetThreadId: mates[0].id, eventId: 'write-after-obs', body: '开始写入产物' });
    await delay(40);
    assert.equal(steers.length, 0);
    gate.resolve(); await obsRun;
    await until(() => assert.equal(seenModes.length, 2));
    assert.equal(Boolean(seenModes[1].readOnly), false);
    assert.match(seenModes[1].prompt, /开始写入产物/);
    await until(() => assert.equal(app.workmates.flows(main.id).find(f => f.id === queuedWrite.id)?.completed, true));

    // 2. Read-only dynamic tool whitelist covers workmate read tools without polluting THREAD_READ_NAMES, and sandbox rejects toolPolicy=none writes.
    assert.equal(THREAD_READ_NAMES.has('workmate_context'), false);
    assert.equal(isReadOnlyDynamicTool('workmate_context'), true);
    assert.equal(isReadOnlyDynamicTool('workmate_file_read'), true);
    assert.equal(isReadOnlyDynamicTool('workmate_material_read'), true);
    assert.equal(isReadOnlyDynamicTool('workmate_brief_update'), false);
    assert.equal(isReadOnlyDynamicTool('workmate_send'), false);
    const roClaims = app['sandbox'].issueScopedToken({ principalKind: 'thread_owner', memberId: 'main', attemptId: 'att_ro', threadId: main.id, toolPolicy: 'none' });
    await assert.rejects(() => app.tasks.scopedToolExecutor!(roClaims, 'workmate_brief_update', { goal: '越权' }), /只读回合/);
    await assert.rejects(() => app.tasks.scopedToolExecutor!(roClaims, 'workmate_send', { threadId: mates[0].id, body: 'hi' }), /只读回合/);
    const roCtx = await app.tasks.scopedToolExecutor!(roClaims, 'workmate_context', { threadId: main.id }) as any;
    assert.ok(roCtx.collaboration);

    // 3. No-op update does not steer running writable turns; conflict resolution & review notes don't bump version or add phantom findings; [null] doesn't throw TypeError.
    const g2 = latch(); steers.length = 0;
    app.registry.mockDriver.handlers.set('a', async input => { seenModes.push({ readOnly: input.readOnly, prompt: input.prompt }); await g2.promise; return { text: 'done' }; });
    const run2 = app.threads.sendUserMessage({ threadId: mates[0].id, body: '执行中', workMateBriefId: brief.id });
    await until(() => assert.equal(seenModes.length, 3));
    const curBrief = selected(app.workmates.briefView(main.id));
    app.workmates.briefs.update(main.id, { briefId: curBrief.id, goal: curBrief.goal });
    await delay(30);
    assert.equal(steers.length, 0);
    assert.equal(selected(app.workmates.briefView(main.id)).version, curBrief.version);
    g2.resolve(); await run2;

    app.workmates.briefs.update(main.id, { briefId: curBrief.id, goal: '方向A' });
    const vMid = selected(app.workmates.briefView(main.id)).version;
    app.workmates.briefs.update(mates[0].id, { briefId: curBrief.id, baseVersion: curBrief.version, goal: '方向B' });
    const conflictNote = app.workmates.briefView(main.id).notes.find(n => n.kind === 'conflict')!;
    assert.ok(conflictNote && selected(app.workmates.briefView(main.id)).version > vMid);
    const vBeforeResolve = selected(app.workmates.briefView(main.id)).version;
    app.workmates.briefs.update(main.id, { briefId: curBrief.id, resolveNoteIds: [conflictNote.id] });
    const resolvedView = app.workmates.briefView(main.id);
    assert.equal(selected(resolvedView).version, vBeforeResolve);
    assert.equal(resolvedView.notes.some(n => n.kind === 'finding' && n.summary.includes('已核对')), false);

    const reviewRes = await fetch(`${url}/api/v2/threads/${main.id}/workmates/notes`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'review', summary: '人工复核通过', snapshotDigest: 'dig-manual' })
    });
    assert.equal(reviewRes.status, 200);
    const reviewBody = await reviewRes.json();
    assert.equal(reviewBody.notes.at(-1).kind, 'review');
    assert.equal(selected(reviewBody).version, vBeforeResolve);

    const nullRes = await fetch(`${url}/api/v2/threads/${main.id}/workmates/brief`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ constraints: [null, 123, { text: '有效条目' }] })
    });
    assert.equal(nullRes.status, 200);
    const nullBody = await nullRes.json();
    assert.ok(selected(nullBody).constraints.some((c: any) => c.text === '有效条目'));

    // 4. Git evidence handles unborn HEAD repos and untracked Chinese filenames cleanly.
    const unborn = path.join(temp, 'unborn'); fs.mkdirSync(unborn);
    execFileSync('git', ['init'], { cwd: unborn, stdio: 'pipe' });
    fs.writeFileSync(path.join(unborn, '渠道分析报告.md'), '初始内容');
    const ev1 = workMateEvidence(unborn);
    assert.equal(ev1.available, true);
    assert.ok(ev1.files.some(f => f.path === '渠道分析报告.md' && typeof f.sha256 === 'string'));
    await delay(760);
    fs.writeFileSync(path.join(unborn, '渠道分析报告.md'), '更新内容');
    const ev2 = workMateEvidence(unborn);
    assert.notEqual(ev2.digest, ev1.digest);
  } finally { gate.resolve(); await obsRun?.catch(() => {}); await s.close(); }
});
