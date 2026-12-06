import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { buildMobilePairUrl, isPrivateWorkbenchHost, parseMobilePairInput } from '../src/shared/mobile-pairing.js';
import { encodeQrMatrix, renderQrSvg } from '../src/shared/qr-svg.js';

test('mobile pairing builds and validates duolawork://connect URLs and rejects unsafe addresses', () => {
  const uri = buildMobilePairUrl({
    server: 'https://work.manyaitool.com/',
    code: ' 12-34 56 ',
    name: '团队工作台'
  });
  assert.match(uri, /^duolawork:\/\/connect\?/);
  assert.deepEqual(parseMobilePairInput(uri), {
    kind: 'pair',
    address: 'https://work.manyaitool.com',
    code: '123456',
    name: '团队工作台'
  });

  const dualUri = buildMobilePairUrl({
    server: 'https://work.manyaitool.com/',
    lan: 'http://192.168.1.50:18782/',
    code: '123456',
    name: '团队工作台'
  });
  assert.deepEqual(parseMobilePairInput(dualUri), {
    kind: 'pair',
    address: 'https://work.manyaitool.com',
    lan: 'http://192.168.1.50:18782',
    code: '123456',
    name: '团队工作台'
  });

  assert.deepEqual(parseMobilePairInput('work.manyaitool.com'), {
    kind: 'address',
    address: 'https://work.manyaitool.com'
  });
  assert.deepEqual(parseMobilePairInput('192.168.1.25:8780'), {
    kind: 'address',
    address: 'http://192.168.1.25:8780'
  });
  assert.equal(isPrivateWorkbenchHost('127.0.0.1'), true);
  assert.equal(isPrivateWorkbenchHost('work.manyaitool.com'), false);

  for (const invalid of [
    '',
    'duolawork://other?server=https://work.example.com&code=123456',
    'duolawork://connect?server=http://work.example.com&code=123456',
    'duolawork://connect?server=https://work.example.com/path&code=123456',
    'duolawork://connect?server=https://work.example.com&code=!!',
    'http://work.example.com'
  ]) {
    assert.throws(() => parseMobilePairInput(invalid), Error, invalid);
  }
  assert.deepEqual(
    parseMobilePairInput('duolawork://connect?server=https://work.example.com&code=123456&lan=http://example.com:8780'),
    { kind: 'pair', address: 'https://work.example.com', code: '123456' }
  );
});

test('QR encoder generates valid finder/timing structures across Versions 1-10 and SVG output', () => {
  const shortQr = encodeQrMatrix('hello');
  assert.equal(shortQr.version, 1);
  assert.equal(shortQr.size, 21);

  const pairUrl = buildMobilePairUrl({
    server: 'https://work.manyaitool.com',
    code: '839201',
    name: 'DuolaWork 团队工作台'
  });
  const pairQr = encodeQrMatrix(pairUrl);
  assert.ok(pairQr.version >= 4 && pairQr.version <= 10);
  assert.equal(pairQr.size, pairQr.version * 4 + 17);
  assert.equal(pairQr.modules.length, pairQr.size);

  assert.equal(pairQr.modules[0][0], true);
  assert.equal(pairQr.modules[3][3], true);
  assert.equal(pairQr.modules[1][1], false);
  assert.equal(pairQr.modules[0][pairQr.size - 1], true);
  assert.equal(pairQr.modules[pairQr.size - 1][0], true);
  assert.equal(pairQr.modules[pairQr.size - 8][8], true);

  const longQr = encodeQrMatrix(
    'duolawork://connect?server=https%3A%2F%2Fwork.example.com%3A8443&code=123456&name=' + '工作台'.repeat(20)
  );
  assert.ok(longQr.version >= 7);

  const svg = renderQrSvg(pairUrl, { quietZone: 4 });
  assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<path d="M/);
});

