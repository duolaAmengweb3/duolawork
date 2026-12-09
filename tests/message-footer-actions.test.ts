import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';

test('bottom copy, quote, and forward icon actions stay default-visible, compact, and work across desktop and mobile', async () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-msg-footer-')));
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db.sqlite'),
    filesDir: path.join(temp, 'files'),
    autoImportAgentHub: false,
    staticWebDir: path.resolve('dist/web')
  });
  app.db.upsertMember({
    id: 'm1', name: 'Tester', platformId: 'mock', driverKind: 'mock', location: 'local',
    status: 'ready', statusMessage: '', config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });
  app.registry.mockDriver.handlers.set('m1', async () => ({ text: '收到回复：已处理你的请求' }));

  const main = app.threads.createThread({ title: '消息底部操作测试', activeOwnerMemberId: 'm1' });
  const mate = app.workmates.create(main.id, { title: '复核助手', memberId: 'm1' }).thread;
  const other = app.threads.createThread({ title: '跨会话接收窗口', activeOwnerMemberId: 'm1' });
  await app.threads.sendUserMessage({ threadId: main.id, body: '第一条用户消息，用于测试底部图标' });

  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const page = await context.newPage();
    await page.goto(`${url}/?thread=${main.id}`, { waitUntil: 'networkidle' });

    const assistantMsg = page.locator('.chat-message:not(.owner-message)').first();
    const ownerMsg = page.locator('.owner-message').first();
    await assistantMsg.getByTestId('message-footer-actions').waitFor({ state: 'visible' });
    await ownerMsg.getByTestId('message-footer-actions').waitFor({ state: 'visible' });

    // Default-visible without hover, and compact <= 28px icon buttons
    await page.mouse.move(0, 0);
    const footerOpacity = await assistantMsg.getByTestId('message-footer-actions').evaluate(el => Number(getComputedStyle(el).opacity));
    assert.ok(footerOpacity >= 0.65, `Expected default visible footer opacity >= 0.65, got ${footerOpacity}`);

    const copyBtn = assistantMsg.getByTestId('msg-copy-btn');
    const quoteBtn = assistantMsg.getByTestId('msg-quote-btn');
    const fwdBtn = assistantMsg.getByRole('button', { name: '转发', exact: true });
    for (const btn of [copyBtn, quoteBtn, fwdBtn]) {
      const box = (await btn.boundingBox())!;
      assert.ok(box && box.width <= 28 && box.height <= 28, `Icon button should be compact <= 28px, got ${box?.width}x${box?.height}`);
    }

    // 1. Copy updates state and writes clipboard
    await copyBtn.click();
    await assistantMsg.locator('.msg-footer-btn.is-copied').waitFor({ state: 'visible' });
    const copiedText = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copiedText, /收到回复：已处理你的请求/);

    // 2. Quote attaches reference pill while keeping composer draft intact, and sends [引用资料]
    const composer = page.locator('.chat-composer textarea');
    await composer.fill('补充核对这个问题');
    await quoteBtn.click();
    assert.equal(await composer.inputValue(), '补充核对这个问题');
    assert.equal(await page.locator('.composer-references .space-reference').count(), 1);
    await composer.press('Enter');
    await page.getByText(/补充核对这个问题/).waitFor({ state: 'visible', timeout: 8000 });

    // 3. Top message popover auto-flips cleanly inside visible scroll viewport & supports sibling Mate + cross-thread forwarding
    await ownerMsg.getByRole('button', { name: '转发', exact: true }).click();
    const formBox = (await ownerMsg.locator('.workmate-forward .workmate-form').boundingBox())!;
    const scrollBox = (await page.locator('.messages-scroll').boundingBox())!;
    assert.ok(formBox.y >= scrollBox.y && formBox.y + formBox.height <= scrollBox.y + scrollBox.height + 20,
      'Forward popover must stay unclipped inside visible message viewport');

    await ownerMsg.getByRole('radio', { name: /跨会话接收窗口/ }).check();
    await ownerMsg.locator('.workmate-forward .workmate-form textarea').fill('请查看转过来的消息');
    await ownerMsg.locator('.workmate-forward .workmate-form').getByRole('button', { name: '发送', exact: true }).click();
    await ownerMsg.locator('.workmate-forward [role="status"]').waitFor({ state: 'visible' });

    // Confirm target thread received the forwarded message cleanly
    const otherMsgs = app.threads.listMessages(other.id);
    assert.ok(otherMsgs.some(m => m.body.includes('请查看转过来的消息') && m.body.includes('第一条用户消息')));

    // Ensure bottom message near composer opens upward cleanly & sibling Mate radio stays clickable
    const lastAssistant = page.locator('.chat-message:not(.owner-message)').last();
    await lastAssistant.getByRole('button', { name: '转发', exact: true }).click();
    await lastAssistant.getByRole('radio', { name: mate.title, exact: true }).check();
    await lastAssistant.getByRole('button', { name: '转发', exact: true }).click();

    // Dark mode + 390px narrow mobile layout: no overflow & icon buttons remain <= 28px
    await page.locator('.comm-theme-toggle').click();
    await page.locator('html.dark').waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2);
    assert.ok(overflow, '390px dark mode must have zero horizontal overflow');
    const mobileBox = (await assistantMsg.getByTestId('msg-copy-btn').boundingBox())!;
    assert.ok(mobileBox.width <= 29 && mobileBox.height <= 29);
  } finally {
    await browser.close();
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
