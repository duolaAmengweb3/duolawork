import os from 'node:os';
import path from 'node:path';

export function runtimeProfile(env: NodeJS.ProcessEnv = process.env) {
  const profile = env.DUOLAWORK_PROFILE === 'dev' ? 'dev' : 'prod';
  const dev = profile === 'dev';
  const testing = env.DUOLAWORK_V2_TEST_MODE === '1';
  const root = path.join(os.homedir(), '.config', 'agent-hub');
  const dbPath = env.DUOLAWORK_V2_DB || (testing ? path.join(os.tmpdir(), `dw2-test-${process.pid}`, 'test.sqlite')
    : path.join(root, dev ? 'duolawork-dev.sqlite' : 'duolawork-v2.sqlite'));
  return {
    profile, dev, testing,
    port: Number(env.DUOLAWORK_V2_PORT || env.PORT || (dev ? 8790 : 8780)),
    host: env.DUOLAWORK_HOST || '127.0.0.1',
    dbPath,
    filesDir: env.DUOLAWORK_FILES_DIR || (dev && !testing ? path.join(root, 'files-dev') : path.join(path.dirname(dbPath), 'duolawork-v2-files')),
    runtimeFile: env.DUOLAWORK_RUNTIME_FILE || (testing ? dbPath + '.runtime.json'
      : path.join(root, dev ? 'server-runtime-dev.json' : 'server-runtime.json')),
    lockFilePath: env.DUOLAWORK_LOCK_FILE || dbPath + '.server.lock',
    enableRemoteAccess: !dev && !testing && env.DUOLAWORK_DAEMON === '1',
    userData: env.DUOLAWORK_V2_USER_DATA || (dev ? path.join(os.homedir(), 'Library', 'Application Support', 'DuolaWork-dev') : undefined)
  };
}
