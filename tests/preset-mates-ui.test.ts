import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import type { PresetMatePlugin } from '../src/server/presets/index.js';

test('U1-U6: preset dashboard collapse/modules/quote/running UI, 1440+390 light/dark, and generic/out-of-workspace file chips', async () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-preset-ui-')));
  const ws = path.join(temp, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'inside.md'), '# Inside Workspace\nHello doc');

  let releaseSlowAction: (() => void) | null = null;
  let holdAction = false;

  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db.sqlite'),
    filesDir: path.join(temp, 'files'),
    autoImportAgentHub: false,
    staticWebDir: path.resolve('dist/web'),
    chooseDirectory: async () => temp
  });

  app.db.upsertMember({
    id: 'm_ui', name: 'UI Tester', platformId: 'mock', driverKind: 'mock', location: 'local',
    status: 'ready', statusMessage: '', config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });

  // Register test plugin producing 1 action card + 7 digest cards and an awaitable action for 'running' state test
  const uiPlugin: PresetMatePlugin = {
    manifest: {
      id: 'ui-test-preset', version: '1.0.0', title: '测试预设助手', titleEn: 'Test Preset',
      description: 'UI 验收插件', scope: 'personal_global',
      defaultModuleTitles: { metrics: '概览', actionList: '待确认动作', digestList: '线索摘要' },
      supportedServices: [], supportsLocalDirectories: true
    },
    probeCapabilities: () => ({ capabilities: [], gaps: [] }),
    async scanStageA() {
      return {
        candidates: [
          {
            connectorId: 'mock', externalObjectId: 'act-1', ruleKey: 'r1', evidenceVersion: '1',
            moduleKind: 'action_list', severity: 'high', evidenceLevel: 'confirmed',
            title: '重复文件 A/B', summary: '检测到 2 份相同文件，待确认归档', sourceLabel: '本地目录', details: {},
            actions: [{
              actionType: 'mock_act', label: '确认归档', reversible: true, atomicConditional: true,
              capabilityStatus: 'available', targetSummary: 'a.bin', payload: {}
            }]
          },
          ...Array.from({ length: 7 }, (_, i) => ({
            connectorId: 'mock', externalObjectId: `dig-${i}`, ruleKey: 'd1', evidenceVersion: '1',
            moduleKind: 'digest_list' as const, severity: 'low' as const, evidenceLevel: 'inferred' as const,
            title: `重要摘要 ${i}`, summary: `摘要说明 ${i}`, sourceLabel: '邮箱', details: {}
          }))
        ],
        gaps: [{ sourceId: 'feishu', sourceLabel: '飞书', kind: 'unsupported', summary: '飞书缺少消息列表工具（已标注待补齐）' }],
        coverageSummary: '已覆盖本地目录与测试源',
        stageAStats: {}
      };
    },
    async executeAction() {
      if (holdAction) await new Promise<void>(r => { releaseSlowAction = r; });
      return { status: 'succeeded', receipt: { ok: true } };
    },
    async rollbackAction() { return { ok: true, receipt: { rolledBack: true } }; }
  };
  app.presets.register(uiPlugin);

  // Generic thread without workspacePath (tests U4/U5 local_file chip with spaces & line anchors)
  const genericThread = app.threads.createThread({ title: '通用对话无工作区', activeOwnerMemberId: 'm_ui' });
  app.registry.mockDriver.handlers.set('m_ui', async (input) => {
    if (String(input.prompt).includes('inside')) return { text: '查看 [内部文档](inside.md) 详情。' };
    return {
      text: '参见 [我的报告 L10-L20](file:///Users/demo/notes/my%20report.md#L10-L20) 以及 `/tmp/outside dir/spec.ts#L3-L8` 完成核对。'
    };
  });
  await app.threads.sendUserMessage({ threadId: genericThread.id, body: '无工作区发本地文件路径' });

  // Workspace thread to confirm data-workspace-file preview still works (regression check)
  const wsThread = app.threads.createThread({ title: '有工作区对话', activeOwnerMemberId: 'm_ui', workspacePath: ws });
  await app.threads.sendUserMessage({ threadId: wsThread.id, body: '打开 inside.md' });

  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const failedApiCalls: string[] = [];
    page.on('response', res => { if (res.status() === 403) failedApiCalls.push(res.url()); });

    // Wait for initial messages in genericThread & test U4/U5 LocalFileRefChip
    await page.goto(`${url}/?thread=${genericThread.id}`);
    const outChip = page.locator('[data-local-file]').first();
    await outChip.waitFor({ state: 'visible', timeout: 8000 });
    assert.ok((await page.locator('.dw-local-file-chip').count()) >= 1);
    const bodyTxt = await page.locator('.message-content').last().innerText();
    assert.ok(!bodyTxt.includes('file:///Users/demo/notes/my%20report.md'), 'Must not fall back to raw markdown URL');

    // Clicking out-of-workspace file action must copy/quote WITHOUT any 403 error
    await page.locator('.dw-local-file-chip .dw-local-file-act').nth(1).click();
    const composer = page.locator('.chat-composer textarea');
    assert.ok((await page.locator('.composer-references .space-reference').count()) >= 1, 'Quote button on local file chip attaches reference');
    assert.equal(failedApiCalls.length, 0);

    // Check workspace thread still opens Reader popup cleanly via data-workspace-file
    await page.goto(`${url}/?thread=${wsThread.id}`);
    const wsLink = page.locator('[data-workspace-file="inside.md"]');
    await wsLink.waitFor({ state: 'visible', timeout: 8000 });
    const [popup] = await Promise.all([page.waitForEvent('popup'), wsLink.click()]);
    await popup.getByText('Hello doc').waitFor({ state: 'visible', timeout: 8000 });
    await popup.close();

    // U1: Enable preset via sidebar menu & inspect dashboard
    await page.goto(url);
    await page.getByTestId('preset-add-btn').click();
    await page.getByTestId('preset-enable-ui-test-preset').click();
    await page.getByTestId('preset-dashboard-bar').waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await page.locator('.workmate-brief').count(), 0, 'WorkMateBriefBar hidden on preset thread (U6)');

    // Scan once -> 1 action card + top 5 of 7 digest cards
    await page.getByTestId('preset-scan-btn').click();
    await page.getByTestId('preset-card').first().waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await page.getByTestId('preset-digest-card').count(), 5);
    await page.getByTestId('preset-digest-more').click();
    assert.equal(await page.getByTestId('preset-digest-card').count(), 7);

    // U2: Card & module quote into composer while retaining existing typed draft
    await composer.fill('保留我输入的草稿文字');
    await page.getByTestId('preset-quote-card').first().click();
    await page.getByTestId('preset-quote-mod-digest').click();
    assert.equal(await composer.inputValue(), '保留我输入的草稿文字');
    assert.equal(await page.locator('.composer-references .space-reference').count(), 2);

    // U3: Action shows '执行中…' while running, then settles to reversible rollback button
    holdAction = true;
    const actBtn = page.getByTestId('preset-card').first().locator('[data-action-status="pending"]');
    await actBtn.click();
    await page.getByTestId('preset-card').first().getByRole('button', { name: '执行中…' }).waitFor({ state: 'visible' });
    holdAction = false;
    (releaseSlowAction as (() => void) | null)?.();
    await page.getByTestId('preset-card').first().getByRole('button', { name: '撤销' }).waitFor({ state: 'visible', timeout: 5000 });

    // U1: Module toggle + Header collapse <= 44px persisted across reload
    await page.getByTestId('preset-toggle-actions').click();
    await page.getByTestId('preset-toggle-actions').filter({ hasText: '▸' }).waitFor({ state: 'visible' });
    await page.getByTestId('preset-collapse-btn').click();
    await page.locator('[data-testid="preset-dashboard"].is-collapsed').waitFor({ state: 'attached' });
    const boxDesktop = await page.getByTestId('preset-dashboard').boundingBox();
    assert.ok(boxDesktop && boxDesktop.height <= 45, `Desktop collapsed height ${boxDesktop?.height} must be <= 44px`);

    const presetUrl = page.url();
    await page.reload();
    await page.getByTestId('preset-dashboard-bar').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-testid="preset-dashboard"].is-collapsed').waitFor({ state: 'attached' });
    const boxReloaded = await page.getByTestId('preset-dashboard').boundingBox();
    assert.ok(boxReloaded && boxReloaded.height <= 45, 'Collapsed state must persist across reload');

    // Expand back and test U1+U6 at Dark Mode + 390px narrow mobile
    await page.getByTestId('preset-collapse-btn').click();
    await page.getByTestId('preset-metrics').waitFor({ state: 'visible' });
    await page.locator('.comm-theme-toggle').click();
    await page.locator('html.dark').waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2);
    assert.ok(overflow390, 'Mobile 390px dark mode must have zero horizontal overflow');
    await page.getByTestId('preset-collapse-btn').click();
    await page.locator('[data-testid="preset-dashboard"].is-collapsed').waitFor({ state: 'attached' });
    const box390 = await page.getByTestId('preset-dashboard').boundingBox();
    assert.ok(box390 && box390.height <= 45, `Mobile 390px collapsed height ${box390?.height} must be <= 44px`);
    assert.ok(presetUrl.length > 0);
  } finally {
    await browser.close();
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
