import type {
  PresetCapabilityEntry,
  PresetEvidenceLevel,
  PresetGapNotice,
  PresetMateConfig,
  PresetMateInstanceRecord,
  PresetMateManifest,
  PresetCapabilityStatus,
  ToolPolicy
} from '../../shared/types.js';
import type { SpaceStore } from '../space.js';
import type { DuolaWorkDatabase } from '../db.js';

export interface PresetConnectorMeta {
  id: string;
  name: string;
  service: string;
  status: string;
  tools: Set<string>;
  error?: string;
}

export interface PresetDuolaBasePort {
  listConnectors: () => Promise<PresetConnectorMeta[]>;
  discoverConnectorTools: (connectorId: string) => Promise<Set<string>>;
  callConnector: (connectorId: string, toolName: string, args: Record<string, unknown>, policy: ToolPolicy) => Promise<any>;
}

export interface PresetCursorState {
  sourceKey: string;
  cursorValue: string;
  pendingCandidates: PresetScanCandidate[];
  coverage: Record<string, unknown>;
}

export interface PresetProposedAction {
  actionType: string;
  label: string;
  reversible: boolean;
  atomicConditional: boolean;
  capabilityStatus: PresetCapabilityStatus;
  disabledReason?: string;
  targetSummary: string;
  payload: Record<string, unknown>;
}

export interface PresetScanCandidate {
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
  actions?: PresetProposedAction[];
  reminderAt?: string;
}

export interface PresetScanBudget {
  maxItems: number;
  maxBytes: number;
  maxToolCalls: number;
  deadlineMs: number;
}

export interface PresetScanContext {
  instance: PresetMateInstanceRecord;
  db: DuolaWorkDatabase;
  space: SpaceStore;
  duolabase: PresetDuolaBasePort;
  connectors: PresetConnectorMeta[];
  budget: PresetScanBudget;
  toolCallsUsed: number;
  bytesRead: number;
  getCursor: (sourceKey: string) => PresetCursorState;
  saveCursor: (state: PresetCursorState) => void;
  overBudget: () => boolean;
  canStillRun: () => boolean;
}

export interface PresetScanOutput {
  candidates: PresetScanCandidate[];
  gaps: PresetGapNotice[];
  coverageSummary: string;
  stageAStats: Record<string, unknown>;
}

export interface PresetActionContext {
  instance: PresetMateInstanceRecord;
  actionId: string;
  card: {
    id: string;
    connectorId: string;
    externalObjectId: string;
    ruleKey: string;
    evidenceVersion: string;
    details: Record<string, unknown>;
  };
  actionType: string;
  payload: Record<string, unknown>;
  beforeState: Record<string, unknown>;
  duolabase: PresetDuolaBasePort;
  db: DuolaWorkDatabase;
  canContinue: () => boolean;
}

export type PresetExecOutcome =
  | { status: 'succeeded'; receipt: Record<string, unknown>; beforeState?: Record<string, unknown>; resolveCard?: boolean }
  | { status: 'conflict'; error: string; receipt?: Record<string, unknown> }
  | { status: 'unknown'; error: string; receipt?: Record<string, unknown> }
  | { status: 'failed'; error: string };

export type PresetReadBackOutcome =
  | { state: 'applied'; receipt: Record<string, unknown> }
  | { state: 'not_applied'; reason?: string }
  | { state: 'still_unknown'; error: string };

export interface PresetMatePlugin {
  readonly manifest: PresetMateManifest;
  probeCapabilities(input: {
    config: PresetMateConfig;
    connectors: PresetConnectorMeta[];
    projectRoot?: string | null;
  }): { capabilities: PresetCapabilityEntry[]; gaps: PresetGapNotice[] };
  scanStageA(ctx: PresetScanContext): Promise<PresetScanOutput>;
  executeAction(ctx: PresetActionContext): Promise<PresetExecOutcome>;
  readBackAction?(ctx: PresetActionContext): Promise<PresetReadBackOutcome>;
  rollbackAction?(ctx: PresetActionContext & { receipt: Record<string, unknown> }): Promise<{ ok: boolean; receipt?: Record<string, unknown>; error?: string }>;
}
