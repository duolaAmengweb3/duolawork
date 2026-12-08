import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { RelayClient } from '../src/relay/client.js';
import { RelayServer } from '../src/relay/server.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { parseMobilePairInput } from '../src/shared/mobile-pairing.js';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

test('RelayServer + RelayClient support binary echo, 1ms host takeover, 2.5s grace window, 503 CORS, SSE STREAM_RESET, and WS passthrough', async t => {
  const hostToken = randomBytes(24).toString('hex');
  let sseAborted = false;
  const wsServer = new WebSocketServer({ noServer: true });
  const targetServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/v2/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', source: 'upstream' }));
      return;
    }
    if (u.pathname === '/echo' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Body-Sha256': createHash('sha256').update(body).digest('hex')
        });
        res.end(body);
      });
      return;
    }
    if (u.pathname === '/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      res.write('data: hello\n\n');
      const timer = setInterval(() => {
        if (!res.destroyed) res.write('data: tick\n\n');
      }, 40);
      req.on('close', () => {
        sseAborted = true;
        clearInterval(timer);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  targetServer.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/v2/nodes/ws') {
      wsServer.handleUpgrade(req, socket, head, ws => {
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            ws.send(Buffer.concat([Buffer.from('bin:'), Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)]), {
              binary: true
            });
          } else {
            ws.send(`txt:${data.toString()}`);
          }
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = (targetServer.address() as { port: number }).port;

  const relay = new RelayServer({
    hostToken,
    graceWindowMs: 2_500,
    recentDisconnectWindowMs: 15_000,
    mobileOrigins: ['https://mobile-shell.example.com']
  });
  const { url: relayUrl } = await relay.listen(0, '127.0.0.1');

  const client1 = new RelayClient({ relayUrl, hostToken, targetPort });
  let client2: RelayClient | null = null;
  t.after(async () => {
    client1.stop();
    client2?.stop();
    await relay.close();
    wsServer.close();
    await new Promise<void>(resolve => targetServer.close(() => resolve()));
  });

  // 1. Fresh Relay without any recent host immediately returns 503 workbench_offline + CORS headers (never 401)
  const offlineRes = await fetch(relayUrl + '/api/v2/health', {
    headers: { Origin: 'https://mobile-shell.example.com' }
  });
  assert.equal(offlineRes.status, 503);
  assert.equal(offlineRes.headers.get('access-control-allow-origin'), 'https://mobile-shell.example.com');
  const offlineJson = await offlineRes.json();
  assert.equal(offlineJson.error, 'workbench_offline');

  // 2. Unauthorized host token is rejected with 401
  const badWs = new WebSocket(relayUrl.replace(/^http/, 'ws') + '/_relay/host', {
    headers: { Authorization: 'Bearer wrong-token' }
  });
  const badCode = await new Promise<number>(resolve => {
    badWs.on('error', () => {});
    badWs.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode || 0);
    });
    badWs.on('open', () => resolve(200));
  });
  assert.equal(badCode, 401);

  // 3. Connect client1 and verify 1 MiB binary POST + HTTP GET
  client1.start();
  const waitConnected = async (c: RelayClient) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (c.getState().status === 'connected') return;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('RelayClient did not connect in time');
  };
  await waitConnected(client1);

  const payload = randomBytes(1024 * 1024);
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const echoRes = await fetch(relayUrl + '/echo', { method: 'POST', body: payload });
  assert.equal(echoRes.status, 200);
  assert.equal(echoRes.headers.get('x-body-sha256'), expectedSha);
  const echoedBuf = Buffer.from(await echoRes.arrayBuffer());
  assert.equal(createHash('sha256').update(echoedBuf).digest('hex'), expectedSha);

  // 4. 1ms atomic host takeover by client2 with valid token
  client2 = new RelayClient({ relayUrl, hostToken, targetPort });
  client2.start();
  await waitConnected(client2);
  client1.stop();
  const afterTakeover = await fetch(relayUrl + '/api/v2/health');
  assert.equal(afterTakeover.status, 200);
  assert.equal((await afterTakeover.json()).source, 'upstream');

  // 5. 2.5s grace window absorbs brief host flap without erroring the client request
  client2.stop();
  const statusDown = await fetch(relayUrl + '/_relay/status').then(r => r.json());
  assert.equal(statusDown.hostOnline, false);
  const inflight = fetch(relayUrl + '/api/v2/health');
  await new Promise(r => setTimeout(r, 80));
  client2 = new RelayClient({ relayUrl, hostToken, targetPort });
  client2.start();
  const resumedRes = await inflight;
  assert.equal(resumedRes.status, 200);
  assert.equal((await resumedRes.json()).source, 'upstream');

  // 6. SSE stream & client-abort STREAM_RESET cleanup
  const sseAc = new AbortController();
  const sseRes = await fetch(relayUrl + '/sse', { signal: sseAc.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.match(Buffer.from(firstChunk.value!).toString('utf8'), /data: hello/);
  sseAc.abort();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(sseAborted, true);

  // 7. WebSocket passthrough on /api/v2/nodes/ws
  const clientWs = new WebSocket(relayUrl.replace(/^http/, 'ws') + '/api/v2/nodes/ws');
  await new Promise<void>((resolve, reject) => {
    clientWs.once('open', () => resolve());
    clientWs.once('error', reject);
  });
  const textReply = await new Promise<string>((resolve, reject) => {
    clientWs.once('message', (data, isBinary) => {
      if (isBinary) reject(new Error('Expected text frame'));
      else resolve(data.toString());
    });
    clientWs.send('ping-node');
  });
  assert.equal(textReply, 'txt:ping-node');
  const binReply = await new Promise<Buffer>((resolve, reject) => {
    clientWs.once('message', (data, isBinary) => {
      if (!isBinary) reject(new Error('Expected binary frame'));
      else resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    });
    clientWs.send(Buffer.from([1, 2, 3]), { binary: true });
  });
  assert.deepEqual(binReply, Buffer.from('bin:\x01\x02\x03'));
  clientWs.close();
});

