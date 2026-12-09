export type DriverKind =
  | 'codex-app-server'
  | 'acp-stdio'
  | 'claude-cli'
  | 'remote-node'
  | 'remote-bridge'
  | 'webhook-bot'
  | 'mock';

export const EXCLUDED_CLAUDE_VPS_MEMBER_ID = 'member_bf4fdac30b4542c8988bb6725f47ec0b';

/**
 * Strictly excludes the protected VPS subscription Claude Code instance (`ClaudeVPS`)
 * while permitting local macOS `Claude` CLI (`driverKind: 'claude-cli'`, `location: 'local'`).
 */
export function isExcludedClaudeVps(target: {
  id?: string | null;
  name?: string | null;
  platformId?: string | null;
  driverKind?: string | null;
  location?: string | null;
}): boolean {
  if (!target) return false;
  if (target.id === EXCLUDED_CLAUDE_VPS_MEMBER_ID) return true;
  if ((target.name || '').toLowerCase().includes('claudevps')) return true;
  if (
    target.platformId === 'claude-code' &&
    (target.driverKind === 'remote-bridge' || target.location === 'remote-bridge')
  ) {
    return true;
  }
  return false;
}

/**
 * Unwraps the effective underlying driver kind when a member is hosted on an Execution Node (`remote-node`).
 */
export function resolveEffectiveDriverKind(
  member?: { driverKind?: string | null; config?: Record<string, unknown> | null } | null
): DriverKind {
  if (!member?.driverKind) return 'mock';
  if (
    member.driverKind === 'remote-node' &&
    typeof member.config?.localDriverKind === 'string' &&
    member.config.localDriverKind.trim()
  ) {
    return member.config.localDriverKind.trim() as DriverKind;
  }
  return member.driverKind as DriverKind;
}

/**
 * Returns true for local Coding Agents that operate directly on a local repository/project folder
 * (`Codex`, `Claude`, `Gemini (本机)`). Personal / cloud-only / remote Agents return false.
 */
export function isLocalCodingMember(
  member?: {
    driverKind?: string | null;
    location?: string | null;
    config?: Record<string, unknown> | null;
  } | null
): boolean {
  if (!member) return false;
  if (
    member.location === 'cloud-node' ||
    member.location === 'remote-bridge' ||
    member.location === 'webhook'
  ) {
    return false;
  }
  if (member.location === 'local' || member.location === 'local-node') return true;
  const eff = resolveEffectiveDriverKind(member);
  return eff === 'codex-app-server' || eff === 'claude-cli' || eff === 'acp-stdio';
}

export type MemberLocation = 'local' | 'local-node' | 'cloud-node' | 'remote-bridge' | 'webhook';

export function memberExecutionNodeId(member: Pick<MemberRecord, 'driverKind' | 'nodeId' | 'config'>): string | null {
  if (member.driverKind !== 'remote-node') return null;
  return member.nodeId || (typeof member.config.nodeId === 'string' ? member.config.nodeId : null);
}

export function canSelectWorkspaceDirectory(member?: MemberRecord | null): boolean {
  return member?.driverKind === 'remote-node' || isLocalCodingMember(member);
}

export interface MemberCapabilities {
  supportsIsolatedSessions: boolean;
  supportsSessionResume: boolean;
  supportsCancel: boolean;
  maxConcurrentRuns: number;
}

export type MemberStatus = 'ready' | 'busy' | 'offline' | 'auth_required';

export interface ModelPreference { model: string; effort: string | null }
export interface RuntimeModel { id: string; label: string; efforts: string[]; defaultEffort?: string }
export interface ModelCatalog { models: RuntimeModel[]; defaultModel?: string }
export interface MemberQuotaBucket {
  id: string;
  name: string;
  window: string | null;
  remainingFraction: number | null;
  remainingAmount: number | null;
  resetTime: string | null;
}

export interface MemberQuotaGroup {
  name: string;
  description?: string;
  buckets: MemberQuotaBucket[];
}

