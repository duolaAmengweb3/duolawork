import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DuolaWorkDatabase } from '../src/server/db.js';
import { AcpStdioDriver, parseAcpUsage } from '../src/server/drivers/acp-driver.js';
import { CodexAppServerDriver } from '../src/server/drivers/codex-driver.js';
import { WebhookBotDriver } from '../src/server/drivers/webhook-bot-driver.js';
import { desktopTunnelConfig } from '../src/server/desktop-node-tunnels.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { readLegacyAgyHooks } from '../src/node-runner/legacy-hooks.js';
import { ScopedTurnMcp } from '../src/server/drivers/scoped-turn-mcp.js';
import { SPACE_AND_DUOLABASE_TOOLS } from '../src/server/drivers/types.js';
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
      if (process.argv.includes('--accept-mcp')) {
        const mcp = params.mcpServers[0];
        fs.appendFileSync('session-rpcs', JSON.stringify({ method, url: mcp?.url }) + '\n');
        ok({sessionId:'session'});
      } else if (params.mcpServers.length) write({id,error:{code:-32602,message:'MCP not supported'}});
      else ok({sessionId:'session'});
      break;
    case 'session/prompt':
      if (process.argv.includes('--accept-mcp')) fs.appendFileSync('prompts', JSON.stringify(params.prompt[0].text)+'\n');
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

test('An idle node runner stays alive and reconnects when the desktop tunnel drops', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-node-reconnect-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const config = path.join(root, 'node.json');
  await fs.writeFile(config, JSON.stringify({
    serverUrl: 'http://127.0.0.1:' + address.port,
    nodeToken: 'test-node', name: 'reconnect fixture', kind: 'cloud', members: []
  }));
  let connections = 0;
  const reconnected = new Promise<string>(resolve => {
    server.on('connection', socket => {
      socket.once('message', raw => {
        connections++;
        socket.send(JSON.stringify({ type: 'node.welcome' }), () => {
          if (connections === 1) socket.close();
          else resolve(JSON.parse(String(raw)).type);
        });
      });
    });
  });
  const runner = fileURLToPath(new URL('../src/node-runner/index.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', runner, '--config', config], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    const outcome = await Promise.race([
      reconnected, exited.then(([code]) => 'exit ' + code), delay(6000, 'timeout', { ref: false })
    ]);
    assert.equal(outcome, 'node.hello');
    assert.equal(connections, 2);
  } finally {
    child.kill();
    await exited;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('A remote ACP session reuses its MCP endpoint and emits only changed prompt context', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-warm-acp-'));
  const program = path.join(root, 'agy-fixture.mjs');
  await fs.writeFile(program, '#!' + process.execPath + '\n' + fakeRpc, { mode: 0o700 });
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'test.sqlite'), autoImportAgentHub: false, agentHubDir: root });
  let runner: DuolaWorkNodeRunner | undefined;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const { nodeToken } = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode().code });
    const id = 'member_acp_with_long_fixture_identifier';
    runner = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken, name: 'test executor', kind: 'local',
      members: [{ id, name: 'Fixture Gemini', platformId: 'antigravity', localDriverKind: 'acp-stdio',
        config: { command: program, args: ['--accept-mcp'] } }] });
    await runner.start();
    const thread = app.threads.createThread({ title: 'original chat', activeOwnerMemberId: id, workspacePath: root });
    app.workmates.create(thread.id, { isDefault: true });
    const send = async (body: string) => {
      const { agentMessage } = await app.threads.sendUserMessage({ threadId: thread.id, body });
      assert.equal(agentMessage.turnStatus, 'completed', agentMessage.body);
    };
    await send('第一轮');
    await send('紧接着第二轮');
    app.space.createDocument({ threadId: thread.id, title: '回归文档.md', content: '新增内容' });
    await send('第三轮');
    await send('第四轮');

    const rows = async (name: string) => (await fs.readFile(path.join(root, name), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    const rpc = await rows('session-rpcs');
    assert.equal(rpc.length, 1);
    assert.equal(rpc[0].method, 'session/new');
    assert.match(rpc[0].url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
    const [first, second, third, fourth] = await rows('prompts');
    const brief = first.match(/<duolawork_v2_protocol[\s\S]+?<\/duolawork_v2_protocol>/)?.[0];
    assert.ok(brief && Buffer.byteLength(brief) <= 1650);
    assert.equal((first.match(/<duolawork_task>/g) ?? []).length, 1);
    assert.doesNotMatch(first, /\[WorkMate\]|activeMessageId|member_acp_with_long_fixture_identifier/);
    assert.equal(second, '紧接着第二轮');
    assert.match(third, /\[协作空间资料\][\s\S]+回归文档\.md/);
    assert.equal(fourth, '第四轮');
  } finally {
    await runner?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('Stable MCP scope authorizes only the live attempt and its filtered tools', async () => {
  const mcp = new ScopedTurnMcp();
  const allowed = SPACE_AND_DUOLABASE_TOOLS.find(t => t.name === 'duolabase:vault_list')!;
  const tools = [allowed, { ...allowed, name: 'duolabase:vault_reveal' }];
  const scope = { memberId: 'm', scopeKey: 'conversation', cwd: '/tmp', tools };
  try {
    const first = (await mcp.prepare({ ...scope, attemptId: 'first' }))!;
    const request = async (connection: typeof first, method: string, name?: string) =>
      (await fetch(connection.url, { method: 'POST', headers: connection.headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name } }) })).json();
    mcp.activate('first', async () => 'first');
    const catalog = await request(first, 'tools/list');
    assert.deepEqual(catalog.result.tools.map((tool: { name: string }) => tool.name), ['duolabase__vault_list']);
    assert.equal((await request(first, 'tools/call', 'duolabase__vault_list')).result.content[0].text, '"first"');
    const overlap = await mcp.prepare({ ...scope, attemptId: 'overlapping' });
    assert.notEqual(overlap?.url, first.url);
    mcp.release('first');
    assert.equal((await request(first, 'tools/call', 'duolabase__vault_list')).result.isError, true);
    const second = (await mcp.prepare({ ...scope, attemptId: 'second' }))!;
    assert.deepEqual(second, first);
    mcp.activate('second', async () => 'second');
    assert.equal((await request(second, 'tools/call', 'duolabase__vault_list')).result.content[0].text, '"second"');
    assert.equal((await request(second, 'tools/call', 'duolabase__vault_reveal')).result.isError, true);
    mcp.release('overlapping');
  } finally {
    mcp.close();
  }
});

