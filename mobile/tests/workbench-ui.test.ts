import assert from 'node:assert/strict';
import { assertChatProse, chatProseSample } from '../../tests/fixtures/chat-prose.js';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { RelayClient } from '../../src/relay/client.js';
import { RelayServer } from '../../src/relay/server.js';
import { buildMobilePairUrl } from '../../src/shared/mobile-pairing.js';
import { DuolaWorkApp } from '../../src/server/app.js';

const png = await fs.readFile(new URL('../../src/web/public/brand/apple-touch-icon.png', import.meta.url));
const caps = { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 };

test('390×844 mobile shell restores sessions, keeps drafts offline, switches workbenches, and clears invalid or removed logins', { timeout: 60_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-shell-ui-'));
  const app = (key: string, extra?: ConstructorParameters<typeof DuolaWorkApp>[0]) =>
    new DuolaWorkApp({ dbPath: path.join(temp, key + '.sqlite'), filesDir: path.join(temp, key + '-files'),
      autoImportAgentHub: false, ...extra });
  const shell = app('shell', { staticWebDir: path.resolve('dist') });
  const { url: shellOrigin } = await shell.listen(0);
  const first = app('first', { auth: { required: true, adminPasswordPlain: 'portable-fixture-passphrase', mobileOrigins: [shellOrigin] } });
  const second = app('second', { auth: { required: true, mobileOrigins: [shellOrigin] } });
  t.after(async () => {
    await Promise.all([first.close(), second.close(), shell.close()]);
    await fs.rm(temp, { recursive: true, force: true });
  });
  const addConversation = (server: DuolaWorkApp, id: string, title: string) => {
    server.db.setSetting('duolabase', { enabled: false });
    server.db.upsertMember({ id, name: '测试成员', platformId: 'codex', location: 'local', driverKind: 'mock',
      config: {}, capabilities: caps, status: 'ready', statusMessage: '在线' });
    return server.threads.createThread({ title, activeOwnerMemberId: id });
  };
  const chat = addConversation(first, 'mobile-team', '团队对话');
  first.db.upsertMember({ id: 'mobile-codex', name: 'Codex', platformId: 'codex', location: 'local', driverKind: 'mock',
    config: {}, capabilities: caps, status: 'ready', statusMessage: '在线' });
  first.db.upsertMember({ id: 'mobile-claude', name: 'Claude', platformId: 'claude', location: 'local', driverKind: 'claude-cli',
    config: {}, capabilities: caps, status: 'ready', statusMessage: '在线' });
  const workspaceRoot = await fs.realpath(temp);
  const projectPath = path.join(workspaceRoot, '项目目录');
  await fs.mkdir(projectPath);
  await fs.writeFile(path.join(projectPath, 'workspace-marker.txt'), 'selected-from-mobile');
  first.threads.updateThread(chat.id, { workspacePath: workspaceRoot });
  addConversation(second, 'mobile-local', '本机对话');
  const bases = await Promise.all([first.listen(0), second.listen(0)]);
  const api = 'fixture-mobile-admin';
  const { code: fixtureCode } = first.auth.createMagicCode('login');
  const logged = await fetch(bases[0].url + '/api/v2/auth/magic-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: fixtureCode, tokenAuth: true, deviceName: api })
  });
  const seed = await logged.json();
  assert.ok(seed.sessionToken);
  const upload = await fetch(bases[0].url + '/api/v2/threads/' + chat.id + '/space/files', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + seed.sessionToken },
    body: JSON.stringify({ name: '回执图片.png', mimeType: 'image/png', dataBase64: png.toString('base64') })
  });
  assert.equal(upload.status, 201);
  const { file } = await upload.json();
  first.auth.revokeSession(seed.session.id);
  const assetUrl = '/api/v2/space/files/' + file.id;
  let finishMobileReply!: () => void;
  const mobileReplyGate = new Promise<void>(resolve => { finishMobileReply = resolve; });
  first.registry.mockDriver.handlers.set('mobile-team', async input => {
    const marker = await fs.readFile(path.join(input.cwd, 'workspace-marker.txt'), 'utf8');
    await fs.writeFile(path.join(input.cwd, 'workspace-result.txt'), marker);
    await mobileReplyGate;
    return { text: '移动端实时回传通过\n\n' + chatProseSample + '\n\n![回执图片](' + assetUrl + ')' };
  });

  let finishSubtask!: () => void;
  const subtaskGate = new Promise<void>(resolve => { finishSubtask = resolve; });
  first.registry.mockDriver.handlers.set('mobile-codex', async () => {
    await subtaskGate;
    return { text: '子任务测试回执' };
  });

  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
    page.setDefaultTimeout(9000);
    const problems: string[] = [];
    const wire: string[] = [];
    page.on('response', r => { if (r.url().includes('/api/v2/')) wire.push(r.status() + ' ' + new URL(r.url()).pathname); });
    page.on('requestfailed', r => wire.push(String(r.failure()?.errorText) + ' ' + new URL(r.url()).pathname));
    let mediaAuthorization = false;
    let simulatedOutage = false;
    let expectingExpiredPair401 = false;
    page.on('console', message => {
      if (message.type() !== 'error') return;
      const location = message.location().url;
      if (simulatedOutage && message.text().includes('ERR_INTERNET_DISCONNECTED')) return;
      if (expectingExpiredPair401 && location.endsWith('/api/v2/auth/magic-login') && message.text().includes('401')) return;
      // The members page probes this optional desktop-only endpoint on cloud servers.
      if (location.endsWith('/api/v2/nodes/desktop-ssh') && message.text().includes('404')) return;
      problems.push(message.text() + ' (' + location + ')');
    });
    page.on('pageerror', failure => problems.push(failure.message));
    page.on('request', request => {
      if (request.url().includes(assetUrl)) mediaAuthorization ||= !!request.headers().authorization;
    });
    const proof = process.env.DUOLAWORK_NATIVE_CAPTURES;
    const capture = async (label: string) => {
      await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
      assert.equal(await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)), 0);
      if (proof) await page.screenshot({ path: path.join(proof, label + '.png') });
    };
    await page.goto(shellOrigin);
    await page.getByRole('heading', { name: '连接工作台' }).waitFor();
    assert.equal(await page.locator('.connect-entry .connect-primary').count(), 1);
    assert.equal(await page.getByRole('button', { name: '手动输入网址连接', exact: true }).count(), 0);
    assert.equal(await page.getByLabel('工作台名称').count(), 0);
    assert.equal(await page.getByRole('button', { name: '检测连通性' }).count(), 0);
    await capture('mobile-onboarding-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await page.waitForTimeout(180);
    await capture('mobile-onboarding-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    await page.waitForTimeout(180);

    // Expired pairing link preserves the workbench profile and falls back smoothly to password sign-in.
    expectingExpiredPair401 = true;
    await page.getByRole('button', { name: '粘贴配对链接', exact: true }).click();
    await page.getByLabel('配对链接', { exact: true }).fill(
      buildMobilePairUrl({ server: bases[0].url, code: '000000', name: '团队工作台' })
    );
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    await page.getByText('配对码已过期，请在电脑端刷新二维码重扫，或直接输入密码登录').waitFor();
    expectingExpiredPair401 = false;

    // Minimal manual URL entry has only one input ('工作台网址') and '继续' without name/connectivity clutter.
    await page.getByRole('button', { name: '切换工作台', exact: true }).click();
    await page.getByRole('button', { name: '其他连接方式' }).click();
    await page.getByRole('button', { name: '手动输入网址连接', exact: true }).click();
    assert.equal(await page.getByLabel('工作台名称').count(), 0);
    assert.equal(await page.getByRole('button', { name: '检测连通性' }).count(), 0);
    await page.getByLabel('工作台网址', { exact: true }).fill(bases[0].url.replace(/^http:\/\//, '') + '/');
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    const stored = () => page.evaluate(() => ({
      last: localStorage.getItem('lastActiveProfileId'),
      tokens: Object.keys(localStorage).filter(key => key.startsWith('dw-mobile-session-v1:')).length
    }));
    await capture('mobile-sign-in');
    const password = page.getByLabel('密码', { exact: true });
    await password.fill('portable-fixture-passphrase');
    assert.equal(await password.getAttribute('type'), 'password');
    await page.getByRole('button', { name: '显示密码' }).click();
    assert.equal(await password.getAttribute('type'), 'text');
    await page.getByRole('button', { name: '隐藏密码' }).click();
    assert.equal(await password.getAttribute('type'), 'password');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('heading', { name: '团队对话', level: 1 }).waitFor();
    const activeSession = first.auth.listSessions()[0];
    assert.equal(activeSession.deviceName, 'DuolaWork 浏览器预览');
    const activeStorage = await stored();
    assert.ok(activeStorage.last);
    assert.equal(activeStorage.tokens, 1);
    await page.reload();
    await page.getByRole('heading', { name: '团队对话', level: 1 }).waitFor();
    assert.equal(first.auth.listSessions()[0].id, activeSession.id);
    assert.equal(await page.locator('.comm-header h1').evaluate(el => getComputedStyle(el.parentElement!).display), 'flex');
    assert.equal(await page.locator('.native-workbench-nav').count(), 0);
    const headerHeight = await page.locator('.comm-header').evaluate(el => el.getBoundingClientRect().height);
    assert.ok(headerHeight >= 52 && headerHeight <= 64, `Expected header height in 52..64, got ${headerHeight}`);
    const composerBounds = await page.locator('.chat-composer').boundingBox();
    assert.ok(composerBounds && composerBounds.height <= 64);
    await capture('mobile-empty-chat');
    await page.getByRole('button', { name: '对话工具', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: '对话工具' });
    await sheet.getByRole('button', { name: '拍照' }).waitFor();
    assert.equal(await sheet.getByRole('button', { name: /切换.*成员/ }).count(), 0);
    await capture('mobile-tools');
    assert.equal(await page.locator('.comm-header').getByRole('button', { name: '子任务', exact: true }).count(), 0);
    await sheet.getByRole('button', { name: '委派给 Agent' }).click();
    const delegation = page.getByRole('dialog', { name: '子任务', exact: true });
    await delegation.getByRole('textbox', { name: '要完成什么' }).fill('验收安卓子任务管理');
    await delegation.getByRole('button', { name: '测试成员', exact: true }).click();
    await delegation.getByRole('menuitem', { name: 'Codex', exact: true }).click();
    await delegation.getByRole('checkbox').uncheck();
    await delegation.getByRole('button', { name: '开始执行', exact: true }).click();
    await delegation.getByRole('progressbar', { name: '子任务进度' }).waitFor();
    const consumed = await page.evaluate(() => !window.dispatchEvent(new Event('dw-native-back', { cancelable: true })));
    assert.equal(consumed, true);
    await delegation.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.communication.mobile-sidebar-open').count(), 0);
    const status = page.getByRole('button', { name: '打开会话状态看板' });
    await status.getByText('子任务 1', { exact: true }).waitFor();
    await status.click();
    const hud = page.getByRole('dialog', { name: '会话状态' });
    await hud.getByText('1 项进行中 · 0/1 项已结束', { exact: true }).waitFor();
    await capture('mobile-delegation-status');
    await hud.getByRole('button', { name: '管理子任务' }).click();
    await delegation.getByRole('button', { name: '停止', exact: true }).click();
    await delegation.getByText('已停止', { exact: true }).waitFor();
    finishSubtask();
    await delegation.getByRole('button', { name: '关闭子任务面板' }).click();
    await status.getByText('子任务 1', { exact: true }).waitFor({ state: 'hidden' });
    await page.route('**/members/mobile-claude/inference*', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as { model: string; effort: string | null };
        return route.fulfill({ json: { preference: { model: body.model, effort: body.effort } } });
      }
      if (route.request().url().includes('catalog=1')) {
        return route.fulfill({
          json: {
            catalog: {
              defaultModel: 'claude-sonnet-4-6',
              models: [
                { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
                { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['medium', 'high', 'max'], defaultEffort: 'high' }
              ]
            },
            preference: { model: 'claude-sonnet-4-6', effort: 'medium' }
          }
        });
      }
      return route.fulfill({ json: { preference: { model: 'claude-sonnet-4-6', effort: 'medium' } } });
    });
    const composer = page.locator('.chat-composer textarea');
    await composer.fill('请验证手机端的实时对话');
    assert.equal(await page.locator('.comm-header').getByRole('button', { name: /切换成员/ }).count(), 0);
    const member = page.locator('.chat-composer').getByRole('button', { name: 'Agent 设置', exact: true });
    const members = page.getByRole('dialog', { name: 'Agent 设置' });
    const switchMember = members.getByRole('button', { name: '切换成员' });
    await member.click();
    assert.equal(await switchMember.getAttribute('aria-expanded'), 'true');
    assert.equal(await members.getByRole('button', { name: '测试成员', exact: true }).getAttribute('aria-current'), 'true');
    const availableAgents = members.getByRole('list', { name: '可选成员' });
    const favoriteClaude = availableAgents.getByRole('button', { name: '收藏 Claude', exact: true });
    await favoriteClaude.tap();
    assert.equal(await favoriteClaude.getAttribute('aria-pressed'), 'true');
    await switchMember.click();
    await switchMember.click();
    assert.equal(await availableAgents.getByRole('listitem').first().getByRole('button').first().getAttribute('aria-label'), 'Claude');
    assert.equal(await members.getByRole('button', { name: '测试成员', exact: true }).getAttribute('aria-current'), 'true');
    await members.getByRole('button', { name: 'Claude', exact: true }).click();
    await switchMember.filter({ hasText: 'Claude' }).waitFor();
    await members.getByRole('group', { name: '可选模型' })
      .getByRole('button', { name: 'Claude Opus 4.6', exact: true }).click();
    await members.getByRole('group', { name: '推理强度' }).getByRole('button', { name: '高', exact: true, pressed: true }).waitFor();
    if (proof) await capture('mobile-member-picker');
    await switchMember.click();
    if (proof) await capture('mobile-favorite-agents');
    await members.getByRole('button', { name: 'Codex', exact: true }).click();
    await switchMember.filter({ hasText: 'Codex' }).waitFor();
    const modes = members.getByRole('region', { name: '执行模式' });
    await modes.getByRole('button', { name: 'Plan · 先出方案', exact: true }).click();
    await modes.getByRole('button', { name: 'Plan · 先出方案', exact: true, pressed: true }).waitFor();
    assert.equal(first.threads.getThread(chat.id)?.interactionMode, 'plan');
    await members.getByRole('button', { name: '关闭 Agent 设置' }).click();
    await member.getByText('Plan', { exact: true }).waitFor();
    await member.click();
    await modes.getByRole('button', { name: '全自动', exact: true }).click();
    await modes.getByRole('button', { name: '全自动', exact: true, pressed: true }).waitFor();
    assert.equal(first.threads.getThread(chat.id)?.interactionMode, 'default');
    await members.getByRole('button', { name: '关闭 Agent 设置' }).click();
    assert.equal(first.threads.getThread(chat.id)?.activeOwnerMemberId, 'mobile-codex');
    const pickWorkspace = page.getByRole('button', { name: '选择工作目录' });
    await pickWorkspace.click();
    const folders = page.getByRole('dialog', { name: '选择工作目录' });
    await folders.getByRole('button', { name: '项目目录', exact: true }).click();
    await folders.getByText('这里没有子目录', { exact: true }).waitFor();
    await folders.getByRole('button', { name: '上一级' }).click();
    await folders.getByRole('button', { name: '项目目录', exact: true }).click();
    await folders.getByText(projectPath, { exact: true }).waitFor();
    await capture('mobile-workspace-picker');
    await folders.getByRole('button', { name: '使用此目录' }).click();
    await folders.waitFor({ state: 'hidden' });
    await page.locator('.phone-header-subtitle').filter({ hasText: '项目目录' }).waitFor();
    assert.equal(first.threads.getThread(chat.id)?.workspacePath, projectPath);
    await member.click();
    const back = () => page.evaluate(() => window.dispatchEvent(new Event('dw-native-back', { cancelable: true })));
    await members.waitFor();
    assert.equal(await back(), false);
    await members.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.communication.mobile-sidebar-open').count(), 0);
    await member.click();
    assert.equal(await switchMember.getAttribute('aria-expanded'), 'true');
    await members.getByRole('button', { name: '测试成员', exact: true }).click();
    await switchMember.filter({ hasText: '测试成员' }).waitFor();
    await members.getByRole('button', { name: '关闭 Agent 设置' }).click();
    assert.equal(await composer.inputValue(), '请验证手机端的实时对话');
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    assert.equal(await page.getByTestId('sidebar-connect-phone-btn').count(), 0);
    await page.locator('.mobile-sidebar-backdrop').click({ position: { x: 370, y: 170 } });
    assert.equal(await back(), false);
    const openSidebar = page.locator('.communication.mobile-sidebar-open #workbench-sidebar');
    await openSidebar.waitFor();
    await capture('mobile-sidebar');
    assert.equal(await back(), true);
    assert.equal(await page.locator('.connect-screen').count(), 0);
    assert.deepEqual(await stored(), activeStorage);
    await openSidebar.locator('.channel-open-btn').filter({ hasText: '团队对话' }).click();
    await openSidebar.waitFor({ state: 'hidden' });
    assert.equal(await composer.inputValue(), '请验证手机端的实时对话');
    simulatedOutage = true;
    await page.context().setOffline(true);
    await page.getByText('网络暂时中断，恢复后将自动重连').waitFor();
    assert.equal(await composer.inputValue(), '请验证手机端的实时对话');
    assert.deepEqual(await stored(), activeStorage);
    await capture('mobile-offline');
    await page.context().setOffline(false);
    await page.getByText('网络暂时中断，恢复后将自动重连').waitFor({ state: 'hidden' });
    simulatedOutage = false;
    assert.equal(await composer.inputValue(), '请验证手机端的实时对话');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const processing = page.locator('.turn-activity').getByText('正在处理', { exact: true });
    await processing.waitFor();
    await page.locator('.turn-activity-indicator canvas').waitFor();
    const centers = await page.locator('.chat-message').filter({ has: processing }).evaluate(el =>
      ['.agent-avatar', 'header strong', '.turn-activity-label', '.turn-activity-indicator'].map(selector => {
        const box = el.querySelector(selector)!.getBoundingClientRect();
        return box.y + box.height / 2;
      }));
    assert.ok(Math.max(...centers) - Math.min(...centers) <= 1, JSON.stringify(centers));
    if (proof) await page.screenshot({path: path.join(proof, 'mobile-processing.png')});
    finishMobileReply();
    await page.getByText('移动端实时回传通过', { exact: true }).waitFor().catch(async error => {
      if (process.env.DUOLAWORK_NATIVE_CAPTURES) await page.screenshot({path: path.join(process.env.DUOLAWORK_NATIVE_CAPTURES,'debug-chat.png')});
      console.error(JSON.stringify({ wire, problems, body: (await page.locator('body').innerText()).slice(-1900),
        messages:first.threads.listMessages(chat.id).map(m => ({status:m.turnStatus,body:m.body.slice(0,200)})) }));
      throw error;
    });
    assert.equal(await fs.readFile(path.join(projectPath, 'workspace-result.txt'), 'utf8'), 'selected-from-mobile');
    const imageCard = page.getByTestId('chat-image-card');
    const image = imageCard.locator('img');
    await image.waitFor();
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('[data-testid="chat-image-card"] img');
      return img?.complete && img.naturalWidth > 0;
    });
    assert.match((await image.getAttribute('src'))!, /^blob:/);
    assert.ok(mediaAuthorization);
    const formattedReply = page.locator('.dw-chat-prose').filter({ hasText: '分段续写容易漂移' });
    await assertChatProse(formattedReply, 16, 26);
    await capture('mobile-chat-media');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await page.waitForTimeout(180);
    const darkNavLuma = await page.locator('.comm-header .mobile-nav-trigger').evaluate(el => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.fillStyle = getComputedStyle(el).color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return (r + g + b) / 3;
    });
    assert.ok(darkNavLuma > 180, `Expected bright header icon color in dark mode, got luma=${darkNavLuma}`);
    await page.setViewportSize({ width: 320, height: 844 });
    await assertChatProse(formattedReply, 16, 26);
    await page.setViewportSize({ width: 390, height: 844 });
    await capture('mobile-chat-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    await page.waitForTimeout(180);

    // Collaboration Space mobile sheet: centered title, balanced tab pills, single search padding, no desktop wide toggle.
    await page.getByRole('button', { name: '展开协作空间' }).click();
    const space = page.getByRole('complementary', { name: '协作空间' });
    await space.waitFor();
    assert.equal(await space.locator('.space-wide-toggle').isVisible(), false);
    const headerBox = await space.locator('.space-header').boundingBox();
    const titleBox = await space.locator('.space-header strong', { hasText: '协作空间' }).boundingBox();
    assert.ok(headerBox && titleBox);
    assert.ok(Math.abs((headerBox.x + headerBox.width / 2) - (titleBox.x + titleBox.width / 2)) <= 4);
    assert.ok(Math.abs((headerBox.y + headerBox.height / 2) - (titleBox.y + titleBox.height / 2)) <= 3);
    const tabMetrics = await space.locator('.workbench-space-tabs > button.active').evaluate(el => {
      const s = getComputedStyle(el);
      const range = document.createRange();
      range.selectNodeContents(el);
      const rect = range.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return {
        paddingTop: parseFloat(s.paddingTop),
        paddingBottom: parseFloat(s.paddingBottom),
        midDeltaY: Math.abs((rect.top + rect.bottom) / 2 - (box.top + box.height / 2))
      };
    });
    assert.equal(tabMetrics.paddingTop, tabMetrics.paddingBottom);
    assert.ok(tabMetrics.midDeltaY <= 3, `Expected centered tab label, delta=${tabMetrics.midDeltaY}`);
    const searchPadLeft = await space.getByLabel('搜索协作空间资料', { exact: true }).evaluate(
      el => parseFloat(getComputedStyle(el).paddingLeft)
    );
    assert.ok(searchPadLeft >= 26 && searchPadLeft <= 38, `Expected single icon paddingLeft, got ${searchPadLeft}`);
    for (const selector of ['.space-header', '.space-tabs', '.material-search-field']) {
      assert.equal(await space.locator(selector).evaluate(el => getComputedStyle(el).borderBottomWidth), '0px');
    }
    assert.equal(await space.locator('.workbench-space-tabs > button.active').evaluate(el => getComputedStyle(el).boxShadow), 'none');
    await capture('mobile-collab-space');
    await space.getByRole('button', { name: '收起协作空间', exact: true }).click();
    await space.waitFor({ state: 'hidden' });

    // Composer focus outline suppression and viewport-shrink keyboard non-overlap.
    await composer.click();
    assert.equal(await composer.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
    await page.setViewportSize({ width: 390, height: 500 });
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-keyboard-open'));
    const kbState = await page.evaluate(() => {
      const header = document.querySelector('.comm-header')?.getBoundingClientRect();
      const comp = document.querySelector('.chat-composer')?.getBoundingClientRect();
      return {
        keyboardOpen: document.documentElement.getAttribute('data-keyboard-open'),
        headerTop: header?.top ?? -1,
        composerTop: comp?.top ?? -1,
        composerBottom: comp?.bottom ?? 9999
      };
    });
    assert.equal(kbState.keyboardOpen, 'true');
    assert.ok(kbState.headerTop >= 0, `Expected header pinned at top, got ${kbState.headerTop}`);
    assert.ok(kbState.composerTop >= 0 && kbState.composerBottom <= 500, `Expected composer above keyboard, got ${JSON.stringify(kbState)}`);
    await capture('mobile-keyboard-open');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-keyboard-open'));

    const download = page.waitForEvent('download');
    await imageCard.getByRole('button', { name: '保存到本地' }).click();
    const copy = await download;
    assert.equal(copy.suggestedFilename(), '回执图片.png');
    assert.deepEqual(await fs.readFile((await copy.path())!), png);
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '切换工作台' }).click();
    // Pasting a valid pairing link signs into the second workbench in one step without password entry.
    await page.getByRole('button', { name: '粘贴配对链接', exact: true }).click();
    await page.getByLabel('配对链接', { exact: true }).fill(
      buildMobilePairUrl({
        server: bases[1].url,
        code: second.auth.createMagicCode('login').code,
        name: '本机工作台'
      })
    );
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('heading', { name: '本机对话', level: 1 }).waitFor();
    const secondStorage = await stored();
    assert.ok(secondStorage.last && secondStorage.last !== activeStorage.last);
    assert.equal(secondStorage.tokens, 2);
    assert.equal(await page.getByText('移动端实时回传通过', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '切换工作台' }).click();
    await capture('mobile-workbenches');
    await page.getByRole('button', { name: '连接 团队工作台' }).click();
    await page.getByText('移动端实时回传通过', { exact: true }).waitFor();
    const bothSaved = { last: activeStorage.last, tokens: 2 };
    assert.deepEqual(await stored(), bothSaved);
    assert.deepEqual(problems, []);

    // An unreachable workbench at cold start keeps the session and lets the user retry.
    const healthUrl = bases[0].url + '/api/v2/health';
    simulatedOutage = true;
    await page.route(healthUrl, route => route.abort('internetdisconnected'));
    await page.reload();
    await page.getByRole('button', { name: '重试连接' }).waitFor();
    assert.deepEqual(await stored(), bothSaved);
    await capture('mobile-retry');
    await page.unroute(healthUrl);
    simulatedOutage = false;
    const streamConnected = page.waitForResponse(response => response.url().endsWith('/api/v2/events') && response.ok());
    await page.getByRole('button', { name: '重试连接' }).click();
    await page.getByText('移动端实时回传通过', { exact: true }).waitFor();
    // Revoking through the admin route sends auth.revoked before the TCP stream closes.
    await streamConnected;
    const short = first.auth.createMagicCode('login');
    const admin = await fetch(bases[0].url + '/api/v2/auth/magic-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: short.code, tokenAuth: true })
    }).then(response => response.json());
    const revoke = await fetch(bases[0].url + '/api/v2/auth/sessions/' + activeSession.id, {
      method: 'DELETE', headers: { Authorization: 'Bearer ' + admin.sessionToken }
    });
    assert.equal(revoke.status, 200);
    await page.getByText('此工作台的登录已失效，请重新登录').waitFor();
    await page.waitForFunction(() => localStorage.getItem('lastActiveProfileId') === null &&
      Object.keys(localStorage).filter(key => key.startsWith('dw-mobile-session-v1:')).length === 1);
    await capture('mobile-reconnect');
    await page.reload();
    await page.getByRole('button', { name: '连接 团队工作台' }).waitFor();
    await page.getByRole('button', { name: '连接 本机工作台' }).waitFor();
    const mobileCode = first.auth.createMagicCode('login', { deviceName: '新设备' }).code;
    await page.getByRole('button', { name: '连接 团队工作台' }).click();
    await page.getByRole('button', { name: '登录码', exact: true }).click();
    await page.getByLabel('登录码', { exact: true }).fill(` ${mobileCode.slice(0, 3)} - ${mobileCode.slice(3)} `);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('heading', { name: '团队对话', level: 1 }).waitFor();
    assert.ok(first.auth.listSessions().some(session => session.deviceName === 'DuolaWork 浏览器预览'));

    // The members page uses the regular workbench sign-out action.
    await page.goto(shellOrigin + '/?view=members');
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    await page.waitForFunction(() => !localStorage.getItem('lastActiveProfileId'));
    assert.deepEqual(await stored(), { last: null, tokens: 1 });

    await page.getByRole('button', { name: '密码登录', exact: true }).click();
    await password.fill('portable-fixture-passphrase');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    if (new URL(page.url()).searchParams.get('view') === 'members') await page.getByRole('button', { name: '返回对话', exact: true }).click();
    await page.getByRole('button', { name: '打开侧边导航' }).waitFor();
    assert.deepEqual(await stored(), bothSaved);

    // Revoke while the app is closed, so cold start learns of it from auth/status.
    const closingSession = first.auth.listSessions().find(session => session.deviceName === 'DuolaWork 浏览器预览')!;
    await page.goto('about:blank');
    assert.equal(first.auth.revokeSession(closingSession.id), true);
    await page.goto(shellOrigin);
    await page.getByText('此工作台的登录已失效，请重新登录').waitFor();
    assert.deepEqual(await stored(), { last: null, tokens: 1 });
    await password.fill('portable-fixture-passphrase');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    if (new URL(page.url()).searchParams.get('view') === 'members') await page.getByRole('button', { name: '返回对话', exact: true }).click();
    await page.getByRole('button', { name: '打开侧边导航' }).waitFor();

    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '切换工作台' }).click();
    await page.getByRole('button', { name: '编辑 团队工作台' }).click();
    await page.getByLabel('工作台名称').fill('团队工作台改名');
    await page.getByRole('button', { name: '保存并连接', exact: true }).click();
    await page.getByRole('heading', { name: '团队对话', level: 1 }).waitFor();
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '切换工作台' }).click();
    await page.getByRole('button', { name: '编辑 团队工作台改名' }).click();
    await page.getByRole('button', { name: '移除工作台' }).click();
    await page.getByRole('button', { name: '连接 本机工作台' }).waitFor();
    assert.deepEqual(await stored(), { last: null, tokens: 1 });
    await page.reload();
    await page.getByRole('button', { name: '连接 本机工作台' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '连接 团队工作台' }).count(), 0);
    await page.getByRole('button', { name: '连接 本机工作台' }).click();
    await page.getByRole('heading', { name: '本机对话', level: 1 }).waitFor();

    // Simulate an authorization completed in the external browser while the app was inactive.
    await page.route(bases[1].url + '/api/v2/bootstrap', async route => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, duolabase: { ...data.duolabase, enabled: true, hasToken: true } } });
    });
    let connectorName = '测试连接 · 待授权';
    await page.route(bases[1].url + '/api/v2/duolabase/connectors**', route => route.fulfill({
      headers: { 'Access-Control-Allow-Origin': shellOrigin },
      json: { items: [{ id: 'fixture-connector', name: connectorName, status: 'active' }] }
    }));
    await page.goto(shellOrigin);
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-connectors').click();
    await page.getByText(connectorName, { exact: true }).waitFor();
    connectorName = '测试连接 · 已授权';
    const resumed = page.evaluate(() => new Promise<void>(resolve => {
      window.addEventListener('dw-connectors-refresh', () => resolve(), { once: true });
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }));
    try {
      await page.getByText(connectorName, { exact: true }).waitFor();
      await resumed;
    } catch (error) {
      throw new Error('Connector refresh after foreground failed: ' + JSON.stringify({
        requests: wire.slice(-20), problems
      }), { cause: error });
    }
    assert.deepEqual(problems, []);
  } finally { finishSubtask(); finishMobileReply(); await browser.close(); }
});

