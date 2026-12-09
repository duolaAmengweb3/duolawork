import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DuolaWorkApp, type BuildInfoMeta } from './app.js';
import { DesktopHost } from './desktop-host.js';
import { runtimeProfile } from './runtime-profile.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const profile = runtimeProfile();
const cloudMode = ['1', 'true'].includes(process.env.DUOLAWORK_CLOUD_MODE ?? '');
const autoImportAgentHub = process.env.DUOLAWORK_V2_AUTO_IMPORT !== undefined
  ? process.env.DUOLAWORK_V2_AUTO_IMPORT !== '0' : !cloudMode && !profile.dev && !profile.testing;
const bridge = new DesktopHost(randomBytes(32).toString('base64url'));
let buildInfo: BuildInfoMeta = { id: 'dev', version: '4.4.6' };
try { buildInfo = JSON.parse(fs.readFileSync(path.join(rootDir, 'dist/build-info.json'), 'utf8')); } catch { /* Source sandbox. */ }
let stopping: Promise<void> | undefined;
const stop = () => stopping ??= (async () => {
  try { await app.close(); }
  finally {
    try {
      if (JSON.parse(fs.readFileSync(profile.runtimeFile, 'utf8')).pid === process.pid) fs.unlinkSync(profile.runtimeFile);
    } catch { /* A replacement runtime must never be removed. */ }
  }
})();
let powerPolicy = { active: false, preventSleep: false };
const app = new DuolaWorkApp({
  dbPath: profile.dbPath, filesDir: profile.filesDir, lockFilePath: profile.lockFilePath,
  autoImportAgentHub, refreshRegisteredHubHealth: autoImportAgentHub || cloudMode,
  staticWebDir: path.join(rootDir, 'dist/web'), buildInfo,
  desktopHost: bridge,
  onDaemonShutdown: () => { void stop().then(() => process.exit(0)); },
  enableRemoteAccess: profile.enableRemoteAccess,
  remoteAccessConfigPath: process.env.DUOLAWORK_REMOTE_CONFIG || path.join(os.homedir(), '.config/duolawork-desktop/relay.json'),
  onRemoteAccessPolicyChanged: policy => {
    powerPolicy = policy;
    if (bridge.connected) void bridge.call('desktop.syncPowerSaveBlocker', policy).catch(() => {});
  },
  chooseDirectory: defaultPath => bridge.call('desktop.chooseDirectory', { defaultPath }),
  setTheme: theme => { if (bridge.connected) void bridge.call('desktop.setTheme', { theme }).catch(() => {}); },
  previewNative: (threadId, operation, args) => bridge.call('preview.agent', { threadId, operation, args })
});
bridge.onConnection = connected => {
  if (!connected) { app.setDesktopReady(null); app.preview.desktopDisconnected(); return; }
  void bridge.call('desktop.syncPowerSaveBlocker', powerPolicy).catch(() => {});
  void bridge.call('desktop.setTheme', { theme: app.db.getSetting('ui_theme', 'light') }).catch(() => {});
};
try {
  const { url } = await app.listen(profile.port, profile.host);
  if (process.env.DUOLAWORK_START_DRAINED === '1') { app.draining = true; app.scheduler.stop(); }
  const port = Number(new URL(url).port);
  if (!cloudMode) {
    fs.mkdirSync(path.dirname(profile.runtimeFile), { recursive: true, mode: 0o700 });
    const temporary = profile.runtimeFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, port, host: profile.host,
      profile: profile.profile, buildId: buildInfo.id, serverSha256: buildInfo.serverSha256,
      protocolVersion: app.threads.getProtocolVersion(), bridgeToken: bridge.token,
      electronVersion: process.versions.electron, startedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, profile.runtimeFile);
    fs.chmodSync(profile.runtimeFile, 0o600);
  }
  void app.registry.reconcileInFlightAttempts({ waitTimeoutMs: 3000 }).then(async () => {
    app.threads.syncReconciledThreadTurns();
    await app.tasks.reconcileInFlightTaskRuns();
  }).catch(error => console.error('[server] 恢复任务失败', error.message));
  console.log(`DuolaWork server (${cloudMode ? 'cloud' : profile.profile}) listening on ${url}`);
} catch (error) {
  await stop();
  throw error;
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void stop().then(() => process.exit(0)); });
