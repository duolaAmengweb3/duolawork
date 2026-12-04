import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { parseCodexRateLimitsQuota } from '../src/server/drivers/codex-driver.js';
import { RemoteNodeDriver } from '../src/server/drivers/remote-node-driver.js';
import type { ExecutionNodeHub } from '../src/server/node-hub.js';
import { isCodexQuotaSupported, isMemberQuotaSupported, type MemberRecord } from '../src/shared/types.js';

const reset = Date.parse('2026-12-08T12:00:00Z');
const mainLimit = {
  limitId: 'codex',
  primary: { usedPercent: 65, windowDurationMins: 10080, resetsAt: reset / 1000 },
  secondary: { usedPercent: 12, windowDurationMins: 300, resetsAt: reset },
  credits: { hasCredits: true, unlimited: false, balance: '12345.678900' }
};

test('Codex rate limits normalize remaining percentages, reset timestamps, extra groups and credits', () => {
  const quota = parseCodexRateLimitsQuota({
    rateLimits: mainLimit,
    rateLimitsByLimitId: {
      extra: {
        limitId: 'extra', limitName: 'Extra', primary: { usedPercent: 105, windowDurationMins: 2880, resetsAt: 0 },
        secondary: { usedPercent: -5, windowDurationMins: 900, resetsAt: -1 }
      },
      codex: mainLimit,
      duplicate: { ...mainLimit, limitName: 'Duplicate' },
      custom: { primary: { usedPercent: 50, windowDurationMins: 75, resetsAt: 1e30 } },
      invalid: { primary: { usedPercent: '20' } }
    }
  }, { memberId: 'codex-test', fetchedAt: '2026-12-04T00:00:00Z' });
  assert.equal(quota.status, 'ok');
  assert.equal(quota.provider, 'codex');
  assert.equal(quota.memberId, 'codex-test');
  assert.equal(quota.fetchedAt, '2026-12-04T00:00:00Z');
  assert.deepEqual(quota.groups.map(group => group.name), ['Codex', 'Extra', 'custom']);
  const date = '2026-12-08T12:00:00.000Z';
  assert.deepEqual(quota.groups.flatMap(group => group.buckets.map(bucket =>
    [bucket.window, bucket.remainingFraction, bucket.resetTime])),
    [['weekly', 0.35, date], ['5h', 0.88, date], ['2d', 0, null], ['15h', 1, null], ['75m', 0.5, null]]);
  assert.equal(quota.remainingCredits, 12345.6789);

  for (const [balance, unlimited, expected] of [['0', false, 0], ['2', true, null], ['', false, null], ['-1', false, null]] as const) {
    const snapshot = parseCodexRateLimitsQuota({ rateLimits: { ...mainLimit,
      credits: { hasCredits: true, balance, unlimited }
    } });
    assert.equal(snapshot.remainingCredits, expected);
  }
});

test('Codex quota distinguishes authentication, API key mode and temporary failures', () => {
  assert.equal(parseCodexRateLimitsQuota(null, { error: 'HTTP 401 Unauthorized' }).status, 'auth_required');
  assert.equal(parseCodexRateLimitsQuota(null, { accountType: 'apiKey' }).status, 'unsupported');
  assert.equal(parseCodexRateLimitsQuota(null, { error: 'Not available with API key authentication' }).status, 'unsupported');
  assert.equal(parseCodexRateLimitsQuota({ rateLimits: { primary: null, secondary: null } }).status, 'unsupported');
  assert.equal(parseCodexRateLimitsQuota(null, { error: 'RPC timed out' }).status, 'unavailable');
  assert.equal(parseCodexRateLimitsQuota(null).status, 'unavailable');
});

test('Only eligible Codex members use the Codex quota driver', async () => {
  const local = { id: 'local', name: 'Codex', platformId: 'codex', driverKind: 'codex-app-server', config: {} } as MemberRecord;
  const remote: MemberRecord = { ...local, driverKind: 'remote-node', nodeId: 'node', config: { localDriverKind: 'codex-app-server' } };
  assert.equal(isCodexQuotaSupported(local), true);
  assert.equal(isMemberQuotaSupported(remote), true);
  assert.equal(isCodexQuotaSupported({ ...remote, config: {} }), false);
  assert.equal(isMemberQuotaSupported({ ...remote, platformId: 'claude', name: 'ClaudeVPS' }), false);
  assert.equal(isMemberQuotaSupported({ ...local, driverKind: 'remote-bridge' }), false);
  const driver = new RemoteNodeDriver();
  driver.bindNodeHub({ getMemberQuota: async () => null } as unknown as ExecutionNodeHub);
  const quota = await driver.getQuota(remote);
  assert.equal(quota?.provider, 'codex');
  assert.equal(quota?.message, 'node_update_required');
});

test('Codex quota uses only account RPCs on the configured execution node and shuts down the CLI', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-codex-quota-node-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), autoImportAgentHub: false, agentHubDir: root });
  const binary = path.join(root, 'codex');
  const log = path.join(root, 'rpc.jsonl');
  await fs.writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const results = {
  initialize: {},
  'account/read': { account: { type: 'chatgpt' } },
  'account/rateLimits/read': { rateLimits: ${JSON.stringify(mainLimit)} }
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ ...frame, pid: process.pid }) + '\\n');
  if (frame.id) {
    const result = results[frame.method];
    if (!result) process.exit(1);
    console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
  }
});
`, { mode: 0o700 });
  let node: DuolaWorkNodeRunner | undefined;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const { nodeToken } = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode().code });
    node = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken, kind: 'cloud', name: 'Codex quota fixture',
      members: [{ id: 'codex-node', name: 'Codex node', platformId: 'codex', localDriverKind: 'codex-app-server',
        config: { command: binary } }] });
    await node.start();
    const { quotas } = await fetch(url + '/api/v2/members/quotas').then(response => response.json());
    const { quota } = await fetch(url + '/api/v2/members/codex-node/quota').then(response => response.json());
    assert.deepEqual(quota, quotas['codex-node']);
    assert.equal(quota.provider, 'codex');
    assert.equal(quota.groups[0].buckets[0].remainingFraction, 0.35);
    const frames = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(frames.map(frame => frame.method), ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
    assert.deepEqual(frames.at(-1).params, {});
    assert.throws(() => process.kill(frames[0].pid, 0), { code: 'ESRCH' });
    assert.equal(app.db.sqlite.prepare('SELECT count(*) AS count FROM v2_dispatch_attempts').get()?.count, 0);
  } finally {
    await node?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});
