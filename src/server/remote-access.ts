import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { RelayClient, type RelayConnectionState } from '../relay/client.js';
import { normalizeWorkbenchAddress } from '../shared/mobile-pairing.js';
import type { DuolaWorkDatabase } from './db.js';

export interface RemoteAccessConfig {
  lanEnabled: boolean;
  lanPort: number;
  relayEnabled: boolean;
  relayUrl: string;
  publicUrlOverride: string;
  preventSleep: boolean;
}

export interface RemoteAccessStatus extends RemoteAccessConfig {
  enabled: boolean;
  lanPortActual: number | null;
  lanUrls: string[];
  lanUrl: string;
  primaryUrl: string;
  relayConfigured: boolean;
  relayState: RelayConnectionState;
  relayStatusLabel: string;
  relayStatusLabelEn: string;
  activeSessionsCount: number;
}

const DB_KEY = 'remote_access_config';

const DEFAULT_CONFIG: RemoteAccessConfig = {
  lanEnabled: true,
  lanPort: 18782,
  relayEnabled: false,
  relayUrl: '',
  publicUrlOverride: '',
  preventSleep: true
};

const VIRTUAL_IFACE_PREFIX = /^(lo|utun|tun|tap|docker|br-|veth|vmnet|vboxnet|awdl|llw|anpi|bridge)/i;

export function detectLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ name: string; address: string; priority: number }> = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list || VIRTUAL_IFACE_PREFIX.test(name)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('127.') || info.address.startsWith('169.254.')) continue;
      const priority = /^(en0|wlan0|eth0)$/i.test(name) ? 0 : /^(en\d+|wlan\d+|eth\d+)$/i.test(name) ? 1 : 2;
      candidates.push({ name, address: info.address, priority });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  return [...new Set(candidates.map(c => c.address))];
}

interface StoredRelayFile {
  relayEnabled?: boolean;
  relayUrl?: string;
  hostToken?: string;
}

export class RemoteAccessManager {
  private readonly configFilePath: string;
  private readonly onPolicyChanged?: (policy: { active: boolean; preventSleep: boolean }) => void;

  private internalServer: http.Server | null = null;
  private internalPort: number | null = null;
  private lanServer: http.Server | null = null;
  private lanPortActual: number | null = null;
  private relayClient: RelayClient | null = null;

  private remoteHttpHandler: http.RequestListener | null = null;
  private remoteWsBinder: ((server: http.Server) => void) | null = null;

  constructor(
    private readonly db: DuolaWorkDatabase,
    options: {
      configFilePath?: string;
      onPolicyChanged?: (policy: { active: boolean; preventSleep: boolean }) => void;
    } = {}
  ) {
    this.configFilePath =
      options.configFilePath ?? path.join(os.homedir(), '.config', 'duolawork-desktop', 'relay.json');
    this.onPolicyChanged = options.onPolicyChanged;
    this.seedConfigFromRelayFile();
  }

