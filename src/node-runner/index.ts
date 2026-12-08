import { createHash } from 'node:crypto';
import { NodeWorkspaceStages } from './workspace-stage.js';
import { describeWorkMateFile, listWorkMateFiles, writeWorkMateFile } from '../server/workmate-workspace.js';
import { isPathWithinRoot } from './workspace-policy.js';
import { allowedWorkspaceDirectory, probeMemberWorkspace, validateFolderName, validateWorkspaceRoots } from './workspace-policy.js';
import { hostname } from 'node:os';
import { downloadNodeBundle, drainNode, type NodeUpgrade } from './updater.js';
import https from 'node:https';
import { readTurnExport, runWithChatImages, type ChatImageDelivery } from '../server/drivers/chat-image-delivery.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { AcpStdioDriver, resolveDefaultAcpArgs } from '../server/drivers/acp-driver.js';
import { discoverLocalAgents } from '../server/discovery.js';
import { ClaudeCliDriver } from '../server/drivers/claude-cli-driver.js';
import { CodexAppServerDriver, resolveLocalProxyEnv } from '../server/drivers/codex-driver.js';
import { MockDriver } from '../server/drivers/mock-driver.js';
import { readLegacyAgyHooks } from './legacy-hooks.js';
import { listNodeWorkspaceDirectory } from './workspace-directories.js';
import { ScopedTurnMcp } from '../server/drivers/scoped-turn-mcp.js';
import { TurnSecretFiles } from '../server/drivers/turn-secrets.js';
import {
  redactSecrets,
  requireTurnReply,
  type AgentDriver,
  type DynamicToolDefinition,
  type McpHttpServerConfig,
  type TurnExecutionResult,
  type TurnImageAttachment
} from '../server/drivers/types.js';
import type { NodeHelloMember } from '../server/node-hub.js';
import {
  DEFAULT_COMPANION_KEEPALIVE,
  isMemberQuotaSupported,
  isExcludedClaudeVps,
  isPermissionMode,
  normalizeCompanionKeepalive,
  type CompanionKeepalivePrefs,
  type DriverKind,
  type MemberRecord,
  type TurnApprovalRequest
} from '../shared/types.js';

interface OutboxEntry {
  attemptId: string;
  ok: boolean;
  text?: string;
  nativeSessionId?: string | null;
  nativeTurnId?: string | null;
  sessionReset?: boolean;
  bridgeMeta?: TurnExecutionResult['bridgeMeta'];
  completionState?: TurnExecutionResult['completionState'];
  publishedFiles?: TurnExecutionResult['publishedFiles'];
  providerUsage?: TurnExecutionResult['providerUsage'];
  errorMessage?: string;
  createdAt: number;
  state?: 'started' | 'acked';
}

declare const __DW_NODE_COMMIT__: string;
declare const __DW_NODE_VERSION__: string;
const nodeCommit = typeof __DW_NODE_COMMIT__ === 'string' ? __DW_NODE_COMMIT__ : '';
const nodeVersion = typeof __DW_NODE_VERSION__ === 'string' ? __DW_NODE_VERSION__ : '';
type UpgradeReport = { state: 'succeeded' | 'rolled_back' | 'failed'; targetCommit: string };

export interface NodeRunnerConfig {
  serverUrl: string; // e.g. https://work.manyaitool.com or http://127.0.0.1:8780
  nodeToken: string;
  name: string;
  kind: 'cloud' | 'local';
  members: NodeHelloMember[];
  allowWorkspaceBrowse?: boolean;
  allowedWorkspaceRoots?: string[];
  outboxPath?: string;
  appVersion?: string;
  configPath?: string;
  lockWorkspaceRoots?: boolean;
  managedWorkspaceRoot?: string;
  companionKeepalive?: Partial<CompanionKeepalivePrefs>;
  mockDriver?: MockDriver;
}

const OUTBOX_TTL_MS = 24 * 3600 * 1000;

/**
 * Universal Outbound Execution Node (`duolawork-node`):
 * - Runs on ANY Linux VPS, Mac, or Windows machine behind NAT/firewalls.
 * - Connects outbound to the DuolaWork Cloud Control Plane over WebSocket.
 * - Reuses existing local drivers (`CodexAppServerDriver`, `ClaudeCliDriver`, `AcpStdioDriver`) with ZERO rewrite!
 * - Persists finished results in a local `outbox.json` until Cloud sends `turn.ack`,
 *   guaranteeing zero lost replies and zero duplicate LLM executions across disconnects or cloud restarts.
 */
