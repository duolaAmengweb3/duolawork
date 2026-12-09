import {workspaceGuidance} from '../workspace-guidance.js';
import {THREAD_READ_NAMES} from '../thread-tools.js';
import { runWithChatImages, type ChatImageDelivery } from './chat-image-delivery.js';
import { ScopedTurnMcp } from './scoped-turn-mcp.js';
import { createHash, randomUUID } from 'node:crypto';
import type { DuolaWorkDatabase } from '../db.js';
import {
  agySshQuotaArgs,
  isCodexQuotaSupported,
  isMemberQuotaSupported,
  isExcludedClaudeVps,
  memberExecutionNodeId,
  type DispatchAttemptRecord,
  type DriverKind,
  type MemberRecord,
  type MemberQuotaSnapshot,
  type ModelCatalog,
  type ModelPreference,
  ThreeTierUsage
} from '../../shared/types.js';
import { AcpStdioDriver } from './acp-driver.js';
import { agyProfileArgs } from './agy-quota.js';
import { quotaSnapshot } from './member-quota.js';
import { ClaudeCliDriver } from './claude-cli-driver.js';
import { CodexAppServerDriver } from './codex-driver.js';
import { MockDriver } from './mock-driver.js';
import { RemoteBridgeDriver } from './remote-bridge-driver.js';
import { RemoteNodeDriver } from './remote-node-driver.js';
import {
  emptyUnobservableUsage,
  EMPTY_TURN_REPLY,
  requireTurnReply,
  turnReceiptMeta,
  redactSecrets,
  type AgentDriver,
  type DynamicToolDefinition,
  type EnsuredSession,
  type ReconcileResult,
  type McpHttpServerConfig,
  type TurnDispatchInput,
  type TurnExecutionResult,
  type TurnStreamEvent
} from './types.js';
import { WebhookBotDriver } from './webhook-bot-driver.js';
import { TurnSecretFiles } from './turn-secrets.js';

// Interactive chat gets a renewable inactivity window. Explicit task deadlines stay absolute.
export const CHAT_IDLE_MS = 15 * 60_000;
export const CHAT_MAX_MS = 2 * 60 * 60_000;

interface SlotWaiter {
  background?: boolean;
  attemptId: string;
  grant: () => void;
  reject: (err: Error) => void;
}

/**
 * Central Driver Registry & Durable Attempt Ledger:
 * - Enforces per-member `maxConcurrentRuns` (including `maxConcurrentRuns = 1` serialization for fixed-window Bots!).
 * - Supports explicit slot release on timeout (`releaseMemberSlot`) so a hung/timed-out Run #1 IMMEDIATELY frees
 *   the member to execute Run #2, while marking any late arrival from Run #1 as `late_ignored`!
 * - Persists every dispatch attempt BEFORE invoking the underlying driver and supports crash/disconnect `reconcileInFlightAttempts`.
 */
export class DriverRegistry {
  private readonly turnDirectories = new Map<string, string>();
  public localTurnDirectory(attemptId: string) { return this.turnDirectories.get(attemptId); }

  public hasQueuedMemberSlotForRun(runId: string) {
    for (const queue of this.waitQueues.values()) {
      if (queue.some(waiter => this.getAttempt(waiter.attemptId)?.runId === runId)) return true;
    }
    return false;
  }

  private readonly drivers = new Map<DriverKind, AgentDriver>();
  public readonly webhookDriver: WebhookBotDriver;
  public readonly mockDriver: MockDriver;
  public readonly remoteNodeDriver: RemoteNodeDriver;

  private readonly activeSlots = new Map<string, Set<string>>();
  private readonly waitQueues = new Map<string, SlotWaiter[]>();
  private readonly liveDispatches = new Set<string>();
  private readonly activeAttemptCancels = new Map<string, (reason: string) => void>();
  private readonly turnMcp = new ScopedTurnMcp();
  public onLateThreadReceipt?: () => void;
  public onQuota?: (quota: MemberQuotaSnapshot) => void;

  constructor(private readonly db: DuolaWorkDatabase) {
    this.webhookDriver = new WebhookBotDriver(db);
    this.mockDriver = new MockDriver();
    this.remoteNodeDriver = new RemoteNodeDriver();
    this.register(new CodexAppServerDriver());
    this.register(new AcpStdioDriver());
    this.register(new ClaudeCliDriver());
    this.register(this.remoteNodeDriver);
    this.register(new RemoteBridgeDriver());
    this.register(this.webhookDriver);
    this.register(this.mockDriver);
  }

  public register(driver: AgentDriver): void {
    this.drivers.set(driver.kind, driver);
  }

  public getDriver(kind: DriverKind): AgentDriver {
    const d = this.drivers.get(kind);
    if (!d) throw new Error(`未注册驱动类型: ${kind}`);
    return d;
  }

  private readonly catalogs = new Map<string, { expires: number; catalog: ModelCatalog }>();
  private readonly quotas = new Map<string, { key: string; expires: number; quota: MemberQuotaSnapshot }>();
  private readonly quotaRequests = new Map<string, { key: string; cacheable: boolean; promise: Promise<MemberQuotaSnapshot> }>();

