import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { AcpStdioDriver, parseAgyUsageQuotaOutput } from '../src/server/drivers/acp-driver.js';

test('Member quota and flat task rows remain readable at 280, 340 and 410 pixels', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-quota-ui-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'), staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false, agentHubDir: root
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    app.db.setSetting('duolabase', { enabled: false });
    const member = app.db.upsertMember({
      id: 'agy-visual', name: 'Gemini (本机)', platformId: 'antigravity', location: 'local', driverKind: 'acp-stdio',
      config: { command: '/usr/local/bin/agy' }, capabilities: {
        supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1
      }, status: 'ready', statusMessage: '在线'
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
    const thread = app.threads.createThread({ title: '项目工作台', activeOwnerMemberId: member.id });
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
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.setDefaultTimeout(9000);
    await page.addInitScript(() => localStorage.setItem('dw2-column-width-space', '280'));
    await page.goto(url);
    const panel = page.locator('#workbench-space');
    const tabs = panel.locator('.space-tabs');
    const rows = panel.getByTestId('space-task-list').locator('.task-row');
    const composer = page.getByTestId('composer-quota');
    await composer.getByText('5h 67% · 周 19%', { exact: true }).waitFor();
    assert.equal(await composer.getAttribute('data-tone'), 'low');
    assert.match(await composer.getAttribute('title') ?? '', /Claude and GPT models/);
    const refresh = page.waitForRequest(request => request.url().endsWith('/members/agy-visual/quota?refresh=1'));
    await composer.click();
    await refresh;

    const captures = process.env.DUOLAWORK_QUOTA_CAPTURES;
    if (captures) {
      await fs.mkdir(captures, { recursive: true });
      await page.locator('.composer-recipient').screenshot({ path: path.join(captures, 'composer-quota.png'), animations: 'disabled' });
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
    await page.getByRole('button', { name: '成员与用量' }).click();
    const details = page.getByTestId('member-quota');
    await details.getByText('19%', { exact: true }).waitFor();
    assert.equal(await details.locator('.quota-bucket[data-tone=low]').count(), 1);
    assert.equal(await details.getByRole('meter').count(), 2);
    await details.getByText('其他模型额度', { exact: true }).click();
    await details.getByText('Claude and GPT models', { exact: true }).waitFor();
    const refreshAll = page.waitForRequest(request => request.url().endsWith('/members/quotas?refresh=1'));
    await page.getByRole('button', { name: '刷新检测' }).click();
    await refreshAll;
    if (captures) {
      const table = page.getByText('成员与运行端', { exact: true }).locator('../..');
      await table.screenshot({ path: path.join(captures,'members-quota.png'), animations:'disabled' });
    }
  } finally {
    await browser.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});