export interface MemberQuotaSnapshot {
  memberId: string;
  provider: 'antigravity' | 'codex';
  status: 'ok' | 'auth_required' | 'unsupported' | 'unavailable';
  groups: MemberQuotaGroup[];
  remainingCredits?: number | null;
  upgradeUri?: string | null;
  fetchedAt: string;
  message?: string;
}

export function agySshQuotaArgs(member: MemberRecord): string[] | undefined {
  const { args, agyQuotaTransport, command } = member.config;
  if (member.platformId !== 'antigravity' || agyQuotaTransport !== 'ssh-forced-command' ||
      typeof command !== 'string' || command.split(/[/\\]/).at(-1)?.toLowerCase() !== 'ssh' ||
      !Array.isArray(args) || !args.every(arg => typeof arg === 'string') ||
      !/^(?:[\w.-]+@)?\w[\w.:-]*$/.test(args.at(-1) ?? '')) return;
  return args;
}

export function isAgyQuotaSupported(member?: MemberRecord | null): boolean {
  if (!member || isExcludedClaudeVps(member)) return false;
  const kind = member.driverKind === 'remote-node' ? member.config.localDriverKind || 'acp-stdio' : member.driverKind;
  const command = typeof member.config.command === 'string' ? member.config.command.trim() : '';
  return kind === 'acp-stdio' && (!command || command.split(/[/\\]/).at(-1)?.toLowerCase() === 'agy' ||
    Boolean(agySshQuotaArgs(member)));
}

export function isCodexQuotaSupported(member?: MemberRecord | null): boolean {
  return Boolean(member && !isExcludedClaudeVps(member) && resolveEffectiveDriverKind(member) === 'codex-app-server');
}

export function isMemberQuotaSupported(member?: MemberRecord | null): boolean {
  return isAgyQuotaSupported(member) || isCodexQuotaSupported(member);
}

export interface RemoteObserverConfig {
  sshHost: string;
  command: string;
}

export function acceptsRemoteObserver(member: Pick<MemberRecord, 'driverKind' | 'platformId' | 'config'>) {
  return member.driverKind === 'remote-bridge' && member.platformId === 'antigravity'
    && member.config.remoteMode === 'native-runtime';
}

