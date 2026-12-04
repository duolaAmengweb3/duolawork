import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DuolaWorkDatabase } from '../src/server/db.js';
import { AcpStdioDriver } from '../src/server/drivers/acp-driver.js';
import { CodexAppServerDriver } from '../src/server/drivers/codex-driver.js';
import { WebhookBotDriver } from '../src/server/drivers/webhook-bot-driver.js';
import { desktopTunnelConfig } from '../src/server/desktop-node-tunnels.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import type { DispatchAttemptRecord, MemberRecord } from '../src/shared/types.js';
import type { EnsuredSession, TurnStreamEvent } from '../src/server/drivers/types.js';

const fakeRpc = String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
let usage = 0;
let pending;
const write = message => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message}) + '\n');
const notify = (method,params) => write({method,params});
fs.appendFileSync('launches', process.pid+'\n');
for await (const line of readline.createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (method === 'session/cancel') {
    fs.writeFileSync('cancelled','yes');
    if (pending) write({id:pending,result:{stopReason:'cancelled'}});
  }
  if (id === undefined) continue;
  const ok = result => write({id,result});
  switch(method) {
    case 'initialize': ok({agentCapabilities:{loadSession:true}}); break;
    case 'thread/start': case 'thread/resume': ok({thread:{id:'session'}}); break;
    case 'turn/start': {
      const turnId = 'turn-'+id;
      ok({turn:{id:turnId}});
      usage += 50;
      notify('thread/tokenUsage/updated',{threadId:'session',turnId,tokenUsage:{
        total:{inputTokens:usage},last:{inputTokens:50}
      }});
      if (params.input[0].text !== 'empty') {
        notify('item/agentMessage/delta',{threadId:'session',turnId,delta:'done'});
      }
      notify('turn/completed',{threadId:'session',turn:{id:turnId,status:'completed'}});
      break;
    }
    case 'session/new': case 'session/resume':
      if (params.mcpServers.length) write({id,error:{code:-32602,message:'MCP not supported'}});
      else ok({sessionId:'session'});
      break;
    case 'session/prompt':
      if (params.prompt[0].text === 'cancel') { pending = id; break; }
      if (params.prompt[0].text !== 'empty') {
        notify('session/update',{sessionId:'session',update:{sessionUpdate:'agent_message_chunk',
          content:{type:'text',text:'done'}}});
      }
      ok({stopReason:'end_turn'});
      break;
  }
}
`;

function fixtureMember(driverKind: MemberRecord['driverKind'], config: Record<string, unknown> = {}): MemberRecord {
  return {
    id: 'fixture', name: 'fixture', platformId: 'fixture', driverKind, location: 'local',
    status: 'ready', statusMessage: '', config,
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    createdAt: '', updatedAt: ''
  };
}

for (const kind of ['acp-stdio', 'codex-app-server'] as const) {
  test(`${kind} reuses one child, rejects empty replies and cleans up native processes`, async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-driver-'));
    const script = path.join(cwd, 'fake.mjs');
    await fs.writeFile(script, '#!' + process.execPath + '\n' + fakeRpc, { mode: 0o700 });
    const driver = kind === 'acp-stdio' ? new AcpStdioDriver() : new CodexAppServerDriver();
    const member = fixtureMember(kind, { command: script });
    const binding = { member, cwd, scopeKey: 'fixture',
      mcpServers: kind === 'acp-stdio' ? [{ name: 'fixture', url: 'http://127.0.0.1:7777' }] : [] };
    try {
      let nativeSessionId: string | null = null;
      const events: TurnStreamEvent[] = [];
      for (let turn = 0; turn < 2; turn++) {
        const ensured: EnsuredSession = await driver.ensureSession({ ...binding, existingNativeSessionId: nativeSessionId });
        nativeSessionId = ensured.nativeSessionId;
        const result = await driver.runTurn({ ...binding, nativeSessionId: ensured.nativeSessionId, attemptId: 'fixture-'+turn, prompt: 'go' },
          event => events.push(event));
        assert.equal(result.text, 'done');
        if (kind === 'codex-app-server') assert.equal(result.providerUsage.inputTokens, 50);
      }
      if (driver instanceof AcpStdioDriver) {
        assert.equal(events.filter(event => event.toolId === 'acp-mcp-degraded').length, 2);
      }
      const child = Number((await fs.readFile(path.join(cwd, 'launches'), 'utf8')).trim());
      assert.ok(Number.isInteger(child) && child > 0);
      await assert.rejects(driver.runTurn({ ...binding, nativeSessionId: nativeSessionId!, attemptId: 'empty', prompt: 'empty' }),
        /没有返回正文/);
      assert.throws(() => process.kill(child, 0), /ESRCH/);
      if (driver instanceof AcpStdioDriver) {
        const fresh = await driver.ensureSession(binding);
        let started!: () => void;
        const live = new Promise<void>(resolve => { started = resolve; });
        const run = assert.rejects(driver.runTurn({ ...binding, nativeSessionId: fresh.nativeSessionId,
          attemptId: 'cancel', prompt: 'cancel' }, event => { if (event.kind === 'started') started(); }), /已取消/);
        await live;
        assert.equal(await driver.abortTurn(member, { id: 'cancel' } as DispatchAttemptRecord), true);
        await run;
        assert.equal(await fs.readFile(path.join(cwd, 'cancelled'), 'utf8'), 'yes');
      }
    } finally {
      await driver.close();
      await fs.rm(cwd, { force: true, recursive: true });
    }
  });
}

test('Webhook callback is signed and reconciled exactly once after a process restart', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-webhook-'));
  const dbPath = path.join(root, 'test.sqlite');
  const member = fixtureMember('webhook-bot');
  let first = new DuolaWorkDatabase(dbPath);
  try {
    const webhook = new WebhookBotDriver(first);
    let token = '';
    member.config.localSimulator = (input: { callbackToken: string }) => { token = input.callbackToken; };
    const attempt = { id: 'webhook-test', nativeSessionId: 'fixed-bot:fixture' } as DispatchAttemptRecord;
    const pending = assert.rejects(webhook.runTurn({ member, cwd: root, scopeKey: 'webhook', attemptId: attempt.id,
      nativeSessionId: attempt.nativeSessionId!, prompt: 'hello' }), /SHUTDOWN/);
    assert.ok(token);
    await webhook.close();
    await pending;
    first.sqlite.close();
    first = new DuolaWorkDatabase(dbPath);
    const reopened = new WebhookBotDriver(first);
    assert.equal((await reopened.reconcileAttempt(member, attempt)).state, 'still_running');
    assert.throws(() => reopened.receiveCallback({ attemptId: attempt.id, callbackToken: 'invalid', text: 'forged' }), /签名/);
    assert.equal(reopened.receiveCallback({ attemptId: attempt.id, callbackToken: token, text: 'actual' }).status, 'accepted');
    assert.equal(reopened.receiveCallback({ attemptId: attempt.id, callbackToken: token, text: 'duplicate' }).status,
      'duplicate_noop');
    assert.throws(() => reopened.receiveCallback({ attemptId: attempt.id, callbackToken: 'invalid', text: 'forged' }), /签名/);
    assert.equal((await reopened.reconcileAttempt(member, attempt)).text, 'actual');
  } finally {
    if (first.sqlite.isOpen) first.sqlite.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('Desktop SSH accepts only a host alias and an unprivileged reverse port', () => {
  assert.deepEqual(desktopTunnelConfig('gemini-vps', 18780), { host: 'gemini-vps', remotePort: 18780 });
  for (const host of ['-oProxyCommand=foo', 'example invalid', 'host;evil', 'user@host']) {
    assert.throws(() => desktopTunnelConfig(host, 18780));
  }
  assert.throws(() => desktopTunnelConfig('gemini-vps', 80));
});

test('A paired execution node retains the Gemini member and chats across legacy imports', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-gemini-cutover-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'test.sqlite'), autoImportAgentHub: false, agentHubDir: root });
  const memberId = 'member_ccdf940ba6d3426da01b9f65048909e2';
  let runner: DuolaWorkNodeRunner | undefined;
  try {
    app.db.upsertMember({ ...fixtureMember('remote-bridge'), id: memberId, name: 'Gemini2VPS' });
    const thread = app.threads.createThread({ title: 'original chat', activeOwnerMemberId: memberId });
    app.db.sqlite.prepare(`
      INSERT INTO v2_handoff_cursors (thread_id,member_id,native_session_id,last_seen_seq,context_epoch,updated_at)
      VALUES (?,?,'legacy-session',2,'v1',?)
    `).run(thread.id, memberId, new Date().toISOString());
    const { url } = await app.listen(0, '127.0.0.1');
    const paired = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode({ kind: 'cloud' }).code });
    runner = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken: paired.nodeToken, name: 'test executor',
      kind: 'cloud', members: [{ id: memberId, name: 'Gemini2VPS', platformId: 'antigravity', localDriverKind: 'mock' }] });
    await runner.start();
    app.db.importExistingAgentHubReadOnly(root);
    assert.equal(app.db.getMember(memberId)?.driverKind, 'remote-node');
    assert.equal(app.db.getMember(memberId)?.nodeId, paired.node.id);
    assert.equal(app.threads.getThread(thread.id)?.activeOwnerMemberId, memberId);
    assert.equal(app.db.sqlite.prepare('SELECT * FROM v2_handoff_cursors WHERE member_id=?').get(memberId), undefined);
  } finally {
    await runner?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});
