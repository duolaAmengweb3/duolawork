import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron, chromium } from 'playwright';
import type { WebContentsView } from 'electron';
import { DuolaWorkApp } from '../src/server/app.js';
import { AcpStdioDriver } from '../src/server/drivers/acp-driver.js';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { emptyUnobservableUsage, type TurnExecutionResult } from '../src/server/drivers/types.js';
import type { DispatchAttemptRecord, MemberRecord } from '../src/shared/types.js';

async function eventually<T>(read: () => T | undefined | null | false, timeoutMs = 5000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= end) throw new Error('Expected state did not arrive');
    await delay(10);
  }
}

test('Auto-steer retries automatically as soon as the active turn emits started', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-auto-steer-retry-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'), agentHubDir: root, autoImportAgentHub: false });
  app.db.setSetting('duolabase', { enabled: false });
  const mock = new MockDriver();
  let steerable = false;
  let steerAttempts = 0;
  let startedResolve!: () => void;
  const startedGate = new Promise<void>(resolve => { startedResolve = resolve; });
  let finishTurn!: (value: TurnExecutionResult) => void;
  app.registry.register({
    kind: 'codex-app-server',
    checkHealth: () => mock.checkHealth(),
    ensureSession: input => mock.ensureSession(input),
    reconcileAttempt: (member, attempt) => mock.reconcileAttempt(member, attempt),
    abortTurn: () => mock.abortTurn(),
    steerTurn: async () => {
      steerAttempts++;
      return steerable ? 'steered' : 'queued';
    },
    runTurn: async (_input, onEvent) => {
      await startedGate;
      steerable = true;
      onEvent?.({ kind: 'started' });
      return new Promise(resolve => { finishTurn = resolve; });
    }
  });
  const member = app.db.upsertMember({
    id: 'steer-retry-member', name: '启动重试测试', platformId: 'codex', location: 'local',
    driverKind: 'codex-app-server', status: 'ready', statusMessage: '', config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });
  const thread = app.threads.createThread({ title: '自动插话重试', activeOwnerMemberId: member.id });
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true }); });

  const firstRun = app.threads.sendUserMessage({ threadId: thread.id, body: '第一条任务' });
  await eventually(() => app.threads.activeTurnMessage(thread.id));

  // Send follow-up while driver is still preparing (before `started` / steerable).
  const queueId = app.threads.queue.enqueue(thread.id, { body: '趁热追问一句', autoDeliver: true });
  await eventually(() => steerAttempts >= 1);
  assert.equal(app.threads.queue.snapshot(thread.id).items[0]?.id, queueId);
  assert.equal(app.threads.queue.snapshot(thread.id).items[0]?.status, 'queued');

  // Now turn becomes steerable and emits `started` -> must auto-retry without waiting for turn end.
  startedResolve();
  await eventually(() => app.threads.listMessages(thread.id).find(m => m.body === '趁热追问一句'));
  assert.equal(app.threads.queue.snapshot(thread.id).items.length, 0);
  assert.equal(steerAttempts, 2);

  finishTurn({ text: '已按追问完成', nativeSessionId: 'steer-retry-sess', nativeTurnId: null, providerUsage: emptyUnobservableUsage() });
  await firstRun;
});

