import { hydrateMessageQuotes } from './message-quotes.js';
import { WorkspaceAccess } from './workspace-access.js';
import { isPathWithinRoot, validateWorkspaceRoots } from '../node-runner/workspace-policy.js';
import { ThreadSearch } from './thread-search.js';
import { Delegations } from './delegations.js';
import { ThreadTools, THREAD_ORCHESTRATION_NAMES } from './thread-tools.js';
import {Terminals} from './terminals.js';
import {Devices} from './devices.js';
import {HtmlRenders} from './html-render.js';
import {DebugTools,DEBUG_TOOL_NAMES} from './debug-tools.js';
import { NodeUpgradePackages } from './node-upgrade.js';
import { NODE_BUNDLE_PATH } from '../node-runner/updater.js';
import { MOBILE_RELEASE_DOWNLOAD_PATH, MobileReleaseStore } from './mobile-releases.js';
export { MobileReleaseStore };
import { RemoteAccessManager } from './remote-access.js';
import { DesktopHost, bridgeAuthorized } from './desktop-host.js';
export { connectDesktopHost } from './desktop-host.js';
import { runtimeProfile } from './runtime-profile.js';
export { runtimeProfile };
import { createPresetMateEngine, PresetMateEngine } from './presets/index.js';
import { isQuietHours, Notifications } from './notifications.js';
import { noticeSounds, type MobileStatus, type NoticeSound, type WorkbenchNotice } from '../shared/notification-types.js';
import { getWorkMateStage } from './workmate-workspace.js';
import { parseRemoteObserver } from './drivers/remote-observation.js';
import { acceptsRemoteObserver, type ThreadLiveStatus, type ThreadMessageRecord, type TurnApproval } from '../shared/types.js';
import { buildMobilePairUrl, normalizeLoginCode, normalizeWorkbenchAddress } from '../shared/mobile-pairing.js';
import { buildQrPathData } from '../shared/qr-svg.js';
import { parseOutcome } from './task-outcomes.js';
import dns from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';
import { readTurnExport } from './drivers/chat-image-delivery.js';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArtifactStore } from './artifacts.js';
import { CloudAuthManager, hashPassword, type CloudAuthOptions } from './auth.js';
export { hashPassword };
import { AuthSandbox, SandboxForbiddenError, isReadOnlyConnectorTool } from './auth-sandbox.js';
import { DuolaWorkDatabase } from './db.js';
export { DuolaWorkDatabase };
import { activateDiscoveredAgent, discoverLocalAgents, ForbiddenDiscoveryError } from './discovery.js';
import { DriverRegistry } from './drivers/registry.js';
import {
  evaluateHubChannelMemberHealth,
  resolveAgentHubBridgeCredentials
} from './drivers/remote-bridge-driver.js';
import { DuolaBaseClient, encryptSettingSecret } from './duolabase-client.js';
import { HandoffEngine } from './handoff.js';
import { ExecutionNodeHub } from './node-hub.js';
import { TaskScheduler } from './scheduler.js';
import { SpaceStore, guessMimeByExt } from './space.js';
import { TaskEngine } from './tasks-fsm.js';
import { ThreadEngine } from './threads.js';
import { BridgeInbox } from './bridge-inbox.js';
import { WorktreeManager } from './worktrees.js';
import { PullRequests } from './pull-requests.js';
import { Issues } from './issues.js';
import { DevelopmentTools, DEVELOPMENT_TOOL_NAMES } from './development-tools.js';
import type { GitHubExecutor } from './github-cli.js';
import { ProjectScripts } from './project-scripts.js';
import { WorkMateEngine } from './workmates.js';
import { ThreadTodosStore } from './thread-todos.js';
import { listLocalWorkspaceDirectories } from './workspace-directories.js';
import { EMPTY_TURN_REPLY, redactSecrets, turnReceiptMeta } from './drivers/types.js';
import { DesktopNodeTunnels, desktopTunnelConfig } from './desktop-node-tunnels.js';
import { discoverGitWorkspace, gitWorkspaceStatus, gitWorkspaceDiff, discardGitFile, switchGitBranch,
  gitStage, gitCommit, gitPush, gitPull, gitLog } from './git-workspace.js';
import { PreviewWorkspace, type PreviewNative } from './preview-workspace.js';
export { normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl } from './preview-workspace.js';
import {
  canSelectWorkspaceDirectory,
  isMemberQuotaSupported,
  memberExecutionNodeId,
  isExcludedClaudeVps,
  isPermissionMode,
  supportsMemberPermissionMode,
  normalizeCompanionKeepalive,
  type DriverKind,
  type MaterialTaskRole,
  type MemberLocation,
  type MemberUsageSummary,
  type ScopedTurnClaims,
  type SpaceItemKind,
  type ThreeTierUsage
} from '../shared/types.js';

export interface BuildInfoMeta {
  id: string;
  version: string;
  builtAt?: string;
  commit?: string;
  serverSha256?: string;
}

export interface DuolaWorkAppOptions {
  githubExecutor?: GitHubExecutor;
  desktopHost?: DesktopHost;
  onDaemonShutdown?: () => void;
  dbPath?: string;
  filesDir?: string;
  lockFilePath?: string;
  worktreesRoot?: string;
  staticWebDir?: string;
  autoImportAgentHub?: boolean;
  refreshRegisteredHubHealth?: boolean;
  agentHubDir?: string;
  mobileReleasesDir?: string;
  enableRemoteAccess?: boolean;
  remoteAccessConfigPath?: string;
  onRemoteAccessPolicyChanged?: (policy: { active: boolean; preventSleep: boolean }) => void;
  buildInfo?: BuildInfoMeta;
  auth?: CloudAuthOptions;
  chooseDirectory?: (defaultPath?: string) => Promise<string | null>;
  setTheme?: (theme: 'light' | 'dark') => void;
  previewNative?: PreviewNative;
  enablePresetScheduler?: boolean;
  externalMcpCaller?: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
}

export class DuolaWorkApp {
  public readonly workspaceAccess: WorkspaceAccess;
  public draining = false;
  private activeControls = 0;
  private readonly startedAt = Date.now();
  private readonly desktopHost?: DesktopHost;
  private readonly onDaemonShutdown?: () => void;
  public adminStatus() {
    const active = this.db.sqlite.prepare("SELECT COUNT(*) AS count FROM v2_dispatch_attempts WHERE settled_at IS NULL").get() as { count: number };
    const runningTasks = this.db.sqlite.prepare("SELECT COUNT(*) AS count FROM v2_task_runs WHERE status='running'").get() as { count: number };
    return { pid: process.pid, uptimeMs: Date.now() - this.startedAt, buildId: this.buildInfo.id,
      serverSha256: this.buildInfo.serverSha256, draining: this.draining,
      activeTurnCount: active.count + runningTasks.count + this.activeControls + (this.delegations?.pendingCount??0), activeTerminalCount: this.terminals?.activeCount??0,
      desktopConnected: this.desktopHost?.connected ?? this.desktopClientView.ready,
      theme: this.db.getSetting('ui_theme', 'light'),
      stopOnQuit: this.db.getSetting('desktop.stop_daemon_on_quit', false) };
  }
  public readonly db: DuolaWorkDatabase;
  public readonly auth: CloudAuthManager;
  public readonly nodeHub: ExecutionNodeHub;
  private readonly notifications: Notifications;
  private readonly nodePackages: NodeUpgradePackages | null;
  private readonly mobileReleases: MobileReleaseStore;
  public readonly remoteAccess: RemoteAccessManager | null;
  private nextQuotaPoll = 0;
  private readonly desktopNodeTunnels: DesktopNodeTunnels;
  private desktopNodeTunnelsEnabled = false;
  public readonly artifacts: ArtifactStore;
  public readonly sandbox: AuthSandbox;
  public readonly handoff: HandoffEngine;
  public readonly registry: DriverRegistry;
  public readonly worktrees: WorktreeManager;
  public readonly pullRequests: PullRequests;
  public readonly issues: Issues;
  public readonly terminals:Terminals;
  public readonly devices:Devices;
  public readonly html:HtmlRenders;
  public readonly debugging:DebugTools;
  public readonly development: DevelopmentTools;
  public readonly projectScripts: ProjectScripts;
  public readonly threads: ThreadEngine;
  public readonly search: ThreadSearch;
  public readonly delegations: Delegations;
  public readonly threadTools: ThreadTools;
  public readonly preview: PreviewWorkspace;
  public readonly tasks: TaskEngine;
  public readonly scheduler: TaskScheduler;
  public readonly space: SpaceStore;
  public readonly workmates: WorkMateEngine;
  public readonly presets: PresetMateEngine;
  private readonly enablePresetScheduler: boolean;
  public readonly threadTodos: ThreadTodosStore;
  public readonly duolabase: DuolaBaseClient;
  private readonly staticWebDir: string | null;
  private readonly agentHubDir: string;
  private readonly autoImportAgentHub: boolean;
  private readonly refreshRegisteredHubHealth: boolean;
  private buildInfo: BuildInfoMeta;
  private readonly lockFilePath: string | null;
  private lockFd: number | null = null;
  private readonly chooseDirectoryHandler?: (defaultPath?: string) => Promise<string | null>;
  private readonly setThemeHandler?: (theme: 'light' | 'dark') => void;
  private desktopClientView: { ready: boolean; buildId: string | null; updatedAt: string | null } = {
    ready: false,
    buildId: null,
    updatedAt: null
  };
  private legacySyncStarted = false;
  private legacyHealthTimer: NodeJS.Timeout | null = null;
  private legacySyncInFlight: Promise<number> | null = null;
  private legacyMembersSyncPromise: Promise<number> | null = null;
  private externalMcpCaller?: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  private httpServer: http.Server | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconcileInProgress = false;
  public readonly bridgeInbox: BridgeInbox;
  private readonly bootId = randomUUID().slice(0, 8);
  private eventSeq = 0;
  private readonly sentDeviceAlerts = new Set<string>();
  private readonly eventBuffer: Array<{ id: number; event: Record<string, unknown> }> = [];
  private readonly sseClients = new Set<{
    res: http.ServerResponse;
    sessionId: string | null;
  }>();
  private sseKeepaliveTimer: NodeJS.Timeout | null = null;

  constructor(options: DuolaWorkAppOptions = {}) {
    this.desktopHost = options.desktopHost;
    this.onDaemonShutdown = options.onDaemonShutdown;
    const dbPath =
      options.dbPath ??
      path.join(os.homedir(), '.config', 'agent-hub', 'duolawork-v2.sqlite');
    const worktreesRoot =
      options.worktreesRoot ??
      path.join(os.tmpdir(), 'duolawork-v2-git-worktrees');

    this.db = new DuolaWorkDatabase(dbPath);
    this.auth = new CloudAuthManager(this.db, options.auth);
    this.nodeHub = new ExecutionNodeHub(this.db, this.auth);
    this.workspaceAccess = new WorkspaceAccess(this.db,this.nodeHub);
    this.desktopNodeTunnels = new DesktopNodeTunnels(this.db, this.nodeHub);
    this.artifacts = new ArtifactStore(this.db);
    this.sandbox = new AuthSandbox(this.db);
    this.handoff = new HandoffEngine(this.db);
    this.registry = new DriverRegistry(this.db);
    this.registry.remoteNodeDriver.bindNodeHub(this.nodeHub);
    this.worktrees = new WorktreeManager(worktreesRoot, options.worktreesRoot ?? path.join(os.homedir(), '.config/agent-hub',process.env.DUOLAWORK_PROFILE==='dev'?'worktrees-dev':'worktrees'));
    this.threads = new ThreadEngine(
      this.db,
      this.artifacts,
      this.handoff,
      this.sandbox,
      this.registry,
      this.worktrees
    );
    this.search = new ThreadSearch(this.db);
    this.delegations = new Delegations(this.db,this.threads,this.registry);
    this.threadTools = new ThreadTools(this.db,this.threads,this.search,this.delegations);
    this.bridgeInbox = new BridgeInbox(this.db, this.threads, this.registry);
    this.threads.threadTools = this.threadTools;
    this.threads.probeWorkspace = (member,directory) => this.workspaceAccess.probe(member,directory);
    this.preview = new PreviewWorkspace(this.db, options.previewNative, threadId =>
      this.threads.emit({ type: 'thread.preview_updated', threadId }));
    this.threads.preview = this.preview;
    this.pullRequests = new PullRequests(this.db, this.threads, options.githubExecutor);
    this.pullRequests.paused = () => this.draining;
    this.delegations.onCancelChild = childThreadId => this.pullRequests.unwatchThread(childThreadId);
    this.issues = new Issues(this.db, this.threads, this.pullRequests.run);
    this.development = new DevelopmentTools(this.threads, this.pullRequests, this.issues);
    this.threads.development = this.development;
    this.terminals=new Terminals(this.db,this.threads,this.auth);
    this.devices=new Devices();this.html=new HtmlRenders(this.db,options.previewNative);
    this.debugging=new DebugTools(this.threads,this.devices,this.html);this.threads.debugging=this.debugging;
    this.projectScripts = new ProjectScripts(this.db, this.threads,this.terminals);
    this.threads.onWorkspaceCreated = thread => this.projectScripts.run(thread, 'create');
    this.pullRequests.onSettle = threadId => {
      const thread = this.threads.getThread(threadId);
      if (thread) this.projectScripts.run(thread, 'settle');
    };
    this.tasks = new TaskEngine(
      this.db,
      this.artifacts,
      this.sandbox,
      this.registry,
      this.threads,
      this.worktrees
    );
    this.scheduler = new TaskScheduler(this.db, this.tasks);
    this.space = new SpaceStore(this.db, this.artifacts, options.filesDir, threadId => this.workmates.familyThreadIds(threadId));
    this.workmates = new WorkMateEngine(this.db, this.threads, this.space, this.tasks, this.nodeHub);
    this.threadTodos = new ThreadTodosStore(
      this.db,
      threadId => this.workmates.mainThreadId(threadId),
      (mainThreadId, todos) => {
        this.threads.emit({
          type: 'thread.todos_updated',
          threadId: mainThreadId,
          payload: { mainThreadId, todos }
        });
      }
    );
    this.threadTools.threadTodos = this.threadTodos;
    this.staticWebDir = options.staticWebDir ?? null;
    this.agentHubDir = options.agentHubDir ?? path.join(os.homedir(), '.config', 'agent-hub');
    this.autoImportAgentHub = options.autoImportAgentHub !== false;
    if (this.autoImportAgentHub) this.db.importRemoteObservers();
    this.refreshRegisteredHubHealth = options.refreshRegisteredHubHealth ?? this.autoImportAgentHub;
    this.duolabase = new DuolaBaseClient(this.db, this.autoImportAgentHub, options.externalMcpCaller);
    this.buildInfo = options.buildInfo ?? loadBuildInfoFromDisk(this.staticWebDir);
    this.nodeHub.requiredCommit = this.buildInfo.commit ?? '';
    this.nodePackages = this.staticWebDir && this.buildInfo.commit
      ? new NodeUpgradePackages(path.resolve(this.staticWebDir, '../node-runner'), this.buildInfo.commit) : null;
    const releaseDirs = options.mobileReleasesDir
      ? [path.resolve(options.mobileReleasesDir)]
      : [
          process.env.DUOLAWORK_MOBILE_RELEASES_DIR?.trim() || '',
          path.join(this.agentHubDir, 'mobile-releases'),
          path.resolve(this.space.filesRoot, '../mobile-releases'),
          this.staticWebDir ? path.resolve(this.staticWebDir, '../mobile-releases') : ''
        ]
          .filter(Boolean)
          .map(dir => path.resolve(dir));
    this.mobileReleases = new MobileReleaseStore([...new Set(releaseDirs)]);
    this.remoteAccess = options.enableRemoteAccess
      ? new RemoteAccessManager(this.db, {
          configFilePath: options.remoteAccessConfigPath,
          onPolicyChanged: options.onRemoteAccessPolicyChanged
        })
      : null;
    this.notifications = new Notifications(this.db, payload => this.threads.emit({ type: 'notification.created', payload }),
      args => this.duolabase.callTool('connector_call', args, 12_000), this.auth.notificationOrigin());
    this.presets = createPresetMateEngine(this.db, this.threads, this.space, this.duolabase, this.notifications);
    this.presets.onChanged = (instance) => {
      this.broadcastSse({ type: 'preset.updated', payload: { instance } });
    };
    this.enablePresetScheduler = options.enablePresetScheduler ?? (!runtimeProfile().testing && this.autoImportAgentHub);
    this.registry.onQuota = quota => this.notifications.inspectQuota(quota);
    this.nodeHub.onNodeHeartbeat = () => {
      const settings = this.notifications.settings;
      if (!settings.enabled) return;
      const members = this.db.listMembers().filter(member => !isExcludedClaudeVps(member));
      this.notifications.inspectNodes(this.nodeHub.listNodes(), new Set(members.flatMap(m => m.nodeId ? [m.nodeId] : [])));
      if (this.notifications.monitorsQuota && Date.now() >= this.nextQuotaPoll) {
        this.nextQuotaPoll = Date.now() + 180_000;
        for (const member of members.filter(isMemberQuotaSupported)) {
          void this.registry.memberQuota(member).then(quota => {
            if (quota && this.db.sqlite.isOpen) this.notifications.inspectQuota(quota);
          }).catch(() => {});
        }
      }
    };
    this.lockFilePath = options.lockFilePath ?? null;
    this.chooseDirectoryHandler = options.chooseDirectory;
    this.setThemeHandler = options.setTheme;
    this.externalMcpCaller = options.externalMcpCaller;

    const storedSeq = Number(this.db.getSetting<number>('sse_event_seq', 0)) || 0;
    this.eventSeq = Math.max(0, storedSeq);

    this.threads.subscribe((ev) => {
      this.notifications.handleEvent(ev, taskId => this.tasks.getTask(taskId)?.kind === 'scheduled');
      this.handleDeviceAlertEvent(ev);
      if (ev.type === 'thread.message' || ev.type === 'thread.message_updated' || ev.type === 'thread.activity' || ev.type?.startsWith('task.')) this.workmates.kick();
      if (ev.type === 'thread.space_updated' && ev.threadId) {
        const mainThreadId = this.workmates.mainThreadId(ev.threadId);
        if (mainThreadId !== ev.threadId) this.threads.emit({ type: 'thread.space_updated', threadId: mainThreadId });
      }
      this.broadcastSse(ev as Record<string, unknown>);
    });

    this.nodeHub.onNodesChanged = (nodes) => {
      this.threads.emit({ type: 'nodes.updated', payload: nodes });
      this.threads.emit({
        type: 'settings.companion_keepalive',
        payload: this.nodeHub.getCompanionKeepaliveStatus()
      });
    };
    this.nodeHub.onCompanionKeepaliveChanged = (status) => {
      this.threads.emit({ type: 'settings.companion_keepalive', payload: status });
    };
    this.nodeHub.onMembersChanged = () => {
      this.threads.emit({ type: 'thread.members_refreshed', payload: this.db.listMembers() });
    };
    this.registry.onLateThreadReceipt = () => { this.threads.syncReconciledThreadTurns(); };
    this.nodeHub.onReplayedAttemptResult = (payload) => {
      const att = this.registry.getAttempt(payload.attemptId);
      if (att && payload.ok && ['timed_out', 'late_ignored'].includes(att.status)) {
        this.registry.recoverLateThreadReply(att, payload);
        return;
      }
      if (!att || !['prepared', 'dispatched', 'running', 'reconciling'].includes(att.status)) {
        return;
      }
      const now = new Date().toISOString();
      if (payload.ok && (att.targetKind !== 'thread_message' || payload.text?.trim())) {
        const usage: ThreeTierUsage = {
          workbenchDispatches: att.usage.workbenchDispatches || 1,
          nativeTurns: 1,
          providerUsage: payload.providerUsage ?? att.usage.providerUsage
        };
        this.db.sqlite
          .prepare(
            `UPDATE v2_dispatch_attempts
             SET status = 'succeeded', slot_held = 0,
                 native_session_id = COALESCE(?, native_session_id),
                 native_turn_id = COALESCE(?, native_turn_id),
                 response_text = ?, usage_json = ?, bridge_meta_json = ?, error_message = NULL, settled_at = ?
             WHERE id = ?`
          )
          .run(
            payload.nativeSessionId ?? null,
            payload.nativeTurnId ?? null,
            payload.text ?? '',
            JSON.stringify(usage),
            JSON.stringify(turnReceiptMeta(att.bridgeMeta,payload)),
            now,
            payload.attemptId
          );
      } else {
        this.db.sqlite
          .prepare(
            `UPDATE v2_dispatch_attempts
             SET status = 'failed', slot_held = 0, error_message = ?, settled_at = ?
             WHERE id = ?`
          )
          .run(payload.ok ? EMPTY_TURN_REPLY : payload.errorMessage || '节点重放回执失败', now, payload.attemptId);
      }
      this.threads.syncReconciledThreadTurns();
      void this.tasks.reconcileInFlightTaskRuns().catch(() => {});
    };

    this.tasks.space = this.space;
    this.threads.space = this.space;
    this.threads.workMateContext = (threadId, briefId) => this.workmates.scopeTools(threadId, briefId);
    this.threads.workMateConfirmContext = (threadId, context) => this.workmates.briefs.confirmContext(threadId, context);
    this.threads.workMateWorkspace = threadId => this.threads.getThread(threadId) ?? undefined;
    this.tasks.workMateWorkspace = threadId => this.workmates.workspacePath(threadId);
    this.tasks.scopedToolExecutor = (claims, toolName, args) =>
      this.executeScopedAgentTool(claims, toolName, args);

    this.threads.actionHandler = {
      executeTool: (claims, toolName, args) => this.executeScopedAgentTool(claims, toolName, args),
      createOrUpdateTaskSync: (claims, args, newTaskId) => this.createOrUpdateTaskForAgentSync(claims, args, newTaskId),
      getActiveTasksSummaryForThread: (threadId) =>
        this.tasks.getActiveTasksSummaryForThread(threadId),
      getSpaceMaterialsSummaryForThread: (threadId, opts) =>
        this.space.getSpaceContextDigestForPrompt(threadId, opts)
    };

    if (this.autoImportAgentHub) {
      this.db.importExistingAgentHubReadOnly(this.agentHubDir);
    }
  }

  public setDesktopReady(buildId: string | null): void {
    this.desktopClientView = {
      ready: Boolean(buildId),
      buildId,
      updatedAt: new Date().toISOString()
    };
  }

  private disconnectSseForSession(sessionId: string): number {
    let closed = 0;
    for (const client of this.sseClients) {
      if (client.sessionId === sessionId) {
        try {
          client.res.end(`data: ${JSON.stringify({ type: 'auth.revoked', sessionId })}\n\n`);
        } catch {
          // ignore
        }
        this.sseClients.delete(client);
        closed += 1;
      }
    }
    return closed;
  }

  private loadHubCredentialsReadOnly(): { endpoint: string; adminKey: string } | null {
    return resolveAgentHubBridgeCredentials(path.join(this.agentHubDir, 'config.json'));
  }

