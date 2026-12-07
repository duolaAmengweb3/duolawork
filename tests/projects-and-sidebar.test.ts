import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { DuolaWorkDatabase } from '../src/server/db.js';
import { listProjects } from '../src/server/projects.js';

test('Projects migrate idempotently and deleting a grouping retains its conversations and files', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-projects-'));
  const dbPath = path.join(temp, 'db');
  const app = new DuolaWorkApp({ dbPath, autoImportAgentHub: false });
  app.db.upsertMember({ id: 'm', name: 'Codex', platformId: 'codex', location: 'local', driverKind: 'mock',
    config: {}, capabilities: { supportsIsolatedSessions:true, supportsSessionResume:true, supportsCancel:true, maxConcurrentRuns:1 }, status:'ready', statusMessage:'' });
  const thread = app.threads.createThread({ title: '项目对话', activeOwnerMemberId: 'm', workspacePath: temp });
  const project = listProjects(app.db).find(project => project.workspaceRoot === temp)!;
  assert.ok(project);
  assert.equal(app.threads.getThread(thread.id)?.projectId, project.id);
  const { url } = await app.listen(0);
  const removed = await fetch(url + '/api/v2/projects/' + project.id, { method: 'DELETE' });
  assert.ok(removed.ok);
  assert.equal(app.threads.getThread(thread.id)?.projectId, 'default');
  await fs.access(temp);
  await app.close();
  const reopened = new DuolaWorkDatabase(dbPath);
  assert.equal(listProjects(reopened).filter(project => project.workspaceRoot === temp).length, 0);
  reopened.sqlite.close();
  const again = new DuolaWorkDatabase(dbPath);
  assert.equal(listProjects(again).filter(project => project.workspaceRoot === temp).length, 0);
  again.sqlite.close();
  await fs.rm(temp, { recursive:true, force:true });
});

test('Settings have six working destinations and leave the sidebar for conversations at phone and desktop sizes', { timeout:45_000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-settings-'));
  const app = new DuolaWorkApp({ dbPath:path.join(temp,'db'), staticWebDir:path.resolve('dist/web'), autoImportAgentHub:false });
  app.db.setSetting('duolabase', {enabled:false});
  app.db.upsertMember({id:'m',name:'Codex',platformId:'codex',location:'local',driverKind:'mock',config:{},
    capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1},status:'ready',statusMessage:''});
  app.threads.createThread({title:'项目对话',activeOwnerMemberId:'m',workspacePath:temp});
  const {url} = await app.listen(0);
  const browser = await chromium.launch({channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium'});
  try {
    const page = await browser.newPage({viewport:{width:1360,height:900}});
    await page.goto(url);
    await page.getByTestId('sidebar-settings-btn').waitFor();
    assert.equal(await page.locator('#workbench-sidebar .nav-home').count(),0);
    assert.equal(await page.locator('[data-project-id]').count(),2);
    await page.getByTestId('sidebar-settings-btn').click();
    for (const tab of ['general','members','connectors','vault','schedules','mobile']) {
      await page.getByTestId('settings-tab-'+tab).click();
      await page.getByTestId('settings-tab-'+tab).and(page.locator('[aria-current="page"]')).waitFor();
    }
    await page.getByPlaceholder('https://work.example.com').fill('https://work.example.test');
    await page.getByTestId('mobile-pair-qr').waitFor();
    await page.getByRole('checkbox',{name:'启用通知',exact:true}).waitFor();
    for (const width of [1360,390,280]) {
      await page.setViewportSize({width,height:844});
      for (const appearance of ['light','dark'] as const) {
        await page.evaluate(dark => document.documentElement.classList.toggle('dark',dark), appearance==='dark');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false);
        const folder = process.env.DUOLAWORK_V4_CAPTURES;
        if (folder) { await fs.mkdir(folder,{recursive:true}); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); await page.screenshot({path:path.join(folder,'settings-'+width+'-'+appearance+'.png')}); }
      }
    }
  } finally { await browser.close(); await app.close(); await fs.rm(temp,{recursive:true,force:true}); }
});