test('AcpStdioDriver steerTurn returns immediately on handoff and preserves chained steer usage', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-acp-steer-handoff-'));
  const agyPath = path.join(root, 'agy');
  await fs.writeFile(agyPath, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const write = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
let activePromptId = null;
let step = 0;
let timer = null;
rl.on('line', line => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return write({ id, result: { agentCapabilities: { loadSession: true } } });
  if (method === 'session/new') return write({ id, result: { sessionId: 'steer-sess' } });
  if (method === 'session/prompt') {
    step++;
    if (activePromptId !== null) {
      clearTimeout(timer);
      write({ id: activePromptId, result: { stopReason: 'end_turn' } });
    }
    activePromptId = id;
    const myStep = step;
    write({ method: 'session/update', params: { sessionId: 'steer-sess', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: myStep === 1 ? 'FIRST ' : myStep === 2 ? 'SECOND ' : 'THIRD_FINAL' } } } });
    if (myStep >= 3) {
      timer = setTimeout(() => {
        write({ id: myStep === step ? activePromptId : id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } } });
        activePromptId = null;
      }, 350);
    }
  }
});
`, { mode: 0o755 });

  const driver = new AcpStdioDriver();
  t.after(async () => { await driver.close(); await fs.rm(root, { recursive: true, force: true }); });
  const member: MemberRecord = {
    id: 'acp-steer-test', name: 'Gemini (ACP)', platformId: 'antigravity', location: 'local', driverKind: 'acp-stdio',
    status: 'ready', statusMessage: '',
    config: { command: agyPath, defaultCwd: root },
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  const attempt = { id: 'attempt_acp_steer' } as DispatchAttemptRecord;

  let started = false;
  const runPromise = driver.runTurn({
    attemptId: attempt.id,
    member,
    scopeKey: 'thr_acp_steer',
    cwd: root,
    nativeSessionId: '',
    prompt: 'turn 1',
    timeoutMs: 15_000,
    permissionMode: 'full_access'
  }, ev => { if (ev.kind === 'started') started = true; });
  await eventually(() => started);
  // Wait briefly until first delta chunk arrives so #1 is definitely active inside fake agy.
  await delay(30);

  const t1 = Date.now();
  const s2 = await driver.steerTurn(member, attempt, 'turn 2');
  assert.equal(s2, 'steered');
  assert.ok(Date.now() - t1 < 400, 'steerTurn must return right when #1 hands off instead of waiting for #2 completion');

  await delay(30);
  const t2 = Date.now();
  const s3 = await driver.steerTurn(member, attempt, 'turn 3');
  assert.equal(s3, 'steered');
  assert.ok(Date.now() - t2 < 400, 'chained steerTurn #3 must return immediately too');

  const res = await runPromise;
  assert.match(res.text, /THIRD_FINAL/);
  assert.equal(res.providerUsage?.totalTokens, 165);
  assert.equal(res.providerUsage?.inputTokens, 120);
  assert.equal(res.providerUsage?.outputTokens, 45);
});

test('PreviewWorkspace skips external confirmation in full_access and remembers allow_origin per thread', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-preview-approval-'));
  let promptCount = 0;
  const app = new DuolaWorkApp({
    dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'), agentHubDir: root, autoImportAgentHub: false,
    previewNative: async () => ({ url: 'https://flow.google.com/project/1', revision: 3, targetStamp: 'btn', label: 'New project' })
  });
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true }); });
  const member = app.db.upsertMember({
    id: 'preview-perm-member', name: 'Preview Perm', platformId: 'codex', location: 'local', driverKind: 'mock',
    status: 'ready', statusMessage: '', config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });

  // 1. full_access skips confirm() completely when agentEnabled === true.
  const fullThread = app.threads.createThread({ title: 'Full Access Preview', activeOwnerMemberId: member.id, permissionMode: 'full_access' });
  await app.preview.tool(fullThread.id, 'preview_open', { url: 'https://flow.google.com/' }, 'full_access', async () => {
    promptCount++;
    return 'deny';
  });
  await app.preview.tool(fullThread.id, 'preview_act', { action: 'click', targetId: 'a_1' }, 'full_access', async () => {
    promptCount++;
    return 'deny';
  });
  await app.preview.tool(fullThread.id, 'preview_evaluate', { expression: 'document.title' }, 'full_access', async () => {
    promptCount++;
    return 'deny';
  });
  assert.equal(promptCount, 0);
  app.preview.update(fullThread.id, { agentEnabled: false });
  await assert.rejects(app.preview.tool(fullThread.id, 'preview_status', {}, 'full_access'), /没有预览浏览器权限/);

  // 2. approval_required offers allow_origin and remembers it for the origin in that thread.
  const askThread = app.threads.createThread({ title: 'Ask Preview', activeOwnerMemberId: member.id, permissionMode: 'approval_required' });
  app.preview.update(askThread.id, { agentEnabled: true });
  let askPrompts = 0;
  await app.preview.tool(askThread.id, 'preview_open', { url: 'https://flow.google.com/' }, 'approval_required', async card => {
    askPrompts++;
    assert.ok(card.options.some(o => o.id === 'allow_origin' && o.allow));
    return 'allow_origin';
  });
  assert.equal(askPrompts, 1);
  // Same origin skips further confirmation.
  await app.preview.tool(askThread.id, 'preview_act', { action: 'click', targetId: 'a_1' }, 'approval_required', async () => {
    askPrompts++;
    return 'deny';
  });
  await app.preview.tool(askThread.id, 'preview_evaluate', { expression: 'document.title' }, 'approval_required', async () => {
    askPrompts++;
    return 'deny';
  });
  assert.equal(askPrompts, 1);
  // Navigating to a different origin still asks.
  await assert.rejects(
    app.preview.tool(askThread.id, 'preview_open', { url: 'https://other.example.test/' }, 'approval_required', async () => {
      askPrompts++;
      return 'deny';
    }),
    /未获批准/
  );
  assert.equal(askPrompts, 2);
});

test('preview-dom ignores invisible reCAPTCHA v3 badges and legal footer while still blocking visible challenges', async t => {
  const { inspectPreview } = createRequire(import.meta.url)('../desktop/preview-dom.cjs') as { inspectPreview: (cmd: unknown) => any };
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  // 1. Invisible reCAPTCHA Enterprise badge + offscreen hidden bframe + legal footer -> MUST NOT false positive.
  await page.setContent(`<!doctype html><title>Flow</title><body>
    <button>New project</button>
    <footer>This site is protected by reCAPTCHA Enterprise and the Google Privacy Policy applies.</footer>
    <div class="grecaptcha-badge" style="width:256px;height:60px;position:fixed;bottom:14px;right:14px">
      <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?ar=1&size=invisible" width="256" height="60"></iframe>
    </div>
    <div style="visibility:hidden;position:absolute;top:-10000px;left:-10000px">
      <iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?hl=en" width="400" height="580"></iframe>
    </div>
  </body>`);
  const safeRes = await page.evaluate(fnSrc => eval('(' + fnSrc + ')')({ operation: 'guard' }), inspectPreview.toString());
  assert.equal(safeRes.error, undefined);
  assert.equal(safeRes.sensitive, false);

  // 2. Visible challenge bframe modal pops in -> MUST block.
  await page.setContent(`<!doctype html><title>Flow</title><body>
    <div style="position:fixed;top:100px;left:100px;visibility:visible">
      <iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?hl=en" width="400" height="580"></iframe>
    </div>
  </body>`);
  const bframeBlocked = await page.evaluate(fnSrc => eval('(' + fnSrc + ')')({ operation: 'guard' }), inspectPreview.toString());
  assert.match(bframeBlocked.error, /人机验证/);

  // 3. Visible Turnstile widget -> MUST block.
  await page.setContent(`<!doctype html><title>Check</title><body><div class="cf-turnstile" style="width:300px;height:65px">Checking</div></body>`);
  const turnstileBlocked = await page.evaluate(fnSrc => eval('(' + fnSrc + ')')({ operation: 'guard' }), inspectPreview.toString());
  assert.match(turnstileBlocked.error, /人机验证/);
});

test('Electron preview avoids typing flicker, removes Electron UA, compacts snapshots, and supports trusted clicks & rich contenteditable', {
  timeout: 60_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-ux-electron-'));
  const dbPath = path.join(root, 'db');
  const seed = new DuolaWorkApp({ dbPath, filesDir: path.join(root, 'files'), agentHubDir: root, autoImportAgentHub: false });
  seed.db.setSetting('duolabase', { enabled: false });
  const member = seed.db.upsertMember({
    id: 'm', name: 'UX Fixture', platformId: 'codex', location: 'local', driverKind: 'mock', config: {}, status: 'ready', statusMessage: '',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });
  const thread = seed.threads.createThread({ title: 'UX Preview Fixes', activeOwnerMemberId: member.id, workspacePath: root, permissionMode: 'full_access' });
  await seed.close();

  const fixture = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url?.startsWith('/recaptcha/enterprise/anchor')) {
      return res.end('<!doctype html><title>reCAPTCHA</title><div>badge</div>');
    }
    if (req.url?.startsWith('/recaptcha/enterprise/bframe')) {
      return res.end('<!doctype html><title>recaptcha challenge</title><div>challenge frame</div>');
    }
    res.end(`<!doctype html><meta charset="utf-8"><title>Flow UX Fixture</title><body>
      <h1>Flow UX Fixture</h1>
      <button id="trusted-btn" onclick="this.dataset.trust=(event&&event.isTrusted===true)?'trusted':'untrusted';this.textContent='Created project'">New project</button>
      <div id="prompt-box" role="textbox" contenteditable="true" aria-label="Prompt box"></div>
      <div id="beforeinput-log"></div>
      <div class="grecaptcha-badge" style="width:256px;height:60px;position:fixed;bottom:14px;right:14px">
        <iframe title="reCAPTCHA" src="/recaptcha/enterprise/anchor?size=invisible" width="256" height="60"></iframe>
      </div>
      <div style="visibility:hidden;position:absolute;top:-10000px;left:-10000px">
        <iframe title="recaptcha challenge expires in two minutes" src="/recaptcha/enterprise/bframe" width="400" height="580"></iframe>
      </div>
      <footer>This site is protected by reCAPTCHA Enterprise and the Google Privacy Policy applies.</footer>
      <script>
        const box = document.getElementById('prompt-box');
        box.addEventListener('beforeinput', e => {
          document.getElementById('beforeinput-log').textContent = e.inputType + ':' + (e.data || '');
        });
      </script>
    </body>`);
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const fixtureUrl = 'http://127.0.0.1:' + (fixture.address() as any).port;

  const { ELECTRON_RUN_AS_NODE: _, NODE_OPTIONS: __, ...env } = process.env;
  const app = await electron.launch({
    args: [path.resolve('desktop/main.cjs'), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: {
      ...env, DUOLAWORK_V2_TEST_MODE: '1', DUOLAWORK_STOP_DAEMON_ON_QUIT: '1',
      DUOLAWORK_V2_DB: dbPath, DUOLAWORK_V2_USER_DATA: path.join(root, 'user-data'),
      DUOLAWORK_V2_AUTO_IMPORT: '0', DUOLAWORK_V2_PORT: '0', DUOLAWORK_V2_HEADLESS: '0', DUOLAWORK_CLOUD_URL: ''
    }
  });
  try {
    const page = await app.firstWindow({ timeout: 50_000 });
    page.setDefaultTimeout(10_000);
    await page.waitForURL(/127\.0\.0\.1/);
    const server = new URL(page.url()).origin;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const response = await fetch(server + '/api/v2/threads/' + thread.id + '/preview/control', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'preview_' + name, arguments: args }), signal: AbortSignal.timeout(12_000)
      });
      const body = await response.json();
      assert.equal(response.ok, true, JSON.stringify(body));
      return body;
    };

    const panel = page.locator('#workbench-space');
    await panel.locator('.space-tabs').getByRole('button', { name: '预览', exact: true }).click();
    await panel.getByRole('textbox', { name: '预览地址' }).fill(fixtureUrl);
    await panel.getByRole('button', { name: '打开', exact: true }).click();

    await eventually(async () => {
      const st = await call('status');
      const attached = await app.evaluate(({ BaseWindow, session }) => {
        for (const win of BaseWindow.getAllWindows()) {
          const view = win.contentView.children.find((v): v is WebContentsView =>
            'webContents' in v && (v as WebContentsView).webContents.session !== session.defaultSession);
          if (view && view.getVisible()) return true;
        }
        return false;
      });
      return st.url?.startsWith(fixtureUrl) && !st.loading && attached;
    }, 8000);

    // 1. Typing in chat composer MUST NOT hide WebContentsView (no flicker!).
    await app.evaluate(({ BaseWindow, session }) => {
      let targetView: WebContentsView | undefined;
      for (const win of BaseWindow.getAllWindows()) {
        const view = win.contentView.children.find((v): v is WebContentsView =>
          'webContents' in v && (v as WebContentsView).webContents.session !== session.defaultSession);
        if (view) { targetView = view; break; }
      }
      if (!targetView) throw new Error('Expected native WebContentsView attached');
      let hideCount = 0;
      const orig = targetView.setVisible.bind(targetView);
      targetView.setVisible = (v: boolean) => { if (!v) hideCount++; return orig(v); };
      (globalThis as any).__previewHideCount = () => hideCount;
    });
    const composer = page.locator('.chat-composer textarea');
    await composer.click();
    await composer.type('typing a normal message 123', { delay: 20 });
    await delay(100);
    assert.equal(await app.evaluate(() => (globalThis as any).__previewHideCount()), 0);
    // Clear draft so closing the Electron window never triggers the unsaved-draft dialog.
    await composer.fill('');

    // Opening a dropdown menu STILL hides WebContentsView.
    await panel.getByRole('button', { name: '预览尺寸' }).click();
    await panel.getByRole('menu').waitFor();
    assert.ok(await app.evaluate(() => (globalThis as any).__previewHideCount()) >= 1);
    await page.keyboard.press('Escape');

    // 2. Preview User-Agent has no Electron/ or DuolaWork/ tokens.
    const ua = JSON.parse((await call('evaluate', { expression: 'navigator.userAgent' })).text);
    assert.ok(!/\bElectron\//i.test(ua) && !/\bDuolaWork\//i.test(ua), 'Unexpected UA: ' + ua);

    // 3. Snapshot succeeds even with invisible reCAPTCHA badge + offscreen bframe + footer, and omits AX noise.
    const snap = await call('snapshot');
    assert.equal(snap.sensitive, false);
    assert.ok(!snap.tree.some((n: any) => n.role === 'InlineTextBox' || n.role === 'LineBreak' || 'properties' in n && n.properties.length === 0));
    const btnTarget = snap.targets.find((n: any) => n.name === 'New project');
    const editorTarget = snap.targets.find((n: any) => n.name === 'Prompt box');
    assert.ok(btnTarget, 'Missing New project target');
    assert.ok(editorTarget, 'Missing Prompt box target');

    // 4. Trusted click fires event.isTrusted === true.
    await call('act', { action: 'click', targetId: btnTarget.id });
    assert.equal(JSON.parse((await call('evaluate', { expression: 'document.getElementById("trusted-btn").dataset.trust' })).text), 'trusted');
    assert.equal(JSON.parse((await call('evaluate', { expression: 'document.getElementById("trusted-btn").textContent' })).text), 'Created project');

    // 5. Rich contenteditable typing via Input.insertText allows 6-digit numbers & fires beforeinput.
    await call('act', { action: 'type', targetId: editorTarget.id, text: 'cinematic shot 202604' });
    assert.equal(JSON.parse((await call('evaluate', { expression: 'document.getElementById("prompt-box").textContent === "cinematic shot 202604"' })).text), true);
    assert.match(JSON.parse((await call('evaluate', { expression: 'document.getElementById("beforeinput-log").textContent' })).text), /insertText/);
  } catch (error) {
    console.error('UX Electron test error:', error);
    throw error;
  } finally {
    const runtime = await fs.readFile(dbPath + '.runtime.json', 'utf8').then(JSON.parse).catch(() => null);
    if (runtime) await fetch('http://127.0.0.1:' + runtime.port + '/api/v2/admin/shutdown', { method: 'POST' }).catch(() => {});
    fixture.closeAllConnections();
    await Promise.allSettled([app.close(), new Promise<void>(resolve => fixture.close(() => resolve()))]);
    await fs.rm(root, { recursive: true, force: true });
  }
});
