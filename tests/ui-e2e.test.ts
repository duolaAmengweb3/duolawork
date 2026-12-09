import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { HandoffNoticeMeta } from '../src/shared/types.js';
import type { TurnStreamEvent } from '../src/server/drivers/types.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { assertChatProse, chatProseSample } from './fixtures/chat-prose.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = path.join(projectRoot, 'evidence', 'v2-final');

function findChromeExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p));
}

async function openAgentSettings(page: import('playwright').Page) {
  await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Agent 设置' });
  await settings.getByRole('list', { name: '可选成员' }).waitFor();
  return settings;
}

async function switchAgent(page: import('playwright').Page, name: string) {
  const settings = await openAgentSettings(page);
  await settings.getByRole('button', { name, exact: true }).click();
  await settings.getByRole('button', { name: '关闭 Agent 设置' }).click();
}

test('WorkMate manages two wake-ups independently and shows a completed review', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-mate-wake-ui-'));
  const app = new DuolaWorkApp({ dbPath: path.join(tmp, 'ui.sqlite'), filesDir: path.join(tmp, 'files'),
    worktreesRoot: path.join(tmp, 'wt'), staticWebDir: path.join(projectRoot, 'dist', 'web'), autoImportAgentHub: false });
  const capabilities = { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 };
  for (const id of ['主流程成员', '复核成员']) {
    app.db.upsertMember({ id, name: id, platformId: 'mock', driverKind: 'mock', location: 'local', capabilities,
      status: 'ready', statusMessage: '', config: {} });
  }
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  app.registry.mockDriver.handlers.set('主流程成员', async () => { await gate; return { text: '交付正文' }; });
  app.registry.mockDriver.handlers.set('复核成员', async () => ({ text: '确认交付正文符合要求。' }));
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace);
  const root = app.threads.createThread({ title: '双唤醒测试', activeOwnerMemberId: '主流程成员', workspacePath: workspace });
  const reviewMate = app.workmates.create(root.id, { title: '我的复核 Mate', memberId: '复核成员' });
  const doc = app.space.createDocument({ threadId: root.id, title: '共享文档.md', content: '共享初稿' });
  app.workmates.workspaceWrite(root.id, 'report.md', null, '当前报告正文');
  const preserved = app.workmates.workspaceWrite(root.id, 'report.md', null, '冲突保留正文');
  const { initialRun } = app.tasks.createOrUpdateTask({ sourceThreadId: root.id, leadMemberId: '主流程成员',
    title: '第二条任务', spec: { goal: '交付第二份结果' }, startImmediately: true });
  assert.ok(initialRun);
  const { url } = await app.listen(0);
  const main = app.threads.sendUserMessage({ threadId: root.id, body: '第一条执行' });
  const run = app.tasks.driveRun(initialRun.id);
  const browser = await chromium.launch({ headless: true, executablePath: findChromeExecutable() });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url);
    assert.equal(await page.locator('#workbench-sidebar .thread-mate-list').count(), 0);
    const mateTab = page.locator('.mate-tabbar').getByRole('button', { name: '我的复核 Mate', exact: true });
    await mateTab.waitFor();
    await mateTab.click();
    await page.getByRole('heading', { name: '我的复核 Mate', level: 1 }).waitFor();
    assert.equal(await page.getByRole('heading', { name: '双唤醒测试' }).count(), 0);
    assert.equal(await page.locator('.chat-composer').count(), 1);
    assert.equal(await mateTab.getAttribute('aria-current'), 'true');
    await page.locator('.comm-hud-overlay .hud-capsule, .comm-hud-overlay .hud-empty-trigger').click();
    const panel = page.getByRole('region', { name: '会话状态' });

    const schedule = panel.getByRole('button', { name: '安排唤醒' });
    const save = panel.getByRole('button', { name: '保存本次唤醒' });
    const active = panel.getByRole('list', { name: '已安排的唤醒' });
    await schedule.click();
    await panel.getByRole('radio', { name: '主会话当前回合' }).check();
    await panel.getByRole('checkbox', { name: '定时检查' }).check();
    await panel.getByRole('spinbutton').fill('0.33');
    await panel.getByPlaceholder('检查或验收要求').fill('第一条只核对正文');
    await save.click();
    const first = active.getByRole('listitem').filter({ hasText: '第一条执行' });
    await first.getByText(/剩/).waitFor();

    await schedule.click();
    await panel.getByRole('radio', { name: '第二条任务' }).check();
    assert.equal(await panel.getByRole('checkbox', { name: '定时检查' }).isChecked(), false);
    await save.click();
    const second = active.getByRole('listitem').filter({ hasText: '第二条任务' });
    await second.waitFor();
    await first.locator('button[aria-label^="编辑 "]').click();
    assert.equal(await panel.getByPlaceholder('检查或验收要求').inputValue(), '第一条只核对正文');
    assert.equal(app.workmates.watches(root.id).find(watch => watch.targetMessageId)?.intervalSeconds, 20);
    await second.locator('button[aria-label^="取消唤醒 "]').click();
    await second.waitFor({ state: 'detached' });
    await first.waitFor();

    release();
    await main;
    const flowsToggle = panel.getByRole('button', { name: /协作投递/ });
    await flowsToggle.waitFor();
    await flowsToggle.click();
    const results = panel.getByRole('list', { name: '协作投递状态' });
    await results.getByRole('listitem').filter({ hasText: '→' }).first().getByText('已完成', { exact: true }).waitFor();
    await page.locator('.conversation-column').getByText('确认交付正文符合要求。', { exact: true }).waitFor();

    const conflicts = page.getByRole('region', { name: '共享文件冲突' });
    await conflicts.getByRole('button', { name: '对比 report.md' }).click();
    await conflicts.getByText('当前报告正文', { exact: true }).waitFor();
    await conflicts.getByText('冲突保留正文', { exact: true }).waitFor();
    await conflicts.getByRole('button', { name: '编辑并合并' }).click();
    await conflicts.getByRole('textbox', { name: '合并内容' }).fill('人工确认合并正文');
    await conflicts.getByRole('button', { name: '保存合并结果' }).click();
    await page.getByText('已保存合并结果', { exact: true }).waitFor();
    await conflicts.waitFor({ state: 'detached' });
    assert.equal(fs.readFileSync(path.join(workspace, 'report.md'), 'utf8'), '人工确认合并正文');
    assert.equal(fs.readFileSync(path.join(workspace, preserved.path), 'utf8'), '冲突保留正文');

    await page.locator('.channel-open-btn').filter({ hasText: '双唤醒测试' }).click();
    await page.getByRole('heading', { name: '双唤醒测试' }).waitFor();
    assert.equal(await page.getByText('确认交付正文符合要求。', { exact: true }).count(), 0);
    const sourceMessage = page.locator('.chat-message').filter({ hasText: '第一条执行' });
    await sourceMessage.hover();
    await sourceMessage.getByRole('button', { name: '转发', exact: true }).click();
    const countBeforeQuote = app.threads.listMessages(reviewMate.thread.id).length;
    await page.getByTestId('forward-menu').getByRole('menuitem', { name: '我的复核 Mate', exact: true }).click();
    await page.locator('.composer-references .is-message-ref').waitFor();
    assert.equal(app.threads.listMessages(reviewMate.thread.id).length, countBeforeQuote);
    await page.locator('.chat-composer textarea').fill('请核对引用内容');
    await page.locator('.chat-composer textarea').press('Enter');
    await page.getByText('请核对引用内容', { exact: false }).first().waitFor();
    await mateTab.click();
    await page.locator('.comm-hud-overlay .hud-capsule, .comm-hud-overlay .hud-empty-trigger').click();
    if ((await results.count()) === 0) {
      await panel.getByRole('button', { name: /协作投递/ }).click();
    }
    await page.waitForFunction(() => {
      const rows = Array.from(document.querySelectorAll('[aria-label="协作投递状态"] li'));
      return rows.filter(row => row.textContent?.includes('已完成')).length >= 1;
    });
    await panel.getByRole('button', { name: '关闭会话状态' }).click();

    const sharedSpace = page.getByRole('complementary', { name: '协作空间' });
    await sharedSpace.getByTestId('space-material-list').getByText('共享文档.md', { exact: true }).click();
    await sharedSpace.getByText('共享初稿', { exact: true }).waitFor();
    await sharedSpace.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = sharedSpace.getByRole('textbox', { name: '文稿编辑器' });
    await editor.fill('从 Mate 修改的共享文档');
    await page.locator('.channel-open-btn').filter({ hasText: '双唤醒测试' }).click();
    assert.equal(await editor.inputValue(), '从 Mate 修改的共享文档');
    await sharedSpace.getByRole('button', { name: '保存修改' }).click();
    await sharedSpace.getByText('从 Mate 修改的共享文档', { exact: true }).waitFor();
    assert.equal(app.artifacts.getArtifact(doc.id)?.headVersion, 2);
    await mateTab.click();
    await sharedSpace.getByText('从 Mate 修改的共享文档', { exact: true }).waitFor();

    await page.locator('.mate-tabbar').getByRole('button', { name: '新建 Mate', exact: true }).click();
    await page.getByRole('dialog', { name: '新建 Mate' }).getByRole('button', { name: '创建', exact: true }).click();
    await page.getByRole('heading', { name: 'Mate 1', exact: true, level: 1 }).waitFor();
    assert.equal(await page.locator('.chat-composer').count(), 1);
    const settings = await openAgentSettings(page);
    assert.equal(await settings.getByRole('button', { name: '主流程成员', exact: true }).getAttribute('aria-current'), 'true');
    await settings.getByRole('button', { name: '复核成员', exact: true }).click();
    await settings.getByRole('button', { name: '关闭 Agent 设置' }).click();
    await page.locator('.composer-settings-trigger', { hasText: '复核成员' }).waitFor();
    assert.equal(app.threads.getThread(root.id)?.activeOwnerMemberId, '主流程成员');
    await page.getByRole('button', { name: '重命名对话' }).click();
    const titleInput = page.locator('.comm-header input.dw-input');
    await titleInput.fill('资料搭档');
    await titleInput.press('Enter');
    await page.getByRole('heading', { name: '资料搭档', exact: true, level: 1 }).waitFor();
    await sharedSpace.getByText('从 Mate 修改的共享文档', { exact: true }).waitFor();
    await sharedSpace.getByRole('button', { name: '返回列表' }).click();
    await sharedSpace.locator('.space-tabs').getByRole('button', { name: /任务/ }).click();
    await sharedSpace.getByRole('button', { name: '指派任务', exact: true }).click();
    assert.equal(await page.getByRole('radio', { name: '资料搭档', exact: true }).isChecked(), true);

    await page.locator('.channel-open-btn').filter({ hasText: '双唤醒测试' }).click();
    await page.locator('.comm-hud-overlay .hud-capsule, .comm-hud-overlay .hud-empty-trigger').click();
    await panel.getByRole('button', { name: '安排唤醒', exact: true }).click();
    await panel.getByRole('radio', { name: '资料搭档下一轮', exact: true }).check();
    await panel.getByRole('checkbox', { name: '开发节点检查' }).check();
    await panel.getByRole('button', { name: '保存本次唤醒' }).click();
    await panel.getByRole('list', { name: '已安排的唤醒' }).getByText('资料搭档 · 下一轮', { exact: true }).waitFor();
    assert.ok(app.workmates.watches(root.id).some(watch => watch.observerThreadId === root.id && watch.checkpoints && watch.review));
  } finally {
    release();
    await Promise.allSettled([main, run]);
    await browser.close();
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P4-04 & Audit Pitfall #5: Real Browser E2E verifies unified + 新对话, per-thread isolation, multi-run artifact switching, and accurate origin-thread return', async () => {
  const distWeb = path.join(projectRoot, 'dist', 'web');
  assert.ok(fs.existsSync(path.join(distWeb, 'index.html')), 'Built dist/web/index.html must exist');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw2-ui-e2e-'));
  fs.mkdirSync(evidenceDir, { recursive: true });

  const app = new DuolaWorkApp({
    dbPath: path.join(tmpDir, 'ui.sqlite'),
    worktreesRoot: path.join(tmpDir, 'wt'),
    staticWebDir: distWeb,
    autoImportAgentHub: false
  });

  app.db.upsertMember({
    id: 'mem_gemini',
    name: 'Gemini2VPS',
    platformId: 'antigravity',
    driverKind: 'mock',
    location: 'remote-bridge',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 },
    status: 'ready',
    statusMessage: 'ready',
    config: {}
  });
  app.db.upsertMember({
    id: 'mem_codex',
    name: 'Codex',
    platformId: 'codex',
    driverKind: 'mock',
    location: 'local',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 },
    status: 'ready',
    statusMessage: 'ready',
    config: {}
  });

  app.registry.mockDriver.handlers.set('mem_gemini', async (inp) => {
    if (inp.scopeKey.startsWith('task_lead:')) {
      return { text: '{"verdict":"accept","comments":"早报审核通过"}' };
    }
    return { text: 'Gemini2VPS 已收到你的消息' };
  });
  app.registry.mockDriver.handlers.set('mem_codex', async (inp) => ({
    text:
      inp.scopeKey.startsWith('thread:') || inp.scopeKey.startsWith('thread_owner:')
        ? '已整理完成：连接器采用 **DuolaBase MCP** 统一托管与 OAuth 鉴权。\n\n' + chatProseSample
        : `Codex 完成步骤产物 (${inp.scopeKey})`
  }));

  // Seed two distinct threads and a 2-run scheduled task originating from Thread B ("每日早晚报选题")
  const threadA = app.threads.createThread({
    title: '连接器架构整理',
    activeOwnerMemberId: 'mem_codex',
    initialDocTitle: '连接器改造说明.md',
    initialDocContent: '# 连接器目录结构\n测试结果：120/120 通过'
  });
  await app.threads.sendUserMessage({
    threadId: threadA.id,
    body: '请帮我核对 DuolaBase 连接器的整体架构设计'
  });
  const threadB = app.threads.createThread({
    title: '每日早晚报选题',
    activeOwnerMemberId: 'mem_gemini',
    initialDocTitle: '早晚报栏目要求.md',
    initialDocContent: '# 每日早晚报标准\n每天 08:00、20:00 自动执行'
  });

  const { task: cronTask } = app.tasks.createOrUpdateTask({
    sourceThreadId: threadB.id,
    title: '每日 AI 与链上早晚报',
    kind: 'scheduled',
    cronExpr: '0 8,20 * * *',
    leadMemberId: 'mem_gemini',
    spec: {
      goal: '准点产出早晚报',
      steps: [
        {
          stepOrder: 1,
          title: '整理市场重点并成稿',
          assigneeMemberId: 'mem_codex',
          brief: '整理重点',
          acceptanceCriteria: '准确'
        }
      ]
    }
  });

  const r1 = app.tasks.instantiateRun({ taskId: cronTask.id, plannedSlotAt: 'slot:1', triggerType: 'cron' }).run;
  await app.tasks.driveRun(r1.id);
  const r2 = app.tasks.instantiateRun({ taskId: cronTask.id, plannedSlotAt: 'slot:2', triggerType: 'cron' }).run;
  await app.tasks.driveRun(r2.id);

  const { url } = await app.listen(0, '127.0.0.1');
  const chromePath = findChromeExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : {})
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'networkidle' });

    // 0. Default Light Theme on initial open & verify official DuolaWork + Agent logos actually render
    const startsDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    assert.equal(startsDark, false, 'Workbench opens in modern crisp light mode by default');
    const loadedLogos = await page.evaluate(() =>
      Array.from(document.querySelectorAll('img')).map((img) => ({
        alt: img.alt,
        complete: img.complete,
        naturalWidth: img.naturalWidth
      }))
    );
    assert.ok(loadedLogos.some((i) => i.alt === 'DuolaWork' && i.complete && i.naturalWidth > 0), 'DuolaWork brand logo must load');
    assert.ok(loadedLogos.some((i) => i.alt === 'Codex' && i.complete && i.naturalWidth > 0), 'Codex agent logo must load');
    assert.ok(loadedLogos.some((i) => i.alt === 'Antigravity' && i.complete && i.naturalWidth > 0), 'Antigravity agent logo must load');

    const leftDivider = page.getByRole('separator', { name: '对话列表宽度' });
    const rightDivider = page.getByRole('separator', { name: '协作空间宽度' });
    const widths = () => page.evaluate(() =>
      ['.comm-sidebar', '.conversation-column', '.collaboration-space'].map((selector) =>
        Math.round(document.querySelector(selector)?.getBoundingClientRect().width ?? 0)));
    const dragBy = async (divider: typeof leftDivider, dx: number) => {
      const box = await divider.boundingBox();
      assert.ok(box);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y, { steps: 5 });
      await page.mouse.up();
    };
    const [left, center, right] = await widths();
    await dragBy(leftDivider, 60);
    assert.deepEqual(await widths(), [left + 60, center - 60, right]);
    // A quick native drag may release at a new coordinate without a final mousemove.
    const rightHit = await rightDivider.boundingBox();
    assert.ok(rightHit);
    const input = await context.newCDPSession(page);
    const hit = { x: rightHit.x + rightHit.width / 2, y: rightHit.y + 14, button: 'left' as const, clickCount: 1 };
    await input.send('Input.dispatchMouseEvent', { ...hit, type: 'mousePressed', buttons: 1 });
    await input.send('Input.dispatchMouseEvent', { ...hit, type: 'mouseReleased', x: hit.x - 24, buttons: 0 });
    await input.detach();
    assert.equal((await widths())[2], right + 24);
    await dragBy(rightDivider, -24);
    const custom = [left + 60, center - 108, right + 48];
    assert.deepEqual(await widths(), custom);
    for (const thread of [threadA, threadB]) {
      await page.locator('.channel-open-btn').filter({ hasText: thread.title }).click();
      await page.getByRole('heading', { name: thread.title, exact: true }).waitFor();
      assert.deepEqual(await widths(), custom);
    }
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await widths(), custom);
    await page.getByRole('button', { name: '隐藏协作空间' }).click();
    assert.deepEqual(await widths(), [custom[0], custom[1] + custom[2], 0]);
    await page.getByRole('button', { name: '展开协作空间', exact: true }).click();
    assert.deepEqual(await widths(), custom);
    await page.getByRole('button', { name: '展开协作空间宽度' }).click();
    assert.ok((await widths())[2] > custom[2]);
    await page.getByRole('button', { name: '标准协作空间宽度' }).click();
    assert.deepEqual(await widths(), custom);
    await page.setViewportSize({ width: 900, height: 800 });
    await rightDivider.press('End');
    const constrained = await widths();
    assert.equal(constrained.reduce((sum, n) => sum + n, 0), 900, 'All three panes fit the window');
    assert.equal(constrained[1], 360, 'The composer keeps usable room even at the drag limit');
    await rightDivider.press('Home');
    await rightDivider.press('ArrowLeft');
    assert.equal((await widths())[2], Number(await rightDivider.getAttribute('aria-valuemin')) + 16);
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await leftDivider.isVisible(), false);
    assert.equal(await rightDivider.isVisible(), false);
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    const mobileThread = page.locator('.comm-sidebar .channel-copy').first();
    await mobileThread.waitFor({ state: 'visible', timeout: 2500 });
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-members').click();
    await page.getByRole('heading', { name: '成员与用量统计' }).waitFor();
    await page.getByRole('button', { name: '返回对话', exact: true }).click();
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await mobileThread.click();
    await page.getByRole('button', { name: '展开协作空间', exact: true }).click();
    const mobilePanel = await page.locator('.collaboration-space').boundingBox();
    assert.ok(mobilePanel && mobilePanel.x >= 0 && mobilePanel.x + mobilePanel.width <= 391);
    await page.getByRole('button', { name: '收起协作空间' }).click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: '展开协作空间', exact: true }).click();
    await leftDivider.dblclick();
    await rightDivider.dblclick();
    assert.deepEqual(await widths(), [left, center, right]);

    // 1. Verify unified 4 compact nav entries & clean navigation across Management Views
    for (const [navLabel, expectedHeading] of [
      ['成员与用量', '成员与用量统计'],
      ['连接器', '连接器统一管理'],
      ['Vault 凭证库', '全局凭证库 (Vault)'],
      ['定时任务', '任务与定时总览']
    ] as const) {
      await page.getByTestId('sidebar-settings-btn').click();
      await page.getByTestId('settings-tab-' + ({'成员与用量':'members','连接器':'connectors','Vault 凭证库':'vault','定时任务':'schedules'}[navLabel])).click();
      await page.waitForSelector(`h1:has-text("${expectedHeading}")`);
    }

    // 2. Verify single `+ 新对话` entry & create a fresh conversation (NO empty placeholder .md)
    await page.getByRole('button', { name: '新对话' }).click();
    await page.waitForSelector('h1:has-text("新对话 3")');
    await page.waitForSelector('text=协作空间');
    await page.waitForSelector('text=还没有资料');
    assert.equal(await page.locator('text=新对话 3-文稿.md').count(), 0, 'Empty thread must not pre-create empty .md');

    // 3. Collaboration Space: add link, quote to ReferenceChip pill, move to Trash + Undo restore, collapse/expand
    await page.getByRole('button', { name: '新建资料' }).click();
    await page.getByRole('button', { name: '添加链接' }).click();
    await page.getByPlaceholder('链接标题').fill('参考文档');
    await page.getByPlaceholder('https://...').fill('https://example.com');
    await page.getByRole('button', { name: '确认' }).click();
    await page.waitForSelector('text=参考文档');

    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 参考文档' }).press('Enter');
    await page.getByRole('button', { name: '引用到对话' }).click();
    await page.waitForSelector('button[aria-label="移除引用 参考文档"]');

    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 参考文档' }).press('Enter');
    await page.getByRole('button', { name: '移到回收站' }).click();
    await page.waitForSelector('button:has-text("撤销")');
    await page.getByRole('button', { name: '撤销' }).click();
    await page.waitForSelector('text=参考文档');

    await page.getByRole('button', { name: '收起协作空间' }).click();
    assert.equal(await page.locator('aside[aria-label="协作空间"]').count(), 0);
    await page.getByRole('button', { name: '展开协作空间' }).click();
    await page.waitForSelector('aside[aria-label="协作空间"]');

    // 4. Click Thread A ("连接器架构整理") -> verify owner is Codex, formatted Markdown & right doc "连接器改造说明.md", and workspace binding IS shown for Codex (local Coding Agent)
    await page.getByRole('button', { name: /连接器架构整理/ }).click();
    await page.waitForSelector('h1:has-text("连接器架构整理")');
    await page.waitForSelector('text=连接器改造说明.md');
    assert.ok(
      await page
        .getByTestId('space-material-list')
        .locator('.material-item-title:has-text("连接器改造说明.md")')
        .isVisible()
    );
    assert.equal(await page.getByRole('button', { name: '选择工作目录', exact:true }).count(), 1, 'Coding Agent thread shows 绑定工作目录');

    // Hold the second document response so the previous editor cannot receive a quick save.
    const original = app.artifacts.getArtifact(threadA.boundArtifactId!)!;
    const second = app.artifacts.createArtifact({
      sourceThreadId: threadA.id, title: '第二份测试文稿.md', content: '第二份原文',
      writerKind: 'user', writerId: 'owner'
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /连接器架构整理/ }).first().click();
    const openOriginal = page
      .getByTestId('space-material-list')
      .locator('.material-item-title', { hasText: original.title });
    await openOriginal.click();
    await page.locator('.space-detail-heading h2', { hasText: original.title }).waitFor();
    await page.getByRole('button', { name: '返回列表' }).click();
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => { releaseResolve = resolve; });
    await page.route('**/api/v2/artifacts/' + second.id, async (route) => {
      if (route.request().method() === 'GET') {
        enteredResolve();
        await release;
      }
      await route.continue();
    });
    await page
      .getByTestId('space-material-list')
      .locator('.material-item-title', { hasText: second.title })
      .click();
    await entered;
    try {
      assert.equal(await page.getByRole('button', { name: '保存修改' }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).count(), 0);
      await page.getByRole('button', { name: '返回列表' }).click();
      await openOriginal.click();
      await page.locator('.space-detail-heading h2', { hasText: original.title }).waitFor();
    } finally {
      releaseResolve();
    }
    await page.unrouteAll({ behavior: 'wait' });
    await page.getByRole('button', { name: '返回列表' }).click();
    await page
      .getByTestId('space-material-list')
      .locator('.material-item-title', { hasText: second.title })
      .click();
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await page.getByRole('textbox', { name: '文稿编辑器' }).fill('仅修改第二份');
    await page.getByRole('button', { name: '保存修改' }).click();
    await page.getByText('已保存为 v2').waitFor();
    assert.equal(app.artifacts.getArtifact(second.id)?.content, '仅修改第二份');
    assert.equal(app.artifacts.getArtifact(original.id)?.headVersion, original.headVersion);
    await page.getByRole('button', { name: '返回列表' }).click();

    // Capture Modern Light Theme Workbench Screenshot cleanly
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(evidenceDir, 'workbench-light.png') });

    // 5. Open Scheduled Task ("每日 AI 与链上早晚报") via `定时任务` overview page -> verify Run #2 vs Run #1 switch right-hand artifact independently!
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-schedules').click();
    await page.waitForSelector('h1:has-text("任务与定时总览")');
    await page.getByRole('button', { name: '查看详情' }).first().click();
    await page.getByRole('heading', { name: '每日早晚报选题' }).waitFor();
    await page.getByRole('region', { name: '每日 AI 与链上早晚报' }).getByRole('button', { name: '全屏查看任务' }).click();
    await page.waitForSelector('h1:has-text("每日 AI 与链上早晚报")');
    await page.waitForSelector('text=(第2期).md');
    assert.ok(await page.locator('text=(第2期).md').isVisible(), 'Run #2 artifact shown initially');
    const taskWidths = await widths();
    await dragBy(rightDivider, 28);
    assert.deepEqual(await widths(), [taskWidths[0], taskWidths[1] + 28, taskWidths[2] - 28]);
    await rightDivider.dblclick();

    await page.getByRole('button', { name: /第 1 期/ }).click();
    await page.waitForSelector('text=(第1期).md');
    assert.ok(await page.locator('text=(第1期).md').isVisible(), 'Switching to Run #1 updates right-hand artifact to Run #1');

    // 6. Click "发回原对话继续改" while viewing the Scheduled Task -> MUST return to Thread B ("每日早晚报选题"), NOT Thread A!
    await page.getByRole('button', { name: '发回原对话继续改' }).click();
    await page.waitForSelector('h1:has-text("每日早晚报选题")');
    assert.equal(await page.getByRole('button', { name: '选择工作目录', exact:true }).count(), 0, 'Non-local agent thread hides 绑定工作目录 when unbound');
    const prefilled = await page.getByRole('textbox', { name: '给 Gemini2VPS 发消息…' }).inputValue();
    assert.match(prefilled, /第1期/, 'Input prefilled with exact Run #1 artifact reference in origin Thread B');

    // 7. Visual Context Handoff Divider + Expandable Inspector:
    //    Switch owner from Gemini2VPS -> Codex inside Thread B, verify pending divider -> preview -> send -> delivered inspector!
    await switchAgent(page, 'Codex');
    await page.waitForSelector('text=上下文交接待处理');
    await page.getByRole('button', { name: /上下文交接待处理/ }).click();
    await page.waitForSelector('[aria-label="上下文交接详情"]');
    await page.waitForSelector('text=待发送下条消息时触发');

    const composerBox = page.getByRole('textbox', { name: /给 Codex.*发消息/ });
    await composerBox.fill('请基于当前讨论整理交付清单');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForSelector('text=上下文已交接');
    await page.waitForSelector('text=本次实际传递上下文快照');
    await page.waitForSelector('text=已整理完成');
    const formattedReply = page.locator('.dw-chat-prose').filter({ hasText: '分段续写容易漂移' }).last();
    await assertChatProse(formattedReply, 15, 25);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(evidenceDir, 'workbench-handoff-inspector.png') });

    // 8. Toggle Dark Theme & verify colorScheme + capture screenshot after transition settles
    await page.getByRole('button', { name: '切换深浅主题' }).click();
    await page.waitForTimeout(250);
    const scheme = await page.evaluate(() => document.documentElement.style.colorScheme);
    assert.equal(scheme, 'dark', 'Dark mode sets root colorScheme=dark');
    await assertChatProse(formattedReply, 15, 25);
    await page.screenshot({ path: path.join(evidenceDir, 'workbench-dark.png') });

    // Previously saved diagnostics may claim an unrelated sender. Check persisted rows as the UI sees them.
    const historyReply = (authorId: string, body: string, handoffMeta?: HandoffNoticeMeta) =>
      app.threads.appendSystemMessage({ threadId: threadB.id, authorKind: 'agent', authorId, body, handoffMeta });
    const oldMeta = { status: 'delivered' as const, fromMemberId: 'mem_gemini', toMemberId: 'mem_codex' };
    const own = historyReply('mem_codex', '同成员会话已恢复', { ...oldMeta, reason: 'session_reset' });
    historyReply('mem_codex', '已读回自己的历史', {
      ...oldMeta, reason: 'late_arrival', lateArrivalSeqs: [own.seq], includedFromSeq: own.seq, includedToSeq: own.seq
    });
    const foreign = historyReply('mem_gemini', '前一位成员返回了补充结果');
    historyReply('mem_codex', '已收到另一位成员的补充', {
      ...oldMeta, fromMemberId: 'unrelated-member', reason: 'late_arrival',
      lateArrivalSeqs: [own.seq, foreign.seq], includedFromSeq: own.seq, includedToSeq: foreign.seq
    });
    const staleSwitch = app.threads.appendSystemMessage({
      threadId: threadB.id, authorKind: 'switch_notice', authorId: 'system', body: '已切换至 Codex',
      handoffMeta: { ...oldMeta, status: 'pending', reason: 'member_switch' }
    });
    assert.equal(app.threads.listMessages(threadB.id, { fromSeq: staleSwitch.seq }).length, 0);
    assert.equal(app.threads.previewPendingHandoff(threadB.id).meta.fromMemberId, null);
    await page.getByText('已收到另一位成员的补充', { exact: true }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: /每日早晚报选题/ }).first().click();
    await page.getByText('已读回自己的历史', { exact: true }).waitFor();
    const dividers = page.locator('.messages-scroll .handoff-divider-pill');
    assert.equal(await dividers.count(), 2, 'Only the owner switch and the real cross-agent late result are shown');
    assert.match(await dividers.nth(0).innerText(), /上下文已交接[\s\S]*Gemini2VPS[\s\S]*Codex/);
    assert.match(await dividers.nth(1).innerText(), /已补交跨成员回复[\s\S]*Gemini2VPS[\s\S]*Codex[\s\S]*1 条/);

    assert.ok(threadA.id !== threadB.id);
    await context.close();
  } finally {
    await browser.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DW2-26: Real-human full Chrome click-through across Chat, Archive/Undo, Tasks/Schedules, Space Materials, Members, Connectors, Vault & Dark Mode', async () => {
  const distWeb = path.join(projectRoot, 'dist', 'web');
  assert.ok(fs.existsSync(path.join(distWeb, 'index.html')), 'Built dist/web/index.html must exist');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw2-human-click-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(tmpDir, 'human.sqlite'),
    worktreesRoot: path.join(tmpDir, 'wt'),
    staticWebDir: distWeb,
    autoImportAgentHub: false
  });

  app.db.upsertMember({
    id: 'm_codex',
    name: 'Codex',
    platformId: 'codex',
    driverKind: 'mock',
    location: 'local',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 },
    status: 'ready',
    statusMessage: '在线',
    config: {}
  });
  app.db.upsertMember({
    id: 'm_gemini',
    name: 'Gemini2VPS',
    platformId: 'antigravity',
    driverKind: 'mock',
    location: 'remote-bridge',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2 },
    status: 'ready',
    statusMessage: '在线',
    config: {}
  });
  app.db.upsertMember({
    id: 'm_offline',
    name: 'OfflineBot',
    platformId: 'openai',
    driverKind: 'mock',
    location: 'local',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    status: 'offline',
    statusMessage: '离线',
    config: {}
  });

  // Enable mock DuolaBase token so Connectors & Vault pages render realistic items
  app.db.setSetting('duolabase', { enabled: true, endpoint: 'https://duolabase.example.com/mcp', token: 'mock_tok' });

  let releaseSlowChat!: () => void;
  app.registry.mockDriver.handlers.set('m_codex', async (inp) => {
    if (inp.prompt.includes('TRIGGER_SLOW')) {
      return new Promise((resolve) => {
        releaseSlowChat = () => resolve({ text: '慢回合延时完成' });
      });
    }
    if (inp.scopeKey.startsWith('step:') && inp.prompt.includes('HOLD_STEP')) {
      return new Promise(() => {}); // stays pending until user clicks Stop
    }
    if (inp.prompt.includes('【循环定时任务') && inp.prompt.includes('追踪链上新项目动态')) {
      return {
        text: [
          '明白！你还没指定具体的执行频率，请先确认一下：',
          '<duolawork_ask>{"title":"确认定时频率","targetMemberName":"Codex","questions":[{"question":"请问希望多久自动执行一次？","options":["每天 08:00","工作日 09:00","每周一 10:00"],"multiSelect":false}]}</duolawork_ask>'
        ].join('\n')
      };
    }
    if (inp.prompt.includes('【一次性任务') && inp.prompt.includes('HOLD_STEP')) {
      return {
        text: [
          '已理解需求并为你立项启动执行：',
          '<duolawork_task>{"title":"测试派单校验","kind":"once","leadMemberId":"Codex","goal":"测试派单校验","steps":[{"stepOrder":1,"title":"HOLD_STEP","assigneeMemberId":"Codex","brief":"HOLD_STEP"}]}</duolawork_task>'
        ].join('\n')
      };
    }
    return { text: 'Codex 正常回复完成' };
  });
  app.registry.mockDriver.handlers.set('m_gemini', async (inp) => {
    if (inp.prompt.includes('CREATE_3_SCHEDULES')) {
      return {
        text: [
          '已在当前新群建好早中晚三次推送任务！',
          `<duolawork_task>{"title":"早报08:00","kind":"scheduled","cronExpr":"0 8 * * *","leadMemberId":"Gemini2VPS","goal":"早报"}</duolawork_task>`,
          `<duolawork_task>[{"title":"午报14:00","kind":"scheduled","cronExpr":"0 14 * * *","leadMemberId":"Gemini2VPS","goal":"午报"},{"title":"晚报20:00","kind":"scheduled","cronExpr":"0 20 * * *","leadMemberId":"Gemini2VPS","goal":"晚报"}]</duolawork_task>`
        ].join('\n')
      };
    }
    return { text: 'Gemini2VPS 已回复' };
  });
  app.registry.mockDriver.handlers.set('m_offline', async () => {
    throw new Error('模拟离线节点不可达');
  });

  const thread1 = app.threads.createThread({ title: '主测试对话', activeOwnerMemberId: 'm_gemini' });
  const thread2 = app.threads.createThread({ title: '并行第二个对话', activeOwnerMemberId: 'm_codex' });

  const { url } = await app.listen(0, '127.0.0.1');
  const chromePath = findChromeExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : {})
  });

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const badResponses: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        badResponses.push(`${res.status()} ${new URL(res.url()).pathname}`);
      }
    });

    // Mock DuolaBase HTTP proxy endpoints in browser so we verify Connectors disabled badge & Vault filtering cleanly
    await page.route('**/api/v2/duolabase/connectors**', async (route) => {
      if (route.request().method() === 'GET' && !route.request().url().includes('/tools')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              { id: 'c_ok', name: 'GitHub 仓库', provider: 'github', category: 'dev_cloud', transport: 'http_mcp', status: 'active', health: 'ready', toolCount: 5 },
              { id: 'c_dis', name: 'Vercel 直连', provider: 'vercel', category: 'dev_cloud', transport: 'http_mcp', status: 'disabled', health: 'ready', toolCount: 3 }
            ]
          })
        });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/v2/duolabase/vault**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              { id: 'v_1', name: 'XHUNT_COOKIE', type: 'cookie', status: 'active', service: 'xhunt', version: 2 }
            ]
          })
        });
        return;
      }
      await route.continue();
    });

    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('.comm-header');

    // 1. Conversational 3-task creation in Thread 1 -> Space Tasks tab shows '等待定时触发'
    await page.getByRole('button', { name: /主测试对话/ }).click();
    assert.equal(await page.locator('#workbench-sidebar .thread-mate-list').count(), 0);
    assert.equal(await page.locator('.mate-tabbar').getByRole('button', { name: 'Mate（默认）', exact: true }).count(), 1);
    await page.locator('.chat-composer textarea').fill('CREATE_3_SCHEDULES 帮我建三个每日推送');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForSelector('text=已在当前新群建好早中晚三次推送任务！');
    await page.getByRole('button', { name: /任务 \(3\)/ }).click();
    await page.waitForSelector('.task-overview-state:has-text("等待定时触发")');
    assert.equal(await page.locator('.task-overview-state:has-text("等待定时触发")').count(), 3);

    // 2. Switch to OfflineBot -> header shows offline status indicator, failed send surfaces error toast!
    await switchAgent(page, 'OfflineBot');
    await page.waitForSelector('.comm-header-main .avatar-availability[data-status="offline"]');
    await page.locator('.chat-composer textarea').fill('触发离线报错');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForSelector('.comm-toast:has-text("模拟离线节点不可达")');

    // 3. Switch to Codex, test concurrent per-thread sending without cross-thread lock or overwrite + Stop button
    await switchAgent(page, 'Codex');
    await page.waitForSelector('.comm-header-main .avatar-availability[data-status="ready"]');
    await page.locator('.chat-composer textarea').fill('TRIGGER_SLOW 请慢速处理');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForSelector('button:has-text("停止")');

    // Switch to Thread 2 while Thread 1 is busy -> Thread 2 MUST be sendable independently (zero flash of Thread 1's Stop button)!
    await page.getByRole('button', { name: /并行第二个对话/ }).click();
    await page.waitForSelector('h1:has-text("并行第二个对话")');
    assert.equal(await page.locator('button:has-text("停止")').count(), 0);
    await page.locator('.chat-composer textarea').fill('Thread 2 独立消息');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForSelector('text=Codex 正常回复完成');
    releaseSlowChat?.();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('text=慢回合延时完成').count(), 0, 'Slow Thread 1 reply never overwrites Thread 2 view');

    // 4. Thread Sidebar Pin, Rename, Archive + Undo restore
    await page.getByRole('button', { name: '重命名对话' }).click();
    await page.locator('.comm-header input.dw-input').fill('已重命名对话');
    await page.locator('.comm-header input.dw-input').press('Enter');
    await page.waitForSelector('h1:has-text("已重命名对话")');

    await page.locator('.channel-row', { hasText: '已重命名对话' }).getByRole('button', { name: '归档对话' }).click();
    await page.waitForSelector('.comm-toast:has-text("已归档对话")');
    assert.equal(await page.locator('.channel-open-btn:has-text("已重命名对话")').count(), 0);
    await page.locator('.comm-toast button:has-text("撤销")').click();
    await page.waitForSelector('.channel-open-btn:has-text("已重命名对话")');

    // 5. Space Materials: folder create/rename/delete, text preview, invalid link toast, Resources toggle OFF
    await page.locator('.space-tabs button:has-text("资料")').click();
    await page.getByRole('button', { name: '新建资料' }).click();
    await page.getByRole('button', { name: '新建文件夹' }).click();
    await page.getByPlaceholder('文件夹名称').fill('素材目录');
    await page.getByRole('button', { name: '确认' }).click();
    await page.getByTestId('space-folder-nav').getByRole('button', { name: '素材目录' }).waitFor();
    await page.getByRole('button', { name: '返回上一级文件夹' }).click();
    await page.getByRole('button', { name: '管理文件夹 素材目录' }).press('Enter');
    await page.getByRole('button', { name: '删除文件夹' }).click();
    await page.waitForTimeout(150);

    // Text file preview: verify text preview loads real content cleanly instead of stuck loading
    app.space.saveFile({
      threadId: thread2.id,
      name: 'preview-notes.txt',
      mimeType: 'text/plain; charset=utf-8',
      dataBase64: Buffer.from('文本预览测试内容_12345').toString('base64')
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /已重命名对话/ }).click();
    await page.getByTestId('space-material-list').locator('.material-item-title:has-text("preview-notes.txt")').click();
    await page.waitForSelector('.material-file-text:has-text("文本预览测试内容_12345")');
    await page.getByRole('button', { name: '返回列表' }).click();

    // Create document -> edit v2 -> version history -> quote to chat -> pin/rename/move/open folder/back/trash/restore/permanent delete!
    await page.getByRole('button', { name: '新建资料' }).click();
    await page.getByRole('button', { name: '新建文档' }).click();
    await page.getByPlaceholder('文档名称（如：产品方案.md）').fill('初稿文档.md');
    await page.getByPlaceholder('初始正文内容（可选）').fill('# 初稿内容');
    await page.getByRole('button', { name: '确认' }).click();
    await page.waitForSelector('textarea[aria-label="文稿编辑器"]');
    await page.locator('textarea[aria-label="文稿编辑器"]').fill('# 修改后第二版');
    await page.getByRole('button', { name: '保存修改' }).click();
    await page.waitForSelector('.space-detail-heading small:has-text("文档 · v2")');
    await page.getByRole('button', { name: '版本 (2)' }).click();
    await page.waitForSelector('strong:has-text("v2 · 主稿")');
    await page.getByRole('button', { name: '引用到对话' }).click();
    await page.waitForSelector('.composer-references .space-reference:has-text("初稿文档.md")');
    await page.getByRole('button', { name: '移除引用 初稿文档.md' }).click();
    await page.getByRole('button', { name: '返回列表' }).click();

    await page.getByRole('button', { name: '新建资料' }).click();
    await page.getByRole('button', { name: '新建文件夹', exact: true }).click();
    await page.getByPlaceholder('文件夹名称').fill('分类夹');
    await page.getByRole('button', { name: '确认' }).click();
    await page.getByTestId('space-folder-nav').getByRole('button', { name: '分类夹' }).waitFor();
    await page.getByRole('button', { name: '最近', exact: true }).click();

    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 初稿文档.md' }).press('Enter');
    await page.locator('.chat-context-menu button:has-text("置顶")').click();
    await page.getByTestId('space-material-list').locator('.material-row').filter({ hasText: '初稿文档.md' })
      .locator('.material-pin-badge').waitFor();

    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 初稿文档.md' }).press('Enter');
    await page.locator('.chat-context-menu button:has-text("重命名")').click();
    await page.locator('.dw-inline-panel input.dw-input').fill('终稿文档.md');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByTestId('space-material-list').locator('.material-item-title:has-text("终稿文档.md")').waitFor();

    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 终稿文档.md' }).press('Enter');
    await page.locator('.chat-context-menu button:has-text("取消置顶")').click();
    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 终稿文档.md' }).press('Enter');
    await page.locator('.chat-context-menu button:has-text("移动到文件夹")').click();
    await page.locator('.dw-inline-panel button:has-text("/ 分类夹")').click();
    // The folder label in Recent opens the destination directory directly.
    await page.getByTestId('space-material-list').locator('.material-row').filter({ hasText: '终稿文档.md' })
      .getByRole('button', { name: '打开文件夹 分类夹' }).click();
    await page.getByTestId('space-folder-nav').waitFor();
    await page.getByTestId('space-material-list').locator('.material-item-title:has-text("终稿文档.md")').waitFor();
    await page.getByRole('button', { name: '返回上一级文件夹' }).click();
    await page.getByTestId('space-material-list').locator('.material-folder-open:has-text("分类夹")').waitFor();

    await page.getByRole('button', { name: '最近', exact: true }).click();
    await page.getByTestId('space-material-list').getByRole('button', { name: '操作资料 终稿文档.md' }).press('Enter');
    await page.locator('.chat-context-menu button:has-text("移到回收站")').click();
    await page.waitForSelector('.space-undo:has-text("已移入回收站：终稿文档.md")');
    await page.locator('.material-trash').click();
    await page.waitForSelector('.space-trash-row:has-text("终稿文档.md")');
    await page.locator('.space-trash-row', { hasText: '终稿文档.md' }).getByRole('button', { name: '恢复' }).click();
    await page.getByRole('button', { name: '返回列表' }).click();
    await page.waitForSelector('.material-item-title:has-text("终稿文档.md")');

    await page.getByRole('button', { name: '操作资料 终稿文档.md' }).press('Enter');
    await page.locator('.chat-context-menu button:has-text("移到回收站")').click();
    await page.locator('.material-trash').click();
    await page.locator('.space-trash-row', { hasText: '终稿文档.md' }).getByRole('button', { name: '彻底删除' }).click();
    await page.locator('.space-trash-row', { hasText: '终稿文档.md' }).getByRole('button', { name: '确认删除' }).click();
    await page.waitForSelector('.space-blank:has-text("回收站为空")');
    await page.getByRole('button', { name: '返回列表' }).click();

    // Task association check on thread1 (has 3 scheduled tasks), then switch back to thread2
    await page.getByRole('button', { name: /主测试对话/ }).click();
    await page.getByRole('button', { name: '新建资料' }).click();
    await page.getByRole('button', { name: '新建文档' }).click();
    await page.getByPlaceholder('文档名称（如：产品方案.md）').fill('关联素材.md');
    await page.getByRole('button', { name: '确认' }).click();
    await page.locator('.space-detail-heading').getByRole('button', { name: '预览', exact: true }).click();
    await page.getByRole('button', { name: '关联任务', exact: true }).click();
    await page.locator('.material-associate-form button:has-text("早报08:00")').click();
    await page.waitForSelector('button[aria-label="取消关联 早报08:00"]');
    await page.getByRole('button', { name: /已重命名对话/ }).click();

    // Invalid link surfaces error notice
    await page.getByRole('button', { name: '新建资料' }).click();
    await page.getByRole('button', { name: '添加链接' }).click();
    await page.getByPlaceholder('链接标题').fill('坏链接');
    await page.getByPlaceholder('https://...').fill('ftp://invalid-scheme');
    await page.getByRole('button', { name: '确认' }).click();
    await page.waitForSelector('text=仅支持 http 或 https 链接');
    await page.getByRole('button', { name: '取消' }).click();

    // Resources DuolaBase toggle OFF -> reads '已暂停连接', toggle ON -> shows active connector summary!
    await page.locator('.space-tabs button:has-text("资源")').click();
    await page.waitForSelector('.channel-resources button:has-text("GitHub 仓库")');
    await page.getByRole('switch', { name: '切换 DuolaBase 状态' }).click();
    await page.waitForSelector('small:has-text("已暂停连接")');
    await page.getByRole('switch', { name: '切换 DuolaBase 状态' }).click();
    await page.waitForSelector('small:has-text("已连通")');
    await page.waitForSelector('.channel-resources button:has-text("GitHub 仓库")');

    // 6. AI-native Task Assignment: 1-input demand + once/scheduled toggle + Agent clarification when frequency missing + structured task creation -> Stop & Delete!
    await page.locator('.comm-hud-overlay .hud-capsule, .comm-hud-overlay .hud-empty-trigger').click();
    await page.getByRole('region', { name: '会话状态' }).getByRole('button', { name: '指派任务' }).click();
    await page.locator('.dw-inline-panel').getByRole('button', { name: '循环定时', exact: true }).click();
    await page.locator('.dw-inline-panel textarea').fill('追踪链上新项目动态');
    await page.getByRole('button', { name: '交给 Agent 立项' }).click();
    const taskConversation = page.locator('.conversation-column');
    await taskConversation.getByTestId('clarification-card').getByText(/请问希望多久自动执行一次？/).waitFor();

    await page.locator('.comm-hud-overlay .hud-capsule, .comm-hud-overlay .hud-empty-trigger').click();
    await page.getByRole('region', { name: '会话状态' }).getByRole('button', { name: '指派任务' }).click();
    await page.locator('.dw-inline-panel').getByRole('button', { name: '一次性', exact: true }).click();
    await page.locator('.dw-inline-panel textarea').fill('HOLD_STEP 测试派单校验');
    await page.getByRole('radio', { name: 'Mate（默认）', exact: true }).check();
    await page.getByRole('button', { name: '交给 Agent 立项' }).click();
    await page.getByRole('heading', { name: 'Mate（默认）', exact: true, level: 1 }).waitFor();
    await taskConversation.getByRole('button', { name: '测试派单校验', exact: true }).waitFor();
    await page.locator('.channel-open-btn').filter({ hasText: '已重命名对话' }).click();
    await taskConversation.getByRole('button', { name: '已派出任务 · 测试派单校验', exact: true }).click();
    const card = taskConversation.getByRole('region', { name: '测试派单校验' });
    await page.getByRole('heading', { name: 'Mate（默认）', exact: true, level: 1 }).waitFor();
    await card.getByRole('button', { name: '停止执行' }).click();
    await card.locator('.delivery-badge:has-text("已取消")').waitFor();
    await card.getByRole('button', { name: '删除任务' }).click();
    await card.getByRole('button', { name: '确认删除？' }).click();
    await taskConversation.getByRole('button', { name: /测试派单校验/ }).waitFor({ state: 'detached' });

    // 7. Schedules Page: filter, delete card
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-schedules').click();
    await page.waitForSelector('h1:has-text("任务与定时总览")');
    assert.equal(await page.locator('.schedule-pill:has-text("等待定时触发")').count(), 3);
    await page.locator('.schedule-card button:has-text("删除")').first().click();
    await page.locator('.schedule-card button:has-text("确认删除")').first().click();
    await page.waitForFunction(() => document.querySelectorAll('.schedule-card').length === 2);
    assert.equal(await page.locator('.schedule-card').count(), 2);

    // 8. Members Page: Chinese usage table + '同步全员新版协作记忆' button
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-members').click();
    await page.waitForSelector('h1:has-text("成员与用量统计")');
    const usageTable = page.locator('table.members-table', { hasText: '调用类型' });
    await usageTable.locator('td:has-text("对话")').first().waitFor({ state: 'visible' });
    const membersBody = await usageTable.textContent();
    assert.ok(
      membersBody?.includes('对话') && (membersBody?.includes('成功') || membersBody?.includes('失败')),
      `Expected Chinese usage table, got: ${membersBody}`
    );
    assert.equal(membersBody?.includes('thread_message'), false);
    await page.getByRole('button', { name: '同步全员新版协作记忆' }).click();
    await page.waitForSelector('text=已触发全员协作记忆更新');

    // 9. Connectors Page: disabled connector MUST show '已停用' and NOT '可用'!
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-connectors').click();
    await page.waitForSelector('h3:has-text("Vercel 直连")');
    const vercelCardText = await page.locator('article.connector-card:has-text("Vercel 直连")').textContent();
    assert.ok(vercelCardText?.includes('已停用'), 'Disabled connector displays 已停用');
    assert.equal(vercelCardText?.includes('可用'), false, 'Disabled connector must NOT display green 可用');

    // 10. Vault Page & Dark mode
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-vault').click();
    await page.waitForSelector('text=XHUNT_COOKIE');
    await page.getByRole('button', { name: '切换深浅主题' }).click();
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);

    assert.deepEqual(pageErrors, [], 'Zero uncaught pageerrors across full walkthrough');
    // Only expected 4xx/5xx from the deliberate negative probes (OfflineBot 500 + invalid Cron 400 + ftp link 500)
    const unexpectedConsole = consoleErrors.filter(
      (msg) => !msg.includes('status of 500') && !msg.includes('status of 400')
    );
    assert.deepEqual(
      unexpectedConsole,
      [],
      `Zero unexpected console errors, got: ${JSON.stringify(unexpectedConsole)}; HTTP>=400: ${JSON.stringify(badResponses)}`
    );
    await context.close();
  } finally {
    releaseSlowChat?.();
    await browser.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chat shows one animated status for the current turn, restores live phases on refresh and stops on completion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-activity-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(dir, 'ui.sqlite'), worktreesRoot: dir,
    staticWebDir: path.join(projectRoot, 'dist/web'), autoImportAgentHub: false
  });
  const member = app.db.upsertMember({
    id: 'progress-test', name: 'Gemini2VPS', platformId: 'antigravity', driverKind: 'mock', location: 'local',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    status: 'ready', statusMessage: '', config: {}
  });
  const thread = app.threads.createThread({ title: '进度验收', activeOwnerMemberId: member.id });
  let emit!: (ev: TurnStreamEvent) => void;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => {
    app.registry.mockDriver.handlers.set(member.id, async (_, onEvent) => {
      emit = onEvent!;
      resolve();
      await new Promise<void>(r => { finish = r; });
      return { text: '已完成测试' };
    });
  });
  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ reducedMotion: 'no-preference' });
    await page.goto(url);
    await page.locator('.channel-open-btn').filter({hasText:thread.title}).click();
    assert.equal(await page.evaluate(() =>
      performance.getEntriesByType('resource').some(resource => /\/TurnActivityOrb-/.test(resource.name))
    ), false);
    const turn = app.threads.sendUserMessage({threadId: thread.id, body: '测试状态'});
    await ready;
    const status = page.getByRole('status').and(page.locator('.turn-activity'));
    const shows = (label: string) => status.filter({ hasText: label }).waitFor();
    await shows('正在处理');
    const indicator = status.locator('.turn-activity-indicator');
    const orb = indicator.locator('canvas');
    await orb.waitFor();
    assert.equal(await page.getByText('正在处理', {exact: true}).count(), 1);
    const message = page.locator('.chat-message').filter({ has: status });
    const checkActivityAlignment = () => message.evaluate(el => [
      '.agent-avatar', 'header strong', '.turn-activity-label', '.turn-activity-indicator'
    ].map(selector => {
      const box = el.querySelector(selector)!.getBoundingClientRect();
      return box.y + box.height / 2;
    }));
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const centers = await checkActivityAlignment();
      assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, JSON.stringify({ width, centers }));
      const captures = process.env.DUOLAWORK_ACTIVITY_CAPTURES;
      if (captures) await message.screenshot({path: path.join(captures, `processing-${width}.png`)});
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(await indicator.getAttribute('aria-hidden'), 'true');
    assert.ok(await indicator.evaluate(el =>
      el.getBoundingClientRect().right < el.nextElementSibling!.getBoundingClientRect().left
    ));
    const changesOverTime = () => orb.evaluate(async (canvas: HTMLCanvasElement) => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const before = canvas.toDataURL();
      await new Promise(resolve => setTimeout(resolve, 220));
      return canvas.toDataURL() !== before;
    });
    assert.equal(await changesOverTime(), true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await changesOverTime(), false);
    emit({kind:'activity', phase:'thinking'});
    await shows('正在思考');
    const other = app.threads.createThread({ title: '另一个置顶对话', activeOwnerMemberId: member.id });
    app.db.sqlite.prepare('UPDATE v2_threads SET pinned_at=? WHERE id=?').run(new Date().toISOString(), other.id);
    assert.equal(app.threads.listThreads()[0]?.id, other.id);
    await page.reload();
    await shows('正在思考');
    emit({kind:'tool', toolId:'read', toolName:'Read', toolStatus:'running'});
    await shows('正在读取文件');
    const preview = page.locator('.turn-tool-preview-row');
    await preview.getByText('读取文件', { exact: true }).waitFor();
    assert.equal(await preview.evaluate(el => getComputedStyle(el).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    emit({kind:'tool', toolId:'read', toolName:'Read', toolStatus:'done'});
    await shows('正在处理');
    for (let index = 0; index < 22; index++) {
      emit({kind:'tool', toolId:'edit-' + index, toolName:'Edit', toolStatus:'done'});
    }
    await page.locator('.turn-tool-counter').filter({ hasText: '23/23' }).waitFor();
    await preview.getByText('编辑文件', { exact: true }).waitFor();
    assert.equal(await preview.evaluate(el => getComputedStyle(el).animationName), 'turn-tool-roll-in');
    assert.equal(await page.locator('.turn-tool-list').count(), 0);
    await page.reload();
    await page.locator('.turn-tool-counter').filter({ hasText: '23/23' }).waitFor();
    await page.locator('.turn-tool-summary').click();
    assert.equal(await page.locator('.turn-tool-item').count(), 23);
    await page.locator('.turn-tool-summary').click();
    assert.equal(await page.locator('.turn-tool-item').count(), 0);
    emit({kind:'delta', text:'回复正文'});
    await shows('正在回复');
    await page.getByText('回复正文', {exact:true}).waitFor();
    emit({kind:'activity', phase:'waiting_reply'});
    await shows('等待回复');
    emit({kind:'waiting_for_receipt'});
    await shows('执行结束，等待回执');
    finish();
    await turn;
    await page.getByText('已完成测试', {exact:true}).waitFor();
    await page.getByText('已执行 23 项操作', {exact:true}).waitFor();
    const settledCenters = await page.locator('.chat-message').filter({ hasText: '已完成测试' }).evaluate(el =>
      ['.agent-avatar', 'header strong', 'header time'].map(selector => {
        const box = el.querySelector(selector)!.getBoundingClientRect();
        return box.y + box.height / 2;
      }));
    assert.ok(Math.max(...settledCenters) - Math.min(...settledCenters) <= 1);
    assert.equal(await status.count(), 0);

    // A dropped upstream request remains in recovery; the manual action checks its terminal state.
    app.registry.mockDriver.handlers.set(member.id, async () => { throw new Error('DISCONNECT'); });
    const lost = await app.threads.sendUserMessage({threadId: thread.id, body:'核验目标 3472'});
    assert.equal(lost.agentMessage.turnStatus, 'running');
    await shows('正在找回执行进度');
    await app.registry.reconcileInFlightAttempts();
    app.threads.syncReconciledThreadTurns();
    const resume = page.getByRole('button', {name:'继续处理',exact:true});
    await resume.waitFor();
    let resumes = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    app.registry.mockDriver.handlers.set(member.id, async input => {
      assert.ok(input.prompt.includes('原始请求：核验目标 3472'));
      assert.ok(input.prompt.includes('回执'));
      resumes++;
      await gate;
      return {text:'已接续 3472'};
    });
    const endpoint = '/api/v2/threads/' + thread.id + '/messages/' + lost.agentMessage.id + '/continue';
    await resume.click();
    await page.getByText('从上次中断处继续', {exact:true}).waitFor();
    const duplicate = await page.evaluate(url => fetch(url, {method:'POST'}).then(r => r.status), endpoint);
    assert.equal(duplicate, 202);
    release();
    await page.getByText('已接续 3472', {exact:true}).waitFor();
    await page.reload();
    await page.getByText('已接续 3472', {exact:true}).waitFor();
    assert.equal(await resume.count(), 0);
    assert.equal(resumes, 1);

  } finally {
    finish?.();
    await browser.close();
    await app.close();
    fs.rmSync(dir, { recursive:true, force:true });
  }
});
