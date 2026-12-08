import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { Notifications } from '../src/server/notifications.js';
import { NodeUpgradePackages } from '../src/server/node-upgrade.js';
import { downloadNodeBundle, NODE_BOOT_WINDOW_MS, NODE_BUNDLE_PATH } from '../src/node-runner/updater.js';
import { supervise } from '../src/node-runner/supervisor.js';
import type { WorkbenchNotice } from '../src/shared/notification-types.js';

const capabilities = { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 };

async function eventually<T>(check: () => T | Promise<T>, timeout = 9_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(35);
  } while (Date.now() < end);
  throw new Error('Expected state did not arrive');
}

async function makeApp(t: import('node:test').TestContext, options: ConstructorParameters<typeof DuolaWorkApp>[0] = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-phase3-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'),
    agentHubDir: root, autoImportAgentHub: false, ...options });
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, app };
}

test('Allowlisted notifications use persistent deduplication, quiet hours and data-free summaries', async t => {
  const { app } = await makeApp(t);
  const notices: WorkbenchNotice[] = [];
  const outbound: Record<string, unknown>[] = [];
  let now = Date.parse('2026-01-03T23:59:00Z');
  const gateway = () => new Notifications(app.db, event => notices.push(event), async args => { outbound.push(args); },
    'https://work.example.test', () => now);
  const original = gateway();
  original.setSettings({ enabled: true, browser: true, cooldownMinutes: 1, dndStart: '23:30', dndEnd: '06:00',
    timezone: 'UTC', connectorId: 'fixture', connectorTool: 'send_text', connectorFormat: 'feishu' });
  assert.equal(original.settings.cooldownMinutes, 15);
  const privateData = 'Bearer fixture-private-text /Users/example/private.js xoxb-test';
  const approval = (id: string) => ({ type: 'approval.created', threadId: 'fixture-thread',
    payload: { id, kind: 'secret', title: privateData, detail: privateData } });
  original.handleEvent(approval('a'), () => false);
  assert.equal(notices.length, 0);
  now = Date.parse('2026-01-04T06:00:00Z');
  original.handleEvent(approval('a'), () => false);
  gateway().handleEvent(approval('a'), () => false);
  gateway().handleEvent(approval('b'), () => false);
  original.handleEvent({ type: 'thread.activity', payload: privateData }, () => true);
  original.handleEvent({ type: 'task.step_updated', payload: privateData }, () => true);
  original.handleEvent({ type: 'task.run_delivered', taskId: 'once', runId: 'skip' }, () => false);
  assert.equal(notices.length, 1);
  assert.match(notices[0].href, /thread=fixture-thread&card=a/);
  now += 900_001;
  original.handleEvent(approval('b'), () => false);
  original.handleEvent({ type: 'task.run_delivered', taskId: 'scheduled', runId: 'done', threadId: 'scheduled-thread' }, () => true);
  const message = (status: string, duration: number) => ({ type: 'thread.message_updated', threadId: 'interactive',
    payload: { id: status + duration, attemptId: 'turn', authorKind: 'agent', turnStatus: status, body: privateData,
      createdAt: new Date(now - duration).toISOString(), updatedAt: new Date(now).toISOString() } });
  original.handleEvent(message('completed', 10_000), () => false);
  original.handleEvent(message('completed', 310_000), () => false);
  original.handleEvent(message('failed', 10), () => false);
  const offline = (duration: number) => [{ id: 'node-test', status: 'offline' as const,
    offlineSince: new Date(now - duration).toISOString(), name: privateData }];
  original.inspectNodes(offline(119_999) as never, new Set(['node-test']));
  original.inspectNodes(offline(120_000) as never, new Set(['unattached']));
  assert.equal(notices.length, 5);
  original.inspectNodes(offline(120_000) as never, new Set(['node-test']));
  const reset = new Date(now + 3_600_000).toISOString();
  const quota = (remainingFraction: number, resetTime = reset) => ({ status: 'ok' as const, memberId: 'quota-fixture',
    provider: 'codex' as const, fetchedAt: reset, groups: [{ name: privateData, buckets: [{ id: 'weekly',
      name: privateData, remainingFraction, resetTime, window: 'weekly', remainingAmount: null }] }] });
  original.inspectQuota(quota(0.21));
  original.inspectQuota(quota(0.2));
  now += 901_000;
  gateway().inspectQuota(quota(0.19));
  assert.equal(notices.length, 7);
  original.inspectQuota(quota(0.10, new Date(now + 10_000_000).toISOString()));
  assert.equal(notices.length, 8);
  assert.equal(outbound.length, notices.length);
  const payload = JSON.stringify({ notices, outbound });
  assert.doesNotMatch(payload, /fixture-private-text|private\.js|xoxb-test/);
  assert.match(payload, /work\.example\.test\/\?thread=fixture-thread/);
  assert.match(payload, /msg_type/);
});

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifestFor = (targetCommit: string, bytes: Buffer | string) => ({
  targetCommit, expectedSha256: hash(bytes), sizeBytes: Buffer.byteLength(bytes)
});