test('390×844 mobile shell checks for updates, dismisses to nav pill across reloads, downloads APK, and supports manual check', { timeout: 45_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-shell-updater-'));
  const releasesDir = path.join(temp, 'releases');
  const androidDir = path.join(releasesDir, 'android');
  await fs.mkdir(androidDir, { recursive: true });

  const fixtureApk = Buffer.from('PK\x03\x04fixture-update-apk-9.9.9');
  const fixtureSha = createHash('sha256').update(fixtureApk).digest('hex');
  await fs.writeFile(path.join(androidDir, 'DuolaWork-android-9.9.9.apk'), fixtureApk);
  await fs.writeFile(
    path.join(androidDir, 'latest.json'),
    JSON.stringify({
      platform: 'android',
      applicationId: 'com.duolawork.mobile',
      versionCode: 999,
      versionName: '9.9.9',
      minVersionCode: 1,
      fileName: 'DuolaWork-android-9.9.9.apk',
      sizeBytes: fixtureApk.length,
      sha256: fixtureSha,
      publishedAt: new Date().toISOString(),
      notes: '支持应用内一键下载与自动校准安装。'
    })
  );

  const shell = new DuolaWorkApp({
    dbPath: path.join(temp, 'shell.sqlite'),
    filesDir: path.join(temp, 'shell-files'),
    staticWebDir: path.resolve('dist'),
    autoImportAgentHub: false
  });
  const { url: shellOrigin } = await shell.listen(0);
  const server = new DuolaWorkApp({
    dbPath: path.join(temp, 'server.sqlite'),
    filesDir: path.join(temp, 'server-files'),
    mobileReleasesDir: releasesDir,
    autoImportAgentHub: false,
    auth: { required: true, adminPasswordPlain: 'updater-fixture-passphrase', mobileOrigins: [shellOrigin] }
  });
  server.db.setSetting('duolabase', { enabled: false });
  server.db.upsertMember({
    id: 'upd-member',
    name: '测试助手',
    platformId: 'codex',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: caps,
    status: 'ready',
    statusMessage: '在线'
  });
  server.threads.createThread({ title: '自动更新测试', activeOwnerMemberId: 'upd-member' });
  t.after(async () => {
    await Promise.all([server.close(), shell.close()]);
    await fs.rm(temp, { recursive: true, force: true });
  });
  const { url: serverOrigin } = await server.listen(0);

  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
    page.setDefaultTimeout(9000);
    const problems: string[] = [];
    page.on('console', message => {
      if (message.type() !== 'error') return;
      const loc = message.location().url;
      if (loc.endsWith('/api/v2/nodes/desktop-ssh') && message.text().includes('404')) return;
      problems.push(message.text() + ' (' + loc + ')');
    });
    page.on('pageerror', err => problems.push(err.message));

    let expireShownTicket = true;
    await page.route(url => url.pathname === '/api/v2/mobile/release', async route => {
      if (!expireShownTicket) return route.continue();
      const response = await route.fetch();
      const payload = await response.json();
      const url = new URL(payload.release.downloadPath, serverOrigin);
      url.searchParams.set('exp', '1');
      payload.release.downloadPath = url.pathname + url.search;
      await route.fulfill({ response, json: payload });
    });

    await page.goto(shellOrigin);
    await page.getByRole('button', { name: '粘贴配对链接', exact: true }).click();
    await page.getByLabel('配对链接', { exact: true }).fill(
      buildMobilePairUrl({
        server: serverOrigin,
        code: server.auth.createMagicCode('login').code,
        name: '云端更新工作台'
      })
    );
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByText('发现新版本 v9.9.9').waitFor();
    await page.getByRole('heading', { name: '自动更新测试', level: 1 }).waitFor();
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
    assert.equal(await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)), 0);
    const proof = process.env.DUOLAWORK_NATIVE_CAPTURES;
    if (proof) await page.screenshot({ path: path.join(proof, 'mobile-update-banner.png') });

    await page.getByRole('button', { name: '稍后', exact: true }).click();
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '新版本 v9.9.9' }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '新版本 v9.9.9' }).waitFor();
    await page.getByRole('button', { name: '新版本 v9.9.9' }).click();
    await page.getByRole('button', { name: '返回对话', exact: true }).click();
    await page.getByText('发现新版本 v9.9.9').waitFor();

    expireShownTicket = false;
    const dlPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '立即更新', exact: true }).click();
    const dl = await dlPromise;
    assert.equal(dl.suggestedFilename(), 'DuolaWork-android-9.9.9.apk');
    assert.deepEqual(await fs.readFile((await dl.path())!), fixtureApk);

    const manifestFile = path.join(androidDir, 'latest.json');
    const updatedManifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    await fs.writeFile(manifestFile, JSON.stringify({ ...updatedManifest, versionCode: 1000, versionName: '9.9.10' }));
    await page.clock.setSystemTime(new Date(Date.now() + 6 * 60 * 60_000 + 1000));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.getByText('发现新版本 v9.9.10').waitFor();

    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-general').click();
    await page.getByRole('button', { name: '切换工作台', exact: true }).click();
    await page.getByRole('button', { name: '检查更新', exact: true }).click();
    await page.getByText('发现新版本 v9.9.10').waitFor();

    await fs.rm(path.join(androidDir, 'latest.json'));
    await page.getByRole('button', { name: '检查更新', exact: true }).click();
    await page.getByText('当前已是最新版本', { exact: false }).waitFor();
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
  }
});

