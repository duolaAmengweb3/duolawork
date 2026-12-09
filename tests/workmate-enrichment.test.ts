import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DuolaWorkApp } from '../src/server/app.js';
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