test('Single-use signed upgrade ticket is bound to the target node and verifies direction, size and digest', async t => {
  const { root } = await makeApp(t);
  const bytes = 'export default 1;\n';
  const commit = 'abcdef1';
  await fs.writeFile(path.join(root, 'index.mjs'), bytes);
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifestFor(commit, bytes)));
  let now = Date.now();
  const packages = new NodeUpgradePackages(root, commit, () => now);
  const request = packages.issue('node-a');
  const address = 'https://fixture.example.test';
  const ticket = new URL(request.bundleUrl, address);
  const tampered = new URL(ticket);
  tampered.searchParams.set('signature', '0'.repeat(64));
  assert.equal(packages.take(tampered, 'node-a'), null);
  assert.equal(packages.take(ticket, 'node-b'), null);
  assert.equal(packages.take(ticket, 'node-a')?.toString(), bytes);
  assert.equal(packages.take(ticket, 'node-a'), null);
  const expired = packages.issue('node-a');
  now += 91_000;
  assert.equal(packages.take(new URL(expired.bundleUrl, address), 'node-a'), null);

  const fakeFetch: typeof fetch = async () => new Response(bytes);
  await assert.rejects(downloadNodeBundle({ ...request, sizeBytes: 1 }, address, root, 'fixture', fakeFetch), /size mismatch/);
  await assert.rejects(downloadNodeBundle({ ...request, sizeBytes: 99 }, address, root, 'fixture', fakeFetch), /size mismatch/);
  const incorrect = 'f'.repeat(64);
  await assert.rejects(downloadNodeBundle({ ...request, expectedSha256: incorrect }, address, root, 'fixture', fakeFetch), /SHA-256 mismatch/);
  await assert.rejects(fs.stat(path.join(root, 'releases', incorrect, 'index.mjs.tmp')), { code: 'ENOENT' });
  await assert.rejects(downloadNodeBundle({ ...request, bundleUrl: 'https://wrong.example.test' + NODE_BUNDLE_PATH },
    address, root, 'fixture', fakeFetch), /Unsafe/);
  await downloadNodeBundle(request, address, root, 'fixture', fakeFetch);
  assert.equal(await fs.readFile(path.join(root, 'releases', request.expectedSha256, 'index.mjs'), 'utf8'), bytes);
});