test('mobile tasks show readable schedules and run outcomes, with usable actions and archived trials', { timeout: 45_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-shell-tasks-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'tasks.sqlite'),
    filesDir: path.join(temp, 'files'),
    staticWebDir: path.resolve('dist'),
    autoImportAgentHub: false,
    auth: { required: true }
  });
  t.after(async () => {
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  });
  app.db.setSetting('duolabase', { enabled: false });
  const lead = 'task-fixture';
  app.db.upsertMember({ id: lead, name: '报告助手', platformId: 'gemini', location: 'local', driverKind: 'mock',
    config: {}, capabilities: caps, status: 'ready', statusMessage: '在线' });
  const reports = app.threads.createThread({ title: '报告', activeOwnerMemberId: lead });
  const trials = app.threads.createThread({ title: '验收记录', activeOwnerMemberId: lead });
  const makeSchedule = (title: string, sourceThreadId: string, cronExpr: string) => app.tasks.createOrUpdateTask({
    title, sourceThreadId, kind: 'scheduled', cronExpr, timezone: 'Asia/Shanghai', leadMemberId: lead, spec: {}
  }).task;
  const title = '每日行业情报晚报 · 重点新闻与市场观察';
  const report = makeSchedule(title, reports.id, '0 20 * * *');
  const storeResult = (taskId: string, status: 'failed' | 'completed') => {
    const { run } = app.tasks.instantiateRun({ taskId, plannedSlotAt: '2026-12-05T12:00:00Z', triggerType: 'cron' });
    app.db.sqlite.prepare("UPDATE v2_task_runs SET status = ?, delivery_stage = 'delivered' WHERE id = ?").run(status, run.id);
  };
  storeResult(report.id, 'failed');
  const trial = makeSchedule('生产节点定时交付测试', trials.id, '14 16 5 12 *');
  storeResult(trial.id, 'completed');
  app.tasks.setPaused(trial.id, true);
  app.threads.updateThread(trials.id, { status: 'archived' });
  for (const [i, title] of ['每周行业简报', '周中资料汇总', '客户反馈汇总', '项目进度摘要', '月初数据检查', '周末新闻回顾'].entries()) {
    makeSchedule(title, reports.id, `0 ${i + 1} * * *`);
  }
  const { url } = await app.listen(0);
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, timezoneId: 'Asia/Shanghai' });
    page.setDefaultTimeout(9000);
    await page.goto(url);
    await page.getByRole('button', { name: '粘贴配对链接', exact: true }).click();
    await page.getByLabel('配对链接', { exact: true }).fill(buildMobilePairUrl({
      server: url, code: app.auth.createMagicCode('login').code, name: '任务验收'
    }));
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '打开侧边导航' }).click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-schedules').click();
    await page.getByRole('heading', { name: '任务', exact: true }).waitFor();

    const list = page.locator('.phone-task-list');
    const row = list.getByRole('listitem').filter({ hasText: title });
    await row.getByText('上次执行失败', { exact: true }).waitFor();
    assert.match(await row.innerText(), /每天 20:00 · 北京时间/);
    assert.match(await row.innerText(), /12月5日.*20:00/);
    assert.doesNotMatch(await list.innerText(), /0 20 \*|运行中|生产节点定时交付测试/);
    assert.equal(await page.locator('.mobile-control, .mobile-nav-bar').count(), 0);
    assert.equal(await list.getByRole('listitem').count(), 7);
    const proof = process.env.DUOLAWORK_NATIVE_CAPTURES;
    if (proof) await page.screenshot({ path: path.join(proof, 'mobile-tasks.png') });

    await page.setViewportSize({ width: 320, height: 568 });
    const metrics = await page.locator('.phone-tasks-scroll').evaluate(scroller => ({
      viewport: window.innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      sectionWidth: scroller.clientWidth,
      scrollWidth: scroller.scrollWidth,
      scrollHeight: scroller.scrollHeight,
      sectionHeight: scroller.clientHeight
    }));
    assert.equal(metrics.pageWidth, metrics.viewport);
    assert.equal(metrics.scrollWidth, metrics.sectionWidth);
    assert.ok(metrics.scrollHeight > metrics.sectionHeight);
    assert.ok(await row.locator('strong').evaluate(el =>
      el.getBoundingClientRect().height > Number.parseFloat(getComputedStyle(el).lineHeight)));

    const search = page.getByRole('searchbox', { name: '搜索任务或负责人' });
    await search.fill('晚报');
    assert.equal(await list.getByRole('listitem').count(), 1);
    const more = row.getByRole('button', { name: /更多操作/ });
    await more.click();
    const menu = page.getByRole('dialog', { name: title });
    await menu.getByRole('button', { name: '暂停定时' }).click();
    await menu.waitFor({ state: 'hidden' });
    assert.equal(app.tasks.getTask(report.id)?.scheduleEnabled, false);
    await row.getByText('定时已暂停', { exact: true }).waitFor();
    await more.click();
    await menu.getByRole('button', { name: '恢复定时' }).click();
    await menu.waitFor({ state: 'hidden' });
    assert.equal(app.tasks.getTask(report.id)?.scheduleEnabled, true);
    await more.click();
    await menu.getByRole('button', { name: '删除任务', exact: true }).click();
    await menu.getByRole('button', { name: '取消', exact: true }).click();
    await menu.getByRole('button', { name: '关闭操作菜单' }).click();
    assert.ok(app.tasks.getTask(report.id));

    await page.getByRole('button', { name: '清空搜索' }).click();
    await page.getByRole('button', { name: '单次', exact: true }).click();
    await page.getByText('暂无任务', { exact: true }).waitFor();
    await page.getByRole('button', { name: '归档', exact: true }).click();
    await list.getByText(trial.title, { exact: true }).waitFor();
    assert.equal(await list.getByRole('listitem').count(), 1);
    assert.doesNotMatch(await list.innerText(), /14 16 5 12 \*/);
    await list.getByRole('button', { name: /生产节点定时交付测试.*上次已交付/ }).click();
    await page.getByRole('heading', { name: trial.title, exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});