  private async syncLegacyArchivesReadOnly(): Promise<void> {
    if (!this.autoImportAgentHub) return;
    const creds = this.loadHubCredentialsReadOnly();
    if (!creds) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${creds.endpoint}/v2/channels`, {
        headers: { Authorization: `Bearer ${creds.adminKey}` },
        signal: controller.signal
      });
      if (!res.ok) return;
      const data = (await res.json()) as { items?: Array<Record<string, unknown>> };
      const items = Array.isArray(data.items) ? data.items : [];
      const filtered = items
        .filter((ch) => {
          const name = String(ch.name || '');
          const id = String(ch.id || '');
          return Boolean(id) && !name.startsWith('[v2-isolated]');
        })
        .slice(0, 30);

      const now = new Date().toISOString();
      this.db.inTransaction(() => {
        const stmt = this.db.sqlite.prepare(
          `INSERT INTO v2_legacy_archives (id, name, kind, meta_json, imported_at)
           VALUES (?, ?, 'channel', ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             meta_json = excluded.meta_json,
             imported_at = excluded.imported_at`
        );
        for (const ch of filtered) {
          stmt.run(
            String(ch.id),
            String(ch.name || ch.id),
            JSON.stringify({
              updatedAt: ch.updatedAt ?? ch.createdAt ?? null,
              topic: ch.topic ?? null,
              memberIds: Array.isArray(ch.memberIds) ? ch.memberIds : []
            }),
            String(ch.updatedAt || now)
          );
        }
      });
      if (filtered.length > 0) {
        this.threads.emit({ type: 'thread.archives_synced', payload: { count: filtered.length } });
      }
    } catch {
      // ignore offline or optional remote archive failure
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read-only sync of ALL non-ClaudeVPS members from the remote 1.9.6 Hub `/v2/workspace`,
   * preserving local T3-style Coding Agents (`Codex`, `Claude`, `Gemini (本机)`) and `Gemini2VPS` `native-runtime`.
   */
  public async syncLegacyWorkspaceMembersReadOnly(healthOnly = false): Promise<number> {
    if (this.legacySyncInFlight) {
      if (healthOnly) return this.legacySyncInFlight;
      await this.legacySyncInFlight;
      return this.syncLegacyWorkspaceMembersReadOnly();
    }
    this.legacySyncInFlight = this.readLegacyWorkspace(healthOnly);
    try {
      return await this.legacySyncInFlight;
    } finally {
      this.legacySyncInFlight = null;
    }
  }

  private markUnavailableHubMembers(ids: Set<string>, message: string): number {
    let changed = 0;
    for (const member of this.db.listMembers()) {
      if (member.driverKind !== 'remote-bridge' || member.config.remoteMode !== 'hub-channel' || ids.has(member.id)) continue;
      if (member.status === 'offline' && member.statusMessage === message) continue;
      this.db.upsertMember({ ...member, status: 'offline', statusMessage: message, updatedAt: new Date().toISOString() });
      changed++;
    }
    return changed;
  }

  private async readLegacyWorkspace(healthOnly: boolean): Promise<number> {
    if (!this.autoImportAgentHub && !healthOnly) return 0;
    if (healthOnly && !this.db.listMembers().some(m => m.driverKind === 'remote-bridge' && m.config.remoteMode === 'hub-channel')) return 0;
    const creds = this.loadHubCredentialsReadOnly();


    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      if (!creds) throw new Error('缺少 Hub 连接配置');
      const res = await fetch(`${creds.endpoint}/v2/workspace`, {
        headers: { Authorization: `Bearer ${creds.adminKey}` },
        signal: controller.signal
      });
      if (!res.ok) throw new Error('Hub 状态读取失败');
      const ws = (await res.json()) as {
        members?: Array<Record<string, any>>;
        connections?: Array<Record<string, any>>;
        accounts?: Array<Record<string, any>>;
      };
      const remoteMembers = Array.isArray(ws.members) ? ws.members : [];
      if (!Array.isArray(ws.members) || !Array.isArray(ws.connections)) throw new Error('Hub 状态不完整');

      const connById = new Map<string, Record<string, any>>();
      for (const c of ws.connections ?? []) {
        if (c?.id) connById.set(String(c.id), c);
      }
      const accById = new Map<string, Record<string, any>>();
      for (const a of ws.accounts ?? []) {
        if (a?.id) accById.set(String(a.id), a);
      }

      const localConnByMemberId = new Map<string, Record<string, any>>();
      const acPath = path.join(this.agentHubDir, 'agent-connections.json');
      if (fs.existsSync(acPath)) {
        try {
          const ac = JSON.parse(fs.readFileSync(acPath, 'utf8')) as {
            accounts?: Record<string, Record<string, any>>;
          };
          for (const rec of Object.values(ac.accounts ?? {})) {
            if (rec?.memberId && rec.enabled !== false) {
              localConnByMemberId.set(String(rec.memberId), rec);
            }
          }
        } catch {
          // ignore unreadable optional file
        }
      }

      const cfgPath = path.join(this.agentHubDir, 'config.json');
      let synced = 0;

      this.db.inTransaction(() => {
        for (const rm of remoteMembers) {
          const id = String(rm?.id || '').trim();
          if (!id) continue;
          const name = String(rm.name || id).trim();
          const platformId = String(rm.platformId || rm.platform || '').trim();

          if (
            isExcludedClaudeVps({
              id,
              name,
              platformId,
              driverKind: 'remote-bridge',
              location: 'remote-bridge'
            })
          ) {
            continue;
          }

          const existing = this.db.getMember(id);
          if (healthOnly && (existing?.driverKind !== 'remote-bridge' || existing.config.remoteMode !== 'hub-channel')) continue;
          // Preserve remote-node Execution Node runners & pure local T3-style Coding Agents without overwriting their drivers!
          if (
            existing &&
            (existing.driverKind === 'remote-node' ||
              (existing.location === 'local' &&
                (existing.driverKind === 'codex-app-server' ||
                  existing.driverKind === 'acp-stdio' ||
                  existing.driverKind === 'claude-cli')))
          ) {
            continue;
          }

          // Preserve Gemini2VPS native-runtime bridge mode
          if (id === 'member_ccdf940ba6d3426da01b9f65048909e2') {
            this.db.upsertMember({
              id,
              name: name || 'Gemini2VPS',
              platformId: platformId || 'antigravity',
              driverKind: 'remote-bridge',
              location: 'remote-bridge',
              capabilities: existing?.capabilities ?? {
                supportsIsolatedSessions: true,
                supportsSessionResume: true,
                supportsCancel: false,
                maxConcurrentRuns: 2
              },
              status: existing?.status ?? 'ready',
              statusMessage: existing?.statusMessage ?? '远端 Antigravity 运行端在线桥接',
              config: {
                ...(existing?.config ?? {}),
                agentHubConfigPath: cfgPath,
                remoteMode: 'native-runtime',
                accountId: rm.accountId ?? null
              }
            });
            synced += 1;
            continue;
          }

          const conn = connById.get(id);
          const acc = rm.accountId ? accById.get(String(rm.accountId)) : null;
          const localConn = localConnByMemberId.get(id);
          const transport = String(conn?.transport || rm.mode || acc?.mode || 'connector');
          const evaluated = evaluateHubChannelMemberHealth(conn, rm, localConn, transport);
          const status = evaluated.status === 'busy' ? 'ready' : evaluated.status;
          const statusMessage = evaluated.message;

          if (healthOnly && existing) {
            if (existing.status !== status || existing.statusMessage !== statusMessage) {
              this.db.upsertMember({ ...existing, status, statusMessage, updatedAt: new Date().toISOString() });
              synced++;
            }
            continue;
          }

          this.db.upsertMember({
            id,
            name,
            platformId: platformId || 'remote',
            driverKind: 'remote-bridge',
            location: 'remote-bridge',
            capabilities: {
              supportsIsolatedSessions: false,
              supportsSessionResume: false,
              supportsCancel: false,
              maxConcurrentRuns: 1
            },
            status,
            statusMessage,
            config: {
              agentHubConfigPath: cfgPath,
              remoteMode: 'hub-channel',
              hubTransport: transport,
              accountId: rm.accountId ?? null
            }
          });
          synced += 1;
        }
      });

      synced += this.markUnavailableHubMembers(new Set(remoteMembers.map((m) => m.id)), 'Hub 已无该成员');
      if (synced > 0) {
        this.threads.emit({ type: 'thread.members_refreshed', payload: this.db.listMembers() });
      }
      return synced;
    } catch {
      const changed = this.markUnavailableHubMembers(new Set(), '暂时无法从 Hub 确认接收状态');
      if (changed) this.threads.emit({ type: 'thread.members_refreshed', payload: this.db.listMembers() });
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  public setExternalMcpCaller(
    fn: (toolName: string, args: Record<string, unknown>) => Promise<unknown>
  ): void {
    this.externalMcpCaller = fn;
    this.duolabase.setExternalCaller(fn);
  }

  private requireTaskInConversation(claims: ScopedTurnClaims, taskId: string) {
    this.sandbox.assertLeadPermission(claims, taskId);
    const task = this.tasks.getTask(taskId);
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
    if (this.workmates.mainThreadId(task.sourceThreadId) !== this.workmates.mainThreadId(claims.threadId)) {
      throw new SandboxForbiddenError('forbidden_task', '该任务不属于本组对话');
    }
    return task;
  }

  private async manageTaskForAgent(claims: ScopedTurnClaims, args: Record<string, unknown>) {
    this.sandbox.assertThreadTaskPermission(claims);
    const action = args.action;
    if (action === 'list') {
      const tasks = this.workmates.familyThreadIds(claims.threadId)
        .flatMap(sourceThreadId => this.tasks.listTasks({ sourceThreadId }));
      return { tasks: tasks.map(({ id, title, kind, status, cronExpr, intervalSeconds, timezone, leadMemberId, scheduleEnabled }) =>
        ({ id, title, kind, status, cronExpr, intervalSeconds, timezone, leadMemberId, scheduleEnabled })) };
    }
    if (action !== 'pause' && action !== 'resume' && action !== 'delete') {
      throw Object.assign(new Error('无效的任务操作'), { statusCode: 400 });
    }
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) throw Object.assign(new Error('请指定任务 ID'), { statusCode: 400 });
    this.requireTaskInConversation(claims, taskId);
    if (action === 'delete') return { taskId, ...await this.tasks.deleteTask(taskId) };
    const { status, scheduleEnabled } = this.tasks.setPaused(taskId, action === 'pause');
    return { task: { id: taskId, status, scheduleEnabled } };
  }

  private createOrUpdateTaskForAgentSync(
    claims: ScopedTurnClaims,
    args: Record<string, unknown>,
    newTaskId?: string
  ) {
    this.sandbox.assertThreadTaskPermission(claims);
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    const existing = taskId ? this.requireTaskInConversation(claims, taskId) : null;
    const kind = args.kind === 'scheduled' || args.kind === 'once' ? args.kind : existing?.kind ?? 'once';
    if (existing && kind !== existing.kind) {
      throw Object.assign(new Error('已有任务的类型不可更改'), { statusCode: 400 });
    }
    const assignment = this.workmates.taskAssignment(claims.threadId, claims.attemptId);
    const requested = typeof args.targetThreadId === 'string' ? args.targetThreadId.trim()
      : typeof args.mateThreadId === 'string' ? args.mateThreadId.trim() : '';
    const target = !existing && requested && !assignment ? this.workmates.resolveTaskThread(claims.threadId, requested) : null;
    const executionThreadId = existing?.sourceThreadId ?? assignment?.target_thread_id ?? target?.id ?? claims.threadId;
    const originThreadId = assignment?.source_thread_id ?? claims.threadId;
    const rawLead = typeof args.leadMemberId === 'string' ? args.leadMemberId.trim() : '';
    const startImmediately = kind === 'once' || args.startImmediately === true;
    const cronExpr = typeof args.cronExpr === 'string' || args.cronExpr === null
      ? args.cronExpr : typeof args.intervalSeconds === 'number' ? null : undefined;
    const intervalSeconds = typeof args.intervalSeconds === 'number' || args.intervalSeconds === null
      ? args.intervalSeconds : typeof args.cronExpr === 'string' ? null : undefined;
    const outcome = parseOutcome(args.outcome);
    const steps = Array.isArray(args.steps) ? args.steps
      : outcome && existing?.spec.steps.length === 1 ? [{ ...existing.spec.steps[0], outcome }] : [];
    const created = this.db.inTransaction(() => {
      const result = this.tasks.createOrUpdateTask({
        taskId: existing?.id ?? newTaskId,
        sourceThreadId: executionThreadId,
        requesterMemberId: target?.activeOwnerMemberId || claims.memberId,
        title: String(args.title ?? existing?.title ?? ''),
        kind,
        cronExpr,
        intervalSeconds,
        timezone:
          typeof args.timezone === 'string' && args.timezone.trim() ? args.timezone.trim() : existing?.timezone,
        leadMemberId: rawLead === 'self' ? claims.memberId : rawLead || target?.activeOwnerMemberId || existing?.leadMemberId || claims.memberId,
        spec: {
          outcome,
          goal: String(args.goal ?? existing?.spec.goal ?? args.title ?? ''),
          acceptanceCriteria:
            typeof args.acceptanceCriteria === 'string' ? args.acceptanceCriteria : undefined,
          steps
        },
        startImmediately
      });
      if (!existing && originThreadId !== executionThreadId) {
        this.threads.appendSystemMessage({
          threadId: originThreadId,
          authorKind: 'system_task_card',
          authorId: claims.memberId,
          body: `已派出任务《${result.task.title}》`,
          taskCard: { taskId: result.task.id, kind: 'handoff' }
        });
      }
      return result;
    });
    if (created.initialRun) {
      void this.tasks.driveRun(created.initialRun.id).catch(() => {});
    }
    return { ...created, executionThreadId: this.workmates.taskThreadId(created.task) };
  }

  private readScopedTurnExport(attemptId: string, localPath: string, cwd: string) {
    const stage = path.isAbsolute(localPath) ? getWorkMateStage(this.db, attemptId) : null;
    if (stage) {
      const canonical = fs.existsSync(localPath) ? fs.realpathSync(localPath) : localPath;
      const bound = path.relative(stage.root, canonical);
      if (bound && !path.isAbsolute(bound) && bound !== '..' && !bound.startsWith('..' + path.sep)) {
        return readTurnExport(bound, cwd);
      }
    }
    return readTurnExport(localPath, cwd);
  }

  /**
   * Executes a scoped tool call from a managed Agent turn, enforcing RBAC & DuolaBase policies!
   */
  public async executeScopedAgentTool(
    claims: ScopedTurnClaims,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const step = claims.principalKind === 'task_worker' ? claims.stepId : null;
    if(THREAD_ORCHESTRATION_NAMES.has(toolName)){
      if(claims.principalKind!=='thread_owner')throw new SandboxForbiddenError('forbidden_thread','仅会话负责人可操作会话工具');
      const thread=this.threads.getThread(claims.threadId);const message=this.threads.activeTurnMessage(claims.threadId);
      if(!thread||message?.attemptId!==claims.attemptId)throw new SandboxForbiddenError('forbidden_thread','原回合已结束');
      const mode=thread.interactionMode==='plan'?'read_only':thread.permissionMode??'full_access';
      return this.threadTools.tool(thread.id,toolName,args,mode,claims.attemptId,request=>this.threads.approvals.request({threadId:thread.id,messageId:message.id,attemptId:claims.attemptId},request),
        ()=>this.threads.activeTurnMessage(thread.id)?.attemptId===claims.attemptId);
    }
    if(DEBUG_TOOL_NAMES.has(toolName)){
      if(claims.principalKind!=='thread_owner'||claims.toolPolicy==='none')throw new SandboxForbiddenError('forbidden_debug','仅会话负责人可操作调试工具');
      const thread=this.threads.getThread(claims.threadId);const message=this.threads.activeTurnMessage(claims.threadId);
      if(!thread||thread.interactionMode==='plan'||message?.attemptId!==claims.attemptId)throw new SandboxForbiddenError('forbidden_debug','原回合不可操作调试工具');
      const mode=thread.permissionMode??'full_access';
      return this.debugging.tool(thread.id,message.id,toolName,args,mode,request=>this.threads.approvals.request({threadId:thread.id,messageId:message.id,attemptId:claims.attemptId},request),
        ()=>this.threads.activeTurnMessage(thread.id)?.attemptId===claims.attemptId&&(this.threads.getThread(thread.id)?.permissionMode??'full_access')===mode);
    }
    if (DEVELOPMENT_TOOL_NAMES.has(toolName)) {
      if (claims.principalKind !== 'thread_owner' || claims.toolPolicy === 'none') throw new SandboxForbiddenError('forbidden_project', '仅会话负责人可操作项目');
      const thread = this.threads.getThread(claims.threadId);
      if (!thread || thread.interactionMode === 'plan') throw new SandboxForbiddenError('forbidden_project', '方案调研期间不可操作项目');
      const mode = thread.permissionMode ?? 'full_access';
      return this.development.tool(thread.id, toolName, args, mode, async request => {
        const row = this.db.sqlite.prepare('SELECT id FROM v2_thread_messages WHERE attempt_id=? AND thread_id=? AND turn_status=\'running\'').get(claims.attemptId, thread.id);
        return row ? this.threads.approvals.request({threadId:thread.id,attemptId:claims.attemptId,messageId:String(row.id)},request) : null;
      }, () => this.threads.activeTurnMessage(thread.id)?.attemptId === claims.attemptId &&
        this.threads.getThread(thread.id)?.permissionMode === mode);
    }
    if (toolName.startsWith('workmate_')) {
      if (claims.principalKind !== 'thread_owner') throw new SandboxForbiddenError('forbidden_workmate', '仅会话负责人可控制 Mate');
      if (claims.toolPolicy === 'none' && ['workmate_brief_update', 'workmate_send', 'workmate_watch', 'workmate_checkpoint', 'workmate_file_write'].includes(toolName)) {
        throw new SandboxForbiddenError('forbidden_workmate_readonly', '只读回合不可修改协作卡或派发任务');
      }
      if (toolName === 'workmate_context') return this.workmates.familyHistory(claims.threadId, String(args.threadId || ''),
        typeof args.fromSeq === 'number' && Number.isSafeInteger(args.fromSeq) ? args.fromSeq : undefined,
        typeof args.toSeq === 'number' && Number.isSafeInteger(args.toSeq) ? args.toSeq : undefined,
        typeof args.briefId === 'string' ? args.briefId : undefined);
      if (toolName === 'workmate_brief_update') {
        try { return this.workmates.briefs.update(claims.threadId, args); }
        catch { return { saved: false, note: '协作卡暂未保存，可继续正常对话与投递，稍后再试。' }; }
      }
      if (toolName === 'workmate_send') {
        const body = String(args.body || '');
        const target = String(args.threadId || '');
        const eventId = claims.attemptId + ':' + createHash('sha256').update(JSON.stringify([target, body])).digest('hex');
        return this.workmates.send({ sourceThreadId: claims.threadId, targetThreadId: target, eventId, body,
          preferSteer: args.preferSteer !== false, briefId: typeof args.briefId === 'string' ? args.briefId : undefined });
      }
      if (toolName === 'workmate_watch') {
        const mainThreadId = this.workmates.mainThreadId(claims.threadId);
        const targetThreadId = typeof args.targetThreadId === 'string' ? args.targetThreadId : undefined;
        const targetMessageId = typeof args.targetMessageId === 'string' ? args.targetMessageId : undefined;
        const targetRunId = typeof args.targetRunId === 'string' ? args.targetRunId : undefined;
        const run = targetRunId ? this.tasks.getRun(targetRunId) : null;
        const targetThread = targetThreadId ?? (targetMessageId ? this.threads.getMessage(targetMessageId)?.threadId : undefined)
          ?? (run ? this.tasks.getTask(run.taskId)?.sourceThreadId : undefined);
        const observerThreadId = typeof args.observerThreadId === 'string' ? args.observerThreadId
          : typeof args.mateThreadId === 'string' ? args.mateThreadId
          : targetThread === mainThreadId && claims.threadId === mainThreadId
            ? this.workmates.create(mainThreadId, { isDefault: true }).thread.id : claims.threadId;
        if (this.workmates.mainThreadId(observerThreadId) !== mainThreadId) {
          throw new SandboxForbiddenError('forbidden_workmate_family', '该检查会话不属于当前会话组');
        }
        return this.workmates.watch({ observerThreadId, targetThreadId, targetMessageId, targetRunId,
          intervalSeconds: typeof args.intervalSeconds === 'number' ? args.intervalSeconds : null,
          review: args.review === true, checkpoints: args.checkpoints === true, autoRework: args.autoRework === true,
          instructions: typeof args.instructions === 'string' ? args.instructions : undefined });
      }
      if (toolName === 'workmate_checkpoint') {
        return this.workmates.reportCheckpoint(claims.threadId, claims.attemptId, {
          key: typeof args.key === 'string' ? args.key : '',
          title: typeof args.title === 'string' ? args.title : '',
          summary: typeof args.summary === 'string' ? args.summary : '',
          paths: Array.isArray(args.paths) ? args.paths.map(value => String(value)) : undefined
        });
      }
      if (toolName === 'workmate_file_read') return this.workmates.readWorkspace(claims.threadId, typeof args.path === 'string' ? args.path : undefined);
      if (toolName === 'workmate_material_read' && (args.kind === 'document' || args.kind === 'file' || args.kind === 'link')) {
        const id = String(args.id || '');
        const material = this.space.readMaterialForAgent(claims.threadId, args.kind, id);
        if (args.kind === 'document') this.space.observeDocument(claims.attemptId, id, Number(material.headVersion));
        return material;
      }
      if (toolName === 'workmate_file_write' && (args.baseSha256 === null || typeof args.baseSha256 === 'string') && typeof args.content === 'string') {
        return this.workmates.writeWorkspace(claims.threadId, String(args.path || ''), args.baseSha256, args.content);
      }
      throw new Error('无效的 WorkMate 工具参数');
    }
    if (toolName === 'artifact_read') {
      const artId = String(args.artifactId || '');
      const art = this.artifacts.getArtifact(artId);
      if (!art) throw new Error(`文稿不存在: ${artId}`);
      this.sandbox.assertArtifactPermission(claims, art, 'read');
      return art;
    }

    if (toolName === 'artifact_write') {
      const artId = String(args.artifactId || '');
      const art = this.artifacts.getArtifact(artId);
      if (!art) throw new Error(`文稿不存在: ${artId}`);
      this.sandbox.assertArtifactPermission(claims, art, 'write');
      const expectedBase =
        args.expectedBaseVersion !== undefined
          ? Number(args.expectedBaseVersion)
          : art.headVersion;
      return this.artifacts.writeArtifact({
        artifactId: artId,
        expectedBaseVersion: expectedBase,
        title: typeof args.title === 'string' ? args.title : undefined,
        content: String(args.content ?? ''),
        writerKind: 'agent',
        writerId: claims.memberId,
        attemptId: claims.attemptId
      });
    }

    if (toolName === 'thread_read_history') {
      if (claims.principalKind === 'task_worker') {
        throw new SandboxForbiddenError(
          'worker_cannot_read_main_chat',
          '任务执行人禁止读取主对话历史记录'
        );
      }
      const fromSeq = Number(args.fromSeq ?? 1);
      const toSeq = Number(args.toSeq ?? fromSeq + 30);
      return {
        items: this.threads.listMessages(claims.threadId, { fromSeq, toSeq })
      };
    }

    if (toolName === 'task_ask_clarification') {
      this.sandbox.assertThreadTaskPermission(claims);
      return { ok: true, recorded: true };
    }

    if (toolName === 'task_create_or_update') {
      return this.createOrUpdateTaskForAgentSync(claims, args);
    }

    if (toolName === 'task_manage') {
      return this.manageTaskForAgent(claims, args);
    }

    if (toolName === 'task_review_step' || toolName === 'task_complete_run') {
      this.sandbox.assertLeadPermission(claims, typeof args.taskId === 'string' ? args.taskId : undefined);
      return { ok: true };
    }

    if (toolName === 'step_read_context') {
      const runId = String(args.runId || claims.runId || '');
      const stepId = String(args.stepId || claims.stepId || '');
      this.sandbox.assertWorkerStepPermission(claims, runId, stepId);
      const step = this.tasks.getStep(stepId);
      if (!step) throw new Error('步骤不存在');
      return {
        stepId: step.id,
        title: step.title,
        brief: step.brief,
        acceptanceCriteria: step.acceptanceCriteria
      };
    }

    if (toolName === 'space_list_materials') {
      const space = this.space.listSpace(claims.threadId);
      return {
        folders: space.folders.map((f) => ({
          id: f.id,
          title: f.title,
          parentFolderId: f.parentFolderId,
          path: this.space.getFolderPath(claims.threadId, f.id)
        })),
        items: space.items.map((it) => ({
          kind: it.kind,
          id: it.id,
          title: it.title,
          folderId: it.folderId,
          folderPath: this.space.getFolderPath(claims.threadId, it.folderId),
          version: it.version,
          mimeType: it.mimeType,
          sizeBytes: it.sizeBytes,
          url: it.url,
          updatedAt: it.updatedAt,
          excerpt: it.excerpt
        }))
      };
    }

    if (toolName === 'space_read_material') {
      const kind = String(args.kind || '') as SpaceItemKind;
      const id = String(args.id || '');
      if (!['document', 'file', 'link'].includes(kind) || !id) {
        throw new Error('请指定有效的资料类型 (document/file/link) 与 ID');
      }
      const material = this.space.readMaterialForAgent(claims.threadId, kind, id);
      if (kind === 'document') this.space.observeDocument(claims.attemptId, id, Number(material.headVersion));
      return material;
    }

    if (toolName === 'space_create_folder') {
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '';
      const rawTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '';
      const parentFolderId =
        typeof args.parentFolderId === 'string' && args.parentFolderId.trim()
          ? args.parentFolderId.trim()
          : null;
      const targetSpec = rawPath || rawTitle;
      if (!targetSpec) {
        throw new Error('请提供文件夹名称 (title) 或路径 (path)');
      }
      const folder = this.space.ensureFolderPath(claims.threadId, targetSpec, parentFolderId);
      this.threads.emit({ type: 'thread.space_updated', threadId: claims.threadId });
      return {
        ok: true,
        folder,
        path: this.space.getFolderPath(claims.threadId, folder.id)
      };
    }

    if (toolName === 'space_upload_to_connector') {
      const { fileId, connectorId, toolName: target, base64Field: field } = args;
      if (typeof fileId !== 'string' || typeof connectorId !== 'string' || !connectorId ||
          typeof target !== 'string' || !target || typeof field !== 'string' ||
          !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(field) || field in Object.prototype) {
        throw new Error('请指定资料文件、连接器、上传工具和有效的 Base64 字段名');
      }
      this.sandbox.assertExternalToolAllowed(claims, 'connector_call', { toolName: target });
      const metadata = args.arguments ?? {};
      if (typeof metadata !== 'object' || Array.isArray(metadata) || Object.hasOwn(metadata, field)) {
        throw new Error('上传参数只需填写元数据，文件内容由资料区提供');
      }
      const active = this.space.listSpace(claims.threadId).items.some(it => it.kind === 'file' && it.id === fileId);
      const found = active && this.space.getFileWithPath(fileId);
      if (!found) throw new Error('当前协作空间中没有这个可用文件');
      // DuolaBase MCP accepts a 2 MiB JSON request, including the Base64 and envelope.
      const maxBody = 2 * 1024 * 1024;
      if (4 * Math.ceil(found.file.sizeBytes / 3) > maxBody) throw new Error('文件超过连接器单次内联上传大小');
      const bytes = await fs.promises.readFile(found.absPath);
      const payload = {
        connectorId, toolName: target,
        arguments: { ...metadata, [field]: bytes.toString('base64') },
        requestId: createHash('sha256').update(JSON.stringify([
          claims.attemptId, connectorId, target, field, Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b))
        ])).update(bytes).digest('hex')
      };
      if (Buffer.byteLength(JSON.stringify(payload)) + 256 > maxBody) throw new Error('文件及元数据超过连接器单次请求大小');
      if (step && !this.tasks.outcomes.claimWrite(step,toolName,args)) return {alreadySubmitted:true, message:'已提交本次上传，请核对原结果。'};
      return this.duolabase.callTool('connector_call', payload, 60_000);
    }

    if (toolName === 'space_save_file') {
      let name = typeof args.name === 'string' ? args.name.trim() : '';
      let dataBase64 = typeof args.dataBase64 === 'string' ? args.dataBase64 : undefined;
      const content = typeof args.content === 'string' ? args.content : undefined;
      const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : '';

      // If running directly on the same host (without remote node-runner hydration), hydrate localPath here
      if (localPath && !dataBase64 && content === undefined) {
        const member = this.db.getMember(claims.memberId);
        if (member?.driverKind === 'remote-node') throw new Error('请由执行节点读取本回合文件再上传');
        const cwd = this.registry.localTurnDirectory(claims.attemptId);
        if (!cwd) throw new Error('本回合工作目录已关闭');
        dataBase64 = this.readScopedTurnExport(claims.attemptId, localPath, cwd).toString('base64');
        if (!name) name = path.basename(localPath);
      }

      if (!name) {
        throw new Error('请提供文件名 (name)');
      }
      const saved = this.space.saveOrUpdateFileForAgent({
        threadId: claims.threadId,
        name,
        content,
        dataBase64,
        mimeType: typeof args.mimeType === 'string' ? args.mimeType : undefined,
        folderId: typeof args.folderId === 'string' ? args.folderId : null,
        folderPath: typeof args.folderPath === 'string' ? args.folderPath : undefined,
        uploaderId: claims.memberId,
        replaceExisting: args.replaceExisting !== false
      });
      this.threads.emit({ type: 'thread.space_updated', threadId: claims.threadId });
      if (step) {
        const file = this.space.getFileWithPath(saved.file.id);
        if (!file) throw new Error('写入后的文件未找到，请重新保存');
        const digest = createHash('sha256');
        for await (const chunk of fs.createReadStream(file.absPath)) digest.update(chunk);
        if (digest.digest('hex') !== saved.file.sha256) throw new Error('写入后的文件与提交内容不一致，请重新保存');
        this.tasks.outcomes.recordMaterial(step, {
          kind: 'file', resource_id: saved.file.id, name: saved.file.name,
          folder_path: saved.folderPath.replace(/^\/+|\/+$/g, ''), revision: saved.file.sha256
        });
      }
      const previewUrl = `/api/v2/space/files/${encodeURIComponent(saved.file.id)}`;
      return {
        ok: true,
        kind: 'file',
        id: saved.file.id,
        name: saved.file.name,
        mimeType: saved.file.mimeType,
        sizeBytes: saved.file.sizeBytes,
        folderId: saved.folderId,
        folderPath: saved.folderPath,
        replaced: saved.replaced,
        updatedAt: saved.file.updatedAt,
        previewUrl,
        ...(saved.file.mimeType.startsWith('image/')
          ? { markdownEmbed: `![${saved.file.name}](${previewUrl})` }
          : {})
      };
    }

    if (toolName === 'chat_attach_image') {
      let name = typeof args.name === 'string' ? args.name.trim() : '';
      let dataBase64 = typeof args.dataBase64 === 'string' ? args.dataBase64 : undefined;
      const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : '';

      if (localPath && !dataBase64) {
        const member = this.db.getMember(claims.memberId);
        if (member?.driverKind === 'remote-node') throw new Error('请由执行节点读取本回合文件再上传');
        const cwd = this.registry.localTurnDirectory(claims.attemptId);
        if (!cwd) throw new Error('本回合工作目录已关闭');
        dataBase64 = this.readScopedTurnExport(claims.attemptId, localPath, cwd).toString('base64');
        if (!name) name = path.basename(localPath);
      }

      if (!dataBase64) throw new Error('请提供图片内容 (localPath 或 dataBase64)');
      if (!name) name = 'image.png';
      const cleanedB64 = dataBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      const buf = Buffer.from(cleanedB64, 'base64');
      const saved = this.space.saveChatImageBuffer({
        threadId: claims.threadId,
        name,
        mimeType: typeof args.mimeType === 'string' ? args.mimeType : undefined,
        buffer: buf,
        uploaderId: claims.memberId,
        reuseIdentical: true
      });
      const alt = typeof args.alt === 'string' && args.alt.trim() ? args.alt.trim() : saved.name;
      return {
        ok: true,
        id: saved.id,
        name: saved.name,
        mimeType: saved.mimeType,
        sizeBytes: saved.sizeBytes,
        url: saved.url,
        markdownEmbed: `![${alt}](${saved.url})`
      };
    }

    if (toolName === 'space_save_document') {
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const content = typeof args.content === 'string' ? args.content : '';
      if (!title) throw new Error('请提供文档标题 (title)');
      const saved = this.space.saveOrUpdateDocumentForAgent({
        expectedBaseVersion: typeof args.expectedBaseVersion === "number" ? args.expectedBaseVersion : undefined,
        threadId: claims.threadId,
        title,
        content,
        documentId: typeof args.documentId === 'string' ? args.documentId : null,
        folderId:
          args.folderId === null
            ? null
            : typeof args.folderId === 'string'
              ? args.folderId
              : undefined,
        folderPath: typeof args.folderPath === 'string' ? args.folderPath : undefined,
        writerId: claims.memberId,
        attemptId: claims.attemptId
      });
      if (step) this.tasks.outcomes.recordMaterial(step,{kind:'document',resource_id:saved.artifact.id,name:saved.artifact.title,folder_path:saved.folderPath.replace(/^\/+|\/+$/g,''),revision:String(saved.artifact.headVersion)});
      this.threads.emit({ type: 'thread.space_updated', threadId: claims.threadId });
      return {
        ok: true,
        kind: 'document',
        id: saved.artifact.id,
        title: saved.artifact.title,
        version: saved.artifact.headVersion,
        folderId: saved.folderId,
        folderPath: saved.folderPath,
        created: saved.created,
        updatedAt: saved.artifact.updatedAt
      };
    }

    if (toolName === 'space_save_link') {
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const urlStr = typeof args.url === 'string' ? args.url.trim() : '';
      if (!urlStr) throw new Error('请提供有效链接地址 (url)');
      const folderId = this.space.resolveTargetFolderId(claims.threadId, {
        folderId: typeof args.folderId === 'string' ? args.folderId : null,
        folderPath: typeof args.folderPath === 'string' ? args.folderPath : undefined
      });
      const link = this.space.createLink({
        threadId: claims.threadId,
        title: title || urlStr,
        url: urlStr,
        note: typeof args.note === 'string' ? args.note : '',
        folderId
      });
      this.threads.emit({ type: 'thread.space_updated', threadId: claims.threadId });
      return {
        ok: true,
        kind: 'link',
        id: link.id,
        title: link.title,
        url: link.url,
        folderId,
        folderPath: this.space.getFolderPath(claims.threadId, folderId)
      };
    }

    if (toolName === 'space_move_item') {
      const kind = String(args.kind || '') as SpaceItemKind;
      const id = String(args.id || '').trim();
      if (!['document', 'file', 'link'].includes(kind) || !id) {
        throw new Error('请指定有效的资料类型 (document/file/link) 与 ID');
      }
      // Enforce thread scope before mutating
      const active = this.space.listSpace(claims.threadId).items.find((it) => it.kind === kind && it.id === id);
      if (!active) {
        throw new Error('协作空间资料不存在或不属于当前对话');
      }
      let nextFolderId: string | null | undefined = undefined;
      if (args.folderId === null || args.folderPath === '') {
        nextFolderId = null;
      } else if (
        (typeof args.folderId === 'string' && args.folderId.trim()) ||
        (typeof args.folderPath === 'string' && args.folderPath.trim())
      ) {
        nextFolderId = this.space.resolveTargetFolderId(claims.threadId, {
          folderId: typeof args.folderId === 'string' ? args.folderId : null,
          folderPath: typeof args.folderPath === 'string' ? args.folderPath : undefined
        });
      }
      if (nextFolderId !== undefined) {
        this.space.mutateItem({ kind, id, action: 'move', folderId: nextFolderId });
      }
      if (typeof args.title === 'string' && args.title.trim()) {
        this.space.mutateItem({ kind, id, action: 'rename', title: args.title.trim() });
      }
      this.threads.emit({ type: 'thread.space_updated', threadId: claims.threadId });
      const finalFolderId = nextFolderId !== undefined ? nextFolderId : active.folderId;
      return {
        ok: true,
        kind,
        id,
        folderId: finalFolderId,
        folderPath: this.space.getFolderPath(claims.threadId, finalFolderId)
      };
    }

    // External DuolaBase tool proxy (enforcing read-only vs write vs disabled switch!)
    if (toolName.startsWith('duolabase:')) {
      const mcpTool = toolName.slice('duolabase:'.length);
      this.sandbox.assertExternalToolAllowed(claims, mcpTool, args);
      if (step) {
        const httpWrite = mcpTool==='vault_http_proxy' && !['GET','HEAD','OPTIONS'].includes(String(args.method || 'GET').toUpperCase());
        const connectorWrite = mcpTool==='connector_call' && this.tasks.outcomes.get(step)?.spec.kind==='external' && !isReadOnlyConnectorTool(String(args.toolName || ''));
        if ((httpWrite || connectorWrite) && !this.tasks.outcomes.claimWrite(step,toolName,args)) {
          return {alreadySubmitted:true, message:'本步已提交同一操作，请只读核对原结果。'};
        }
      }
      if (this.externalMcpCaller) {
        return this.externalMcpCaller(mcpTool, args);
      }
      if (this.duolabase.getPublicStatus().hasToken) {
        return this.duolabase.callTool(mcpTool, args);
      }
      return { proxied: true, mcpTool };
    }

    throw new SandboxForbiddenError('unknown_or_forbidden_tool', `未授权或未知工具: ${toolName}`);
  }

  public async listen(port = 8780, host = '127.0.0.1'): Promise<{ port: number; url: string }> {
    if (!['127.0.0.1', '::1'].includes(host) && !this.auth.isAuthRequired()) {
      throw new Error('远程监听需要先配置 Cloud Sync 登录');
    }
    if (this.httpServer) {
      const addr = this.httpServer.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      return { port: actualPort, url: `http://${host}:${actualPort}` };
    }

    if (this.lockFilePath && this.lockFd === null) {
      fs.mkdirSync(path.dirname(this.lockFilePath), { recursive: true, mode: 0o700 });
      try {
        this.lockFd = fs.openSync(this.lockFilePath, 'wx', 0o600);
        fs.writeFileSync(this.lockFd, `${process.pid}\n`);
      } catch (err: any) {
        if (err?.code === 'EEXIST') {
          const existingPid = Number(fs.readFileSync(this.lockFilePath, 'utf8').trim());
          let alive = false;
          if (Number.isFinite(existingPid) && existingPid > 0) {
            try {
              process.kill(existingPid, 0);
              alive = true;
            } catch {
              alive = false;
            }
          }
          if (alive) {
            throw new Error(`另一个 DuolaWork 实例正在运行 (pid=${existingPid}, lock=${this.lockFilePath})`);
          }
          fs.unlinkSync(this.lockFilePath);
          this.lockFd = fs.openSync(this.lockFilePath, 'wx', 0o600);
          fs.writeFileSync(this.lockFd, `${process.pid}\n`);
        } else {
          throw err;
        }
      }
    }

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.httpServer = server;
    this.nodeHub.attachToServer(server);
    this.desktopHost?.attach(server);
    this.terminals.attach(server);

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });
    const boundAddress = server.address();
    this.desktopNodeTunnelsEnabled = Boolean(!this.auth.isAuthRequired() && boundAddress && typeof boundAddress !== 'string' &&
      boundAddress.address === '127.0.0.1');
    if (this.desktopNodeTunnelsEnabled) {
      await this.desktopNodeTunnels.start((req, res) => void this.handleHttp(req, res));
    }
    if (this.remoteAccess) {
      await this.remoteAccess.start(
        (req, res) => void this.handleHttp(req, res, true),
        srv => this.nodeHub.attachToServer(srv)
      );
    }

    if (!this.sseKeepaliveTimer) {
      this.sseKeepaliveTimer = setInterval(() => {
        for (const client of this.sseClients) {
          if (
            client.sessionId &&
            !this.auth.isSessionActive(client.sessionId, true)
          ) {
            try {
              client.res.end(`data: ${JSON.stringify({ type: 'auth.revoked' })}\n\n`);
            } catch {
              // ignore
            }
            this.sseClients.delete(client);
            continue;
          }
          try {
            client.res.write(': ping\n\n');
          } catch {
            this.sseClients.delete(client);
          }
        }
      }, 10_000);
      this.sseKeepaliveTimer.unref?.();
    }

    this.scheduler.start(15_000);
    if (this.enablePresetScheduler && !this.draining && process.env.DUOLAWORK_START_DRAINED !== '1') {
      this.presets.start();
    }
    const runBackgroundReconcile = () => {
      // Native scheduled replies can arrive when there are no live DuolaWork attempts.
      if (!this.draining) void this.bridgeInbox.tick().catch(() => {});
      if (this.reconcileInProgress) return;
      this.workmates.kick();
      this.tasks.dispatchPendingReturns();
      const hasRunningMsgs = Boolean(
        this.db.sqlite
          .prepare(`SELECT 1 FROM v2_thread_messages WHERE turn_status = 'running' LIMIT 1`)
          .get()
      );
      const hasRunningTaskRuns = this.tasks.hasReconcilableRuns();
      if (!this.registry.hasPendingReconcileAttempts() && !hasRunningMsgs && !hasRunningTaskRuns) return;
      this.reconcileInProgress = true;
      void this.registry
        .reconcileInFlightAttempts({ waitTimeoutMs: 0 })
        .then(async (results) => {
          for (const { attempt, outcome } of results) {
            if (outcome === 'waiting_for_receipt' && attempt.targetKind === 'thread_message') this.threads.markWaitingForReceipt(attempt.targetId);
          }
          this.threads.syncReconciledThreadTurns();
          await this.tasks.reconcileInFlightTaskRuns();
        })
        .catch(() => {})
        .finally(() => {
          this.reconcileInProgress = false;
        });
    };
    runBackgroundReconcile();
    if (!this.reconcileTimer) {
      this.reconcileTimer = setInterval(runBackgroundReconcile, 8_000);
      this.reconcileTimer.unref?.();
    }
    if ((this.autoImportAgentHub || this.refreshRegisteredHubHealth) && !this.legacySyncStarted) {
      this.legacySyncStarted = true;
      this.legacyMembersSyncPromise = this.syncLegacyWorkspaceMembersReadOnly(!this.autoImportAgentHub);
      this.legacyHealthTimer = setInterval(() => {
        void this.syncLegacyWorkspaceMembersReadOnly(true);
      }, 15000);
      this.legacyHealthTimer.unref();
      void this.syncLegacyArchivesReadOnly();
    }
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    return { port: actualPort, url: `http://${host}:${actualPort}` };
  }

  public async close(): Promise<void> {
    this.bridgeInbox.stop();
    if (this.legacyHealthTimer) clearInterval(this.legacyHealthTimer);
    await this.legacySyncInFlight;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.sseKeepaliveTimer) {
      clearInterval(this.sseKeepaliveTimer);
      this.sseKeepaliveTimer = null;
    }
    for (const client of this.sseClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.threadTools.close();
    this.delegations.close();
    this.presets.close();
    this.workmates.close();
    this.pullRequests.close();
    await this.projectScripts.close();
    await this.terminals.close();
    this.devices.close();
    await this.preview.close();
    this.desktopHost?.close();
    this.threads.queue.close();
    this.threads.approvals.close();
    this.scheduler.stop();
    this.registry.cancelAllActiveAttempts('SHUTDOWN');
    this.desktopNodeTunnels.close();
    await this.remoteAccess?.close();
    this.nodeHub.close();
    await this.registry.close();
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => {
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
    if (this.lockFd !== null) {
      try {
        fs.closeSync(this.lockFd);
      } catch {
        // ignore
      }
      this.lockFd = null;
      if (this.lockFilePath) {
        try {
          fs.unlinkSync(this.lockFilePath);
        } catch {
          // ignore
        }
      }
    }
    this.db.close();
  }

  private mobileStatus(): MobileStatus {
    const running = this.db.sqlite.prepare(`
      SELECT a.thread_id AS threadId, CASE WHEN a.target_kind='thread_message' THEN a.target_id END AS cardId,
             COALESCE(m.node_id, json_extract(m.config_json, '$.nodeId'), 'local') AS node
      FROM v2_dispatch_attempts a JOIN v2_members m ON a.member_id=m.id
      JOIN v2_threads t ON t.id=a.thread_id
      WHERE a.status IN ('dispatched','running','reconciling') AND a.slot_held=1 AND t.status='active'
      ORDER BY a.dispatched_at DESC
    `).all() as Array<{ threadId: string; cardId?: string; node: string }>;
    const approval = this.db.sqlite.prepare(`
      SELECT a.thread_id AS threadId, a.id AS cardId, COUNT(*) OVER () AS count
      FROM v2_pending_approvals a JOIN v2_threads t ON t.id=a.thread_id
      WHERE t.status='active' AND a.status='pending' ORDER BY a.created_at LIMIT 1
    `).get() as { threadId: string; cardId: string; count: number } | undefined;
    const clarification = this.db.sqlite.prepare(`
      SELECT m.thread_id AS threadId, m.id AS cardId, COUNT(*) OVER () AS count
      FROM v2_thread_messages m JOIN v2_threads t ON t.id=m.thread_id
      WHERE t.status='active' AND CASE WHEN json_valid(m.clarification_card_json)
        THEN COALESCE(json_extract(m.clarification_card_json, '$.answered'), 0)=0
          AND json_extract(m.clarification_card_json, '$.answeredAt') IS NULL
        ELSE 0 END
      ORDER BY m.created_at LIMIT 1
    `).get() as { threadId: string; cardId: string; count: number } | undefined;
    const target = approval ?? clarification;
    return {
      nodes: new Set(running.map(turn => turn.node)).size, turns: running.length,
      running: running[0] && { threadId: running[0].threadId, cardId: running[0].cardId },
      pending: (approval?.count ?? 0) + (clarification?.count ?? 0),
      confirmation: target && { threadId: target.threadId, cardId: target.cardId }
    };
  }

  private broadcastSse(event: Record<string, unknown>): number {
    this.eventSeq += 1;
    try {
      this.db.setSetting('sse_event_seq', this.eventSeq);
    } catch {
      // ignore if DB already closed during shutdown
    }
    const entry = { id: this.eventSeq, event };
    this.eventBuffer.push(entry);
    if (this.eventBuffer.length > 500) {
      this.eventBuffer.splice(0, this.eventBuffer.length - 500);
    }
    const frame = `id: ${entry.id}\ndata: ${JSON.stringify(entry.event)}\n\n`;
    for (const client of this.sseClients) {
      if (
        client.sessionId &&
        this.auth.isAuthRequired() &&
        !this.auth.isSessionActive(client.sessionId)
      ) {
        try {
          client.res.end(`data: ${JSON.stringify({ type: 'auth.revoked' })}\n\n`);
        } catch {
          // ignore
        }
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
    return this.sseClients.size;
  }

  private dispatchDeviceAlert(notice: WorkbenchNotice, opts?: { forceTest?: boolean }): { desktop: boolean; clients: number } {
    const settings = this.notifications.settings;
    if (!opts?.forceTest) {
      if (isQuietHours(settings)) return { desktop: false, clients: 0 };
      if (notice.kind === 'approval' && settings.alertOnApproval === false) return { desktop: false, clients: 0 };
      if (notice.kind === 'completion' && settings.alertOnCompletion === false) return { desktop: false, clients: 0 };
      if (this.sentDeviceAlerts.has(notice.id)) return { desktop: false, clients: 0 };
      this.sentDeviceAlerts.add(notice.id);
      if (this.sentDeviceAlerts.size > 500) {
        const oldest = this.sentDeviceAlerts.values().next().value;
        if (oldest) this.sentDeviceAlerts.delete(oldest);
      }
    }
    const safeNotice: WorkbenchNotice = {
      ...notice,
      title: redactSecrets(notice.title, 120),
      ...(notice.body ? { body: redactSecrets(notice.body, 180) } : {}),
      sound: notice.sound ?? settings.sound ?? 'soft',
      soundVolume: notice.soundVolume ?? settings.soundVolume ?? 0.4
    };
    let desktop = false;
    if ((settings.desktopAlerts !== false || opts?.forceTest) && this.desktopHost?.connected) {
      desktop = true;
      void this.desktopHost.call('desktop.notify', safeNotice as unknown as Record<string, unknown>).catch(() => {});
    }
    let clients = 0;
    if (settings.mobileAlerts !== false || settings.desktopAlerts !== false || opts?.forceTest) {
      clients = this.broadcastSse({
        type: 'device.alert',
        ...(safeNotice.threadId ? { threadId: safeNotice.threadId } : {}),
        payload: safeNotice
      });
    }
    return { desktop, clients };
  }

  private handleDeviceAlertEvent(ev: { type?: string; threadId?: string; runId?: string; taskId?: string; payload?: unknown }) {
    const threadId = typeof ev.threadId === 'string' && ev.threadId ? ev.threadId : undefined;
    const thread = threadId ? this.threads.getThread(threadId) : null;
    const threadLabel = thread
      ? `${thread.shortId ? `[${thread.shortId}] ` : ''}${thread.title.slice(0, 40)}`
      : '工作台';
    const makeHref = (tid?: string, cid?: string) => {
      const p = new URLSearchParams(tid ? { thread: tid } : {});
      if (cid) p.set('card', cid);
      const q = p.toString();
      return q ? '/?' + q : '/';
    };

    if (ev.type === 'approval.created') {
      const approval = ev.payload as TurnApproval | undefined;
      if (!approval?.id || !threadId) return;
      this.dispatchDeviceAlert({
        id: 'device:approval:' + approval.id,
        kind: 'approval',
        title: approval.kind === 'secret' ? 'DuolaWork · 等待私密输入' : 'DuolaWork · 等待审批',
        body: `${threadLabel} 需要你确认操作`,
        href: makeHref(threadId, approval.id),
        createdAt: Date.now(),
        threadId,
        cardId: approval.id
      });
      return;
    }

    if (ev.type === 'task.run_delivered' && ev.runId) {
      this.dispatchDeviceAlert({
        id: 'device:task:' + ev.runId,
        kind: 'completion',
        title: 'DuolaWork · 任务已完成',
        body: `${threadLabel} 已交付任务结果`,
        href: makeHref(threadId),
        createdAt: Date.now(),
        threadId
      });
      return;
    }

    if (ev.type === 'thread.message_updated' && threadId) {
      const message = ev.payload as ThreadMessageRecord | undefined;
      if (!message || message.authorKind !== 'agent' || message.turnStatus !== 'completed') return;
      const pendingPlan = Boolean(message.plan && !message.plan.approvedAt);
      const pendingClarify = Boolean(message.clarificationCard && !message.clarificationCard.answeredAt);
      if (pendingPlan || pendingClarify) {
        this.dispatchDeviceAlert({
          id: 'device:confirm:' + message.id,
          kind: 'approval',
          title: pendingPlan ? 'DuolaWork · 方案待批准' : 'DuolaWork · 等待确认',
          body: `${threadLabel} 需要你确认后继续`,
          href: makeHref(threadId, message.id),
          createdAt: Date.now(),
          threadId,
          cardId: message.id
        });
        return;
      }
      if (!message.attemptId) return;
      this.dispatchDeviceAlert({
        id: 'device:done:' + message.id,
        kind: 'completion',
        title: 'DuolaWork · 对话已完成',
        body: `${threadLabel} 已完成本轮回复`,
        href: makeHref(threadId, message.id),
        createdAt: Date.now(),
        threadId,
        cardId: message.id
      });
    }
  }

  private computeThreadStatuses(): Map<string, ThreadLiveStatus> {
    const map = new Map<string, ThreadLiveStatus>();
    const mark = (id: unknown, next: ThreadLiveStatus) => {
      if (typeof id !== 'string' || !id) return;
      const priority: Record<ThreadLiveStatus, number> = {
        waiting_approval: 4,
        running: 3,
        queued: 2,
        watching: 1,
        idle: 0
      };
      const cur = map.get(id) ?? 'idle';
      if (priority[next] > priority[cur]) map.set(id, next);
    };
    for (const row of this.db.sqlite.prepare(`
      SELECT DISTINCT a.thread_id AS threadId FROM v2_pending_approvals a JOIN v2_threads t ON t.id = a.thread_id
      WHERE t.status = 'active' AND a.status = 'pending'
      UNION
      SELECT DISTINCT m.thread_id AS threadId FROM v2_thread_messages m JOIN v2_threads t ON t.id = m.thread_id
      WHERE t.status = 'active' AND CASE WHEN json_valid(m.clarification_card_json)
        THEN COALESCE(json_extract(m.clarification_card_json, '$.answered'), 0) = 0
          AND json_extract(m.clarification_card_json, '$.answeredAt') IS NULL
        ELSE 0 END
    `).all() as Array<{ threadId: string }>) {
      mark(row.threadId, 'waiting_approval');
    }
    for (const row of this.db.sqlite.prepare(`
      SELECT DISTINCT m.thread_id AS threadId FROM v2_thread_messages m JOIN v2_threads t ON t.id = m.thread_id
      WHERE t.status = 'active' AND m.turn_status = 'running'
      UNION
      SELECT DISTINCT a.thread_id AS threadId FROM v2_dispatch_attempts a JOIN v2_threads t ON t.id = a.thread_id
      WHERE t.status = 'active' AND a.status IN ('dispatched','running','reconciling') AND a.slot_held = 1
      UNION
      SELECT DISTINCT COALESCE(mt.mate_thread_id, k.source_thread_id) AS threadId
      FROM v2_task_runs r JOIN v2_tasks k ON r.task_id = k.id
      LEFT JOIN v2_workmate_task_mates mt ON mt.task_id = k.id
      WHERE r.status = 'running'
    `).all() as Array<{ threadId: string }>) {
      mark(row.threadId, 'running');
    }
    for (const row of this.db.sqlite.prepare(`
      SELECT DISTINCT m.thread_id AS threadId FROM v2_thread_messages m JOIN v2_threads t ON t.id = m.thread_id
      WHERE t.status = 'active' AND m.turn_status = 'queued'
      UNION
      SELECT DISTINCT q.thread_id AS threadId FROM v2_thread_queue q JOIN v2_threads t ON t.id = q.thread_id
      WHERE t.status = 'active' AND q.status = 'queued'
    `).all() as Array<{ threadId: string }>) {
      mark(row.threadId, 'queued');
    }
    for (const row of this.db.sqlite.prepare(`
      SELECT DISTINCT observer_thread_id AS threadId FROM v2_workmate_watches WHERE status = 'active'
      UNION
      SELECT DISTINCT thread_id AS threadId FROM v2_thread_pull_requests WHERE watch_until != 'off'
    `).all() as Array<{ threadId: string }>) {
      mark(row.threadId, 'watching');
    }
    return map;
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse, forceAuth = false): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    let countedControl = false;
    const effectiveAuthRequired = forceAuth || this.auth.isAuthRequired();

    if (pathname.startsWith('/api/v2/')) {
      res.setHeader('Vary', 'Origin');
      const origin = req.headers.origin;
      if (origin && this.auth.allowsMobileOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Last-Event-ID, X-DuolaWork-Client, Prefer');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-DuolaWork-Sha256');
        res.setHeader('Access-Control-Allow-Credentials', 'false');
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
      } else if (method === 'OPTIONS' && origin) {
        return sendJson(res, 403, { error: 'origin_not_allowed' });
      }
    }

    try {
      if (pathname.startsWith('/api/v2/admin/')) {
        const local = !forceAuth && /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '') &&
          ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
          (!req.headers.origin || req.headers.origin === 'http://' + req.headers.host);
        if (!local && !(this.desktopHost && bridgeAuthorized(req, this.desktopHost.token))) {
          return sendJson(res, 403, { message: '后台管理仅可在本机操作' });
        }
        if (pathname === '/api/v2/admin/status' && method === 'GET') return sendJson(res, 200, this.adminStatus());
        if (pathname === '/api/v2/admin/drain' && method === 'POST') {
          this.draining = true;
          this.scheduler.stop();
          return sendJson(res, 200, this.adminStatus());
        }
        if (pathname === '/api/v2/admin/resume' && method === 'POST') {
          this.draining = false;
          this.scheduler.start();
          return sendJson(res, 200, this.adminStatus());
        }
        if (pathname === '/api/v2/admin/reload-ui' && method === 'POST') {
          const next = loadBuildInfoFromDisk(this.staticWebDir);
          if (!next.serverSha256 || next.serverSha256 !== this.buildInfo.serverSha256) {
            return sendJson(res, 409, { message: '后台代码已变化，需要等待任务结束后更新' });
          }
          this.buildInfo = next;
          return sendJson(res, 200, { ok: true, buildId: next.id });
        }
        if (pathname === '/api/v2/admin/shutdown' && method === 'POST') {
          if (this.adminStatus().activeTurnCount) return sendJson(res, 409, { message: '正在等待运行中的任务结束' });
          sendJson(res, 200, { ok: true });
          setImmediate(() => this.onDaemonShutdown?.());
          return;
        }
        return sendJson(res, 404, { message: '后台操作不存在' });
      }
      // The new shell must acknowledge its renderer before an upgrade resumes work.
      // This is an internal notification, not a new task; it must work while drained.
      if (pathname === '/api/v2/desktop-ready' && method === 'POST') {
        const local = !forceAuth && !req.headers.origin &&
          /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '') &&
          ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
        if (!local || (this.desktopHost && !bridgeAuthorized(req, this.desktopHost.token))) {
          return sendJson(res, 403, { error: 'desktop_bridge_required' });
        }
        const body = await readJsonBody(req);
        this.setDesktopReady(typeof body.buildId === 'string' ? body.buildId : null);
        return sendJson(res, 200, { ok: true, desktopClientView: this.desktopClientView });
      }
      if (this.draining && ['POST','PATCH','PUT'].includes(method) && !/\/(abort|approvals|cancel-all|cancel)(?:\/|$)/.test(pathname)) {
        return sendJson(res, 503, { message: '后台正在准备更新，请稍后重试', error: 'draining' });
      }
      if (['POST','PATCH','PUT'].includes(method) && (/\/(git|development|worktree-handoff|worktree-select|devices|terminals|preview|delegations)(?:\/|$)/.test(pathname) || pathname === '/api/v2/threads')) {
        this.activeControls++;
        countedControl = true;
      }
      if (pathname === NODE_BUNDLE_PATH && method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const header = String(req.headers.authorization ?? '');
        const token = /^Bearer (.+)$/i.exec(header)?.[1];
        const node = token && this.nodeHub.authenticateNode(token);
        const bundle = node ? this.nodePackages?.take(url, node) : null;
        if (!bundle) return sendJson(res, 404, { error: '升级下载地址已过期或无效' });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bundle.length, 'X-Content-Type-Options': 'nosniff' });
        res.end(bundle);
        return;
      }
      if (pathname === MOBILE_RELEASE_DOWNLOAD_PATH && method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const platform = url.searchParams.get('platform') || 'android';
        if (platform !== 'android') {
          sendJson(res, 400, { error: 'invalid_platform', message: '仅支持下载 Android 安装包' });
          return;
        }
        const entry = this.mobileReleases.getRelease('android');
        const authCheck = this.auth.checkRequest(req, forceAuth);
        const ticketValid = Boolean(entry && this.mobileReleases.verifyDownloadTicket(url, entry.manifest));
        if (!authCheck.authenticated && !ticketValid) {
          sendJson(res, 401, { error: 'unauthorized', message: '下载凭证无效或已过期，请重新检查更新' });
          return;
        }
        if (!entry || !entry.apkPath || !entry.manifest.sizeBytes || !entry.manifest.fileName || !entry.manifest.sha256) {
          sendJson(res, 404, { error: 'not_found', message: '暂无可用的安装包' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(entry.manifest.sizeBytes),
          'Content-Disposition': `attachment; filename="${entry.manifest.fileName}"`,
          'X-Content-Type-Options': 'nosniff',
          'X-DuolaWork-Sha256': entry.manifest.sha256
        });
        const stream = fs.createReadStream(entry.apkPath);
        stream.on('error', () => {
          if (!res.headersSent) sendJson(res, 500, { error: 'read_failed', message: '安装包读取失败' });
          else res.destroy();
        });
        res.on('close', () => {
          if (!res.writableEnded) stream.destroy();
        });
        stream.pipe(res);
        return;
      }
      if (pathname === '/api/v2/health' && method === 'GET') {
        sendJson(res, 200, {
          status: 'ok',
          version: this.buildInfo.version || '2.0.0',
          buildId: this.buildInfo.id,
          builtAt: this.buildInfo.builtAt ?? null,
          workbenchName: this.getWorkbenchName(),
          authRequired: effectiveAuthRequired,
          desktopReady: this.desktopClientView.ready,
          renderedBuildId: this.desktopClientView.buildId,
          desktopUpdatedAt: this.desktopClientView.updatedAt
        });
        return;
      }

      // Public Authentication & Node Pairing Endpoints
      if (pathname === '/api/v2/auth/status' && method === 'GET') {
        const check = this.auth.checkRequest(req, forceAuth);
        sendJson(res, 200, {
          authRequired: effectiveAuthRequired,
          authenticated: check.authenticated,
          hasPassword: this.auth.hasPasswordConfigured(),
          sessionId: check.sessionId ?? null
        });
        return;
      }

      if (pathname === '/api/v2/auth/login' && method === 'POST') {
        const body = await readJsonBody(req);
        const tokenAuth = this.auth.needsSessionToken(req, body.tokenAuth);
        const out = this.auth.loginWithPassword({
          password: String(body.password || ''),
          ip: this.auth.getClientIp(req),
          userAgent: String(req.headers['user-agent'] || ''),
          deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
          secureCookie: this.auth.isSecureRequest(req),
          tokenAuth
        });
        res.setHeader('Cache-Control', 'no-store');
        if (!tokenAuth) res.setHeader('Set-Cookie', out.setCookie);
        sendJson(res, 200, { ok: true, session: out.session, ...(out.sessionToken ? { sessionToken: out.sessionToken } : {}) });
        return;
      }

      if (pathname === '/api/v2/auth/magic-login' && method === 'POST') {
        const body = await readJsonBody(req);
        const tokenAuth = this.auth.needsSessionToken(req, body.tokenAuth);
        const out = this.auth.redeemLoginMagicCode({
          code: String(body.code || ''),
          ip: this.auth.getClientIp(req),
          userAgent: String(req.headers['user-agent'] || ''),
          deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
          secureCookie: this.auth.isSecureRequest(req),
          tokenAuth
        });
        res.setHeader('Cache-Control', 'no-store');
        if (!tokenAuth) res.setHeader('Set-Cookie', out.setCookie);
        sendJson(res, 200, { ok: true, session: out.session, ...(out.sessionToken ? { sessionToken: out.sessionToken } : {}) });
        return;
      }

      if (pathname === '/api/v2/nodes/pair' && method === 'POST') {
        const body = await readJsonBody(req);
        const paired = this.nodeHub.pairNode({
          code: String(body.code || ''),
          ip: this.auth.getClientIp(req),
          name: typeof body.name === 'string' ? body.name : undefined,
          kind: body.kind === 'cloud' ? 'cloud' : 'local',
          platform: typeof body.platform === 'string' ? body.platform : undefined,
          appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
          capabilities: body.capabilities
        });
        sendJson(res, 201, paired);
        return;
      }

      // Enforce authentication & CSRF for all protected `/api/v2/*` routes
      const isPublicProtectedBypass =
        pathname === '/api/v2/webhooks/callback' || pathname === '/api/v2/agent-tools/call';
      let authCheck = this.auth.checkRequest(req, forceAuth);
      if (pathname.startsWith('/api/v2/') && !isPublicProtectedBypass) {
        if (!authCheck.authenticated) {
          sendJson(res, 401, { error: 'auth_required', message: '请先登录工作台' });
          return;
        }
        if (authCheck.via === 'cookie') {
          this.auth.assertCsrfOrigin(req);
        }
      }

      if (pathname === '/api/v2/auth/logout' && method === 'POST') {
        if (authCheck.sessionId) {
          this.auth.revokeSession(authCheck.sessionId);
          this.disconnectSseForSession(authCheck.sessionId);
        }
        res.setHeader('Set-Cookie', this.auth.clearCookieHeader(this.auth.isSecureRequest(req)));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/v2/auth/magic-code' && method === 'POST') {
        const body = await readJsonBody(req);
        const generated = this.auth.createMagicCode('login', {
          deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined
        });
        const targets = this.remoteAccess?.getPairingTargets();
        const rawServer =
          typeof body.server === 'string' && body.server.trim()
            ? body.server.trim()
            : targets?.primaryUrl || reqOriginOrHost(req);
        const rawLan = typeof body.lan === 'string' && body.lan.trim() ? body.lan.trim() : targets?.lanUrl;
        const qrPayload = this.buildMobilePairQrPayload(rawServer, generated.code, rawLan);
        sendJson(res, 201, { ...generated, ...qrPayload });
        return;
      }

      if (pathname === '/api/v2/auth/magic-qr' && method === 'POST') {
        const body = await readJsonBody(req);
        const code = normalizeLoginCode(typeof body.code === 'string' ? body.code : '');
        if (!/^[A-Za-z0-9]{4,32}$/.test(code)) {
          sendJson(res, 400, { pairUrl: '', qr: null, originError: '一次性登录码格式无效' });
          return;
        }
        const targets = this.remoteAccess?.getPairingTargets();
        const rawServer =
          typeof body.server === 'string' && body.server.trim()
            ? body.server.trim()
            : targets?.primaryUrl || reqOriginOrHost(req);
        const rawLan = typeof body.lan === 'string' && body.lan.trim() ? body.lan.trim() : targets?.lanUrl;
        const qrPayload = this.buildMobilePairQrPayload(rawServer, code, rawLan);
        sendJson(res, qrPayload.originError ? 400 : 200, qrPayload);
        return;
      }

      if (pathname === '/api/v2/remote-access/endpoints' && method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const targets = this.remoteAccess?.getPairingTargets() ?? { primaryUrl: '', lanUrl: '', lanUrls: [] };
        sendJson(res, 200, targets);
        return;
      }

      if (pathname === '/api/v2/remote-access') {
        res.setHeader('Cache-Control', 'no-store');
        if (method === 'PUT') {
          if (forceAuth) {
            sendJson(res, 403, { error: 'forbidden', message: '远程访问设置仅可在电脑桌面端修改' });
            return;
          }
          if (!this.remoteAccess) {
            sendJson(res, 404, { error: 'unsupported', message: '当前实例未启用远程接入管理器' });
            return;
          }
          const body = await readJsonBody(req);
          if (typeof body.adminPassword === 'string' && body.adminPassword.trim()) {
            this.auth.setAdminPassword(body.adminPassword.trim());
          }
          await this.remoteAccess.updateConfig({
            lanEnabled: typeof body.lanEnabled === 'boolean' ? body.lanEnabled : undefined,
            lanPort: typeof body.lanPort === 'number' ? body.lanPort : undefined,
            relayEnabled: typeof body.relayEnabled === 'boolean' ? body.relayEnabled : undefined,
            relayUrl: typeof body.relayUrl === 'string' ? body.relayUrl : undefined,
            hostToken: typeof body.hostToken === 'string' ? body.hostToken : undefined,
            publicUrlOverride: typeof body.publicUrlOverride === 'string' ? body.publicUrlOverride : undefined,
            preventSleep: typeof body.preventSleep === 'boolean' ? body.preventSleep : undefined
          });
        } else if (method !== 'GET') {
          sendJson(res, 405, { error: 'method_not_allowed' });
          return;
        }
        const sessions = this.auth.listSessions(authCheck.sessionId);
        const status = this.remoteAccess
          ? this.remoteAccess.getStatus(sessions.length)
          : {
              enabled: false,
              lanEnabled: false,
              lanPort: 18782,
              lanPortActual: null,
              lanUrls: [],
              lanUrl: '',
              primaryUrl: '',
              relayEnabled: false,
              relayUrl: '',
              publicUrlOverride: '',
              preventSleep: true,
              relayConfigured: false,
              relayState: {
                status: 'disabled' as const,
                relayUrl: '',
                latencyMs: null,
                connectedAt: null,
                lastError: '',
                reconnectCount: 0
              },
              relayStatusLabel: '未开启',
              relayStatusLabelEn: 'Off',
              activeSessionsCount: sessions.length
            };
        sendJson(res, 200, {
          ...status,
          hasPassword: this.auth.hasPasswordConfigured(),
          sessions
        });
        return;
      }

      if (pathname === '/api/v2/remote-access/reconnect' && method === 'POST') {
        if (forceAuth) {
          sendJson(res, 403, { error: 'forbidden', message: '仅可在电脑桌面端重建中继连接' });
          return;
        }
        const reconnected = this.remoteAccess?.reconnectRelay() ?? false;
        const sessions = this.auth.listSessions(authCheck.sessionId);
        sendJson(res, 200, {
          ok: reconnected,
          status: this.remoteAccess?.getStatus(sessions.length) ?? null
        });
        return;
      }

      if (pathname === '/api/v2/auth/sessions' && method === 'GET') {
        sendJson(res, 200, { sessions: this.auth.listSessions(authCheck.sessionId) });
        return;
      }

      const sessionDelMatch = pathname.match(/^\/api\/v2\/auth\/sessions\/([^/]+)$/);
      if (sessionDelMatch && method === 'DELETE') {
        const sid = decodeURIComponent(sessionDelMatch[1]);
        const revoked = this.auth.revokeSession(sid);
        if (revoked) {
          this.disconnectSseForSession(sid);
        }
        sendJson(res, 200, { ok: revoked, sessions: this.auth.listSessions(authCheck.sessionId) });
        return;
      }

      // Execution Nodes Management APIs
      if (pathname === '/api/v2/mobile/status' && method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        return sendJson(res, 200, this.mobileStatus());
      }

      if (pathname === '/api/v2/mobile/release' && method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const rawPlatform = url.searchParams.get('platform') || 'android';
        if (rawPlatform !== 'android' && rawPlatform !== 'ios') {
          return sendJson(res, 400, { error: 'invalid_platform', message: '不支持的移动端平台类型' });
        }
        const entry = this.mobileReleases.getRelease(rawPlatform);
        if (!entry) {
          return sendJson(res, 200, { available: false, release: null });
        }
        return sendJson(res, 200, {
          available: true,
          release: entry.apkPath
            ? { ...entry.manifest, downloadPath: this.mobileReleases.issueDownloadTicket(entry.manifest) }
            : entry.manifest
        });
      }

      if (pathname === '/api/v2/settings/notifications') {
        if (method === 'PUT') this.notifications.setSettings(await readJsonBody(req));
        else if (method !== 'GET') return sendJson(res, 405, { error: '请求方法不支持' });
        return sendJson(res, 200, this.notifications.settings);
      }
      if (pathname === '/api/v2/settings/notifications/test' && method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({})) as Record<string, unknown>;
        const rawVol = Number(body?.soundVolume);
        const testSound = typeof body?.sound === 'string' && (noticeSounds as readonly string[]).includes(body.sound)
          ? (body.sound as NoticeSound) : undefined;
        const testVolume = Number.isFinite(rawVol) ? Math.round(Math.min(1, Math.max(0.1, rawVol)) * 100) / 100 : undefined;
        const testKind: WorkbenchNotice['kind'] = body?.kind === 'completion' ? 'completion' : 'approval';
        const result = this.dispatchDeviceAlert({
          id: 'device:test:' + Date.now(),
          kind: testKind,
          title: 'DuolaWork · 测试通知',
          body: '电脑端与手机端通知通道工作正常',
          href: '/',
          createdAt: Date.now(),
          ...(testSound ? { sound: testSound } : {}),
          ...(testVolume !== undefined ? { soundVolume: testVolume } : {})
        }, { forceTest: true });
        return sendJson(res, 200, { ok: true, ...result });
      }

      const nodeUpgrade = pathname.match(/^\/api\/v2\/nodes\/([^/]+)\/upgrade$/);
      if (nodeUpgrade && method === 'POST') {
        try {
          if (!this.nodePackages) throw new Error();
          const nodeId = decodeURIComponent(nodeUpgrade[1]);
          const node = this.nodeHub.requestUpgrade(nodeId, () => this.nodePackages!.issue(nodeId));
          return sendJson(res, 202, { node });
        } catch {
          return sendJson(res, 409, { error: '升级包不可用、节点离线或正在升级' });
        }
      }

      if (pathname === '/api/v2/nodes' && method === 'GET') {
        sendJson(res, 200, { nodes: this.nodeHub.listNodes(), desktopSsh: this.desktopNodeTunnelsEnabled });
        return;
      }

      if (pathname === '/api/v2/nodes/desktop-ssh') {
        if (!this.desktopNodeTunnelsEnabled) return sendJson(res, 404, { error: '仅支持本机桌面端的 SSH 直连' });
        if (method === 'POST') {
          const body = await readJsonBody(req);
          this.desktopNodeTunnels.put(desktopTunnelConfig(body.host, body.remotePort));
        } else if (method === 'DELETE') {
          this.desktopNodeTunnels.remove(url.searchParams.get('host') ?? '');
        } else if (method !== 'GET') {
          return sendJson(res, 405, { error: '请求方法不支持' });
        }
        sendJson(res, 200, { tunnels: this.desktopNodeTunnels.list() });
        return;
      }

      if (pathname === '/api/v2/nodes/pair-code' && method === 'POST') {
        const body = await readJsonBody(req);
        const generated = this.nodeHub.createPairingCode({
          name: typeof body.name === 'string' ? body.name : undefined,
          kind: body.kind === 'cloud' ? 'cloud' : 'local'
        });
        sendJson(res, 201, generated);
        return;
      }

      const nodeFsMatch = pathname.match(/^\/api\/v2\/nodes\/([^/]+)\/fs$/);
      if (nodeFsMatch && method === 'GET') {
        const nodeId = decodeURIComponent(nodeFsMatch[1]);
        const targetPath = url.searchParams.get('path') || '';
        const out = await this.nodeHub.listNodeDirectory(nodeId, targetPath);
        sendJson(res, 200, out);
        return;
      }

      const nodeDelMatch = pathname.match(/^\/api\/v2\/nodes\/([^/]+)$/);
      if (nodeDelMatch && method === 'DELETE') {
        const nodeId = decodeURIComponent(nodeDelMatch[1]);
        const ok = this.nodeHub.revokeNode(nodeId);
        sendJson(res, 200, { ok, nodes: this.nodeHub.listNodes() });
        return;
      }

      if (pathname === '/api/v2/desktop/choose-directory' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!this.chooseDirectoryHandler) {
          sendJson(res, 200, { canceled: true, path: null, unavailable: true });
          return;
        }
        const selected = await this.chooseDirectoryHandler(
          typeof body.defaultPath === 'string' ? body.defaultPath : undefined
        );
        if (selected) {
          const canonical = await fs.promises.realpath(selected);
          const home = await fs.promises.realpath(os.homedir()).catch(() => os.homedir());
          if (!isPathWithinRoot(home, canonical)) {
            const roots = this.db.getSetting<string[]>('workspace.local.roots', []);
            this.db.setSetting('workspace.local.roots', [...new Set([...roots, canonical])]);
          }
        }
        sendJson(res, 200, { canceled: !selected, path: selected });
        return;
      }

      if (pathname === '/api/v2/desktop/theme' && method === 'POST') {
        const body = await readJsonBody(req);
        const normalized: 'light' | 'dark' = body.theme === 'dark' ? 'dark' : 'light';
        this.db.setSetting('ui_theme', normalized);
        this.setThemeHandler?.(normalized);
        sendJson(res, 200, { ok: true, theme: normalized });
        return;
      }

      if (pathname === '/api/v2/members/sync-protocol-memory' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = this.threads.bumpProtocolVersion(
          typeof body.reason === 'string' ? body.reason : undefined
        );
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const observerMatch = pathname.match(/^\/api\/v2\/members\/([^/]+)\/remote-observer$/);
      if (observerMatch && method === 'PUT') {
        const member = this.db.getMember(decodeURIComponent(observerMatch[1]));
        if (!member || !acceptsRemoteObserver(member)) return sendJson(res, 404, { error: '该成员不支持配置远端唤醒' });
        const body = await readJsonBody(req);
        const observer = body.enabled === false ? null : parseRemoteObserver(body);
        if (!observer && body.enabled !== false) return sendJson(res, 400, { error: '请填写有效的 SSH 主机别名和运行端绝对路径' });
        this.db.setRemoteObserver(member.id, observer);
        this.threads.emit({ type: 'workmate.list_updated' });
        return sendJson(res, 200, { observer });
      }

      if (pathname === '/api/v2/members/refresh-health' && method === 'POST') {
        await this.syncLegacyWorkspaceMembersReadOnly(!this.autoImportAgentHub && this.refreshRegisteredHubHealth);
        const currentMembers = this.db.listMembers();
        await Promise.all(
          currentMembers.map(async (m) => {
            if (isExcludedClaudeVps(m)) {
              return;
            }
            try {
              const driver = this.registry.getDriver(m.driverKind);
              const checked = await Promise.race([
                driver.checkHealth(m),
                new Promise<{ status: typeof m.status; message: string }>((resolve) =>
                  setTimeout(() => resolve({ status: 'offline', message: '健康检查超时' }), 22_000)
                )
              ]);
              this.db.upsertMember({
                ...m,
                status: checked.status,
                statusMessage: checked.message
              });
            } catch (err) {
              this.db.upsertMember({
                ...m,
                status: 'offline',
                statusMessage: redactSecrets((err as Error).message)
              });
            }
          })
        );
        const refreshed = this.db.listMembers();
        this.threads.emit({ type: 'thread.members_refreshed', payload: refreshed });
        sendJson(res, 200, { members: refreshed });
        return;
      }

      // SSE realtime event stream (with Last-Event-ID catch-up & proxy-safe keepalive)
      if (pathname === '/api/v2/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive'
        });
        const rawLastId =
          (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null) ??
          url.searchParams.get('lastEventId');
        const lastId = rawLastId ? Number(rawLastId) : 0;

        res.write(
          `id: ${this.eventSeq}\ndata: ${JSON.stringify({
            type: 'connected',
            bootId: this.bootId,
            buildId: this.buildInfo.id,
            eventSeq: this.eventSeq
          })}\n\n`
        );

        if (Number.isFinite(lastId) && lastId > 0 && lastId !== this.eventSeq) {
          const oldestBuffered = this.eventBuffer[0]?.id;
          if (
            lastId > this.eventSeq ||
            oldestBuffered === undefined ||
            lastId < oldestBuffered - 1
          ) {
            res.write(
              `id: ${this.eventSeq}\ndata: ${JSON.stringify({
                type: 'sync.full_refresh',
                bootId: this.bootId,
                eventSeq: this.eventSeq
              })}\n\n`
            );
          } else {
            for (const entry of this.eventBuffer) {
              if (entry.id > lastId) {
                res.write(`id: ${entry.id}\ndata: ${JSON.stringify(entry.event)}\n\n`);
              }
            }
          }
        }

        const sseEntry = {
          res,
          sessionId: authCheck.sessionId ?? null
        };
        this.sseClients.add(sseEntry);
        req.on('close', () => {
          this.sseClients.delete(sseEntry);
        });
        return;
      }

      // Bootstrap state for 3-column workbench
      if (pathname === '/api/v2/projects' && method === 'GET') {
        return sendJson(res, 200, { projects: listProjects(this.db, url.searchParams.has('archived') ? url.searchParams.get('archived') === 'true' : undefined) });
      }
      if (pathname === '/api/v2/projects' && method === 'POST') {
        const body = await readJsonBody(req);
        const project = ensureWorkspaceProject(this.db, String(body.workspaceRoot ?? ''));
        const updated = body.title ? updateProject(this.db, project.id, { title: String(body.title) }) : project;
        this.threads.emit({ type: 'thread.space_updated' });
        return sendJson(res, 201, { project: updated });
      }
      const projectMatch = pathname.match(/^\/api\/v2\/projects\/([^/]+)$/);
      if (projectMatch && (method === 'PATCH' || method === 'DELETE')) {
        const id = decodeURIComponent(projectMatch[1]);
        if (!getProject(this.db, id)) return sendJson(res, 404, { message: '项目不存在' });
        if (method === 'DELETE') {
          this.presets.pauseProjectInstances(id);
          deleteProject(this.db, id);
          return sendJson(res, 200, { ok: true });
        }
        const body = await readJsonBody(req);
        const project = updateProject(this.db, id, body);
        if (body.archived === true) this.presets.pauseProjectInstances(id);
        return sendJson(res, 200, { project });
      }
      if (pathname === '/api/v2/bootstrap' && method === 'GET') {
        if (this.legacyMembersSyncPromise) {
          await Promise.race([
            this.legacyMembersSyncPromise,
            new Promise((resolve) => setTimeout(resolve, 2500))
          ]);
        }
        const members = this.db.listMembers();
        let threads = this.threads.listThreads();
        if (threads.length === 0 && members.length > 0) {
          const defaultOwner =
            members.find((m) => m.name === 'Codex') ??
            members.find((m) => m.status === 'ready') ??
            members[0];
          threads = [
            this.threads.createThread({
              title: '新工作对话',
              activeOwnerMemberId: defaultOwner.id,
              projectId: 'default'
            })
          ];
        }
        const tasks = this.tasks.listTasks().map(t => {
          const latestRun = this.tasks.listRuns(t.id, true)[0] ?? null;
          return {
            ...t, executionThreadId: this.workmates.taskThreadId(t), latestRun,
            slotQueued: Boolean(latestRun && this.registry.hasQueuedMemberSlotForRun(latestRun.id))
          };
        });
        const duolabase = this.duolabase.getPublicStatus();
        const archives = this.db.sqlite.prepare(`SELECT id,name,imported_at FROM v2_legacy_archives
          UNION ALL SELECT id,title AS name,imported_at FROM v2_archives UNION ALL SELECT id,title AS name,updated_at AS imported_at FROM v2_threads WHERE status='archived' ORDER BY imported_at DESC LIMIT 100`).all();

        const rawMates = threads.flatMap(thread => this.workmates.list(thread.id));
        const liveStatuses = this.computeThreadStatuses();
        const threadsWithStatus = threads.map(thread => ({
          ...thread,
          liveStatus: liveStatuses.get(thread.id) ?? 'idle'
        }));
        const matesWithStatus = rawMates.map(mate => {
          const status = liveStatuses.get(mate.thread.id) ?? mate.activity ?? 'idle';
          return {
            ...mate,
            activity: status === 'idle' ? undefined : status,
            thread: { ...mate.thread, liveStatus: status }
          };
        });

        sendJson(res, 200, {
          members,
          projects: listProjects(this.db),
          cloudMode: ['1','true'].includes(process.env.DUOLAWORK_CLOUD_MODE ?? ''),
          nodes: this.nodeHub.listNodes(),
          threads: threadsWithStatus,
          mates: matesWithStatus,
          tasks,
          duolabase,
          archives,
          auth: {
            authRequired: effectiveAuthRequired,
            authenticated: authCheck.authenticated,
            sessionId: authCheck.sessionId ?? null
          },
          protocolVersion: this.threads.getProtocolVersion(),
          presetCatalog: this.presets.listManifests(),
          presetInstances: this.presets.listInstances(),
          buildInfo: this.buildInfo,
          hasDesktopDialog: Boolean(this.chooseDirectoryHandler)
        });
        return;
      }

      const legacyArchiveMatch = pathname.match(/^\/api\/v2\/legacy-archives\/([^/]+)$/);
      if (legacyArchiveMatch && method === 'GET') {
        const channelId = decodeURIComponent(legacyArchiveMatch[1]);
        const imported=this.search.archive(channelId);if(imported)return sendJson(res,200,imported);
        const creds = this.loadHubCredentialsReadOnly();
        const storedRow = this.db.sqlite
          .prepare(`SELECT * FROM v2_legacy_archives WHERE id = ?`)
          .get(channelId) as { id: string; name: string; meta_json: string; imported_at: string } | undefined;

        if (!creds) {
          sendJson(res, 200, {
            archive: storedRow ?? { id: channelId, name: channelId },
            messages: [],
            readOnly: true,
            note: '未配置远端桥接凭证，当前仅显示本地归档标题'
          });
          return;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          const remoteRes = await fetch(
            `${creds.endpoint}/v2/channel?id=${encodeURIComponent(channelId)}`,
            {
              headers: { Authorization: `Bearer ${creds.adminKey}` },
              signal: controller.signal
            }
          );
          if (!remoteRes.ok) {
            throw new Error(`HTTP ${remoteRes.status}`);
          }
          const remoteData = (await remoteRes.json()) as {
            channel?: { id?: string; name?: string; topic?: string };
            messages?: Array<Record<string, unknown>>;
          };
          const msgs = Array.isArray(remoteData.messages)
            ? remoteData.messages.map((m) => ({
                id: String(m.id || Math.random()),
                authorName: String(m.authorName || m.authorId || '成员'),
                authorId: String(m.authorId || ''),
                body: String(m.body || ''),
                createdAt: String(m.createdAt || '')
              }))
            : [];
          sendJson(res, 200, {
            archive: {
              id: channelId,
              name: remoteData.channel?.name || storedRow?.name || channelId,
              topic: remoteData.channel?.topic || null
            },
            messages: msgs,
            readOnly: true
          });
        } catch (err) {
          sendJson(res, 200, {
            archive: storedRow ?? { id: channelId, name: channelId },
            messages: [],
            readOnly: true,
            note: `远端只读拉取失败: ${redactSecrets((err as Error).message)}`
          });
        } finally {
          clearTimeout(timer);
        }
        return;
      }

      if (pathname === '/api/v2/settings/companion-keepalive' && method === 'GET') {
        sendJson(res, 200, this.nodeHub.getCompanionKeepaliveStatus());
        return;
      }

      if (pathname === '/api/v2/settings/companion-keepalive' && method === 'POST') {
        const body = await readJsonBody(req);
        const status = this.nodeHub.setCompanionKeepalivePrefs({
          ...(body.deepseekHarness !== undefined
            ? { deepseekHarness: Boolean(body.deepseekHarness) }
            : {}),
          ...(body.grokBot !== undefined ? { grokBot: Boolean(body.grokBot) } : {})
        });
        sendJson(res, 200, status);
        return;
      }

      if (pathname === '/api/v2/settings/duolabase' && method === 'POST') {
        const body = await readJsonBody(req);
        const current = this.db.getSetting<{ enabled: boolean; endpoint: string; token?: string }>('duolabase', {
          enabled: true,
          endpoint: 'https://duolabase.manyaitool.com/mcp'
        });
        const nextToken =
          body.token === null
            ? undefined
            : typeof body.token === 'string' && body.token.trim()
              ? encryptSettingSecret(body.token.trim())
              : current.token;
        const updated: { enabled: boolean; endpoint: string; token?: string } = {
          enabled: body.enabled !== undefined ? Boolean(body.enabled) : current.enabled,
          endpoint: typeof body.endpoint === 'string' && body.endpoint.trim() ? body.endpoint.trim() : current.endpoint,
          ...(nextToken ? { token: nextToken } : {})
        };
        this.db.setSetting('duolabase', updated);
        sendJson(res, 200, this.duolabase.getPublicStatus());
        return;
      }

      // Unified DuolaBase Connectors & Vault Management Proxy (never exposes plaintext secrets)
      if (pathname === '/api/v2/duolabase/status' && method === 'GET') {
        const status = this.duolabase.getPublicStatus();
        let systemInfo: Record<string, unknown> | null = null;
        if (status.enabled && status.hasToken) {
          try {
            systemInfo = await this.duolabase.callTool('system_info', {}, 6000);
          } catch {
            systemInfo = null;
          }
        }
        sendJson(res, 200, { ...status, systemInfo });
        return;
      }

      if (pathname === '/api/v2/duolabase/connectors' && method === 'GET') {
        const args: Record<string, unknown> = {};
        if (url.searchParams.get('category')) args.category = url.searchParams.get('category');
        if (url.searchParams.get('status')) args.status = url.searchParams.get('status');
        if (url.searchParams.get('query')) args.query = url.searchParams.get('query');
        const result = await this.duolabase.callTool('connector_list', args);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/v2/duolabase/connectors' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await this.duolabase.callTool('connector_save', {
          ...body,
          autoCheck: body.autoCheck !== false
        });
        sendJson(res, 200, result);
        return;
      }

      const connCheckMatch = pathname.match(/^\/api\/v2\/duolabase\/connectors\/([^/]+)\/check$/);
      if (connCheckMatch && method === 'POST') {
        const connectorId = decodeURIComponent(connCheckMatch[1]);
        const result = await this.duolabase.callTool('connector_check', { connectorId }, 20_000);
        sendJson(res, 200, result);
        return;
      }

      const connToolsMatch = pathname.match(/^\/api\/v2\/duolabase\/connectors\/([^/]+)\/tools$/);
      if (connToolsMatch && method === 'GET') {
        const connectorId = decodeURIComponent(connToolsMatch[1]);
        const result = await this.duolabase.callTool('connector_discover', { connectorId });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/v2/duolabase/vault' && method === 'GET') {
        const args: Record<string, unknown> = {};
        for (const k of ['category', 'type', 'status', 'query', 'project', 'service'] as const) {
          const val = url.searchParams.get(k);
          if (val) args[k] = val;
        }
        const result = await this.duolabase.callTool('vault_list', args);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/v2/duolabase/vault' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await this.duolabase.callTool('vault_save', body);
        sendJson(res, 200, result);
        return;
      }

      const vaultLifecycleMatch = pathname.match(/^\/api\/v2\/duolabase\/vault\/([^/]+)\/lifecycle$/);
      if (vaultLifecycleMatch && method === 'POST') {
        const credentialId = decodeURIComponent(vaultLifecycleMatch[1]);
        const body = await readJsonBody(req);
        const result = await this.duolabase.callTool('vault_lifecycle', {
          credentialId,
          expectedVersion: Number(body.expectedVersion ?? 1),
          action: String(body.action || 'disable'),
          ...(typeof body.project === 'string' && body.project ? { project: body.project } : {})
        });
        sendJson(res, 200, result);
        return;
      }

      const vaultTagMatch = pathname.match(/^\/api\/v2\/duolabase\/vault\/([^/]+)\/tag-project$/);
      if (vaultTagMatch && method === 'POST') {
        const credentialId = decodeURIComponent(vaultTagMatch[1]);
        const body = await readJsonBody(req);
        const result = await this.duolabase.callTool('vault_tag_project', {
          credentialId,
          project: String(body.project || '').trim()
        });
        sendJson(res, 200, result);
        return;
      }

      // Member Usage & Onboarding Management
      if (pathname === '/api/v2/members/quotas' && method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        const members = this.db.listMembers().filter(isMemberQuotaSupported);
        const quotas = await Promise.all(members.map(async member =>
          [member.id, await this.registry.memberQuota(member, { force })] as const));
        sendJson(res, 200, { quotas: Object.fromEntries(quotas.filter(([, quota]) => quota !== null)) });
        return;
      }
      const memberQuotaMatch = pathname.match(/^\/api\/v2\/members\/([^/]+)\/quota$/);
      if (memberQuotaMatch && method === 'GET') {
        const member = this.db.getMember(decodeURIComponent(memberQuotaMatch[1]));
        if (!member) return sendJson(res, 404, { error: '成员不存在' });
        const quota = await this.registry.memberQuota(member, { force: url.searchParams.get('refresh') === '1' });
        sendJson(res, 200, { quota });
        return;
      }
      if (pathname === '/api/v2/members/usage' && method === 'GET') {
        const members = this.db.listMembers();
        const attemptRows = this.db.sqlite
          .prepare(
            `SELECT id, member_id, target_kind, thread_id, status, prompt_bytes, handoff_bytes, usage_json, error_message, dispatched_at, settled_at
             FROM v2_dispatch_attempts
             ORDER BY dispatched_at DESC LIMIT 200`
          )
          .all() as Record<string, unknown>[];

        const summaryMap = new Map<string, MemberUsageSummary>();
        const latestDispatch = this.db.sqlite.prepare(
          `SELECT status, dispatched_at FROM v2_dispatch_attempts WHERE member_id = ? ORDER BY dispatched_at DESC, rowid DESC LIMIT 1`
        );
        for (const m of members) {
          const latest = latestDispatch.get(m.id) as { status: MemberUsageSummary['lastDispatchStatus']; dispatched_at: string } | undefined;
          summaryMap.set(m.id, {
            memberId: m.id,
            workbenchDispatches: 0,
            nativeTurns: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            lastDispatchStatus: latest?.status ?? null,
            lastActiveAt: latest?.dispatched_at ?? null
          });
        }

        const recent = attemptRows.slice(0, 30).map((r) => {
          const usage = JSON.parse(String(r.usage_json || '{}')) as ThreeTierUsage;
          return {
            id: String(r.id),
            memberId: String(r.member_id),
            targetKind: String(r.target_kind),
            status: String(r.status),
            promptBytes: Number(r.prompt_bytes ?? 0),
            usage,
            errorMessage: r.error_message ? String(r.error_message) : null,
            dispatchedAt: String(r.dispatched_at),
            settledAt: r.settled_at ? String(r.settled_at) : null
          };
        });

        for (const r of attemptRows) {
          const mid = String(r.member_id);
          const s = summaryMap.get(mid);
          if (!s) continue;
          const u = JSON.parse(String(r.usage_json || '{}')) as ThreeTierUsage;
          s.workbenchDispatches += Number(u.workbenchDispatches || 0);
          s.nativeTurns += Number(u.nativeTurns || 0);
          if (u.providerUsage?.observable) {
            s.inputTokens += Number(u.providerUsage.inputTokens || 0);
            s.cachedInputTokens += Number(u.providerUsage.cachedInputTokens || 0);
            s.outputTokens += Number(u.providerUsage.outputTokens || 0);
            s.totalTokens += Number(u.providerUsage.totalTokens || 0);
          }
          const dAt = String(r.dispatched_at || '');
          if (dAt && (!s.lastActiveAt || dAt > s.lastActiveAt)) {
            s.lastActiveAt = dAt;
          }
        }

        sendJson(res, 200, {
          summaries: Array.from(summaryMap.values()),
          recent
        });
        return;
      }

      if (pathname === '/api/v2/members/discover' && method === 'GET') {
        const result = discoverLocalAgents({
          existingMembers: this.db.listMembers(),
          cloudMode: this.auth.isAuthRequired()
        });
        sendJson(res, 200, {
          ...result,
          nodes: this.nodeHub.listNodes()
        });
        return;
      }

      if (pathname === '/api/v2/members/discover/activate' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const saved = activateDiscoveredAgent(this.db, {
            candidateId: typeof body.candidateId === 'string' ? body.candidateId : undefined,
            platformId: typeof body.platformId === 'string' ? body.platformId : undefined,
            id: typeof body.id === 'string' ? body.id : undefined,
            name: typeof body.name === 'string' ? body.name : undefined,
            driverKind: typeof body.driverKind === 'string' ? body.driverKind : undefined,
            location: typeof body.location === 'string' ? body.location : undefined
          });
          const refreshed = this.db.listMembers();
          this.threads.emit({ type: 'thread.members_refreshed', payload: refreshed });
          sendJson(res, 201, { member: saved, members: refreshed });
        } catch (err) {
          if (err instanceof ForbiddenDiscoveryError) {
            sendJson(res, 403, { error: 'forbidden', message: err.message });
            return;
          }
          sendJson(res, 400, { error: 'discovery_activate_failed', message: (err as Error).message });
        }
        return;
      }

      if (pathname === '/api/v2/members' && method === 'POST') {
        const body = await readJsonBody(req);
        const platformId = String(body.platformId || '').trim();
        const id = String(body.id || `member_${Date.now().toString(36)}`).trim();
        const name = String(body.name || '').trim();
        const driverKind = String(body.driverKind || 'codex-app-server') as DriverKind;
        const location = String(body.location || 'local') as MemberLocation;
        if (isExcludedClaudeVps({ id, name, platformId, driverKind, location })) {
          sendJson(res, 403, { error: 'forbidden', message: '禁止接入被排除的 VPS Claude 实例' });
          return;
        }
        if (!name) throw new Error('成员名称不能为空');
        const saved = this.db.upsertMember({
          id,
          name,
          platformId: platformId || driverKind,
          driverKind,
          location,
          capabilities: {
            supportsIsolatedSessions: Boolean(body.supportsIsolatedSessions ?? driverKind !== 'webhook-bot'),
            supportsSessionResume: Boolean(body.supportsSessionResume ?? driverKind !== 'webhook-bot'),
            supportsCancel: ['codex-app-server','acp-stdio','claude-cli'].includes(driverKind),
            maxConcurrentRuns: Number(body.maxConcurrentRuns ?? (driverKind === 'webhook-bot' ? 1 : 2))
          },
          status: 'ready',
          statusMessage: String(body.statusMessage || '已登记连接'),
          config: (body.config as Record<string, unknown>) ?? {}
        });
        sendJson(res, 201, { member: saved, members: this.db.listMembers() });
        return;
      }

      const memberDelMatch = pathname.match(/^\/api\/v2\/members\/([^/]+)$/);
      if (memberDelMatch && method === 'DELETE') {
        const memberId = decodeURIComponent(memberDelMatch[1]);
        const refThreads = (
          this.db.sqlite
            .prepare(`SELECT COUNT(*) AS cnt FROM v2_threads WHERE active_owner_member_id = ?`)
            .get(memberId) as { cnt: number }
        ).cnt;
        const refTasks = (
          this.db.sqlite
            .prepare(`SELECT COUNT(*) AS cnt FROM v2_tasks WHERE lead_member_id = ?`)
            .get(memberId) as { cnt: number }
        ).cnt;
        if (refThreads > 0 || refTasks > 0) {
          sendJson(res, 400, {
            error: 'member_in_use',
            message: '该成员仍被现有对话或任务使用，请先切换对接人后再移除'
          });
          return;
        }
        this.db.sqlite.prepare(`DELETE FROM v2_members WHERE id = ?`).run(memberId);
        sendJson(res, 200, { ok: true, members: this.db.listMembers() });
        return;
      }

      if (pathname === '/api/v2/threads' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body.workspaceStrategy !== undefined && !['root','worktree','existing_worktree'].includes(String(body.workspaceStrategy))) return sendJson(res,400,{error:'无效的工作目录方式'});
        const members = this.db.listMembers();
        const ownerId =
          typeof body.activeOwnerMemberId === 'string' && body.activeOwnerMemberId
            ? body.activeOwnerMemberId
            : (typeof body.projectId === 'string' ? getProject(this.db,body.projectId)?.defaultMemberId : null) || members[0]?.id || '';
        const thread = await this.threads.createWorkspaceThread({
          title: String(body.title || '新对话'),
          activeOwnerMemberId: ownerId,
          workspaceStrategy: ['root', 'worktree', 'existing_worktree'].includes(body.workspaceStrategy as string)
            ? body.workspaceStrategy as 'root' | 'worktree' | 'existing_worktree' : undefined,
          branch: typeof body.branch === 'string' ? body.branch : undefined,
          baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
          startFromOrigin: typeof body.startFromOrigin === 'boolean' ? body.startFromOrigin : undefined,
          permissionMode: isPermissionMode(body.permissionMode) ? body.permissionMode : undefined,
          interactionMode: body.interactionMode === 'plan' ? 'plan' : 'default',
          projectId: typeof body.projectId === 'string' ? body.projectId : 'default',
          shortId: typeof body.shortId === 'string' ? body.shortId : undefined,
          workspaceNodeId: typeof body.workspaceNodeId === 'string' ? body.workspaceNodeId : null,
          workspacePath: typeof body.workspacePath === 'string' ? body.workspacePath
            : undefined
        });
        this.workmates.create(thread.id, { isDefault: true });
        const artifact = thread.boundArtifactId
          ? this.artifacts.getArtifact(thread.boundArtifactId)
          : null;
        sendJson(res, 201, { thread, artifact });
        return;
      }

      const workMateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/workmates(?:\/(flow|watch\/check|watch|file|brief|notes))?$/);
      if (workMateMatch) {
        const threadId = decodeURIComponent(workMateMatch[1]);
        if (!this.threads.getThread(threadId)) return sendJson(res, 404, { error: '对话不存在' });
        try {
          const action = workMateMatch[2];
          if (method === 'GET' && action === 'brief') return sendJson(res, 200,
            this.workmates.briefView(threadId, url.searchParams.get('briefId') ?? undefined));
          if (method === 'GET' && !action) {
            const mainId = this.workmates.mainThreadId(threadId);
            const mates = this.workmates.list(threadId);
            const conversations = [this.threads.getThread(mainId)!, ...mates.map(mate => mate.thread)].map(thread => {
              const execution = this.workmates.execution(thread.id);
              return { id: thread.id, title: thread.title, ownerId: thread.activeOwnerMemberId,
                canWatch: this.workmates.canWatch(thread.id), canRework: this.workmates.canRework(thread.id),
                execution: execution && { id: execution.id, turnStatus: execution.turnStatus } };
            });
            return sendJson(res, 200, {
              conversations, mates, flows: this.workmates.flows(threadId), watches: this.workmates.watches(threadId),
              conflicts: this.workmates.workspaceConflicts(threadId),
              execution: this.workmates.execution(mainId), canReworkMain: this.workmates.canRework(mainId), tasks: this.workmates.familyThreadIds(mainId)
                .flatMap(id => this.tasks.listTasks({ sourceThreadId: id }).map(task => {
                  const latestRun = this.tasks.listRuns(task.id, true)[0] ?? null;
                  return { ...task, executionThreadId: this.workmates.taskThreadId(task), latestRun, canRework: this.workmates.canRework(id),
                    slotQueued: Boolean(latestRun && this.registry.hasQueuedMemberSlotForRun(latestRun.id)) };
                }))
            });
          }
          if (method === 'GET' && action === 'file') {
            const conflict = url.searchParams.get('conflict');
            return sendJson(res, 200, conflict ? await this.workmates.compareConflict(threadId, conflict)
              : await this.workmates.readWorkspace(threadId, url.searchParams.get('path') ?? undefined));
          }
          if (method === 'GET' && action === 'flow') {
            return sendJson(res, 200, { flows: this.workmates.flows(threadId).filter(flow => flow.targetThreadId === threadId) });
          }
          if (method === 'POST' || (method === 'DELETE' && action === 'watch')) {
            const body = await readJsonBody(req);
            if (action === 'brief') {
              if (typeof body.enabled === 'boolean') {
                this.db.setSetting('workmate.enrichment.enabled', body.enabled);
                this.threads.emit({ type: 'workmate.updated', threadId: this.workmates.mainThreadId(threadId) });
              }
              return sendJson(res, 200, this.workmates.briefs.update(threadId, body));
            }
            if (action === 'notes') return sendJson(res, 200, this.workmates.briefs.addNote(threadId, body));
            if (!action) return sendJson(res, 201, this.workmates.create(threadId, {
              title: typeof body.title === 'string' ? body.title : undefined,
              memberId: typeof body.memberId === 'string' ? body.memberId : undefined,
              shortId: typeof body.shortId === 'string' ? body.shortId : undefined
            }));
            if (action === 'flow') {
              const transfer = { sourceThreadId: threadId, targetThreadId: String(body.targetThreadId || ''), eventId: String(body.eventId || ''),
                mode: body.mode === 'interrupt_and_steer' ? 'interrupt_and_steer' as const : 'queue' as const,
                preferSteer: body.preferSteer !== false, briefId: typeof body.briefId === 'string' ? body.briefId : undefined };
              return sendJson(res, 202, typeof body.messageId === 'string'
                ? this.workmates.forwardMessage({ ...transfer, messageId: body.messageId, note: String(body.body || '').slice(0, 5000) })
                : this.workmates.send({ ...transfer, body: String(body.body || ''),
                    mateInput: body.mateInput === true, kind: body.assignTask === true ? 'task' : 'message',
                    memberId: typeof body.memberId === 'string' ? body.memberId : undefined }));
            }
            if (action === 'watch/check' && method === 'POST') {
              const flow = typeof body.flowId === 'string' ? this.workmates.reviewAgain(threadId, body.flowId)
                : this.workmates.checkWatchNow(threadId, String(body.id || ''));
              return sendJson(res, 202, { ok: true, flow });
            }
            if (action === 'watch' && method === 'POST') {
              const observerThreadId = typeof body.observerThreadId === 'string' ? body.observerThreadId
                : typeof body.mateThreadId === 'string' ? body.mateThreadId : threadId;
              if (this.workmates.mainThreadId(observerThreadId) !== this.workmates.mainThreadId(threadId)) throw new Error('该检查会话不属于当前会话组');
              return sendJson(res, 201, this.workmates.watch({ observerThreadId,
                targetThreadId: typeof body.targetThreadId === 'string' ? body.targetThreadId : undefined,
                targetMessageId: typeof body.targetMessageId === 'string' ? body.targetMessageId : undefined,
                targetRunId: typeof body.targetRunId === 'string' ? body.targetRunId : undefined,
                intervalSeconds: typeof body.intervalSeconds === 'number' ? body.intervalSeconds : null,
                review: body.review === true, checkpoints: body.checkpoints === true, autoRework: body.autoRework === true,
                instructions: typeof body.instructions === 'string' ? body.instructions : undefined }));
            }
            if (action === 'watch') {
              this.workmates.cancelWatch(threadId, String(body.id || ''));
              return sendJson(res, 200, { ok: true });
            }
            if (action === 'file' && (body.baseSha256 === null || typeof body.baseSha256 === 'string') && typeof body.content === 'string') {
              return sendJson(res, 200, await this.workmates.writeWorkspace(threadId, String(body.path || ''), body.baseSha256, body.content,
                typeof body.conflictPath === 'string' ? body.conflictPath : undefined));
            }
          }
          return sendJson(res, 400, { error: '无效的 WorkMate 请求' });
        } catch (error) {
          const status = typeof (error as { statusCode?: unknown })?.statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : 400;
          return sendJson(res, status, { error: redactSecrets((error as Error).message) });
        }
      }

      const todoMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/todos(?:\/([^/]+))?$/);
      if (todoMatch) {
        const rawThreadId = decodeURIComponent(todoMatch[1]);
        const todoId = todoMatch[2] ? decodeURIComponent(todoMatch[2]) : null;
        try {
          const mainThreadId = this.threadTodos.resolveFamilyMainId(rawThreadId);
          if (method === 'GET' && !todoId) {
            const todos = this.threadTodos.list(rawThreadId, { includeDone: true });
            return sendJson(res, 200, { mainThreadId, todos });
          }
          if (method === 'POST' && !todoId) {
            const body = await readJsonBody(req);
            const todo = this.threadTodos.create(rawThreadId, {
              title: String(body.title || ''),
              sourceThreadId: typeof body.sourceThreadId === 'string' ? body.sourceThreadId : undefined,
              sourceMessageId: typeof body.sourceMessageId === 'string' ? body.sourceMessageId : undefined,
              createdBy: body.createdBy === 'agent' ? 'agent' : 'user'
            });
            const todos = this.threadTodos.list(rawThreadId, { includeDone: true });
            return sendJson(res, 201, { todo, todos });
          }
          if (method === 'PATCH' && todoId) {
            const body = await readJsonBody(req);
            const todo = this.threadTodos.update(rawThreadId, todoId, {
              title: typeof body.title === 'string' ? body.title : undefined,
              status: body.status === 'open' || body.status === 'done' ? body.status : undefined
            });
            if (!todo) return sendJson(res, 404, { error: '待办不存在' });
            const todos = this.threadTodos.list(rawThreadId, { includeDone: true });
            return sendJson(res, 200, { todo, todos });
          }
          if (method === 'DELETE' && todoId) {
            const deleted = this.threadTodos.remove(rawThreadId, todoId);
            if (!deleted) return sendJson(res, 404, { error: '待办不存在' });
            const todos = this.threadTodos.list(rawThreadId, { includeDone: true });
            return sendJson(res, 200, { deleted: true, todos });
          }
          return sendJson(res, 405, { error: '不支持的待办请求方式' });
        } catch (error) {
          const status = typeof (error as { statusCode?: unknown })?.statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : 400;
          return sendJson(res, status, { error: redactSecrets((error as Error).message) });
        }
      }

      if (pathname === '/api/v2/settings/default-permission-mode' && (method === 'GET' || method === 'PATCH')) {
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (!isPermissionMode(body.permissionMode)) return sendJson(res, 400, { error: '无效的权限档位' });
          this.db.setSetting('default_permission_mode', body.permissionMode);
        }
        return sendJson(res, 200, { permissionMode: this.threads.defaultPermissionMode() });
      }
      if (pathname === '/api/v2/settings/desktop' && (method === 'GET' || method === 'PATCH')) {
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (typeof body.stopOnQuit !== 'boolean') return sendJson(res, 400, { error: '无效的退出设置' });
          this.db.setSetting('desktop.stop_daemon_on_quit', body.stopOnQuit);
        }
        return sendJson(res, 200, { stopOnQuit: this.db.getSetting('desktop.stop_daemon_on_quit', false) });
      }

      if (pathname === '/api/v2/approvals' && method === 'GET') {
        return sendJson(res, 200, { approvals: this.threads.approvals.list(url.searchParams.get('threadId') ?? undefined) });
      }
      const approvalMatch = pathname.match(/^\/api\/v2\/approvals\/([^/]+)\/(respond|secret)$/);
      if (approvalMatch && method === 'POST') {
        const id = decodeURIComponent(approvalMatch[1]);
        res.setHeader('Cache-Control', 'no-store');
        const body = await readJsonBody(req, 64 * 1024).catch(() => null);
        if (!body) return sendJson(res, 400, { error: '无效的确认请求' });
        if (approvalMatch[2] === 'secret') this.threads.approvals.submitSecret(id, body.value);
        else this.threads.approvals.respond(id, body.optionId);
        return sendJson(res, 200, { ok: true });
      }

      const queueMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/queue(?:\/([^/]+))?(\/steer|\/retry)?$/);
      if (queueMatch) {
        const threadId = decodeURIComponent(queueMatch[1]);
        const itemId = queueMatch[2] && decodeURIComponent(queueMatch[2]);
        const queue = this.threads.queue;
        if (method === 'GET' && !itemId) return sendJson(res, 200, queue.snapshot(threadId));
        if (method === 'POST' && !itemId) {
          const body = await readJsonBody(req);
          const id = queue.enqueue(threadId, { ...body, body: hydrateMessageQuotes(this.db, this.space, threadId, body.body, body.messageReferences) });
          return sendJson(res, 202, { id, ...queue.snapshot(threadId) });
        }
        if (method === 'POST' && itemId === 'resume' && !queueMatch[3]) {
          queue.resume(threadId);
          return sendJson(res, 202, queue.snapshot(threadId));
        }
        if (method === 'POST' && itemId && queueMatch[3] === '/retry') {
          queue.retry(threadId, itemId);
          return sendJson(res, 202, queue.snapshot(threadId));
        }
        if (method === 'POST' && itemId && queueMatch[3] === '/steer') {
          const body = await readJsonBody(req);
          const mode = await queue.steer(threadId, itemId, body.stopAndSend === true);
          return sendJson(res, 200, { mode, ...queue.snapshot(threadId) });
        }
        if (method === 'PATCH' && itemId) {
          queue.edit(threadId, itemId, await readJsonBody(req));
          return sendJson(res, 200, queue.snapshot(threadId));
        }
        if (method === 'DELETE' && itemId) {
          queue.remove(threadId, itemId);
          return sendJson(res, 200, queue.snapshot(threadId));
        }
      }

      const approvePlanMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/approve-plan$/);
      if (approvePlanMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const threadId = decodeURIComponent(approvePlanMatch[1]);
        const execution = this.threads.approvePlan(threadId, {messageId:String(body.messageId??''),
          memberId:typeof body.memberId==='string'?body.memberId:undefined,
          answers:body.answers&&typeof body.answers==='object'?body.answers as Record<string,unknown>:undefined});
        void execution.catch(()=>{});
        return sendJson(res,202,{thread:this.threads.getThread(threadId),messageId:body.messageId});
      }
      if(pathname==='/api/v2/thread-search'&&method==='GET')return sendJson(res,200,this.search.search({query:url.searchParams.get('q'),projectId:url.searchParams.get('projectId'),limit:url.searchParams.get('limit')}));
      if(pathname==='/api/v2/settings/delegations'&&(method==='GET'||method==='PATCH'))return sendJson(res,200,method==='GET'?{maxConcurrent:this.delegations.limit()}:this.delegations.setLimit((await readJsonBody(req)).maxConcurrent));
      const delegationRoute=pathname.match(/^\/api\/v2\/threads\/([^/]+)\/delegations(?:\/(cancel-all|[^/]+))?$/);
      if(delegationRoute){const id=decodeURIComponent(delegationRoute[1]);if(!this.threads.getThread(id))return sendJson(res,404,{error:'对话不存在'});
        if(method==='GET')return sendJson(res,200,delegationRoute[2]?this.delegations.status(id,decodeURIComponent(delegationRoute[2])):{tasks:this.delegations.list(id),...this.delegations.capabilities(id)});
        if(method==='POST'&&delegationRoute[2]==='cancel-all')return sendJson(res,202,this.delegations.cancelAll(id));
        if(method==='DELETE'&&delegationRoute[2])return sendJson(res,202,this.delegations.cancel(id,decodeURIComponent(delegationRoute[2])));
        if(method==='POST'&&!delegationRoute[2])return sendJson(res,202,await this.delegations.delegate(id,await readJsonBody(req)));
      }
      const forkMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/fork$/);
      if (forkMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const thread = this.threads.forkThread(decodeURIComponent(forkMatch[1]), {
          upToMessageId: String(body.upToMessageId || ''),
          title: typeof body.title === 'string' ? body.title : undefined,
          switchMemberId: typeof body.switchMemberId === 'string' ? body.switchMemberId : undefined
        });
        return sendJson(res, 201, { thread, messages: this.threads.listMessages(thread.id) });
      }

      const previewMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/preview(?:\/(snapshot|recording|control))?$/);
      if (previewMatch) {
        const threadId = decodeURIComponent(previewMatch[1]);
        if (!this.threads.getThread(threadId)) return sendJson(res, 404, { error: '对话不存在' });
        if(method==='POST'&&previewMatch[2]==='control'){
          const body=await readJsonBody(req,128*1024);
          return sendJson(res,200,await this.preview.tool(threadId,String(body.tool),body.arguments??{},'full_access',async()=> 'allow',()=>true,true));
        }
        if(method==='GET'&&previewMatch[2]==='recording'){
          const bytes=await this.preview.recording(threadId,url.searchParams.get('id'));if(!bytes)return sendJson(res,404,{error:'录制已过期'});
          res.writeHead(200,{'Content-Type':'video/webm','Content-Length':bytes.length,'Content-Disposition':'attachment; filename="preview.webm"','Cache-Control':'no-store'});res.end(bytes);return;
        }
        if (method === 'GET' && previewMatch[2]==='snapshot') {
          const bytes = this.preview.snapshot(threadId, url.searchParams.get('id'));
          if (!bytes) return sendJson(res, 404, { error: '预览截图已失效' });
          res.writeHead(200, {
            'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(bytes);
          return;
        }
        if (method === 'GET') return sendJson(res, 200, this.preview.get(threadId));
        if (method === 'PATCH' && !previewMatch[2]) return sendJson(res, 200,
          this.preview.update(threadId, await readJsonBody(req, 16 * 1024)));
      }

      if(pathname==='/api/v2/terminals'){
        if(method==='GET')return sendJson(res,200,{terminals:this.terminals.list(url.searchParams.get('threadId')??undefined,url.searchParams.get('projectId')??undefined)});
        if(method==='POST')return sendJson(res,201,{terminal:await this.terminals.create(await readJsonBody(req,32*1024))});
      }
      const terminalMatch=pathname.match(/^\/api\/v2\/terminals\/([^/]+)(?:\/(resize|ticket|output|input))?$/);
      if(terminalMatch){const id=decodeURIComponent(terminalMatch[1]);
        if(method==='DELETE'&&!terminalMatch[2])return sendJson(res,200,await this.terminals.stop(id));
        if(method==='GET'&&terminalMatch[2]==='output')return sendJson(res,200,this.terminals.output(id,url.searchParams.has('since')?Number(url.searchParams.get('since')):undefined));
        if(method==='POST'&&terminalMatch[2]==='ticket')return sendJson(res,200,this.terminals.issueTicket(id,req,forceAuth));
        if(method==='POST'){const body=await readJsonBody(req,24*1024);
          if(terminalMatch[2]==='resize')return sendJson(res,200,this.terminals.resize(id,body.cols,body.rows));
          if(terminalMatch[2]==='input')return sendJson(res,200,this.terminals.input(id,body.data));
        }
      }
      if(pathname==='/api/v2/devices'&&method==='GET')return sendJson(res,200,await this.devices.list());
      const deviceImage=pathname.match(/^\/api\/v2\/devices\/screenshot\/([\w-]+)$/);
      if(deviceImage&&method==='GET'){const bytes=this.devices.image(deviceImage[1]);if(!bytes)return sendJson(res,404,{error:'截图已过期，请重新截图'});
        res.writeHead(200,{'Content-Type':'image/png','Content-Length':bytes.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(bytes);return;
      }
      const deviceMatch=pathname.match(/^\/api\/v2\/devices\/([^/]+)\/(open|close|screenshot)$/);
      if(deviceMatch&&method==='POST'){const id=decodeURIComponent(deviceMatch[1]);return sendJson(res,200,deviceMatch[2]==='open'?await this.devices.open(id):deviceMatch[2]==='close'?await this.devices.stop(id):await this.devices.screenshot(id,false));}

      const developmentMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/(development|pull-requests|issues)$/);
      if (developmentMatch) {
        const threadId = decodeURIComponent(developmentMatch[1]);
        if (!this.threads.getThread(threadId)) return sendJson(res, 404, {error:'对话不存在'});
        if (method === 'GET' && developmentMatch[2] === 'pull-requests') return sendJson(res, 200, {pullRequests:this.pullRequests.list(threadId)});
        if (method === 'GET' && developmentMatch[2] === 'issues') return sendJson(res, 200, {issues:this.issues.listLinked(threadId)});
        if (method === 'POST' && developmentMatch[2] === 'development') {
          const body = await readJsonBody(req, 256 * 1024);
          return sendJson(res, 200, await this.development.tool(threadId, String(body.tool),
            body.arguments && typeof body.arguments === 'object' ? body.arguments as Record<string,unknown> : {}));
        }
      }
      const worktreeMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/(worktree-status|worktree-handoff|worktree-select)$/);
      if (worktreeMatch && method === 'GET') return sendJson(res, 200, await this.threads.worktreeStatus(decodeURIComponent(worktreeMatch[1])));
      if (worktreeMatch && method === 'POST' && worktreeMatch[2] === 'worktree-select') {
        const body=await readJsonBody(req);
        return sendJson(res,200,await this.threads.selectWorktree(decodeURIComponent(worktreeMatch[1]),body.path));
      }
      if (worktreeMatch && method === 'POST' && worktreeMatch[2] === 'worktree-handoff') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await this.threads.handoffWorktree(decodeURIComponent(worktreeMatch[1]), {
          branch: String(body.branch ?? ''), baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
          startFromOrigin: body.startFromOrigin === true }));
      }
      const gitMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/git\/(status|diff|discard|branch|stage|unstage|commit|push|pull|log)$/);
      if (gitMatch) {
        const selected = this.threads.getThread(decodeURIComponent(gitMatch[1]));
        const thread = selected;
        if (!thread) return sendJson(res, 404, { error: '对话不存在' });
        const workspaceStatus = gitMatch[2] === 'status' && method === 'GET';
        const linked = thread.workspaceNodeId ? this.nodeHub.getNode(thread.workspaceNodeId) : null;
        const remote = ['1','true'].includes(process.env.DUOLAWORK_CLOUD_MODE ?? '') ||
          Boolean(thread.workspaceNodeId);
        const root = remote ? null : await discoverGitWorkspace(thread.workspacePath);
        if (!root) {
          const remoteFolder = remote || (Boolean(thread.workspacePath) && this.db.getMember(thread.activeOwnerMemberId)?.driverKind === 'remote-node');
          const message = remoteFolder ? '目前仅支持查看本机 Git 工作区的改动' : '此对话未绑定 Git 工作区';
          if (workspaceStatus) return sendJson(res, 200, { isRepo: false, ...(remoteFolder ? { reason: 'remote' } : {}) });
          return sendJson(res, 409, { message });
        }
        if (workspaceStatus) return sendJson(res, 200, await gitWorkspaceStatus(root));
        if (gitMatch[2] === 'log' && method === 'GET') return sendJson(res, 200, await gitLog(root));
        if (method === 'POST' && ['stage','unstage','commit','push','pull'].includes(gitMatch[2])) {
          const body = await readJsonBody(req, 128 * 1024);
          const action = gitMatch[2];
          const result = action === 'stage' || action === 'unstage'
            ? await gitStage(root, { paths: body.paths, all: body.all === true }, action === 'unstage')
            : action === 'commit' ? await gitCommit(root, body.message)
              : action === 'push' ? await gitPush(root, body.setUpstream !== false) : await gitPull(root, body.rebase === true);
          this.threads.emit({ type: 'thread.git_updated', threadId: selected?.id });
          return sendJson(res, 200, result);
        }
        if (gitMatch[2] === 'diff' && method === 'GET') {
          return sendJson(res, 200, await gitWorkspaceDiff(root, url.searchParams.get('path')));
        }
        if (gitMatch[2] === 'discard' && method === 'POST') {
          const body = await readJsonBody(req, 16 * 1024);
          return sendJson(res, 200, await discardGitFile(root, body.path, body.expected));
        }
        if (gitMatch[2] === 'branch' && method === 'POST') {
          const body = await readJsonBody(req, 16 * 1024);
          return sendJson(res, 200, await switchGitBranch(root, body.name, body.create === true));
        }
      }

      const workspaceMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/workspace$/);
      if (workspaceMatch && method==='GET') {
        return sendJson(res,200,this.db.workspaces.resolve(decodeURIComponent(workspaceMatch[1])));
      }
      const workspaceDirectoryMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/workspace-directory(?:\/(mkdir))?$/);
      if (workspaceDirectoryMatch && ['GET','PUT','POST'].includes(method)) {
        const threadId = decodeURIComponent(workspaceDirectoryMatch[1]);
        const thread = this.threads.getThread(threadId);
        if (!thread) return sendJson(res,404,{message:'对话不存在'});
        const initialMemberId = thread.activeOwnerMemberId;
        const initial = this.db.workspaces.resolve(threadId);
        const body = method==='GET' ? null : await readJsonBody(req,16*1024);
        if (body && body.memberId !== initialMemberId) return sendJson(res,409,{message:'当前 Agent 已变化，请重新打开工作区'});
        if (body?.hostKey && body.hostKey !== initial.targetHostKey) return sendJson(res,409,{message:'执行电脑已变化，请重新选择'});
        if (method==='POST' && workspaceDirectoryMatch[2]) {
          return sendJson(res,201,await this.workspaceAccess.mkdir(threadId,String(body?.parentPath??''),body?.name));
        }
        if (method==='PUT') {
          const mode = body?.mode ?? 'bound';
          if (!['bound','unbound','inherit','reset_all'].includes(String(mode))) return sendJson(res,400,{message:'无效的工作区操作'});
          let directory: string | null = null;
          if (mode==='bound') {
            if (typeof body?.path !== 'string' || !body.path.trim()) return sendJson(res,400,{message:'请选择工作目录'});
            const listing = await this.workspaceAccess.directory(threadId,body.path);
            const member = this.db.getMember(initialMemberId)!;
            if (!await this.workspaceAccess.probe(member,listing.path)) return sendJson(res,403,{error:'WORKSPACE_MEMBER_ACCESS_DENIED',message:'当前 Agent 的执行账号没有此目录的读写权限'});
            directory = listing.path;
          }
          const latest = this.threads.getThread(threadId);
          if (!latest || latest.activeOwnerMemberId!==initialMemberId || latest.status!=='active' ||
            JSON.stringify(this.db.workspaces.resolve(threadId).allBindings)!==JSON.stringify(initial.allBindings)) {
            return sendJson(res,409,{message:'工作区已变化，请重新选择'});
          }
          this.db.inTransaction(()=> {
            this.db.workspaces.set(threadId,initial.targetHostKey??'local',mode as 'bound'|'unbound'|'inherit'|'reset_all',directory);
            if (body?.alsoBindProject===true && directory && !initial.isMate) this.db.workspaces.setProjectRoot(thread.projectId,initial.targetHostKey!,directory);
          });
          const updated = this.threads.getThread(threadId)!;
          this.threads.emit({type:'thread.updated',threadId,payload:updated});
          for (const id of this.workmates.familyThreadIds(threadId)) {
            if (id!==threadId) this.threads.emit({type:'thread.updated',threadId:id,payload:this.threads.getThread(id)});
          }
          return sendJson(res,200,{...this.db.workspaces.resolve(threadId),workspacePath:updated.workspacePath,workspaceNodeId:updated.workspaceNodeId,threadId});
        }
        return sendJson(res,200,await this.workspaceAccess.directory(threadId,url.searchParams.get('path')));
      }

      const projectRootsMatch = pathname.match(/^\/api\/v2\/projects\/([^/]+)\/workspace-roots$/);
      if (projectRootsMatch && method==='GET') {
        const projectId=decodeURIComponent(projectRootsMatch[1]);
        return sendJson(res,200,{roots:this.db.sqlite.prepare('SELECT host_key AS hostKey,workspace_root AS path FROM v2_project_workspace_roots WHERE project_id=?').all(projectId)});
      }
      if (projectRootsMatch && method==='PUT') {
        const body=await readJsonBody(req,16*1024);
        const projectId=decodeURIComponent(projectRootsMatch[1]);
        if (!getProject(this.db,projectId)) return sendJson(res,404,{message:'项目不存在'});
        const member=this.db.getMember(String(body.memberId??''));
        if (!member || (memberExecutionNodeId(member)??'local')!==body.hostKey || typeof body.path!=='string') return sendJson(res,400,{message:'请选择执行电脑与项目目录'});
        if (!await this.workspaceAccess.probe(member,body.path)) return sendJson(res,403,{message:'当前 Agent 无法访问此目录'});
        if (body.hostKey!=='local') await this.nodeHub.listNodeDirectory(body.hostKey,body.path,member.id);
        else await fs.promises.realpath(body.path);
        this.db.workspaces.setProjectRoot(projectId,body.hostKey,body.path);
        return sendJson(res,200,{ok:true});
      }
      const nodeRootsMatch = pathname.match(/^\/api\/v2\/nodes\/([^/]+)\/workspace-roots$/);
      if (nodeRootsMatch && method==='PATCH') {
        // Control-plane login sessions and the local desktop can administer nodes. Scoped agent tokens cannot.
        const auth = this.auth.checkRequest(req,forceAuth);
        if (!auth.authenticated || /^Bearer /.test(String(req.headers.authorization??'')) && !auth.sessionId) return sendJson(res,403,{message:'请使用工作台管理员登录态修改项目根目录'});
        const body=await readJsonBody(req,16*1024);
        const nodeId=decodeURIComponent(nodeRootsMatch[1]);
        if (!this.nodeHub.isNodeOnline(nodeId)) return sendJson(res,503,{message:'执行节点尚未连接'});
        const result=await this.nodeHub.updateWorkspaceRoots(nodeId,body.allowedWorkspaceRoots as string[],body.allowWorkspaceBrowse===true)
          .catch(error=>{throw Object.assign(error,{statusCode:400});});
        return sendJson(res,200,result);
      }

      const bridgeInboxMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/bridge-inbox$/);
      if (bridgeInboxMatch && method === 'GET') {
        return sendJson(res, 200, {inboxes: this.bridgeInbox.list(decodeURIComponent(bridgeInboxMatch[1]))});
      }
      if (bridgeInboxMatch && method === 'PUT') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') return sendJson(res, 400, {message: '请指定是否启用原生回传'});
        try {
          const inbox = this.bridgeInbox.configure(decodeURIComponent(bridgeInboxMatch[1]), {
            memberId: String(body.memberId ?? ''), channelId: String(body.channelId ?? ''), enabled: body.enabled,
            since: typeof body.since === 'string' ? body.since : undefined
          });
          void this.bridgeInbox.tick().catch(() => {});
          return sendJson(res, 200, {inbox});
        } catch (error) { return sendJson(res, 400, {message: (error as Error).message}); }
      }
      const threadMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)$/);
      if (threadMatch && method === 'GET') {
        const threadId = decodeURIComponent(threadMatch[1]);
        const thread = this.threads.getThread(threadId);
        if (!thread) return sendJson(res, 404, { error: '对话不存在' });
        const messages = this.threads.listMessages(threadId);
        const artifact = thread.boundArtifactId
          ? this.artifacts.getArtifact(thread.boundArtifactId)
          : null;
        const versions = artifact ? this.artifacts.listVersions(artifact.id) : [];
        sendJson(res, 200, { thread, messages, artifact, versions });
        return;
      }
      if (threadMatch && method === 'PATCH') {
        const threadId = decodeURIComponent(threadMatch[1]);
        const body = await readJsonBody(req);
        if (body.interactionMode!==undefined&&!['default','plan'].includes(String(body.interactionMode)))return sendJson(res,400,{error:'无效的方案模式'});
        if (body.permissionMode !== undefined) {
          if (!isPermissionMode(body.permissionMode)) return sendJson(res, 400, { error: '无效的权限档位' });
          const thread = this.threads.getThread(threadId);
          const member = thread && this.db.getMember(thread.activeOwnerMemberId);
          if (member && !supportsMemberPermissionMode(member, body.permissionMode)) {
            return sendJson(res, 409, { error: '当前接入方式不支持所选权限档位' });
          }
        }
        const selectedThread = this.threads.getThread(threadId);
        if (!selectedThread) return sendJson(res,404,{message:'对话不存在'});
        const workspacePatch: {workspacePath?:string|null;workspaceNodeId?:string|null} = {};
        if (body.workspacePath !== undefined || body.workspaceNodeId !== undefined) {
          const workspace = this.db.workspaces.resolve(threadId);
          if ((body.workspaceNodeId ?? null)!==(workspace.effectiveNodeId??null)) return sendJson(res,400,{message:'请通过工作目录选择器绑定目标电脑的目录'});
          if (body.workspacePath !== null) {
            const listing=await this.workspaceAccess.directory(threadId,String(body.workspacePath??''));
            if (!await this.workspaceAccess.probe(this.db.getMember(selectedThread.activeOwnerMemberId)!,listing.path)) return sendJson(res,403,{message:'当前 Agent 无权访问此目录'});
            workspacePatch.workspacePath=listing.path;
          } else workspacePatch.workspacePath=null;
          workspacePatch.workspaceNodeId=workspace.effectiveNodeId;
        }
        const conversationPatch = {
          projectId: typeof body.projectId === 'string' && getProject(this.db, body.projectId) ? body.projectId : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          shortId: typeof body.shortId === 'string' ? body.shortId : undefined,
          status: body.status === 'active' || body.status === 'archived' ? body.status : undefined,
          pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
          permissionMode: isPermissionMode(body.permissionMode) ? body.permissionMode : undefined
          ,interactionMode: body.interactionMode === 'plan' || body.interactionMode === 'default' ? body.interactionMode : undefined
        } as const;
        const updated = this.threads.updateThread(threadId,{...conversationPatch,...workspacePatch});
        sendJson(res, 200, { thread: updated });
        return;
      }

      const abortMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/abort$/);
      if (abortMatch && method === 'POST') {
        const threadId = decodeURIComponent(abortMatch[1]);
        const out = await this.threads.abortActiveTurn(threadId);
        sendJson(res, 200, {
          ...out,
          messages: this.threads.listMessages(threadId)
        });
        return;
      }

      const continueMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/messages\/([^/]+)\/continue$/);
      if (continueMatch && method === 'POST') {
        const result = await this.threads.continueInterruptedTurn(decodeURIComponent(continueMatch[1]), decodeURIComponent(continueMatch[2]));
        sendJson(res, result.status === 'continued' ? 202 : 200, result);
        return;
      }

      const ownerMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/owner$/);
      if (ownerMatch && method === 'POST') {
        const threadId = decodeURIComponent(ownerMatch[1]);
        const body = await readJsonBody(req);
        const updated = this.threads.switchOwner(threadId, String(body.memberId || ''));
        sendJson(res, 200, { thread: updated, messages: this.threads.listMessages(threadId) });
        return;
      }

      const handoffPreviewMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/handoff-preview$/);
      if (handoffPreviewMatch && method === 'GET') {
        const threadId = decodeURIComponent(handoffPreviewMatch[1]);
        const memberId = url.searchParams.get('memberId') || undefined;
        const preview = this.threads.previewPendingHandoff(threadId, memberId);
        sendJson(res, 200, preview);
        return;
      }

      const msgMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/messages$/);
      if (msgMatch && method === 'POST') {
        const threadId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody(req);
        const requestKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim().slice(0,160) : '';
        body.body = hydrateMessageQuotes(this.db, this.space, threadId, body.body, body.messageReferences);
        const queuedRequest = requestKey && this.db.sqlite.prepare('SELECT id FROM v2_thread_queue WHERE thread_id=? AND client_request_id=?').get(threadId,requestKey);
        if (queuedRequest || !body.clarifyReply && this.threads.activeTurnMessage(threadId) &&
          (!requestKey || !this.threads.getRequestMessage(threadId,requestKey))) {
          const queueId = queuedRequest ? String(queuedRequest.id) : this.threads.queue.enqueue(threadId,{
            body:body.body,clientRequestId:requestKey,receiptMemberId:this.threads.getThread(threadId)?.activeOwnerMemberId,autoDeliver:true
          });
          return sendJson(res,202,{queueId,...this.threads.queue.snapshot(threadId)});
        }
        const rawClarify =
          body.clarifyReply && typeof body.clarifyReply === 'object'
            ? (body.clarifyReply as Record<string, unknown>)
            : null;
        const clarifyReply =
          rawClarify && typeof rawClarify.messageId === 'string' && rawClarify.messageId.trim()
            ? {
                messageId: rawClarify.messageId.trim(),
                summary: String(rawClarify.summary || '').trim()
              }
            : undefined;
        const execution = this.threads.sendUserMessage({
          threadId,
          body: String(body.body || ''),
          idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
          clarifyReply
        });
        // Browsers follow the running message over SSE. A durable acknowledgement keeps
        // long turns independent of proxy timeouts while other API clients can await the result.
        if (req.headers.prefer === 'respond-async' && typeof body.idempotencyKey === 'string') {
          const accepted = this.db.sqlite.prepare(
            `SELECT m.id FROM v2_thread_messages u JOIN v2_thread_messages m ON m.id = u.paired_message_id
             WHERE u.thread_id = ? AND u.client_request_id = ? AND m.turn_status = 'running'`
          ).get(threadId, body.idempotencyKey.trim());
          if (accepted) {
            void execution.catch(() => {}); // ThreadEngine records and emits the terminal outcome.
            res.setHeader('Preference-Applied', 'respond-async');
            sendJson(res, 202, { messageId: accepted.id });
            return;
          }
        }
        const out = await execution;
        const thread = this.threads.getThread(threadId)!;
        const artifact = thread.boundArtifactId
          ? this.artifacts.getArtifact(thread.boundArtifactId)
          : null;
        sendJson(res, 200, {
          ...out,
          messages: this.threads.listMessages(threadId),
          artifact,
          versions: artifact ? this.artifacts.listVersions(artifact.id) : []
        });
        return;
      }

      // Collaboration Space APIs (Documents, Files, Links, Folders, Workspace Browse, Tasks)
      const spaceMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space$/);
      if (spaceMatch && method === 'GET') {
        const threadId = decodeURIComponent(spaceMatch[1]);
        const thread = this.threads.getThread(threadId);
        if (!thread) return sendJson(res, 404, { error: '对话不存在' });
        const family = this.workmates.familyThreadIds(threadId);
        const space = this.space.listSpace(threadId);
        const tasks = family.flatMap(id => this.tasks.listTasks({ sourceThreadId: id }))
          .map((t) => {
            const latestRun = this.tasks.listRuns(t.id, true)[0] ?? null;
            const steps = latestRun ? this.tasks.listSteps(latestRun.id) : [];
            const executionThreadId = this.workmates.taskThreadId(t);
            const executionTitle = this.threads.getThread(executionThreadId)?.title;
            return { ...t, executionThreadId, executionTitle, latestRun, steps };
          });
        sendJson(res, 200, { ...space, tasks, workMateConflicts: this.workmates.workspaceConflicts(threadId) });
        return;
      }

      const spaceFoldersCreateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/folders$/);
      if (spaceFoldersCreateMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceFoldersCreateMatch[1]);
        const body = await readJsonBody(req);
        const folder = this.space.createFolder({
          threadId,
          title: String(body.title || ''),
          parentFolderId: typeof body.parentFolderId === 'string' ? body.parentFolderId : null
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, { folder });
        return;
      }

      const spaceFolderItemMatch = pathname.match(/^\/api\/v2\/space\/folders\/([^/]+)$/);
      if (spaceFolderItemMatch && method === 'PATCH') {
        const folderId = decodeURIComponent(spaceFolderItemMatch[1]);
        const body = await readJsonBody(req);
        const folder = this.space.renameFolder(folderId, String(body.title || ''));
        this.threads.emit({ type: 'thread.space_updated', threadId: folder.threadId });
        sendJson(res, 200, { folder });
        return;
      }
      if (spaceFolderItemMatch && method === 'DELETE') {
        const folderId = decodeURIComponent(spaceFolderItemMatch[1]);
        const resDel = this.space.deleteFolder(folderId);
        this.threads.emit({ type: 'thread.space_updated', threadId: resDel.threadId });
        sendJson(res, 200, { ok: true, ...resDel });
        return;
      }

      const spaceDocsCreateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/documents$/);
      if (spaceDocsCreateMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceDocsCreateMatch[1]);
        const body = await readJsonBody(req);
        const artifact = this.space.createDocument({
          threadId,
          title: String(body.title || '新建文档.md'),
          content: typeof body.content === 'string' ? body.content : undefined,
          folderId: typeof body.folderId === 'string' ? body.folderId : null
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, {
          artifact,
          versions: this.artifacts.listVersions(artifact.id)
        });
        return;
      }

      const spaceFilesUploadMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/files\/upload$/);
      if (spaceFilesUploadMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceFilesUploadMatch[1]);
        const contentType = String(req.headers['content-type'] || '');
        const rawBuf = await readRawBody(req, 104 * 1024 * 1024);
        let fileName = 'upload.bin';
        let mimeType: string | undefined;
        let folderId: string | null = null;
        let fileBuffer = rawBuf;

        if (contentType.toLowerCase().includes('multipart/form-data')) {
          const form = await new Response(new Uint8Array(rawBuf), {
            headers: { 'content-type': contentType }
          }).formData();
          const f = form.get('file');
          if (!f || typeof f === 'string') {
            return sendJson(res, 400, { error: 'missing_file', message: '请附带 file 文件字段' });
          }
          fileName = f.name || 'upload.bin';
          mimeType = f.type || undefined;
          fileBuffer = Buffer.from(await f.arrayBuffer());
          const fld = form.get('folderId');
          if (typeof fld === 'string' && fld.trim()) folderId = fld.trim();
        } else {
          fileName = decodeURIComponent(String(req.headers['x-file-name'] || url.searchParams.get('name') || 'upload.bin'));
          mimeType = contentType || undefined;
          folderId = url.searchParams.get('folderId') || null;
        }

        const file = this.space.saveFileBuffer({
          threadId,
          name: fileName,
          mimeType,
          buffer: fileBuffer,
          folderId
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, { file });
        return;
      }

      const spaceFilesCreateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/files$/);
      if (spaceFilesCreateMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceFilesCreateMatch[1]);
        const body = await readJsonBody(req, 24 * 1024 * 1024);
        const file = this.space.saveFile({
          threadId,
          name: String(body.name || 'file.bin'),
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
          dataBase64: String(body.dataBase64 || ''),
          folderId: typeof body.folderId === 'string' ? body.folderId : null
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, { file });
        return;
      }

      const spaceFileDownloadMatch = pathname.match(/^\/api\/v2\/space\/files\/([^/]+)$/);
      if (spaceFileDownloadMatch && method === 'GET') {
        const fileId = decodeURIComponent(spaceFileDownloadMatch[1]);
        const found = this.space.getFileWithPath(fileId);
        if (!found) return sendJson(res, 404, { error: '文件不存在' });
        const download = url.searchParams.get('download') === '1';
        sendFileWithRange(req, res, {
          absPath: found.absPath,
          sizeBytes: found.file.sizeBytes,
          name: found.file.name,
          mimeType: found.file.mimeType || 'application/octet-stream'
        }, download);
        return;
      }

      const chatImagesCreateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/chat-images$/);
      if (chatImagesCreateMatch && method === 'POST') {
        const threadId = decodeURIComponent(chatImagesCreateMatch[1]);
        const thread = this.threads.getThread(threadId);
        if (!thread) return sendJson(res, 404, { error: '对话不存在' });
        const ct = String(req.headers['content-type'] || '');
        let imgName = 'image.png';
        let imgMime: string | undefined;
        let imgBuf: Buffer;
        if (ct.includes('application/json')) {
          const body = await readJsonBody(req, 24 * 1024 * 1024);
          imgName = String(body.name || 'image.png');
          imgMime = typeof body.mimeType === 'string' ? body.mimeType : undefined;
          const b64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
          imgBuf = Buffer.from(b64, 'base64');
        } else {
          const rawBuf = await readRawBody(req, 24 * 1024 * 1024);
          if (ct.includes('multipart/form-data')) {
            const fakeReq = new Request('http://localhost/upload', {
              method: 'POST',
              headers: { 'content-type': ct },
              body: new Uint8Array(rawBuf)
            });
            const form = await fakeReq.formData();
            const f = form.get('file');
            if (!f || typeof f === 'string') {
              return sendJson(res, 400, { error: 'missing_file', message: '请附带 file 图片字段' });
            }
            imgName = f.name || 'image.png';
            imgMime = f.type || undefined;
            imgBuf = Buffer.from(await f.arrayBuffer());
          } else {
            imgName = decodeURIComponent(String(req.headers['x-file-name'] || url.searchParams.get('name') || 'image.png'));
            imgMime = ct || undefined;
            imgBuf = rawBuf;
          }
        }
        const saved = this.space.saveChatImageBuffer({
          threadId,
          name: imgName,
          mimeType: imgMime,
          buffer: imgBuf,
          uploaderId: 'owner'
        });
        sendJson(res, 201, {
          image: {
            id: saved.id,
            threadId: saved.threadId,
            name: saved.name,
            mimeType: saved.mimeType,
            sizeBytes: saved.sizeBytes,
            url: saved.url
          }
        });
        return;
      }

      const chatImageServeMatch = pathname.match(/^\/api\/v2\/chat-images\/([^/]+)$/);
      if (chatImageServeMatch && method === 'GET') {
        const imgId = decodeURIComponent(chatImageServeMatch[1]);
        const found = this.space.getChatImageWithPath(imgId);
        if (!found) return sendJson(res, 404, { error: '图片不存在' });
        const download = url.searchParams.get('download') === '1';
        const disp = download ? 'attachment' : 'inline';
        const encodedName = encodeURIComponent(found.image.name);
        res.writeHead(200, {
          'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
          'Content-Type': found.image.mimeType || 'image/png',
          'Content-Length': String(found.image.sizeBytes),
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `${disp}; filename*=UTF-8''${encodedName}`
        });
        fs.createReadStream(found.absPath).pipe(res);
        return;
      }

      const spaceImportImgMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/import-image$/);
      if (spaceImportImgMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceImportImgMatch[1]);
        const thread = this.threads.getThread(threadId);
        if (!thread) return sendJson(res, 404, { error: '对话不存在' });
        const body = await readJsonBody(req, 24 * 1024 * 1024);
        const src = String(body.src || body.url || '').trim();
        const preferredName = typeof body.name === 'string' ? body.name.trim() : '';
        const folderId = typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null;
        if (!src) return sendJson(res, 400, { error: 'missing_src', message: '缺少图片地址' });

        // 1. Already a Space file
        const spaceRef = src.match(/^\/api\/v2\/space\/files\/([^?#]+)/);
        if (spaceRef) {
          const existing = this.space.getFile(decodeURIComponent(spaceRef[1]));
          if (!existing) return sendJson(res, 404, { error: '文件不存在' });
          if (existing.threadId === threadId) {
            return sendJson(res, 200, { ok: true, alreadyInSpace: true, file: existing });
          }
          const foundOther = this.space.getFileWithPath(existing.id);
          if (!foundOther) return sendJson(res, 404, { error: '文件不存在' });
          const copied = this.space.saveFileBuffer({
            threadId,
            name: preferredName || foundOther.file.name,
            mimeType: foundOther.file.mimeType,
            buffer: fs.readFileSync(foundOther.absPath),
            folderId
          });
          this.threads.emit({ type: 'thread.space_updated', threadId });
          return sendJson(res, 201, { ok: true, file: copied });
        }

        // 2. Chat uploaded image
        const chatRef = src.match(/^\/api\/v2\/chat-images\/([^?#]+)/);
        if (chatRef) {
          const found = this.space.getChatImageWithPath(decodeURIComponent(chatRef[1]));
          if (!found) return sendJson(res, 404, { error: '图片不存在' });
          const saved = this.space.saveFileBuffer({
            threadId,
            name: preferredName || found.image.name,
            mimeType: found.image.mimeType,
            buffer: fs.readFileSync(found.absPath),
            folderId
          });
          this.threads.emit({ type: 'thread.space_updated', threadId });
          return sendJson(res, 201, { ok: true, file: saved });
        }

        // 3. Inline thread workspace file
        const wsRef = src.match(/^\/api\/v2\/threads\/([^/?#]+)\/workspace-file(?:\?(.*))?$/);
        if (wsRef) {
          const refThreadId = decodeURIComponent(wsRef[1]);
          const refPath = new URLSearchParams(wsRef[2] || '').get('path') || '';
          const fileSource = await this.readWorkspaceFileSource(refThreadId, refPath);
          if ('errorStatus' in fileSource) return sendJson(res, fileSource.errorStatus, { error: fileSource.error, message: fileSource.message });
          const buffer = fileSource.buffer ?? fs.readFileSync(fileSource.absPath!);
          const saved = this.space.saveFileBuffer({
            threadId,
            name: preferredName || fileSource.name,
            mimeType: fileSource.mimeType,
            buffer,
            folderId
          });
          this.threads.emit({ type: 'thread.space_updated', threadId });
          return sendJson(res, 201, { ok: true, file: saved });
        }

        // 4. Inline data:image/...;base64,...
        const dataUri = src.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (dataUri) {
          const mime = dataUri[1];
          const buf = Buffer.from(dataUri[2], 'base64');
          const ext = mimeToImageExt(mime);
          const finalName = ensureFileExt(preferredName || `image-${Date.now()}${ext}`, ext);
          const saved = this.space.saveFileBuffer({
            threadId,
            name: finalName,
            mimeType: mime,
            buffer: buf,
            folderId
          });
          this.threads.emit({ type: 'thread.space_updated', threadId });
          return sendJson(res, 201, { ok: true, file: saved });
        }

        // 4. External http(s) URL (SSRF-safe fetch)
        const fetched = await fetchSafeExternalMedia(src);
        const ext = mimeToImageExt(fetched.mimeType);
        const fallbackBase = deriveNameFromUrl(src) || `image-${Date.now()}${ext}`;
        const finalName = ensureFileExt(preferredName || fallbackBase, ext);
        const saved = this.space.saveFileBuffer({
          threadId,
          name: finalName,
          mimeType: fetched.mimeType,
          buffer: fetched.buffer,
          folderId
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, { ok: true, file: saved });
        return;
      }

      if (pathname === '/api/v2/media/download' && method === 'GET') {
        const targetUrl = String(url.searchParams.get('url') || '').trim();
        const preferredName = String(url.searchParams.get('name') || '').trim();
        if (!targetUrl) return sendJson(res, 400, { error: 'missing_url' });

        const spaceRef = targetUrl.match(/^\/api\/v2\/space\/files\/([^?#]+)/);
        if (spaceRef) {
          const found = this.space.getFileWithPath(decodeURIComponent(spaceRef[1]));
          if (!found) return sendJson(res, 404, { error: '文件不存在' });
          const dlName = encodeURIComponent(preferredName || found.file.name);
          res.writeHead(200, {
            'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
          'Content-Type': found.file.mimeType || 'application/octet-stream',
            'Content-Length': String(found.file.sizeBytes),
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `attachment; filename*=UTF-8''${dlName}`
          });
          fs.createReadStream(found.absPath).pipe(res);
          return;
        }

        const chatRef = targetUrl.match(/^\/api\/v2\/chat-images\/([^?#]+)/);
        if (chatRef) {
          const found = this.space.getChatImageWithPath(decodeURIComponent(chatRef[1]));
          if (!found) return sendJson(res, 404, { error: '图片不存在' });
          const dlName = encodeURIComponent(preferredName || found.image.name);
          res.writeHead(200, {
            'Content-Type': found.image.mimeType || 'image/png',
            'Content-Length': String(found.image.sizeBytes),
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `attachment; filename*=UTF-8''${dlName}`
          });
          fs.createReadStream(found.absPath).pipe(res);
          return;
        }

        const wsRef = targetUrl.match(/^\/api\/v2\/threads\/([^/?#]+)\/workspace-file(?:\?(.*))?$/);
        if (wsRef) {
          const refThreadId = decodeURIComponent(wsRef[1]);
          const refPath = new URLSearchParams(wsRef[2] || '').get('path') || '';
          const fileSource = await this.readWorkspaceFileSource(refThreadId, refPath);
          if ('errorStatus' in fileSource) return sendJson(res, fileSource.errorStatus, { error: fileSource.error, message: fileSource.message });
          sendFileWithRange(req, res, { ...fileSource, name: preferredName || fileSource.name }, true);
          return;
        }

        const fetched = await fetchSafeExternalMedia(targetUrl);
        const ext = mimeToImageExt(fetched.mimeType);
        const dlName = encodeURIComponent(ensureFileExt(preferredName || deriveNameFromUrl(targetUrl) || `image${ext}`, ext));
        res.writeHead(200, {
          'Content-Type': fetched.mimeType,
          'Content-Length': String(fetched.buffer.length),
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `attachment; filename*=UTF-8''${dlName}`
        });
        res.end(fetched.buffer);
        return;
      }

      const spaceLinksCreateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/links$/);
      if (spaceLinksCreateMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceLinksCreateMatch[1]);
        const body = await readJsonBody(req);
        const link = this.space.createLink({
          threadId,
          title: String(body.title || ''),
          url: String(body.url || ''),
          note: typeof body.note === 'string' ? body.note : '',
          folderId: typeof body.folderId === 'string' ? body.folderId : null
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, { link });
        return;
      }

      const spaceItemMutateMatch = pathname.match(/^\/api\/v2\/space\/items\/(document|file|link)\/([^/]+)$/);
      if (spaceItemMutateMatch && method === 'PATCH') {
        const kind = spaceItemMutateMatch[1] as SpaceItemKind;
        const id = decodeURIComponent(spaceItemMutateMatch[2]);
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (!['pin', 'unpin', 'move', 'rename', 'delete', 'restore'].includes(action)) {
          return sendJson(res, 400, { error: '无效操作类型' });
        }
        const out = this.space.mutateItem({
          kind,
          id,
          action: action as 'pin' | 'unpin' | 'move' | 'rename' | 'delete' | 'restore',
          title: typeof body.title === 'string' ? body.title : undefined,
          folderId:
            body.folderId === undefined
              ? undefined
              : body.folderId === null
                ? null
                : String(body.folderId)
        });
        this.threads.emit({ type: 'thread.space_updated', threadId: out.threadId });
        sendJson(res, 200, { ok: true, threadId: out.threadId });
        return;
      }
      if (spaceItemMutateMatch && method === 'DELETE') {
        const kind = spaceItemMutateMatch[1] as SpaceItemKind;
        const id = decodeURIComponent(spaceItemMutateMatch[2]);
        const out = this.space.purgeItem(kind, id);
        this.threads.emit({ type: 'thread.space_updated', threadId: out.threadId });
        sendJson(res, 200, { ok: true, threadId: out.threadId });
        return;
      }

      const spaceCtxMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/context$/);
      if (spaceCtxMatch && method === 'GET') {
        const threadId = decodeURIComponent(spaceCtxMatch[1]);
        const kind = url.searchParams.get('kind') as SpaceItemKind;
        const id = String(url.searchParams.get('id') || '');
        if (!['document', 'file', 'link'].includes(kind) || !id) {
          return sendJson(res, 400, { error: '参数不完整' });
        }
        const ctx = this.space.getMaterialContext(threadId, kind, id);
        sendJson(res, 200, ctx);
        return;
      }

      const spaceAssocCreateMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/space\/associations$/);
      if (spaceAssocCreateMatch && method === 'POST') {
        const threadId = decodeURIComponent(spaceAssocCreateMatch[1]);
        const body = await readJsonBody(req);
        const link = this.space.associateMaterialWithTask({
          threadId,
          kind: body.kind as SpaceItemKind,
          id: String(body.id || ''),
          taskId: String(body.taskId || ''),
          role: (body.role as MaterialTaskRole) || 'reference',
          resourceVersion:
            body.resourceVersion !== undefined ? Number(body.resourceVersion) : undefined
        });
        this.threads.emit({ type: 'thread.space_updated', threadId });
        sendJson(res, 201, { link });
        return;
      }

      const spaceAssocDelMatch = pathname.match(/^\/api\/v2\/space\/associations\/([^/]+)$/);
      if (spaceAssocDelMatch && method === 'DELETE') {
        const linkId = decodeURIComponent(spaceAssocDelMatch[1]);
        const out = this.space.unlinkMaterialFromTask(linkId);
        this.threads.emit({ type: 'thread.space_updated', threadId: out.threadId });
        sendJson(res, 200, { ok: true, threadId: out.threadId });
        return;
      }

      const workspaceFileMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/workspace-file$/);
      if (workspaceFileMatch && method === 'GET') {
        const threadId = decodeURIComponent(workspaceFileMatch[1]);
        const rawPath = url.searchParams.get('path') || '';
        const download = url.searchParams.get('download') === '1';
        const fileSource = await this.readWorkspaceFileSource(threadId, rawPath);
        if ('errorStatus' in fileSource) {
          return sendJson(res, fileSource.errorStatus, { error: fileSource.error, message: fileSource.message });
        }
        sendFileWithRange(req, res, fileSource, download);
        return;
      }

      const workspaceBrowseMatch = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/workspace-files$/);
      if (workspaceBrowseMatch && method === 'GET') {
        const threadId = decodeURIComponent(workspaceBrowseMatch[1]);
        const thread = this.threads.getThread(threadId);
        if (!thread) return sendJson(res, 404, { error: '对话不存在' });
        if (!thread.workspacePath) {
          sendJson(res, 200, { unconfigured: true, rootPath: null, subpath: '', entries: [] });
          return;
        }
        const subpath = url.searchParams.get('subpath') || '';
        const cleanSub = subpath.replace(/^[/\\]+/, '').replace(/\.\.(\/|\\|$)/g, '');
        const owner = this.db.getMember(thread.activeOwnerMemberId);
        const nodes = this.nodeHub.listNodes();
        const localNodeCandidate = thread.workspaceNodeId ? this.nodeHub.getNode(thread.workspaceNodeId) : null;

        if (localNodeCandidate) {
          if (!this.nodeHub.isNodeOnline(localNodeCandidate.id)) {
            sendJson(res, 400, {
              error: 'node_offline',
              message: `本地电脑节点「${localNodeCandidate.name}」当前离线，开机连网后即可跨设备浏览此目录`
            });
            return;
          }
          try {
            const joined = cleanSub
              ? `${thread.workspacePath.replace(/\/+$/, '')}/${cleanSub}`
              : thread.workspacePath;
            const proxied = await this.nodeHub.listNodeDirectory(localNodeCandidate.id, joined);
            const entries = (proxied.entries || []).map((e) => ({
              ...e,
              relPath: cleanSub ? `${cleanSub}/${e.name}` : e.name
            }));
            sendJson(res, 200, {
              unconfigured: false,
              rootPath: thread.workspacePath,
              subpath: cleanSub,
              nodeName: localNodeCandidate.name,
              entries
            });
          } catch (err) {
            sendJson(res, 400, { error: 'workspace_browse_failed', message: (err as Error).message });
          }
          return;
        }

        try {
          const listing = this.space.listWorkspaceFiles(thread.workspacePath, subpath);
          sendJson(res, 200, { unconfigured: false, ...listing });
        } catch (err) {
          sendJson(res, 400, { error: 'workspace_browse_failed', message: (err as Error).message });
        }
        return;
      }

      if (pathname === '/api/v2/tasks' && method === 'POST') {
        const body = await readJsonBody(req);
        const kind = body.kind === 'scheduled' ? 'scheduled' : 'once';
        const startImmediately = kind === 'once' || body.startImmediately === true;
        const created = this.tasks.createOrUpdateTask({
          taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
          sourceThreadId: String(body.sourceThreadId || ''),
          title: String(body.title || ''),
          kind,
          cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : null,
          intervalSeconds: typeof body.intervalSeconds === 'number' ? body.intervalSeconds : null,
          timezone: typeof body.timezone === 'string' ? body.timezone : 'Asia/Shanghai',
          misfirePolicy:
            body.misfirePolicy === 'skip_stale' || body.misfirePolicy === 'catch_up_once'
              ? body.misfirePolicy
              : undefined,
          leadMemberId: String(body.leadMemberId || ''),
          spec: body.spec as any,
          startImmediately
        });
        if (created.initialRun) {
          void this.tasks.driveRun(created.initialRun.id).catch(() => {});
        }
        sendJson(res, 201, created);
        return;
      }

      const taskDetailMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)$/);
      if (taskDetailMatch && method === 'DELETE') {
        const taskId = decodeURIComponent(taskDetailMatch[1]);
        const removed = await this.tasks.deleteTask(taskId);
        sendJson(res, 200, { ok: true, taskId, ...removed });
        return;
      }
      if (taskDetailMatch && method === 'GET') {
        const taskId = decodeURIComponent(taskDetailMatch[1]);
        const task = this.tasks.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: '任务不存在' });
        const runs = this.tasks.listRuns(taskId);
        const requestedRunId = url.searchParams.get('runId');
        const activeRun =
          (requestedRunId ? runs.find((r) => r.id === requestedRunId) : null) ?? runs[0] ?? null;
        const steps = activeRun
          ? this.tasks.listSteps(activeRun.id).map((s) => ({
              ...s,
              submissions: this.tasks.listSubmissions(s.id),
              reviews: this.tasks.listReviews(s.id)
            }))
          : [];
        const artifact = activeRun?.finalArtifactId
          ? this.artifacts.getArtifact(activeRun.finalArtifactId)
          : null;
        const versions = artifact ? this.artifacts.listVersions(artifact.id) : [];
        sendJson(res, 200, { task: { ...task, mainThreadId: this.workmates.mainThreadId(task.sourceThreadId), executionThreadId: this.workmates.taskThreadId(task) }, runs, activeRun, steps, artifact, versions });
        return;
      }

      const pauseMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/pause$/);
      if (pauseMatch && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.paused !== 'boolean') return sendJson(res, 400, { error: '需要指定暂停状态' });
        const task = this.tasks.setPaused(decodeURIComponent(pauseMatch[1]), body.paused);
        return sendJson(res, 200, { task });
      }
      const toggleMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/schedule$/);
      if (toggleMatch && method === 'POST') {
        const taskId = decodeURIComponent(toggleMatch[1]);
        const body = await readJsonBody(req);
        const task = this.scheduler.toggleTaskSchedule(taskId, Boolean(body.enabled));
        sendJson(res, 200, { task });
        return;
      }

      const runNowMatch = pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/run$/);
      if (runNowMatch && method === 'POST') {
        const taskId = decodeURIComponent(runNowMatch[1]);
        const { run, created } = this.tasks.requestManualRun(taskId, url.searchParams.get('retryFromRunId') || undefined);
        if (created) void this.tasks.driveRun(run.id).catch(() => {});
        sendJson(res, created ? 201 : 200, { run });
        return;
      }

      const cancelRunMatch = pathname.match(/^\/api\/v2\/runs\/([^/]+)\/cancel$/);
      if (cancelRunMatch && method === 'POST') {
        const runId = decodeURIComponent(cancelRunMatch[1]);
        const run = await this.tasks.cancelRun(runId);
        sendJson(res, 200, { run });
        return;
      }

      const inferenceRoute = pathname.match(/^\/api\/v2\/threads\/([^/]+)\/members\/([^/]+)\/inference$/);
      if (inferenceRoute && (method==='GET' || method==='PUT')) {
        const thread=this.threads.getThread(decodeURIComponent(inferenceRoute[1]));
        const member=this.db.getMember(decodeURIComponent(inferenceRoute[2]));
        if (!thread || !member) return sendJson(res,404,{error:'未找到对话或成员'});
        if (method==='PUT') {
          const body=await readJsonBody(req);
          const preference=await this.registry.savePreference(thread.id,member,String(body.model || ''),body.effort ? String(body.effort) : null);
          return sendJson(res,200,{preference});
        }
        const preference=this.registry.getPreference(thread.id,member.id);
        const catalog=url.searchParams.has('catalog') ? await this.registry.modelCatalog(member,url.searchParams.get('model') || preference?.model || undefined) : undefined;
        return sendJson(res,200,{preference,catalog});
      }

      const verifyRun = pathname.match(/^\/api\/v2\/runs\/([^/]+)\/verify$/);
      if (verifyRun && method === 'POST') {
        const body = await readJsonBody(req);
        const run = await this.tasks.resolveExternalCheck(decodeURIComponent(verifyRun[1]),String(body.stepId || ''),body.confirmedByUser===true);
        return sendJson(res,200,{run});
      }

      const waitingReplyMatch = pathname.match(/^\/api\/v2\/runs\/([^/]+)\/reply$/);
      if (waitingReplyMatch && method === 'POST') {
        const runId = decodeURIComponent(waitingReplyMatch[1]);
        const body = await readJsonBody(req);
        const run = await this.tasks.resumeWaitingRunWithUserReply({
          runId,
          userReply: String(body.reply || '')
        });
        sendJson(res, 200, { run });
        return;
      }

      const mateStepMatch = pathname.match(/^\/api\/v2\/runs\/([^/]+)\/mate-step$/);
      if (mateStepMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const runId = decodeURIComponent(mateStepMatch[1]);
        const run = this.tasks.getRun(runId);
        const task = run && this.tasks.getTask(run.taskId);
        if (!task) return sendJson(res, 404, { error: '任务不存在' });
        return sendJson(res, 202, this.tasks.queueMateStepUpdate(runId, String(body.stepId || ''), String(body.note || ''),
          typeof body.memberId === 'string' ? body.memberId : undefined));
      }

      const artMatch = pathname.match(/^\/api\/v2\/artifacts\/([^/]+)$/);
      if (artMatch && method === 'GET') {
        const artifactId = decodeURIComponent(artMatch[1]);
        const artifact = this.artifacts.getArtifact(artifactId);
        if (!artifact) return sendJson(res, 404, { error: '文稿不存在' });
        sendJson(res, 200, {
          artifact,
          versions: this.artifacts.listVersions(artifactId)
        });
        return;
      }
      if (artMatch && method === 'POST') {
        const artifactId = decodeURIComponent(artMatch[1]);
        const body = await readJsonBody(req);
        const current = this.artifacts.getArtifact(artifactId);
        if (!current) return sendJson(res, 404, { error: '文稿不存在' });
        const expectedBaseVersion =
          body.expectedBaseVersion !== undefined
            ? Number(body.expectedBaseVersion)
            : current.headVersion;
        const result = this.artifacts.writeArtifact({
          artifactId,
          expectedBaseVersion,
          title: typeof body.title === 'string' ? body.title : undefined,
          content: String(body.content ?? ''),
          writerKind: 'user',
          writerId: 'owner'
        });
        this.threads.emit({ type: 'thread.space_updated', threadId: result.artifact.sourceThreadId });
        sendJson(res, 200, {
          ...result,
          versions: this.artifacts.listVersions(artifactId)
        });
        return;
      }

      // Scoped Agent Sandbox Tool Endpoint (enforces 403 on unauthorized Worker calls!)
      if (pathname === '/api/v2/agent-tools/call' && method === 'POST') {
        const authHeader = req.headers.authorization || '';
        const token = authHeader.replace(/^Bearer\s+/i, '').trim();
        const claims = this.sandbox.verifyToken(token);
        const body = await readJsonBody(req);
        const result = await this.executeScopedAgentTool(
          claims,
          String(body.toolName || ''),
          (body.args as Record<string, unknown>) ?? {}
        );
        sendJson(res, 200, { result });
        return;
      }

      // Webhook Bot Callback Endpoint (single-use callbackToken, idempotent duplicate 200, forged 403)
      if (pathname === '/api/v2/webhooks/callback' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = this.registry.webhookDriver.receiveCallback({
          attemptId: String(body.attemptId || ''),
          callbackToken: String(body.callbackToken || ''),
          text: typeof body.text === 'string' ? body.text : undefined,
          error: typeof body.error === 'string' ? body.error : undefined
        });
        sendJson(res, out.httpStatus, out);
        return;
      }

      // Official Preset Mates routes (/api/v2/presets*)
      if (pathname === '/api/v2/presets/catalog' && method === 'GET') {
        return sendJson(res, 200, { catalog: this.presets.listManifests() });
      }
      if (pathname === '/api/v2/presets/quote-snapshot' && method === 'GET') {
        const kind = url.searchParams.get('kind') === 'preset_module' ? 'preset_module' : 'preset_card';
        const refId = String(url.searchParams.get('id') || '');
        const snapshot = this.presets.getQuotedRefSnapshot(kind, refId);
        if (!snapshot) return sendJson(res, 404, { message: '引用快照不存在' });
        return sendJson(res, 200, { snapshot });
      }
      if (pathname === '/api/v2/presets/probe' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = await this.presets.probeCapabilities({
          presetId: String(body.presetId || ''),
          config: (body.config as Record<string, unknown>) ?? undefined,
          projectId: typeof body.projectId === 'string' ? body.projectId : undefined
        });
        return sendJson(res, 200, {
          capabilities: out.capabilities,
          gaps: out.gaps,
          connectors: out.connectors.map(c => ({ ...c, tools: [...c.tools] }))
        });
      }
      if (pathname === '/api/v2/presets' && method === 'GET') {
        const scope = url.searchParams.get('scope') ?? undefined;
        const projectId = url.searchParams.get('projectId') ?? undefined;
        return sendJson(res, 200, { instances: this.presets.listInstances({ scope, projectId }) });
      }
      if (pathname === '/api/v2/presets' && method === 'POST') {
        const body = await readJsonBody(req);
        const instance = this.presets.enableInstance({
          presetId: String(body.presetId || ''),
          projectId: typeof body.projectId === 'string' ? body.projectId : null,
          title: typeof body.title === 'string' ? body.title : undefined,
          config: (body.config as Record<string, unknown>) ?? undefined
        });
        return sendJson(res, 201, { instance });
      }
      const presetActionMatch = pathname.match(/^\/api\/v2\/presets\/([^/]+)\/actions\/([^/]+)\/(execute|rollback)$/);
      if (presetActionMatch && method === 'POST') {
        const instanceId = decodeURIComponent(presetActionMatch[1]);
        const actionId = decodeURIComponent(presetActionMatch[2]);
        const op = presetActionMatch[3];
        if (op === 'execute') {
          const body = await readJsonBody(req).catch((): Record<string, any> => ({}));
          const resExec = await this.presets.executeAction(
            instanceId, actionId, typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined
          );
          return sendJson(res, 200, { ...resExec, dashboard: await this.presets.getDashboard(instanceId) });
        }
        const resRb = await this.presets.rollbackAction(instanceId, actionId);
        return sendJson(res, 200, { ...resRb, dashboard: await this.presets.getDashboard(instanceId) });
      }
      const presetCardIgnoreMatch = pathname.match(/^\/api\/v2\/presets\/([^/]+)\/cards\/([^/]+)\/ignore$/);
      if (presetCardIgnoreMatch && method === 'POST') {
        const instanceId = decodeURIComponent(presetCardIgnoreMatch[1]);
        const cardId = decodeURIComponent(presetCardIgnoreMatch[2]);
        this.presets.ignoreCard(instanceId, cardId);
        return sendJson(res, 200, { dashboard: await this.presets.getDashboard(instanceId) });
      }
      const presetRulesMatch = pathname.match(/^\/api\/v2\/presets\/([^/]+)\/rules(?:\/([^/]+))?$/);
      if (presetRulesMatch && method === 'POST' && !presetRulesMatch[2]) {
        const instanceId = decodeURIComponent(presetRulesMatch[1]);
        const body = await readJsonBody(req);
        const rule = this.presets.createAutoRule(instanceId, {
          connectorId: String(body.connectorId || ''),
          actionType: String(body.actionType || ''),
          ruleKey: String(body.ruleKey || ''),
          label: String(body.label || body.actionType || '自动规则')
        });
        return sendJson(res, 201, { rule });
      }
      if (presetRulesMatch && presetRulesMatch[2] && method === 'PATCH') {
        const instanceId = decodeURIComponent(presetRulesMatch[1]);
        const ruleId = decodeURIComponent(presetRulesMatch[2]);
        const body = await readJsonBody(req);
        return sendJson(res, 200, { autoRules: this.presets.toggleAutoRule(instanceId, ruleId, Boolean(body.enabled)) });
      }
      const presetScanMatch = pathname.match(/^\/api\/v2\/presets\/([^/]+)\/scan$/);
      if (presetScanMatch && method === 'POST') {
        const instanceId = decodeURIComponent(presetScanMatch[1]);
        const result = await this.presets.scanNow(instanceId, 'manual');
        return sendJson(res, 200, { result, dashboard: await this.presets.getDashboard(instanceId) });
      }
      const presetIdMatch = pathname.match(/^\/api\/v2\/presets\/([^/]+?)(?:\/(dashboard))?$/);
      if (presetIdMatch && method === 'GET') {
        const instanceId = decodeURIComponent(presetIdMatch[1]);
        return sendJson(res, 200, { dashboard: await this.presets.getDashboard(instanceId) });
      }
      if (presetIdMatch && !presetIdMatch[2] && method === 'PATCH') {
        const instanceId = decodeURIComponent(presetIdMatch[1]);
        const body = await readJsonBody(req);
        const instance = this.presets.updateInstanceConfig(instanceId, {
          status: typeof body.status === 'string' ? body.status as any : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          config: (body.config as Record<string, unknown>) ?? undefined
        });
        return sendJson(res, 200, { instance });
      }

      // Reconcile endpoint
      if (pathname === '/api/v2/reconcile' && method === 'POST') {
        const attempts = await this.registry.reconcileInFlightAttempts({ waitTimeoutMs: 5000 });
        const messages = this.threads.syncReconciledThreadTurns();
        const runs = await this.tasks.reconcileInFlightTaskRuns();
        sendJson(res, 200, { attempts, messages, runs });
        return;
      }

      // Serve built static web assets if available
      if (this.staticWebDir && method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const candidate = path.resolve(this.staticWebDir, rel);
        if (candidate.startsWith(path.resolve(this.staticWebDir)) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const fingerprinted = /^assets\/[\w.-]+-[\w-]{8}\.(?:js|css|png|jpe?g|svg|webp|gif|woff2?)$/.test(rel);
          res.writeHead(200, {
            'Content-Type': contentTypeFor(candidate),
            'Cache-Control': fingerprinted ? 'public, max-age=31536000, immutable' : 'no-cache'
          });
          fs.createReadStream(candidate).pipe(res);
          return;
        }
        const indexHtml = path.join(this.staticWebDir, 'index.html');
        if (fs.existsSync(indexHtml)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          fs.createReadStream(indexHtml).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof SandboxForbiddenError) {
        sendJson(res, 403, { error: err.code, message: err.message });
        return;
      }
      const status = typeof (err as any)?.statusCode === 'number' ? (err as any).statusCode : 500;
      const persistedUserMessageId =
        typeof (err as any)?.persistedUserMessageId === 'string'
          ? (err as any).persistedUserMessageId
          : null;
      sendJson(res, status, {
        error: status === 403 ? 'forbidden' : 'request_failed',
        message: (err as Error).message || '请求处理失败',
        ...(persistedUserMessageId ? { persistedUserMessageId } : {})
      });
    } finally { if (countedControl) this.activeControls--; }
  }

  private getWorkbenchName(): string {
    const configured = this.db.getSetting<string>('workbench.name', '');
    return String(configured || process.env.DUOLAWORK_WORKBENCH_NAME || '').trim().slice(0, 70) || 'DuolaWork';
  }

  private buildMobilePairQrPayload(
    rawServer: string,
    code: string,
    rawLan?: string
  ): { pairUrl: string; qr: { fullSize: number; pathData: string } | null; originError: string } {
    try {
      if (!rawServer || !rawServer.trim()) {
        return {
          pairUrl: '',
          qr: null,
          originError: '未检测到可从手机访问的地址。请确保电脑与手机连在同一个 Wi-Fi，或在下方填入外网中继域名。'
        };
      }
      const normalized = normalizeWorkbenchAddress(rawServer);
      const host = new URL(normalized).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
        return {
          pairUrl: '',
          qr: null,
          originError: '当前是本机回环地址，手机无法直连 127.0.0.1，请填写手机可访问的公网域名或局域网 IP。'
        };
      }
      const workbenchName = this.getWorkbenchName();
      const pairUrl = buildMobilePairUrl({
        server: normalized,
        code,
        name: workbenchName !== 'DuolaWork' ? workbenchName : undefined,
        lan: rawLan
      });
      return {
        pairUrl,
        qr: buildQrPathData(pairUrl, 4),
        originError: ''
      };
    } catch (err) {
      return {
        pairUrl: '',
        qr: null,
        originError: (err as Error).message || '工作台地址格式无效'
      };
    }
  }

  private async readWorkspaceFileSource(
    threadId: string,
    rawPath: string
  ): Promise<
    | { absPath?: string; buffer?: Buffer; sizeBytes: number; name: string; mimeType: string }
    | { errorStatus: number; error: string; message: string }
  > {
    const thread = this.threads.getThread(threadId);
    if (!thread) return { errorStatus: 404, error: 'thread_not_found', message: '对话不存在' };
    const cleanPath = cleanWorkspaceFileQuery(rawPath);
    if (!cleanPath) return { errorStatus: 400, error: 'missing_path', message: '缺少文件路径' };
    const resolved = this.db.workspaces.resolve(threadId);
    if (!resolved.effectivePath) return { errorStatus: 404, error: 'workspace_unbound', message: '此会话尚未绑定工作目录' };
    if (resolved.effectiveHostKey === 'local') {
      let canonicalRoot: string;
      let canonicalTarget: string;
      try {
        canonicalRoot = fs.realpathSync(resolved.effectivePath);
      } catch {
        return { errorStatus: 404, error: 'root_unavailable', message: '绑定工作目录不存在' };
      }
      const resolveCandidate = (p: string) => (path.isAbsolute(p) ? p : path.resolve(canonicalRoot, p));
      try {
        canonicalTarget = fs.realpathSync(resolveCandidate(cleanPath));
      } catch {
        let decoded = '';
        if (cleanPath.includes('%')) {
          try { decoded = decodeURIComponent(cleanPath); } catch { decoded = ''; }
        }
        if (!decoded) return { errorStatus: 404, error: 'file_not_found', message: '文件不存在' };
        try {
          canonicalTarget = fs.realpathSync(resolveCandidate(decoded));
        } catch {
          return { errorStatus: 404, error: 'file_not_found', message: '文件不存在' };
        }
      }
      if (!isPathWithinRoot(canonicalRoot, canonicalTarget)) {
        return { errorStatus: 403, error: 'forbidden_path', message: '文件超出当前会话工作目录' };
      }
      const stat = fs.statSync(canonicalTarget);
      if (!stat.isFile()) return { errorStatus: 400, error: 'not_a_file', message: '目标路径不是文件' };
      return {
        absPath: canonicalTarget,
        sizeBytes: stat.size,
        name: path.basename(canonicalTarget),
        mimeType: guessMimeByExt(canonicalTarget)
      };
    }
    const hostKey = resolved.effectiveHostKey!;
    if (!this.nodeHub.isNodeOnline(hostKey)) {
      return { errorStatus: 503, error: 'node_offline', message: '远端执行节点当前离线，无法读取文件' };
    }
    try {
      const remote = await this.nodeHub.readWorkspaceFile(hostKey, thread.activeOwnerMemberId, resolved.effectivePath, cleanPath);
      const buffer = Buffer.from(remote.dataBase64, 'base64');
      return {
        buffer,
        sizeBytes: buffer.length,
        name: remote.name || path.basename(cleanPath),
        mimeType: guessMimeByExt(remote.name || cleanPath)
      };
    } catch (err) {
      const msg = (err as Error).message || '无法读取工作区文件';
      const status = /超出/.test(msg) ? 403 : /不存在|ENOENT/i.test(msg) ? 404 : 400;
      return { errorStatus: status, error: 'workspace_file_error', message: msg };
    }
  }
}

function loadBuildInfoFromDisk(staticWebDir: string | null): BuildInfoMeta {
  const candidates: string[] = [];
  if (staticWebDir) {
    candidates.push(path.resolve(staticWebDir, '../build-info.json'));
  }
  candidates.push(path.resolve(process.cwd(), 'dist/build-info.json'));
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BuildInfoMeta>;
        if (parsed.id) {
          return {
            id: String(parsed.id),
            version: String(parsed.version || '2.0.0'),
            builtAt: parsed.builtAt ? String(parsed.builtAt) : undefined,
            commit: parsed.commit ? String(parsed.commit) : undefined,
            serverSha256: parsed.serverSha256 ? String(parsed.serverSha256) : undefined
          };
        }
      }
    } catch {
      // ignore unreadable build-info
    }
  }
  return { id: 'dev', version: '3.0.0' };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function reqOriginOrHost(req: http.IncomingMessage): string {
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (/^https?:\/\//i.test(rawOrigin)) return rawOrigin;
  const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto =
    rawProto === 'https' || rawProto === 'http'
      ? rawProto
      : (req.socket as any)?.encrypted
        ? 'https'
        : 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

async function readRawBody(
  req: http.IncomingMessage,
  maxBytes = 52 * 1024 * 1024
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 4 * 1024 * 1024
): Promise<Record<string, any>> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) return {};
  return JSON.parse(raw.toString('utf8')) as Record<string, any>;
}

