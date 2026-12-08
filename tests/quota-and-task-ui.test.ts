import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { AcpStdioDriver, parseAgyUsageQuotaOutput } from '../src/server/drivers/acp-driver.js';
import { CodexAppServerDriver, parseCodexRateLimitsQuota } from '../src/server/drivers/codex-driver.js';

test('Codex and Antigravity quota plus flat task and resource rows remain readable at 280, 340 and 410 pixels', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-quota-ui-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'), staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false, agentHubDir: root, chooseDirectory: async () => null,
    externalMcpCaller: async tool => {
      if (tool === 'system_info') return { connectorCount: 3, vaultCount: 8 };
      if (tool === 'connector_list') return [
        { id: 'github', name: 'GitHub 仓库', toolCount: 5 }, { id: 'lark', name: '飞书文档' },
        { id: 'notion', name: 'Notion 工作区' }
      ];
      return {};
    }
  });
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    app.db.setSetting('duolabase', { enabled: true, endpoint: 'https://duolabase.example.test/mcp' });
    const member = app.db.upsertMember({
      id: 'agy-visual', name: 'Gemini (本机)', platformId: 'antigravity', location: 'local', driverKind: 'acp-stdio',
      config: { command: '/usr/local/bin/agy' }, capabilities: {
        supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1
      }, status: 'ready', statusMessage: '在线'
    });
    const codex = app.db.upsertMember({
      id: 'codex-visual', name: 'Codex', platformId: 'codex', location: 'local', driverKind: 'codex-app-server',
      config: {}, capabilities: member.capabilities, status: 'ready', statusMessage: '在线'
    });
    const quotaDriver = new AcpStdioDriver();
    quotaDriver.checkHealth = async () => ({ status: 'ready', message: '在线' });
    quotaDriver.getQuota = async () => {
      const now = Date.now();
      const bucket = (id: string, window: string, remaining_fraction: number, minutes: number) => ({
        id, window, remaining_fraction, name: id, reset_time: new Date(now + minutes * 60_000).toISOString()
      });
      return parseAgyUsageQuotaOutput(JSON.stringify({status:'SUCCESS',command:{name:'usage',data:{groups:[
        { name: 'Gemini Models', buckets: [bucket('gemini-5h', '5h', 0.67, 45), bucket('gemini-weekly', 'weekly', 0.19, 5880)] },
        { name: 'Claude and GPT models', buckets: [bucket('other-5h', '5h', 0.34, 110)] }
      ]}}}), JSON.stringify({status:'SUCCESS',command:{name:'credits',data:{remaining_credits:25}}}), { memberId: member.id });
    };
    app.registry.register(quotaDriver);
    const codexDriver = new CodexAppServerDriver();
    codexDriver.checkHealth = quotaDriver.checkHealth;
    codexDriver.getQuota = async () => parseCodexRateLimitsQuota({
      rateLimits: { limitId: 'codex',
        primary: { usedPercent: 65, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 360_000 },
        secondary: { usedPercent: 29, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 5600 },
        credits: { hasCredits: true, unlimited: false, balance: '12345.678900' }
      },
      rateLimitsByLimitId: { extra: { limitId: 'extra', limitName: 'Codex Extra',
        primary: { usedPercent: 12, windowDurationMins: 900 } } }
    }, { memberId: codex.id });
    app.registry.register(codexDriver);
    const workspacePath = path.join(root, '报表与自动化项目工作目录');
    await fs.mkdir(path.join(workspacePath, '交付与归档'), { recursive: true });
    await fs.writeFile(path.join(workspacePath, '项目说明与本周交付清单.md'), '示例文档');
    const thread = app.threads.createThread({ title: '项目工作台', activeOwnerMemberId: member.id, workspacePath });
    const longModel = 'codex-with-a-long-model-name-for-narrow-composer-layout';
    app.db.setSetting('inference:' + JSON.stringify([thread.id, codex.id]), { model: longModel, effort: 'high' });
    const mate = app.workmates.create(thread.id, { title: '资料整理 Mate', memberId: member.id }).thread;
    app.space.createDocument({threadId:thread.id,title:'项目记录与交付材料.md',content:'示例资料'});
    for (const [source, title, cron] of [
      [thread.id, '每日行业动态整理与关键变化摘要', '0 20 * * *'],
      [thread.id, '当天任务执行进度检查与结果回传', '0 14 * * *'],
      [mate.id, '汇总调研资料并补充数据来源', '0 8 * * *']
    ]) app.tasks.createOrUpdateTask({
      sourceThreadId: source, title, kind: 'scheduled', cronExpr: cron, leadMemberId: member.id, spec: { goal: title }
    });

    const { url } = await app.listen(0, '127.0.0.1');
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, colorScheme: 'light' });
    page.setDefaultTimeout(9000);
    await page.addInitScript(() => localStorage.setItem('dw2-column-width-space', '280'));
    await page.goto(url);
    const panel = page.locator('#workbench-space');
    await panel.waitFor();
    const [spaceBounds, headerBounds] = await Promise.all([
      panel.boundingBox(), page.locator('.comm-header').boundingBox()
    ]);
    assert.ok(spaceBounds && headerBounds);
    assert.ok(Math.abs(spaceBounds.y - headerBounds.y) <= 1, 'Collaboration Space starts alongside the conversation header');
    assert.ok(headerBounds.x + headerBounds.width <= spaceBounds.x + 1, 'Conversation header stays within the center column');
    const tabs = panel.locator('.space-tabs');
    const rows = panel.getByTestId('space-task-list').locator('.task-row');
    const composer = page.getByTestId('composer-quota');
    await composer.getByText(/^5h 67% · 周 19% · \d+分钟后重置$/).waitFor();
    const leftControls = page.locator('.composer-toolbar-left');
    assert.equal(await leftControls.getByTestId('composer-quota').count(), 1);
    const agentBounds = (await leftControls.getByRole('button', { name: 'Agent 设置' }).boundingBox())!;
    const quotaBounds = (await composer.boundingBox())!;
    assert.ok(quotaBounds.x >= agentBounds.x + agentBounds.width &&
      quotaBounds.x <= agentBounds.x + agentBounds.width + 8, 'Quota follows the agent and model control');
    assert.equal(await composer.getAttribute('data-tone'), 'low');
    assert.match(await composer.getAttribute('title') ?? '', /Claude and GPT models/);
    const refresh = page.waitForRequest(request => request.url().endsWith('/members/agy-visual/quota?refresh=1'));
    await composer.click();
    await refresh;

    const captures = process.env.DUOLAWORK_QUOTA_CAPTURES;
    if (captures) {
      await fs.mkdir(captures, { recursive: true });
      await page.locator('.composer-toolbar-left').screenshot({ path: path.join(captures, 'composer-quota.png'), animations: 'disabled' });
    }
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Agent 设置' });
    await settings.getByRole('button', { name: 'Codex', exact: true }).click();
    await settings.getByRole('button', { name: '关闭 Agent 设置' }).click();
    const codexWithCountdown = composer.getByText(/^5h 71% · 周 35% · 1小时\d+分钟后重置$/);
    await codexWithCountdown.waitFor();
    assert.match(await composer.getAttribute('title') ?? '', /Codex Extra\n15 小时 88%/);
    assert.match(await composer.getAttribute('title') ?? '', /后重置/);
    const refreshCodex = page.waitForRequest(request => request.url().endsWith('/members/codex-visual/quota?refresh=1'));
    await composer.click();
    await refreshCodex;
    if (captures) {
      await page.locator('.composer-toolbar-left').screenshot({ path: path.join(captures, 'composer-codex-quota.png'), animations: 'disabled' });
    }

    const widthHandle = page.getByRole('separator', { name: '协作空间宽度' });
    const resize = async (target: number) => {
      const width = (await panel.boundingBox())!.width;
      const box = (await widthHandle.boundingBox())!;
      if (Math.abs(width - target) < 1) return;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + width - target, y);
      await page.mouse.up();
      await page.waitForFunction(w => Math.abs(document.querySelector('#workbench-space')!.getBoundingClientRect().width - w) < 2, target);
    };
    for (const dark of [false, true]) {
      if (dark) {
        await page.locator('.comm-theme-toggle').click();
        await page.locator('html.dark').waitFor({ state: 'attached' });
      }
      for (const width of [280, 340, 410]) {
        await resize(width);
        for (const tab of ['资料', '资源', '任务']) {
          await tabs.getByRole('button', { name: new RegExp('^' + tab) }).click();
          await page.evaluate(() => document.fonts.ready);
          assert.equal(await panel.locator('.space-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true,
            `${tab} overflows at ${width}px`);
          assert.ok(await tabs.getByRole('button').evaluateAll(buttons =>
            buttons.every(button => getComputedStyle(button).whiteSpace === 'nowrap' && button.scrollWidth <= button.clientWidth + 1)));
          assert.equal(await panel.locator('.space-header strong').evaluate(el =>
            getComputedStyle(el).whiteSpace === 'nowrap' && el.scrollWidth <= el.clientWidth + 1), true);
          if (tab === '资料' && width === 410) {
            const frame = await page.evaluate(() => {
              const [sidebar, space, header, tabs, active, inactive, search] = [
                '.comm-sidebar', '#workbench-space', '.space-header', '.space-tabs',
                '.workbench-space-tabs > button[aria-pressed=true]',
                '.workbench-space-tabs > button[aria-pressed=false]', '.material-search-field'
              ].map(selector => getComputedStyle(document.querySelector(selector)!));
              return {
                titleRule: getComputedStyle(document.querySelector('.comm-header')!, '::after').content,
                borderWidths: [sidebar.borderRightWidth, space.borderLeftWidth,
                  header.borderBottomWidth, tabs.borderBottomWidth, search.borderTopWidth],
                activeTabSurface: active.backgroundColor,
                inactiveTabSurface: inactive.backgroundColor,
                activeTabShadow: active.boxShadow,
                searchShadow: search.boxShadow
              };
            });
            assert.equal(frame.titleRule, 'none');
            assert.deepEqual(frame.borderWidths, ['0px', '0px', '0px', '0px', '0px']);
            assert.notEqual(frame.activeTabSurface, frame.inactiveTabSurface);
            assert.equal(frame.activeTabShadow, 'none');
            assert.equal(frame.searchShadow, 'none');
            const search = panel.getByRole('textbox', { name: '搜索协作空间资料' });
            await search.focus();
            assert.equal(await panel.locator('.material-search-field').evaluate(el => getComputedStyle(el).outlineWidth), '2px');
            await search.blur();
            if (captures) {
              await page.mouse.move(800, 70);
              await page.screenshot({path: path.join(captures, `workbench-${dark ? 'dark' : 'light'}.png`), animations:'disabled'});
            }
          }
          if (tab === '资源') {
            const resources = panel.locator('.resource-overview');
            await resources.getByText('GitHub 仓库', { exact: true }).waitFor();
            await resources.getByText('项目说明与本周交付清单.md', { exact: true }).waitFor();
            assert.equal(await resources.locator('.resource-section').count(), 3);
            assert.equal(await resources.locator('[data-slot=frame], [data-slot=frame-panel]').count(), 0);
            assert.equal(await resources.getByRole('switch', { name: '切换 DuolaBase 状态' }).getAttribute('aria-checked'), 'true');
            await resources.getByRole('button', { name: '更换目录', exact: true }).waitFor();
            if (width === 280 && !dark) {
              await resources.getByRole('button',{name:'更换目录',exact:true}).click();
              const picker=page.getByRole('dialog',{name:/选择工作目录/});
              await picker.getByRole('button',{name:'使用此目录',exact:true}).waitFor();
              await picker.locator('p').filter({ hasText: await fs.realpath(workspacePath) }).waitFor();
              await picker.getByRole('button',{name:'关闭工作目录',exact:true}).click();
            }
            const clipped = await resources.locator('.resource-section-header h3, button, [data-slot=badge]').evaluateAll(items =>
              items.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent));
            assert.deepEqual(clipped, [], `Resources controls clip at ${width}px`);
            if (captures) {
              await page.mouse.move(800, 70);
              await panel.screenshot({path: path.join(captures, `resources-${width}-${dark ? 'dark' : 'light'}.png`), animations:'disabled'});
            }
          }
        }
        await rows.first().waitFor();
        assert.equal(await rows.count(), 3);
        assert.equal(await panel.getByTestId('space-task-list').locator('[data-slot=frame], [data-slot=frame-panel]').count(), 0);
        const structure = await rows.evaluateAll(items => items.map(row => {
          const heading = row.querySelector('.task-row-heading')!;
          const status = row.querySelector('.task-row-status')!;
          const meta = row.querySelector('.task-row-meta')!;
          return { twoRows: row.children.length === 2, statusBelow: heading.getBoundingClientRect().bottom <= status.getBoundingClientRect().top,
            noWrap: getComputedStyle(status).whiteSpace === 'nowrap', metadata: meta.textContent };
        }));
        assert.ok(structure.every(row => row.twoRows && row.statusBelow && row.noWrap));
        assert.ok(structure.every(row => !row.metadata?.includes('项目工作台')));
        assert.ok(structure.some(row => row.metadata?.includes('资料整理 Mate')));
        assert.ok(structure.some(row => row.metadata?.includes('每天 20:00')));
        assert.ok(await rows.locator('.task-row-schedule').evaluateAll(schedules =>
          schedules.every(schedule => schedule.scrollWidth <= schedule.clientWidth + 1)));
        assert.ok(await panel.getByRole('group', {name:'筛选任务'}).getByRole('button').evaluateAll(buttons =>
          buttons.every(button => getComputedStyle(button).whiteSpace === 'nowrap')));
        const switchBox = (await panel.getByRole('group', {name:'筛选任务'}).boundingBox())!;
        const assignBox = (await panel.getByRole('button', {name:'指派任务',exact:true}).boundingBox())!;
        assert.ok(Math.abs((switchBox.y + switchBox.height / 2) - (assignBox.y + assignBox.height / 2)) < 3,
          `Task toolbar wraps at ${width}px`);
        if (captures && width !== 340) {
          await page.mouse.move(800, 70);
          await panel.screenshot({path: path.join(captures, `tasks-${width}-${dark ? 'dark' : 'light'}.png`), animations:'disabled'});
        }
      }
    }
    await page.locator('.comm-theme-toggle').click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-members').click();
    const details = page.getByTestId('member-quota').and(page.locator('[data-member-id="agy-visual"]'));
    await details.getByText('19%', { exact: true }).waitFor();
    assert.equal(await details.locator('.quota-bucket[data-tone=low]').count(), 1);
    assert.equal(await details.getByRole('meter').count(), 2);
    await details.getByText('其他模型额度', { exact: true }).click();
    await details.getByText('Claude and GPT models', { exact: true }).waitFor();
    const codexDetails = page.getByTestId('member-quota').and(page.locator('[data-member-id="codex-visual"]'));
    await codexDetails.getByText('35%', { exact: true }).waitFor();
    assert.equal(await codexDetails.getByRole('meter').count(), 2);
    assert.equal(await codexDetails.getByText('12,345.7 点数', { exact: true }).count(), 1);
    await codexDetails.getByText('其他模型额度', { exact: true }).click();
    await codexDetails.getByText('15 小时', { exact: true }).waitFor();
    const refreshAll = page.waitForRequest(request => request.url().endsWith('/members/quotas?refresh=1'));
    await page.getByRole('button', { name: '刷新检测' }).click();
    await refreshAll;
    if (captures) {
      const table = page.getByText('成员与运行端', { exact: true }).locator('../..');
      await table.screenshot({ path: path.join(captures,'members-quota.png'), animations:'disabled' });
    }

    await page.goto(url);
    await page.locator('.composer-settings-trigger').filter({ hasText: longModel }).waitFor();
    await codexWithCountdown.waitFor();
    await page.setViewportSize({ width: 1080, height: 900 });
    await widthHandle.press('End');
    const tools = page.getByRole('button', { name: '对话工具', exact: true });
    await tools.waitFor();

    for (const width of [1080, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await page.locator('.web-composer').evaluate(form => {
        const bounds = form.getBoundingClientRect();
        const toolbar = form.querySelector('.composer-toolbar')!.getBoundingClientRect();
        const controls = Array.from(form.querySelectorAll('.composer-toolbar button'))
          .map(button => button.getBoundingClientRect())
          .filter(rect => rect.width > 0 && rect.height > 0)
          .sort((a, b) => a.left - b.left);
        return {
          height: toolbar.height,
          fits: controls.every((rect, index) => rect.left >= bounds.left && rect.right <= bounds.right &&
            (!index || controls[index - 1].right <= rect.left + 1)),
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth
        };
      });
      assert.ok(layout.height <= 36 && layout.fits && !layout.horizontalOverflow,
        `Composer must fit in one toolbar row at ${width}px: ${JSON.stringify(layout)}`);
    }

    await tools.click();
    const imageChooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: '添加图片到对话' }).click();
    await imageChooser;
    await tools.click();
    const fileChooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: '上传文件到协作空间' }).click();
    await fileChooser;
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
    const permissionMenu = page.getByRole('dialog', { name: 'Agent 设置' });
    const permissionBounds = (await permissionMenu.boundingBox())!;
    assert.ok(permissionBounds.x >= 0 && permissionBounds.x + permissionBounds.width <= 320);
    await page.keyboard.press('Escape');
    await leftControls.getByRole('button', { name: '查看额度' }).click();
    const quotaMenu = page.getByRole('menu').filter({ hasText: /5 小时 71%/ });
    await quotaMenu.waitFor();
    const menuBounds = (await quotaMenu.boundingBox())!;
    assert.ok(menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= 320);
    if (captures) await page.screenshot({ path: path.join(captures, 'composer-quota-narrow.png'), animations: 'disabled' });
    const refreshCompact = page.waitForRequest(request => request.url().endsWith('/members/codex-visual/quota?refresh=1'));
    await page.getByRole('menuitem', { name: '刷新额度' }).click();
    await refreshCompact;
    await tools.click();
    await page.getByRole('menuitem', { name: '打开协作资料' }).click();
    await panel.getByText('项目记录与交付材料.md').waitFor();
  } finally {
    await browser.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});
