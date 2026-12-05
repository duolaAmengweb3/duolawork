import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';
import {
  evaluateUpdateAvailability,
  validateMobileReleaseManifest
} from '../src/shared/mobile-release.js';

test('mobile release manifest validation rejects path traversal, oversize APKs, bad digests, and compares versions accurately', () => {
  const validSha = 'a'.repeat(64);
  const parsed = validateMobileReleaseManifest({
    platform: 'android',
    applicationId: 'com.duolawork.mobile',
    versionCode: 4,
    versionName: '3.0.3',
    minVersionCode: 2,
    fileName: 'DuolaWork-android-3.0.3.apk',
    sizeBytes: 4096,
    sha256: validSha.toUpperCase(),
    signerSha256: 'b'.repeat(64),
    publishedAt: '2026-12-05T05:30:00Z',
    notes: '自动更新支持'
  });
  assert.ok(parsed);
  assert.equal(parsed.sha256, validSha);
  assert.deepEqual(evaluateUpdateAvailability(3, parsed), { hasUpdate: true, mandatory: false });
  assert.deepEqual(evaluateUpdateAvailability(1, parsed), { hasUpdate: true, mandatory: true });
  assert.deepEqual(evaluateUpdateAvailability(4, parsed), { hasUpdate: false, mandatory: false });

  assert.equal(
    validateMobileReleaseManifest({
      platform: 'android',
      applicationId: 'com.duolawork.mobile',
      versionCode: 4,
      versionName: '3.0.3',
      fileName: '../evil.apk',
      sizeBytes: 4096,
      sha256: validSha
    }),
    null
  );
  assert.equal(
    validateMobileReleaseManifest({
      platform: 'android',
      applicationId: 'com.duolawork.mobile',
      versionCode: 4,
      versionName: '3.0.3',
      fileName: 'ok.apk',
      sizeBytes: 200 * 1024 * 1024,
      sha256: validSha
    }),
    null
  );
  assert.equal(
    validateMobileReleaseManifest({
      platform: 'android',
      applicationId: 'com.duolawork.mobile',
      versionCode: 4,
      versionName: '3.0.3',
      fileName: 'ok.apk',
      sizeBytes: 1024,
      sha256: 'not-a-sha'
    }),
    null
  );

  const iosValid = validateMobileReleaseManifest({
    platform: 'ios',
    applicationId: 'com.duolawork.mobile',
    versionCode: 4,
    versionName: '3.0.3',
    storeUrl: 'https://testflight.apple.com/join/example'
  });
  assert.ok(iosValid);
  assert.equal(iosValid.storeUrl, 'https://testflight.apple.com/join/example');
  assert.equal(
    validateMobileReleaseManifest({
      platform: 'ios',
      applicationId: 'com.duolawork.mobile',
      versionCode: 4,
      versionName: '3.0.3',
      storeUrl: 'http://insecure.example.com'
    }),
    null
  );
});

test('DuolaWorkApp serves verified mobile releases, HMAC download tickets, and fails closed on tampering', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-mobile-release-'));
  const releasesDir = path.join(temp, 'releases');
  const androidDir = path.join(releasesDir, 'android');
  await fs.mkdir(androidDir, { recursive: true });

  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db.sqlite'),
    filesDir: path.join(temp, 'files'),
    mobileReleasesDir: releasesDir,
    autoImportAgentHub: false,
    auth: { required: true, adminPasswordPlain: 'release-test-passphrase' }
  });
  t.after(async () => {
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const { url } = await app.listen(0);

  // Unauthenticated callers cannot query releases or download without a ticket.
  assert.equal((await fetch(url + '/api/v2/mobile/release?platform=android')).status, 401);
  assert.equal((await fetch(url + '/api/v2/mobile/release/download?platform=android')).status, 401);

  const loginRes = await fetch(url + '/api/v2/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'release-test-passphrase', tokenAuth: true })
  });
  assert.equal(loginRes.status, 200);
  const { sessionToken } = await loginRes.json();
  const authHeaders = { Authorization: 'Bearer ' + sessionToken };

  // Empty directory reports available: false.
  const emptyRes = await fetch(url + '/api/v2/mobile/release?platform=android', { headers: authHeaders });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { available: false, release: null });

  // Publish fixture APK + latest.json.
  const apkBytes = Buffer.from('PK\x03\x04fixture-duolawork-apk-payload-v3.0.3');
  const sha256 = createHash('sha256').update(apkBytes).digest('hex');
  const apkFileName = 'DuolaWork-android-3.0.3.apk';
  const apkFilePath = path.join(androidDir, apkFileName);
  await fs.writeFile(apkFilePath, apkBytes);
  await fs.writeFile(
    path.join(androidDir, 'latest.json'),
    JSON.stringify({
      platform: 'android',
      applicationId: 'com.duolawork.mobile',
      versionCode: 4,
      versionName: '3.0.3',
      minVersionCode: 1,
      fileName: apkFileName,
      sizeBytes: apkBytes.length,
      sha256,
      publishedAt: new Date().toISOString(),
      notes: '测试自动更新包'
    })
  );

  const releaseRes = await fetch(url + '/api/v2/mobile/release?platform=android', { headers: authHeaders });
  assert.equal(releaseRes.status, 200);
  const body = await releaseRes.json();
  assert.equal(body.available, true);
  assert.equal(body.release.versionCode, 4);
  assert.equal(body.release.sha256, sha256);
  assert.ok(body.release.downloadPath.startsWith('/api/v2/mobile/release/download?'));

  // Forged / tampered ticket is rejected.
  const forged = new URL(url + body.release.downloadPath);
  forged.searchParams.set('sig', '0'.repeat(64));
  assert.equal((await fetch(forged)).status, 401);

  // Genuine signed ticket downloads exact APK bytes even without Bearer token.
  const dlRes = await fetch(url + body.release.downloadPath);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.equal(dlRes.headers.get('x-duolawork-sha256'), sha256);
  assert.match(dlRes.headers.get('content-disposition') || '', /DuolaWork-android-3\.0\.3\.apk/);
  const downloaded = Buffer.from(await dlRes.arrayBuffer());
  assert.deepEqual(downloaded, apkBytes);

  // Corrupting APK on disk causes server to fail closed.
  await fs.writeFile(apkFilePath, Buffer.from('PK\x03\x04corrupted-duolawork-apk-payload-v3.0'));
  const tamperedRes = await fetch(url + '/api/v2/mobile/release?platform=android', { headers: authHeaders });
  assert.equal(tamperedRes.status, 200);
  assert.deepEqual(await tamperedRes.json(), { available: false, release: null });
  assert.equal((await fetch(url + body.release.downloadPath)).status, 401);
});
