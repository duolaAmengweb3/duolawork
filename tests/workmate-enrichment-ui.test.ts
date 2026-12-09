import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';

test('AC11: shared brief is usable at 1440/390/320px, retains IME draft, editor and reading position across background updates', async () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-brief-ui-')));
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db.sqlite'), filesDir: path.join(temp, 'files'), autoImportAgentHub: false, staticWebDir: path.resolve('dist/web') });
  app.db.upsertMember({ id: 'm', name: 'Test', platformId: 'mock', driverKind: 'mock', location: 'local', status: 'ready', statusMessage: '', config: {}, capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 } });
  const main = app.threads.createThread({ title: '双向协作验收', activeOwnerMemberId: 'm' });
  const mate = app.workmates.create(main.id, { title: '交付成员', memberId: 'm' }).thread;
  app.registry.mockDriver.handlers.set('m', async () => ({ text: '历史记录 '.repeat(400) }));
  for (let i = 0; i < 8; i++) await app.threads.sendUserMessage({ threadId: main.id, body: `消息 ${i}` });
  app.workmates.briefs.update(main.id, { goal: '交付可复核的成果', constraints: ['不要自动停止工作', '保留资料来源'], assignments: [{ threadId: mate.id, focus: '实现并提交证据', roleTag: '执行' }] });
  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  const dir = path.resolve('evidence/workmate-enrichment'); fs.mkdirSync(dir, { recursive: true });
  const results: unknown[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(url + '/?thread=' + main.id);
    const card = page.getByRole('region', { name: '共享协作卡' });
    // section with accessible name has implicit region role.
    await card.locator('.brief-toggle').click();
    await card.getByRole('button', { name: '修改', exact: true }).click();
    const editor = card.locator('textarea'); await editor.fill('正在编辑，保留这份草稿');
    const composer = page.locator('.chat-composer textarea'); await composer.fill('未发送的拼音 zhongwen');
    await composer.evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(4, 4); el.dispatchEvent(new CompositionEvent('compositionstart', { data: 'zhongwen', bubbles: true })); });
    const scroller = page.locator('.messages-scroll'); await scroller.evaluate(el => { el.scrollTop = 90; });
    await page.waitForTimeout(100);
    const before = await scroller.evaluate(el => el.scrollTop);
    app.workmates.briefs.update(mate.id, { constraints: ['后台双向补充'] });
    await card.getByText('后台双向补充', { exact: true }).waitFor();
    assert.equal(await composer.inputValue(), '未发送的拼音 zhongwen');
    assert.equal(await editor.inputValue(), '正在编辑，保留这份草稿');
    assert.equal(await composer.evaluate((el: HTMLTextAreaElement) => el.selectionStart), 4);
    assert.ok(Math.abs((await scroller.evaluate(el => el.scrollTop)) - before) <= 3);
    await composer.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { data: '中文', bubbles: true })));
    await card.getByRole('button', { name: '取消', exact: true }).click();
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.getByRole('button', { name: '记入协作卡', exact: true }).last().scrollIntoViewIfNeeded();
    await page.locator('.chat-message').last().locator('header').hover();
    await page.getByRole('button', { name: '记入协作卡', exact: true }).last().click({ timeout: 5000 });
    const summaryDraft = await page.locator('.message-header-actions .workmate-form textarea').inputValue();
    assert.ok(summaryDraft.length > 0 && summaryDraft.length <= 280);
    await page.locator('.message-header-actions .workmate-form').getByRole('button', { name: '约束', exact: true }).click();
    await page.getByText('已记入协作卡', { exact: true }).waitFor();
    const savedBrief = app.workmates.briefView(main.id).briefs[0];
    assert.ok(savedBrief.constraints.at(-1)!.text.length <= 280);

    // Toggle enrichment off hides both the card bar and message remember button cleanly, then restores.
    await page.evaluate(id => fetch('/api/v2/threads/' + id + '/workmates/brief', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false })
    }), main.id);
    await page.locator('.workmate-brief').waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name: '记入协作卡', exact: true }).count(), 0);
    await page.evaluate(id => fetch('/api/v2/threads/' + id + '/workmates/brief', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true })
    }), main.id);
    await card.waitFor({ state: 'visible' });

    for (const locale of ['zh', 'en']) for (const theme of ['light', 'dark']) for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await page.evaluate(({ theme, locale }) => { localStorage.setItem('dw2-theme', theme); localStorage.setItem('dw_locale', locale); window.dispatchEvent(new StorageEvent('storage', { key: 'dw_locale', newValue: locale })); document.documentElement.classList.toggle('dark', theme === 'dark'); }, { theme, locale });
      // Preserve current mounted state while checking the feature's full-width bounds.
      const bounds = await page.locator('.workmate-brief').boundingBox(); assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: path.join(dir, `brief-${locale}-${theme}-${width}.png`) });
      results.push({ locale, theme, width, overflow: false });
    }

    // Solo thread with no active collaboration or brief hides the brief bar completely.
    const solo = app.threads.createThread({ title: '纯单会话', activeOwnerMemberId: 'm' });
    app.workmates.create(solo.id, { isDefault: true });
    await page.goto(url + '/?thread=' + solo.id);
    await page.locator('.chat-composer').waitFor();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.workmate-brief').count(), 0);

    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(dir, 'ui-report.json'), JSON.stringify({ passed: true, draftRetained: true, imeSelectionRetained: true, readingPositionRetained: true, errors, viewports: results }, null, 2));
  } catch (error) { const pages = browser.contexts().flatMap(c => c.pages());
    if (pages[0]) { await pages[0].screenshot({ path: path.join(dir, 'ui-failure.png') }); fs.writeFileSync(path.join(dir, 'ui-failure-dom.txt'), await pages[0].locator('body').innerText()); }
    throw error;
  } finally { await browser.close(); await app.close(); fs.rmSync(temp, { recursive: true, force: true }); }
});
