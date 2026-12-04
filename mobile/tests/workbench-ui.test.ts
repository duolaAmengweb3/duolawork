import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../../src/server/app.js';

const png = await fs.readFile(new URL('../../src/web/public/brand/apple-touch-icon.png', import.meta.url));
const caps = { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 };

test('390×844 mobile shell remembers workbenches, renders the full chat and protected media, switches and detects revocation', { timeout: 45_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-shell-ui-'));
  const app = (key: string, extra?: ConstructorParameters<typeof DuolaWorkApp>[0]) =>
    new DuolaWorkApp({ dbPath: path.join(temp, key + '.sqlite'), filesDir: path.join(temp, key + '-files'),
      autoImportAgentHub: false, ...extra });
  const shell = app('shell', { staticWebDir: path.resolve('dist') });
  const { url: shellOrigin } = await shell.listen(0);
  const first = app('first', { auth: { required: true, adminPasswordPlain: 'portable-fixture-passphrase', mobileOrigins: [shellOrigin] } });
  const second = app('second', { auth: { required: false, mobileOrigins: [shellOrigin] } });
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
  first.registry.mockDriver.handlers.set('mobile-team', async () => ({ text: '移动端实时回传通过\n\n![回执图片](' + assetUrl + ')' }));

  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
    page.setDefaultTimeout(9000);
    const problems: string[] = [];
    const wire: string[] = [];
    page.on('response', r => { if (r.url().includes('/api/v2/')) wire.push(r.status() + ' ' + new URL(r.url()).pathname); });
    page.on('requestfailed', r => wire.push(String(r.failure()?.errorText) + ' ' + new URL(r.url()).pathname));
    let mediaAuthorization = false;
    page.on('console', message => { if (message.type() === 'error') problems.push(message.text()); });
    page.on('pageerror', failure => problems.push(failure.message));
    page.on('request', request => {
      if (request.url().includes(assetUrl)) mediaAuthorization ||= !!request.headers().authorization;
    });
    const proof = process.env.DUOLAWORK_NATIVE_CAPTURES;
    const capture = async (label: string) => {
      assert.equal(await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)), 0);
      if (proof) await page.screenshot({ path: path.join(proof, label + '.png') });
    };
    await page.goto(shellOrigin);
    const add = async (name: string, address: string) => {
      await page.getByRole('button', { name: '＋ 添加工作台' }).click();
      await page.getByLabel('工作台名称').fill(name);
      await page.getByLabel('服务器地址').fill(address + '/');
      await page.getByRole('button', { name: '检测连通性' }).click();
      await page.getByText('连接正常', { exact: false }).waitFor();
      await page.getByRole('button', { name: '保存', exact: true }).click();
    };
    await add('团队工作台', bases[0].url);
    await add('本机工作台', bases[1].url);
    await capture('mobile-workbenches');
    await page.getByRole('button', { name: '连接 团队工作台' }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    await capture('mobile-sign-in');
    await page.getByLabel('密码', { exact: true }).fill('portable-fixture-passphrase');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('heading', { name: '团队对话', level: 1 }).waitFor();
    assert.equal(await page.locator('.comm-header h1').evaluate(el => getComputedStyle(el.parentElement!).display), 'flex');
    const composer = page.locator('.chat-composer textarea');
    await composer.fill('请验证手机端的实时对话');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByText('移动端实时回传通过', { exact: true }).waitFor().catch(async error => {
      if (process.env.DUOLAWORK_NATIVE_CAPTURES) await page.screenshot({path: path.join(process.env.DUOLAWORK_NATIVE_CAPTURES,'debug-chat.png')});
      console.error(JSON.stringify({ wire, problems, body: (await page.locator('body').innerText()).slice(-1900),
        messages:first.threads.listMessages(chat.id).map(m => ({status:m.turnStatus,body:m.body.slice(0,200)})) }));
      throw error;
    });
    const imageCard = page.getByTestId('chat-image-card');
    const image = imageCard.locator('img');
    await image.waitFor();
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('[data-testid="chat-image-card"] img');
      return img?.complete && img.naturalWidth > 0;
    });
    assert.match((await image.getAttribute('src'))!, /^blob:/);
    assert.ok(mediaAuthorization);
    await capture('mobile-chat-media');
    const download = page.waitForEvent('download');
    await imageCard.getByRole('button', { name: '保存到本地' }).click();
    const copy = await download;
    assert.equal(copy.suggestedFilename(), '回执图片.png');
    assert.deepEqual(await fs.readFile((await copy.path())!), png);
    await page.getByRole('button', { name: '切换工作台' }).click();
    await page.getByRole('button', { name: '连接 本机工作台' }).click();
    await page.getByRole('heading', { name: '本机对话', level: 1 }).waitFor();
    assert.equal(await page.getByText('移动端实时回传通过', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '切换工作台' }).click();
    await page.getByRole('button', { name: '连接 团队工作台' }).click();
    await page.getByText('移动端实时回传通过', { exact: true }).waitFor();
    // Revoking through the admin route sends auth.revoked before the TCP stream closes.
    const activeSession = first.auth.listSessions()[0];
    const short = first.auth.createMagicCode('login');
    const admin = await fetch(bases[0].url + '/api/v2/auth/magic-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: short.code, tokenAuth: true })
    }).then(response => response.json());
    const revoke = await fetch(bases[0].url + '/api/v2/auth/sessions/' + activeSession.id, {
      method: 'DELETE', headers: { Authorization: 'Bearer ' + admin.sessionToken }
    });
    assert.equal(revoke.status, 200);
    await page.getByText('此工作台的登录已失效，请重新连接。').waitFor();
    await capture('mobile-reconnect');
    await page.reload();
    await page.getByRole('button', { name: '连接 团队工作台' }).waitFor();
    await page.getByRole('button', { name: '连接 本机工作台' }).waitFor();
    const mobileCode = first.auth.createMagicCode('login').code;
    await page.getByRole('button', { name: '连接 团队工作台' }).click();
    await page.getByRole('button', { name: '一次性登录码', exact: true }).click();
    await page.getByLabel('登录码', { exact: true }).fill(mobileCode);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('heading', { name: '团队对话', level: 1 }).waitFor();
    assert.deepEqual(problems, []);
  } finally { await browser.close(); }
});
