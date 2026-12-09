import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { normalizeNotifications } from '../src/server/notifications.js';
import { notificationSoundFile, noticeSounds, type WorkbenchNotice } from '../src/shared/notification-types.js';

const EXPECTED_WAV_FILES = [
  'dw_soft.wav',
  'dw_soft_approval.wav',
  'dw_drop.wav',
  'dw_drop_approval.wav',
  'dw_breeze.wav',
  'dw_breeze_approval.wav'
];

test('normalizeNotifications and notificationSoundFile enforce gentle defaults and clamping', () => {
  const defaults = normalizeNotifications({});
  assert.equal(defaults.sound, 'soft');
  assert.equal(defaults.soundVolume, 0.4);

  const clampedLow = normalizeNotifications({ sound: 'drop', soundVolume: 0.01 });
  assert.equal(clampedLow.sound, 'drop');
  assert.equal(clampedLow.soundVolume, 0.1);

  const clampedHigh = normalizeNotifications({ sound: 'breeze', soundVolume: 3 });
  assert.equal(clampedHigh.sound, 'breeze');
  assert.equal(clampedHigh.soundVolume, 1);

  const fallback = normalizeNotifications({ sound: 'invalid-preset' as never, soundVolume: Number.NaN });
  assert.equal(fallback.sound, 'soft');
  assert.equal(fallback.soundVolume, 0.4);

  assert.deepEqual([...noticeSounds], ['soft', 'drop', 'breeze', 'system', 'silent']);
  assert.equal(notificationSoundFile(undefined, 'completion'), 'dw_soft.wav');
  assert.equal(notificationSoundFile('soft', 'approval'), 'dw_soft_approval.wav');
  assert.equal(notificationSoundFile('drop', 'completion'), 'dw_drop.wav');
  assert.equal(notificationSoundFile('drop', 'approval'), 'dw_drop_approval.wav');
  assert.equal(notificationSoundFile('breeze', 'completion'), 'dw_breeze.wav');
  assert.equal(notificationSoundFile('breeze', 'approval'), 'dw_breeze_approval.wav');
  assert.equal(notificationSoundFile('system', 'approval'), null);
  assert.equal(notificationSoundFile('silent', 'completion'), null);
});

test('generated notification WAV chimes are valid, identical across Web & Android, and gentle in peak amplitude', async () => {
  const webDir = path.resolve('src/web/public/sounds');
  const androidDir = path.resolve('mobile/android/app/src/main/res/raw');

  for (const name of EXPECTED_WAV_FILES) {
    const webBuf = await fs.readFile(path.join(webDir, name));
    const androidBuf = await fs.readFile(path.join(androidDir, name));
    assert.ok(Buffer.compare(webBuf, androidBuf) === 0, `${name} must match identically between web and Android res/raw`);
    assert.equal(webBuf.subarray(0, 4).toString('ascii'), 'RIFF', `${name} missing RIFF header`);
    assert.equal(webBuf.subarray(8, 12).toString('ascii'), 'WAVE', `${name} missing WAVE header`);
    const sampleRate = webBuf.readUInt32LE(24);
    const channels = webBuf.readUInt16LE(22);
    const bitsPerSample = webBuf.readUInt16LE(34);
    assert.equal(sampleRate, 44100);
    assert.equal(channels, 1);
    assert.equal(bitsPerSample, 16);

    let peak = 0;
    for (let offset = 44; offset + 1 < webBuf.length; offset += 2) {
      const sample = Math.abs(webBuf.readInt16LE(offset)) / 32767;
      if (sample > peak) peak = sample;
    }
    assert.ok(peak > 0.2 && peak <= 0.75, `${name} peak amplitude ${peak.toFixed(3)} out of gentle range (0.2, 0.75]`);
  }
});

test('notifications settings API and test dispatch propagate sound preset & volume without blocking UI', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-notify-sound-'));
  const desktopCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db'),
    filesDir: path.join(temp, 'files'),
    agentHubDir: temp,
    autoImportAgentHub: false,
    staticWebDir: path.resolve('dist/web'),
    desktopHost: {
      connected: true,
      attach() {},
      close() {},
      call: async (method: string, args: Record<string, unknown>) => {
        desktopCalls.push({ method, args });
        return { ok: true, shown: true };
      }
    } as never
  });
  t.after(async () => {
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const { url } = await app.listen(0, '127.0.0.1');

  const initialRes = await fetch(url + '/api/v2/settings/notifications');
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json();
  assert.equal(initial.sound, 'soft');
  assert.equal(initial.soundVolume, 0.4);

  const sseAlerts: WorkbenchNotice[] = [];
  const res = await fetch(url + '/api/v2/events');
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const pump = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const frame of buf.split('\n\n').slice(0, -1)) {
        const line = frame.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        const parsed = JSON.parse(line.slice(5).trim());
        if (parsed.type === 'device.alert') sseAlerts.push(parsed.payload);
      }
      buf = buf.split('\n\n').at(-1) || '';
    }
  })();

  const testRes = await fetch(url + '/api/v2/settings/notifications/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sound: 'drop', soundVolume: 0.25 })
  });
  assert.equal(testRes.status, 200);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (!desktopCalls.length || !sseAlerts.length)) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(desktopCalls[0]?.args.sound, 'drop');
  assert.equal(desktopCalls[0]?.args.soundVolume, 0.25);
  assert.equal(sseAlerts[0]?.sound, 'drop');
  assert.equal(sseAlerts[0]?.soundVolume, 0.25);

  await reader.cancel();
  await pump.catch(() => {});

  // Real Playwright check on SettingsNotifications UI
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url + '/?view=members');
    await page.getByTestId('settings-tab-mobile').click();

    const soundPicker = page.getByTestId('notification-sound-picker');
    await soundPicker.waitFor();
    assert.equal(await page.getByTestId('sound-tile-soft').getAttribute('aria-checked'), 'true');

    await page.getByRole('button', { name: '试听', exact: true }).waitFor();
    const volumeSlider = page.getByLabel(/^提示音量/);
    assert.equal(await volumeSlider.inputValue(), '0.4');

    // Verify sound asset serves HTTP 200 from dist/web/sounds
    const wavResp = await page.request.get(url + '/sounds/dw_drop.wav');
    assert.equal(wavResp.status(), 200);

    await page.getByTestId('sound-tile-drop').click();
    assert.equal(await page.getByTestId('sound-tile-drop').getAttribute('aria-checked'), 'true');
    await volumeSlider.fill('0.25');
    await page.getByRole('button', { name: '保存通知设置' }).click();
    await page.getByText('已保存', { exact: true }).waitFor();

    const saved = await (await fetch(url + '/api/v2/settings/notifications')).json();
    assert.equal(saved.sound, 'drop');
    assert.equal(saved.soundVolume, 0.25);

    // Switching to silent hides volume slider & preview button
    await page.getByTestId('sound-tile-silent').click();
    assert.equal(await page.getByTestId('sound-tile-silent').getAttribute('aria-checked'), 'true');
    assert.equal(await page.getByRole('button', { name: '试听', exact: true }).count(), 0);
    assert.equal(await page.getByLabel(/^提示音量/).count(), 0);
  } finally {
    await browser.close();
  }
});
