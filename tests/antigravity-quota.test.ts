import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { AcpStdioDriver, isAgyQuotaSupported, parseAgyUsageQuotaOutput } from '../src/server/drivers/acp-driver.js';
import { quotaSnapshot } from '../src/server/drivers/agy-quota.js';
import { RemoteNodeDriver } from '../src/server/drivers/remote-node-driver.js';
import type { ExecutionNodeHub } from '../src/server/node-hub.js';
import type { MemberQuotaSnapshot, MemberRecord } from '../src/shared/types.js';
import { quotaResetCountdown } from '../src/web/AntigravityQuota.js';

const gemini = { name: 'Gemini Models', buckets: [
  { id: 'five', name: '5 Hours Remaining', window: '5h', remaining_fraction: 0.67, reset_time: '2026-12-04T10:00:09Z' },
  { id: 'week', name: 'Weekly Remaining', window: 'weekly', remaining_fraction: 0.39 }
] };
const command = (name: string, data: object) => JSON.stringify({ status: 'SUCCESS', command: { name, data }, num_turns: 0, usage: { total_tokens: 0 } });
const soleUsage = command('usage', { groups: [gemini] });

function member(overrides: Partial<MemberRecord> = {}): MemberRecord {
  return {
    id: 'agy-fixture', name: 'Gemini Test', platformId: 'antigravity', driverKind: 'acp-stdio', location: 'local',
    config: { command: '/usr/local/bin/agy' }, capabilities: {
      maxConcurrentRuns: 1, supportsCancel: true, supportsSessionResume: true, supportsIsolatedSessions: true
    }, status: 'ready', statusMessage: '', createdAt: '', updatedAt: '', ...overrides
  };
}

test('Parses genuine quota buckets, independent credits, auth problems and accounts without buckets', () => {
  const snapshot = parseAgyUsageQuotaOutput(soleUsage, '', { memberId: 'x', fetchedAt: '2026-12-04T00:00:00Z' });
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.memberId, 'x');
  assert.deepEqual(snapshot.groups[0].buckets.map(b => b.remainingFraction), [0.67, 0.39]);
  assert.equal(snapshot.groups[0].buckets[0].resetTime, '2026-12-04T10:00:09.000Z');
  assert.equal(snapshot.remainingCredits, null);
  const quota = parseAgyUsageQuotaOutput(command('usage', { groups: [gemini, {
    name: 'Claude and GPT models',
    buckets: [
      { id: 'amount', name: 'Bonus', remaining_amount: 0, reset_time: '1970-01-01T00:00:00Z' },
      { id: 'large', remaining_amount: 123 },
      { id: 'bad', remaining_fraction: 2 }
    ]
  }] }), command('credits', { remaining_credits: 25, upgrade_uri: 'https://example.test/credits' }));
  assert.equal(quota.groups.length, 2);
  assert.deepEqual(quota.groups[1].buckets.map(b => [b.remainingAmount, b.remainingFraction]), [[0, null], [123, null]]);
  assert.equal(quota.groups[1].buckets[0].resetTime, null);
  assert.equal(quota.remainingCredits, 25);
  assert.equal(quota.upgradeUri, 'https://example.test/credits');
  assert.equal(parseAgyUsageQuotaOutput('', '', { usageError: 'Keychain unavailable' }).status, 'auth_required');
  assert.equal(parseAgyUsageQuotaOutput('{"status":"AUTH_REQUIRED"}').status, 'auth_required');
  assert.equal(parseAgyUsageQuotaOutput(command('usage', { groups: [] })).status, 'unsupported');
  assert.equal(parseAgyUsageQuotaOutput('Quota is not available for API key authentication.').status, 'unsupported');
  assert.equal(parseAgyUsageQuotaOutput('unreadable error').status, 'unavailable');
  assert.equal(parseAgyUsageQuotaOutput(soleUsage, command('credits', { remaining_credits: 0, upgrade_uri: 'javascript:alert(1)' })).upgradeUri, null);
  assert.equal(quotaResetCountdown('2026-12-08T02:00:00Z', 'zh', Date.parse('2026-12-04T00:00:00Z')), '4天2小时后重置');
});