test('ACP reconciles read cache, write cache and reasoning without counting an inclusive input twice', () => {
  const receipt = parseAcpUsage({ inputTokens: 26119, cachedReadTokens: 21557, outputTokens: 2582, totalTokens: 50258 });
  assert.deepEqual(receipt, { observable: true, modelRequests: null, inputTokens: 47676,
    cachedInputTokens: 21557, uncachedInputTokens: 26119, outputTokens: 2582, totalTokens: 50258 });
  assert.deepEqual(parseAcpUsage({ inputTokens: 47676, cachedInputTokens: 21557, outputTokens: 2582, totalTokens: 50258 }), receipt);
  assert.deepEqual(parseAcpUsage({ input_tokens: 26119, cache_read_tokens: 21557, output_tokens: 2582 }), receipt);
  const withWrite = parseAcpUsage({ inputTokens: 100, cacheReadTokens: 20, cachedWriteTokens: 10,
    thoughtTokens: 4, outputTokens: 5, totalTokens: 139 });
  assert.deepEqual([withWrite.inputTokens, withWrite.uncachedInputTokens, withWrite.outputTokens], [130, 110, 9]);
});

test('Legacy hook retirement previews and backs up only matching DuolaWork hooks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-hook-retire-'));
  try {
    const file = path.join(root, 'hooks.json');
    const old = { type: 'command', command: "'node' '/home/user/.config/duolawork-runtime/member_x/native-hook.mjs'" };
    const custom = { type: 'command', command: '/home/user/my-custom-hook' };
    const config = { 'duolawork-native-cli': { SessionStart: [old], PreInvocation: [old],
      PreToolUse: [{ matcher: '*', hooks: [old, custom] }], Stop: [old] }, other: { Stop: [custom] } };
    const text = JSON.stringify(config);
    await fs.writeFile(file, text, { mode: 0o600 });
    assert.deepEqual(readLegacyAgyHooks(file), { removed: 4 });
    assert.equal(await fs.readFile(file, 'utf8'), text);
    const result = readLegacyAgyHooks(file, true);
    assert.equal(result.removed, 4);
    assert.equal(await fs.readFile(result.backup!, 'utf8'), text);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {
      'duolawork-native-cli': { PreToolUse: [{ matcher: '*', hooks: [custom] }] }, other: { Stop: [custom] }
    });
    assert.deepEqual(readLegacyAgyHooks(file, true), { removed: 0 });
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});