function cleanWorkspaceFileQuery(raw: string): string {
  let v = String(raw || '').trim();
  if (/^file:\/\//i.test(v)) {
    try {
      v = decodeURIComponent(new URL(v).pathname);
    } catch {
      v = v.replace(/^file:\/\//i, '');
    }
    if (/^\/[A-Za-z]:/.test(v)) v = v.slice(1);
  }
  return v.replace(/(?:#L\d+(?:[-,]L?\d+)?|#.*|:\d+(?::\d+)?)$/i, '').trim();
}

function sendFileWithRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  source: { absPath?: string; buffer?: Buffer; sizeBytes: number; name: string; mimeType: string },
  download: boolean
): void {
  const disp = download ? 'attachment' : 'inline';
  const encodedName = encodeURIComponent(source.name);
  const headers: Record<string, string> = {
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; media-src 'self' blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    'Content-Type': source.mimeType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${disp}; filename*=UTF-8''${encodedName}`
  };
  const rangeHeader = String(req.headers.range || '').trim();
  if (rangeHeader) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
    if (!match || (!match[1] && !match[2]) || source.sizeBytes === 0) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${source.sizeBytes}` });
      res.end();
      return;
    }
    let start: number;
    let end: number;
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${source.sizeBytes}` });
        res.end();
        return;
      }
      start = Math.max(0, source.sizeBytes - suffix);
      end = source.sizeBytes - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(source.sizeBytes - 1, Number(match[2])) : source.sizeBytes - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= source.sizeBytes || end < start) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${source.sizeBytes}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${source.sizeBytes}`,
      'Content-Length': String(end - start + 1)
    });
    if (source.buffer) res.end(source.buffer.subarray(start, end + 1));
    else fs.createReadStream(source.absPath!, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': String(source.sizeBytes) });
  if (source.buffer) res.end(source.buffer);
  else fs.createReadStream(source.absPath!).pipe(res);
}

