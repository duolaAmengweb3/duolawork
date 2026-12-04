import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';

test('Mobile bearer sessions slide and revoke their own SSE streams while static bearer and Cookie behavior remain intact', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-mobile-auth-'));
  const password = 'mobile-fixture-passphrase';
  const integrationToken = 'fixture-static-integration-token';
  const app = new DuolaWorkApp({ dbPath: path.join(temp, 'db'), filesDir: path.join(temp, 'files'),
    autoImportAgentHub: false, auth: { required: true, adminPasswordPlain: password, apiBearerToken: integrationToken,
      mobileOrigins: ['http://localhost:5173'] } });
  t.after(async () => { await app.close(); await fs.rm(temp, { recursive: true, force: true }); });
  const { url } = await app.listen(0);
  const api = (name: string, init?: RequestInit) => fetch(url + '/api/v2/' + name, init);
  const mobile = 'capacitor://localhost';
  const origin = { Origin: mobile };
  const cookieLogin = await api('auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }) });
  assert.equal(cookieLogin.status, 200);
  assert.equal((await cookieLogin.json()).sessionToken, undefined);
  const cookie = cookieLogin.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/i);
  assert.equal((await api('auth/magic-code', {
    method: 'POST', headers: { Origin: mobile, Cookie: cookie.split(';')[0], 'Content-Type': 'application/json' },
    body: '{}'
  })).status, 403, 'Capacitor CORS must not whitelist Cookie CSRF');
  assert.equal((await api('mobile/status', {
    headers: { Authorization: 'Bearer ' + integrationToken }
  })).status, 200);
  const login = await api('auth/login', { method: 'POST',
    headers: { ...origin, 'Content-Type': 'application/json', 'X-DuolaWork-Client': 'mobile-app' },
    body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('access-control-allow-origin'), mobile);
  assert.equal(login.headers.has('set-cookie'), false);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  const { session, sessionToken } = await login.json();
  assert.ok(sessionToken);
  const headers = { ...origin, Authorization: 'Bearer ' + sessionToken };
  app.db.sqlite.prepare('UPDATE v2_auth_sessions SET expires_at=?, last_seen_at=? WHERE id=?')
    .run(new Date(Date.now() + 60_000).toISOString(), new Date(0).toISOString(), session.id);
  const status = await api('auth/status', { headers });
  assert.deepEqual(await status.json(), { authRequired: true, authenticated: true, hasPassword: true, sessionId: session.id });
  const refreshed = app.auth.listSessions().find(row => row.id === session.id)!;
  assert.ok(Date.parse(refreshed.expiresAt) > Date.now() + 29 * 86400_000);
  assert.ok(Date.now() - Date.parse(refreshed.lastSeenAt) < 10_000);

  const stream = await api('events', { headers, signal: AbortSignal.timeout(4000) });
  const reader = stream.body!.getReader();
  const dec = new TextDecoder();
  const first = await reader.read();
  assert.match(dec.decode(first.value), /"type":"connected"/);
  assert.equal((await api('auth/sessions/' + session.id, { method: 'DELETE', headers })).status, 200);
  let terminal = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    terminal += dec.decode(value, { stream: true });
  }
  assert.match(terminal, /"type":"auth.revoked"/);
  const rejected = await api('mobile/status', { headers });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('access-control-allow-origin'), mobile);

  const { code } = app.auth.createMagicCode('login');
  const codeRequest = () => api('auth/magic-login', { method: 'POST', headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tokenAuth: true, code }) });
  const redeemed = await codeRequest();
  const { sessionToken: otpToken } = await redeemed.json();
  assert.ok(otpToken);
  assert.equal((await codeRequest()).status, 401);
  const otp = { Authorization: 'Bearer ' + otpToken, Origin: 'https://localhost' };
  const otpStream = await api('events', { headers: otp, signal: AbortSignal.timeout(4000) });
  const otpReader = otpStream.body!.getReader();
  await otpReader.read();
  assert.equal((await api('auth/logout', { method: 'POST', headers: otp })).status, 200);
  assert.match(new TextDecoder().decode((await otpReader.read()).value), /auth.revoked/);
  assert.equal((await otpReader.read()).done, true);
  assert.equal((await api('mobile/status', { headers: otp })).status, 401);

  const permitted = ['https://localhost', 'http://localhost', mobile, 'http://localhost:5173'];
  for (const Origin of permitted) {
    const result = await api('events', { method: 'OPTIONS',
      headers: { Origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,last-event-id' } });
    assert.equal(result.status, 204);
    assert.equal(result.headers.get('access-control-allow-origin'), Origin);
    assert.equal(result.headers.get('access-control-allow-credentials'), 'false');
    assert.match(result.headers.get('access-control-allow-headers')!, /Authorization, Last-Event-ID, X-DuolaWork-Client/);
    assert.match(result.headers.get('vary')!, /Origin/);
  }
  for (const Origin of ['https://other.example.com', 'https://localhost.example.com', 'null', 'https://localhost:9999']) {
    const result = await api('mobile/status', { method: 'OPTIONS', headers: { Origin } });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get('access-control-allow-origin'), null);
  }
  const rejectedOrigin = await api('auth/login', { method: 'POST',
    headers: { Origin: 'https://other.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ tokenAuth: true, password }) });
  assert.equal(rejectedOrigin.status, 403);
  assert.equal(rejectedOrigin.headers.has('access-control-allow-origin'), false);
});