test('Sidebar layout aligns footer settings, warning dot color, single-line rows, and mobile drawer controls cleanly', { timeout: 45_000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-sidebar-layout-'));
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), staticWebDir: path.resolve('dist/web'), autoImportAgentHub: false });
  app.db.setSetting('duolabase', { enabled: false });
  app.db.upsertMember({
    id: 'm',
    name: 'Codex',
    platformId: 'codex',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    status: 'auth_required',
    statusMessage: '需要验证'
  });
  app.threads.createThread({ title: '这是一个需要单行省略展示的较长会话标题名称', activeOwnerMemberId: 'm', workspacePath: temp });
  const { url } = await app.listen(0);
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    await page.goto(url);
    await page.getByTestId('sidebar-settings-btn').waitFor();
    await page.locator('.settings-warning').waitFor();

    const desktopMetrics = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('[data-testid="sidebar-settings-btn"]')!;
      const svg = btn.querySelector('svg')!;
      const label = btn.querySelector('span')!;
      const warning = btn.querySelector<HTMLElement>('.settings-warning')!;
      const copy = document.querySelector<HTMLElement>('.channel-copy')!;
      return {
        justifyContent: getComputedStyle(btn).justifyContent,
        iconGapPx: label.getBoundingClientRect().left - svg.getBoundingClientRect().right,
        warningBg: getComputedStyle(warning).backgroundColor,
        copyWhiteSpace: getComputedStyle(copy).whiteSpace,
        copyTextOverflow: getComputedStyle(copy).textOverflow
      };
    });
    assert.ok(
      ['flex-start', 'flow-start', 'start'].includes(desktopMetrics.justifyContent),
      `unexpected justifyContent: ${desktopMetrics.justifyContent}`
    );
    assert.ok(desktopMetrics.iconGapPx >= 0 && desktopMetrics.iconGapPx <= 20, `unexpected icon gap: ${desktopMetrics.iconGapPx}`);
    assert.notEqual(desktopMetrics.warningBg, 'rgb(78, 169, 140)');
    assert.equal(desktopMetrics.copyWhiteSpace, 'nowrap');
    assert.equal(desktopMetrics.copyTextOverflow, 'ellipsis');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.mobile-nav-trigger').click();
    const mobileMetrics = await page.evaluate(() => {
      const toggle = document.querySelector<HTMLElement>('.sidebar-collapse-toggle')!;
      const searchRow = document.querySelector<HTMLElement>('.comm-sidebar .sidebar-search-row')!;
      const filters = document.querySelector<HTMLElement>('.comm-sidebar .sidebar-status-filters')!;
      return {
        toggleDisplay: getComputedStyle(toggle).display,
        searchDirection: getComputedStyle(searchRow).flexDirection,
        filterCount: filters.querySelectorAll('[role="tab"]').length
      };
    });
    assert.equal(mobileMetrics.toggleDisplay, 'none');
    assert.equal(mobileMetrics.searchDirection, 'row');
    assert.equal(mobileMetrics.filterCount, 3);
  } finally {
    await browser.close();
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test('Two-layer sidebar filters multi-status Main+Mate, caps 5 per project, and edits custom unique Mate IDs', { timeout: 60_000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-sidebar-v41-'));
  const projDir = path.join(temp, 'applestore');
  await fs.mkdir(projDir, { recursive: true });
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), staticWebDir: path.resolve('dist/web'), autoImportAgentHub: false });
  app.db.setSetting('duolabase', { enabled: false });
  app.db.upsertMember({
    id: 'm',
    name: 'Codex',
    platformId: 'codex',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 },
    status: 'ready',
    statusMessage: ''
  });

  const threads: ReturnType<typeof app.threads.createThread>[] = [];
  for (let i = 1; i <= 7; i++) {
    const t = app.threads.createThread({ title: `项目任务 ${i}`, activeOwnerMemberId: 'm', workspacePath: projDir });
    app.workmates.create(t.id, { isDefault: true });
    threads.push(t);
  }
  const approvalMate = app.workmates.create(threads[6].id, { title: '日志搭档', memberId: 'm', shortId: 'pay-log' }).thread;
  app.db.sqlite.prepare(`
    INSERT INTO v2_pending_approvals(id, thread_id, attempt_id, message_id, kind, title, summary, options_json, status, created_at)
    VALUES('appr_1', ?, 'att_1', 'msg_1', 'permission', '确认命令', 'ls -la', '[]', 'pending', ?)
  `).run(approvalMate.id, new Date().toISOString());

  const { url } = await app.listen(0);
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    await page.goto(url);
    await page.locator('[data-project-id]').first().waitFor();
    assert.equal(await page.locator('#workbench-sidebar .thread-mate-list').count(), 0);

    const projectSection = page.locator('[data-project-id]').filter({ hasText: 'applestore' });
    assert.ok(await projectSection.locator('.project-group-folder').count() >= 1);
    assert.ok(await projectSection.locator('.channel-agent-logo').count() >= 5);
    const indentCheck = await projectSection.evaluate((section) => {
      const heading = section.querySelector<HTMLElement>('.project-group-heading')?.getBoundingClientRect();
      const row = section.querySelector<HTMLElement>('.project-group-items .channel-row')?.getBoundingClientRect();
      return heading && row ? row.left - heading.left : -1;
    });
    assert.ok(indentCheck > 0, `expected project rows to indent inside folder group, got ${indentCheck}`);
    assert.equal(await projectSection.locator('.channel-row').count(), 5);
    await projectSection.getByRole('button', { name: '展开其余 2 条…' }).click();
    assert.equal(await projectSection.locator('.channel-row').count(), 7);

    // Filter by pending approvals -> catches thread[6] via its Mate approval and jumps straight to Mate tab
    await page.locator('.sidebar-status-filters').getByRole('tab', { name: /待确认/ }).click();
    assert.equal(await projectSection.locator('.channel-row').count(), 1);
    await projectSection.getByRole('button', { name: /Mate 待确认/ }).click();
    await page.getByRole('heading', { name: '日志搭档', exact: true, level: 1 }).waitFor();
    await page.locator('.sidebar-status-filters').getByRole('tab', { name: /全部/ }).click();

    // Create Mate: verify NO preset role chips, verify case-insensitive duplicate ID rejected cleanly
    await page.locator('.mate-tabbar').getByRole('button', { name: '新建 Mate', exact: true }).click();
    const createDlg = page.getByRole('dialog', { name: '新建 Mate' });
    assert.equal(await createDlg.getByRole('button', { name: '复核' }).count(), 0);
    await createDlg.getByLabel('Mate 名称').fill('重复检验');
    await createDlg.getByLabel('Mate 唯一 ID').fill('PAY-LOG');
    assert.match(await createDlg.getByRole('alert').textContent() || '', /已被占用/);
    await createDlg.getByLabel('Mate 唯一 ID').fill('build-qa');
    await createDlg.getByRole('button', { name: '创建', exact: true }).click();
    await page.getByRole('heading', { name: '重复检验', exact: true, level: 1 }).waitFor();
    await page.locator('.thread-id-pill', { hasText: 'build-qa' }).waitFor();

    // Edit Mate name & shortId via tab edit button
    await page.locator('.mate-tab-wrap').getByRole('button', { name: '编辑 重复检验' }).click();
    const editDlg = page.getByRole('dialog', { name: '编辑 Mate' });
    await editDlg.getByLabel('Mate 名称').fill('构建检查');
    await editDlg.getByLabel('Mate 唯一 ID').fill('qa-check');
    await editDlg.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('heading', { name: '构建检查', exact: true, level: 1 }).waitFor();
    await page.locator('.thread-id-pill', { hasText: 'qa-check' }).waitFor();

    for (const width of [1360, 390, 280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const dark of [false, true]) {
        await page.evaluate(isDark => document.documentElement.classList.toggle('dark', isDark), dark);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      }
    }
  } finally {
    await browser.close();
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test('Relay attribution distinguishes Mate messages from user bubbles, shows live timer bar, and renders redesigned wake-up panel', { timeout: 60_000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-v403-ui-'));
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), staticWebDir: path.resolve('dist/web'), autoImportAgentHub: false });
  app.db.setSetting('duolabase', { enabled: false });
  app.db.upsertMember({
    id: 'm',
    name: 'Codex',
    platformId: 'codex',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 },
    status: 'ready',
    statusMessage: ''
  });

  const liveHooks = { release: () => {}, emitSecond: () => {}, firstReady: () => {} };
  const mateFirstChunkDone = new Promise<void>(resolve => { liveHooks.firstReady = resolve; });

  app.registry.mockDriver.handlers.set('m', async (input, onEvent) => {
    if (input.prompt.includes('开始排查 Compresso')) {
      onEvent?.({ kind: 'tool', toolId: 't-live-1', toolName: '读取源文件', toolStatus: 'done' });
      onEvent?.({ kind: 'delta', text: '正在排查 Compresso 批量删除逻辑…' });
      liveHooks.firstReady();
      liveHooks.emitSecond = () => {
        onEvent?.({ kind: 'delta', text: '\n\n正在运行回归测试…' });
      };
      await new Promise<void>(resolve => { liveHooks.release = resolve; });
      return { text: '正在排查 Compresso 批量删除逻辑…\n\n正在运行回归测试…\n\n排查与回归已完成。' };
    }
    if (input.prompt.includes('按约定独立验收实际产物')) {
      return { text: '独立验收结论：确认交付符合要求。' };
    }
    if (input.prompt.includes('ASC只读核查的具体阻断')) {
      return { text: '已接手：继续客户端修复，不等 ASC。' };
    }
    if (input.prompt.includes('请先给主会话发一条阻塞回报')) {
      return { text: '已发送汇报给主会话。' };
    }
    return { text: '主会话正常人工回复。' };
  });

  const mainThread = app.threads.createThread({ title: 'Appstore', activeOwnerMemberId: 'm', workspacePath: temp, shortId: 'T16' });
  const mateThread = app.workmates.create(mainThread.id, { title: 'Mate（默认）', shortId: 'M16' }).thread;

  // 1. Human user turn -> stays owner-message
  await app.threads.sendUserMessage({ threadId: mainThread.id, body: '你隔10分钟去检查一下' });

  // 2. Active scheduled watch (10 min interval) watching Mate next turn
  app.workmates.watch({
    observerThreadId: mainThread.id,
    targetThreadId: mateThread.id,
    intervalSeconds: 600,
    review: true,
    checkpoints: true,
    instructions: '每 10 分钟检查一次真实代码差异、构建日志和线上核查阻断，节点完工立即复核。'
  });

  // 3. Mate relay message sent back to main thread -> must render as relay-message, NOT owner-message
  app.workmates.send({
    sourceThreadId: mateThread.id,
    targetThreadId: mainThread.id,
    eventId: 'ev-mate-report-1',
    kind: 'message',
    body: 'M16已开始，基线已保存。ASC只读核查的具体阻断：当前缺少签名凭证，我继续客户端修复。'
  });

  // Wait until Mate relay turn settles on main thread
  for (let i = 0; i < 80; i++) {
    if (app.threads.listMessages(mainThread.id).some(msg => msg.authorKind === 'agent' && msg.body.includes('已接手'))) break;
    await new Promise(resolve => setTimeout(resolve, 40));
  }

  // 4. Automated system completion-review trigger -> must render as collapsed 1-line divider, NOT prompt wall
  app.workmates.send({
    sourceThreadId: mateThread.id,
    targetThreadId: mainThread.id,
    eventId: 'ev-review-trigger-1',
    kind: 'review',
    body: '本次执行已完成。按约定独立验收实际产物，报告通过项、未达标项和证据。\n\n执行标识：msg_demo'
  });
  for (let i = 0; i < 80; i++) {
    if (app.threads.listMessages(mainThread.id).some(msg => msg.authorKind === 'agent' && msg.body.includes('确认交付符合要求'))) break;
    await new Promise(resolve => setTimeout(resolve, 40));
  }

  const flows = app.workmates.flows(mainThread.id);
  assert.ok(flows.some(f => f.sourceShortId === 'M16' && f.targetShortId === 'T16' && Boolean(f.preview)));

  const { url } = await app.listen(0);
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    await page.goto(url);
    await page.getByRole('heading', { name: 'Appstore', exact: true, level: 1 }).waitFor();

    // Verify human bubble is owner-message while Mate report is relay-message
    const humanMsg = page.locator('.chat-message.owner-message').filter({ hasText: '你隔10分钟去检查一下' });
    await humanMsg.waitFor();
    assert.equal(await page.locator('.chat-message.owner-message').filter({ hasText: 'ASC只读核查的具体阻断' }).count(), 0);
    assert.equal(await page.locator('.chat-message.owner-message').filter({ hasText: '按约定独立验收实际产物' }).count(), 0);

    const relayMsg = page.locator('.chat-message.relay-message').filter({ hasText: 'ASC只读核查的具体阻断' });
    await relayMsg.waitFor();
    await relayMsg.locator('.relay-kind-badge', { hasText: 'Mate 汇报' }).waitFor();
    await relayMsg.locator('.relay-source-btn', { hasText: 'M16 · Mate（默认）' }).waitFor();

    // Verify automated system trigger renders as quiet 1-line divider collapsed by default
    const sysDivider = page.locator('.system-trigger-divider').filter({ hasText: '自动完工验收' });
    await sysDivider.waitFor();
    await sysDivider.locator('.system-trigger-source', { hasText: 'M16 · Mate（默认）' }).waitFor();
    assert.equal(await sysDivider.locator('.system-trigger-detail').count(), 0);
    await sysDivider.getByRole('button', { name: '查看指令' }).click();
    await sysDivider.locator('.system-trigger-detail', { hasText: '按约定独立验收实际产物' }).waitFor();
    await sysDivider.getByRole('button', { name: '收起' }).click();
    assert.equal(await sysDivider.locator('.system-trigger-detail').count(), 0);

    // Verify always-visible HUD capsule shows live watch indicator EVEN WITH BOARD CLOSED
    const hudOverlay = page.locator('.comm-hud-overlay');
    const hudCapsule = hudOverlay.locator('.hud-capsule');
    await hudCapsule.waitFor();
    await hudCapsule.locator('.hud-live-dot').waitFor();

    // Open one-page HUD board and inspect watch card + structured deliveries + capture evidence screenshot
    await hudCapsule.click();
    const panel = page.getByRole('region', { name: '会话状态' });
    await panel.locator('.hud-watch-item').first().waitFor();
    await panel.locator('.hud-watch-meta', { hasText: '每 10 分钟' }).waitFor();
    await panel.locator('.hud-watch-top', { hasText: 'M16' }).waitFor();
    await panel.getByRole('button', { name: /协作投递/ }).click();
    await panel.locator('.hud-flow-list .hud-flow-link', { hasText: 'M16' }).first().waitFor();

    await fs.mkdir(path.resolve('evidence/v2-final'), { recursive: true });
    await page.locator('.messages-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.screenshot({ path: path.resolve('evidence/v2-final/v410-timeline-clean.png') });
    await panel.getByRole('button', { name: '关闭会话状态' }).click();

    // Start live turn on Mate (M16) in background while still viewing T16, then switch to M16 tab -> must immediately show live streamed commentary!
    const mateTurnPromise = app.threads.sendUserMessage({ threadId: mateThread.id, body: '开始排查 Compresso' });
    await mateFirstChunkDone;
    const listBadge = page.locator('.channel-mate-jump').filter({ hasText: 'Mate 运行' });
    await listBadge.waitFor();
    const compactBadge = page.locator('.mate-tabbar .mate-tab-btn').filter({ hasText: 'M16' })
      .locator('[data-live-status="running"]');
    await compactBadge.getByText('运行中', { exact: true }).waitFor();
    assert.ok(await compactBadge.evaluate(el => el.classList.contains('sidebar-chip') && el.classList.contains('is-run')));

    await page.setViewportSize({ width: 1680, height: 900 });
    await page.getByRole('button', { name: '隐藏协作空间' }).click();
    const wing = page.locator('.mate-wing-card');
    const wingBadge = wing.getByRole('button', { name: 'Mate（默认）', exact: true })
      .locator('[data-live-status="running"]');
    await wingBadge.getByText('运行中', { exact: true }).waitFor();
    for (const dark of [false, true]) {
      if (dark) await page.locator('.comm-theme-toggle').click();
      await page.waitForFunction(() => {
        const card = getComputedStyle(document.querySelector('.mate-wing-card [data-live-status="running"]')!);
        const list = getComputedStyle(document.querySelector('.channel-mate-jump.is-run')!);
        return card.color === list.color && card.backgroundColor === list.backgroundColor;
      });
      const captureDir = process.env.DUOLAWORK_MATE_CAPTURES;
      if (captureDir) await wing.screenshot({path: path.join(captureDir, `mate-status-${dark ? 'dark' : 'light'}.png`)});
    }
    await page.locator('.comm-theme-toggle').click();
    await page.getByRole('button', { name: '展开协作空间' }).click();
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.locator('.mate-tabbar .mate-tab-btn', { hasText: 'M16' }).click();
    await page.getByRole('heading', { name: 'Mate（默认）', exact: true, level: 1 }).waitFor();
    await page.locator('.chat-message:not(.owner-message)').filter({ hasText: '正在排查 Compresso 批量删除逻辑…' }).waitFor();

    // Emit second live paragraph delta and confirm lossless no-duplicate concatenation
    liveHooks.emitSecond();
    await page.locator('.chat-message:not(.owner-message)').filter({ hasText: '正在运行回归测试…' }).waitFor();
    const countFirstChunk = await page.evaluate(() => (document.body.innerText.match(/正在排查 Compresso 批量删除逻辑…/g) || []).length);
    assert.equal(countFirstChunk, 1);

    liveHooks.release();
    await mateTurnPromise;
    await page.locator('.chat-message:not(.owner-message)').filter({ hasText: '排查与回归已完成。' }).waitFor();

    for (const width of [1360, 390, 280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const dark of [false, true]) {
        await page.evaluate(isDark => document.documentElement.classList.toggle('dark', isDark), dark);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      }
    }
  } finally {
    liveHooks.release();
    await browser.close();
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
});
