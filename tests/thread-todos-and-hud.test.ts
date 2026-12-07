import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { buildMobilePairUrl } from '../src/shared/mobile-pairing.js';

const caps = {
  supportsIsolatedSessions: true,
  supportsSessionResume: true,
  supportsCancel: true,
  maxConcurrentRuns: 2
};

const scratchDir =
  '/Users/duola/.t3/userdata/providers/antigravity/549324add2bc3cd30974eefa6660fd284baff3f33826542b4712c2c04198fd8f/antigravity-acp/brain/02ea6ff8-9da3-424b-8e0a-4786b793937e/scratch';

test('Backend Todos CRUD, family normalization, shortId support, SSE thread.todos_updated, Agent tools, and manual watch check', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-v41-todos-api-'));
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), autoImportAgentHub: false });
  app.db.setSetting('duolabase', { enabled: false });
  app.db.upsertMember({
    id: 'codex-1',
    name: 'Codex',
    platformId: 'codex',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: caps,
    status: 'ready',
    statusMessage: ''
  });
  app.db.upsertMember({
    id: 'claude-1',
    name: 'Claude',
    platformId: 'claude-code',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: caps,
    status: 'ready',
    statusMessage: ''
  });

  let releaseTurn: (() => void) | undefined;
  app.registry.mockDriver.handlers.set('claude-1', async (input) => {
    if (input.prompt.includes('长时间运行')) {
      await new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      return { text: '长任务执行完成' };
    }
    return { text: 'Claude 收到' };
  });
  app.registry.mockDriver.handlers.set('codex-1', async (input) => {
    if (input.prompt.includes('请先记入待办')) {
      const addRes = await app.threadTools.tool(
        mainThread.id,
        'thread_todo_manage',
        { action: 'add', title: '核对 iOS 审核反馈邮件' },
        'full_access'
      );
      return { text: `已记录待办：${JSON.stringify(addRes)}` };
    }
    return { text: '好的，已收到。' };
  });

  const mainThread = app.threads.createThread({
    title: 'Appstore',
    activeOwnerMemberId: 'codex-1',
    workspacePath: temp,
    shortId: 'T16'
  });
  const mateThread = app.workmates.create(mainThread.id, {
    title: '真机验收',
    memberId: 'claude-1',
    shortId: 'M16'
  }).thread;
  const otherThread = app.threads.createThread({
    title: '无关会话',
    activeOwnerMemberId: 'codex-1',
    workspacePath: temp,
    shortId: 'T99'
  });

  const events: Array<{ type: string; threadId?: string; payload?: unknown }> = [];
  const unsubscribe = app.threads.subscribe((ev) => {
    if (ev.type === 'thread.todos_updated') {
      events.push(ev as { type: string; threadId?: string; payload?: unknown });
    }
  });

  const { url } = await app.listen(0);
  try {
    // 1. POST via Main thread, query via Mate shortId (case-insensitive) -> normalized to mainThread.id
    const postRes = await fetch(`${url}/api/v2/threads/${mainThread.id}/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '确认内购沙盒凭证是否过期' })
    });
    assert.equal(postRes.status, 201);
    const created1 = await postRes.json();
    assert.equal(created1.todo.mainThreadId, mainThread.id);
    assert.equal(created1.todo.status, 'open');

    const postMateRes = await fetch(`${url}/api/v2/threads/m16/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '补一张深色模式启动页截图' })
    });
    assert.equal(postMateRes.status, 201);
    const created2 = await postMateRes.json();
    assert.equal(created2.todo.mainThreadId, mainThread.id);

    // Newest open todo appears first (position ordering)
    const listRes = await fetch(`${url}/api/v2/threads/${mateThread.id}/todos`);
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.mainThreadId, mainThread.id);
    assert.equal(listed.todos.length, 2);
    assert.equal(listed.todos[0].title, '补一张深色模式启动页截图');
    assert.equal(listed.todos[1].title, '确认内购沙盒凭证是否过期');

    // Cross-family isolation returns 404
    const crossPatch = await fetch(`${url}/api/v2/threads/${otherThread.id}/todos/${created1.todo.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' })
    });
    assert.equal(crossPatch.status, 404);

    // Complete + reopen updates completedAt cleanly
    const patchDone = await fetch(`${url}/api/v2/threads/${mateThread.id}/todos/${created1.todo.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' })
    });
    assert.equal(patchDone.status, 200);
    const doneData = await patchDone.json();
    assert.equal(doneData.todo.status, 'done');
    assert.ok(typeof doneData.todo.completedAt === 'number');

    const patchReopen = await fetch(`${url}/api/v2/threads/${mainThread.id}/todos/${created1.todo.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'open' })
    });
    assert.equal(patchReopen.status, 200);
    const reopenData = await patchReopen.json();
    assert.equal(reopenData.todo.status, 'open');
    assert.equal(reopenData.todo.completedAt, null);

    // Deleted source_message_id does not break todo listing
    const orphanRes = await fetch(`${url}/api/v2/threads/${mainThread.id}/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '锚点消息不存在的降级测试',
        sourceThreadId: mainThread.id,
        sourceMessageId: 'nonexistent-msg-id'
      })
    });
    assert.equal(orphanRes.status, 201);

    // 2. Agent tools: read-only lists, full-access manages + attaches user source message anchor + SSE
    assert.ok(app.threadTools.tools(mainThread.id, true).some((t) => t.name === 'thread_todo_list'));
    assert.ok(!app.threadTools.tools(mainThread.id, true).some((t) => t.name === 'thread_todo_manage'));
    await app.threads.sendUserMessage({ threadId: mainThread.id, body: '请先记入待办：核对 iOS 审核反馈邮件' });

    const agentListed = (await app.threadTools.tool(
      mateThread.id,
      'thread_todo_list',
      { includeDone: false },
      'read_only'
    )) as { openCount: number; todos: Array<{ title: string; createdBy: string; sourceMessageId?: string; sourceLabel?: string }> };
    assert.equal(agentListed.openCount, 4);
    const agentTodo = agentListed.todos.find((t) => t.title === '核对 iOS 审核反馈邮件');
    assert.ok(agentTodo);
    assert.equal(agentTodo.createdBy, 'agent');
    assert.ok(agentTodo.sourceMessageId);
    assert.ok(agentTodo.sourceLabel);
    assert.ok(events.length >= 4);

    // DELETE
    const delRes = await fetch(`${url}/api/v2/threads/t16/todos/${created2.todo.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // 3. Immediate manual watch check (`POST /workmates/watch/check`)
    const runningPromise = app.threads.sendUserMessage({ threadId: mateThread.id, body: '长时间运行任务' });
    for (let i = 0; i < 40; i++) {
      if (releaseTurn) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const runningAgentMsg = app.threads.listMessages(mateThread.id).findLast((m) => m.authorKind === 'agent');
    assert.ok(runningAgentMsg);
    const watch = app.workmates.watch({
      observerThreadId: mainThread.id,
      targetMessageId: runningAgentMsg.id,
      intervalSeconds: 600,
      review: true,
      instructions: '检查真机状态'
    });
    const manualRes = await fetch(`${url}/api/v2/threads/${mainThread.id}/workmates/watch/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: watch.id })
    });
    assert.equal(manualRes.status, 202);
    const manualJson = await manualRes.json();
    assert.equal(manualJson.ok, true);
    assert.equal(manualJson.flow.kind, 'check');
    releaseTurn?.();
    await runningPromise;
  } finally {
    releaseTurn?.();
    unsubscribe();
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test('Playwright E2E verifies Twin Floating Widgets, One-Page HUD (0 tabs, no 转任务, 引用 chip), Minimalist 2-Tone UI, Mobile Drawer & Captures Screenshots', { timeout: 90_000 }, async () => {
  await fs.mkdir(scratchDir, { recursive: true });
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-v41-ui-'));
  const workspaceDir = path.join(temp, 'applestore');
  await fs.mkdir(workspaceDir, { recursive: true });

  const mobileShell = new DuolaWorkApp({
    dbPath: path.join(temp, 'mobile.sqlite'),
    staticWebDir: path.resolve('mobile/dist')
  });
  const { url: mobileShellUrl } = await mobileShell.listen(0);
  const server = new DuolaWorkApp({
    dbPath: path.join(temp, 'server.sqlite'),
    filesDir: path.join(temp, 'server-files'),
    staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false,
    auth: { required: false, mobileOrigins: [mobileShellUrl] }
  });

  server.db.setSetting('duolabase', { enabled: false });
  for (const member of [
    { id: 'codex-1', name: 'Codex', platformId: 'codex' },
    { id: 'claude-1', name: 'Claude', platformId: 'claude-code' },
    { id: 'gemini-1', name: 'Gemini', platformId: 'gemini' }
  ]) {
    server.db.upsertMember({
      id: member.id,
      name: member.name,
      platformId: member.platformId,
      location: 'local',
      driverKind: 'mock',
      config: {},
      capabilities: caps,
      status: 'ready',
      statusMessage: ''
    });
  }

  let releaseHold: (() => void) | undefined;
  server.registry.mockDriver.handlers.set('codex-1', async (input) => {
    if (input.prompt.includes('HOLD_STEP')) {
      await new Promise<void>((r) => {
        releaseHold = r;
      });
      return { text: '任务步骤执行完成' };
    }
    return {
      text: '已核查三款产品：Soledex、Compresso、Garagely 目前均为等待审核，通过后将自动上架。'
    };
  });
  server.registry.mockDriver.handlers.set('claude-1', async () => {
    return {
      text: '已完成 5 封用户邮件回复，另外有一项 App Privacy Manifest 需要下轮确认后再提交。'
    };
  });

  const mainThread = server.threads.createThread({
    title: 'Appstore',
    activeOwnerMemberId: 'codex-1',
    workspacePath: workspaceDir,
    shortId: 'T16'
  });
  server.threads.createThread({
    title: '空会话',
    activeOwnerMemberId: 'codex-1'
  });
  const mateThread = server.workmates.create(mainThread.id, {
    title: '真机验收',
    memberId: 'claude-1',
    shortId: 'M16'
  }).thread;

  await server.threads.sendUserMessage({ threadId: mainThread.id, body: '帮忙核查苹果商店审核进度，然后我们看一下接下来的重点。' });
  await server.threads.sendUserMessage({ threadId: mateThread.id, body: '帮我处理今天的用户反馈邮件并列出需要注意的事项。' });
  const mateAgentMsg = server.threads
    .listMessages(mateThread.id)
    .findLast((m) => m.authorKind === 'agent');
  assert.ok(mateAgentMsg);

  // Deliverable + Active Task + Active Scheduled Watch so all sections populate in real UI!
  server.space.createDocument({
    threadId: mainThread.id,
    title: '回复全文与发送记录.md',
    content: '# Sent Replies\nAll 5 user replies sent.'
  });
  const createdTask = server.tasks.createOrUpdateTask({
    sourceThreadId: mainThread.id,
    leadMemberId: 'codex-1',
    title: '五项反馈修复与真机验证',
    spec: { goal: 'HOLD_STEP 修复并回归五项反馈', acceptanceCriteria: '全部通过' },
    startImmediately: true
  });
  const drivePromise = server.tasks.driveRun(createdTask.initialRun!.id);
  server.workmates.watch({
    observerThreadId: mainThread.id,
    targetThreadId: mateThread.id,
    intervalSeconds: 600,
    review: true,
    instructions: '每 10 分钟检查一次 Mate 验收状态'
  });

  const { url: desktopUrl } = await server.listen(0);
  const { code: pairCode } = server.auth.createMagicCode('login');

  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  const errors: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    page.on('pageerror', (err) => errors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: 'Appstore', exact: true, level: 1 }).waitFor();

    // Close default Collaboration Space first so Wide Twin Floating Widgets mode activates at 1440x900
    await page.getByRole('button', { name: '隐藏协作空间' }).click();
    await page.locator('.comm-stage.has-twin-wings').waitFor();

    const ownerMessage = page.locator('.owner-message').first();
    const headerActions = ownerMessage.locator('.message-header-actions');
    const messageTime = ownerMessage.locator('header time');
    const ownerAvatar = ownerMessage.locator(':scope > .agent-avatar');
    const opacity = () => headerActions.evaluate(element => getComputedStyle(element).opacity);
    await page.mouse.move(0, 0);
    assert.equal(await opacity(), '0');
    const time = (await messageTime.boundingBox())!;
    const avatar = (await ownerAvatar.boundingBox())!;
    const actions = (await headerActions.boundingBox())!;
    assert.ok(avatar.x - time.x - time.width <= 14, 'Time should sit beside the owner avatar');
    assert.ok(Math.abs((time.y + time.height / 2) - (avatar.y + avatar.height / 2)) <= 2);
    assert.ok(actions.x + actions.width < time.x, 'Actions should sit left of the owner and time');
    await ownerMessage.hover();
    assert.equal(await opacity(), '1');
    assert.deepEqual(await messageTime.boundingBox(), time, 'Hover should keep identity in place');
    await ownerMessage.getByRole('button', { name: '转发', exact: true }).click();
    await ownerMessage.getByRole('group', { name: '转给' }).waitFor();
    await ownerMessage.getByRole('button', { name: '转发', exact: true }).click();
    await page.mouse.move(0, 0);
    await ownerMessage.getByRole('button', { name: '记为待办' }).focus();
    assert.equal(await opacity(), '1');
    await ownerMessage.getByRole('button', { name: '记为待办' }).blur();
    assert.equal(await opacity(), '0');

    // Anti-Drift #3 & #6 checks: Single-row header, no brand subtitle, no quick-mentions, no connected bottom note, no full path
    const checks = await page.evaluate(() => {
      const header = document.querySelector('.comm-header') as HTMLElement;
      const sidebar = document.querySelector('.comm-sidebar') as HTMLElement;
      const main = document.querySelector('.comm-main') as HTMLElement;
      const messages = document.querySelector('.messages-scroll') as HTMLElement;
      const wingLeft = document.querySelector('.comm-wing-left') as HTMLElement;
      const wingRight = document.querySelector('.comm-wing-right') as HTMLElement;
      const hud = document.querySelector('.hud-board') as HTMLElement;
      const chatStream = document.querySelector('.conversation-column') as HTMLElement;
      const composer = document.querySelector('.chat-composer') as HTMLElement;
      const toolbar = document.querySelector('.composer-toolbar') as HTMLElement;
      const tbLeft = document.querySelector('.composer-toolbar-left') as HTMLElement;
      const tbRight = document.querySelector('.composer-toolbar-right') as HTMLElement;

      const headerRect = header ? header.getBoundingClientRect() : null;
      const leftRect = wingLeft ? wingLeft.getBoundingClientRect() : null;
      const centerRect = chatStream ? chatStream.getBoundingClientRect() : null;
      const rightRect = wingRight ? wingRight.getBoundingClientRect() : null;
      const composerRect = composer ? composer.getBoundingClientRect() : null;
      const toolbarRect = toolbar ? toolbar.getBoundingClientRect() : null;
      const tbLeftRect = tbLeft ? tbLeft.getBoundingClientRect() : null;
      const tbRightRect = tbRight ? tbRight.getBoundingClientRect() : null;

      return {
        headerHeight: headerRect ? headerRect.height : 0,
        headerText: header ? header.innerText : '',
        sidebarBg: sidebar ? getComputedStyle(sidebar).backgroundColor : '',
        mainBg: main ? getComputedStyle(main).backgroundColor : '',
        headerBg: header ? getComputedStyle(header).backgroundColor : '',
        messagesBg: messages ? getComputedStyle(messages).backgroundColor : '',
        hudTabCount: hud ? hud.querySelectorAll('[role="tab"]').length : 0,
        bodyText: document.body.innerText,
        quickMentionsCount: document.querySelectorAll('.composer-quick-mentions').length,
        recipientCount: document.querySelectorAll('.composer-recipient').length,
        bottomNoteCount: document.querySelectorAll('.chat-bottom-note').length,
        overlaps:
          Boolean(leftRect && centerRect && leftRect.right > centerRect.left + 1) ||
          Boolean(rightRect && centerRect && rightRect.left < centerRect.right - 1),
        hasOverflow: document.documentElement.scrollWidth > window.innerWidth,
        composerWidth: composerRect ? composerRect.width : 0,
        composerHeight: composerRect ? composerRect.height : 0,
        toolbarHeight: toolbarRect ? toolbarRect.height : 0,
        toolbarSingleRow:
          Boolean(tbLeftRect && tbRightRect) &&
          Math.abs(tbLeftRect!.top - tbRightRect!.top) < 10 &&
          tbLeftRect!.right <= tbRightRect!.left + 2
      };
    });

    assert.ok(checks.headerHeight <= 52, `Expected single-row header <= 52px, got ${checks.headerHeight}`);
    assert.ok(!checks.headerText.includes(temp), 'Header should show workspace basename only, not full path');
    assert.ok(!checks.headerText.includes('指派任务'), 'Header must not contain 指派任务');
    assert.ok(!checks.headerText.includes('唤醒'), 'Header must not contain 唤醒');
    assert.ok(checks.headerText.includes('applestore'), 'Header should include workspace basename applestore');
    assert.equal(checks.hudTabCount, 0, 'Anti-Drift #1: HUD must have ZERO tabs');
    assert.equal(checks.quickMentionsCount, 0, 'Anti-Drift #6: quick-mentions wall must be removed');
    assert.equal(checks.recipientCount, 0, 'Anti-Drift #6: composer-recipient line must be removed');
    assert.equal(checks.bottomNoteCount, 0, 'Anti-Drift #6: connected bottom note must be hidden');
    assert.ok(!checks.bodyText.includes('多 Agent 协作台'), 'Brand subtitle must be removed');
    assert.ok(!checks.bodyText.includes('Enter 发送'), 'Enter shortcut hint must be removed');
    assert.ok(!checks.bodyText.includes('转任务'), 'Anti-Drift #2: 转任务 must NEVER appear');
    assert.ok(!checks.bodyText.includes('继续拆'), 'Anti-Drift #2: 继续拆 must NEVER appear');
    assert.equal(checks.overlaps, false, 'Twin Floating Widgets must not overlap chat column');
    assert.equal(checks.hasOverflow, false);
    assert.equal(checks.toolbarSingleRow, true, 'Desktop composer bottom toolbar must stay on one compact row');
    assert.ok(checks.toolbarHeight <= 36, `Expected single-row toolbar <= 36px, got ${checks.toolbarHeight}`);
    assert.ok(checks.composerHeight <= 112, `Expected 2-row composer <= 112px, got ${checks.composerHeight}`);
    assert.notEqual(checks.sidebarBg, checks.mainBg, '2-tone palette: sidebar and main workspace must differ');
    assert.equal(checks.headerBg, checks.mainBg, '2-tone palette: header must match main workspace');

    // Verify Left Wing sculpted cards (`对话与 Mate` + `会话资料`) & Right Wing one-page HUD (`唤醒`, `任务`, `待办`)
    const leftWing = page.locator('.comm-wing-left');
    await leftWing.getByText('对话与 Mate').waitFor();
    await leftWing.getByText('真机验收').waitFor();
    await leftWing.getByText('会话资料').waitFor();
    await leftWing.getByText('回复全文与发送记录.md').waitFor();

    const rightHud = page.locator('.comm-wing-right .hud-board');
    await rightHud.getByText('唤醒').waitFor();
    await rightHud.getByText('任务').waitFor();
    await rightHud.getByText('待办').waitFor();

    // Add an open todo inline via Enter
    const todoInput = rightHud.getByLabel('新建待办');
    await todoInput.fill('核对 Privacy Manifest 是否缺少权限声明');
    await todoInput.press('Enter');
    await rightHud.getByText('核对 Privacy Manifest 是否缺少权限声明').waitFor();

    // Switch to M16 Mate via Left Wing, click `+ 记为待办` on Mate reply
    await leftWing.getByRole('button', { name: '真机验收', exact: true }).click();
    await page.getByRole('heading', { name: '真机验收', exact: true, level: 1 }).waitFor();
    const mateReplyArticle = page.locator(`article[id="${mateAgentMsg!.id}"]`);
    await mateReplyArticle.hover();
    await mateReplyArticle.getByRole('button', { name: '记为待办' }).click();
    await rightHud.getByText(/已完成 5 封用户邮件回复/).waitFor();

    // Capture Light Mode Twin Floating Widgets screenshot BEFORE completing/clearing
    await page.screenshot({ path: path.join(scratchDir, 'v4.1-desktop-light.png') });

    // Toggle Dark Theme & check strict 2-tone palette + capture Dark screenshot
    await page.getByRole('button', { name: '切换深浅主题' }).click();
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await page.waitForTimeout(180);
    const darkPalette = await page.evaluate(() => {
      const s = getComputedStyle(document.querySelector('.comm-sidebar')!);
      const m = getComputedStyle(document.querySelector('.comm-main')!);
      const h = getComputedStyle(document.querySelector('.comm-header')!);
      return { sidebar: s.backgroundColor, main: m.backgroundColor, header: h.backgroundColor };
    });
    assert.notEqual(darkPalette.sidebar, darkPalette.main);
    assert.equal(darkPalette.header, darkPalette.main);
    await page.screenshot({ path: path.join(scratchDir, 'v4.1-desktop-dark.png') });

    // Switch back to Light Mode
    await page.getByRole('button', { name: '切换深浅主题' }).click();
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));

    // Complete first todo -> moves to collapsed `已完成 1`, expand + reopen
    await rightHud.getByRole('button', { name: /^完成待办 核对 Privacy Manifest/ }).click();
    await rightHud.getByRole('button', { name: /已完成 1/ }).waitFor();
    await rightHud.getByRole('button', { name: /已完成 1/ }).click();
    await rightHud.getByRole('button', { name: /^恢复待办 核对 Privacy Manifest/ }).click();

    // Switch back to Main T16, click M16 todo's source link (`来自 M16 · HH:MM`) -> jumps back to M16 & highlights message!
    await leftWing.getByRole('button', { name: /主对话/ }).click();
    await page.getByRole('heading', { name: 'Appstore', exact: true, level: 1 }).waitFor();
    const m16SourceBtn = rightHud.locator('.hud-todo-source', { hasText: /M16/ });
    await m16SourceBtn.click();
    await page.getByRole('heading', { name: '真机验收', exact: true, level: 1 }).waitFor();
    await page.locator(`article[id="${mateAgentMsg!.id}"].is-todo-source-highlight`).waitFor();

    // Click neutral `引用` -> inserts todo chip into composer WITHOUT presetting text, then send!
    await rightHud.locator('.hud-todo-row').filter({ hasText: '核对 Privacy Manifest' }).getByRole('button', { name: '引用' }).click();
    await page.locator('.composer-references .is-todo-ref').waitFor();
    assert.equal(await page.locator('.chat-composer textarea').inputValue(), '');
    await page.locator('.chat-composer textarea').fill('我们核对一下这条');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.locator('.owner-message').filter({ hasText: '我们核对一下这条' }).waitFor();

    // Composer compact member picker
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Agent 设置' });
    await settings.getByRole('button', { name: '切换成员' }).click();
    await settings.getByRole('button', { name: 'Gemini', exact: true }).click();
    await settings.getByRole('button', { name: '关闭 Agent 设置' }).click();
    await page.locator('.composer-settings-trigger', { hasText: 'Gemini' }).waitFor();

    // HUD collapse -> capsule -> expand -> Twin Wings tall-thread wheel scroll containment -> open Space -> compact fallback screenshot
    await rightHud.getByRole('button', { name: '收起会话状态' }).click();
    await page.locator('.comm-wing-right .hud-capsule').click();
    await page.locator('.comm-wing-right .hud-board').waitFor();

    // Regression: Twin Wings CSS grid row must constrain center column & allow wheel scrolling without pushing composer off-screen
    await page.evaluate(() => {
      const container = document.querySelector('.messages-scroll');
      if (!container) return;
      const probe = document.createElement('div');
      probe.setAttribute('data-scroll-probe', 'true');
      probe.style.height = '2600px';
      container.appendChild(probe);
      container.scrollTop = container.scrollHeight;
    });
    const scrollGeometry = await page.evaluate(() => {
      const scrollEl = document.querySelector('.messages-scroll') as HTMLElement;
      const colRect = document.querySelector('.conversation-column')!.getBoundingClientRect();
      const composerRect = document.querySelector('.chat-composer')!.getBoundingClientRect();
      const wingRect = document.querySelector('.comm-wing-right')!.getBoundingClientRect();
      return {
        colHeight: colRect.height,
        composerBottom: composerRect.bottom,
        wingBottom: wingRect.bottom,
        clientHeight: scrollEl.clientHeight,
        scrollHeight: scrollEl.scrollHeight,
        scrollTopBefore: scrollEl.scrollTop
      };
    });
    assert.ok(scrollGeometry.colHeight <= 900, `Twin-wings column must fit viewport (got ${scrollGeometry.colHeight})`);
    assert.ok(scrollGeometry.composerBottom <= 900, `Composer must remain inside viewport (bottom=${scrollGeometry.composerBottom})`);
    assert.ok(scrollGeometry.wingBottom <= 900, `Right wing must stay within viewport (bottom=${scrollGeometry.wingBottom})`);
    assert.ok(scrollGeometry.scrollHeight > scrollGeometry.clientHeight + 300, 'Expected overflow in .messages-scroll');
    assert.equal(await page.getByRole('button', { name: '滚动到底部' }).count(), 0, 'Scroll-to-bottom pill must be hidden at bottom');
    const scrollBox = await page.locator('.messages-scroll').boundingBox();
    assert.ok(scrollBox);
    await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + 160);
    await page.mouse.wheel(0, -500);
    await page.waitForTimeout(150);
    const scrollTopAfterWheel = await page.evaluate(() => (document.querySelector('.messages-scroll') as HTMLElement).scrollTop);
    assert.ok(
      scrollTopAfterWheel < scrollGeometry.scrollTopBefore - 100,
      `Mouse wheel must scroll Twin-Wings messages (before=${scrollGeometry.scrollTopBefore}, after=${scrollTopAfterWheel})`
    );
    const scrollBtn = page.getByRole('button', { name: '滚动到底部' });
    await scrollBtn.waitFor();
    const btnBox = await scrollBtn.boundingBox();
    const composerBox = await page.locator('.chat-composer').boundingBox();
    assert.ok(btnBox && composerBox && btnBox.y + btnBox.height <= composerBox.y + 4, 'Scroll-to-bottom pill must float above composer');
    await scrollBtn.click();
    await page.waitForFunction(() => {
      const el = document.querySelector('.messages-scroll') as HTMLElement | null;
      return Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight <= 20);
    });
    await scrollBtn.waitFor({ state: 'detached' });
    await page.evaluate(() => {
      document.querySelector('.messages-scroll [data-scroll-probe]')?.remove();
    });

    // Empty thread in wide Twin Wings mode keeps right floating HUD expanded by default; manual collapse/expand still toggles cleanly
    await page.locator('.channel-open-btn', { hasText: '空会话' }).click();
    await page.getByRole('heading', { name: '空会话', exact: true, level: 1 }).waitFor();
    await page.locator('.comm-wing-right .hud-board').waitFor();
    assert.equal(await page.locator('.comm-wing-right .hud-empty-trigger').count(), 0);
    await page.locator('.comm-wing-right .hud-board').getByRole('button', { name: '收起会话状态' }).click();
    await page.locator('.comm-wing-right .hud-empty-trigger').waitFor();
    await page.locator('.comm-wing-right .hud-empty-trigger').click();
    await page.locator('.comm-wing-right .hud-board').waitFor();
    await page.locator('.channel-open-btn', { hasText: 'Appstore' }).click();
    await page.getByRole('heading', { name: 'Appstore', exact: true, level: 1 }).waitFor();

    await page.getByRole('button', { name: '展开协作空间' }).click();
    await page.locator('.mate-tabbar.is-compact').waitFor();
    await page.locator('.comm-hud-overlay .hud-capsule').waitFor();
    await page.screenshot({ path: path.join(scratchDir, 'v4.1-space-open.png') });

    // Narrow viewport (1024x768 with Space closed) also uses compact fallback cleanly
    await page.getByRole('button', { name: '隐藏协作空间' }).click();
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.locator('.mate-tabbar.is-compact').waitFor();
    await page.locator('.comm-hud-overlay .hud-capsule').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

    // Mobile 390x844 native shell test + drawer screenshot
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    mobilePage.setDefaultTimeout(10_000);
    await mobilePage.goto(mobileShellUrl);
    await mobilePage.getByRole('button', { name: '粘贴配对链接' }).click();
    await mobilePage.getByRole('textbox', { name: '配对链接' }).fill(buildMobilePairUrl({ server: desktopUrl, code: pairCode, name: 'v4.1 手机验收' }));
    await mobilePage.getByRole('button', { name: '继续' }).click();
    await mobilePage.locator('.mobile-hud-strip').waitFor();
    await mobilePage.locator('.mobile-hud-strip').click();
    await mobilePage.getByRole('dialog', { name: '会话状态' }).waitFor();
    await mobilePage.locator('.hud-board.is-sheet .hud-todo-quote').first().waitFor();
    assert.equal(await mobilePage.locator('.hud-board.is-sheet [role="tab"]').count(), 0);
    await mobilePage.screenshot({ path: path.join(scratchDir, 'v4.1-mobile.png') });
    await mobilePage.close();

    assert.deepEqual(errors, [], `Expected 0 console/page errors, got: ${errors.join('; ')}`);
  } finally {
    releaseHold?.();
    await Promise.allSettled([drivePromise]);
    await browser.close();
    await Promise.allSettled([server.close(), mobileShell.close()]);
    await fs.rm(temp, { recursive: true, force: true });
  }
});
