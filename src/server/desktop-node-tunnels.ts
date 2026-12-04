import { NODE_BUNDLE_PATH } from '../node-runner/updater.js';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { DuolaWorkDatabase } from './db.js';
import type { ExecutionNodeHub } from './node-hub.js';

const settingsKey = 'desktop_node_ssh_tunnels';
type TunnelConfig = { host: string; remotePort: number };
type LiveTunnel = { child?: ChildProcess; timer?: NodeJS.Timeout; retries: number; status: 'starting' | 'retrying' };

export function desktopTunnelConfig(host: unknown, remotePort: unknown): TunnelConfig {
  if (typeof host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(host) ||
      typeof remotePort !== 'number' || !Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) {
    throw Object.assign(new Error('请输入 SSH 主机别名和 1024–65535 之间的远端端口'), { statusCode: 400 });
  }
  return { host, remotePort };
}

export class DesktopNodeTunnels {
  private readonly tunnels = new Map<string, LiveTunnel>();
  private server: http.Server | null = null;
  private localPort: number | null = null;

  constructor(private readonly db: DuolaWorkDatabase, private readonly hub: ExecutionNodeHub) {}

  async start(handleNodeRequest: http.RequestListener): Promise<void> {
    if (this.server) return;
    const server = http.createServer({ requestTimeout: 15_000 }, (req, res) => {
      const endpoint = req.url?.split('?')[0];
      if ((req.method === 'POST' && endpoint === '/api/v2/nodes/pair')
        || (req.method === 'GET' && endpoint === NODE_BUNDLE_PATH)) handleNodeRequest(req, res);
      else { res.writeHead(404); res.end(); }
    });
    server.on('upgrade', (req, socket) => {
      if (req.url?.split('?')[0] !== '/api/v2/nodes/ws') socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.server = server;
    this.localPort = (server.address() as { port: number }).port;
    this.hub.attachToServer(server);
    for (const config of this.configs()) this.open(config);
  }

  private configs(): TunnelConfig[] {
    return this.db.getSetting<TunnelConfig[]>(settingsKey, []);
  }

  list() {
    return this.configs().map(config => ({ ...config, status: this.tunnels.get(config.host)?.status ?? 'starting' }));
  }

  put(config: TunnelConfig) {
    if (!this.localPort) throw new Error('桌面节点入口尚未就绪');
    const existing = this.configs().find(item => item.host === config.host);
    if (existing?.remotePort === config.remotePort) return;
    this.db.setSetting(settingsKey, [...this.configs().filter(item => item.host !== config.host), config]);
    this.stop(config.host);
    this.open(config);
  }

  remove(host: string) {
    this.db.setSetting(settingsKey, this.configs().filter(item => item.host !== host));
    this.stop(host);
  }

  private open(config: TunnelConfig) {
    const entry: LiveTunnel = { retries: 0, status: 'starting' };
    this.tunnels.set(config.host, entry);
    const connect = () => {
      if (this.tunnels.get(config.host) !== entry || !this.localPort) return;
      entry.status = 'starting';
      const child = spawn('/usr/bin/ssh', [
        '-NT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8',
        '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
        '-o', 'ForwardAgent=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
        '-R', `127.0.0.1:${config.remotePort}:127.0.0.1:${this.localPort}`, config.host
      ], { stdio: 'ignore' });
      entry.child = child;
      const started = Date.now();
      child.once('error', () => {});
      child.once('close', () => {
        if (this.tunnels.get(config.host) !== entry || entry.child !== child) return;
        entry.child = undefined;
        entry.status = 'retrying';
        if (Date.now() - started > 60_000) entry.retries = 0;
        entry.timer = setTimeout(connect, Math.min(20_000, 1000 * (2 ** entry.retries++)));
        entry.timer.unref();
      });
    };
    connect();
  }

  private stop(host: string) {
    const entry = this.tunnels.get(host);
    if (!entry) return;
    this.tunnels.delete(host);
    clearTimeout(entry.timer);
    entry.child?.kill();
  }

  close() {
    for (const host of this.tunnels.keys()) this.stop(host);
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
    this.localPort = null;
  }
}