test('Only an Antigravity ACP member can request quota', () => {
  assert.equal(isAgyQuotaSupported(member()), true);
  assert.equal(isAgyQuotaSupported(member({ driverKind: 'remote-node', config: { localDriverKind: 'acp-stdio', command: 'agy' } })), true);
  for (const driverKind of ['codex-app-server', 'claude-cli', 'remote-bridge', 'webhook-bot', 'mock'] as const) {
    assert.equal(isAgyQuotaSupported(member({ driverKind })), false);
  }
  assert.equal(isAgyQuotaSupported(member({ config: { command: '/usr/bin/gemini' } })), false);
  const ssh = { command: '/usr/bin/ssh', args: ['-T', 'profile@127.0.0.1'] };
  assert.equal(isAgyQuotaSupported(member({ config: ssh })), false);
  const selected = { ...ssh, agyQuotaTransport: 'ssh-forced-command' };
  assert.equal(isAgyQuotaSupported(member({ config: selected })), true);
  assert.equal(isAgyQuotaSupported(member({ config: selected, platformId: 'custom' })), false);
  assert.equal(isAgyQuotaSupported(member({ driverKind: 'remote-node', config: { localDriverKind: 'claude-cli', command: 'agy' } })), false);
  assert.equal(isAgyQuotaSupported(member({ name: 'ClaudeVPS' })), false);
});

test('Registry collapses simultaneous reads, expires at three minutes and invalidates after profile changes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-quota-cache-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root,'db'), autoImportAgentHub: false, agentHubDir: root });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    let calls = 0;
    let nextStatus: MemberQuotaSnapshot['status'] = 'ok';
    let release!: () => void;
    const initial = new Promise<void>(resolve => { release = resolve; });
    const driver = new AcpStdioDriver();
    driver.getQuota = async (target: MemberRecord): Promise<MemberQuotaSnapshot> => {
      if (++calls === 1) await initial;
      return quotaSnapshot(target.id, nextStatus);
    };
    app.registry.register(driver);
    const target = member();
    const first = app.registry.memberQuota(target);
    const second = app.registry.memberQuota(target, { force: true });
    await Promise.resolve();
    assert.equal(calls, 1);
    release();
    assert.equal(await first, await second);
    now += 179_999;
    await app.registry.memberQuota(target);
    assert.equal(calls, 1);
    now++;
    await app.registry.memberQuota(target);
    assert.equal(calls, 2);
    await app.registry.memberQuota(target, { force: true });
    assert.equal(calls, 3);
    app.registry.invalidateMemberQuota(target.id);
    nextStatus = 'unavailable';
    assert.equal((await app.registry.memberQuota(target))?.status, 'unavailable');
    nextStatus = 'ok';
    assert.equal((await app.registry.memberQuota(target))?.status, 'ok');
    assert.equal(calls, 5);
    await app.registry.memberQuota({ ...target, config: { ...target.config, args: ['--app-data-dir=/other'] } });
    assert.equal(calls, 6);
  } finally {
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('Remote-node quota runs a configured agy through the real node RPC and tolerates missing credits', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-quota-node-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root,'db'), autoImportAgentHub: false, agentHubDir: root });
  const agy = path.join(root, 'agy');
  const log = path.join(root, 'args.jsonl');
  await fs.writeFile(agy, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args, stdin:fs.fstatSync(0).isCharacterDevice()})+'\\n');