  public async memberQuota(member: MemberRecord, opts?: { force?: boolean }): Promise<MemberQuotaSnapshot | null> {
    if (!isMemberQuotaSupported(member)) return null;
    const provider = isCodexQuotaSupported(member) ? 'codex' : 'antigravity';
    if (member.driverKind === 'remote-node' && !this.remoteNodeDriver.isQuotaNodeOnline(member)) {
      this.invalidateMemberQuota(member.id);
      return quotaSnapshot(member.id, 'unavailable', 'node_offline', provider);
    }
    const key = JSON.stringify([provider, member.driverKind, member.nodeId ?? member.config.nodeId, member.config.command,
      provider === 'antigravity' ? agySshQuotaArgs(member) ?? agyProfileArgs(member.config.args) : null]);
    const pending = this.quotaRequests.get(member.id);
    if (pending?.key === key) return pending.promise;
    const cached = this.quotas.get(member.id);
    if (!opts?.force && cached?.key === key && cached.expires > Date.now()) return cached.quota;

    const request = {
      key, cacheable: true,
      promise: Promise.resolve().then(async () => {
        const driver = this.getDriver(member.driverKind);
        return await driver.getQuota?.(member) ?? quotaSnapshot(member.id, 'unsupported', undefined, provider);
      }).catch(() => quotaSnapshot(member.id, 'unavailable', undefined, provider)).then((quota) => {
        if (this.quotaRequests.get(member.id) === request) {
          this.quotaRequests.delete(member.id);
          if (request.cacheable && quota.status !== 'unavailable') {
            this.quotas.set(member.id, { key, expires: Date.now() + 180_000, quota });
            if (this.db.sqlite.isOpen) this.onQuota?.(quota);
          }
        }
        return quota;
      })
    };
    this.quotaRequests.set(member.id, request);
    return request.promise;
  }

  public invalidateMemberQuota(memberId: string) {
    this.quotas.delete(memberId);
    const pending = this.quotaRequests.get(memberId);
    if (pending) pending.cacheable = false;
  }

  public async modelCatalog(member: MemberRecord, selectedModel?: string) {
    if (isExcludedClaudeVps(member)) throw new Error('此成员未开放模型设置');
    const key = JSON.stringify([member.id, member.nodeId, member.driverKind, selectedModel]);
    const cached = this.catalogs.get(key);
    if (cached && cached.expires > Date.now()) return cached.catalog;
    const driver = this.getDriver(member.driverKind);
    const catalog = (await driver.listModels?.(member, selectedModel)) ?? { models: [] };
    for (const [k, entry] of this.catalogs) if (entry.expires <= Date.now()) this.catalogs.delete(k);
    this.catalogs.set(key, { expires: Date.now() + 300000, catalog });
    return catalog;
  }

  public getPreference(threadId: string, memberId: string) {
    return this.db.getSetting<ModelPreference | null>('inference:' + JSON.stringify([threadId, memberId]), null);
  }

  public async savePreference(threadId: string, member: MemberRecord, model: string, effort: string | null) {
    const catalog = await this.modelCatalog(member, model);
    const selected = catalog.models.find((m) => m.id === model);
    if (!selected || (effort && !selected.efforts.includes(effort)))
      throw Object.assign(new Error('执行端不支持所选模型或推理强度'), { statusCode: 400 });
    const pref = { model, effort: effort || selected.defaultEffort || null };
    this.db.setSetting('inference:' + JSON.stringify([threadId, member.id]), pref);
    return pref;
  }

  private async acquireSlot(member: MemberRecord, attemptId: string, onEvent?: (ev: TurnStreamEvent) => void, background = false): Promise<void> {
    const maxSlots = Math.max(1, member.capabilities.maxConcurrentRuns || 1);
    let set = this.activeSlots.get(member.id);
    if (!set) {
      set = new Set();
      this.activeSlots.set(member.id, set);
    }
    if (set.size < maxSlots) {
      set.add(attemptId);
      return;
    }
    onEvent?.({ kind: 'activity', phase: 'queued' });
    await new Promise<void>((resolve, reject) => {
      const q = this.waitQueues.get(member.id) ?? [];
      const waiter = { attemptId, grant: resolve, reject, background };
      const firstBackground = background ? -1 : q.findIndex(item => item.background);
      if (firstBackground < 0) q.push(waiter); else q.splice(firstBackground, 0, waiter);
      this.waitQueues.set(member.id, q);
    });
    onEvent?.({ kind: 'activity', phase: 'processing' });
  }

  private abortQueuedWaiter(memberId: string, attemptId: string, reason: string): boolean {
    const q = this.waitQueues.get(memberId);
    if (!q || q.length === 0) return false;
    let removed = false;
    for (let i = q.length - 1; i >= 0; i--) {
      if (q[i].attemptId === attemptId) {
        const [waiter] = q.splice(i, 1);
        removed = true;
        waiter.reject(new Error(reason));
      }
    }
    return removed;
  }

  /**
   * Releases the member's concurrency slot (called on normal completion OR immediately on step timeout/cancel!).
   * Strictly removes queued waiters first and only wakes the next waiter when `attemptId` actually held an active slot
   * and capacity is below `maxConcurrentRuns`.
   */
  public releaseMemberSlot(memberId: string, attemptId: string): void {
    try {
      this.db.sqlite
        .prepare(`UPDATE v2_dispatch_attempts SET slot_held = 0 WHERE id = ?`)
        .run(attemptId);
    } catch {
      // Ignore if DB was already closed during shutdown.
    }

    // If this attempt was still waiting in queue rather than holding an active slot, remove & reject it without touching active slots!
    this.abortQueuedWaiter(memberId, attemptId, 'ATTEMPT_CANCELED');

    const set = this.activeSlots.get(memberId);
    const wasHoldingSlot = Boolean(set && set.delete(attemptId));
    if (!wasHoldingSlot) {
      return;
    }

    const member = this.db.getMember(memberId);
    const maxSlots = Math.max(1, member?.capabilities.maxConcurrentRuns || 1);
    const q = this.waitQueues.get(memberId);
    while (q && q.length > 0 && set!.size < maxSlots) {
      const next = q.shift()!;
      set!.add(next.attemptId);
      next.grant();
    }
  }

  /**
   * Immediately settles an in-flight `dispatchTurn` race when a run/turn is manually canceled or shutting down,
   * so timers and concurrency slots never linger until full stepTimeoutMs.
   */
  public cancelDispatchedAttempt(attemptId: string, reason = 'ATTEMPT_CANCELED'): void {
    const cancel = this.activeAttemptCancels.get(attemptId);
    if (cancel) {
      this.activeAttemptCancels.delete(attemptId);
      cancel(reason);
    }
  }