function contentTypeFor(filePath: string): string {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.ico')) return 'image/x-icon';
  if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg')) return 'image/jpeg';
  if (filePath.endsWith('.webp')) return 'image/webp';
  if (filePath.endsWith('.woff2')) return 'font/woff2';
  if (filePath.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

// Permit globally routed media hosts. Check every DNS answer and pin the chosen one for each hop.
const excludedMediaHosts = new net.BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) excludedMediaHosts.addSubnet(base, prefix, 'ipv4');
for (const [base, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
] as const) excludedMediaHosts.addSubnet(base, prefix, 'ipv6');

function publicMediaAddress(address: string): boolean {
  if (net.isIPv4(address)) return !excludedMediaHosts.check(address, 'ipv4');
  return net.isIPv6(address) && /^[23]/.test(address) && !excludedMediaHosts.check(address, 'ipv6');
}

async function fetchSafeExternalMedia(rawUrl: string): Promise<{ buffer: Buffer; mimeType: string }> {
  const signal = AbortSignal.timeout(15000);
  const max = 20 * 1024 * 1024;
  let url = new URL(rawUrl);
  for (let hop = 0; hop <= 5; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('无效的图片地址');
    const host = url.hostname.replace(/^\\[|\\]$/g, '');
    const addresses = net.isIP(host) ? [{ address:host, family:net.isIP(host) }] : await dns.lookup(host, { all:true });
    if (!addresses.length || !addresses.every(item => publicMediaAddress(item.address))) throw new Error('图片需要公开的网络地址');
    const first = addresses[0];
    const response = await new Promise<http.IncomingMessage>((resolve,reject) => {
      (url.protocol === 'https:' ? https : http).get(url, {
        signal, agent:false, family:first.family,
        lookup: (_host, _options, cb) => cb(null, first.address, first.family),
        headers: { 'User-Agent':'DuolaWork/2.0' }
      }, resolve).on('error',reject);
    });
    try {
      const status = response.statusCode ?? 0;
      if ([301,302,303,307,308].includes(status) && response.headers.location) {
        url = new URL(response.headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300) throw new Error('远端图片拉取失败 (HTTP ' + status + ')');
      if (Number(response.headers['content-length']) > max) throw new Error('远端图片超过 20 MiB 限制');
      const chunks: Buffer[] = [];
      let size=0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > max) throw new Error('远端图片超过 20 MiB 限制');
        chunks.push(chunk);
      }
      if (!size) throw new Error('远端图片为空');
      return {buffer:Buffer.concat(chunks,size), mimeType:(response.headers['content-type'] || 'image/png').split(';')[0].trim().toLowerCase()};
    } finally { response.destroy(); }
  }
  throw new Error('图片地址重定向过多');
}

function mimeToImageExt(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('svg')) return '.svg';
  if (m.includes('bmp')) return '.bmp';
  if (m.includes('avif')) return '.avif';
  return '.png';
}

function deriveNameFromUrl(rawUrl: string): string {
  try {
    const p = new URL(rawUrl).pathname;
    const base = path.basename(p).trim();
    if (base && base !== '/' && base.length <= 100) {
      return decodeURIComponent(base);
    }
  } catch {
    // ignore
  }
  return '';
}

function ensureFileExt(name: string, ext: string): string {
  const clean = name.trim() || `image${ext}`;
  return path.extname(clean) ? clean : `${clean}${ext}`;
}
import { getProject, listProjects, ensureWorkspaceProject, updateProject, deleteProject } from './projects.js';
