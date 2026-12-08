import type { NodeUpgrade } from '../node-runner/updater.js';
import type { NodeUpgradeState } from '../shared/types.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { CloudAuthManager } from './auth.js';
import { sha256Hex } from './auth.js';
import type { DuolaWorkDatabase } from './db.js';
import { emptyUnobservableUsage, redactSecrets, type EnsuredSession, type ReconcileResult, type SessionBindingInput, type SteerResult, type TurnDispatchInput, type TurnExecutionResult, type TurnStreamEvent } from './drivers/types.js';
import {
  DEFAULT_COMPANION_KEEPALIVE,
  isExcludedClaudeVps,
  normalizeCompanionKeepalive,
  turnPhases,
  type CompanionKeepaliveNodeSync,
  type CompanionKeepalivePrefs,
  type CompanionKeepaliveStatus,
  type ExecutionNodeRecord,
  type MemberCapabilities,
  type MemberQuotaSnapshot,
  type MemberRecord,
  type ProviderUsageMetrics,
  type WorkspaceFileEntry
} from '../shared/types.js';

interface PendingRpc {
  nodeId: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveNodeTurn {
  deadline: number;
  nodeId: string;
  attemptId: string;
  onEvent?: (ev: TurnStreamEvent) => void;
  disconnected?: boolean;
  toolReceipts: Map<string, Promise<Record<string, unknown>>>;
  onToolCall?: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  onApproval?: TurnDispatchInput['onApproval'];
  approvalCalls: Set<string>;
  resolve: (res: TurnExecutionResult) => void;
  reject: (err: Error) => void;
}

interface LiveNodeSocket {
  resumesToolCalls?: boolean;
  confirmsAbort?: boolean;
  supportsMemberQuota?: boolean;
  supportsTurnControls?: boolean;
  nodeId: string;
  ws: WebSocket;
  lastPongAt: number;
  connectedAt: string;
  pingAt?: number;
  latency?: number;
  activeAttempts?: Set<string>;
  supportsUpgrade?: boolean;
}

export interface NodeHelloMember {
  id: string;
  name: string;
  platformId: string;
  localDriverKind: 'codex-app-server' | 'claude-cli' | 'acp-stdio' | 'mock';
  capabilities?: Partial<MemberCapabilities>;
  status?: MemberRecord['status'];
  statusMessage?: string;
  config?: Record<string, unknown>;
}

export class ExecutionNodeHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 40 * 1024 * 1024 });
  private readonly liveSockets = new Map<string, LiveNodeSocket>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly activeTurns = new Map<string, ActiveNodeTurn>();
  private readonly bindingApprovals = new Map<string, {nodeId:string;onApproval:NonNullable<SessionBindingInput['onApproval']>;approvalCalls:Set<string>}>();
  private readonly keepaliveAcks = new Map<
    string,
    { revision: number; prefs: CompanionKeepalivePrefs; ackedAt: string }
  >();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  public requiredCommit = '';
  public onNodeHeartbeat?: () => void;

  private upgradeOf(nodeId: string) {
    return this.db.getSetting<{ state: NodeUpgradeState; target: string; updatedAt: number }>(
      'node.upgrade.' + nodeId, { state: 'idle', target: '', updatedAt: 0 });
  }

  public requestUpgrade(nodeId: string, issue: () => NodeUpgrade) {
    const live = this.liveSockets.get(nodeId);
    const node = this.getNode(nodeId);
    if (!node || !node.supportsUpgrade || !live?.supportsUpgrade || !this.isNodeOnline(nodeId)) {
      throw new Error('执行节点离线或尚未启用监督启动器');
    }
    if (!this.requiredCommit || node.commit === this.requiredCommit) throw new Error('执行节点已是当前版本');
    if (this.isUpgrading(nodeId) || (node.upgradeState === 'downloading' && Date.now() - this.upgradeOf(nodeId).updatedAt < 90_000)) {
      throw new Error('执行节点已在升级');
    }
    const manifest = issue();
    this.setUpgrade(nodeId, 'downloading', manifest.targetCommit);
    this.sendFrame(live.ws, { type: 'node.upgrade', ...manifest });
    return this.getNode(nodeId);
  }

  private isUpgrading(nodeId: string) {
    const current = this.upgradeOf(nodeId);
    return current.state === 'draining' || current.state === 'restarting';
  }

  private setUpgrade(nodeId: string, state: NodeUpgradeState, target: string) {
    this.db.setSetting('node.upgrade.' + nodeId, { state, target, updatedAt: Date.now() });
    this.onNodesChanged?.(this.listNodes());
  }

  public onNodesChanged?: (nodes: ExecutionNodeRecord[]) => void;
  public onMembersChanged?: () => void;
  public onCompanionKeepaliveChanged?: (status: CompanionKeepaliveStatus) => void;
  public onReplayedAttemptResult?: (payload: {
    attemptId: string;
    ok: boolean;
    text?: string;
    nativeSessionId?: string | null;
    nativeTurnId?: string | null;
    bridgeMeta?: TurnExecutionResult['bridgeMeta'];
    completionState?: TurnExecutionResult['completionState'];
    publishedFiles?: TurnExecutionResult['publishedFiles'];
    providerUsage?: ProviderUsageMetrics;
    errorMessage?: string;
  }) => void;

  constructor(
    private readonly db: DuolaWorkDatabase,
    private readonly auth: CloudAuthManager
  ) {}

  public attachToServer(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/api/v2/nodes/ws') return;
      this.handleUpgrade(req, socket, head);
    });

    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        const now = Date.now();
        for (const [nodeId, live] of this.liveSockets.entries()) {
          if (now - live.lastPongAt > 45_000) {
            try {
              live.ws.terminate();
            } catch {
              // ignore
            }
            this.handleDisconnect(nodeId, live.ws);
            continue;
          }
          if (live.ws.readyState === WebSocket.OPEN) {
            live.pingAt = now;
            this.sendFrame(live.ws, { type: 'node.ping', ts: now });
          }
        }
        this.onNodeHeartbeat?.();
      }, 15_000);
      this.heartbeatTimer.unref?.();
    }
  }

  public close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error('NODE_HUB_CLOSED'));
    }
    this.pendingRpcs.clear();
    for (const [, turn] of this.activeTurns) {
      turn.reject(new Error('SHUTDOWN'));
    }
    this.activeTurns.clear();
    for (const [, live] of this.liveSockets) {
      try {
        live.ws.close();
      } catch {
        // ignore
      }
    }
    this.liveSockets.clear();
    this.wss.close();
  }

  public createPairingCode(input?: { name?: string; kind?: 'cloud' | 'local' }): {
    code: string;
    expiresAt: string;
  } {
    return this.auth.createMagicCode('node_pair', {
      suggestedName: input?.name?.trim() || undefined,
      kind: input?.kind === 'cloud' ? 'cloud' : 'local'
    });
  }

  public pairNode(input: {
    code: string;
    ip?: string;
    name?: string;
    kind?: 'cloud' | 'local';
    platform?: string;
    appVersion?: string;
    capabilities?: ExecutionNodeRecord['capabilities'];
  }): { node: ExecutionNodeRecord; nodeToken: string } {
    const payload = this.auth.consumeMagicCode('node_pair', input.code, input.ip || 'unknown');
    if (!payload) {
      const err = new Error('节点配对码无效或已过期');
      (err as any).statusCode = 401;
      throw err;
    }

    const kind: 'cloud' | 'local' =
      input.kind === 'cloud' || payload.kind === 'cloud' ? 'cloud' : 'local';
    const nodeId = `node_${kind}_${randomUUID().slice(0, 10)}`;
    const rawToken = `dwn_${randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(rawToken);
    const now = new Date().toISOString();
    const name =
      String(input.name || payload.suggestedName || (kind === 'cloud' ? '云端执行节点' : '本地执行节点')).trim();
    const caps: ExecutionNodeRecord['capabilities'] = {
      drivers: Array.isArray(input.capabilities?.drivers) ? input.capabilities!.drivers : [],
      allowWorkspaceBrowse: Boolean(input.capabilities?.allowWorkspaceBrowse),
      allowedWorkspaceRoots: Array.isArray(input.capabilities?.allowedWorkspaceRoots)
        ? input.capabilities!.allowedWorkspaceRoots
        : []
    };

    this.db.sqlite
      .prepare(
        `INSERT INTO v2_nodes (
          id, name, kind, platform, token_hash, status, capabilities_json,
          last_heartbeat_at, app_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'offline', ?, NULL, ?, ?, ?)`
      )
      .run(
        nodeId,
        name,
        kind,
        String(input.platform || 'unknown'),
        tokenHash,
        JSON.stringify(caps),
        input.appVersion ? String(input.appVersion) : null,
        now,
        now
      );

    const node = this.getNode(nodeId)!;
    this.onNodesChanged?.(this.listNodes());
    return { node, nodeToken: rawToken };
  }

  public getNode(nodeId: string): ExecutionNodeRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM v2_nodes WHERE id = ?`)
      .get(nodeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapNodeRow(row);
  }

  public listNodes(): ExecutionNodeRecord[] {
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM v2_nodes ORDER BY kind ASC, created_at ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapNodeRow(r));
  }

  public isNodeOnline(nodeId: string | null | undefined): boolean {
    if (!nodeId) return false;
    const live = this.liveSockets.get(nodeId);
    return Boolean(live && live.ws.readyState === WebSocket.OPEN);
  }

  private getCompanionKeepaliveRecord(): CompanionKeepalivePrefs & {
    revision: number;
    updatedAt: string | null;
  } {
    const raw = this.db.getSetting<Record<string, unknown>>(
      'companion_keepalive',
      { ...DEFAULT_COMPANION_KEEPALIVE }
    );
    const prefs = normalizeCompanionKeepalive(raw);
    const revision =
      typeof raw?.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0
        ? Math.floor(raw.revision)
        : 0;
    const updatedAt = typeof raw?.updatedAt === 'string' ? raw.updatedAt : null;
    return { ...prefs, revision, updatedAt };
  }

  public getCompanionKeepalivePrefs(): CompanionKeepalivePrefs {
    const rec = this.getCompanionKeepaliveRecord();
    return { deepseekHarness: rec.deepseekHarness, grokBot: rec.grokBot };
  }

  public getCompanionKeepaliveStatus(): CompanionKeepaliveStatus {
    const rec = this.getCompanionKeepaliveRecord();
    const localNodes: CompanionKeepaliveNodeSync[] = this.listNodes()
      .filter((n) => n.kind === 'local')
      .map((n) => {
        const online = this.isNodeOnline(n.id);
        const ack = this.keepaliveAcks.get(n.id);
        const synced = Boolean(online && ack && ack.revision === rec.revision);
        return {
          nodeId: n.id,
          nodeName: n.name,
          online,
          ackedRevision: ack ? ack.revision : null,
          synced,
          ackedAt: ack ? ack.ackedAt : null
        };
      });
    return {
      deepseekHarness: rec.deepseekHarness,
      grokBot: rec.grokBot,
      revision: rec.revision,
      updatedAt: rec.updatedAt,
      localNodes
    };
  }

  public setCompanionKeepalivePrefs(
    patch: Partial<CompanionKeepalivePrefs>
  ): CompanionKeepaliveStatus {
    const prev = this.getCompanionKeepaliveRecord();
    const prefs = normalizeCompanionKeepalive({
      deepseekHarness:
        patch.deepseekHarness !== undefined ? patch.deepseekHarness : prev.deepseekHarness,
      grokBot: patch.grokBot !== undefined ? patch.grokBot : prev.grokBot
    });
    const nextRevision = prev.revision + 1;
    const updatedAt = new Date().toISOString();
    this.db.setSetting('companion_keepalive', {
      ...prefs,
      revision: nextRevision,
      updatedAt
    });
    this.broadcastCompanionKeepalive(prefs, nextRevision);
    const status = this.getCompanionKeepaliveStatus();
    this.onCompanionKeepaliveChanged?.(status);
    return status;
  }

  public broadcastCompanionKeepalive(prefs: CompanionKeepalivePrefs, revision?: number): number {
    const normalized = normalizeCompanionKeepalive(prefs);
    const rev = revision ?? this.getCompanionKeepaliveRecord().revision;
    let notified = 0;
    for (const [nodeId, live] of this.liveSockets.entries()) {
      if (live.ws.readyState !== WebSocket.OPEN) continue;
      if (this.getNode(nodeId)?.kind !== 'local') continue;
      this.sendFrame(live.ws, {
        type: 'node.companion_keepalive',
        prefs: normalized,
        revision: rev
      });
      notified += 1;
    }
    return notified;
  }

  public revokeNode(nodeId: string): boolean {
    for (const [id, turn] of this.activeTurns) {
      if (turn.nodeId !== nodeId) continue;
      this.activeTurns.delete(id);
      turn.reject(new Error('执行节点已移除'));
    }
    const live = this.liveSockets.get(nodeId);
    if (live) {
      try {
        live.ws.close(4001, 'Node revoked');
      } catch {
        // ignore
      }
      this.liveSockets.delete(nodeId);
    }
    const now = new Date().toISOString();
    this.db.sqlite
      .prepare(
        `UPDATE v2_members
         SET status = 'offline', status_message = '所属执行节点已移除', updated_at = ?
         WHERE node_id = ?`
      )
      .run(now, nodeId);
    this.keepaliveAcks.delete(nodeId);
    const res = this.db.sqlite.prepare(`DELETE FROM v2_nodes WHERE id = ?`).run(nodeId);
    this.onNodesChanged?.(this.listNodes());
    this.onCompanionKeepaliveChanged?.(this.getCompanionKeepaliveStatus());
    this.onMembersChanged?.();
    return Number(res.changes || 0) > 0;
  }

  public authenticateNode(token: string): string | null {
    if (!token) return null;
    const row = this.db.sqlite.prepare('SELECT id FROM v2_nodes WHERE token_hash = ?')
      .get(sha256Hex(token)) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const authHeader = String(req.headers.authorization || '').trim();
    const rawToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : url.searchParams.get('token')?.trim() || '';

    if (!rawToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const nodeId = this.authenticateNode(rawToken);
    if (!nodeId) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.registerConnection(nodeId, ws);
    });
  }

  private registerConnection(nodeId: string, ws: WebSocket): void {
    const prev = this.liveSockets.get(nodeId);
    if (prev && prev.ws !== ws) {
      try {
        prev.ws.close(4000, 'Replaced by newer connection');
      } catch {
        // ignore
      }
    }

    const nowIso = new Date().toISOString();
    this.liveSockets.set(nodeId, { nodeId, ws, lastPongAt: Date.now(), connectedAt: nowIso });
    this.db.sqlite
      .prepare(`UPDATE v2_nodes SET status = 'online', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`)
      .run(nowIso, nowIso, nodeId);

    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      void this.handleNodeFrame(nodeId, ws, msg).catch(() => {});
    });

    ws.on('close', () => {
      this.handleDisconnect(nodeId, ws);
    });

    ws.on('error', () => {
      this.handleDisconnect(nodeId, ws);
    });

    this.onNodesChanged?.(this.listNodes());
  }

  private handleDisconnect(nodeId: string, ws: WebSocket): void {
    const current = this.liveSockets.get(nodeId);
    if (!current || current.ws !== ws) return;
    this.liveSockets.delete(nodeId);

    const nowIso = new Date().toISOString();
    try {
      this.db.sqlite
        .prepare(`UPDATE v2_nodes SET status = 'offline', updated_at = ? WHERE id = ?`)
        .run(nowIso, nodeId);
      this.db.sqlite
        .prepare(
          `UPDATE v2_members
           SET status = 'offline', status_message = '所属执行节点离线', updated_at = ?
           WHERE node_id = ? AND driver_kind = 'remote-node' AND status != 'auth_required'`
        )
        .run(nowIso, nodeId);
    } catch {
      // ignore if DB already closed during shutdown
    }

    for (const turn of this.activeTurns.values()) {
      if (turn.nodeId === nodeId) {
        turn.disconnected = true;
        turn.onEvent?.({ kind: 'activity', phase: 'reconnecting' });
      }
    }

    this.onNodesChanged?.(this.listNodes());
    this.onCompanionKeepaliveChanged?.(this.getCompanionKeepaliveStatus());
    this.onMembersChanged?.();
  }

  private async handleNodeFrame(nodeId: string, ws: WebSocket, msg: any): Promise<void> {
    const type = String(msg?.type || '');
    const live = this.liveSockets.get(nodeId);
    if (live?.ws !== ws) return;
    live.lastPongAt = Date.now();

    if (type === 'node.upgrade_state') {
      const current = this.upgradeOf(nodeId);
      const state = msg.state as NodeUpgradeState;
      if (!live.supportsUpgrade || current.target !== msg.targetCommit) return;
      const terminal = ['succeeded', 'rolled_back', 'failed'].includes(state);
      if (state === 'succeeded' && this.getNode(nodeId)?.commit !== current.target) return;
      const allowed = (state === 'draining' && current.state === 'downloading') ||
        (state === 'restarting' && ['downloading', 'draining'].includes(current.state)) ||
        (terminal && ['downloading', 'draining', 'restarting'].includes(current.state));
      if (allowed) this.setUpgrade(nodeId, state, current.target);
      if (terminal && (allowed || current.state === state)) this.sendFrame(ws, { type: 'node.upgrade_ack', targetCommit: current.target });
      return;
    }

    if (type === 'node.ping') {
      if (Array.isArray(msg.activeAttempts)) live.activeAttempts = new Set(msg.activeAttempts.map(String));
      this.db.sqlite
        .prepare(`UPDATE v2_nodes SET last_heartbeat_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), nodeId);
      this.sendFrame(ws, { type: 'node.pong', ts: msg.ts ?? Date.now() });
      return;
    }

    if (type === 'node.pong') {
      if (live.pingAt && msg.ts === live.pingAt) live.latency = Date.now() - live.pingAt;
      this.db.sqlite
        .prepare(`UPDATE v2_nodes SET last_heartbeat_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), nodeId);
      this.onNodesChanged?.(this.listNodes());
      return;
    }

    if (type === 'node.companion_keepalive_ack') {
      this.keepaliveAcks.set(nodeId, {
        revision: Number(msg.revision ?? 0),
        prefs: normalizeCompanionKeepalive(msg.prefs),
        ackedAt: new Date().toISOString()
      });
      this.onCompanionKeepaliveChanged?.(this.getCompanionKeepaliveStatus());
      return;
    }

    if (type === 'node.hello') {
      const now = new Date().toISOString();
      const node = this.getNode(nodeId);
      const nextCaps = {
        supportsWorkspaceAccess: Boolean(msg.supportsWorkspaceAccess ?? node?.capabilities.supportsWorkspaceAccess),
        drivers: Array.isArray(msg.drivers) ? msg.drivers.map(String) : node?.capabilities.drivers ?? [],
        allowWorkspaceBrowse: Boolean(msg.allowWorkspaceBrowse ?? node?.capabilities.allowWorkspaceBrowse),
        allowedWorkspaceRoots: Array.isArray(msg.allowedWorkspaceRoots)
          ? msg.allowedWorkspaceRoots.map(String)
          : node?.capabilities.allowedWorkspaceRoots ?? []
      };
      this.db.sqlite
        .prepare(
          `UPDATE v2_nodes
           SET name = COALESCE(?, name),
               platform = COALESCE(?, platform),
               app_version = COALESCE(?, app_version),
               capabilities_json = ?,
               status = 'online',
               last_heartbeat_at = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim() : null,
          typeof msg.platform === 'string' && msg.platform.trim() ? msg.platform.trim() : null,
          typeof msg.version === 'string' && msg.version.trim() ? msg.version.trim() : null,
          JSON.stringify(nextCaps),
          now,
          now,
          nodeId
        );

      const members = Array.isArray(msg.members) ? (msg.members as NodeHelloMember[]) : [];
      const nodeKind = node?.kind === 'cloud' ? 'cloud-node' : 'local-node';
      for (const m of members) {
        if (!m?.id || !m?.name) continue;
        if (isExcludedClaudeVps({ id: m.id, name: m.name, platformId: m.platformId, driverKind: 'remote-node', location: nodeKind })) {
          continue;
        }
        const existing = this.db.getMember(m.id);
        const migrating = existing?.driverKind === 'remote-bridge';
        if (existing && (existing.nodeId ?? existing.config.nodeId) !== nodeId && !migrating) continue;
        if (migrating && this.db.sqlite.prepare(`
          SELECT 1 FROM v2_dispatch_attempts WHERE member_id = ?
          AND status IN ('prepared','dispatched','running','reconciling')
        `).get(m.id)) continue;
        // A hello advertises configured members. Only a checked login or a new
        // successful turn clears a credential failure for the same node.
        const keepAuthFailure = existing?.nodeId === nodeId && existing.status === 'auth_required';
        this.db.inTransaction(() => {
          if (migrating) this.db.sqlite.prepare('DELETE FROM v2_handoff_cursors WHERE member_id = ?').run(m.id);
          const config = migrating ? { ...m.config } : { ...existing?.config, ...m.config };
          this.db.upsertMember({
            id: m.id,
            name: m.name,
            platformId: m.platformId || 'custom',
            driverKind: 'remote-node',
            location: nodeKind,
            nodeId,
            capabilities: {
              supportsIsolatedSessions: m.capabilities?.supportsIsolatedSessions ?? true,
              supportsSessionResume: m.capabilities?.supportsSessionResume ?? true,
              supportsCancel: m.capabilities?.supportsCancel ?? true,
              maxConcurrentRuns: m.capabilities?.maxConcurrentRuns ?? 2
            },
            status: keepAuthFailure ? 'auth_required' : m.status ?? 'ready',
            statusMessage: keepAuthFailure ? existing.statusMessage : m.statusMessage || `在线 (${node?.name || nodeId})`,
            config: { ...config, localDriverKind: m.localDriverKind || 'acp-stdio' }
          });
        });
      }

      live.resumesToolCalls = msg.resumesToolCalls === true;
      live.confirmsAbort = msg.confirmsAbort === true;
      live.supportsMemberQuota = msg.supportsMemberQuota === true;
      live.supportsTurnControls = msg.supportsTurnControls === true;
      live.supportsUpgrade = msg.supportsUpgrade === true;
      live.activeAttempts = Array.isArray(msg.activeAttempts) ? new Set(msg.activeAttempts.map(String)) : undefined;
      this.db.setSetting('node.runtime.' + nodeId, {
        commit: /^[a-f0-9]{7,40}$/.test(String(msg.commit || '')) ? String(msg.commit) : undefined,
        hostName: typeof msg.hostName === 'string' ? msg.hostName.slice(0, 120) : undefined,
        nodeVersion: typeof msg.nodeVersion === 'string' ? msg.nodeVersion.slice(0, 24) : undefined
      });
      const keepaliveRec = this.getCompanionKeepaliveRecord();
      this.sendFrame(ws, {
        type: 'node.welcome',
        nodeId,
        serverTime: now,
        resumesToolCalls: true,
        companionKeepalive: {
          deepseekHarness: keepaliveRec.deepseekHarness,
          grokBot: keepaliveRec.grokBot
        },
        companionKeepaliveRevision: keepaliveRec.revision
      });
      for (const turn of this.activeTurns.values()) {
        if (turn.nodeId !== nodeId || !turn.disconnected) continue;
        turn.disconnected = false;
        // A restarted runner may have lost the native process. A live one resumes its original callbacks.
        void this.reconcileAttempt(nodeId, turn.attemptId).then(receipt => {
          if (this.activeTurns.get(turn.attemptId) !== turn || this.liveSockets.get(nodeId)?.ws !== ws) return;
          if (receipt.state === 'not_found' || receipt.state === 'failed') {
            this.activeTurns.delete(turn.attemptId);
            live.activeAttempts?.delete(turn.attemptId);
            this.onNodesChanged?.(this.listNodes());
            turn.reject(new Error(receipt.errorMessage || '执行节点重启，本轮处理已中断'));
          } else if (receipt.state === 'still_running') {
            turn.onEvent?.({ kind: 'activity', phase: 'processing' });
          }
          // Completed receipts also arrive through the runner's durable outbox.
        }).catch(() => {});
      }
      if (Array.isArray(msg.activeAttempts)) {
        for (const id of msg.activeAttempts) {
          const stopped = this.db.sqlite.prepare(
            `SELECT 1 FROM v2_dispatch_attempts a JOIN v2_members m ON m.id=a.member_id
             WHERE a.id=? AND m.node_id=? AND a.status IN ('failed','timed_out','late_ignored')
             AND (a.target_kind <> 'thread_message' OR EXISTS (SELECT 1 FROM v2_thread_messages msg
               WHERE msg.id=a.target_id AND msg.turn_status='canceled'))`
          ).get(String(id), nodeId);
          if (stopped) this.sendFrame(ws, { type: 'turn.abort', attemptId: id });
        }
      }
      live.pingAt = Date.now();
      this.sendFrame(ws, { type: 'node.ping', ts: live.pingAt });
      const upgrade = this.upgradeOf(nodeId);
      if (live.supportsUpgrade && msg.upgradeProbation === true && upgrade.state === 'downloading' && msg.commit === upgrade.target) {
        this.setUpgrade(nodeId, 'restarting', upgrade.target);
      } else if (live.supportsUpgrade && msg.upgradePending === false && this.isUpgrading(nodeId)) {
        this.setUpgrade(nodeId, 'failed', this.upgradeOf(nodeId).target);
      } else {
        this.onNodesChanged?.(this.listNodes());
      }
      this.onMembersChanged?.();
      return;
    }

    if (type === 'rpc.result') {
      const reqId = String(msg.reqId || '');
      const pending = this.pendingRpcs.get(reqId);
      if (!pending || pending.nodeId !== nodeId) return;
      this.pendingRpcs.delete(reqId);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(redactSecrets(String(msg.error || '节点调用失败'))));
      }
      return;
    }

    if (type === 'turn.started') {
      const turn = this.activeTurns.get(String(msg.attemptId || ''));
      if (turn?.nodeId !== nodeId) return;
      turn.onEvent?.({
        kind: 'dispatched_meta',
        nativeTurnId: msg.nativeTurnId ? String(msg.nativeTurnId) : undefined
      });
      turn?.onEvent?.({ kind: 'started' });
      return;
    }

    if (type === 'turn.progress') {
      const turn = this.activeTurns.get(String(msg.attemptId || ''));
      if (turn?.nodeId === nodeId) turn.onEvent?.({ kind: 'progress' });
      return;
    }
    if (type === 'turn.activity') {
      const turn = this.activeTurns.get(String(msg.attemptId || ''));
      if (turn?.nodeId === nodeId && turnPhases.includes(msg.phase)) {
        turn.onEvent?.({ kind: 'activity', phase: msg.phase });
      }
      return;
    }

    if (type === 'turn.delta') {
      const turn = this.activeTurns.get(String(msg.attemptId || ''));
      if (turn?.nodeId === nodeId && typeof msg.text === 'string' && msg.text) {
        turn.onEvent?.({ kind: 'delta', text: msg.text });
      }
      return;
    }

    if (type === 'turn.tool_trace') {
      const turn = this.activeTurns.get(String(msg.attemptId || ''));
      if (turn?.nodeId === nodeId && msg.name) {
        turn.onEvent?.({
          kind: 'tool',
          toolId: msg.toolId ? String(msg.toolId) : undefined,
          toolName: String(msg.name),
          toolSummary: msg.summary ? String(msg.summary) : undefined,
          toolStatus: msg.status === 'done' || msg.status === 'error' ? msg.status : 'running'
        });
      }
      return;
    }

    if (type === 'turn.approval_request') {
      const callId = String(msg.callId ?? '');
      const attemptId = String(msg.attemptId ?? '');
      const turn = this.activeTurns.get(attemptId) ?? this.bindingApprovals.get(attemptId);
      if (!callId || !turn?.onApproval || turn.nodeId !== nodeId || !live.supportsTurnControls) return;
      if (turn.approvalCalls.has(callId)) return;
      const request = msg.request;
      if (!['command', 'file_change', 'permission', 'secret', 'mcp_connection','browser'].includes(request?.kind) ||
        typeof request.title !== 'string' || typeof request.summary !== 'string' || !Array.isArray(request.options)) return;
      turn.approvalCalls.add(callId);
      const value = await turn.onApproval(request).catch(() => null);
      if (this.liveSockets.get(nodeId)?.ws === ws && (this.activeTurns.get(attemptId) ?? this.bindingApprovals.get(attemptId)) === turn) {
        this.sendFrame(ws, { type: 'turn.approval_response', attemptId, callId, value });
      }
      return;
    }

    if (type === 'turn.tool_ack') {
      const turn = this.activeTurns.get(String(msg.attemptId || ''));
      if (turn?.nodeId === nodeId) turn.toolReceipts.delete(String(msg.callId));
      return;
    }
    if (type === 'turn.tool_call') {
      const callId = String(msg.callId || '');
      const attemptId = String(msg.attemptId || '');
      const turn = this.activeTurns.get(attemptId);
      if (!callId || !turn?.onToolCall || turn.nodeId !== nodeId) {
        this.sendFrame(ws, { type: 'turn.tool_result', callId, ok: false, error: '原执行连接已结束，请先核对已保存的进度' });
        return;
      }
      let receipt = turn.toolReceipts.get(callId);
      if (!receipt) {
        receipt = turn.onToolCall(String(msg.toolName || ''), msg.args ?? {})
          .then(result => ({ ok: true, result }), err => ({ ok: false, error: redactSecrets(err.message || '工具执行被拒绝') }));
        if (live.resumesToolCalls) turn.toolReceipts.set(callId, receipt);
      }
      const result = await receipt;
      if (this.liveSockets.get(nodeId)?.ws === ws) this.sendFrame(ws, { type: 'turn.tool_result', callId, ...result });
      return;
    }

    if (type === 'turn.completed' || type === 'turn.failed') {
      const attemptId = String(msg.attemptId || '');
      const turn = this.activeTurns.get(attemptId);
      if (turn && turn.nodeId !== nodeId) return;
      if (!turn && !this.db.sqlite.prepare(
        `SELECT 1 FROM v2_dispatch_attempts a JOIN v2_members m ON m.id=a.member_id
         WHERE a.id=? AND COALESCE(m.node_id, json_extract(m.config_json, '$.nodeId'))=?`
      ).get(attemptId, nodeId)) return;
    }

    if (type === 'turn.completed') {
      const attemptId = String(msg.attemptId || '');
      const turn = this.activeTurns.get(attemptId);
      const usage: ProviderUsageMetrics = msg.providerUsage ?? emptyUnobservableUsage();
      if (turn) {
        const recovered = this.db.sqlite.prepare(
          `UPDATE v2_members SET status = 'ready', status_message = '成员已实际回传结果', updated_at = ?
           WHERE node_id = ? AND status = 'auth_required' AND EXISTS (
             SELECT 1 FROM v2_dispatch_attempts a WHERE a.id = ? AND a.member_id = v2_members.id
             AND a.dispatched_at >= v2_members.updated_at
           )`
        ).run(new Date().toISOString(), nodeId, attemptId);
        if (recovered.changes) this.onMembersChanged?.();
        this.activeTurns.delete(attemptId);
        live.activeAttempts?.delete(attemptId);
        this.onNodesChanged?.(this.listNodes());
        turn.resolve({
          text: String(msg.text ?? ''),
          nativeSessionId: String(msg.nativeSessionId || ''),
          nativeTurnId: msg.nativeTurnId ? String(msg.nativeTurnId) : null,
          sessionReset: Boolean(msg.sessionReset),
          bridgeMeta: msg.bridgeMeta && typeof msg.bridgeMeta==='object' && !Array.isArray(msg.bridgeMeta) ? msg.bridgeMeta : undefined,
          completionState: ['incomplete','needs_user'].includes(msg.completionState) ? msg.completionState : undefined,
          publishedFiles: Array.isArray(msg.publishedFiles) ? msg.publishedFiles : undefined,
          providerUsage: usage
        });
      } else if (attemptId) {
        // Replayed completion after reconnect / cloud restart!
        this.onReplayedAttemptResult?.({
          attemptId,
          ok: true,
          text: String(msg.text ?? ''),
          nativeSessionId: msg.nativeSessionId ? String(msg.nativeSessionId) : null,
          nativeTurnId: msg.nativeTurnId ? String(msg.nativeTurnId) : null,
          bridgeMeta: msg.bridgeMeta && typeof msg.bridgeMeta==='object' && !Array.isArray(msg.bridgeMeta) ? msg.bridgeMeta : undefined,
          providerUsage: usage,
          completionState: ['incomplete','needs_user'].includes(msg.completionState) ? msg.completionState : undefined,
          publishedFiles: Array.isArray(msg.publishedFiles) ? msg.publishedFiles : undefined
        });
      }
      if (attemptId) this.ackSettled(ws, attemptId);
      return;
    }

    if (type === 'turn.failed') {
      const attemptId = String(msg.attemptId || '');
      const errText = redactSecrets(String(msg.errorMessage || '节点执行失败'));
      if (/OAuth token revoked|Failed to authenticate|Please log in again/i.test(errText) && attemptId) {
        try {
          const attRow = this.db.sqlite
            .prepare(`SELECT member_id FROM v2_dispatch_attempts WHERE id = ?`)
            .get(attemptId) as { member_id?: string } | undefined;
          if (attRow?.member_id) {
            this.db.sqlite
              .prepare(
                `UPDATE v2_members
                 SET status = 'auth_required', status_message = '登录凭证已失效，请在所在节点重新登录授权', updated_at = ?
                 WHERE id = ?`
              )
              .run(new Date().toISOString(), attRow.member_id);
            this.onMembersChanged?.();
          }
        } catch {
          // ignore
        }
      }
      const turn = this.activeTurns.get(attemptId);
      if (turn) {
        this.activeTurns.delete(attemptId);
        live.activeAttempts?.delete(attemptId);
        this.onNodesChanged?.(this.listNodes());
        turn.reject(new Error(errText));
      } else if (attemptId) {
        this.onReplayedAttemptResult?.({
          attemptId,
          ok: false,
          errorMessage: errText
        });
      }
      if (attemptId) this.ackSettled(ws, attemptId);
      return;
    }
  }

  private sendRpc<T = any>(nodeId: string, type: string, payload: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    const live = this.liveSockets.get(nodeId);
    if (!live || live.ws.readyState !== WebSocket.OPEN) {
      const node = this.getNode(nodeId);
      const label = node?.name || nodeId;
      return Promise.reject(new Error(`NODE_OFFLINE: 执行节点「${label}」当前离线，请上线后重试或切换其他成员`));
    }
    const reqId = `rpc_${randomUUID().slice(0, 12)}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(new Error(`节点响应超时 (${type})`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpcs.set(reqId, { nodeId, resolve, reject, timer });
      this.sendFrame(live.ws, { type, reqId, ...payload });
    });
  }

  public listMemberModels(nodeId: string, member: MemberRecord, selectedModel?: string) {
    return this.sendRpc<import('../shared/types.js').ModelCatalog>(
      nodeId,
      'member.models',
      {
        member: { ...member, driverKind: member.config.localDriverKind || 'acp-stdio', location: 'local' },
        selectedModel
      },
      20000
    );
  }

  public getMemberQuota(nodeId: string, member: MemberRecord) {
    if (!this.isNodeOnline(nodeId)) throw new Error('NODE_OFFLINE');
    if (!this.liveSockets.get(nodeId)?.supportsMemberQuota) throw new Error('NODE_QUOTA_UNSUPPORTED');
    return this.sendRpc<MemberQuotaSnapshot | null>(nodeId, 'member.quota', { memberId: member.id }, 20_000);
  }

  public async ensureSession(nodeId: string, input: SessionBindingInput): Promise<EnsuredSession> {
    const live = this.liveSockets.get(nodeId);
    if ((input.readOnly || input.workspaceOnly || input.permissionMode && input.permissionMode !== 'full_access') && !live?.supportsTurnControls) {
      throw new Error('执行节点需要更新后才能使用所选权限档位');
    }
    const attemptId = input.attemptId;
    if (attemptId && input.onApproval && live?.supportsTurnControls) this.bindingApprovals.set(attemptId,
      {nodeId,onApproval:input.onApproval,approvalCalls:new Set()});
    try { return await this.sendRpc<EnsuredSession>(
      nodeId,
      'session.ensure',
      {
        attemptId: input.attemptId,
        approvalsEnabled: Boolean(attemptId && input.onApproval && live?.supportsTurnControls),
        member: {
          id: input.member.id,
          name: input.member.name,
          platformId: input.member.platformId,
          inference: input.member.inference,
          driverKind: input.member.config.localDriverKind || 'acp-stdio',
          location: 'local',
          capabilities: input.member.capabilities,
          status: input.member.status,
          statusMessage: input.member.statusMessage,
          config: input.member.config
        },
        scopeKey: input.scopeKey,
        cwd: input.cwd,
        workspace: input.workspace,
        existingNativeSessionId: input.existingNativeSessionId ?? null,
        existingBridgeMeta: input.existingBridgeMeta ?? null,
        readOnly: input.readOnly,
        workspaceOnly: input.workspaceOnly,
        permissionMode: input.permissionMode,
        dynamicTools: (input.dynamicTools ?? []).filter(tool => live?.supportsTurnControls || tool.name !== 'user_secret_request'),
        mcpServers: input.mcpServers ?? []
      },
      input.onApproval && live?.supportsTurnControls ? 660_000 : 45_000
    ); } finally {
      if (attemptId) {
        this.bindingApprovals.delete(attemptId);
        if (live) this.sendFrame(live.ws,{type:'turn.cancel_approvals',attemptId});
      }
    }
  }

  public runTurn(
    nodeId: string,
    input: TurnDispatchInput,
    onEvent?: (ev: TurnStreamEvent) => void
  ): Promise<TurnExecutionResult> {
    const live = this.liveSockets.get(nodeId);
    if (!live || live.ws.readyState !== WebSocket.OPEN) {
      const node = this.getNode(nodeId);
      return Promise.reject(
        new Error(`NODE_OFFLINE: 执行节点「${node?.name || nodeId}」当前离线，请上线后重试或切换其他成员`)
      );
    }
    if (this.isUpgrading(nodeId)) return Promise.reject(new Error('执行节点正在切换版本，请稍后重试'));
    if (input.permissionMode && input.permissionMode !== 'full_access' && !live.supportsTurnControls) {
      return Promise.reject(new Error('执行节点需要更新后才能使用所选权限档位'));
    }

    return new Promise<TurnExecutionResult>((resolve, reject) => {
      this.activeTurns.set(input.attemptId, {
        deadline: Date.now() + (input.timeoutMs ?? 900_000),
        nodeId,
        attemptId: input.attemptId,
        toolReceipts: new Map(),
        approvalCalls: new Set(),
        onEvent,
        onToolCall: input.onToolCall,
        onApproval: input.onApproval,
        resolve,
        reject
      });
      this.onNodesChanged?.(this.listNodes());

      this.sendFrame(live.ws, {
        type: 'turn.dispatch',
        attemptId: input.attemptId,
        allowEmptyReply: input.allowEmptyReply,
        requireChatDelivery: Boolean(input.hasChatDelivery),
        member: {
          id: input.member.id,
          name: input.member.name,
          platformId: input.member.platformId,
          inference: input.member.inference,
          driverKind: input.member.config.localDriverKind || 'acp-stdio',
          location: 'local',
          capabilities: input.member.capabilities,
          status: input.member.status,
          statusMessage: input.member.statusMessage,
          config: input.member.config
        },
        scopeKey: input.scopeKey,
        cwd: input.cwd,
        workspace: input.workspace,
        nativeSessionId: input.nativeSessionId,
        bridgeMeta: input.bridgeMeta ?? null,
        readOnly: input.readOnly,
        workspaceOnly: input.workspaceOnly,
        permissionMode: input.permissionMode,
        approvalsEnabled: live.supportsTurnControls && Boolean(input.onApproval),
        prompt: input.prompt,
        fallbackFullPrompt: input.fallbackFullPrompt ?? null,
        timeoutMs: input.timeoutMs ?? 900_000,
        dynamicTools: (input.dynamicTools ?? []).filter(tool => live.supportsTurnControls || tool.name !== 'user_secret_request'),
        mcpServers: input.mcpServers ?? [],
        ...(input.images && input.images.length > 0 ? { images: input.images } : {})
      });
    });
  }

  public async steerTurn(nodeId: string, attemptId: string, text: string, clientMessageId: string): Promise<SteerResult> {
    const live = this.liveSockets.get(nodeId);
    if (!live?.supportsTurnControls) return live ? 'stop_and_send' : 'queued';
    const turn = this.activeTurns.get(attemptId);
    if (turn?.nodeId !== nodeId) return 'queued';
    return this.sendRpc<SteerResult>(nodeId, 'turn.steer', { attemptId, text, clientMessageId }, Math.max(5000,turn.deadline-Date.now()+10000))
      .catch(() => 'delivery_unconfirmed');
  }

  public async abortTurn(nodeId: string, attemptId: string): Promise<boolean> {
    const live = this.liveSockets.get(nodeId);
    if (!live || live.ws.readyState !== WebSocket.OPEN) return false;
    if (!live.confirmsAbort) {
      this.sendFrame(live.ws, { type: 'turn.abort', attemptId });
      return false;
    }
    return this.sendRpc<boolean>(nodeId, 'turn.abort', { attemptId }, 12_000).catch(() => false);
  }

  private ackSettled(ws: WebSocket, attemptId: string) {
    // A live Promise resolves before the registry commits the result. If the
    // workbench exits first, the executor must still have its durable receipt.
    setImmediate(() => {
      if (this.db.sqlite.isOpen && this.db.sqlite.prepare(
        "SELECT 1 FROM v2_dispatch_attempts WHERE id = ? AND status IN ('succeeded','failed','timed_out','late_ignored')"
      ).get(attemptId)) this.sendFrame(ws, { type: 'turn.ack', attemptId });
    });
  }

  public async reconcileAttempt(nodeId: string, attemptId: string): Promise<ReconcileResult> {
    if (!this.isNodeOnline(nodeId)) {
      return { state: 'still_running', errorMessage: '执行节点暂未重连，等待恢复对账' };
    }
    try {
      return await this.sendRpc<ReconcileResult>(nodeId, 'turn.reconcile', { attemptId }, 15_000);
    } catch {
      return { state: 'still_running' };
    }
  }

  public async listNodeDirectory(
    nodeId: string,
    targetPath: string,
    memberId?: string
  ): Promise<{ root: string; accessible?: boolean; workspaceRoot?: string; workspaceRoots?: string[]; entries: WorkspaceFileEntry[] }> {
    return this.sendRpc(nodeId, 'fs.list_dir', { targetPath, memberId }, 15_000);
  }

  public probeMemberWorkspace(nodeId: string, memberId: string, directory: string): Promise<boolean> {
    return this.sendRpc(nodeId,'member.probe_workspace',{memberId,path:directory},15000);
  }

  public createWorkspaceDirectory(nodeId: string, memberId: string, parentPath: string, name: string): Promise<{path:string;created:boolean}> {
    return this.sendRpc(nodeId,'fs.mkdir',{memberId,parentPath,name},15000);
  }

  public workspaceFile(nodeId: string, memberId: string, root: string, operation: 'read' | 'write', input: Record<string,unknown>) {
    return this.sendRpc<any>(nodeId,'fs.workmate_' + operation,{...input,memberId,root},15000);
  }

  public readWorkspaceFile(nodeId: string, memberId: string, root: string, filePath: string): Promise<{ name: string; sizeBytes: number; dataBase64: string }> {
    return this.sendRpc(nodeId, 'fs.read_file', { memberId, root, path: filePath }, 25000);
  }

  public updateWorkspaceRoots(nodeId: string, roots: string[], allowWorkspaceBrowse: boolean) {
    return this.sendRpc<{allowedWorkspaceRoots:string[];allowWorkspaceBrowse:boolean}>(nodeId,'node.update_workspace_roots',
      {allowedWorkspaceRoots:roots,allowWorkspaceBrowse},15000);
  }

  public async checkMemberHealth(
    nodeId: string,
    member: MemberRecord
  ): Promise<{ status: MemberRecord['status']; message: string }> {
    const node = this.getNode(nodeId);
    if (!node || !this.isNodeOnline(nodeId)) {
      return { status: 'offline', message: `执行节点「${node?.name || nodeId}」当前离线` };
    }
    try {
      const res = await this.sendRpc<{ status: MemberRecord['status']; message: string }>(
        nodeId,
        'member.check_health',
        {
          member: {
            id: member.id,
            name: member.name,
            platformId: member.platformId,
            driverKind: member.config.localDriverKind || 'acp-stdio',
            location: 'local',
            capabilities: member.capabilities,
            status: member.status,
            statusMessage: member.statusMessage,
            config: member.config
          }
        },
        20_000
      );
      if (res && (res.status === 'ready' || res.status === 'busy' || res.status === 'auth_required' || res.status === 'offline')) {
        return {
          status: res.status,
          message: res.message ? `${res.message} (${node.name})` : `在线 (${node.name})`
        };
      }
      return { status: 'offline', message: `节点已连接，未取得成员健康状态 (${node.name})` };
    } catch {
      return { status: 'offline', message: `成员健康探测超时 (${node.name})` };
    }
  }

  private sendFrame(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private mapNodeRow(row: Record<string, unknown>): ExecutionNodeRecord {
    const id = String(row.id);
    const liveOnline = this.isNodeOnline(id);
    const live = this.liveSockets.get(id);
    const activeTurns = [...this.activeTurns.values()].filter(turn => turn.nodeId === id).length;
    const runtime = this.db.getSetting<Pick<ExecutionNodeRecord, 'commit' | 'hostName' | 'nodeVersion'>>('node.runtime.' + id, {});
    const upgrade = this.upgradeOf(id);

    let caps: ExecutionNodeRecord['capabilities'] = { drivers: [] };
    try {
      caps = JSON.parse(String(row.capabilities_json || '{}')) as ExecutionNodeRecord['capabilities'];
    } catch {
      caps = { drivers: [] };
    }
    return {
      id, ...runtime,
      requiredCommit: this.requiredCommit || undefined,
      supportsUpgrade: live?.supportsUpgrade ?? false,
      upgradeState: upgrade.state === 'downloading' && Date.now() - upgrade.updatedAt >= 90_000 ? 'failed' : upgrade.state,
      connectedAt: live?.connectedAt,
      offlineSince: !liveOnline && row.last_heartbeat_at ? (row.status === 'offline' ? String(row.updated_at) : String(row.last_heartbeat_at)) : undefined,
      heartbeatLatencyMs: live?.latency,
      activeTurns: Math.max(live?.activeAttempts?.size ?? 0, activeTurns),
      name: String(row.name),
      kind: row.kind === 'cloud' ? 'cloud' : 'local',
      platform: String(row.platform || 'unknown'),
      status: liveOnline ? 'online' : 'offline',
      capabilities: {
        drivers: Array.isArray(caps.drivers) ? caps.drivers : [],
        allowWorkspaceBrowse: Boolean(caps.allowWorkspaceBrowse),
        supportsWorkspaceAccess: Boolean(caps.supportsWorkspaceAccess),
        allowedWorkspaceRoots: Array.isArray(caps.allowedWorkspaceRoots) ? caps.allowedWorkspaceRoots : []
      },
      lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
      appVersion: row.app_version ? String(row.app_version) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }
}