test('390×844 mobile shell fails over LAN <-> Relay seamlessly and preserves session/drafts across 503 workbench_offline', { timeout: 60_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-shell-resilience-'));
  const hostToken = randomBytes(16).toString('hex');
  const shell = new DuolaWorkApp({
    dbPath: path.join(temp, 'shell.sqlite'),
    filesDir: path.join(temp, 'shell-files'),
    staticWebDir: path.resolve('dist'),
    autoImportAgentHub: false
  });
  const { url: shellOrigin } = await shell.listen(0);

  const hostApp = new DuolaWorkApp({
    dbPath: path.join(temp, 'host.sqlite'),
    filesDir: path.join(temp, 'host-files'),
    autoImportAgentHub: false,
    auth: { required: true, adminPasswordPlain: 'resilience-passphrase', mobileOrigins: [shellOrigin] }
  });
  hostApp.db.setSetting('duolabase', { enabled: false });
  hostApp.db.upsertMember({
    id: 'resilience-member',
    name: '韧性助手',
    platformId: 'codex',
    location: 'local',
    driverKind: 'mock',
    config: {},
    capabilities: caps,
    status: 'ready',
    statusMessage: '在线'
  });
  hostApp.threads.createThread({ title: '断点续航测试', activeOwnerMemberId: 'resilience-member' });
  hostApp.registry.mockDriver.handlers.set('resilience-member', async () => ({ text: '切网后恢复成功' }));

  const { port: hostPort } = await hostApp.listen(0, '127.0.0.1');
  const lanUrl = `http://localhost:${hostPort}`;

  const relay = new RelayServer({ hostToken, graceWindowMs: 0, recentDisconnectWindowMs: 0, mobileOrigins: [shellOrigin] });
  const { url: relayUrl } = await relay.listen(0, '127.0.0.1');
  let relayClient = new RelayClient({ relayUrl, hostToken, targetPort: hostPort });
  relayClient.start();

  const waitRelay = async (online: boolean) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const st = await fetch(relayUrl + '/_relay/status').then(r => r.json());
      if (st.hostOnline === online) return;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Relay hostOnline=${online} timeout`);
  };
  await waitRelay(true);

  t.after(async () => {
    relayClient.stop();
    await Promise.all([relay.close(), hostApp.close(), shell.close()]);
    await fs.rm(temp, { recursive: true, force: true });
  });

  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(9000);
    const problems: string[] = [];
    let allowNetworkNoise = false;
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const loc = msg.location().url;
      if (allowNetworkNoise && (msg.text().includes('503') || msg.text().includes('ERR_') || msg.text().includes('Failed to fetch'))) return;
      if (msg.text().includes('503') && loc.includes('/api/v2/')) return;
      problems.push(msg.text() + ' (' + loc + ')');
    });
    page.on('pageerror', err => problems.push(err.message));

    await page.goto(shellOrigin);
    await page.getByRole('button', { name: '粘贴配对链接', exact: true }).click();
    await page.getByLabel('配对链接', { exact: true }).fill(
      buildMobilePairUrl({
        server: relayUrl,
        lan: lanUrl,
        code: hostApp.auth.createMagicCode('login').code,
        name: '双链路工作台'
      })
    );
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('heading', { name: '断点续航测试', level: 1 }).waitFor();

    const composer = page.locator('.chat-composer textarea');
    await composer.fill('跨网切换草稿不丢失');

    // Simulate walking out of home Wi-Fi: block LAN endpoint; Relay must seamlessly take over on next GET/SSE
    allowNetworkNoise = true;
    await page.route(lanUrl + '/**', route => route.abort('connectionrefused'));
    const failoverStatus = await page.evaluate(async () => (await window.fetch('/api/v2/bootstrap')).status);
    assert.equal(failoverStatus, 200);
    assert.equal(await composer.inputValue(), '跨网切换草稿不丢失');
    assert.equal(await page.getByRole('heading', { name: '断点续航测试', level: 1 }).isVisible(), true);

    // Simulate Mac sleeping/closing lid (Relay returns 503 workbench_offline on all endpoints)
    relayClient.stop();
    await waitRelay(false);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.getByText('电脑当前离线或已休眠，唤醒后自动重连').waitFor();
    assert.equal(await composer.inputValue(), '跨网切换草稿不丢失');
    const tokenCount = await page.evaluate(
      () => Object.keys(localStorage).filter(k => k.startsWith('dw-mobile-session-v1:')).length
    );
    assert.equal(tokenCount, 1);

    // Wake Mac up (restart RelayClient) & click retry -> recovers without re-login and sends draft
    relayClient = new RelayClient({ relayUrl, hostToken, targetPort: hostPort });
    relayClient.start();
    await waitRelay(true);
    await page.getByRole('button', { name: '立即重试', exact: true }).click();
    await page.getByText('电脑当前离线或已休眠，唤醒后自动重连').waitFor({ state: 'hidden' });
    allowNetworkNoise = false;
    await page.unroute(lanUrl + '/**');
    assert.equal(await composer.inputValue(), '跨网切换草稿不丢失');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByText('切网后恢复成功', { exact: true }).waitFor();
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
  }
});