if (args.includes('/credits')) setTimeout(()=>{},10000);
else process.stdout.write(${JSON.stringify(soleUsage)});
`, { mode: 0o700 });
  const args = ['acp', '--app-data-dir=/fixture', '--gemini-dir', '/second location', '--cli_dir_name=profile', '--sandbox'];
  let node: DuolaWorkNodeRunner | undefined;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const { nodeToken } = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode().code });
    node = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken, kind: 'cloud', name: 'Quota fixture',
      members: [{ id:'quota-node',name:'Quota Node',platformId:'antigravity',localDriverKind:'acp-stdio',config:{command:agy,args} }] });
    await node.start();
    app.db.upsertMember(member({ id:'excluded',name:'Other CLI',config:{command:'/usr/bin/gemini'} }));
    const started = Date.now();
    const list = await fetch(url + '/api/v2/members/quotas').then(r => r.json());
    assert.equal(list.quotas['quota-node'].status, 'ok');
    assert.equal(list.quotas['quota-node'].remainingCredits, null);
    assert.equal(list.quotas.excluded, undefined);
    assert.ok(Date.now() - started < 5000, 'slow credits must not block quota');
    const frames = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(new Set(frames.map(f => f.args.at(-5))), new Set(['/usage','/credits']));
    for (const { args: received, stdin } of frames) {
      assert.equal(stdin, true);
      assert.deepEqual(received.slice(0,4), ['--app-data-dir=/fixture','--gemini-dir','/second location','--cli_dir_name=profile']);
      assert.ok(!received.includes('--sandbox'));
    }
    const excluded = await fetch(url + '/api/v2/members/excluded/quota').then(r => r.json());
    assert.equal(excluded.quota, null);
    await node.close();
    node = undefined;
    const entry = app.db.getMember('quota-node')!;
    const cutoff = Date.now() + 2000;
    while (app.nodeHub.isNodeOnline(entry.nodeId) && Date.now() < cutoff) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await app.registry.memberQuota(entry))?.message, 'node_offline');
  } finally {
    await node?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('Old nodes and timed-out remote quota requests degrade instead of throwing', async () => {
  const driver = new RemoteNodeDriver();
  const target = member({ driverKind: 'remote-node', nodeId: 'node' });
  for (const [error, reason] of [['NODE_QUOTA_UNSUPPORTED', 'node_update_required'], ['节点响应超时 (member.quota)', undefined]] as const) {
    driver.bindNodeHub({ getMemberQuota: async () => { throw new Error(error); } } as unknown as ExecutionNodeHub);
    const quota = await driver.getQuota(target);
    assert.equal(quota?.status, 'unavailable');
    assert.equal(quota?.message, reason);
  }
});

test('A configured SSH member reads its own Antigravity quota through the node and fixed command', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-quota-ssh-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), autoImportAgentHub: false, agentHubDir: root });
  const ssh = path.join(root, 'ssh');
  const agy = path.join(root, 'agy');
  const wrapper = path.resolve('scripts/agy-ssh-command.sh');
  await fs.writeFile(agy, `#!${process.execPath}
const args = process.argv.slice(2);
if (process.cwd() !== ${JSON.stringify(await fs.realpath(root))} || args[0] !== '--app-data-dir=/isolated') process.exit(1);
if (args.includes('/usage')) process.stdout.write(${JSON.stringify(soleUsage)});
else if (args.includes('/credits')) process.stdout.write(${JSON.stringify(command('credits', { remaining_credits: 17 }))});
else if (args.slice(1).join(' ') !== 'acp --include-default-customizations=false') process.exit(2);
`, { mode: 0o700 });
  await fs.writeFile(ssh, `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const [batchFlag, batch, timeoutFlag, timeout, tty, host, command] = process.argv.slice(2);
if (batchFlag !== '-o' || batch !== 'BatchMode=yes' || timeoutFlag !== '-o' ||
    timeout !== 'ConnectTimeout=5' || tty !== '-T' || host !== 'profile@127.0.0.1') process.exit(1);
const result = spawnSync('bash', ${JSON.stringify([wrapper, root, agy, '--app-data-dir=/isolated', '--', 'acp', '--include-default-customizations=false'])},
  { env: { ...process.env, SSH_ORIGINAL_COMMAND: command }, stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  let node: DuolaWorkNodeRunner | undefined;
  try {
    const config = { command: ssh, args: ['-T', 'profile@127.0.0.1'], agyQuotaTransport: 'ssh-forced-command' };
    const { url } = await app.listen(0, '127.0.0.1');
    const { nodeToken } = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode().code });
    node = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken, kind: 'cloud', name: 'Isolated quota fixture',
      members: [{ id: 'quota-ssh', name: 'Isolated Agent', platformId: 'antigravity', localDriverKind: 'acp-stdio', config }] });
    await node.start();
    const { quota } = await fetch(url + '/api/v2/members/quota-ssh/quota').then(r => r.json());
    assert.equal(quota.status, 'ok');
    assert.equal(quota.memberId, 'quota-ssh');
    assert.equal(quota.groups[0].buckets[1].remainingFraction, 0.39);
    assert.equal(quota.remainingCredits, 17);
    const { spawnSync } = await import('node:child_process');
    const args = [wrapper, root, agy, '--app-data-dir=/isolated', '--', 'acp', '--include-default-customizations=false'];
    assert.equal(spawnSync('bash', args, { env: { ...process.env, SSH_ORIGINAL_COMMAND: '' } }).status, 0);
    assert.equal(spawnSync('bash', args, { env: { ...process.env, SSH_ORIGINAL_COMMAND: 'unexpected' } }).status, 126);
  } finally {
    await node?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});