test('health exposes workbenchName and MembersUsagePage renders scannable mobile pairing QR panel', { timeout: 30_000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-pair-qr-ui-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db.sqlite'),
    filesDir: path.join(temp, 'files'),
    staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false,
    auth: { required: true, adminPasswordPlain: 'qr-fixture-passphrase' }
  });
  app.db.setSetting('workbench.name', '研发主工作台');
  t.after(async () => {
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const { url } = await app.listen(0);
  const health = await fetch(url + '/api/v2/health').then(r => r.json());
  assert.equal(health.status, 'ok');
  assert.equal(health.workbenchName, '研发主工作台');

  const unauthQr = await fetch(url + '/api/v2/auth/magic-qr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '123456', server: 'https://work.manyaitool.com' })
  });
  assert.equal(unauthQr.status, 401);

  const loginRes = await fetch(url + '/api/v2/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'qr-fixture-passphrase' })
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.ok(cookie);

  const loopbackMagicRes = await fetch(url + '/api/v2/auth/magic-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ deviceName: 'Test Phone' })
  });
  assert.equal(loopbackMagicRes.status, 201);
  const loopbackMagic = await loopbackMagicRes.json();
  assert.match(loopbackMagic.code, /^[A-Za-z0-9]{6,}$/);
  assert.equal(loopbackMagic.pairUrl, '');
  assert.equal(loopbackMagic.qr, null);
  assert.match(loopbackMagic.originError, /本机回环地址/);

  const publicMagicRes = await fetch(url + '/api/v2/auth/magic-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ deviceName: 'Test Phone', server: 'https://work.manyaitool.com' })
  });
  assert.equal(publicMagicRes.status, 201);
  const publicMagic = await publicMagicRes.json();
  assert.deepEqual(parseMobilePairInput(publicMagic.pairUrl), {
    kind: 'pair',
    address: 'https://work.manyaitool.com',
    code: publicMagic.code,
    name: '研发主工作台'
  });
  assert.ok(publicMagic.qr.fullSize >= 29);
  assert.match(publicMagic.qr.pathData, /^M/);
  assert.equal(publicMagic.originError, '');

  const lanQrRes = await fetch(url + '/api/v2/auth/magic-qr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ code: publicMagic.code, server: '192.168.1.25:8780' })
  });
  assert.equal(lanQrRes.status, 200);
  const lanQr = await lanQrRes.json();
  assert.equal(parseMobilePairInput(lanQr.pairUrl).address, 'http://192.168.1.25:8780');
  assert.ok(lanQr.qr?.pathData.startsWith('M'));

  const badQrRes = await fetch(url + '/api/v2/auth/magic-qr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ code: publicMagic.code, server: 'http://127.0.0.1:8780' })
  });
  assert.equal(badQrRes.status, 400);
  const badQr = await badQrRes.json();
  assert.equal(badQr.qr, null);
  assert.match(badQr.originError, /本机回环地址/);

  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(6000);
    await page.goto(url);
    await page.locator('input[type="password"]').fill('qr-fixture-passphrase');
    await page.locator('button[type="submit"]').click();
    await page.getByTestId('sidebar-settings-btn').click();
    await page.getByTestId('settings-tab-mobile').click();
    await page.getByText('当前是本机回环地址').waitFor();
    await page.getByPlaceholder('https://work.example.com').fill('https://work.manyaitool.com');
    await page.getByTestId('mobile-pair-qr').locator('svg path').waitFor();
    await page.getByText('剩余有效时间', { exact: false }).waitFor();
    await page.getByRole('button', { name: '复制配对链接' }).waitFor();
    await page.getByRole('heading', { name: '已登录设备' }).waitFor();
    await page.getByTestId('settings-tab-members').click();
    await page.getByRole('heading', { name: '成员与用量统计' }).waitFor();
    await page.getByTestId('settings-tab-mobile').click();
    await page.getByTestId('mobile-pair-qr').waitFor();
  } finally {
    await browser.close();
  }
});