  public cancelAllActiveAttempts(reason = 'SHUTDOWN'): void {
    const entries = [...this.activeAttemptCancels.entries()];
    this.activeAttemptCancels.clear();
    for (const [, cancel] of entries) {
      cancel(reason);
    }
  }

  public async close(): Promise<void> {
    this.turnMcp.close();
    await Promise.allSettled([...this.drivers.values()].map(driver => driver.close?.()));
  }

  public recoverLateThreadReply(attempt: DispatchAttemptRecord, receipt: {
    text?: string; nativeSessionId?: string | null; nativeTurnId?: string | null;
    nativeTurns?: number;
    bridgeMeta?: TurnExecutionResult['bridgeMeta'];
    completionState?: TurnExecutionResult['completionState'];
    publishedFiles?: TurnExecutionResult['publishedFiles'];
    providerUsage?: TurnExecutionResult['providerUsage'];
  }): boolean {
    if (attempt.targetKind !== 'thread_message' || !receipt.text?.trim() || this.hasTurnSecret(attempt.id)) return false;
    const usage = { ...attempt.usage, nativeTurns: receipt.nativeTurns ?? 1,
      providerUsage: receipt.providerUsage ?? attempt.usage.providerUsage };
    const saved = this.db.sqlite.prepare(
      `UPDATE v2_dispatch_attempts SET status='succeeded', response_text=?, usage_json=?, bridge_meta_json=?, error_message=NULL,
         native_session_id=COALESCE(?,native_session_id), native_turn_id=COALESCE(?,native_turn_id), settled_at=?
       WHERE id=? AND status IN ('failed','timed_out','late_ignored') AND EXISTS (
         SELECT 1 FROM v2_thread_messages m WHERE m.id=v2_dispatch_attempts.target_id
           AND m.attempt_id=v2_dispatch_attempts.id AND m.turn_status IN ('failed','running'))`
    ).run(receipt.text, JSON.stringify(usage), JSON.stringify(turnReceiptMeta(attempt.bridgeMeta,receipt)), receipt.nativeSessionId ?? null, receipt.nativeTurnId ?? null,
      new Date().toISOString(), attempt.id);
    if (saved.changes) this.onLateThreadReceipt?.();
    return Boolean(saved.changes);
  }

