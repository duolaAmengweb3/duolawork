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