export interface MemberRecord {
  inference?: ModelPreference;
  id: string;
  name: string;
  platformId: string;
  driverKind: DriverKind;
  location: MemberLocation;
  nodeId?: string | null;
  capabilities: MemberCapabilities;
  status: MemberStatus;
  statusMessage: string;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export type NodeUpgradeState = 'idle' | 'downloading' | 'draining' | 'restarting' | 'succeeded' | 'rolled_back' | 'failed';

export interface ExecutionNodeRecord {
  id: string;
  name: string;
  kind: 'cloud' | 'local';
  platform: string;
  status: 'online' | 'offline';
  capabilities: {
    drivers: string[];
    supportsWorkspaceAccess?: boolean;
    allowWorkspaceBrowse?: boolean;
    allowedWorkspaceRoots?: string[];
  };
  lastHeartbeatAt: string | null;
  appVersion: string | null;
  hostName?: string;
  nodeVersion?: string;
  commit?: string;
  requiredCommit?: string;
  supportsUpgrade?: boolean;
  upgradeState?: NodeUpgradeState;
  connectedAt?: string;
  offlineSince?: string;
  heartbeatLatencyMs?: number;
  activeTurns?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionRecord {
  id: string;
  deviceName: string;
  userAgent: string;
  ip: string;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
  current?: boolean;
}

export interface ProviderUsageMetrics {
  observable: boolean;
  modelRequests: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface ThreeTierUsage {
  workbenchDispatches: number;
  nativeTurns: number;
  providerUsage: ProviderUsageMetrics;
}

export type ToolPolicy = 'none' | 'duolabase_readonly' | 'duolabase_full';

export const permissionModes = ['full_access', 'auto_accept_edits', 'approval_required', 'read_only'] as const;
export type PermissionMode = typeof permissionModes[number];
export function isPermissionMode(value: unknown): value is PermissionMode {
  return permissionModes.some(mode => mode === value);
}

export function supportsMemberPermissionMode(member: MemberRecord, mode: PermissionMode) {
  const driver = resolveEffectiveDriverKind(member);
  return mode === 'full_access' || ['codex-app-server', 'acp-stdio', 'claude-cli', 'mock'].includes(driver);
}

export interface QueuedThreadMessage {
  id: string;
  body: string;
  position: number;
  receiptMemberId: string | null;
  status?: 'queued' | 'dispatching' | 'uncertain';
}

export interface ThreadQueueSnapshot {
  items: QueuedThreadMessage[];
  pausedReason: string | null;
}

export interface TurnApprovalOption {
  id: string;
  label: string;
  allow: boolean;
}

export interface TurnApprovalRequest {
  kind: 'command' | 'file_change' | 'permission' | 'secret' | 'mcp_connection' | 'browser';
  title: string;
  summary: string;
  detail?: string;
  options: TurnApprovalOption[];
}

export interface TurnApproval extends TurnApprovalRequest {
  id: string;
  threadId: string;
  messageId: string;
  status: 'pending' | 'approved' | 'denied' | 'canceled' | 'expired';
  chosenOption: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export type ThreadLiveStatus = 'waiting_approval' | 'running' | 'queued' | 'watching' | 'idle';

export interface HostWorkspaceBinding {
  threadId: string;
  hostKey: string;
  mode: 'bound' | 'unbound';
  workspacePath: string | null;
  workspaceStrategy: 'root' | 'worktree' | 'existing_worktree';
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  updatedAt: string;
}

export interface ResolvedThreadWorkspace {
  threadId: string;
  mainThreadId: string;
  isMate: boolean;
  targetHostKey: string | null;
  targetHostLabel: string;
  effectiveHostKey: string | null;
  effectivePath: string | null;
  effectiveNodeId: string | null;
  source: 'self' | 'inherited_main' | 'explicit_unbound' | 'scratch';
  compatibility: 'ready' | 'host_unconfigured' | 'root_unavailable' | 'host_offline' | 'unsupported';
  otherHostBindings: Array<{ hostKey: string; hostLabel: string; workspacePath: string }>;
  allBindings: Array<HostWorkspaceBinding & { hostLabel: string }>;
  canBrowseTargetHost: boolean;
  browseUnavailableReason?: string;
}

export interface ThreadRecord {
  workspace?: ResolvedThreadWorkspace;
  id: string;
  shortId?: string | null;
  liveStatus?: ThreadLiveStatus;
  projectId: string;
  workspacePath: string | null;
  workspaceNodeId?: string | null;
  workspaceStrategy?: 'root' | 'worktree' | 'existing_worktree';
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  interactionMode?: 'default' | 'plan';
  title: string;
  activeOwnerMemberId: string;
  permissionMode?: PermissionMode;
  forkedFromThreadId?: string | null;
  forkedFromMessageId?: string | null;
  boundArtifactId: string | null;
  status: 'active' | 'archived';
  pinnedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_MATE_TITLE = 'Mate（默认）';

export interface WorkMateRecord {
  thread: ThreadRecord;
  mainThreadId: string;
  isDefault: boolean;
  canObserve?: boolean;
  activity?: 'waiting_approval' | 'running' | 'queued' | 'watching';
}

export type WorkMateFlowMode = 'queue' | 'interrupt_and_steer';

export interface WorkMateBriefItem {
  id: string;
  text: string;
  threadId?: string;
  sourceMessageId?: string;
}
export interface WorkMateBriefAssignment {
  threadId: string;
  focus: string;
  roleTag?: string;
  dependsOn?: string[];
  statusText?: string;
}
export interface WorkMateBrief {
  id: string;
  mainThreadId: string;
  title: string;
  goal: string;
  constraints: WorkMateBriefItem[];
  decisions: WorkMateBriefItem[];
  assignments: WorkMateBriefAssignment[];
  deliverables: WorkMateBriefItem[];
  version: number;
  status: string;
  updatedAt: string;
}
export interface WorkMateNote {
  id: string;
  seq: number;
  briefId: string;
  threadId: string;
  kind: 'change' | 'finding' | 'conflict' | 'review';
  briefVersion: number;
  summary: string;
  details: Record<string, unknown>;
  sourceMessageId: string | null;
  createdAt: string;
  stale?: boolean;
}
export interface WorkMateBriefView {
  enabled: boolean;
  briefs: WorkMateBrief[];
  selectedId: string | null;
  notes: WorkMateNote[];
  seenByThread: Record<string, { version: number; noteSeq: number }>;
  error?: string;
}

export interface WorkMateFlowRecord {
  id: string;
  sourceThreadId: string;
  targetThreadId: string;
  mode: WorkMateFlowMode;
  kind: 'message' | 'task' | 'check' | 'checkpoint' | 'review' | 'rework';
  status: 'queued' | 'stopping' | 'delivered' | 'slot_queued' | 'applied' | 'failed';
  completed?: boolean;
  error: string | null;
  sourceTitle?: string;
  sourceShortId?: string | null;
  targetTitle?: string;
  targetShortId?: string | null;
  preview?: string;
  createdAt?: string;
  briefId?: string | null;
  briefVersion?: number | null;
  currentBriefVersion?: number | null;
  usedSteer?: boolean;
  deliveryUnconfirmed?: boolean;
}

export interface WorkMateWatchRecord {
  id: string;
  observerThreadId: string;
  mateThreadId: string;
  targetThreadId: string | null;
  targetMessageId: string | null;
  targetRunId: string | null;
  intervalSeconds: number | null;
  nextCheckAt: number | null;
  targetLabel: string;
  targetShortId?: string | null;
  targetTitle?: string;
  targetScope?: 'current_turn' | 'next_turn' | 'task_run';
  review: boolean;
  checkpoints: boolean;
  autoRework?: boolean;
  instructions: string;
  status: 'active' | 'finished' | 'canceled';
}

export type MessageAuthorKind = 'user' | 'agent' | 'system_task_card' | 'switch_notice' | 'task_receipt';
export type TurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';

export const turnPhases = ['processing', 'thinking', 'executing', 'writing', 'queued', 'waiting_reply', 'waiting_approval', 'reconnecting'] as const;
export type TurnPhase = typeof turnPhases[number];

export interface TurnActivity {
  phase: TurnPhase;
  revision: number;
}

export interface ToolTraceItem {
  id?: string;
  name: string;
  summary?: string;
  status: 'running' | 'done' | 'error';
}

export interface ProgressNoteItem {
  text: string;
  afterToolIndex: number;
}

export type HandoffStrategy = 'full_thread_summary' | 'delta_since_target_last_seen';

export interface HandoffNoticeMeta {
  status: 'pending' | 'delivered';
  fromMemberId: string | null;
  toMemberId: string;
  strategy?: HandoffStrategy;
  reason?: 'member_switch' | 'session_reset' | 'late_arrival' | 'first_contact';
  handoffBytes?: number;
  budgetBytes?: number;
  includedCount?: number;
  includedFromSeq?: number | null;
  includedToSeq?: number | null;
  omittedCount?: number;
  omittedFromSeq?: number | null;
  omittedToSeq?: number | null;
  truncatedSeqs?: number[];
  lateArrivalSeqs?: number[];
  hasAnchor?: boolean;
  hasArtifact?: boolean;
  artifactTitle?: string | null;
  artifactVersion?: number | null;
  taskCount?: number;
  previewText?: string;
  deliveredAt?: string;
}

export interface ClarificationQuestionItem {
  id: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
}

export interface ClarificationCardData {
  title: string;
  targetMemberName?: string;
  summary?: string;
  questions: ClarificationQuestionItem[];
  answered?: boolean;
  answeredSummary?: string;
  answeredByMessageId?: string;
  answeredAt?: string;
}

export type MessageRelayKind =
  | 'mate_report'
  | 'mate_handoff'
  | 'mate_check'
  | 'mate_checkpoint'
  | 'mate_review'
  | 'mate_rework'
  | 'delegation_result'
  | 'reply_back'
  | 'thread_send';

export interface MessageRelayMeta {
  kind: MessageRelayKind;
  sourceThreadId?: string;
  sourceShortId?: string | null;
  sourceTitle: string;
  sourceMemberId?: string | null;
}

export interface ThreadMessageRecord {
  plan?: PlanProposal | null;
  htmlRenders?: {id:string;html:string;width:number;height:number;appearance:'light'|'dark'}[];
  id: string;
  threadId: string;
  seq: number;
  authorKind: MessageAuthorKind;
  authorId: string;
  targetMemberId: string | null;
  attemptId: string | null;
  replyMessageId?: string;
  // Presentation only; seq remains the immutable audit/history cursor.
  displayOrder?: number;
  body: string;
  artifactRefs: string[];
  toolTrace?: ToolTraceItem[];
  progressNotes?: ProgressNoteItem[];
  continuedByMessageId?: string;
  completionState?: 'incomplete' | 'needs_user';
  activity?: TurnActivity;
  liveDeltaSeq?: number;
  handoffMeta?: HandoffNoticeMeta | null;
  relayMeta?: MessageRelayMeta | null;
  clarificationCard?: ClarificationCardData | null;
  taskCard: {
    taskId: string;
    runId?: string;
    kind: 'created' | 'started' | 'waiting_user' | 'delivered' | 'failed' | 'handoff';
    outcomeLabel?: string;
    material?: StepProgress['material'];
  } | null;
  turnStatus: TurnStatus;
  usage: ThreeTierUsage | null;
  createdAt: string;
  updatedAt: string;
}
export interface PlanProposal {
  summary: string;
  steps: {title:string;details?:string}[];
  questions: {id:string;question:string;options:string[]}[];
  approvedAt?: string;
  executionMemberId?: string;
  answers?: Record<string,string>;
}

export interface HandoffCursorRecord {
  threadId: string;
  memberId: string;
  nativeSessionId: string | null;
  lastSeenSeq: number;
  contextEpoch: string;
  bridgeMeta?: Record<string, unknown> | null;
  deliveredRevisions?: Record<string, string>;
  updatedAt: string;
}

export type TaskKind = 'once' | 'scheduled';
export type MisfirePolicy = 'skip_stale' | 'catch_up_once';

export interface ExternalResultCheck {
  credentialId: string;
  url: string;
  field: string;
  equals: string | number | boolean;
}

export type TaskOutcome =
  | { kind: 'reply' }
  | { kind: 'material'; materialKind: 'file' | 'document'; name: string; folderPath?: string; expectedText?: string }
  | { kind: 'external'; readback?: ExternalResultCheck };

export interface StepProgress {
  stepId: string;
  canReadBack?: boolean;
  memberId: string;
  title: string;
  status: TaskStepStatus;
  result: 'reply' | 'material' | 'external';
  confirmation?: 'checking' | 'manual' | 'verified' | 'attested';
  material?: { kind: 'file' | 'document'; id: string; name: string };
}

export interface TaskStepTemplate {
  outcome?: TaskOutcome;
  stepOrder: number;
  title: string;
  assigneeMemberId: string;
  dependsOnOrders: number[];
  brief: string;
  acceptanceCriteria: string;
  toolPolicy?: ToolPolicy;
  useWorktree?: boolean;
}

export interface TaskSpec {
  goal: string;
  acceptanceCriteria: string;
  maxReviewRounds: number;
  stepTimeoutMs: number;
  workspaceRepoPath?: string | null;
  workspaceHostKey?: string | null;
  integrationTestCommand?: string | null;
  steps: TaskStepTemplate[];
}

export interface TaskRecord {
  requesterMemberId?: string | null;
  id: string;
  projectId: string;
  sourceThreadId: string;
  title: string;
  kind: TaskKind;
  cronExpr: string | null;
  intervalSeconds: number | null;
  timezone: string;
  misfirePolicy: MisfirePolicy;
  scheduleEnabled: boolean;
  templateVersion: number;
  leadMemberId: string;
  leadSessionKey: string;
  toolPolicy: ToolPolicy;
  spec: TaskSpec;
  status: 'active' | 'paused' | 'completed' | 'canceled';
  createdAt: string;
  updatedAt: string;
}

export type TaskRunStatus =
  | 'paused'
  | 'running'
  | 'waiting_user'
  | 'waiting_node_online'
  | 'completed'
  | 'timed_out'
  | 'failed'
  | 'canceled';

export type DeliveryStage = 'steps_running' | 'lead_final_review' | 'delivered';

export interface TaskRunRecord {
  progress?: StepProgress[];
  returnMemberId?: string | null;
  returnTurnStatus?: TurnStatus | null;
  id: string;
  taskId: string;
  runNumber: number;
  plannedSlotAt: string;
  templateVersion: number;
  triggerType: 'immediate' | 'manual' | 'cron';
  status: TaskRunStatus;
  deliveryStage: DeliveryStage;
  waitingQuestion: string | null;
  integrationWorktreePath: string | null;
  integrationBranch: string | null;
  finalArtifactId: string | null;
  summary: string | null;
  leadMemberId?: string | null;
  leadSessionKey?: string | null;
  toolPolicy?: ToolPolicy | null;
  spec?: TaskSpec | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskStepStatus =
  | 'pending'
  | 'running'
  | 'submitted'
  | 'changes_requested'
  | 'accepted'
  | 'blocked'
  | 'timed_out'
  | 'failed'
  | 'canceled';

export interface TaskStepRecord {
  id: string;
  runId: string;
  taskId: string;
  stepOrder: number;
  title: string;
  assigneeMemberId: string;
  dependsOnStepIds: string[];
  brief: string;
  acceptanceCriteria: string;
  toolPolicy: ToolPolicy;
  useWorktree: boolean;
  status: TaskStepStatus;
  reviewRound: number;
  isolatedSessionKey: string;
  nativeSessionId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  latestSubmissionVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface StepSubmissionRecord {
  id: string;
  stepId: string;
  runId: string;
  version: number;
  assigneeMemberId: string;
  attemptId: string | null;
  summary: string;
  content: string;
  artifactId: string | null;
  artifactVersion: number | null;
  commitSha: string | null;
  status: 'submitted' | 'blocked';
  createdAt: string;
}

export interface StepReviewRecord {
  id: string;
  stepId: string;
  runId: string;
  submissionVersion: number;
  leadMemberId: string;
  attemptId: string | null;
  verdict: 'accept' | 'changes_requested' | 'ask_user';
  comments: string;
  createdAt: string;
}

export interface ArtifactRecord {
  id: string;
  sourceThreadId: string;
  taskId: string | null;
  runId: string | null;
  title: string;
  headVersion: number;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface ArtifactVersionRecord {
  id: string;
  artifactId: string;
  version: number;
  basedOnVersion: number;
  branchKind: 'main' | 'conflict_branch';
  writerKind: 'user' | 'agent';
  writerId: string;
  attemptId: string | null;
  title: string;
  content: string;
  createdAt: string;
}

export type DispatchAttemptStatus =
  | 'prepared'
  | 'dispatched'
  | 'running'
  | 'reconciling'
  | 'succeeded'
  | 'timed_out'
  | 'failed'
  | 'late_ignored';

export interface DispatchAttemptRecord {
  inference?: ModelPreference | null;
  id: string;
  targetKind: 'thread_message' | 'task_step' | 'lead_review' | 'lead_final';
  targetId: string;
  threadId: string;
  taskId: string | null;
  runId: string | null;
  stepId: string | null;
  memberId: string;
  idempotencyKey: string;
  scopeKey: string;
  nativeSessionId: string | null;
  nativeTurnId: string | null;
  bridgeMeta: Record<string, unknown> | null;
  status: DispatchAttemptStatus;
  slotHeld: boolean;
  baseArtifactId: string | null;
  baseArtifactVersion: number | null;
  promptDigest: string;
  promptBytes: number;
  handoffBytes: number;
  responseText: string | null;
  usage: ThreeTierUsage;
  errorMessage: string | null;
  dispatchedAt: string;
  settledAt: string | null;
}

export interface ScopedTurnClaims {
  token: string;
  principalKind: 'thread_owner' | 'task_lead' | 'task_worker';
  memberId: string;
  attemptId: string;
  threadId: string;
  taskId: string | null;
  runId: string | null;
  stepId: string | null;
  allowedArtifactIds: string[];
  toolPolicy: ToolPolicy;
  expiresAt: number;
}

export type SpaceItemKind = 'document' | 'file' | 'link';

export interface SpaceFolderRecord {
  id: string;
  threadId: string;
  parentFolderId: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceFileRecord {
  id: string;
  threadId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storageRelPath: string;
  sha256: string;
  uploaderId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceLinkRecord {
  id: string;
  threadId: string;
  title: string;
  url: string;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceItemView {
  kind: SpaceItemKind;
  id: string;
  threadId: string;
  title: string;
  folderId: string | null;
  pinnedAt: string | null;
  deletedAt: string | null;
  updatedAt: string;
  createdAt: string;
  previewKind?: 'markdown' | 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'binary' | 'link';
  version?: number;
  taskId?: string | null;
  runId?: string | null;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  url?: string;
  note?: string;
  excerpt?: string;
}

export interface WorkspaceFileEntry {
  accessible?: boolean;
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  sizeBytes: number;
  updatedAt: string;
}

export type MaterialTaskRole = 'input' | 'output' | 'reference';

export interface MaterialTaskLinkRecord {
  id: string;
  threadId: string;
  objectKind: SpaceItemKind;
  objectId: string;
  taskId: string;
  taskTitle: string;
  role: MaterialTaskRole;
  resourceVersion: number;
  currentVersion: number;
  versionChanged: boolean;
  taskStatus: string;
  origin: 'manual' | 'generated';
  createdAt: string;
}

export interface MaterialContextResult {
  kind: SpaceItemKind;
  id: string;
  currentVersion: number;
  tasks: MaterialTaskLinkRecord[];
  sources: Array<{
    id: string;
    authorKind: string;
    authorId: string;
    body: string;
    createdAt: string;
  }>;
  url?: string;
}

export interface MemberUsageSummary {
  lastDispatchStatus: DispatchAttemptStatus | null;
  memberId: string;
  workbenchDispatches: number;
  nativeTurns: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastActiveAt: string | null;
}

export interface DuolaBasePublicStatus {
  enabled: boolean;
  endpoint: string;
  hasToken: boolean;
  tokenSource: 'env' | 'settings' | 'codex_config' | 'mock' | 'none';
  consoleUrl: string;
}

export interface CompanionKeepalivePrefs {
  deepseekHarness: boolean;
  grokBot: boolean;
}

export interface CompanionKeepaliveNodeSync {
  nodeId: string;
  nodeName: string;
  online: boolean;
  ackedRevision: number | null;
  synced: boolean;
  ackedAt: string | null;
}

export interface CompanionKeepaliveStatus extends CompanionKeepalivePrefs {
  revision: number;
  updatedAt: string | null;
  localNodes: CompanionKeepaliveNodeSync[];
}

export const DEFAULT_COMPANION_KEEPALIVE: CompanionKeepalivePrefs = {
  deepseekHarness: false,
  grokBot: false
};

export function normalizeCompanionKeepalive(raw: unknown): CompanionKeepalivePrefs {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    deepseekHarness: Boolean(obj.deepseekHarness),
    grokBot: Boolean(obj.grokBot)
  };
}
export type SettingsTab = 'general' | 'members' | 'connectors' | 'vault' | 'schedules' | 'mobile';
export interface ProjectScriptConfig {
  id: string;
  name: string;
  command: string;
  runOnWorktreeCreate?: boolean;
  runOnSettle?: boolean;
  stopOnSettle?: boolean;
}
export interface ProjectIconConfig { name?: string; color?: string; }
export interface ProjectRecord {
  id: string;
  title: string;
  workspaceRoot: string | null;
  defaultEnvMode: 'local' | 'worktree';
  autoPull: boolean;
  startFromOrigin: boolean;
  defaultMemberId: string | null;
  defaultModel: { model: string; effort?: string } | null;
  scripts: ProjectScriptConfig[];
  icon: ProjectIconConfig | null;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ThreadTodoStatus = 'open' | 'done';

export interface ThreadTodoRecord {
  id: string;
  mainThreadId: string;
  title: string;
  status: ThreadTodoStatus;
  sourceThreadId?: string | null;
  sourceMessageId?: string | null;
  sourceLabel?: string | null;
  createdBy: 'user' | 'agent';
  position: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
}

export type PresetMateScope = 'personal_global' | 'project';
export type PresetActionStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'conflict';
export type PresetEvidenceLevel = 'confirmed' | 'inferred' | 'unknown' | 'static_hit' | 'context_check' | 'reproduced';
export type PresetCapabilityStatus = 'available' | 'readonly' | 'limited' | 'unsupported' | 'offline' | 'auth_required';

export interface PresetCapabilityEntry {
  connectorId: string;
  connectorName: string;
  service: string;
  capability: string;
  label: string;
  status: PresetCapabilityStatus;
  reason?: string;
}

export interface PresetGapNotice {
  sourceId: string;
  sourceLabel: string;
  kind: 'auth_required' | 'rate_limited' | 'offline' | 'unsupported' | 'incomplete_cursor' | 'read_only';
  summary: string;
}

export interface PresetMateManifest {
  id: 'kb-file-hygiene' | 'inbox-signal' | 'code-guard' | string;
  version: string;
  title: string;
  titleEn: string;
  description: string;
  scope: PresetMateScope;
  defaultModuleTitles: { metrics: string; actionList: string; digestList: string };
  supportedServices: string[];
  supportsLocalDirectories: boolean;
}

export interface PresetMateConfig {
  enabled: boolean;
  connectorIds: string[];
  localDirectories: string[];
  lookbackDays: number;
  intervalMinutes: number;
  collapsed: boolean;
  collapsedModules: Record<string, boolean>;
}

export interface PresetMateInstanceRecord {
  id: string;
  presetId: string;
  title: string;
  scope: PresetMateScope;
  projectId: string | null;
  threadId: string | null;
  status: 'active' | 'paused' | 'disabled' | 'auth_required' | 'degraded';
  config: PresetMateConfig;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  coverageSummary: string;
  pendingCount: number;
  unknownCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PresetMateActionRecord {
  id: string;
  cardId: string;
  instanceId: string;
  actionType: string;
  label: string;
  status: PresetActionStatus;
  reversible: boolean;
  rolledBack: boolean;
  atomicConditional: boolean;
  capabilityStatus: PresetCapabilityStatus;
  disabledReason?: string;
  targetSummary: string;
  payload: Record<string, unknown>;
  receipt: Record<string, unknown> | null;
  error: string | null;
  updatedAt: string;
}

export interface PresetMateCardRecord {
  id: string;
  instanceId: string;
  presetVersion: string;
  connectorId: string;
  externalObjectId: string;
  ruleKey: string;
  evidenceVersion: string;
  moduleKind: 'action_list' | 'digest_list';
  severity: 'high' | 'medium' | 'low';
  evidenceLevel: PresetEvidenceLevel;
  title: string;
  summary: string;
  sourceLabel: string;
  details: Record<string, unknown>;
  state: 'open' | 'ignored' | 'resolved' | 'conflict' | 'archived';
  createdAt: string;
  updatedAt: string;
  actions: PresetMateActionRecord[];
}

export interface PresetMateAutoRuleRecord {
  id: string;
  instanceId: string;
  connectorId: string;
  actionType: string;
  ruleKey: string;
  label: string;
  enabled: boolean;
  presetVersion: string;
  createdAt: string;
}

export interface PresetMateDashboardView {
  instance: PresetMateInstanceRecord;
  manifest: PresetMateManifest;
  metrics: Array<{ key: string; label: string; value: number | string; tone?: 'neutral' | 'warn' | 'bad' }>;
  actionCards: PresetMateCardRecord[];
  digestCards: PresetMateCardRecord[];
  digestDefaultVisible: number;
  digestTotalCount: number;
  capabilities: PresetCapabilityEntry[];
  gaps: PresetGapNotice[];
  autoRules: PresetMateAutoRuleRecord[];
  pendingCandidatesCount: number;
  checking?: boolean;
  sources?: Array<{ id: string; name: string; service: string; state: 'ready' | 'unavailable' | 'unsupported' | 'disabled'; checkedCount: number; hasMore: boolean; detail?: string; detailEn?: string }>;
  labels?: Record<string, string>;
}