  private readRelayFile(): StoredRelayFile {
    try {
      if (!fs.existsSync(this.configFilePath)) return {};
      const raw = JSON.parse(fs.readFileSync(this.configFilePath, 'utf8')) as StoredRelayFile;
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  private writeRelayFile(patch: StoredRelayFile): void {
    const dir = path.dirname(this.configFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prev = this.readRelayFile();
    const next: StoredRelayFile = { ...prev, ...patch };
    const tmpPath = `${this.configFilePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmpPath, this.configFilePath);
  }

  private seedConfigFromRelayFile(): void {
    const fileCfg = this.readRelayFile();
    const existing = this.db.getSetting<Partial<RemoteAccessConfig> | null>(DB_KEY, null);
    if (!existing && typeof fileCfg.relayUrl === 'string' && fileCfg.relayUrl.trim() && fileCfg.hostToken) {
      try {
        const normalizedUrl = normalizeWorkbenchAddress(fileCfg.relayUrl);
        this.db.setSetting(DB_KEY, {
          ...DEFAULT_CONFIG,
          relayEnabled: fileCfg.relayEnabled !== false,
          relayUrl: normalizedUrl
        });
      } catch {
        // ignore invalid bootstrap URL
      }
    }
  }

  public getConfig(): RemoteAccessConfig {
    const stored = this.db.getSetting<Partial<RemoteAccessConfig>>(DB_KEY, {});
    return {
      lanEnabled: stored.lanEnabled !== undefined ? Boolean(stored.lanEnabled) : DEFAULT_CONFIG.lanEnabled,
      lanPort:
        typeof stored.lanPort === 'number' && Number.isInteger(stored.lanPort) && stored.lanPort >= 1024 && stored.lanPort <= 65535
          ? stored.lanPort
          : DEFAULT_CONFIG.lanPort,
      relayEnabled: stored.relayEnabled !== undefined ? Boolean(stored.relayEnabled) : DEFAULT_CONFIG.relayEnabled,
      relayUrl: typeof stored.relayUrl === 'string' ? stored.relayUrl : DEFAULT_CONFIG.relayUrl,
      publicUrlOverride:
        typeof stored.publicUrlOverride === 'string' ? stored.publicUrlOverride : DEFAULT_CONFIG.publicUrlOverride,
      preventSleep: stored.preventSleep !== undefined ? Boolean(stored.preventSleep) : DEFAULT_CONFIG.preventSleep
    };
  }

  private getHostToken(): string {
    const token = this.readRelayFile().hostToken;
    return typeof token === 'string' ? token.trim() : '';
  }

  public async start(
    onRemoteHttp: http.RequestListener,
    attachWs: (server: http.Server) => void
  ): Promise<void> {
    this.remoteHttpHandler = onRemoteHttp;
    this.remoteWsBinder = attachWs;

    if (!this.internalServer) {
      const server = http.createServer(onRemoteHttp);
      attachWs(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      this.internalServer = server;
      this.internalPort = (server.address() as { port: number }).port;
    }

    await this.reconcile();
  }

  public async updateConfig(patch: {
    lanEnabled?: boolean;
    lanPort?: number;
    relayEnabled?: boolean;
    relayUrl?: string;
    hostToken?: string;
    publicUrlOverride?: string;
    preventSleep?: boolean;
  }): Promise<void> {
    const current = this.getConfig();
    let nextRelayUrl = current.relayUrl;
    if (patch.relayUrl !== undefined) {
      const trimmed = patch.relayUrl.trim();
      nextRelayUrl = trimmed ? normalizeWorkbenchAddress(trimmed) : '';
    }
    let nextOverride = current.publicUrlOverride;
    if (patch.publicUrlOverride !== undefined) {
      const trimmed = patch.publicUrlOverride.trim();
      nextOverride = trimmed ? normalizeWorkbenchAddress(trimmed) : '';
    }
    let nextLanPort = current.lanPort;
    if (patch.lanPort !== undefined) {
      if (!Number.isInteger(patch.lanPort) || patch.lanPort < 1024 || patch.lanPort > 65535) {
        throw Object.assign(new Error('局域网端口须在 1024–65535 之间'), { statusCode: 400 });
      }
      nextLanPort = patch.lanPort;
    }

    const nextCfg: RemoteAccessConfig = {
      lanEnabled: patch.lanEnabled !== undefined ? Boolean(patch.lanEnabled) : current.lanEnabled,
      lanPort: nextLanPort,
      relayEnabled: patch.relayEnabled !== undefined ? Boolean(patch.relayEnabled) : current.relayEnabled,
      relayUrl: nextRelayUrl,
      publicUrlOverride: nextOverride,
      preventSleep: patch.preventSleep !== undefined ? Boolean(patch.preventSleep) : current.preventSleep
    };

    if (patch.hostToken !== undefined) {
      const cleanToken = patch.hostToken.trim();
      if (cleanToken && cleanToken.length < 16) {
        throw Object.assign(new Error('中继密钥至少需要 16 位字符'), { statusCode: 400 });
      }
      this.writeRelayFile({
        relayEnabled: nextCfg.relayEnabled,
        relayUrl: nextCfg.relayUrl,
        hostToken: cleanToken
      });
    } else if (patch.relayEnabled !== undefined || patch.relayUrl !== undefined) {
      if (this.getHostToken() || fs.existsSync(this.configFilePath)) {
        this.writeRelayFile({
          relayEnabled: nextCfg.relayEnabled,
          relayUrl: nextCfg.relayUrl
        });
      }
    }

    if (nextCfg.relayEnabled && (!nextCfg.relayUrl || !this.getHostToken())) {
      throw Object.assign(new Error('启用外网中继前，请填写中继域名和密钥'), { statusCode: 400 });
    }

    this.db.setSetting(DB_KEY, nextCfg);
    await this.reconcile();
  }

  public reconnectRelay(): boolean {
    if (!this.relayClient) return false;
    this.relayClient.reconnectNow();
    return true;
  }

  public getPairingTargets(): { primaryUrl: string; lanUrl: string; lanUrls: string[] } {
    const cfg = this.getConfig();
    const ips = detectLanIpv4Addresses();
    const lanUrls = cfg.lanEnabled && this.lanPortActual ? ips.map(ip => `http://${ip}:${this.lanPortActual}`) : [];
    const lanUrl = lanUrls[0] || '';
    const primaryUrl = cfg.publicUrlOverride
      ? cfg.publicUrlOverride
      : cfg.relayEnabled && cfg.relayUrl
        ? cfg.relayUrl
        : lanUrl;
    return { primaryUrl, lanUrl, lanUrls };
  }

  public getStatus(activeSessionsCount = 0): RemoteAccessStatus {
    const cfg = this.getConfig();
    const targets = this.getPairingTargets();
    const relayConfigured = Boolean(cfg.relayUrl && this.getHostToken());
    const relayState: RelayConnectionState = this.relayClient
      ? this.relayClient.getState()
      : {
          status: 'disabled',
          relayUrl: cfg.relayUrl,
          latencyMs: null,
          connectedAt: null,
          lastError: '',
          reconnectCount: 0
        };
    let relayStatusLabel = '未开启';
    let relayStatusLabelEn = 'Off';
    if (cfg.relayEnabled) {
      switch (relayState.status) {
        case 'connected':
          relayStatusLabel = relayState.latencyMs !== null ? `已连接 · ${relayState.latencyMs}ms` : '已连接';
          relayStatusLabelEn = relayState.latencyMs !== null ? `Connected · ${relayState.latencyMs}ms` : 'Connected';
          break;
        case 'connecting':
          relayStatusLabel = '正在连接…';
          relayStatusLabelEn = 'Connecting…';
          break;
        case 'reconnecting':
          relayStatusLabel = '正在自动重连…';
          relayStatusLabelEn = 'Reconnecting…';
          break;
        case 'error':
          relayStatusLabel = relayState.lastError || '连接出错';
          relayStatusLabelEn = relayState.lastError || 'Error';
          break;
        default:
          relayStatusLabel = '未启用';
          relayStatusLabelEn = 'Disabled';
      }
    }
    return {
      ...cfg,
      enabled: true,
      lanPortActual: this.lanPortActual,
      lanUrls: targets.lanUrls,
      lanUrl: targets.lanUrl,
      primaryUrl: targets.primaryUrl,
      relayConfigured,
      relayState,
      relayStatusLabel,
      relayStatusLabelEn,
      activeSessionsCount
    };
  }

  private async reconcile(): Promise<void> {
    const cfg = this.getConfig();
    const onHttp = this.remoteHttpHandler;
    const attachWs = this.remoteWsBinder;
    if (!onHttp || !attachWs || !this.internalPort) return;

    if (cfg.lanEnabled) {
      if (!this.lanServer) {
        await this.startLanServer(cfg.lanPort, onHttp, attachWs);
      }
    } else if (this.lanServer) {
      await this.stopLanServer();
    }

    const token = this.getHostToken();
    const shouldRelay = Boolean(cfg.relayEnabled && cfg.relayUrl && token);
    if (shouldRelay) {
      const currentState = this.relayClient?.getState();
      if (!this.relayClient || currentState?.relayUrl !== cfg.relayUrl) {
        this.relayClient?.stop();
        this.relayClient = new RelayClient({
          relayUrl: cfg.relayUrl,
          hostToken: token,
          targetPort: this.internalPort
        });
        this.relayClient.start();
      }
    } else if (this.relayClient) {
      this.relayClient.stop();
      this.relayClient = null;
    }

    this.onPolicyChanged?.({
      active: Boolean(this.lanServer || this.relayClient),
      preventSleep: cfg.preventSleep
    });
  }

  private async startLanServer(
    preferredPort: number,
    onHttp: http.RequestListener,
    attachWs: (server: http.Server) => void
  ): Promise<void> {
    const tryListen = (port: number) =>
      new Promise<http.Server>((resolve, reject) => {
        const srv = http.createServer(onHttp);
        attachWs(srv);
        srv.once('error', reject);
        srv.listen(port, '0.0.0.0', () => resolve(srv));
      });

    let server: http.Server;
    try {
      server = await tryListen(preferredPort);
    } catch {
      server = await tryListen(0);
    }
    this.lanServer = server;
    this.lanPortActual = (server.address() as { port: number }).port;
  }

  private async stopLanServer(): Promise<void> {
    if (!this.lanServer) return;
    const srv = this.lanServer;
    this.lanServer = null;
    this.lanPortActual = null;
    await closeHttpServer(srv);
  }

  public async close(): Promise<void> {
    this.relayClient?.stop();
    this.relayClient = null;
    this.onPolicyChanged?.({ active: false, preventSleep: false });
    await this.stopLanServer();
    if (this.internalServer) {
      const srv = this.internalServer;
      this.internalServer = null;
      this.internalPort = null;
      await closeHttpServer(srv);
    }
  }
}

function closeHttpServer(srv: http.Server): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      srv.closeAllConnections?.();
      resolve();
    }, 500);
    srv.close(() => {
      clearTimeout(timer);
      resolve();
    });
    srv.closeAllConnections?.();
  });
}
