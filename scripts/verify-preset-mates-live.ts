import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuolaWorkApp } from '../src/server/app.js';
import { ensureWorkspaceProject } from '../src/server/projects.js';

const PROTECTED_FILES = [
  'config.json',
  'vault.enc',
  'vault-key.oscrypt',
  'browser-profiles.json',
  'agent-connections.json',
  'native-coding.json'
];

function snapshotProtectedHashes(agentHubDir: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of PROTECTED_FILES) {
    const p = path.join(agentHubDir, name);
    out[name] = fs.existsSync(p) ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : null;
  }
  return out;
}

async function main() {
  const live = process.argv.includes('--live');
  const agentHubDir = path.join(os.homedir(), '.config', 'agent-hub');
  const beforeHashes = snapshotProtectedHashes(agentHubDir);
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-preset-live-')));
  const tempDupDir = path.join(temp, 'local-dup-test');
  fs.mkdirSync(path.join(tempDupDir, 'sub'), { recursive: true });

  // Always run against an isolated /tmp DB; never mutate production DB!
  const app = new DuolaWorkApp({
    dbPath: path.join(temp, 'isolated.sqlite'),
    filesDir: path.join(temp, 'files'),
    autoImportAgentHub: live,
    refreshRegisteredHubHealth: false,
    enablePresetScheduler: false
  });
  app.db.upsertMember({
    id: 'm_live', name: 'LiveVerifier', platformId: 'mock', driverKind: 'mock', location: 'local',
    status: 'ready', statusMessage: '', config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });

  try {
    // 1. Real read-only DuolaBase connector probe (only when --live and endpoint enabled)
    let probeSummary: Record<string, unknown> = { skipped: !live };
    if (live) {
      const inboxProbe = await app.presets.probeCapabilities({ presetId: 'inbox-signal' });
      const kbProbe = await app.presets.probeCapabilities({ presetId: 'kb-file-hygiene', config: { localDirectories: [tempDupDir] } });
      probeSummary = {
        discoveredConnectors: inboxProbe.connectors.map(c => ({ id: c.id, name: c.name, service: c.service, status: c.status, toolCount: c.tools.size })),
        inboxCapabilities: inboxProbe.capabilities,
        kbCapabilities: kbProbe.capabilities
      };
    }

    // 2. Temp local binary SHA-256 duplicate -> reversible archive -> restore cycle
    const buf = Buffer.from('binary-sample-payload-' + Date.now());
    const aPath = path.join(tempDupDir, 'alpha.bin');
    const bPath = path.join(tempDupDir, 'sub', 'beta.bin');
    fs.writeFileSync(aPath, buf);
    fs.writeFileSync(bPath, buf);

    const kbInst = app.presets.enableInstance({
      presetId: 'kb-file-hygiene',
      config: { localDirectories: [tempDupDir], connectorIds: [] }
    });
    const kbScan = await app.presets.scanNow(kbInst.id, 'manual');
    const kbDash = await app.presets.getDashboard(kbInst.id);
    const dupCard = kbDash.actionCards.find(c => c.ruleKey === 'local_exact_dup');
    assert.ok(dupCard && dupCard.actions.length === 2, 'Should detect duplicate binary pair');
    const execRes = await app.presets.executeAction(kbInst.id, dupCard.actions[1].id);
    assert.equal(execRes.action.status, 'succeeded');
    assert.equal(fs.existsSync(bPath), false);
    const rbRes = await app.presets.rollbackAction(kbInst.id, dupCard.actions[1].id);
    assert.equal(rbRes.action.rolledBack, true);
    assert.deepEqual(fs.readFileSync(bPath), buf);

    // 3. Code Guard scan against 32号-Agent-Hub (< 30s, masked secrets, zero plaintext leak)
    const repoRoot = path.resolve('.');
    const project = ensureWorkspaceProject(app.db, repoRoot);
    const cgInst = app.presets.enableInstance({ presetId: 'code-guard', projectId: project.id, config: { connectorIds: [] } });
    const t0 = Date.now();
    const cgScan = await app.presets.scanNow(cgInst.id, 'manual');
    const cgMs = Date.now() - t0;
    assert.ok(cgMs < 30_000, `Code Guard took ${cgMs}ms (>= 30s)`);
    const cgDash = await app.presets.getDashboard(cgInst.id);
    assert.ok(!JSON.stringify(cgDash).includes('-----BEGIN RSA PRIVATE KEY-----'));

    const afterHashes = snapshotProtectedHashes(agentHubDir);
    assert.deepEqual(afterHashes, beforeHashes, 'Protected files in ~/.config/agent-hub MUST remain byte-identical!');

    console.log(JSON.stringify({
      ok: true,
      live,
      kbScan: { persistedCount: kbScan.persistedCount },
      codeGuardMs: cgMs,
      codeGuardMetrics: cgDash.metrics,
      probeSummary,
      protectedFilesIntact: true
    }, null, 2));
  } finally {
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

void main();