test('DuolaWorkApp dual-listener keeps 127.0.0.1 open while enforcing forceAuth=true, magic login, 403 config guard, SSE revoke, and dual QR on remote', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-dual-listener-'));
  const hostToken = randomBytes(24).toString('hex');
  const relay = new RelayServer({ hostToken });
  const { url: relayUrl } = await relay.listen(0, '127.0.0.1');
  const lanPort = await freePort();

  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db.sqlite'),
    filesDir: path.join(temp, 'files'),
    autoImportAgentHub: false,
    enableRemoteAccess: true,
    remoteAccessConfigPath: path.join(temp, 'relay.json'),
    auth: { required: false }
  });
  t.after(async () => {
    await app.close();
    await relay.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const { url: localUrl } = await app.listen(0, '127.0.0.1');

  // Local desktop listener stays open without auth
  const localBoot = await fetch(localUrl + '/api/v2/bootstrap');
  assert.equal(localBoot.status, 200);

  // Configure LAN, Relay, and publicUrlOverride
  const putRes = await fetch(localUrl + '/api/v2/remote-access', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      lanEnabled: true,
      lanPort,
      relayEnabled: true,
      relayUrl,
      publicUrlOverride: 'https://work.example.com',
      hostToken
    })
  });
  assert.equal(putRes.status, 200);
  const putStatus = await putRes.json();
  assert.ok(putStatus.lanPortActual);
  assert.equal(putStatus.relayUrl, relayUrl);
  assert.ok(typeof putStatus.relayStatusLabel === 'string' && putStatus.relayStatusLabel.length > 0);

  // Wait for RelayClient to connect
  const deadline = Date.now() + 5000;
  let hostOnline = false;
  while (Date.now() < deadline) {
    const st = await fetch(relayUrl + '/_relay/status').then(r => r.json());
    if (st.hostOnline) {
      hostOnline = true;
      break;
    }
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(hostOnline, true);

  // Remote gateways MUST enforce forceAuth=true (401 without session, authRequired: true on health)
  const remoteHealth = await fetch(relayUrl + '/api/v2/health').then(r => r.json());
  assert.equal(remoteHealth.status, 'ok');
  assert.equal(remoteHealth.authRequired, true);
  assert.equal((await fetch(relayUrl + '/api/v2/bootstrap')).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${putStatus.lanPortActual}/api/v2/bootstrap`)).status, 401);

  // Local magic-code embeds both server (publicUrlOverride / relay) and lan target
  const magicRes = await fetch(localUrl + '/api/v2/auth/magic-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceName: 'Phone QA', lan: 'http://192.168.1.50:18782' })
  });
  assert.equal(magicRes.status, 201);
  const magic = await magicRes.json();
  const parsed = parseMobilePairInput(magic.pairUrl);
  assert.equal(parsed.kind, 'pair');
  assert.equal(parsed.address, 'https://work.example.com');
  assert.equal(parsed.lan, 'http://192.168.1.50:18782');

  // Passwordless magic login over remote gateway issues Bearer token
  const loginRes = await fetch(relayUrl + '/api/v2/auth/magic-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: magic.code, deviceName: 'Phone QA', tokenAuth: true })
  });
  assert.equal(loginRes.status, 200);
  const loginData = await loginRes.json();
  assert.ok(loginData.sessionToken);
  assert.ok(loginData.session?.id);

  const remoteAuthed = await fetch(relayUrl + '/api/v2/bootstrap', {
    headers: { Authorization: 'Bearer ' + loginData.sessionToken }
  });
  assert.equal(remoteAuthed.status, 200);

  // Remote client cannot mutate desktop remote-access config (403)
  const remotePut = await fetch(relayUrl + '/api/v2/remote-access', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + loginData.sessionToken
    },
    body: JSON.stringify({ lanEnabled: false })
  });
  assert.equal(remotePut.status, 403);

  // Remote SSE connects cleanly and disconnects immediately with auth.revoked when revoked from local desktop
  const sseRes = await fetch(relayUrl + '/api/v2/events', {
    headers: { Authorization: 'Bearer ' + loginData.sessionToken }
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body!.getReader();
  const dec = new TextDecoder();
  let collected = '';
  const initialRead = await sseReader.read();
  if (initialRead.value) collected += dec.decode(initialRead.value, { stream: true });

  const delRes = await fetch(localUrl + `/api/v2/auth/sessions/${encodeURIComponent(loginData.session.id)}`, {
    method: 'DELETE'
  });
  assert.equal(delRes.status, 200);

  const sseEndDeadline = Date.now() + 3000;
  while (Date.now() < sseEndDeadline) {
    const chunk = await sseReader.read();
    if (chunk.value) collected += dec.decode(chunk.value, { stream: true });
    if (chunk.done) break;
  }
  assert.match(collected, /auth\.revoked/);
  assert.equal((await fetch(relayUrl + '/api/v2/bootstrap', { headers: { Authorization: 'Bearer ' + loginData.sessionToken } })).status, 401);
});

test('DuolaWorkNodeRunner & TaskEngine remap foreign-OS task step/lead scratch cwds to node os.tmpdir()', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-remote-task-cwd-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'db.sqlite'),
    filesDir: path.join(temp, 'files'),
    autoImportAgentHub: false,
    auth: { required: false }
  });
  let runner: DuolaWorkNodeRunner | null = null;
  t.after(async () => {
    runner?.stop();
    await app.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const { url } = await app.listen(0, '127.0.0.1');
  const { code } = app.nodeHub.createPairingCode({ name: 'VPS-Cwd-Node', kind: 'cloud' });
  const paired = app.nodeHub.pairNode({ code, name: 'VPS-Cwd-Node', kind: 'cloud', platform: 'linux' });

  const observedCwds: string[] = [];
  const nodeMock = new MockDriver();
  nodeMock.handlers.set('mem_vps_task', async input => {
    observedCwds.push(input.cwd);
    return { text: 'scheduled step delivered' };
  });
  nodeMock.handlers.set('mem_vps_lead', async input => {
    observedCwds.push(input.cwd);
    return { text: JSON.stringify({ verdict: 'accept', comments: 'ok' }) };
  });

  runner = new DuolaWorkNodeRunner({
    serverUrl: url,
    nodeToken: paired.nodeToken,
    name: 'VPS-Cwd-Node',
    kind: 'cloud',
    outboxPath: path.join(temp, 'outbox.json'),
    mockDriver: nodeMock,
    members: [
      {
        id: 'mem_vps_task',
        name: 'VpsTaskBot',
        platformId: 'gemini',
        localDriverKind: 'mock',
        status: 'ready'
      },
      {
        id: 'mem_vps_lead',
        name: 'VpsLeadBot',
        platformId: 'gemini',
        localDriverKind: 'mock',
        status: 'ready'
      }
    ]
  });
  await runner.start();

  const member = app.db.listMembers().find(m => m.id === 'mem_vps_task')!;
  const leadMember = app.db.listMembers().find(m => m.id === 'mem_vps_lead')!;
  assert.ok(member);
  assert.ok(leadMember);

  // 1. Direct nodeHub turn with foreign OS paths (duolawork-v2-steps and duolawork-v2-leads) gets remapped to os.tmpdir()/duolawork-node-workspaces
  const ens1 = await app.nodeHub.ensureSession(paired.node.id, {
    member,
    scopeKey: 'scope_step_1',
    cwd: '/Users/foreign-mac/.t3/userdata/antigravity-tmp/run-xyz/duolawork-v2-steps/run_1/step_1'
  });
  await app.nodeHub.runTurn(paired.node.id, {
    attemptId: 'att_foreign_step',
    member,
    scopeKey: 'scope_step_1',
    cwd: '/Users/foreign-mac/.t3/userdata/antigravity-tmp/run-xyz/duolawork-v2-steps/run_1/step_1',
    nativeSessionId: ens1.nativeSessionId,
    prompt: 'hello step'
  });
  const ens2 = await app.nodeHub.ensureSession(paired.node.id, {
    member: leadMember,
    scopeKey: 'scope_lead_1',
    cwd: '/Users/foreign-mac/.t3/userdata/antigravity-tmp/run-xyz/duolawork-v2-leads/task_1/run_1'
  });
  await app.nodeHub.runTurn(paired.node.id, {
    attemptId: 'att_foreign_lead',
    member: leadMember,
    scopeKey: 'scope_lead_1',
    cwd: '/Users/foreign-mac/.t3/userdata/antigravity-tmp/run-xyz/duolawork-v2-leads/task_1/run_1',
    nativeSessionId: ens2.nativeSessionId,
    prompt: 'review lead'
  });
  assert.equal(observedCwds.length, 2);
  for (const cwd of observedCwds) {
    assert.ok(cwd.startsWith(path.join(await fs.realpath(os.tmpdir()), 'duolawork-node-workspaces')), `Unexpected cwd: ${cwd}`);
    assert.ok(!cwd.includes('/Users/foreign-mac'), `Foreign host path leaked: ${cwd}`);
  }

  // 2. End-to-end TaskEngine step + lead review dispatch to remote-node member completes and uses duolawork-node-workspaces
  observedCwds.length = 0;
  const thread = app.threads.createThread({ title: '远程定时任务测试', activeOwnerMemberId: member.id });
  const created = app.tasks.createOrUpdateTask({
    sourceThreadId: thread.id,
    requesterMemberId: member.id,
    title: '跨端定时推送验证',
    kind: 'once',
    leadMemberId: leadMember.id,
    spec: {
      goal: '输出交付',
      acceptanceCriteria: '非空正文',
      steps: [
        {
          title: '生成正文',
          assigneeMemberId: member.id,
          brief: '输出正文',
          acceptanceCriteria: '非空'
        }
      ]
    },
    startImmediately: true
  });
  const run = await app.tasks.driveRun(created.initialRun!.id);
  assert.equal(run.status, 'completed');
  assert.equal(observedCwds.length, 2);
  for (const cwd of observedCwds) {
    assert.ok(cwd.startsWith(path.join(await fs.realpath(os.tmpdir()), 'duolawork-node-workspaces')), `TaskEngine cwd not remapped: ${cwd}`);
  }
});
