const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function request(url, token, endpoint, body) {
  const res = await fetch(url + endpoint, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(2500) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

async function startServerClient({ rootDir, execPath, profile, buildInfo, connectDesktopHost, handler }) {
  let owned;
  let runtime;
  const readRuntime = async () => {
    try {
      const state = JSON.parse(fs.readFileSync(profile.runtimeFile, 'utf8'));
      if (!Number.isInteger(state.pid) || !alive(state.pid) || state.profile !== profile.profile ||
        (profile.port && state.port !== profile.port) || !/^[A-Za-z0-9_-]{43}$/.test(state.bridgeToken)) return;
      const url = `http://127.0.0.1:${state.port}`;
      const status = await request(url, state.bridgeToken, '/api/v2/admin/status');
      if (status.pid !== state.pid) return;
      return state;
    } catch { return; }
  };
  runtime = await readRuntime();
  if (runtime && runtime.serverSha256 !== buildInfo.serverSha256) {
    throw new Error('后台正在运行另一个版本，请通过应用更新等待任务结束后升级');
  }
  if (!runtime) {
    if (profile.port) {
      const health = await fetch(`http://127.0.0.1:${profile.port}/api/v2/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (health) throw new Error(`端口 ${profile.port} 已被占用，请先通过应用更新完成旧版本迁移`);
    }
    fs.mkdirSync(path.dirname(profile.runtimeFile), { recursive: true, mode: 0o700 });
    const logPath = profile.runtimeFile.replace(/\.json$/, '') + '.log';
    const log = fs.openSync(logPath, 'a', 0o600);
    fs.chmodSync(logPath, 0o600);
    try {
      owned = spawn(execPath, [path.join(rootDir, 'dist/server/index.mjs')], {
        cwd: rootDir, detached: true, stdio: ['ignore', log, log],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DUOLAWORK_DAEMON: '1',
          DUOLAWORK_V2_DB: profile.dbPath, DUOLAWORK_FILES_DIR: profile.filesDir,
          DUOLAWORK_LOCK_FILE: profile.lockFilePath, DUOLAWORK_RUNTIME_FILE: profile.runtimeFile,
          DUOLAWORK_V2_PORT: String(profile.port), DUOLAWORK_HOST: '127.0.0.1' }
      });
      owned.on('error', () => {});
      owned.unref();
    } finally { fs.closeSync(log); }
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      runtime = await readRuntime();
      if (runtime) break;
      if (owned.exitCode !== null || owned.signalCode) throw new Error(`后台启动失败，请查看 ${logPath}`);
      await delay(100);
    }
    if (!runtime) {
      // Only our newly spawned, isolated process can be stopped on failed startup.
      if (owned.pid && alive(owned.pid)) owned.kill('SIGTERM');
      throw new Error(`后台启动超时，请查看 ${logPath}`);
    }
  }
  const url = `http://127.0.0.1:${runtime.port}`;
  const bridge = connectDesktopHost(url, runtime.bridgeToken, handler);
  await bridge.ready;
  const admin = endpoint => request(url, runtime.bridgeToken, '/api/v2/admin/' + endpoint);
  const status = await admin('status');
  return {
    url, theme: status.theme, runtime,
    setDesktopReady: buildId => request(url, runtime.bridgeToken, '/api/v2/desktop-ready', { buildId }).catch(() => {}),
    remoteAccess: { reconnectRelay: () => request(url, runtime.bridgeToken, '/api/v2/remote-access/reconnect', {}).catch(() => {}) },
    close: async () => {
      bridge.close();
      const current = await admin('status').catch(() => null);
      const stopOnQuit = profile.testing || process.env.DUOLAWORK_STOP_DAEMON_ON_QUIT === '1' || current?.stopOnQuit;
      if (!stopOnQuit || !current || current.activeTurnCount || current.activeTerminalCount) return;
      await request(url, runtime.bridgeToken, '/api/v2/admin/shutdown', {});
      const deadline = Date.now() + 7000;
      while (alive(runtime.pid) && Date.now() < deadline) await delay(50);
      if (alive(runtime.pid)) throw new Error('测试后台尚未退出');
    }
  };
}

module.exports = { startServerClient };