test('Supervised runner upgrades across real WebSocket and HTTP, drains an active turn and rolls back bad startups', { timeout: 85_000 }, async t => {
  assert.equal(NODE_BOOT_WINDOW_MS, 30_000);
  const bundle = await fs.readFile('dist/node-runner/index.mjs', 'utf8');
  const built = JSON.parse(await fs.readFile('dist/node-runner/manifest.json', 'utf8'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-node-upgrade-'));
  const web = path.join(root, 'web');
  const releases = path.join(root, 'node-runner');
  const upgradeDir = path.join(root, 'supervised');
  await fs.mkdir(releases);
  const { app } = await makeApp(t, { staticWebDir: web, buildInfo: { id: 'fixture', version: '3.0.0', commit: 'aabbcc1' } });
  const put = async (target: string, js: string) => {
    await fs.writeFile(path.join(releases, 'index.mjs'), js);
    await fs.writeFile(path.join(releases, 'manifest.json'), JSON.stringify(manifestFor(target, js)));
  };
  const makeBundle = (target: string) => bundle.replace(
    new RegExp('var nodeCommit = true \\? "' + built.targetCommit + '"'), 'var nodeCommit = true ? "' + target + '"');
  const baseline = path.join(root, 'baseline.mjs');
  await fs.writeFile(baseline, makeBundle('aabbcc0'));
  const entry = path.join(root, 'entry.mjs');
  await fs.writeFile(entry, `
    import { readFileSync } from 'node:fs';
    import { DuolaWorkNodeRunner } from './baseline.mjs';
    const cfg = JSON.parse(readFileSync(process.argv[3]));
    const child = new DuolaWorkNodeRunner({ ...cfg, mockDriver: { runTurn: async () => {
      await new Promise(resolve => setTimeout(resolve, 750));
      return { text: 'settled before restart', providerUsage: { observable: false } };
    } } });
    child.bindUpgradeSupervisor();
    await child.start();
    process.on('SIGTERM', () => void child.close().finally(() => process.exit()));
  `);
  const { url } = await app.listen(0, '127.0.0.1');
  const { code } = app.nodeHub.createPairingCode({ kind: 'local' });
  const { node, nodeToken } = app.nodeHub.pairNode({ code, kind: 'local', name: 'Isolated updater fixture' });
  const config = path.join(root, 'node.json');
  await fs.writeFile(config, JSON.stringify({ serverUrl: url, nodeToken, kind: 'local', name: node.name,
    members: [{id:'test-worker',name:'Worker',platformId:'mock',localDriverKind:'mock'}], allowWorkspaceBrowse:true,allowedWorkspaceRoots:[root], outboxPath: path.join(root, 'outbox.json') }), { mode: 0o600 });
  const window = process.env.DUOLAWORK_REAL_UPGRADE_WINDOW ? NODE_BOOT_WINDOW_MS : 1_000;
  const stop = supervise(upgradeDir, entry, ['--config', config], window);
  try {
    await eventually(() => app.nodeHub.getNode(node.id)?.supportsUpgrade);
    assert.equal(app.nodeHub.getNode(node.id)?.commit, 'aabbcc0');
    await put('aabbcc1', makeBundle('aabbcc1'));
    const turn = app.nodeHub.runTurn(node.id, { attemptId: 'fixture-turn', cwd: root, scopeKey: 'fixture',
      nativeSessionId: 'fixture', prompt: 'fixture', member: { id: 'test-worker', name: 'Worker', driverKind: 'remote-node',
        config: { localDriverKind: 'mock' }, platformId: 'mock', capabilities, location: 'local-node',
        status: 'ready', statusMessage: '', nodeId: node.id, createdAt: '', updatedAt: '' } });
    const upgrade = () => fetch(url + '/api/v2/nodes/' + node.id + '/upgrade', { method: 'POST' });
    assert.equal((await upgrade()).status, 202);
    await eventually(() => app.nodeHub.getNode(node.id)?.upgradeState === 'draining');
    assert.equal((await turn).text, 'settled before restart');
    await eventually(() => app.nodeHub.getNode(node.id)?.upgradeState === 'succeeded', window + 7000);
    const stable = JSON.parse(await fs.readFile(path.join(upgradeDir, 'current.json'), 'utf8'));
    assert.equal(stable.previous, entry);
    assert.equal(app.nodeHub.getNode(node.id)?.commit, 'aabbcc1');
    // Update the fixture controller manifest as a new control-plane build would.
    for (const [commit, js] of [['aabbcc2', 'process.exit(17)'], ['aabbcc3', 'setInterval(() => {}, 100);']]) {
      app.nodeHub.requiredCommit = commit;
      await put(commit, js);
      // Exercise the HTTP package route with a matching manifest/build.
      (app as unknown as { nodePackages: NodeUpgradePackages }).nodePackages = new NodeUpgradePackages(releases, commit);
      assert.equal((await upgrade()).status, 202);
      await eventually(() => app.nodeHub.getNode(node.id)?.upgradeState === 'rolled_back', window + 7000);
      assert.equal(app.nodeHub.getNode(node.id)?.commit, 'aabbcc1');
      assert.equal(JSON.parse(await fs.readFile(path.join(upgradeDir, 'current.json'), 'utf8')).active, stable.active);
    }
  } finally {
    stop();
    await eventually(() => !app.nodeHub.isNodeOnline(node.id));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Mobile cloud session jumps to cards, queues a message and revokes devices; desktop renders multi-node states', { timeout: 35_000 }, async t => {
  const { app } = await makeApp(t, { staticWebDir: path.resolve('dist/web'),
    auth: { required: true, publicOrigins: ['https://work.example.test'] } });
  const member = app.db.upsertMember({ id: 'phase3-fixture', name: '本机测试成员', platformId: 'codex',
    location: 'local', driverKind: 'codex-app-server', status: 'ready', statusMessage: '', config: {}, capabilities });
  app.db.setSetting('duolabase', { enabled: false });
  const mock = new MockDriver();
  app.registry.register({
    kind: 'codex-app-server', checkHealth: () => mock.checkHealth(), ensureSession: input => mock.ensureSession(input),
    runTurn: (input, event) => mock.runTurn(input, event), reconcileAttempt: (m, attempt) => mock.reconcileAttempt(m, attempt),
    abortTurn: () => mock.abortTurn()
  });
  const home = app.threads.createThread({ title: '项目工作台', activeOwnerMemberId: member.id });
  const approvalThread = app.threads.createThread({ title: '手机待确认对话', activeOwnerMemberId: member.id, permissionMode: 'approval_required' });
  app.space.createDocument({ threadId: approvalThread.id, title: '项目阅读材料.md', content: '手机上可以阅读这份报告。' });
  let turns = 0;
  mock.handlers.set(member.id, async input => {
    if (++turns > 1) return { text: '队列已执行' };
    const approved = await input.onApproval?.({
      kind: 'command', title: '确认发布测试', summary: '执行本轮文件检查', detail: 'git status --short',
      options: [{ id: 'yes', label: '允许这一次', allow: true }, { id: 'no', label: '拒绝', allow: false }]
    });
    if (approved === 'yes') {
      await input.onToolCall?.('user_secret_request', { label: '输入临时访问码', reason: '测试临时输入' });
    }
    return { text: '已完成验证' };
  });
  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  const sockets: WebSocket[] = [];
  const login = async (page: import('playwright').Page, deviceName: string) => {
    const { code } = app.auth.createMagicCode('login', { deviceName });
    const result = await page.request.post(url + '/api/v2/auth/magic-login', { data: { code } });
    assert.equal(result.status(), 200);
    return (await result.json()).session.id as string;
  };
  const captures = process.env.DUOLAWORK_PHASE3_CAPTURES;
  const shot = async (page: import('playwright').Page, name: string) => {
    if (captures) await page.screenshot({ path: path.join(captures, name + '.png') });
  };
  try {
    assert.equal((await fetch(url + '/api/v2/mobile/status')).status, 401);
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mobileSession = await login(page, '验收手机');
    await page.goto(url + '/?thread=' + home.id);
    await page.getByRole('heading', { name: '项目工作台', level: 1 }).waitFor();
    const turn = app.threads.sendUserMessage({ threadId: approvalThread.id, body: '触发独立审批' });
    const status = page.getByTestId('mobile-control');
    const pending = status.getByRole('button', { name: '1 项待确认' });
    await pending.waitFor();
    await status.getByRole('button', { name: '1 项正在运行' }).waitFor();
    await pending.click();
    await page.getByRole('heading', { name: '手机待确认对话', level: 1 }).waitFor();
    const approval = page.getByTestId('turn-approval');
    const allow = approval.getByRole('button', { name: '允许这一次' });
    await allow.waitFor();
    assert.ok((await allow.boundingBox())!.height >= 44);
    const composer = page.locator('.chat-composer textarea');
    await composer.fill('结算后处理下一条');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByRole('region', { name: '待送达消息' }).getByText('结算后处理下一条').waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const headerFits = await page.locator('.comm-thread-actions').evaluate(node => node.getBoundingClientRect().right <= innerWidth);
    assert.ok(headerFits);
    await shot(page, 'mobile-approval-queue-light');
    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
      document.documentElement.style.colorScheme = 'dark';
    });
    await shot(page, 'mobile-approval-queue-dark');
    await page.evaluate(() => {
      document.documentElement.classList.remove('dark');
      document.documentElement.style.colorScheme = 'light';
    });
    await allow.click();
    const secret = approval.getByRole('textbox', { name: '输入临时访问码' }).or(approval.locator('input[type=password]'));
    await secret.waitFor();
    assert.ok((await secret.boundingBox())!.height >= 44);
    await shot(page, 'mobile-private-input-light');
    await secret.fill('fixture-one-time-value');
    await approval.getByRole('button', { name: '提交' }).click();
    await turn;
    await page.getByText('队列已执行', { exact: true }).waitFor();
    await page.getByRole('button', { name: '展开协作空间' }).click();
    await page.getByText('项目阅读材料.md', { exact: true }).click();
    await page.getByText('手机上可以阅读这份报告。', { exact: true }).waitFor();
    await shot(page, 'mobile-material-light');
    const clarify = app.threads.appendSystemMessage({ threadId: home.id, authorKind: 'agent', authorId: member.id, body: '请确认工作范围' });
    app.db.sqlite.prepare('UPDATE v2_thread_messages SET clarification_card_json=? WHERE id=?').run(JSON.stringify({
      title: '请确认工作范围', questions: [{ id: 'scope', question: '处理哪份文件？', options: ['报告', '清单'] }]
    }), clarify.id);
    await page.goto(url + '/?thread=' + approvalThread.id);
    await page.getByTestId('mobile-control').getByRole('button', { name: '1 项待确认' }).click();
    const clarifyCard = page.getByTestId('clarification-card');
    const dispatch = clarifyCard.getByRole('button', { name: '确认并派发任务' });
    await dispatch.waitFor();
    assert.ok((await dispatch.boundingBox())!.height >= 44);
    await shot(page, 'mobile-clarification-light');
    const streamConnected = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v2/events' && response.ok());
    await page.goto(url + '/?view=members');
    await streamConnected;
    await page.getByTestId('settings-tab-mobile').click();
    const quiet = page.getByLabel('免打扰开始');
    await quiet.fill('23:30');
    await page.getByLabel('免打扰结束').fill('06:30');
    await page.getByLabel('启用通知').check();
    await page.getByRole('button', { name: '保存通知设置' }).click();
    await page.getByText('已保存', { exact: true }).waitFor();
    await page.getByTestId('settings-tab-mobile')
      .evaluate(el => el.scrollIntoView({ block: 'start' }));
    await shot(page, 'mobile-notifications-light');
    assert.equal(app.db.getSetting<{ dndStart: string }>('notifications', { dndStart: '' }).dndStart, '23:30');
    await page.context().grantPermissions(['notifications'], { origin: url });
    const displayedNotices: Array<{ title: string; target: string }> = [];
    await page.exposeFunction('recordWorkbenchNotice', (title: string, target: string) => {
      displayedNotices.push({ title, target });
    });
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/workbench-notifications.js');
      await navigator.serviceWorker.ready;
      // Observe Chrome's notification request independently of OS delivery settings.
      const { recordWorkbenchNotice } = window as unknown as {
        recordWorkbenchNotice: (title: string, target: string) => Promise<void>;
      };
      ServiceWorkerRegistration.prototype.showNotification = (title, options) =>
        recordWorkbenchNotice(title, String(options?.data ?? ''));
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    });
    const settings = await (await page.request.get(url + '/api/v2/settings/notifications')).json();
    assert.equal((await page.request.put(url + '/api/v2/settings/notifications', {
      data: { ...settings, browser: true, dndStart: '', dndEnd: '' }
    })).status(), 200);
    app.threads.emit({ type: 'approval.created', threadId: home.id, payload: { id: 'notice-only', kind: 'command' } });
    const systemNotice = await eventually(() => displayedNotices.find(notice => notice.target.includes('card=notice-only')));
    assert.match(systemNotice.title, /待确认/);
    assert.match(systemNotice.target, /card=notice-only/);


    for (const [name, commit] of [['Mac Studio', app.nodeHub.requiredCommit], ['Gemini ACP 测试节点', 'aabbcc0']]) {
      const pair = app.nodeHub.createPairingCode();
      const { node, nodeToken } = app.nodeHub.pairNode({ code: pair.code, name });
      const ws = new WebSocket(url.replace('http:', 'ws:') + '/api/v2/nodes/ws', {
        headers: { Authorization: 'Bearer ' + nodeToken }
      });
      sockets.push(ws);
      await once(ws, 'open');
      ws.on('message', buffer => {
        const message = JSON.parse(String(buffer));
        if (message.type === 'node.ping') ws.send(JSON.stringify({ type: 'node.pong', ts: message.ts }));
        if (message.type === 'node.upgrade') {
          ws.send(JSON.stringify({ type: 'node.upgrade_state', state: 'draining', targetCommit: message.targetCommit }));
        }
        if (message.type === 'member.quota') {
          ws.send(JSON.stringify({ type: 'rpc.result', ok: true, reqId: message.reqId, result: {
            memberId: message.memberId, provider: 'antigravity', status: 'ok', fetchedAt: new Date().toISOString(),
            groups: [{ name: 'Gemini Models', buckets: [{ id: 'five-hours', name: '5h', window: '5h',
              remainingFraction: .67, remainingAmount: null, resetTime: new Date(Date.now() + 7200_000).toISOString() }] }]
          } }));
        }
      });
      ws.send(JSON.stringify({ type: 'node.hello', name, commit, version: '3.0.0', hostName: name.replaceAll(' ', '-'),
        supportsUpgrade: true, supportsMemberQuota: true, nodeVersion: '24.6.0', platform: 'linux',
        drivers: ['acp-stdio'], activeAttempts: ['fixture'], members: commit === 'aabbcc0' ? [
          { id: 'fixture-gemini', name: 'Gemini 测试成员', localDriverKind: 'acp-stdio',
            platformId: 'antigravity', config: { command: 'agy' } }
        ] : [] }));
      await eventually(() => app.nodeHub.getNode(node.id)?.heartbeatLatencyMs !== undefined);

    }
    for (const theme of ['light', 'dark'] as const) {
      const desktop = await browser.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: theme });
      await desktop.addInitScript(value => localStorage.setItem('dw2-theme', value), theme);
      await login(desktop, '控制端');
      await desktop.goto(url + '/?view=members');
      const nodes = desktop.getByTestId('execution-node-card');
      if (theme === 'light') await nodes.last().getByRole('button', { name: '一键更新' }).click();
      await nodes.last().getByText('等待回合结束').waitFor();
      await nodes.last().getByText(/67%/).waitFor();
      assert.equal(await nodes.last().locator('.node-quota').evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
      await nodes.first().scrollIntoViewIfNeeded();
      await nodes.last().scrollIntoViewIfNeeded();
      assert.equal(await nodes.count(), 2);
      assert.ok(await desktop.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (captures) await nodes.first().locator('xpath=ancestor::*[@data-slot="frame"][1]')
        .screenshot({ path: path.join(captures, 'desktop-nodes-' + theme + '.png') });
      if (theme === 'light') {
        await desktop.getByTestId('settings-tab-mobile').click();
        const sessionRow = desktop.locator('.settings-row').filter({ hasText: '验收手机' });
        await sessionRow.getByRole('button', { name: '下线' }).click();
        await eventually(async () => (await page.request.get(url + '/api/v2/mobile/status')).status() === 401);
        assert.equal(app.auth.isSessionActive(mobileSession), false);
      }
      await desktop.close();
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await browser.close();
  }
});
