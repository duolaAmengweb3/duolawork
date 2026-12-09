import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { emptyUnobservableUsage, type TurnExecutionResult, type TurnStreamEvent } from '../src/server/drivers/types.js';

test('Live and restored desktop/phone conversations show consecutive steers before their one reply and follow large output without overriding manual scroll', { timeout: 35_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-steer-display-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'), agentHubDir: root,
    autoImportAgentHub: false, staticWebDir: path.resolve('dist/web') });
  app.db.setSetting('duolabase', { enabled: false });
  const mock = new MockDriver();
  let emit!: (event: TurnStreamEvent) => void;
  let finish!: (result: TurnExecutionResult) => void;
  let runs = 0, steers = 0;
  let first: Promise<unknown> | undefined;
  let browser: import('playwright').Browser | undefined;
  t.after(async () => {
    finish?.({ text: '测试清理', nativeSessionId: 'controlled-steer-session', nativeTurnId: null, providerUsage: emptyUnobservableUsage() });
    await first?.catch(() => {});
    await browser?.close(); await app.close(); await fs.rm(root, { recursive: true, force: true });
  });
  app.registry.register({ kind: 'codex-app-server', checkHealth: () => mock.checkHealth(), ensureSession: input => mock.ensureSession(input),
    reconcileAttempt: (member, attempt) => mock.reconcileAttempt(member, attempt), abortTurn: () => mock.abortTurn(),
    steerTurn: async () => { steers++; return 'steered'; },
    runTurn: async (_input, onEvent) => {
      runs++; emit = onEvent!; emit({ kind: 'started' }); emit({ kind: 'delta', text: '正在回答原问题。' });
      return new Promise(resolve => { finish = resolve; });
    } });
  app.db.upsertMember({ id: 'm', name: '插话测试', platformId: 'codex', driverKind: 'codex-app-server', location: 'local', config: {}, status: 'ready', statusMessage: '',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 } });
  const thread = app.threads.createThread({ title: '插话显示回归', activeOwnerMemberId: 'm', permissionMode: 'full_access' });
  const { url } = await app.listen(0, '127.0.0.1');
  first = app.threads.sendUserMessage({ threadId: thread.id, body: '先回答原问题' });
  let startupError: unknown;
  void first.catch(error => { startupError = error; });
  const until = Date.now() + 5000;
  while (!finish) {
    if (startupError) throw startupError;
    assert.ok(Date.now() < until, 'Controlled driver should start');
    await delay(10);
  }
  const replyId = app.threads.activeTurnMessage(thread.id)!.id;
  browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url);
    await page.locator('#' + replyId).waitFor();
    const inserted: string[] = [];
    for (const body of ['插入第一条补充要求', '再插入第二条补充要求']) {
      const input = page.locator('.chat-composer textarea');
      await input.fill(body); await input.press('Enter');
      await page.getByText(body, { exact: true }).waitFor();
      const message = app.threads.listMessages(thread.id).find(m => m.authorKind === 'user' && m.body === body)!;
      assert.equal(message.replyMessageId, replyId);
      inserted.push(message.id);
    }
    const expectOrder = async () => {
      const ids = await page.locator('.messages-scroll .chat-message[id]').evaluateAll(nodes => nodes.map(node => node.id));
      assert.ok(ids.indexOf(inserted[0]) < ids.indexOf(inserted[1]));
      assert.ok(ids.indexOf(inserted[1]) < ids.indexOf(replyId));
      assert.equal(ids.filter(id => id === replyId).length, 1);
    };
    await expectOrder();
    const atBottom = () => page.waitForFunction(() => {
      const el = document.querySelector('.messages-scroll')!;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 5;
    });
    emit({ kind: 'delta', text: ('\n\n按补充继续回答。'.repeat(250)) + '\n\nSTREAM_BURST_END' });
    await page.getByText('STREAM_BURST_END', { exact: true }).waitFor();
    await atBottom();
    await page.locator('.messages-scroll').evaluate(el => { el.scrollTop = 0; });
    await page.getByRole('button', { name: '滚动到底部', exact: true }).waitFor();
    emit({ kind: 'delta', text: '\n\nUSER_IS_READING_HISTORY' });
    await page.getByText('USER_IS_READING_HISTORY', { exact: true }).waitFor();
    assert.ok(await page.locator('.messages-scroll').evaluate(el => el.scrollTop < 100));
    await page.getByRole('button', { name: '滚动到底部', exact: true }).click();
    await atBottom();
    const text = ('已根据两条插话完成回答。\n\n'.repeat(220)) + 'FINAL_REPLY_END';
    finish({ text, nativeSessionId: 'controlled-steer-session', nativeTurnId: null, providerUsage: emptyUnobservableUsage() });
    await first;
    await page.getByText('FINAL_REPLY_END', { exact: true }).waitFor();
    await atBottom();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.reload();
      await page.locator('#' + replyId).waitFor();
      await expectOrder();
    }
    assert.equal(runs, 1);
    assert.equal(steers, 2);
    assert.equal(app.threads.listMessages(thread.id).filter(m => m.authorKind === 'agent').length, 1);
  } finally {
    finish?.({ text: '测试清理', nativeSessionId: 'controlled-steer-session', nativeTurnId: null, providerUsage: emptyUnobservableUsage() });
    await first.catch(() => {});
    await browser.close();
  }
});
