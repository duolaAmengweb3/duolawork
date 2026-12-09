import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';

test('bottom copy, quote, and forward icon actions stay default-visible, stage quotes cleanly, and work across desktop and mobile', async () => {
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

    // 2. Quote attaches reference pill while keeping composer draft intact, and sends blockquote + prompt
    const composer = page.locator('.chat-composer textarea');
    await composer.fill('补充核对这个问题');
    await quoteBtn.click();
    assert.equal(await composer.inputValue(), '补充核对这个问题');
    assert.equal(await page.locator('.composer-references .space-reference.is-message-ref').count(), 1);
    await composer.press('Enter');
    await page.getByText(/补充核对这个问题/).waitFor({ state: 'visible', timeout: 8000 });

    // 3. Forward popover: sleek grouped menu, zero radios, unclipped bounds, Escape dismissal, and quotes into target composer without auto-reply
    await ownerMsg.getByRole('button', { name: '转发', exact: true }).click();
    const menu = ownerMsg.getByTestId('forward-menu');
    await menu.waitFor({ state: 'visible' });
    assert.equal(await menu.locator('input[type="radio"]').count(), 0);
    const menuText = await menu.textContent();
    assert.ok(menuText?.includes('复核助手') && menuText?.includes('跨会话接收窗口') && !menuText.includes('(跨会话)'),
      `Expected clean grouped names without (跨会话), got: ${menuText}`);
    const menuBox = (await menu.boundingBox())!;
    const scrollBox = (await page.locator('.messages-scroll').boundingBox())!;
    assert.ok(menuBox.y >= scrollBox.y && menuBox.y + menuBox.height <= scrollBox.y + scrollBox.height + 20,
      'Forward popover must stay unclipped inside visible message viewport');

    // Escape closes the popover cleanly
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });

    // Clicking a cross-thread target switches to target conversation and quotes into its composer WITHOUT auto-sending
    await ownerMsg.getByRole('button', { name: '转发', exact: true }).click();
    await ownerMsg.getByRole('menuitem', { name: '跨会话接收窗口' }).click();
    await page.locator('.composer-references .space-reference.is-message-ref').getByText('来自 消息底部操作测试').waitFor({ state: 'visible' });
    assert.equal(app.threads.listMessages(other.id).length, 0, 'Forwarding must NOT auto-send or trigger a reply before user adds prompt');
    await page.waitForFunction(() => document.activeElement === document.querySelector('.chat-composer textarea'));

    // User adds requirement after staged quote and sends
    await composer.fill('请把这段改成三点总结');
    await composer.press('Enter');
    await page.getByText(/请把这段改成三点总结/).waitFor({ state: 'visible', timeout: 8000 });
    const otherMsgs = app.threads.listMessages(other.id);
    assert.ok(otherMsgs.some(m => m.body.includes('第一条用户消息') && m.body.includes('请把这段改成三点总结')));

    // Switch back and verify clicking sibling Mate stages quote in Mate's composer without auto-sending, plus outside click closes menu
    await page.locator('.channel-open-btn').filter({ hasText: '消息底部操作测试' }).click();
    const lastAssistant = page.locator('.chat-message:not(.owner-message)').last();
    await lastAssistant.getByRole('button', { name: '转发', exact: true }).click();
    await lastAssistant.getByTestId('forward-menu').waitFor({ state: 'visible' });
    await page.locator('.messages-scroll').click({ position: { x: 20, y: 20 } });
    await lastAssistant.getByTestId('forward-menu').waitFor({ state: 'detached' });

    await lastAssistant.getByRole('button', { name: '转发', exact: true }).click();
    await lastAssistant.getByRole('menuitem', { name: '复核助手' }).click();
    await page.locator('.composer-references .space-reference.is-message-ref').getByText('来自 消息底部操作测试').waitFor({ state: 'visible' });
    assert.equal(app.threads.listMessages(mate.id).length, 0, 'Clicking sibling Mate row must stage quote without auto-sending');

    // Dark mode + 390px narrow mobile layout: no overflow & icon buttons remain <= 28px
    await page.locator('.channel-open-btn').filter({ hasText: '消息底部操作测试' }).click();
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