export class DuolaWorkNodeRunner {
  private workspaceStages?: NodeWorkspaceStages;
  private readonly canceledWorkspaceAttempts = new Set<string>();
  private readonly executionCwds = new Map<string,string>();
  private readonly preparingWorkspaces = new Map<string,Promise<string>>();
  private readonly preparedWorkspaceTimers = new Map<string,NodeJS.Timeout>();
  private readonly drivers = new Map<string, AgentDriver>();
  private readonly outbox = new Map<string, OutboxEntry>();
  private readonly runningAttempts = new Map<string, { member: MemberRecord; driver: AgentDriver; cwd: string }>();
  private canResumeTools = false;
  private readonly pendingToolCalls = new Map<string, { frame: Record<string, unknown>; sent: boolean; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly pendingApprovals = new Map<string, { attemptId: string; resolve: (value: string | null) => void; timer: NodeJS.Timeout }>();
  private turnMcp = new ScopedTurnMcp();
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private readonly outboxPath: string | null;
  private companionKeepalive: CompanionKeepalivePrefs;
  private companionKeepaliveRevision = 0;
  private controlPlaneSynced = false;
  private readonly upgradeRoot = process.send ? process.env.DUOLAWORK_UPGRADE_ROOT : undefined;
  private upgradeReport: UpgradeReport | null = this.upgradeRoot ? JSON.parse(process.env.DUOLAWORK_UPGRADE_REPORT || 'null') : null;
  private upgrading = false;
  private stagedUpgrade: { targetCommit: string; state: 'draining' | 'restarting' } | null = null;
  private draining = Boolean(this.upgradeRoot && process.env.DUOLAWORK_UPGRADE_PROBATION === '1');

  public bindUpgradeSupervisor() {
    if (!this.upgradeRoot) return;
    process.on('disconnect', () => void this.close().finally(() => process.exit(0)));
    process.on('message', raw => {
      const msg = raw as { type?: string; report?: UpgradeReport };
      if (msg.type === 'upgrade.stop') void this.close().finally(() => process.exit(0));
      if ((msg.type === 'upgrade.accept' || msg.type === 'upgrade.reject') && msg.report) {
        this.upgradeReport = msg.report;
        this.stagedUpgrade = null;
        this.draining = false;
        this.upgrading = false;
        this.sendUpgradeReport();
      }
    });
  }

  private sendUpgradeReport() {
    if (this.stagedUpgrade && this.controlPlaneSynced) this.send({ type: 'node.upgrade_state', ...this.stagedUpgrade });
    if (!this.draining && this.upgradeReport && this.controlPlaneSynced) {
      this.send({ type: 'node.upgrade_state', ...this.upgradeReport });
    }
  }

  private async upgrade(request: NodeUpgrade) {
    if (!this.upgradeRoot || this.upgrading || this.draining || !process.connected) return;
    this.upgrading = true;
    try {
      await downloadNodeBundle(request, this.config.serverUrl, this.upgradeRoot, this.config.nodeToken);
      this.draining = true;
      this.stagedUpgrade = { state: 'draining', targetCommit: request.targetCommit };
      this.sendUpgradeReport();
      await drainNode(() => this.runningAttempts.size + this.preparingWorkspaces.size + this.executionCwds.size);
      this.flushOutbox();
      this.stagedUpgrade = { state: 'restarting', targetCommit: request.targetCommit };
      this.sendUpgradeReport();
      await new Promise<void>((resolve, reject) => {
        process.send!({ type: 'upgrade.stage', package: request }, error => error ? reject(error) : resolve());
      });
    } catch {
      this.upgrading = this.draining = false;
      this.stagedUpgrade = null;
      this.upgradeReport = { state: 'failed', targetCommit: request.targetCommit };
      this.sendUpgradeReport();
    }
  }

  public onCompanionKeepaliveChanged?: (prefs: CompanionKeepalivePrefs) => void;

  constructor(private readonly config: NodeRunnerConfig) {
    this.drivers.set('codex-app-server', new CodexAppServerDriver());
    this.drivers.set('claude-cli', new ClaudeCliDriver());
    this.drivers.set('acp-stdio', new AcpStdioDriver());
    this.drivers.set('mock', config.mockDriver ?? new MockDriver());
    this.outboxPath = config.outboxPath ?? null;
    this.companionKeepalive = normalizeCompanionKeepalive(config.companionKeepalive);
    this.loadOutbox();
  }

  public getCompanionKeepalive(): CompanionKeepalivePrefs {
    return { ...this.companionKeepalive };
  }

  public getCompanionKeepaliveRevision(): number {
    return this.companionKeepaliveRevision;
  }

  public isControlPlaneConnected(): boolean {
    return (
      !this.stopped &&
      this.controlPlaneSynced &&
      Boolean(this.ws && this.ws.readyState === WebSocket.OPEN)
    );
  }

  public async runCompanionKeepaliveCheck(
    deps?: Parameters<typeof ensureMacCompanionApps>[1]
  ): Promise<{ launched: string[]; paused: boolean; reason?: string }> {
    if (!this.isControlPlaneConnected()) {
      return { launched: [], paused: true, reason: 'control_plane_disconnected' };
    }
    const res = await ensureMacCompanionApps(this.getCompanionKeepalive(), deps);
    return { launched: res.launched, paused: false };
  }

  private rejectPendingStart?: (err: Error) => void;

  public async start(): Promise<void> {
    this.stopped = false;
    return new Promise<void>((resolve, reject) => {
      this.rejectPendingStart = reject;
      let settled = false;
      this.connect((err) => {
        if (settled) return;
        settled = true;
        this.rejectPendingStart = undefined;
        if (err) reject(err);
        else resolve();
      });
    });
  }

  public stop(): void {
    this.stopped = true;
    this.controlPlaneSynced = false;
    this.cancelApprovals();
    this.rejectPendingStart?.(new Error('NODE_STOPPED'));
    this.rejectPendingStart = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const [, pending] of this.pendingToolCalls) {
      clearTimeout(pending.timer);
      pending.reject(new Error('NODE_STOPPED'));
    }
    this.pendingToolCalls.clear();
    this.turnMcp.close();
    this.turnMcp = new ScopedTurnMcp();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  public async close(): Promise<void> {
    this.stop();
    await Promise.allSettled([...this.drivers.values()].map(driver => driver.close?.()));
    for (const timer of this.preparedWorkspaceTimers.values()) clearTimeout(timer);
    this.preparedWorkspaceTimers.clear();
    await Promise.allSettled([...this.preparingWorkspaces.values()]);
    if (!this.runningAttempts.size) {
      await Promise.allSettled([...this.executionCwds.keys()].map(id=>this.workspaceStages?.finish(id,false)));
      this.executionCwds.clear();
      this.workspaceStages?.close();
      this.workspaceStages=undefined;
    }
  }

  private async turnMcpServers(msg: any, member: MemberRecord): Promise<McpHttpServerConfig[]> {
    if (msg.readOnly || msg.workspaceOnly) return [];
    const servers: McpHttpServerConfig[] = Array.isArray(msg.mcpServers) ? [...msg.mcpServers] : [];
    if (!msg.attemptId || !['acp-stdio', 'claude-cli'].includes(member.driverKind)) return servers;
    const scoped = await this.turnMcp.prepare({
      attemptId: msg.attemptId, memberId: member.id, scopeKey: String(msg.scopeKey || ''),
      cwd: await this.prepareExecution(msg), tools: Array.isArray(msg.dynamicTools) ? msg.dynamicTools : []
    });
    if (scoped) servers.push(scoped);
    return servers;
  }

  private buildWsUrl(): string {
    const base = this.config.serverUrl.replace(/\/+$/, '');
    const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    return `${wsBase}/api/v2/nodes/ws`;
  }

  private resolveProxyUrl(targetUrl: URL): string | null {
    const host = targetUrl.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return null;
    const proxyEnv = resolveLocalProxyEnv();
    const raw =
      proxyEnv.HTTPS_PROXY ||
      proxyEnv.https_proxy ||
      proxyEnv.HTTP_PROXY ||
      proxyEnv.http_proxy ||
      '';
    return /^https?:\/\//i.test(raw) ? raw : null;
  }

  private openWsSocket(wsUrl: string): Promise<WebSocket> {
    const parsed = new URL(wsUrl);
    const proxyUrl = this.resolveProxyUrl(parsed);
    const headers = { Authorization: `Bearer ${this.config.nodeToken}` };
    if (!proxyUrl) {
      return Promise.resolve(new WebSocket(wsUrl, { headers }));
    }

    const proxy = new URL(proxyUrl);
    const targetPort = Number(parsed.port || (parsed.protocol === 'wss:' ? 443 : 80));
    const connectHost = `${parsed.hostname}:${targetPort}`;

    return new Promise<WebSocket>((resolve, reject) => {
      const req = (proxy.protocol === 'https:' ? https : http).request({
        host: proxy.hostname,
        port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
        method: 'CONNECT',
        path: connectHost,
        headers: { Host: connectHost }
      });
      req.setTimeout(15000, () => req.destroy(new Error('Proxy connection timeout')));
      req.once('error', reject);
      req.once('connect', (res, tunnelSocket) => {
        if (res.statusCode !== 200) {
          tunnelSocket.destroy();
          reject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`));
          return;
        }
        tunnelSocket.setTimeout(0);
        const transport =
          parsed.protocol === 'wss:'
            ? tls.connect({ socket: tunnelSocket, servername: parsed.hostname })
            : tunnelSocket;
        const connected = () => {
          try {
            const ws = new WebSocket(wsUrl, { headers, createConnection: () => transport, handshakeTimeout: 15000 });
            resolve(ws);
          } catch (error) { transport.destroy(); reject(error); }
        };
        transport.once('error', reject);
        if (parsed.protocol === 'wss:') {
          transport.setTimeout(15000, () => transport.destroy(new Error('TLS handshake timeout')));
          transport.once('secureConnect', () => { transport.setTimeout(0); connected(); });
        } else connected();
      });
      req.end();
    });
  }

  private connect(onFirstWelcome?: (err?: Error) => void): void {
    if (this.stopped) return;
    void this.openWsSocket(this.buildWsUrl())
      .then((ws) => {
        if (this.stopped) {
          ws.once('error', () => {});
          ws.close();
          return;
        }
        this.bindSocket(ws, onFirstWelcome);
      })
      .catch(() => {
        if (!this.stopped) this.scheduleReconnect(onFirstWelcome);
      });
  }

  private bindSocket(ws: WebSocket, onFirstWelcome?: (err?: Error) => void): void {
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempt = 0;
      const safeMembers = this.config.members.filter(
        (m) => !isExcludedClaudeVps({ id: m.id, name: m.name, platformId: m.platformId, driverKind: 'remote-node', location: this.config.kind === 'cloud' ? 'cloud-node' : 'local-node' })
      );
      this.send({
        type: 'node.hello',
        resumesToolCalls: true,
        confirmsAbort: true,
        supportsMemberQuota: true,
        supportsTurnControls: true,
        supportsUpgrade: Boolean(this.upgradeRoot && nodeCommit),
        commit: nodeCommit,
        upgradeProbation: Boolean(this.draining && !this.stagedUpgrade),
        upgradePending: Boolean(this.upgrading || this.draining || this.upgradeReport),
        hostName: hostname(),
        nodeVersion: process.versions.node,
        name: this.config.name,
        kind: this.config.kind,
        platform: process.platform,
        version: nodeVersion || this.config.appVersion || '2.0.0',
        drivers: [...this.drivers.keys()],
        allowWorkspaceBrowse: Boolean(this.config.allowWorkspaceBrowse),
        supportsWorkspaceAccess: true,
        allowedWorkspaceRoots: this.config.allowedWorkspaceRoots ?? [],
        activeAttempts: [...this.runningAttempts.keys()],
        members: safeMembers
      });

      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'node.ping', ts: Date.now(), activeAttempts: [...this.runningAttempts.keys()] });
          this.flushOutbox();
          this.sendUpgradeReport();
        }
      }, 15_000);
      this.pingTimer.unref?.();
    });

    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'node.welcome') {
        this.canResumeTools = msg.resumesToolCalls === true;
        this.controlPlaneSynced = true;
        if (this.upgradeRoot && process.connected) process.send?.({ type: 'upgrade.welcome', targetCommit: nodeCommit }, () => {});
        this.sendUpgradeReport();
        if (msg.companionKeepalive && typeof msg.companionKeepalive === 'object') {
          this.companionKeepalive = normalizeCompanionKeepalive(msg.companionKeepalive);
        }
        if (msg.companionKeepaliveRevision !== undefined) {
          this.companionKeepaliveRevision = Number(msg.companionKeepaliveRevision) || 0;
        }
        this.send({
          type: 'node.companion_keepalive_ack',
          revision: this.companionKeepaliveRevision,
          prefs: this.getCompanionKeepalive()
        });
        this.onCompanionKeepaliveChanged?.(this.getCompanionKeepalive());
        for (const pending of this.pendingToolCalls.values()) {
          if (!pending.sent || this.canResumeTools) {
            this.send(pending.frame);
            pending.sent = true;
          }
        }
        this.flushOutbox();
        onFirstWelcome?.();
        onFirstWelcome = undefined;
        return;
      }
      void this.handleServerFrame(msg).catch(() => {});
    });

    ws.on('close', () => {
      if (this.ws === ws) {
        if (this.upgradeRoot && process.connected) process.send?.({ type: 'upgrade.disconnected' }, () => {});
        this.cancelApprovals();
        this.ws = null;
        this.controlPlaneSynced = false;
      }
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (!this.stopped) {
        this.scheduleReconnect(onFirstWelcome);
      }
    });

    ws.on('error', () => { /* ws emits close after transport errors; reconnect there. */ });
  }

  private scheduleReconnect(onFirstWelcome?: (err?: Error) => void): void {
    if (this.stopped || this.reconnectTimer) return;
    const delays = [1000, 2000, 5000, 10000, 15000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(onFirstWelcome);
    }, delay);
  }

  private async handleServerFrame(msg: any): Promise<void> {
    const type = String(msg?.type || '');

    if (type === 'node.upgrade') {
      void this.upgrade(msg);
      return;
    }
    if (type === 'node.upgrade_ack') {
      if (this.upgradeReport?.targetCommit === msg.targetCommit) {
        this.upgradeReport = null;
        if (this.upgradeRoot && process.connected) process.send?.({ type: 'upgrade.ack', targetCommit: msg.targetCommit }, () => {});
      }
      return;
    }

    if (type === 'node.ping') {
      this.send({ type: 'node.pong', ts: msg.ts ?? Date.now() });
      return;
    }
    if (type === 'node.pong') return;

    if (type === 'node.companion_keepalive') {
      this.companionKeepalive = normalizeCompanionKeepalive(msg.prefs);
      if (msg.revision !== undefined) {
        this.companionKeepaliveRevision = Number(msg.revision) || this.companionKeepaliveRevision;
      }
      console.log(
        `[duolawork-node] companion keepalive updated (r${this.companionKeepaliveRevision}): deepseekHarness=${this.companionKeepalive.deepseekHarness} grokBot=${this.companionKeepalive.grokBot}`
      );
      this.send({
        type: 'node.companion_keepalive_ack',
        revision: this.companionKeepaliveRevision,
        prefs: this.getCompanionKeepalive()
      });
      this.onCompanionKeepaliveChanged?.(this.getCompanionKeepalive());
      return;
    }

    if (type === 'turn.ack') {
      const attemptId = String(msg.attemptId || '');
      this.canceledWorkspaceAttempts.delete(attemptId);
      const entry = this.outbox.get(attemptId);
      if (entry && !entry.state) {
        this.outbox.set(attemptId, { attemptId, ok: entry.ok, createdAt: entry.createdAt, state: 'acked' });
        this.saveOutbox();
      }
      return;
    }

    if (type === 'turn.tool_result') {
      const callId = String(msg.callId || '');
      const pending = this.pendingToolCalls.get(callId);
      if (!pending) return;
      this.pendingToolCalls.delete(callId);
      clearTimeout(pending.timer);
      if (this.canResumeTools) this.send({ type: 'turn.tool_ack', attemptId: pending.frame.attemptId, callId });
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(String(msg.error || '工具调用被拒绝')));
      return;
    }

    if (type === 'turn.approval_response') {
      const callId = String(msg.callId ?? '');
      const pending = this.pendingApprovals.get(callId);
      if (!pending || pending.attemptId !== msg.attemptId) return;
      this.pendingApprovals.delete(callId);
      clearTimeout(pending.timer);
      pending.resolve(typeof msg.value === 'string' ? msg.value : null);
      return;
    }

    if (type === 'member.quota') {
      const configured = this.config.members.find(member => member.id === msg.memberId);
      if (!configured || isExcludedClaudeVps(configured)) {
        this.send({ type: 'rpc.result', reqId: msg.reqId, ok: true, result: null });
        return;
      }
      const member: MemberRecord = {
        id: configured.id, name: configured.name, platformId: configured.platformId,
        driverKind: configured.localDriverKind, config: configured.config ?? {}, location: 'local',
        status: configured.status ?? 'ready', statusMessage: configured.statusMessage ?? '',
        capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true,
          maxConcurrentRuns: 1, ...configured.capabilities },
        createdAt: '', updatedAt: ''
      };
      try {
        const quota = isMemberQuotaSupported(member) ? await this.resolveDriver(member.driverKind).getQuota?.(member) : null;
        this.send({ type: 'rpc.result', reqId: msg.reqId, ok: true, result: quota ?? null });
      } catch {
        this.send({ type: 'rpc.result', reqId: msg.reqId, ok: false, error: '读取节点额度失败' });
      }
      return;
    }

    if (type === 'member.models') {
      try {
        const member=msg.member as MemberRecord;
        if (isExcludedClaudeVps(member)) throw new Error('此成员未开放模型设置');
        const driver=this.resolveDriver(member.driverKind);
        const result=await driver.listModels?.(member,msg.selectedModel) ?? {models:[]};
        this.send({type:'rpc.result',reqId:msg.reqId,ok:true,result});
      } catch { this.send({type:'rpc.result',reqId:msg.reqId,ok:false,error:'执行端暂时无法读取模型列表'}); }
      return;
    }
    if (type === 'member.check_health') {
      const reqId = String(msg.reqId || '');
      try {
        const member = msg.member as MemberRecord;
        if (isExcludedClaudeVps(member)) {
          this.send({
            type: 'rpc.result',
            reqId,
            ok: true,
            result: { status: 'offline', message: '按所有者规则排除 VPS 订阅 Claude 实例' }
          });
          return;
        }
        const driver = this.resolveDriver(member.driverKind);
        const health =
          driver instanceof ClaudeCliDriver
            ? await driver.checkHealth(member, { deepProbe: true })
            : await driver.checkHealth(member);
        this.send({ type: 'rpc.result', reqId, ok: true, result: health });
      } catch (err) {
        this.send({
          type: 'rpc.result',
          reqId,
          ok: true,
          result: { status: 'offline', message: redactSecrets((err as Error).message) }
        });
      }
      return;
    }

    if (type === 'turn.cancel_approvals') { this.cancelApprovals(String(msg.attemptId||'')); return; }
    if (type === 'session.ensure') {
      const reqId = String(msg.reqId || '');
      try {
        const member = msg.member as MemberRecord;
        if (isExcludedClaudeVps(member)) {
          throw new Error('按所有者规则禁止调用被排除的 VPS Claude 实例');
        }
        const driver = this.resolveDriver(member.driverKind);
        const ensured = await driver.ensureSession({
          attemptId: typeof msg.attemptId === 'string' ? msg.attemptId : undefined,
          onApproval: msg.approvalsEnabled === true ? request => this.requestApproval(String(msg.attemptId),request) : undefined,
          member,
          scopeKey: String(msg.scopeKey || ''),
          cwd: await this.prepareExecution(msg),
          readOnly: msg.readOnly === true,
          workspaceOnly: msg.workspaceOnly === true,
          permissionMode: isPermissionMode(msg.permissionMode) ? msg.permissionMode : undefined,
          existingNativeSessionId: msg.existingNativeSessionId ?? null,
          existingBridgeMeta: msg.existingBridgeMeta ?? null,
          dynamicTools: Array.isArray(msg.dynamicTools) ? msg.dynamicTools : [],
          mcpServers: await this.turnMcpServers(msg, member)
        });
        this.send({ type: 'rpc.result', reqId, ok: true, result: ensured });
      } catch (err) {
        const attemptId=String(msg.attemptId??'');
        await this.workspaceStages?.finish(attemptId,false).catch(()=>{});
        this.executionCwds.delete(attemptId);
        this.send({ type: 'rpc.result', reqId, ok: false, error: redactSecrets((err as Error).message) });
      }
      return;
    }

    if (type === 'turn.dispatch') {
      const attemptId = String(msg.attemptId || '');
      if (!attemptId) return;
      clearTimeout(this.preparedWorkspaceTimers.get(attemptId));
      this.preparedWorkspaceTimers.delete(attemptId);
      if (this.runningAttempts.has(attemptId)) return;

      // Idempotent replay if already completed in local outbox!
      const cached = this.outbox.get(attemptId);
      if (cached) {
        if (!cached.state) this.emitOutboxEntry(cached);
        return;
      }

      if (this.draining) {
        this.recordAndEmitOutbox({ attemptId, ok: false, errorMessage: '执行节点正在切换版本，请稍后重试', createdAt: Date.now() });
        return;
      }
      const member = msg.member as MemberRecord;
      if (isExcludedClaudeVps(member)) {
        this.recordAndEmitOutbox({
          attemptId,
          ok: false,
          errorMessage: '按所有者规则禁止调用被排除的 VPS Claude 实例',
          createdAt: Date.now()
        });
        return;
      }

      const driver = this.resolveDriver(member.driverKind);
      this.outbox.set(attemptId,{attemptId,ok:false,state:'started',createdAt:Date.now()});
      if (!this.saveOutbox()) {
        this.outbox.delete(attemptId);
        this.send({type:'turn.failed',attemptId,errorMessage:'执行节点无法持久化回执，回合尚未启动'});
        return;
      }
      let cwd: string;
      try {
        cwd = await this.prepareExecution(msg);
        if(this.canceledWorkspaceAttempts.has(attemptId))throw new Error('已取消此回合');
      } catch (error) {
        await this.workspaceStages?.finish(attemptId,false).catch(()=>{});
        this.executionCwds.delete(attemptId);
        this.recordAndEmitOutbox({attemptId,ok:false,errorMessage:redactSecrets((error as Error).message),createdAt:Date.now()});
        return;
      }
      this.runningAttempts.set(attemptId, { member, driver, cwd });
      clearTimeout(this.preparedWorkspaceTimers.get(attemptId));
      this.preparedWorkspaceTimers.delete(attemptId);

      const dynamicTools: DynamicToolDefinition[] = Array.isArray(msg.dynamicTools) ? msg.dynamicTools : [];
      const mcp = this.turnMcp;
      let effectiveMcpServers: McpHttpServerConfig[];
      try {
        effectiveMcpServers = await this.turnMcpServers(msg, member);
      } catch (error) {
        await this.workspaceStages?.finish(attemptId,false).catch(()=>{});
        this.executionCwds.delete(attemptId);
        this.runningAttempts.delete(attemptId);
        mcp.release(attemptId);
        this.recordAndEmitOutbox({ attemptId, ok: false, errorMessage: redactSecrets((error as Error).message), createdAt: Date.now() });
        return;
      }
      let imageDelivery: ChatImageDelivery | undefined;
      let structuredDelivery = false;
      const secrets = new TurnSecretFiles();
      const ask = (request: TurnApprovalRequest) => msg.approvalsEnabled === true
        ? this.requestApproval(attemptId, { ...request, title: secrets.redact(request.title), summary: secrets.redact(request.summary),
          detail: request.detail && secrets.redact(request.detail) }) : Promise.resolve(null);
      const callTool = async (toolName: string, args: Record<string, unknown>) => {
        if (toolName === 'user_secret_request') {
          if (!dynamicTools.some(tool => tool.name === toolName)) return Promise.reject(new Error('当前回合没有私密输入权限'));
          return secrets.request(args, ask);
        }
        const result = await this.invokeCloudTool(attemptId, toolName, secrets.args(args));
        if (toolName === 'html_render' || toolName === 'submit_output' && (result as any)?.ok === true) structuredDelivery = true;
        return result;
      };
      mcp.activate(attemptId, async (tool, args) => {
        const receipt = await callTool(tool, args);
        imageDelivery?.toolResult(tool, args, receipt);
        return receipt;
      });

      const incomingImages: TurnImageAttachment[] = Array.isArray(msg.images)
        ? (msg.images as TurnImageAttachment[])
        : [];
      const hydratedImages: TurnImageAttachment[] = [];
      let tempImageDir: string | null = null;
      if (incomingImages.length > 0) {
        tempImageDir = path.join(os.tmpdir(), 'duolawork-chat-images', attemptId.replace(/[^a-zA-Z0-9_-]/g, '_'));
        fs.mkdirSync(tempImageDir, { recursive: true, mode: 0o700 });
        for (let idx = 0; idx < incomingImages.length; idx++) {
          const img = incomingImages[idx];
          if (!img?.dataBase64) continue;
          const safeName = `${idx + 1}-${path.basename(String(img.name || 'image.png')).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')}`;
          const localPath = path.join(tempImageDir, safeName);
          try {
            fs.writeFileSync(localPath, Buffer.from(img.dataBase64, 'base64'), { mode: 0o600 });
            hydratedImages.push({ ...img, localPath });
          } catch {
            hydratedImages.push(img);
          }
        }
      }

      const imagePathNote =
        hydratedImages.length > 0
          ? `\n\n[用户随本条消息附带了 ${hydratedImages.length} 张图片，你可直接查看或用本地读取工具查看：\n${hydratedImages
              .map((img) => `- ${img.name} (${img.mimeType})${img.localPath ? ` 本地路径: ${img.localPath}` : ''}`)
              .join('\n')}\n]`
          : '';
      const promptWithImages = `${String(msg.prompt || '')}${imagePathNote}`;
      const fallbackWithImages =
        typeof msg.fallbackFullPrompt === 'string'
          ? `${msg.fallbackFullPrompt}${imagePathNote}`
          : undefined;

      const cleanupTempImages = () => {
        if (tempImageDir) {
          try {
            fs.rmSync(tempImageDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      };

      void runWithChatImages(driver,
          {
            attemptId,
            allowEmptyReply: msg.allowEmptyReply === true,
            member,
            ...(msg.requireChatDelivery === true ? {hasChatDelivery:()=>structuredDelivery || Boolean(imageDelivery?.hasAttachedImage)} : {}),
            scopeKey: String(msg.scopeKey || ''),
            cwd,
            readOnly: msg.readOnly === true,
            workspaceOnly: msg.workspaceOnly === true,
            permissionMode: isPermissionMode(msg.permissionMode) ? msg.permissionMode : undefined,
            onApproval: ask,
            cancelApprovals: () => this.cancelApprovals(attemptId),
            nativeSessionId: String(msg.nativeSessionId || ''),
            bridgeMeta: msg.bridgeMeta ?? null,
            prompt: promptWithImages,
            fallbackFullPrompt: fallbackWithImages,
            timeoutMs: typeof msg.timeoutMs === 'number' ? msg.timeoutMs : 900_000,
            dynamicTools,
            mcpServers: effectiveMcpServers,
            ...(hydratedImages.length > 0 ? { images: hydratedImages } : {}),
            onToolCall: callTool
          },
          (rawEvent) => {
            const ev = secrets.event(rawEvent);
            if (ev.kind === 'started') {
              this.send({ type: 'turn.started', attemptId });
            } else if (ev.kind === 'progress') {
              this.send({ type: 'turn.progress', attemptId });
            } else if (ev.kind === 'activity' && ev.phase) {
              this.send({ type: 'turn.activity', attemptId, phase: ev.phase });
            } else if (ev.kind === 'delta' && ev.text) {
              this.send({ type: 'turn.delta', attemptId, text: ev.text });
            } else if (ev.kind === 'tool' && ev.toolName) {
              this.send({
                type: 'turn.tool_trace',
                attemptId,
                toolId: ev.toolId,
                name: ev.toolName,
                summary: ev.toolSummary,
                status: ev.toolStatus
              });
            }
          },
          (delivery) => {
            imageDelivery = delivery;
          }
        )
        .then(async (res) => {
          if (!msg.allowEmptyReply) requireTurnReply(res.text);
          const allowed = !msg.workspace?.root || await allowedWorkspaceDirectory(this.config.allowedWorkspaceRoots??[],msg.workspace.root).then(()=>true,()=>false);
          const publishedFiles = await this.workspaceStages?.finish(attemptId,allowed) ?? [];
          this.executionCwds.delete(attemptId);
          const text = secrets.redact(res.text) + (!allowed ? '\n\n项目目录授权已变化，本轮草稿已保留在 '+cwd : '');
          await secrets.close();
          this.cancelApprovals(attemptId);
          this.runningAttempts.delete(attemptId);
          mcp.release(attemptId);
          cleanupTempImages();
          this.recordAndEmitOutbox({
            attemptId,
            ok: true,
            text,
            nativeSessionId: res.nativeSessionId,
            nativeTurnId: res.nativeTurnId,
            sessionReset: res.sessionReset,
            bridgeMeta: res.bridgeMeta ? JSON.parse(secrets.redact(JSON.stringify(res.bridgeMeta))) : undefined,
            completionState: res.completionState,
            publishedFiles,
            providerUsage: res.providerUsage,
            createdAt: Date.now()
          });
        })
        .catch(async (err) => {
          await this.workspaceStages?.finish(attemptId,false).catch(()=>{});
          this.executionCwds.delete(attemptId);
          const errorMessage = redactSecrets(secrets.redact((err as Error).message || '节点执行失败'));
          await secrets.close().catch(() => {});
          this.cancelApprovals(attemptId);
          this.runningAttempts.delete(attemptId);
          mcp.release(attemptId);
          cleanupTempImages();
          this.recordAndEmitOutbox({
            attemptId,
            ok: false,
            errorMessage,
            createdAt: Date.now()
          });
        });
      return;
    }

    if (type === 'turn.steer') {
      const attemptId = String(msg.attemptId ?? '');
      const running = this.runningAttempts.get(attemptId);
      const result = running?.driver.steerTurn
        ? await running.driver.steerTurn(running.member, { id: attemptId } as any, String(msg.text ?? ''), String(msg.clientMessageId ?? ''))
          .catch(() => 'delivery_unconfirmed')
        : running ? 'stop_and_send' : 'queued';
      this.send({ type: 'rpc.result', reqId: msg.reqId, ok: true, result });
      return;
    }

    if (type === 'turn.abort') {
      const attemptId = String(msg.attemptId || '');
      const running = this.runningAttempts.get(attemptId);
      this.canceledWorkspaceAttempts.add(attemptId);
      if (!running && this.executionCwds.has(attemptId)) {
        await this.workspaceStages?.finish(attemptId,false).catch(()=>{});
        this.executionCwds.delete(attemptId);
      }
      const stopped = running
        ? await running.driver.abortTurn(running.member, { id: attemptId } as any).catch(() => false)
        : false;
      if (msg.reqId) this.send({ type: 'rpc.result', reqId: msg.reqId, ok: true, result: stopped });
      return;
    }

    if (type === 'turn.reconcile') {
      const reqId = String(msg.reqId || '');
      const attemptId = String(msg.attemptId || '');
      if (this.runningAttempts.has(attemptId)) {
        this.send({ type: 'rpc.result', reqId, ok: true, result: { state: 'still_running' } });
        return;
      }
      const cached = this.outbox.get(attemptId);
      if (cached) {
        if (cached.state === 'acked') {
          this.send({ type: 'rpc.result', reqId, ok: true, result: { state: 'not_found' } });
          return;
        }
        if (cached.ok) {
          this.send({
            type: 'rpc.result',
            reqId,
            ok: true,
            result: {
              state: 'completed',
              text: cached.text ?? '',
              nativeSessionId: cached.nativeSessionId ?? null,
              nativeTurnId: cached.nativeTurnId ?? null,
              bridgeMeta: cached.bridgeMeta,
              completionState: cached.completionState,
              publishedFiles: cached.publishedFiles,
              providerUsage: cached.providerUsage
            }
          });
        } else {
          this.send({
            type: 'rpc.result',
            reqId,
            ok: true,
            result: { state: 'failed', errorMessage: cached.errorMessage || '节点执行失败' }
          });
        }
        return;
      }
      this.send({ type: 'rpc.result', reqId, ok: true, result: { state: 'not_found' } });
      return;
    }

    if (['fs.list_dir','fs.mkdir','fs.workmate_read','fs.workmate_write','fs.read_file','member.probe_workspace','node.update_workspace_roots'].includes(type)) {
      const reqId = String(msg.reqId || '');
      try {
        if (type === 'node.update_workspace_roots') {
          if (this.config.lockWorkspaceRoots || !this.config.configPath) throw new Error('此节点的项目根目录由本机管理');
          const roots = await validateWorkspaceRoots(msg.allowedWorkspaceRoots);
          const configFile = this.config.configPath;
          const stored = JSON.parse(await fs.promises.readFile(configFile,'utf8'));
          const next = {...stored,allowedWorkspaceRoots:roots,allowWorkspaceBrowse:msg.allowWorkspaceBrowse===true};
          const temporary = configFile + '.' + randomUUID() + '.tmp';
          try {
            const file=await fs.promises.open(temporary,'wx',0o600);
            try { await file.writeFile(JSON.stringify(next,null,2)+'\n'); await file.sync(); } finally { await file.close(); }
            await fs.promises.rename(temporary,configFile);
          } finally { await fs.promises.rm(temporary,{force:true}); }
          this.config.allowedWorkspaceRoots = roots;
          this.config.allowWorkspaceBrowse = next.allowWorkspaceBrowse;
          this.send({type:'node.hello',allowWorkspaceBrowse:next.allowWorkspaceBrowse,allowedWorkspaceRoots:roots});
          this.send({type:'rpc.result',reqId,ok:true,result:{allowedWorkspaceRoots:roots,allowWorkspaceBrowse:next.allowWorkspaceBrowse}});
          return;
        }
        if (!this.config.allowWorkspaceBrowse) throw new Error('此执行节点尚未开放项目目录');
        const roots = this.config.allowedWorkspaceRoots ?? [];
        const member = msg.memberId ? this.config.members.find(member=>member.id===msg.memberId) : undefined;
        if (msg.memberId && !member) throw new Error('执行节点没有此成员');
        if (type === 'fs.workmate_read' || type === 'fs.workmate_write') {
          if (!member) throw new Error('缺少文件操作的执行成员');
          const root = await allowedWorkspaceDirectory(roots,String(msg.root ?? ''));
          if (!(await probeMemberWorkspace({config:member.config ?? {}},[root]))[0]) throw new Error('当前执行账号无法访问该项目');
          const result = type === 'fs.workmate_read'
            ? msg.path ? describeWorkMateFile(root,String(msg.path)) : {files:listWorkMateFiles(root)}
            : await this.stages().edit(root,()=>writeWorkMateFile(root,String(msg.path ?? ''),typeof msg.baseSha256==='string'?msg.baseSha256:null,
                typeof msg.content==='string'?msg.content:'',member.name,undefined,true));
          this.send({type:'rpc.result',reqId,ok:true,result});
          return;
        }
        if (type === 'fs.read_file') {
          if (!member) throw new Error('缺少文件操作的执行成员');
          const root = await allowedWorkspaceDirectory(roots, String(msg.root ?? ''));
          if (!(await probeMemberWorkspace({config: member.config ?? {}}, [root]))[0]) throw new Error('当前执行账号无法访问该项目');
          const raw = String(msg.path ?? '').trim();
          const resolveCandidate = (p: string) => (path.isAbsolute(p) ? p : path.resolve(root, p));
          let canonical: string;
          try {
            canonical = await fs.promises.realpath(resolveCandidate(raw));
          } catch (err) {
            let decoded = '';
            if (raw.includes('%')) {
              try { decoded = decodeURIComponent(raw); } catch { decoded = ''; }
            }
            if (!decoded) throw err;
            canonical = await fs.promises.realpath(resolveCandidate(decoded));
          }
          if (!isPathWithinRoot(root, canonical)) throw new Error('文件路径超出当前工作目录');
          const stat = await fs.promises.stat(canonical);
          if (!stat.isFile()) throw new Error('目标不是文件');
          if (stat.size > 20 * 1024 * 1024) throw new Error('远端预览仅支持 20 MiB 以内文件');
          const buf = await fs.promises.readFile(canonical);
          this.send({type:'rpc.result', reqId, ok:true, result:{ name: path.basename(canonical), sizeBytes: stat.size, dataBase64: buf.toString('base64') }});
          return;
        }
        if (type === 'member.probe_workspace') {
          const directory = await allowedWorkspaceDirectory(roots,String(msg.path ?? ''));
          const [accessible] = await probeMemberWorkspace({config:member?.config ?? {}},[directory]);
          this.send({type:'rpc.result',reqId,ok:true,result:accessible});
          return;
        }
        if (type === 'fs.mkdir') {
          const parent = await allowedWorkspaceDirectory(roots,String(msg.parentPath ?? ''));
          const name = validateFolderName(msg.name);
          const [accessible] = await probeMemberWorkspace({config:member?.config ?? {}},[parent]);
          if (!accessible) throw new Error('当前执行账号无法在此目录创建文件夹');
          const directory = path.join(parent,name);
          await fs.promises.mkdir(directory,{mode:0o770});
          const [createdAccess] = await probeMemberWorkspace({config:member?.config ?? {}},[directory]);
          if (!createdAccess) {
            await fs.promises.rmdir(directory);
            throw new Error('新目录没有继承当前执行账号的权限，请调整项目根目录的共享组权限');
          }
          this.send({type:'rpc.result',reqId,ok:true,result:{path:await fs.promises.realpath(directory),created:true}});
          return;
        }
        const result = await listNodeWorkspaceDirectory(roots,String(msg.targetPath ?? ''));
        if (member) {
          const directories = result.entries.filter(entry=>entry.kind==='dir');
          const accessible = await probeMemberWorkspace({config:member.config ?? {}},[result.root,...directories.map(entry=>path.join(result.root,entry.name))]);
          directories.forEach((entry,index)=>{ entry.accessible=accessible[index+1]; });
          this.send({type:'rpc.result',reqId,ok:true,result:{...result,accessible:accessible[0]}});
        } else this.send({type:'rpc.result',reqId,ok:true,result});
      } catch (error) {
        this.send({type:'rpc.result',reqId,ok:false,error:redactSecrets((error as Error).message)});
      }
      return;
    }
  }

  private invokeCloudTool(
    attemptId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error('执行节点已停止'));
    let effectiveArgs: Record<string, unknown> = args;
    if (
      (toolName === 'space_save_file' || toolName === 'chat_attach_image') &&
      typeof args.localPath === 'string' &&
      args.localPath.trim() &&
      !args.dataBase64 &&
      args.content === undefined
    ) {
      try {
        const cwd = this.runningAttempts.get(attemptId)?.cwd;
        if (!cwd) throw new Error('回合工作目录不可用');
        const resolved = path.resolve(cwd, args.localPath.trim());
        const b64 = readTurnExport(resolved, cwd).toString('base64');
        const nextArgs: Record<string, unknown> = {
          ...args,
          name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : path.basename(resolved),
          dataBase64: b64
        };
        delete nextArgs.localPath;
        effectiveArgs = nextArgs;
      } catch (err) {
        return Promise.reject(new Error(`读取本地文件失败: ${(err as Error).message}`));
      }
    }
    const callId = `tc_${randomUUID().slice(0, 12)}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingToolCalls.delete(callId);
        reject(new Error(`云端工具调用超时: ${toolName}`));
      }, 60_000);
      timer.unref?.();
      const frame = { type: 'turn.tool_call', callId, attemptId, toolName, args: effectiveArgs };
      const sent = this.ws?.readyState === WebSocket.OPEN;
      this.pendingToolCalls.set(callId, { resolve, reject, timer, frame, sent });
      if (sent) this.send(frame);
    });
  }

  private resolveDriver(kind: DriverKind | string): AgentDriver {
    const d = this.drivers.get(kind);
    if (!d) throw new Error(`节点不支持该本地驱动类型: ${kind}`);
    return d;
  }

  private requestApproval(attemptId: string, request: TurnApprovalRequest) {
    if (!this.isControlPlaneConnected()) return Promise.resolve(null);
    if (request.kind === 'secret') {
      const server = new URL(this.config.serverUrl);
      if (!['https:', 'wss:'].includes(server.protocol) && !['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname)) {
        return Promise.resolve(null);
      }
    }
    const callId = randomUUID();
    return new Promise<string | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(callId);
        resolve(null);
      }, 610_000).unref();
      this.pendingApprovals.set(callId, { attemptId, resolve, timer });
      this.send({ type: 'turn.approval_request', attemptId, callId, request });
    });
  }

  private cancelApprovals(attemptId?: string) {
    for (const [id, pending] of this.pendingApprovals) {
      if (attemptId && attemptId !== pending.attemptId) continue;
      clearTimeout(pending.timer);
      this.pendingApprovals.delete(id);
      pending.resolve(null);
    }
  }

  private workingDirectory(cwd: unknown, scopeKey: unknown): string {
    const requested = typeof cwd === 'string' ? cwd : '';
    const segments = requested.split(/[\\/]/);
    if (['duolawork-v2-workspaces','duolawork-v2-steps','duolawork-v2-leads'].some(segment=>segments.includes(segment))) {
      const approved = this.config.allowedWorkspaceRoots?.[0];
      const root = this.config.managedWorkspaceRoot ? path.join(this.config.managedWorkspaceRoot,'scratch') : path.join(os.tmpdir(),'duolawork-node-workspaces');
      const scope = createHash('sha256').update(String(scopeKey??'default')).digest('hex').slice(0,32);
      const directory = path.join(root,scope);
      fs.mkdirSync(directory,{recursive:true,mode:0o770});
      fs.chmodSync(directory,0o770);
      return fs.realpathSync(directory);
    }
    if (!this.config.allowWorkspaceBrowse || !path.isAbsolute(requested)) throw new Error('执行目录未授权');
    const canonical = fs.realpathSync(requested);
    const roots = (this.config.allowedWorkspaceRoots??[]).flatMap(root=> {
      try { return [fs.realpathSync(root)]; } catch { return []; }
    });
    if (!roots.some(root=>isPathWithinRoot(root,canonical))) throw new Error('执行目录已移出此节点的项目范围');
    return canonical;
  }

  private async prepareExecution(msg: any): Promise<string> {
    const attemptId = String(msg.attemptId??'');
    if (this.executionCwds.has(attemptId)) return this.executionCwds.get(attemptId)!;
    if (this.preparingWorkspaces.has(attemptId)) return this.preparingWorkspaces.get(attemptId)!;
    const preparing = (async ()=> {
      const cwd = this.workingDirectory(msg.cwd,msg.scopeKey);
      if(this.canceledWorkspaceAttempts.has(attemptId))throw new Error('已取消此回合');
      const member = this.config.members.find(member=>member.id===msg.member?.id);
      if (!member) throw new Error('执行成员未在节点注册');
      const [accessible] = await probeMemberWorkspace({config:member.config??{}},[cwd]);
      if (!accessible) throw new Error('当前 Agent 执行账号无法访问所选目录');
      if (attemptId && msg.workspace?.kind==='bound') {
        const allowed = await allowedWorkspaceDirectory(this.config.allowedWorkspaceRoots??[],cwd);
        const stageRoot = path.join(this.config.managedWorkspaceRoot ?? path.join(os.homedir(),'.duolawork-node'),'stages');
        const stages = this.stages();
        const prepared = await stages.prepare(attemptId,allowed,msg.workspace.shared===true,msg.readOnly===true,
          String(msg.member.name??'agent'),stageRoot);
        const [stageAccess] = await probeMemberWorkspace({config:member.config??{}},[prepared]);
        if (!stageAccess) {
          await stages.finish(attemptId,false);
          throw new Error('独立工作区未继承执行账号权限，原文件已保留');
        }
        if(this.canceledWorkspaceAttempts.has(attemptId)){await stages.finish(attemptId,false);throw new Error('已取消此回合');}
        this.executionCwds.set(attemptId,prepared);
        this.expirePreparedWorkspace(attemptId);
        return prepared;
      }
      if (attemptId) this.executionCwds.set(attemptId,cwd);
      if (attemptId) this.expirePreparedWorkspace(attemptId);
      return cwd;
    })();
    this.preparingWorkspaces.set(attemptId,preparing);
    try { return await preparing; } finally { this.preparingWorkspaces.delete(attemptId); }
  }

  private stages() {
    return this.workspaceStages ??= new NodeWorkspaceStages(this.config.outboxPath
      ? path.join(path.dirname(this.config.outboxPath),'workspace-stages.sqlite') : ':memory:');
  }

  private expirePreparedWorkspace(attemptId:string) {
    clearTimeout(this.preparedWorkspaceTimers.get(attemptId));
    const timer=setTimeout(()=>{
      this.preparedWorkspaceTimers.delete(attemptId);
      if (this.runningAttempts.has(attemptId) || this.preparingWorkspaces.has(attemptId)) return;
      this.executionCwds.delete(attemptId);
      void this.workspaceStages?.finish(attemptId,false).catch(()=>{});
    },120_000);
    timer.unref();
    this.preparedWorkspaceTimers.set(attemptId,timer);
  }

  private recordAndEmitOutbox(entry: OutboxEntry): void {
    this.outbox.set(entry.attemptId, entry);
    this.saveOutbox();
    this.emitOutboxEntry(entry);
  }

  private emitOutboxEntry(entry: OutboxEntry): void {
    if (entry.ok) {
      this.send({
        type: 'turn.completed',
        attemptId: entry.attemptId,
        text: entry.text ?? '',
        nativeSessionId: entry.nativeSessionId ?? '',
        nativeTurnId: entry.nativeTurnId ?? null,
        sessionReset: entry.sessionReset ?? false,
        bridgeMeta: entry.bridgeMeta,
        completionState: entry.completionState,
        publishedFiles: entry.publishedFiles,
        providerUsage: entry.providerUsage
      });
    } else {
      this.send({
        type: 'turn.failed',
        attemptId: entry.attemptId,
        errorMessage: entry.errorMessage || '节点执行失败'
      });
    }
  }

  private flushOutbox(): void {
    const cutoff = Date.now() - OUTBOX_TTL_MS;
    let mutated = false;
    for (const [id, entry] of this.outbox.entries()) {
      if (entry.createdAt < cutoff) {
        this.outbox.delete(id);
        mutated = true;
        continue;
      }
      if (!entry.state) this.emitOutboxEntry(entry);
    }
    if (mutated) this.saveOutbox();
  }

  private loadOutbox(): void {
    if (!this.outboxPath || !fs.existsSync(this.outboxPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.outboxPath, 'utf8')) as OutboxEntry[];
      const cutoff = Date.now() - OUTBOX_TTL_MS;
      for (const e of raw) {
        if (e?.attemptId && e.createdAt >= cutoff) {
          this.outbox.set(e.attemptId, e.state === 'started'
            ? { attemptId: e.attemptId, ok: false, createdAt: e.createdAt,
                errorMessage: '节点进程重启时该轮尚未生成回执，原回合不会自动重做' }
            : e);
        }
      }
    } catch {
      throw new Error('执行节点回执文件无法读取，已停止以避免重复运行');
    }
  }

  private saveOutbox(): boolean {
    if (!this.outboxPath) return true;
    const temporary = this.outboxPath + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.outboxPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify([...this.outbox.values()]), { mode: 0o600, flush: true });
      fs.renameSync(temporary, this.outboxPath);
      return true;
    } catch {
      console.error('[duolawork-node] unable to persist outbox');
      return false;
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}

const execFileAsync = promisify(execFile);

async function isMacProcessRunning(pattern: string): Promise<boolean> {
  try {
    await execFileAsync('/usr/bin/pgrep', ['-f', pattern], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function ensureMacCompanionApps(
  prefs: CompanionKeepalivePrefs = DEFAULT_COMPANION_KEEPALIVE,
  deps?: {
    platform?: string;
    existsSync?: (p: string) => boolean;
    isRunning?: (pattern: string) => Promise<boolean>;
    launch?: (args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
  }
): Promise<{ launched: string[] }> {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'darwin') return { launched: [] };
  const normalized = normalizeCompanionKeepalive(prefs);
  if (!normalized.grokBot && !normalized.deepseekHarness) return { launched: [] };

  const exists = deps?.existsSync ?? fs.existsSync;
  const checkRunning = deps?.isRunning ?? isMacProcessRunning;
  const launchApp =
    deps?.launch ??
    (async (args: string[], env: NodeJS.ProcessEnv) => {
      await execFileAsync('/usr/bin/open', args, { env, timeout: 10_000 });
    });

  const proxyEnv = resolveLocalProxyEnv();
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  const launched: string[] = [];

  if (normalized.grokBot) {
    const grokApp = '/Applications/Grok Bot.app';
    if (exists(grokApp)) {
      const running = await checkRunning('/Applications/Grok Bot.app/Contents/MacOS/Grok Bot');
      if (!running) {
        try {
          await launchApp(['-g', '-j', grokApp], cleanEnv);
          launched.push('Grok Bot.app');
          console.log('[duolawork-node] companion keepalive launched Grok Bot.app in background');
        } catch {
          // non-fatal
        }
      }
    }
  }

  if (normalized.deepseekHarness) {
    const dshApp = '/Applications/DeepSeek Harness.app';
    if (exists(dshApp)) {
      const running = await checkRunning('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
      if (!running) {
        try {
          const openArgs = ['-g', '-j'];
          const httpProxy = proxyEnv.HTTP_PROXY || proxyEnv.http_proxy || '';
          const httpsProxy = proxyEnv.HTTPS_PROXY || proxyEnv.https_proxy || httpProxy;
          if (httpProxy) {
            openArgs.push('--env', `HTTP_PROXY=${httpProxy}`);
          }
          if (httpsProxy) {
            openArgs.push('--env', `HTTPS_PROXY=${httpsProxy}`);
          }
          openArgs.push('--env', 'NO_PROXY=127.0.0.1,localhost,::1');
          openArgs.push(dshApp);
          await launchApp(openArgs, cleanEnv);
          launched.push('DeepSeek Harness.app');
          console.log('[duolawork-node] companion keepalive launched DeepSeek Harness.app in background');
        } catch {
          // non-fatal
        }
      }
    }
  }

  return { launched };
}

// Standalone CLI entrypoint: `node dist/node-runner/index.mjs [--config /path/to/node.json]`
async function runCliIfMain(): Promise<void> {
  let isMain = false;
  if (process.argv[1]) {
    try {
      const realArg = fs.realpathSync(process.argv[1]);
      isMain =
        import.meta.url === pathToFileURL(realArg).href ||
        import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
    } catch {
      isMain = import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
    }
  }
  if (!isMain) return;

  const args = process.argv.slice(2);
  const hooksFile = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
  if (args[0] === 'retire-legacy-hooks') {
    const result = readLegacyAgyHooks(hooksFile, args.includes('--apply'));
    console.log(JSON.stringify({ matchingHooks: result.removed, applied: Boolean(result.backup), backup: result.backup }));
    return;
  }
  const configIdx = args.indexOf('--config');
  const configPath =
    (configIdx >= 0 && args[configIdx + 1]) ||
    process.env.DUOLAWORK_NODE_CONFIG ||
    path.join(os.homedir(), '.config', 'duolawork-node', 'config.json');

  if (args[0] === 'pair') {
    const serverIdx = args.indexOf('--server');
    const codeIdx = args.indexOf('--code');
    const nameIdx = args.indexOf('--name');
    const kindIdx = args.indexOf('--kind');
    const serverUrl = (serverIdx >= 0 ? args[serverIdx + 1] : '').replace(/\/+$/, '');
    const code = args.includes('--code-stdin') ? fs.readFileSync(0, 'utf8').trim() : codeIdx >= 0 ? args[codeIdx + 1] : '';
    const name = nameIdx >= 0 ? args[nameIdx + 1] : os.hostname();
    const kind = kindIdx >= 0 && args[kindIdx + 1] === 'cloud' ? 'cloud' : 'local';
    if (!serverUrl || !code) {
      console.error('用法: duolawork-node pair --server https://work.manyaitool.com --code 123456 [--name 节点名] [--kind local|cloud]');
      process.exit(1);
    }
    const res = await fetch(`${serverUrl}/api/v2/nodes/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name, kind, platform: process.platform })
    });
    const data = (await res.json()) as any;
    if (!res.ok) {
      console.error('配对失败:', data?.message || data?.error || res.status);
      process.exit(1);
    }
    const cfg: NodeRunnerConfig = {
      serverUrl,
      nodeToken: data.nodeToken,
      name: data.node.name,
      kind: data.node.kind,
      allowWorkspaceBrowse: true,
      allowedWorkspaceRoots: kind === 'local' ? [os.homedir()] : [path.join(os.homedir(), 'duolawork-workspaces')],
      outboxPath: path.join(path.dirname(configPath), 'outbox.json'),
      members: args.includes('--discover') ? discoverLocalAgents({ probeAuth: false }).candidates
        .flatMap((candidate): NodeHelloMember[] => {
          if (!candidate.binaryPath || kind === 'cloud' && candidate.id === 'claude') return [];
          const driver = candidate.driverKind as NodeHelloMember['localDriverKind'];
          return [{
            id: data.node.id + '_' + candidate.id,
            name: `${data.node.name} · ${candidate.binaryName}`,
            platformId: candidate.platformId,
            localDriverKind: driver,
            status: candidate.status === 'ready' ? 'ready' : 'auth_required',
            statusMessage: candidate.hint,
            capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
            config: { command: candidate.binaryPath,
              ...(driver === 'acp-stdio' ? { args: resolveDefaultAcpArgs(candidate.binaryPath) } : {}) }
          }];
        }) : []
    };
    const workspaceRoots = args.flatMap((arg,index) => arg === '--workspace-root' && args[index+1] ? [path.resolve(args[index+1])] : []);
    if (workspaceRoots.length) cfg.allowedWorkspaceRoots = workspaceRoots;
    for (const root of cfg.allowedWorkspaceRoots ?? []) fs.mkdirSync(root,{recursive:true,mode:0o770});
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    console.log(`节点配对成功: ${data.node.id} (${data.node.name}) -> 配置已保存至 ${configPath}`);
    return;
  }

  if (!fs.existsSync(configPath)) {
    console.error(`未找到节点配置文件: ${configPath}（请先运行 pair 子命令完成配对）`);
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as NodeRunnerConfig;
  if (cfg.members.some(member => member.localDriverKind === 'acp-stdio' &&
      path.basename(String(member.config?.command || 'agy')) === 'agy')) {
    try {
      if (readLegacyAgyHooks(hooksFile).removed) {
        console.warn('[duolawork-node] AGY has legacy DuolaWork hooks. Inspect with retire-legacy-hooks, then run with --apply.');
      }
    } catch {
      console.warn('[duolawork-node] Unable to inspect AGY hooks; check the runtime hook configuration.');
    }
  }
  if (!cfg.outboxPath) {
    cfg.outboxPath = path.join(path.dirname(configPath), 'outbox.json');
  }
  cfg.configPath = configPath;
  const runner = new DuolaWorkNodeRunner(cfg);
  runner.bindUpgradeSupervisor();
  let companionTimer: NodeJS.Timeout | null = null;
  runner.onCompanionKeepaliveChanged = () => {
    if (process.platform === 'darwin' && cfg.kind === 'local') {
      void runner.runCompanionKeepaliveCheck();
    }
  };
  await runner.start();
  console.log(`[duolawork-node] connected to ${cfg.serverUrl} as "${cfg.name}" (${cfg.kind})`);
  if (process.platform === 'darwin' && cfg.kind === 'local') {
    void runner.runCompanionKeepaliveCheck();
    companionTimer = setInterval(() => {
      void runner.runCompanionKeepaliveCheck();
    }, 3 * 60_000);
    companionTimer.unref?.();
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (companionTimer) clearInterval(companionTimer);
      void runner.close().finally(() => process.exit(0));
    });
  }
}

void runCliIfMain();