  public getAttempt(id: string): DispatchAttemptRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM v2_dispatch_attempts WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapAttemptRow(row) : null;
  }

  public getAttemptByIdempotencyKey(key: string): DispatchAttemptRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM v2_dispatch_attempts WHERE idempotency_key = ?`)
      .get(key) as Record<string, unknown> | undefined;
    return row ? mapAttemptRow(row) : null;
  }

  public listAttempts(filter?: {
    threadId?: string;
    runId?: string;
    stepId?: string;
    memberId?: string;
    targetKind?: DispatchAttemptRecord['targetKind'];
  }): DispatchAttemptRecord[] {
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (filter?.threadId) {
      clauses.push('thread_id = ?');
      args.push(filter.threadId);
    }
    if (filter?.runId) {
      clauses.push('run_id = ?');
      args.push(filter.runId);
    }
    if (filter?.stepId) {
      clauses.push('step_id = ?');
      args.push(filter.stepId);
    }
    if (filter?.memberId) {
      clauses.push('member_id = ?');
      args.push(filter.memberId);
    }
    if (filter?.targetKind) {
      clauses.push('target_kind = ?');
      args.push(filter.targetKind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM v2_dispatch_attempts ${where} ORDER BY dispatched_at ASC, rowid ASC`)
      .all(...args) as Record<string, unknown>[];
    return rows.map(mapAttemptRow);
  }

  public getLatestAttemptForStep(
    stepId: string,
    targetKind: 'task_step' | 'lead_review',
    targetId?: string
  ): DispatchAttemptRecord | null {
    const row = targetId
      ? (this.db.sqlite
          .prepare(
            `SELECT * FROM v2_dispatch_attempts
             WHERE step_id = ? AND target_kind = ? AND target_id = ?
             ORDER BY dispatched_at DESC, rowid DESC LIMIT 1`
          )
          .get(stepId, targetKind, targetId) as Record<string, unknown> | undefined)
      : (this.db.sqlite
          .prepare(
            `SELECT * FROM v2_dispatch_attempts
             WHERE step_id = ? AND target_kind = ?
             ORDER BY dispatched_at DESC, rowid DESC LIMIT 1`
          )
          .get(stepId, targetKind) as Record<string, unknown> | undefined);
    return row ? mapAttemptRow(row) : null;
  }

  /**
   * Executes a single push-driven turn with idempotency, concurrency-slot guarding,
   * timeout slot release, and three-tier usage accounting.
   */
  public async dispatchTurn(input: {
    background?: boolean;
    workspace?: TurnDispatchInput['workspace'];
    readOnly?: boolean;
    workspaceOnly?: boolean;
    permissionMode?: import('../../shared/types.js').PermissionMode;
    onApproval?: TurnDispatchInput['onApproval'];
    cancelApprovals?: () => void;
    attemptId?: string;
    idempotencyKey: string;
    targetKind: DispatchAttemptRecord['targetKind'];
    targetId: string;
    threadId: string;
    taskId?: string | null;
    runId?: string | null;
    stepId?: string | null;
    member: MemberRecord;
    scopeKey: string;
    cwd: string;
    existingNativeSessionId?: string | null;
    existingBridgeMeta?: Record<string, unknown> | null;
    baseArtifactId?: string | null;
    baseArtifactVersion?: number | null;
    prompt: string;
    handoffBytes?: number;
    resolvePrompt?: (ctx: {
      forceFullContext: boolean;
      sessionWasReset: boolean;
      ensured: EnsuredSession;
    }) => {
      prompt: string;
      fallbackFullPrompt?: string;
      handoffBytes?: number;
      fallbackHandoffBytes?: number;
    };
    timeoutMs?: number;
    toolPolicy?: string;
    dynamicTools?: DynamicToolDefinition[];
    mcpServers?: McpHttpServerConfig[];
    images?: import('./types.js').TurnImageAttachment[];
    onToolCall?: (toolName: string, args: Record<string, unknown>, attemptId: string, approve?: TurnDispatchInput['onApproval']) => Promise<unknown>;
    onEvent?: (ev: TurnStreamEvent) => void;
  }): Promise<{ attempt: DispatchAttemptRecord; result: TurnExecutionResult; deduplicated: boolean }> {
    // Hard guard against touching excluded VPS Claude Code
    if (isExcludedClaudeVps(input.member)) {
      throw new Error('按所有者保护约束，禁止唤醒或探测 VPS Claude Code 实例');
    }

    const existing = this.getAttemptByIdempotencyKey(input.idempotencyKey);
    const inference = existing ? existing.inference : this.getPreference(input.threadId, input.member.id);
    input = {...input, member: {...input.member, inference: inference ?? undefined}};
    if (input.workspace) input.existingBridgeMeta = {...input.existingBridgeMeta,
      duolaworkWorkspace:input.workspace.root ?? null,duolaworkWorkspaceNodeId:memberExecutionNodeId(input.member),
      duolaworkWorkspaceScope:JSON.stringify([memberExecutionNodeId(input.member)??'local',input.workspace.root??'@scratch'])};
    if (existing && existing.status === 'succeeded' && existing.responseText !== null) {
      return {
        attempt: existing,
        result: {
          text: existing.responseText,
          nativeSessionId: existing.nativeSessionId || '',
          nativeTurnId: existing.nativeTurnId,
          bridgeMeta: existing.bridgeMeta,
          completionState: existing.bridgeMeta?.duolaworkCompletionState as TurnExecutionResult['completionState'],
          publishedFiles: existing.bridgeMeta?.duolaworkPublishedFiles as TurnExecutionResult['publishedFiles'],
          providerUsage: existing.usage.providerUsage
        },
        deduplicated: true
      };
    }

    const attemptId = existing?.id ?? input.attemptId ?? 'att_' + randomUUID().slice(0, 12);
    const promptBytes = Buffer.byteLength(input.prompt, 'utf8');
    const promptDigest = createHash('sha256').update(input.prompt).digest('hex');
    const initialUsage: ThreeTierUsage = {
      workbenchDispatches: 1,
      nativeTurns: 0,
      providerUsage: emptyUnobservableUsage()
    };

    if (!existing) {
      this.db.sqlite
        .prepare(
          `INSERT INTO v2_dispatch_attempts (
            id, target_kind, target_id, thread_id, task_id, run_id, step_id,
            member_id, idempotency_key, scope_key, native_session_id, native_turn_id,
            bridge_meta_json, status, slot_held, base_artifact_id, base_artifact_version,
            prompt_digest, prompt_bytes, handoff_bytes, response_text, usage_json,
            error_message, dispatched_at, settled_at, inference_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'prepared', 1, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?)`
        )
        .run(
          attemptId,
          input.targetKind,
          input.targetId,
          input.threadId,
          input.taskId ?? null,
          input.runId ?? null,
          input.stepId ?? null,
          input.member.id,
          input.idempotencyKey,
          input.scopeKey,
          input.existingNativeSessionId ?? null,
          input.existingBridgeMeta ? JSON.stringify(input.existingBridgeMeta) : null,
          input.baseArtifactId ?? null,
          input.baseArtifactVersion ?? null,
          promptDigest,
          promptBytes,
          input.handoffBytes ?? 0,
          JSON.stringify(initialUsage),
          new Date().toISOString(),
          inference ? JSON.stringify(inference) : null
        );
    }

    const driver = this.getDriver(input.member.driverKind);
    if (this.liveDispatches.has(attemptId)) throw new Error('该次派发仍在执行中');

    let timedOutReleased = false;
    let cancelReason: string | null = null;
    const interactive = input.targetKind === 'thread_message' && input.timeoutMs === undefined;
    const timeoutMs = input.timeoutMs ?? (interactive ? CHAT_MAX_MS : CHAT_IDLE_MS);
    let idleHandle: NodeJS.Timeout | undefined;
    let lastProgressAt = 0;
    let waitingApprovals = 0;
    const secrets = new TurnSecretFiles();
    const noteProgress = () => { lastProgressAt = Date.now(); };
    let timeoutHandle: NodeJS.Timeout | null = null;

    let rejectCancelRace!: (err: Error) => void;
    const cancelRace = new Promise<never>((_, reject) => {
      rejectCancelRace = reject;
    });
    // Prevent unhandled rejection if canceled before Promise.race is entered
    cancelRace.catch(() => {});

    this.liveDispatches.add(attemptId);
    this.activeAttemptCancels.set(attemptId, (reason) => {
      if (cancelReason) return;
      cancelReason = reason;
      input.cancelApprovals?.();
      this.abortQueuedWaiter(input.member.id, attemptId, reason);
      rejectCancelRace(new Error(reason));
    });

    try {
      const preCheck = this.getAttempt(attemptId);
      if (!preCheck || preCheck.status === 'failed' || preCheck.status === 'timed_out') {
        throw new Error('ATTEMPT_CANCELED');
      }

      await Promise.race([this.acquireSlot(input.member, attemptId, input.onEvent, input.background), cancelRace]);
      if (cancelReason) throw new Error(cancelReason);

      const effectiveMcpServers = [...input.mcpServers ?? []];
      const dynamicTools = input.toolPolicy === 'none'
        ? input.dynamicTools?.filter(tool => !tool.name.startsWith('duolabase:')) : input.dynamicTools;
      if (input.onToolCall && (!input.readOnly || dynamicTools?.some(tool=>tool.name==='submit_plan'||THREAD_READ_NAMES.has(tool.name))) && !input.workspaceOnly &&
          (driver.kind === 'acp-stdio' || driver.kind === 'claude-cli')) {
        const scoped = await this.turnMcp.prepare({ attemptId, memberId: input.member.id,
          scopeKey: input.scopeKey, cwd: input.cwd, tools: dynamicTools });
        if (scoped) effectiveMcpServers.push(scoped);
      }
      const ensured = await Promise.race([
        driver.ensureSession({
          attemptId,
          member: input.member,
          scopeKey: input.scopeKey,
          cwd: input.cwd,
          workspace: input.workspace,
          existingNativeSessionId: input.existingNativeSessionId,
          existingBridgeMeta: input.existingBridgeMeta,
          readOnly: input.readOnly,
          workspaceOnly: input.workspaceOnly,
          permissionMode: input.permissionMode,
          onApproval: input.onApproval ? async request => {
            if (cancelReason) return null;
            input.onEvent?.({ kind: 'activity', phase: 'waiting_approval' });
            try {
              return await input.onApproval!({ ...request, title: redactSecrets(request.title),
                summary: redactSecrets(request.summary), detail: request.detail && redactSecrets(request.detail, 8000) });
            } finally { input.onEvent?.({ kind: 'activity', phase: 'processing' }); }
          } : undefined,
          dynamicTools,
          ...(effectiveMcpServers.length > 0 ? { mcpServers: effectiveMcpServers } : {})
        }),
        cancelRace
      ]);
      if (cancelReason) throw new Error(cancelReason);

      const sessionWasReset =
        Boolean(input.existingNativeSessionId) &&
        (!ensured.resumed || ensured.nativeSessionId !== input.existingNativeSessionId);
      const forceFullContext = !ensured.resumed || sessionWasReset;
      const resolvedPrompt = input.resolvePrompt?.({
        forceFullContext,
        sessionWasReset,
        ensured
      });
      const activePrompt = resolvedPrompt?.prompt ?? input.prompt;
      const fallbackFullPrompt = resolvedPrompt?.fallbackFullPrompt;
      const activeHandoffBytes = resolvedPrompt?.handoffBytes ?? input.handoffBytes ?? 0;
      const activePromptBytes = Buffer.byteLength(activePrompt, 'utf8');
      const activePromptDigest = createHash('sha256').update(activePrompt).digest('hex');

      let currentBridgeMeta: Record<string, unknown> | null = {...input.existingBridgeMeta,...ensured.bridgeMeta};

      const dispatchUpdate = this.db.sqlite
        .prepare(
          `UPDATE v2_dispatch_attempts
           SET status = 'dispatched',
               native_session_id = ?,
               bridge_meta_json = ?,
               prompt_digest = ?,
               prompt_bytes = ?,
               handoff_bytes = ?
           WHERE id = ? AND status = 'prepared'`
        )
        .run(
          ensured.nativeSessionId,
          currentBridgeMeta ? JSON.stringify(currentBridgeMeta) : null,
          activePromptDigest,
          activePromptBytes,
          activeHandoffBytes,
          attemptId
        );
      if (Number(dispatchUpdate.changes) === 0 || cancelReason) {
        throw new Error(cancelReason || 'ATTEMPT_CANCELED');
      }

      const timeoutRace = new Promise<never>((_, reject) => {
        const expire = (reason: string) => {
          if (timedOutReleased || cancelReason) return;
          timedOutReleased = true;
          this.db.sqlite
            .prepare(
              `UPDATE v2_dispatch_attempts
               SET status = 'timed_out', slot_held = 0, error_message = ?, settled_at = ?
               WHERE id = ? AND status IN ('prepared', 'dispatched', 'running')`
            )
            .run(reason, new Date().toISOString(), attemptId);
          // Immediately free the slot so the same member can execute the next Run!
          this.releaseMemberSlot(input.member.id, attemptId);
          const attempt = this.getAttempt(attemptId)!;
          if (!input.readOnly && attempt.targetKind === 'thread_message' && ['remote-node', 'remote-bridge', 'webhook-bot'].includes(driver.kind)) {
            // Read the existing receipt once. Looking it up must never post the original prompt again.
            void driver.reconcileAttempt(input.member, attempt).then(receipt => {
              if (receipt.state === 'completed') this.recoverLateThreadReply(attempt, receipt);
            }).catch(() => {});
          } else {
            void driver.abortTurn(input.member, attempt).catch(() => {});
          }
          reject(new Error('ATTEMPT_TIMED_OUT'));
        };
        timeoutHandle = setTimeout(() => expire(interactive ? '本轮已达到 2 小时执行上限' : '本轮已达到设定的执行时限'), timeoutMs);
        if (interactive) {
          noteProgress();
          const checkIdle = () => {
            if (waitingApprovals) {
              idleHandle = setTimeout(checkIdle, CHAT_IDLE_MS).unref();
              return;
            }
            const remaining = CHAT_IDLE_MS - (Date.now() - lastProgressAt);
            if (remaining <= 0) expire('连续 15 分钟未收到执行进展');
            else idleHandle = setTimeout(checkIdle, Math.min(remaining, CHAT_IDLE_MS)).unref();
          };
          idleHandle = setTimeout(checkIdle, CHAT_IDLE_MS).unref();
        }
        timeoutHandle.unref?.();
      });

      this.turnDirectories.set(attemptId, input.cwd);
      let imageDelivery: ChatImageDelivery | undefined;
      const ask: TurnDispatchInput['onApproval'] = input.onApproval ? async request => {
        if (timedOutReleased || cancelReason) return null;
        if (++waitingApprovals === 1) input.onEvent?.({ kind: 'activity', phase: 'waiting_approval' });
        try {
          return await input.onApproval!({ ...request, title: secrets.redact(request.title), summary: secrets.redact(request.summary),
            detail: request.detail && secrets.redact(request.detail) });
        } finally {
          noteProgress();
          if (--waitingApprovals === 0) input.onEvent?.({ kind: 'activity', phase: 'processing' });
        }
      } : undefined;
      let planSubmitted=false;
      const planOnly=Boolean(input.readOnly&&dynamicTools?.some(tool=>tool.name==='submit_plan'));
      const canRender=Boolean(dynamicTools?.some(tool=>tool.name==='html_render'));
      let htmlSubmitted=false;
      const canSubmit=Boolean(dynamicTools?.some(tool=>tool.name==='submit_output'));let outputSubmitted=false;
      const callTool = input.onToolCall ? async (name: string, args: Record<string, unknown>) => {
        if (timedOutReleased || cancelReason) throw new Error('ATTEMPT_CANCELED');
        noteProgress();
        try {
          if (name === 'user_secret_request') {
            if (!ask || driver.kind === 'remote-node' || !dynamicTools?.some(tool => tool.name === name)) {
              throw new Error('当前回合没有私密输入权限');
            }
            return await secrets.request(args, ask);
          }
          const result=await input.onToolCall!(name, secrets.args(args), attemptId, ask);
          if(planOnly&&name==='submit_plan')planSubmitted=true;
          if(canRender&&name==='html_render')htmlSubmitted=true;
          if(canSubmit&&name==='submit_output'&&(result as any)?.ok===true)outputSubmitted=true;
          return result;
        } finally {
          noteProgress();
        }
      } : undefined;
      if (callTool) this.turnMcp.activate(attemptId, async (name, args) => {
        const receipt = await callTool(name, args);
        imageDelivery?.toolResult(name, args, receipt);
        return receipt;
      });
      const execPromise = runWithChatImages(driver,
        {
          attemptId,
          allowEmptyReply: input.targetKind !== 'thread_message'||planOnly||canRender||canSubmit,
          ...(interactive && (driver.kind === 'acp-stdio' || driver.kind === 'remote-node' && input.member.config.localDriverKind === 'acp-stdio') && !input.readOnly && !input.workspaceOnly
            ? { hasChatDelivery: () => htmlSubmitted || outputSubmitted || Boolean(imageDelivery?.hasAttachedImage) }
            : {}),
          member: input.member,
          scopeKey: input.scopeKey,
          cwd: input.cwd,
          workspace: input.workspace,
          nativeSessionId: ensured.nativeSessionId,
          bridgeMeta: currentBridgeMeta,
          prompt: activePrompt+workspaceGuidance(input.cwd,driver.kind),
          fallbackFullPrompt: fallbackFullPrompt?fallbackFullPrompt+workspaceGuidance(input.cwd,driver.kind):fallbackFullPrompt,
          readOnly: input.readOnly,
          workspaceOnly: input.workspaceOnly,
          permissionMode: input.permissionMode,
          onApproval: ask,
          cancelApprovals: input.cancelApprovals,
          timeoutMs: timeoutMs + 5000,
          dynamicTools,
          ...(effectiveMcpServers.length > 0 ? { mcpServers: effectiveMcpServers } : {}),
          ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
          onToolCall: callTool
        },
        (rawEvent) => {
          if (timedOutReleased || cancelReason) return;
          if (rawEvent.kind === 'activity' && rawEvent.phase === 'reconnecting') input.cancelApprovals?.();
          const ev = secrets.event(rawEvent);
          if (ev.kind !== 'dispatched_meta' && (ev.kind !== 'delta' || ev.text)) noteProgress();
          if (ev.kind === 'started') {
            this.db.sqlite
              .prepare(`UPDATE v2_dispatch_attempts SET status = 'running' WHERE id = ? AND status = 'dispatched'`)
              .run(attemptId);
          }
          if (ev.kind === 'dispatched_meta') {
            if (ev.bridgeMeta) currentBridgeMeta = {...currentBridgeMeta,...ev.bridgeMeta};
            this.db.sqlite
              .prepare(
                `UPDATE v2_dispatch_attempts
                 SET native_turn_id = COALESCE(?, native_turn_id),
                     bridge_meta_json = COALESCE(?, bridge_meta_json)
                 WHERE id = ?`
              )
              .run(
                ev.nativeTurnId ?? null,
                currentBridgeMeta ? JSON.stringify(currentBridgeMeta) : null,
                attemptId
              );
          }
          input.onEvent?.(ev);
        },
        delivery => { imageDelivery = delivery; }
      ).then(result => ({ ...result, text: secrets.redact(result.text) }));

      // Prevent unhandled rejection if execPromise finishes/fails after timeoutRace already rejected
      execPromise
        .then((lateRes) => {
          if (!timedOutReleased || this.hasTurnSecret(attemptId)) return;
          if (input.targetKind === 'thread_message') {
            const attempt = this.getAttempt(attemptId);
            if (attempt) this.recoverLateThreadReply(attempt, lateRes);
            return;
          }
          // Task steps retain their original terminal decision.
          const lateUsage: ThreeTierUsage = {
            workbenchDispatches: 1,
            nativeTurns: 1,
            providerUsage: lateRes.providerUsage
          };
          this.db.sqlite
            .prepare(
              `UPDATE v2_dispatch_attempts
               SET status = 'late_ignored',
                   slot_held = 0,
                   response_text = ?,
                   native_turn_id = COALESCE(?, native_turn_id),
                   usage_json = ?,
                   settled_at = ?
               WHERE id = ?`
            )
            .run(
              lateRes.text,
              lateRes.nativeTurnId,
              JSON.stringify(lateUsage),
              new Date().toISOString(),
              attemptId
            );
        })
        .catch(() => {});

      const res = await Promise.race([execPromise, timeoutRace, cancelRace]);
      if (cancelReason) {
        throw new Error(cancelReason);
      }
      if((planSubmitted||htmlSubmitted||outputSubmitted)&&!res.text.trim())res.text=planSubmitted?'方案已生成':outputSubmitted?'结构化结果已提交':'已生成可视内容';
      if (input.targetKind === 'thread_message') requireTurnReply(res.text);

      const settledPrompt = res.sessionReset && fallbackFullPrompt ? fallbackFullPrompt : activePrompt;
      const settledHandoffBytes =
        res.sessionReset && resolvedPrompt?.fallbackHandoffBytes !== undefined
          ? resolvedPrompt.fallbackHandoffBytes
          : activeHandoffBytes;
      const settledPromptBytes = Buffer.byteLength(settledPrompt, 'utf8');
      const settledPromptDigest = createHash('sha256').update(settledPrompt).digest('hex');

      const finalUsage: ThreeTierUsage = {
        workbenchDispatches: 1,
        nativeTurns: res.nativeTurns ?? 1,
        providerUsage: res.providerUsage
      };
      const succeedUpdate = this.db.sqlite
        .prepare(
          `UPDATE v2_dispatch_attempts
           SET status = 'succeeded',
               slot_held = 0,
               native_session_id = ?,
               native_turn_id = ?,
               bridge_meta_json = ?,
               prompt_digest = ?,
               prompt_bytes = ?,
               handoff_bytes = ?,
               response_text = ?,
               usage_json = ?,
               settled_at = ?
           WHERE id = ? AND status IN ('prepared', 'dispatched', 'running')`
        )
        .run(
          res.nativeSessionId,
          res.nativeTurnId,
          JSON.stringify(turnReceiptMeta({...currentBridgeMeta,...res.bridgeMeta},res)),
          settledPromptDigest,
          settledPromptBytes,
          settledHandoffBytes,
          res.text,
          JSON.stringify(finalUsage),
          new Date().toISOString(),
          attemptId
        );
      if (Number(succeedUpdate.changes) === 0) {
        throw new Error(cancelReason || 'ATTEMPT_CANCELED');
      }

      return {
        attempt: this.getAttempt(attemptId)!,
        result: { ...res, bridgeMeta: {...currentBridgeMeta,...res.bridgeMeta} },
        deduplicated: false
      };
    } catch (err) {
      const rawMessage = (err as Error).message;
      const safeMessage = secrets.redact(rawMessage);
      const msg = redactSecrets(safeMessage);
      if (!timedOutReleased) {
        const isExplicitCancel = (Boolean(cancelReason) && cancelReason !== 'SHUTDOWN') || msg === 'ATTEMPT_CANCELED';
        const isDisconnect =
          !isExplicitCancel &&
          (msg.includes('DISCONNECT') ||
            msg.includes('HTTP 5') ||
            msg.includes('fetch failed') ||
            (msg === 'SHUTDOWN' &&
              ['remote-bridge', 'remote-node', 'webhook-bot'].includes(input.member.driverKind)));
        try {
          this.db.sqlite
            .prepare(
              `UPDATE v2_dispatch_attempts
               SET status = ?, slot_held = 0, error_message = COALESCE(error_message, ?), settled_at = COALESCE(settled_at, ?)
               WHERE id = ? AND status IN ('prepared', 'dispatched', 'running')`
            )
            .run(
              isDisconnect ? 'reconciling' : 'failed',
              isDisconnect ? null : msg,
              isDisconnect ? null : new Date().toISOString(),
              attemptId
            );
        } catch {
          // Ignore if DB was already closed during shutdown.
        }
      }
      throw safeMessage === rawMessage ? err : new Error(safeMessage);
    } finally {
      input.cancelApprovals?.();
      await secrets.close();
      if (isMemberQuotaSupported(input.member)) this.invalidateMemberQuota(input.member.id);
      this.turnMcp.release(attemptId);
      this.turnDirectories.delete(attemptId);
      this.liveDispatches.delete(attemptId);
      this.activeAttemptCancels.delete(attemptId);
      clearTimeout(idleHandle);
      idleHandle = undefined;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (!timedOutReleased) {
        this.releaseMemberSlot(input.member.id, attemptId);
      }
    }
  }

  private hasTurnSecret(attemptId: string) {
    return Boolean(this.db.sqlite.prepare("SELECT 1 FROM v2_pending_approvals WHERE attempt_id = ? AND kind = 'secret' LIMIT 1").get(attemptId));
  }

  public hasPendingReconcileAttempts(): boolean {
    const rows = this.db.sqlite
      .prepare(
        `SELECT id FROM v2_dispatch_attempts
         WHERE status IN ('prepared', 'dispatched', 'running', 'reconciling')`
      )
      .all() as Array<{ id: string }>;
    return rows.some((r) => !this.liveDispatches.has(String(r.id)));
  }

  /**
   * Reconciles any `prepared | dispatched | running | reconciling` attempts after network drop or server restart
   * BEFORE deciding whether anything needs manual attention — ZERO duplicate model re-sends!
   */
  public async reconcileInFlightAttempts(options?: {
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<Array<{ attempt: DispatchAttemptRecord; outcome: string }>> {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM v2_dispatch_attempts
         WHERE status IN ('prepared', 'dispatched', 'running', 'reconciling')
         ORDER BY dispatched_at ASC`
      )
      .all() as Record<string, unknown>[];

    const results: Array<{ attempt: DispatchAttemptRecord; outcome: string }> = [];
    const waitTimeoutMs = options?.waitTimeoutMs ?? 0;
    const pollIntervalMs = options?.pollIntervalMs ?? 2500;

    for (const row of rows) {
      const att = mapAttemptRow(row);
      if (this.liveDispatches.has(att.id)) {
        continue;
      }
      if (att.status === 'prepared') {
        this.db.sqlite
          .prepare(
            `UPDATE v2_dispatch_attempts
             SET status = 'failed', slot_held = 0, error_message = ?, settled_at = ?
             WHERE id = ? AND status = 'prepared'`
          )
          .run('服务重启导致派发准备中断，未实际执行', new Date().toISOString(), att.id);
        results.push({ attempt: this.getAttempt(att.id)!, outcome: 'reconciled_prepared_aborted' });
        continue;
      }
      const member = this.db.getMember(att.memberId);
      if (!member) {
        this.db.sqlite
          .prepare(
            `UPDATE v2_dispatch_attempts
             SET status = 'failed', slot_held = 0, error_message = ?, settled_at = ?
             WHERE id = ?`
          )
          .run('关联成员不存在，已结束本轮等待', new Date().toISOString(), att.id);
        continue;
      }
      const driver = this.getDriver(member.driverKind);

      const deadline = Date.now() + waitTimeoutMs;
      const lookup = () => this.hasTurnSecret(att.id)
        ? Promise.resolve({ state: 'failed' as const, errorMessage: '私密回合已中断，无法重新读取未脱敏的执行结果' })
        : driver.reconcileAttempt(member, att).catch(() => ({
        state: 'still_running' as const, errorMessage: '执行节点暂不可达'
      }));
      let rec: ReconcileResult = await lookup();
      while (rec.state === 'still_running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        rec = await lookup();
      }

      if (!['prepared', 'dispatched', 'running', 'reconciling'].includes(this.getAttempt(att.id)?.status ?? '')) continue;
      if (att.targetKind === 'thread_message' && rec.state === 'completed' && !rec.text?.trim()) {
        rec = { state: 'failed', errorMessage: EMPTY_TURN_REPLY };
      }
      if (rec.state === 'completed' && rec.text !== undefined) {
        const usage: ThreeTierUsage = {
          workbenchDispatches: att.usage.workbenchDispatches || 1,
          nativeTurns: 1,
          providerUsage: rec.providerUsage ?? att.usage.providerUsage
        };
        this.db.sqlite
          .prepare(
            `UPDATE v2_dispatch_attempts
             SET status = 'succeeded',
                 slot_held = 0,
                 native_session_id = COALESCE(?, native_session_id),
                 native_turn_id = COALESCE(?, native_turn_id),
                 response_text = ?,
                 usage_json = ?, bridge_meta_json = ?,
                 error_message = NULL,
                 settled_at = ?
             WHERE id = ?`
          )
          .run(
            rec.nativeSessionId ?? null,
            rec.nativeTurnId ?? null,
            rec.text,
            JSON.stringify(usage),
            JSON.stringify(turnReceiptMeta(att.bridgeMeta,rec)),
            new Date().toISOString(),
            att.id
          );
        results.push({ attempt: this.getAttempt(att.id)!, outcome: 'recovered_completed' });
      } else if (rec.state === 'failed' || rec.state === 'not_found') {
        const errMsg =
          rec.errorMessage ||
          (rec.state === 'not_found'
            ? '应用重启或连接中断，未能找回该轮执行结果，请重试'
            : '对账确认失败');
        this.db.sqlite
          .prepare(
            `UPDATE v2_dispatch_attempts
             SET status = 'failed', slot_held = 0, error_message = ?, settled_at = ?
             WHERE id = ?`
          )
          .run(errMsg, new Date().toISOString(), att.id);
        results.push({
          attempt: this.getAttempt(att.id)!,
          outcome: rec.state === 'not_found' ? 'reconciled_not_found' : 'reconciled_failed'
        });
      } else {
        const ageMs = Date.now() - Date.parse(att.dispatchedAt);
        const recoveryLimit = att.targetKind === 'thread_message' && !rec.errorMessage ? CHAT_MAX_MS : 30 * 60_000;
        if (Number.isFinite(ageMs) && ageMs > recoveryLimit) {
          this.db.sqlite
            .prepare(
              `UPDATE v2_dispatch_attempts
               SET status = 'timed_out', slot_held = 0, error_message = ?, settled_at = ?
               WHERE id = ?`
            )
            .run(`远端超过 ${Math.round(recoveryLimit / 60_000)} 分钟未返回结果，已自动结束等待`, new Date().toISOString(), att.id);
          results.push({ attempt: this.getAttempt(att.id)!, outcome: 'reconciled_timed_out' });
        } else {
          this.db.sqlite
            .prepare(`UPDATE v2_dispatch_attempts SET status = 'reconciling', slot_held = 0 WHERE id = ?`)
            .run(att.id);
          results.push({ attempt: this.getAttempt(att.id)!, outcome: rec.waitingForReceipt ? 'waiting_for_receipt' : rec.state });
        }
      }
    }
    return results;
  }
}

function mapAttemptRow(row: Record<string, unknown>): DispatchAttemptRecord {
  return {
    id: String(row.id),
    inference: row.inference_json ? JSON.parse(String(row.inference_json)) as ModelPreference : null,
    targetKind: row.target_kind as DispatchAttemptRecord['targetKind'],
    targetId: String(row.target_id),
    threadId: String(row.thread_id),
    taskId: row.task_id ? String(row.task_id) : null,
    runId: row.run_id ? String(row.run_id) : null,
    stepId: row.step_id ? String(row.step_id) : null,
    memberId: String(row.member_id),
    idempotencyKey: String(row.idempotency_key),
    scopeKey: String(row.scope_key),
    nativeSessionId: row.native_session_id ? String(row.native_session_id) : null,
    nativeTurnId: row.native_turn_id ? String(row.native_turn_id) : null,
    bridgeMeta: row.bridge_meta_json ? (JSON.parse(String(row.bridge_meta_json)) as Record<string, unknown>) : null,
    status: row.status as DispatchAttemptRecord['status'],
    slotHeld: Number(row.slot_held) !== 0,
    baseArtifactId: row.base_artifact_id ? String(row.base_artifact_id) : null,
    baseArtifactVersion: row.base_artifact_version !== null && row.base_artifact_version !== undefined ? Number(row.base_artifact_version) : null,
    promptDigest: String(row.prompt_digest),
    promptBytes: Number(row.prompt_bytes),
    handoffBytes: Number(row.handoff_bytes),
    responseText: row.response_text !== null && row.response_text !== undefined ? String(row.response_text) : null,
    usage: JSON.parse(String(row.usage_json)) as ThreeTierUsage,
    errorMessage: row.error_message ? String(row.error_message) : null,
    dispatchedAt: String(row.dispatched_at),
    settledAt: row.settled_at ? String(row.settled_at) : null
  };
}
