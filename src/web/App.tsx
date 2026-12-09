import { ProjectThreads } from './ProjectThreads.js';
import { MateTabBar, type WingDeliverableItem } from './MateTabBar.js';
import type { ProjectRecord, SettingsTab, MemberQuotaSnapshot, ThreadLiveStatus, ThreadTodoRecord, PresetMateInstanceRecord, PresetMateManifest } from '../shared/types.js';
import { mobileRuntime, useWorkbenchMedia } from './lib/mobile-runtime.js';
import { MobileSheet } from './lib/mobile-sheet.js';
import type { MobileTarget } from '../shared/notification-types.js';
import { ViewCache, ViewCacheContext, useViewCache, useViewData } from './view-cache.js';
import { Toaster } from 'sonner';
import { ComposerSettings, NativeWorkspaceAction, type ComposerMode } from './NativeConversationControls.js';
import { WorkMateTaskCard, workMateRequest } from './WorkMatePanel.js';
import type { DelegationView } from './DelegationPanel.js';
import { ThreadStatusHud, MobileHudStrip } from './ThreadStatusHud.js';
import { WorkMateBriefBar, WorkMateRemember } from './WorkMateBrief.js';
import { ReplyIcon, WorkMateForward } from './WorkMateForward.js';
import type { WorkMateConflict } from './WorkMateConflicts.js';
import type { MessageRelayMeta, WorkMateFlowRecord, WorkMateRecord, WorkMateWatchRecord } from '../shared/types.js';
import { localizeOutcomeLabel, outcomeStatus } from '../shared/task-progress.js';
import { readableTurnFailure } from '../shared/turn-timeout.js';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  FolderArchive,
  FolderOpen,
  GitFork,
  ImagePlus,
  KeyRound,
  Link2,
  ListTodo,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plug,
  Plus,
  QrCode,
  Search,
  Settings,
  Sparkles,
  Square,
  Sun,
  Trash2,
  Users,
  X
} from 'lucide-react';
import {
  DEFAULT_MATE_TITLE,
  canSelectWorkspaceDirectory,
  type ArtifactRecord,
  type ArtifactVersionRecord,
  type ClarificationCardData,
  type DuolaBasePublicStatus,
  type ExecutionNodeRecord,
  type HandoffNoticeMeta,
  type MemberRecord,
  type SpaceFolderRecord,
  type SpaceItemKind,
  type SpaceItemView,
  type StepReviewRecord,
  type StepSubmissionRecord,
  type TaskRecord,
  type TaskRunRecord,
  type TaskStepRecord,
  type ThreadMessageRecord,
  type ThreadRecord,
  type ThreadQueueSnapshot,
  type ToolTraceItem,
  type TurnActivity,
  type TurnApproval,
  type TurnPhase
} from '../shared/types.js';
import { ColumnDivider, WorkbenchColumns } from './WorkbenchColumns.js';
import { AgentAvatar, BrandLogo } from './AgentAvatar.js';
import { ComposerQuota } from './AntigravityQuota.js';
import {
  CollaborationSpacePanel,
  type CollaborationSpaceTab,
  type SpaceReferenceChip,
  type SpaceTaskSummary,
  type WorkbenchNavPage
} from './CollaborationSpacePanel.js';
import {
  copyText,
  MarkdownView,
  triggerMediaDownload,
  type MarkdownImageActions,
  type MarkdownSpaceResolver
} from './markdown.js';
import { Button } from './components/ui/button.js';
import { Frame, FramePanel } from './components/ui/frame.js';
import { EmptyThreadWelcome } from './components/EmptyThreadWelcome.js';
import { useI18n, type Locale } from './lib/i18n.js';
import { Menu as ToolbarMenu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';

import { openMaterialPopout } from './lib/popout.js';
const pendingApprovalsUrl = (threadId: string) => '/api/v2/approvals?status=pending&threadId=' + encodeURIComponent(threadId);

const ConnectorsPage = React.lazy(() =>
  import('./ConnectorsPage.js').then((m) => ({ default: m.ConnectorsPage }))
);
const MobileControl = React.lazy(() => import('./MobileControl.js'));
const workbenchLink = new URLSearchParams(location.search);
function revealCard(cardId: string, tries = 30) {
  const card = document.getElementById(cardId);
  if (card) {
    card.scrollIntoView({ block: 'center' });
    card.focus({ preventScroll: true });
  } else if (tries > 0) setTimeout(() => revealCard(cardId, tries - 1), 100);
}
const MembersUsagePage = React.lazy(() =>
  import('./MembersUsagePage.js').then((m) => ({ default: m.MembersUsagePage }))
);
const SettingsPage = React.lazy(() => import('./SettingsPage.js'));
const SchedulesPage = React.lazy(() =>
  import('./SchedulesPage.js').then((m) => ({ default: m.SchedulesPage }))
);
const VaultPage = React.lazy(() =>
  import('./VaultPage.js').then((m) => ({ default: m.VaultPage }))
);
const HtmlRenderFrame=React.lazy(()=>import('./HtmlRenderFrame.js'));
const PlanCard = React.lazy(() => import('./PlanCard.js'));
const ThreadSearchResults=React.lazy(()=>import('./ThreadSearchResults.js'));
const DelegationPanel=React.lazy(()=>import('./DelegationPanel.js'));
const ThreadProjectBar = React.lazy(() => import('./ThreadProjectBar.js'));
import type {PullRequestTarget} from './ThreadProjectBar.js';
const WorkspaceHint = React.lazy(()=>import('./WorkspaceDirectoryDialog.js').then(module=>({default:module.WorkspaceHint})));
const ConversationControls = React.lazy(() => import('./ConversationControls.js'));
const TurnActivityOrb = React.lazy(() => import('./TurnActivityOrb.js').catch(() => ({ default: () => null })));
const PresetMateDashboard = React.lazy(() => import('./PresetMateDashboard.js'));

interface TaskWithLatestRun extends TaskRecord {
  executionThreadId: string;
  slotQueued?: boolean;
  latestRun: TaskRunRecord | null;
}

interface ThreadSpaceData {
  folders: SpaceFolderRecord[];
  items: SpaceItemView[];
  trash: SpaceItemView[];
  tasks: SpaceTaskSummary[];
  workMateConflicts?: WorkMateConflict[];
}
const emptySpace: ThreadSpaceData = { folders: [], items: [], trash: [], tasks: [] };

interface EnrichedStep extends TaskStepRecord {
  submissions: StepSubmissionRecord[];
  reviews: StepReviewRecord[];
}

type MainViewMode = 'thread' | 'task' | 'archive' | 'settings' | WorkbenchNavPage;

interface PendingNewThread {
  tempId: string;
  title: string;
  activeOwnerMemberId: string;
  status: 'creating' | 'failed' | 'canceled';
  errorMessage?: string;
  preferredMemberId?: string;
  projectId?: string;
  workspaceStrategy?: 'root' | 'worktree';
}

function isPendingThreadId(id: string): boolean {
  return id.startsWith('__pending_new_');
}

const THREAD_SEEN_KEY = 'dw2-thread-seen-v1';

function formatShortTime(iso: string, locale: 'zh' | 'en'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return locale === 'en' ? 'Yest' : '昨天';
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

interface DesktopBridge {
  isDesktop?: boolean;
  chooseDirectory?: (defaultPath?: string) => Promise<string | null>;
  revealInFolder?: (filePath: string) => Promise<{ ok?: boolean; error?: string }>;
  setTheme?: (theme: 'light' | 'dark') => Promise<unknown>;
  setActiveThread?: (threadId: string) => void;
  showNotification?: (notice: unknown) => Promise<unknown>;
  onOpenNotice?: (callback: (payload: { threadId?: string; cardId?: string }) => void) => () => void;
}

const workspaceToolLabels: Record<string, { zh: string; en: string }> = {
  connector_list: { zh: '查看连接', en: 'List connectors' },
  connector_discover: { zh: '查找工具', en: 'Discover tools' },
  connector_check: { zh: '检查连接', en: 'Check connector' },
  connector_call: { zh: '调用服务', en: 'Call tool' },
  vault_list: { zh: '查看凭证', en: 'List secrets' },
  vault_http_proxy: { zh: '请求服务', en: 'HTTP proxy' },
  experience_suggest: { zh: '查找经验', en: 'Search insights' },
  memory_recall: { zh: '查找记忆', en: 'Recall memory' },
  experience_read: { zh: '读取经验', en: 'Read insight' },
  space_list_materials: { zh: '查看资料', en: 'List materials' },
  space_read_material: { zh: '读取资料', en: 'Read material' },
  space_create_folder: { zh: '新建目录', en: 'Create folder' },
  space_save_file: { zh: '保存文件', en: 'Save file' },
  space_save_document: { zh: '保存文档', en: 'Save document' },
  space_save_link: { zh: '保存链接', en: 'Save link' },
  space_move_item: { zh: '移动资料', en: 'Move material' },
  space_upload_to_connector: { zh: '上传文件', en: 'Upload file' },
  chat_attach_image: { zh: '添加图片', en: 'Attach image' }
};

function formatToolTraceRow(item: ToolTraceItem, locale: Locale) {
  const en = locale === 'en';
  const name = item.name.trim();
  const summary = item.summary?.trim() || '';
  const raw = summary && summary !== name ? name + ' — ' + summary : name;
  const defaultLabel = en ? 'Run tool' : '调用工具';
  let label = defaultLabel;
  let detail = summary || name;
  const toolKey = name.replace(/^Run\s+/i, '').replace(/^mcp[_:]+/i, '').replace(/^(?:duolabase|duolawork-space)[_:]+/i, '');
  if (Object.hasOwn(workspaceToolLabels, toolKey)) {
    label = en ? workspaceToolLabels[toolKey].en : workspaceToolLabels[toolKey].zh;
    detail = summary;
  } else if (/ on Web$/i.test(name) || /^(websearch|google_web_search|联网检索)$/i.test(name)) {
    label = en ? 'Web search' : '搜索网页';
    detail = summary || name.replace(/ on Web$/i, '');
  } else if (/^(File |read(?:_file)?$|view_file$|读取文件$)/i.test(name)) {
    label = en ? 'Read file' : '读取文件';
    detail = summary || name.replace(/^File /, '');
  } else if (/^(edit|write|replace|apply_patch|编辑文件|写入文件)/i.test(name)) {
    label = en ? 'Edit file' : '编辑文件';
  } else if (/^(grep|rg|find|fd)\b/i.test(name)) {
    label = en ? 'Search files' : '检索文件';
  } else if (/^(imageGeneration|生成图片)$/i.test(name)) {
    label = en ? 'Generate image' : '生成图片';
  } else if (/^(执行命令|exec_command|run_shell_command|python3?|node|bash|sh|zsh|curl|git|npm|pnpm|yarn|ls|cat|sed|awk|mkdir|rm|cp|mv)\b/i.test(name) || name === '执行命令') {
    label = en ? 'Run command' : '执行命令';
  }
  if (detail === label || (detail === name && label !== defaultLabel && !/\s/.test(name))) detail = '';
  if (label === defaultLabel && !summary) detail = detail.replace(/^Run mcp_/, '').replace(/^duolawork-space_space_/, 'space_');
  if ((label === '读取文件' || label === '编辑文件' || label === 'Read file' || label === 'Edit file') && detail.length > 56 && detail.includes('/')) {
    detail = '…/' + detail.split('/').filter(Boolean).slice(-2).join('/');
  }
  return { label, detail, raw };
}

function ToolTraceRow({ item, locale }: { item: ToolTraceItem; locale: Locale }) {
  const [open, setOpen] = useState(false);
  const row = formatToolTraceRow(item, locale);
  const en = locale === 'en';
  const state = item.status === 'error'
    ? (en ? 'Incomplete' : '未完成')
    : item.status === 'running'
      ? (en ? 'Running' : '进行中')
      : (en ? 'Completed' : '已完成');
  const contents = <>
    <span className="turn-tool-mark" role="img" aria-label={state}>
      {item.status === 'done' ? <Check size={13} /> : item.status === 'error' ? <X size={12} /> : <Clock size={12} />}
    </span>
    <strong className="turn-tool-label">{row.label}</strong>
    {row.detail && <span className="turn-tool-detail">{row.detail}</span>}
  </>;
  return <div className={`turn-tool-item status-${item.status}`}>
    {row.detail || row.raw !== row.label ? <>
      <button type="button" className="turn-tool-row" aria-expanded={open} title={row.raw} onClick={() => setOpen(!open)}>
        {contents}
      </button>
      {open && <div className="turn-tool-full">{row.raw}</div>}
    </> : <div className="turn-tool-row">{contents}</div>}
  </div>;
}

const phaseLabels: Record<TurnPhase, { zh: string; en: string }> = {
  processing: { zh: '正在处理', en: 'Processing' },
  thinking: { zh: '正在思考', en: 'Thinking' },
  executing: { zh: '正在执行', en: 'Executing' },
  writing: { zh: '正在回复', en: 'Writing' },
  queued: { zh: '正在排队', en: 'Queued' },
  waiting_reply: { zh: '等待回复', en: 'Waiting for reply' },
  waiting_approval: { zh: '等待你确认', en: 'Waiting for your approval' },
  reconnecting: { zh: '正在重连执行节点', en: 'Reconnecting node' }
};

function executionLabel(tool: ToolTraceItem | undefined, locale: Locale): string {
  const en = locale === 'en';
  switch (tool?.name.toLowerCase()) {
    case '执行命令': case 'bash': case 'run_shell_command': return en ? 'Running command' : '正在执行命令';
    case '编辑文件': case 'edit': case 'write': case 'write_file': return en ? 'Editing file' : '正在编辑文件';
    case 'read': case 'read_file': return en ? 'Reading file' : '正在读取文件';
    case '联网检索': case 'websearch': case 'google_web_search': return en ? 'Searching web' : '正在搜索';
    case 'imagegeneration': return en ? 'Generating image' : '正在生成图片';
    default: return en ? phaseLabels.executing.en : phaseLabels.executing.zh;
  }
}

function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const b = (window as unknown as { duolaworkDesktop?: DesktopBridge }).duolaworkDesktop;
  return b && b.isDesktop ? b : null;
}

function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(max-width: 768px)').matches || window.innerWidth <= 768;
  }
  return window.innerWidth <= 768;
}

function isSameSpaceSelection(
  a: { kind: SpaceItemKind; id: string } | null,
  b: { kind: SpaceItemKind; id: string } | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id;
}

function makeClientRequestId(threadId: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `msgreq:${threadId}:${rand}`;
}

const DEFAULT_DB_STATUS: DuolaBasePublicStatus = {
  enabled: true,
  endpoint: '',
  hasToken: false,
  tokenSource: 'none',
  consoleUrl: ''
};

function ComposerImage({ source, name }: { source: string; name: string }) {
  return <img src={useWorkbenchMedia(source)} alt={name} />;
}

export function App(props: { mobileSidebarFooter?: React.ReactNode; mobileWorkbenchName?: string }): React.JSX.Element {
  const [session, setSession] = useState(0);
  const cache = useMemo(() => new ViewCache(), [session]);
  const reset = useCallback(() => setSession(n => n + 1), []);
  return <ViewCacheContext.Provider value={cache}><Workbench key={session} resetSession={reset} {...(__DW_NATIVE_SHELL__ ? props : {})}/></ViewCacheContext.Provider>;
}

const threadUrl = (id: string) => '/api/v2/threads/'+encodeURIComponent(id);
type ThreadView = {messages: ThreadMessageRecord[]};
type DocumentView = {artifact: ArtifactRecord; versions: ArtifactVersionRecord[]};

declare const __DW_NATIVE_SHELL__: boolean;

function Workbench(props: { resetSession: () => void; mobileSidebarFooter?: React.ReactNode; mobileWorkbenchName?: string }): React.JSX.Element {
  const { resetSession } = props;
  const views = useViewCache();
  const { locale, toggleLocale, t, L } = useI18n();
  const [dark, setDark] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('dw2-theme');
      if (saved === 'dark') return true;
      if (saved === 'light') return false;
      return Boolean(__DW_NATIVE_SHELL__ && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    } catch {
      return false;
    }
  });
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [nodes, setNodes] = useState<ExecutionNodeRecord[]>([]);
  const [authState, setAuthState] = useState<{
    checked: boolean;
    authRequired: boolean;
    authenticated: boolean;
  }>({ checked: false, authRequired: false, authenticated: true });
  const hadSession = useRef(false);
  useLayoutEffect(() => {
    if (!authState.checked) return;
    if (authState.authenticated) hadSession.current = true;
    else if (hadSession.current) {hadSession.current = false; resetSession();}
  }, [authState, resetSession]);
  const [authTab, setAuthTab] = useState<'password' | 'code'>('password');
  const [authPassword, setAuthPassword] = useState<string>('');
  const [authCode, setAuthCode] = useState<string>('');
  const [authError, setAuthError] = useState<string>('');
  const [authSubmitting, setAuthSubmitting] = useState<boolean>(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [threadSearch, setThreadSearch] = useState<string>('');
  const [sidebarFilter, setSidebarFilter] = useState<'all' | 'running' | 'waiting'>('all');
  const seenInitializedRef = useRef<boolean>((() => {
    try { return Boolean(localStorage.getItem(THREAD_SEEN_KEY)); } catch { return false; }
  })());
  const [seenThreads, setSeenThreads] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem(THREAD_SEEN_KEY);
      return raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      return {};
    }
  });
  const [tasks, setTasks] = useState<TaskWithLatestRun[]>([]);
  const [duolabaseStatus, setDuolabaseStatus] = useState<DuolaBasePublicStatus>(DEFAULT_DB_STATUS);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [presetInstances, setPresetInstances] = useState<PresetMateInstanceRecord[]>([]);
  const [presetCatalog, setPresetCatalog] = useState<PresetMateManifest[]>([]);
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [archives, setArchives] = useState<Array<{ id: string; name: string }>>([]);
  const [cloudMode, setCloudMode] = useState(false);
  const [buildId, setBuildId] = useState<string>('dev');
  const [buildVersion, setBuildVersion] = useState<string>('4.3.4');
  const [hasDesktopDialog, setHasDesktopDialog] = useState<boolean>(() => Boolean(getDesktopBridge()));
  const [refreshingMembers, setRefreshingMembers] = useState<boolean>(false);

  // Unified center navigation: conversation, task detail, archive, or management pages
  const legacySettings = ['members', 'connectors', 'vault', 'schedules'];
  const [viewMode, setMainView] = useState<MainViewMode>(() => legacySettings.includes(workbenchLink.get('view') || '') ? 'settings' : 'thread');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(() => legacySettings.includes(workbenchLink.get('view') || '') ? workbenchLink.get('view') as SettingsTab : 'general');
  const setViewMode = (mode: MainViewMode) => {
    if (legacySettings.includes(mode)) { setSettingsTab(mode as SettingsTab); setMainView('settings'); }
    else setMainView(mode);
  };
  const [activeThreadId, setActiveThreadId] = useState<string>('');
  const controlsEnabled = Boolean(activeThreadId && !isPendingThreadId(activeThreadId));
  const queueUrl = threadUrl(activeThreadId) + '/queue';
  const { data: activeQueue, read: readQueue } = useViewData<ThreadQueueSnapshot>(queueUrl, 0, controlsEnabled);
  const { data: activeApprovals, read: readApprovals } = useViewData<{ approvals: TurnApproval[] }>(
    pendingApprovalsUrl(activeThreadId), 0, controlsEnabled
  );
  const refreshConversationControls = useCallback(() => {
    void readQueue(true).catch(() => {});
    void readApprovals(true).catch(() => {});
  }, [readQueue, readApprovals]);
  useEffect(refreshConversationControls, [refreshConversationControls]);
  const [messagesThreadId, setMessagesThreadId] = useState<string>('');
  const [messages, setMessages] = useState<ThreadMessageRecord[]>([]);
  const [streamingDeltas, setStreamingDeltas] = useState<Record<string, string>>({});
  const streamingDeltaSeqRef = useRef<Record<string, { seq: number; fromStart: boolean }>>({});
  const [streamingTools, setStreamingTools] = useState<Record<string, ToolTraceItem[]>>({});
  const toolEventCount = useRef(0);
  const toolSnapshots = useRef<Record<string, ToolTraceItem[]>>({});
  const [streamingActivity, setStreamingActivity] = useState<Record<string, TurnActivity>>({});
  const [resumingMessage, setResumingMessage] = useState<string | null>(null);
  const [streamDisconnected, setStreamDisconnected] = useState(!navigator.onLine);
  const [expandedToolMsgIds, setExpandedToolMsgIds] = useState<Record<string, boolean>>({});
  const [expandedHandoffIds, setExpandedHandoffIds] = useState<Record<string, boolean>>({});
  const [pendingHandoffPreviews, setPendingHandoffPreviews] = useState<
    Record<string, { meta?: HandoffNoticeMeta; state: 'loading' | 'ready' | 'error' }>
  >({});
  const [copiedHandoffId, setCopiedHandoffId] = useState<string | null>(null);
  const [inputDrafts, setInputDrafts] = useState<Record<string, string>>({});
  const [draftRefsByThread, setDraftRefsByThread] = useState<Record<string, SpaceReferenceChip[]>>({});
  const [sendingByThread, setSendingByThread] = useState<Record<string, boolean>>({});
  const [pendingNewThread, setPendingNewThread] = useState<PendingNewThread | null>(null);
  const [queuedPendingSendTempId, setQueuedPendingSendTempId] = useState<string | null>(null);
  const [clarifySelections, setClarifySelections] = useState<Record<string, Record<string, string[]>>>({});
  const [clarifyNotes, setClarifyNotes] = useState<Record<string, string>>({});
  const [editingThreadTitle, setEditingThreadTitle] = useState<boolean>(false);
  const [threadTitleDraft, setThreadTitleDraft] = useState<string>('');
  const [chatNotice, setChatNotice] = useState<string>('');
  const [undoArchiveThread, setUndoArchiveThread] = useState<{ id: string; title: string } | null>(null);
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);

  // Read-only archive viewer state
  const [activeArchiveId, setActiveArchiveId] = useState<string>('');
  const [archiveLoading, setArchiveLoading] = useState<boolean>(false);
  const [archiveDetail, setArchiveDetail] = useState<{
    archive: { id: string; name: string; topic?: string | null };
    messages: Array<{ id: string; authorName: string; body: string; createdAt: string }>;
    note?: string;
  } | null>(null);

  // Custom popover states
  const [switchingThreads, setSwitchingThreads] = useState<Set<string>>(() => new Set());
  const [mobileToolsOpen, setMobileToolsOpen] = useState<boolean>(false);
  const [delegationMode, setDelegationMode] = useState<'create' | 'manage' | null>(null);
  const composerNativeBack = useRef<(() => void) | null>(null);
  const [taskModalOpen, setTaskModalOpen] = useState<boolean>(false);
  const [todosByMainId, setTodosByMainId] = useState<Record<string, ThreadTodoRecord[]>>({});
  const [hudCollapsed, setHudCollapsed] = useState<boolean>(false);
  const [hudPopoverOpen, setHudPopoverOpen] = useState<boolean>(false);
  const [hudFocusToken, setHudFocusToken] = useState<number>(0);
  const [mobileHudOpen, setMobileHudOpen] = useState<boolean>(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState<boolean>(false);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const pendingScrollMsgRef = useRef<{ threadId: string; messageId: string } | null>(null);
  const followConversationRef = useRef(true);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commBodyRef = useRef<HTMLDivElement>(null);
  const [commBodyWidth, setCommBodyWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(0, window.innerWidth - 256) : 1280
  );
  const [mateRecords, setSidebarMates] = useState<WorkMateRecord[]>([]);
  const sidebarMates = useMemo(() => locale === 'en'
    ? mateRecords.map(mate => mate.isDefault && mate.thread.title === DEFAULT_MATE_TITLE
      ? { ...mate, thread: { ...mate.thread, title: 'Mate (default)' } }
      : mate)
    : mateRecords, [locale, mateRecords]);
  const [creatingMateFor, setCreatingMateFor] = useState('');
  const [openChatTask, setOpenChatTask] = useState<{ id: string; runId?: string } | null>(null);
  const chatTaskDetailRef = useRef<HTMLDivElement>(null);
  const taskNavigation = useRef(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mateInbox, setMateInbox] = useState<{ threadId: string; flows: WorkMateFlowRecord[] } | null>(null);
  const [familyWatches, setFamilyWatches] = useState<WorkMateWatchRecord[]>([]);
  const [briefEnrichmentEnabled, setBriefEnrichmentEnabled] = useState(true);
  const [expandedRelayIds, setExpandedRelayIds] = useState<Record<string, boolean>>({});
  const [newTaskThreadId, setNewTaskThreadId] = useState('');
  const taskDispatchRequest = useRef<{ signature: string; id: string } | null>(null);
  const [leadMenuOpen, setLeadMenuOpen] = useState<boolean>(false);

  // Task detail state
  const requestedRunRef = useRef<string | undefined>(undefined);
  const [activeTaskId, setActiveTaskId] = useState<string>('');
  const [taskDetail, setTaskDetail] = useState<{
    task: TaskRecord & { mainThreadId?: string; executionThreadId?: string };
    runs: TaskRunRecord[];
    activeRun: TaskRunRecord | null;
    steps: EnrichedStep[];
  } | null>(null);

  // Multi-tab Collaboration Space state (closed by default on mobile viewports <= 768px so chat & send button stay unobstructed!)
  const [spaceOpen, setSpaceOpen] = useState<boolean>(() => !isMobileViewport());
  const [wideSpace, setWideSpace] = useState<boolean>(false);
  const [pullRequestRequest, setPullRequestRequest] = useState<PullRequestTarget | null>(null);
  const [spaceTab, setSpaceTab] = useState<CollaborationSpaceTab>('documents');
  const [spaceSelection, updateSpaceSelection] = useState<{ kind: SpaceItemKind; id: string } | null>(null);
  const [spaceData, setSpaceData] = useState<{ threadId: string; data: ThreadSpaceData } | null>(null);
  const [spaceLoadError, setSpaceLoadError] = useState('');
  const [threadLoadError, setThreadLoadError] = useState('');
  const spaceRequest = useRef(0);
  const threadRequest = useRef(0);
  const activeMate = sidebarMates.find(mate => mate.thread.id === activeThreadId);
  const mainThreadId = activeMate?.mainThreadId ?? activeThreadId;
  const mainThread = threads.find(thread => thread.id === mainThreadId);
  const familyMates = sidebarMates.filter(mate => mate.mainThreadId === mainThreadId);
  const hasActiveCollaboration = activeThreadId !== mainThreadId || familyMates.length > 1 || familyMates.some(item => !item.isDefault) || familyWatches.length > 0;
  const spaceThreadId = (viewMode === 'task' ? taskDetail?.task.mainThreadId ?? taskDetail?.task.sourceThreadId : mainThreadId) || '';
  const requestedSpaceThread = useRef(spaceThreadId);
  useLayoutEffect(() => {
    requestedSpaceThread.current = spaceThreadId;
  }, [spaceThreadId]);
  const hasLoadedSpace = spaceData?.threadId === spaceThreadId;
  const materialsState = hasLoadedSpace ? 'ready' : spaceThreadId && spaceLoadError === spaceThreadId ? 'error' : 'loading';
  const { folders: spaceFolders, items: spaceItems, trash: spaceTrash, tasks: spaceTasks } =
    (hasLoadedSpace && spaceData?.data) || emptySpace;

  // Active document editor state
  const [artifact, setArtifact] = useState<ArtifactRecord | null>(null);
  const [versions, setVersions] = useState<ArtifactVersionRecord[]>([]);
  const [docDraft, setDocDraft] = useState<string>('');
  const [docEditing, setDocEditing] = useState<boolean>(false);
  const [docNotice, setDocNotice] = useState<string>('');

  const documentEditingRef = useRef(false);
  documentEditingRef.current = docEditing;
  const hasUnsavedWorkRef = useRef(false);
  const selectionRef = useRef(spaceSelection);
  const loadedDocument = useRef<string | null>(null);
  const documentRequest = useRef(0);
  const taskRequest = useRef(0);
  const [taskReadFailed, setTaskReadFailed] = useState(false);
  const setSpaceSelection = useCallback((next: typeof spaceSelection) => {
    if (
      isSameSpaceSelection(selectionRef.current, next) &&
      (!next || next.kind !== 'document' || loadedDocument.current === next.id)
    ) {
      return;
    }
    const cached = next?.kind === 'document' ? views.peek<DocumentView>('/api/v2/artifacts/'+encodeURIComponent(next.id)) : undefined;
    loadedDocument.current = cached?.artifact.id ?? null;
    documentRequest.current++;
    selectionRef.current = next;
    updateSpaceSelection(next);
    setArtifact(cached?.artifact ?? null);
    setVersions(cached?.versions ?? []);
    setDocDraft(cached?.artifact.content ?? '');
    setDocNotice('');
    setDocEditing(false);
  }, []);

  // Inline AI-native task assignment state inside conversation
  const [newTaskTitle, setNewTaskTitle] = useState<string>('');
  const [newTaskKind, setNewTaskKind] = useState<'once' | 'scheduled'>('once');
  const [newTaskLeadId, setNewTaskLeadId] = useState<string>('');
  const [waitingReplies, setWaitingReplies] = useState<Record<string,string>>({});
  const updateWaitingReply = (runId: string, reply: string) => setWaitingReplies(old => ({...old,[runId]:reply}));
  const [draftImagesByThread, setDraftImagesByThread] = useState<
    Record<string, Array<{ id: string; name: string; url: string }>>
  >({});
  hasUnsavedWorkRef.current =
    (docEditing && artifact !== null && docDraft !== artifact.content) ||
    Object.values(inputDrafts).some((v) => v.trim().length > 0) ||
    Object.values(draftRefsByThread).some((refs) => refs.length > 0) ||
    Object.values(draftImagesByThread).some((imgs) => imgs.length > 0);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsavedWorkRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);
  const [uploadingChatImages, setUploadingChatImages] = useState<boolean>(false);
  const [spaceFocusFolderReq, setSpaceFocusFolderReq] = useState<{
    threadId: string | null;
    folderId: string | null;
    seq: number;
  } | null>(null);
  useEffect(() => {
    setSpaceFocusFolderReq(request => request?.threadId === activeThreadId ? request : null);
  }, [activeThreadId]);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerFileRef = useRef<HTMLInputElement | null>(null);
  const composerImageRef = useRef<HTMLInputElement | null>(null);
  const composerCameraRef = useRef<HTMLInputElement | null>(null);
  const activeThreadIdRef = useRef<string>('');
  const deletingTaskIdRef = useRef<string | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const chatNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingClientReqByThreadRef = useRef<Record<string, { key: string; text: string }>>({});
  const lastSseEventIdRef = useRef<string>('');
  const sseBootIdRef = useRef<string | null>(null);
  const sseBuildIdRef = useRef<string | null>(null);
  const sseHadDisconnectRef = useRef<boolean>(false);
  const pendingNewThreadRef = useRef<PendingNewThread | null>(null);
  const sidebarOpenedByBack = useRef(false);
  const pendingThreadSeqRef = useRef(0);
  const pendingCreateAbortRef = useRef<AbortController | null>(null);
  const pendingQueuedSendRef = useRef<
    Record<
      string,
      {
        rawDraftValue: string;
        savedRefs: SpaceReferenceChip[];
        savedImages: Array<{ id: string; name: string; url: string }>;
        text: string;
      } | null
    >
  >({});

  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
    if (activeThreadId && !isPendingThreadId(activeThreadId)) {
      try { sessionStorage.setItem('dw2-thread', activeThreadId); } catch { /* Storage is optional. */ }
    }
  }, [activeThreadId]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const handleMq = (ev: MediaQueryListEvent) => {
      if (ev.matches) {
        setSpaceOpen(false);
      }
    };
    mq.addEventListener?.('change', handleMq);
    return () => mq.removeEventListener?.('change', handleMq);
  }, []);

  const showChatNotice = useCallback(
    (msg: string, undoThread?: { id: string; title: string } | null) => {
      if (chatNoticeTimerRef.current) clearTimeout(chatNoticeTimerRef.current);
      setChatNotice(msg);
      setUndoArchiveThread(undoThread ?? null);
      if (msg) {
        chatNoticeTimerRef.current = setTimeout(() => {
          setChatNotice('');
          setUndoArchiveThread(null);
        }, undoThread ? 5500 : 3200);
      }
    },
    []
  );

  const resetTransientMenus = useCallback(() => {
    setTaskModalOpen(false);
    setEditingThreadTitle(false);
    setMobileToolsOpen(false);
    setDelegationMode(null);
    setLeadMenuOpen(false);
    setConfirmDeleteTaskId(null);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    if (!__DW_NATIVE_SHELL__) {
      try {
        localStorage.setItem('dw2-theme', dark ? 'dark' : 'light');
      } catch {
        // ignore storage errors
      }
    }
    const bridge = getDesktopBridge();
    if (bridge?.setTheme) {
      void bridge.setTheme(dark ? 'dark' : 'light').catch(() => {});
    } else if (authState.checked && authState.authenticated && !cloudMode && !mobileRuntime()) {
      void fetch('/api/v2/desktop/theme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: dark ? 'dark' : 'light' })
      }).catch(() => {});
    }
  }, [dark, cloudMode, authState.checked, authState.authenticated]);

  useEffect(() => {
    if (!__DW_NATIVE_SHELL__ || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onScheme = (ev: MediaQueryListEvent) => {
      try {
        if (localStorage.getItem('dw2-theme') === null) setDark(ev.matches);
      } catch {
        setDark(ev.matches);
      }
    };
    mq.addEventListener?.('change', onScheme);
    return () => mq.removeEventListener?.('change', onScheme);
  }, []);

  const { data: sidebarQuota } = useViewData<{ quotas: Record<string, MemberQuotaSnapshot> }>('/api/v2/members/quotas', 180000, authState.checked && authState.authenticated);
  const lowQuota = Object.values(sidebarQuota?.quotas ?? {}).some(quota => quota.status === 'ok' && quota.groups.some(group =>
    group.buckets.some(bucket => bucket.remainingFraction !== null && bucket.remainingFraction <= .2)));
  const [updateAvailable, setUpdateAvailable] = useState(false);
  useEffect(() => {
    const update = () => setUpdateAvailable(document.documentElement.dataset.dwUpdateAvailable === 'true');
    update();
    window.addEventListener('dw-update-state', update);
    return () => window.removeEventListener('dw-update-state', update);
  }, []);

  const memberById = useMemo(() => {
    const map = new Map<string, MemberRecord>();
    for (const m of members) map.set(m.id, m);
    return map;
  }, [members]);

  const activeThread = useMemo(() => {
    if (pendingNewThread && activeThreadId === pendingNewThread.tempId) {
      return {
        id: pendingNewThread.tempId,
        projectId: pendingNewThread.projectId || 'default',
        workspacePath: null,
        title: pendingNewThread.title,
        activeOwnerMemberId: pendingNewThread.activeOwnerMemberId,
        boundArtifactId: null,
        status: 'active',
        pinnedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      } satisfies ThreadRecord;
    }
    if (!activeMate) return mainThread ?? null;
    return activeMate.thread;
  }, [activeThreadId, activeMate, mainThread, pendingNewThread]);

  const delegationThreadId = viewMode === 'thread' && activeThread && !isPendingThreadId(activeThread.id)
    ? activeThread.id : '';
  const { data: delegations, read: readDelegations } = useViewData<DelegationView>(
    threadUrl(delegationThreadId) + '/delegations', 15000, Boolean(delegationThreadId)
  );
  const activeDelegations = delegations?.active ?? 0;
  useEffect(() => {
    if (!delegationThreadId) return;
    void readDelegations(true).catch(() => {});
    const onChanged = (event: Event) => {
      const threadId = (event as CustomEvent<{ threadId?: string }>).detail?.threadId;
      if (!threadId || threadId === delegationThreadId) void readDelegations(true).catch(() => {});
    };
    const refreshVisible = () => {
      if (!document.hidden) void readDelegations(true).catch(() => {});
    };
    window.addEventListener('dw-delegations-updated', onChanged);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.removeEventListener('dw-delegations-updated', onChanged);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [delegationThreadId, readDelegations]);
  useEffect(() => {
    if (!activeDelegations) return;
    const timer = setInterval(() => {
      if (!document.hidden) void readDelegations(true).catch(() => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [activeDelegations, readDelegations]);

  const manageDelegations = () => {
    setHudPopoverOpen(false);
    setMobileHudOpen(false);
    setDelegationMode('manage');
  };
  const delegationStatus = delegations && activeDelegations > 0
    ? { active: activeDelegations, total: delegations.tasks.length, onManage: manageDelegations } : undefined;
  const canOpenDelegations = Boolean(delegations && !delegations.parentThreadId &&
    (delegations.canDelegate || delegations.tasks.length > 0));

  const allExistingShortIds = useMemo(() => {
    const set = new Set<string>();
    for (const thread of threads) {
      if (thread.shortId) set.add(thread.shortId.toLowerCase());
    }
    for (const mate of sidebarMates) {
      if (mate.thread.shortId) set.add(mate.thread.shortId.toLowerCase());
    }
    return set;
  }, [threads, sidebarMates]);

  const visibleThreads = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter((t) => {
      const owner = memberById.get(t.activeOwnerMemberId)?.name || '';
      return t.title.toLowerCase().includes(q) ||
        (t.shortId?.toLowerCase().includes(q) ?? false) ||
        owner.toLowerCase().includes(q) ||
        sidebarMates.some(mate => mate.mainThreadId === t.id && (
          mate.thread.title.toLowerCase().includes(q) ||
          (mate.thread.shortId?.toLowerCase().includes(q) ?? false)
        ));
    });
  }, [threads, threadSearch, memberById, sidebarMates]);

  const threadSummariesById = useMemo(() => {
    const matesByMain = new Map<string, WorkMateRecord[]>();
    for (const mate of sidebarMates) {
      const list = matesByMain.get(mate.mainThreadId) ?? [];
      list.push(mate);
      matesByMain.set(mate.mainThreadId, list);
    }
    const map = new Map<string, {
      mates: WorkMateRecord[];
      mainLive: ThreadLiveStatus;
      waitingMate?: WorkMateRecord;
      runningMate?: WorkMateRecord;
      watchingMate?: WorkMateRecord;
      isRunning: boolean;
      isWaiting: boolean;
      dotState: 'wait' | 'run' | 'watch' | 'done' | 'idle';
    }>();
    const mateStatusOf = (mate: WorkMateRecord): ThreadLiveStatus =>
      mate.activity ?? mate.thread.liveStatus ?? 'idle';

    for (const t of threads) {
      const mates = matesByMain.get(t.id) ?? [];
      const mainLive: ThreadLiveStatus = t.liveStatus ?? 'idle';
      const waitingMate = mates.find(m => mateStatusOf(m) === 'waiting_approval');
      const runningMate = mates.find(m => mateStatusOf(m) === 'running') ?? mates.find(m => mateStatusOf(m) === 'queued');
      const watchingMate = mates.find(m => mateStatusOf(m) === 'watching');
      const isRunning = mainLive === 'running' || mainLive === 'queued' || Boolean(runningMate);
      const isWaiting = mainLive === 'waiting_approval' || Boolean(waitingMate);
      const hasUnseen = seenInitializedRef.current && t.id !== mainThreadId && (
        t.updatedAt > (seenThreads[t.id] || '') ||
        mates.some(m => m.thread.updatedAt > (seenThreads[m.thread.id] || ''))
      );
      const dotState: 'wait' | 'run' | 'watch' | 'done' | 'idle' =
        mainLive === 'waiting_approval' ? 'wait'
          : (mainLive === 'running' || mainLive === 'queued') ? 'run'
            : (mainLive === 'watching' || Boolean(watchingMate)) ? 'watch'
              : hasUnseen ? 'done' : 'idle';
      map.set(t.id, { mates, mainLive, waitingMate, runningMate, watchingMate, isRunning, isWaiting, dotState });
    }
    return map;
  }, [threads, sidebarMates, mainThreadId, seenThreads]);

  const { runningCount, waitingCount, urgentIds, sidebarThreads } = useMemo(() => {
    const personalPresetThreadIds = new Set(presetInstances.filter(p => p.scope === 'personal_global' && p.threadId).map(p => p.threadId!));
    const projectVisible = visibleThreads.filter(t => !personalPresetThreadIds.has(t.id));
    let run = 0;
    let wait = 0;
    const urgent = new Set<string>();
    for (const t of projectVisible) {
      const s = threadSummariesById.get(t.id);
      if (s?.isRunning) run += 1;
      if (s?.isWaiting) wait += 1;
      if (s?.isRunning || s?.isWaiting) urgent.add(t.id);
    }
    const filtered = sidebarFilter === 'running'
      ? projectVisible.filter(t => threadSummariesById.get(t.id)?.isRunning)
      : sidebarFilter === 'waiting'
        ? projectVisible.filter(t => threadSummariesById.get(t.id)?.isWaiting)
        : projectVisible;
    return { runningCount: run, waitingCount: wait, urgentIds: urgent, sidebarThreads: filtered };
  }, [visibleThreads, presetInstances, threadSummariesById, sidebarFilter]);

  useEffect(() => {
    if (viewMode !== 'thread' || !activeThread || isPendingThreadId(activeThread.id)) return;
    setSeenThreads(prev => {
      const next = { ...prev };
      let changed = false;
      if (next[activeThread.id] !== activeThread.updatedAt) {
        next[activeThread.id] = activeThread.updatedAt;
        changed = true;
      }
      if (mainThread && next[mainThread.id] !== mainThread.updatedAt) {
        next[mainThread.id] = mainThread.updatedAt;
        changed = true;
      }
      if (!changed) return prev;
      try { localStorage.setItem(THREAD_SEEN_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [viewMode, activeThread?.id, activeThread?.updatedAt, mainThread?.id, mainThread?.updatedAt]);

  const serviceScope = (status: DuolaBasePublicStatus) =>
    JSON.stringify([status.endpoint, status.enabled, status.hasToken, status.tokenSource]);
  const previousServiceScope = useRef(serviceScope(DEFAULT_DB_STATUS));
  const bootstrapRequest = useRef(0);
  const loadBootstrap = useCallback(async (preserveSelection = true) => {
    const request = ++bootstrapRequest.current;
    const res = await fetch('/api/v2/bootstrap');
    if (request !== bootstrapRequest.current) return;
    if (res.status === 401) {
      setAuthState({ checked: true, authRequired: true, authenticated: false });
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    if (request !== bootstrapRequest.current) return;
    setAuthState({
      checked: true,
      authRequired: Boolean(data.auth?.authRequired),
      authenticated: data.auth?.authenticated !== false
    });
    setCloudMode(data.cloudMode === true);
    setMembers(data.members || []);
    setNodes(data.nodes || []);
    setThreads(data.threads || []);
    setSidebarMates(data.mates || []);
    setTasks(data.tasks || []);
    if (data.duolabase) {
      const status = {...DEFAULT_DB_STATUS, ...data.duolabase};
      const scope = serviceScope(status);
      if (scope !== previousServiceScope.current) {
        views.expire('/api/v2/duolabase/', true);
        previousServiceScope.current = scope;
      }
      setDuolabaseStatus(status);
    }
    setArchives(data.archives || []);
    setProjects(data.projects || []);
    if (Array.isArray(data.presetInstances)) setPresetInstances(data.presetInstances);
    if (Array.isArray(data.presetCatalog)) setPresetCatalog(data.presetCatalog);
    if (data.buildInfo?.id) {
      setBuildId(String(data.buildInfo.id));
    }
    if (data.buildInfo?.version) {
      setBuildVersion(String(data.buildInfo.version));
    }
    if (!seenInitializedRef.current) {
      const initialSeen: Record<string, string> = {};
      for (const th of (data.threads || []) as ThreadRecord[]) initialSeen[th.id] = th.updatedAt;
      for (const m of (data.mates || []) as WorkMateRecord[]) initialSeen[m.thread.id] = m.thread.updatedAt;
      seenInitializedRef.current = true;
      setSeenThreads(initialSeen);
      try { localStorage.setItem(THREAD_SEEN_KEY, JSON.stringify(initialSeen)); } catch { /* ignore */ }
    }
    setHasDesktopDialog(Boolean(data.hasDesktopDialog || getDesktopBridge()));

    const activeThreads: ThreadRecord[] = data.threads || [];
    let savedId: string | null = null;
    try { savedId = sessionStorage.getItem('dw2-thread'); } catch { /* Fall back to the first conversation. */ }
    const activeIds = new Set([
      ...activeThreads.map(thread => thread.id),
      ...(data.mates as WorkMateRecord[] | undefined ?? []).map(mate => mate.thread.id)
    ]);
    const linked = workbenchLink.get('thread');
    const initialId = linked && activeIds.has(linked) ? linked
      : savedId && activeIds.has(savedId) ? savedId : activeThreads[0]?.id || '';
    if (linked === initialId) {
      const card = workbenchLink.get('card');
      if (card) revealCard(card);
      workbenchLink.delete('thread');
    }
    setActiveThreadId(prev => preserveSelection && (activeIds.has(prev) || isPendingThreadId(prev)) ? prev : initialId);
    if (data.members?.length > 0 && !newTaskLeadId) {
      setNewTaskLeadId(data.members[0].id);
    }
  }, [newTaskLeadId]);

  const loadSpace = useCallback(async (threadId: string, navigation = false) => {
    if (!threadId || isPendingThreadId(threadId) || threadId !== requestedSpaceThread.current) return;
    const request = ++spaceRequest.current;
    setSpaceLoadError('');
    const current = () => request === spaceRequest.current && threadId === requestedSpaceThread.current;
    try {
      const key = threadUrl(threadId)+'/space';
      if (!navigation) views.invalidate(key);
      const data = await views.json<ThreadSpaceData>(key, 15000);
      if (!current()) return;
      for (const item of data.items || []) {
        if (item.kind !== 'document') continue;
        const docKey = '/api/v2/artifacts/' + encodeURIComponent(item.id);
        const previous = views.peek<DocumentView>(docKey)?.artifact;
        if (previous && (previous.headVersion !== item.version || previous.title !== item.title)) {
          views.invalidate(docKey);
        }
      }
      setSpaceData({
        threadId,
        data: { folders: data.folders || [], items: data.items || [], trash: data.trash || [], tasks: data.tasks || [],
          workMateConflicts: data.workMateConflicts }
      });
    } catch {
      if (current()) {
        if (!views.peek(threadUrl(threadId) + '/space')) setSpaceData(null);
        setSpaceLoadError(threadId);
      }
    }
  }, []);

  useLayoutEffect(() => {
    if (spaceThreadId && (viewMode === 'thread' || viewMode === 'task')) {
      if (isPendingThreadId(spaceThreadId)) {
        setSpaceLoadError('');
        setSpaceData({ threadId: spaceThreadId, data: emptySpace });
        return;
      }
      const cached = views.peek<ThreadSpaceData>(threadUrl(spaceThreadId)+'/space');
      if (cached) setSpaceData({threadId:spaceThreadId, data:cached});
      void loadSpace(spaceThreadId, true);
    }
  }, [spaceThreadId, viewMode, loadSpace]);

  const loadThread = useCallback(
    async (threadId: string, navigation = false) => {
      if (!threadId || isPendingThreadId(threadId)) return;
      const request = ++threadRequest.current;
      const toolsAtRequest = toolEventCount.current;
      setThreadLoadError('');
      const current = () => request === threadRequest.current && activeThreadIdRef.current === threadId;
      let data;
      try {
        const key = threadUrl(threadId);
        if (!navigation) views.invalidate(key);
        data = await views.json<ThreadView>(key, 15000);
      } catch {
        if (current()) {
          if (!views.peek(threadUrl(threadId))) {setMessagesThreadId('');setMessages([]);}
          setThreadLoadError(threadId);
        }
        return;
      }
      if (!current()) return;
      const nextMsgs: ThreadMessageRecord[] = data.messages || [];
      setMessagesThreadId(threadId);
      setMessages(nextMsgs);
      setStreamingActivity((prev) => {
        const next: Record<string, TurnActivity> = {};
        for (const msg of nextMsgs) {
          const recent = prev[msg.id];
          if (msg.turnStatus === 'running' && recent && recent.revision > (msg.activity?.revision ?? 0)) next[msg.id] = recent;
        }
        return next;
      });
      setPendingHandoffPreviews({});
      setStreamingDeltas((prev) => {
        const next: Record<string, string> = {};
        const nextSeq: Record<string, { seq: number; fromStart: boolean }> = {};
        const placeholderBodies = new Set(['', '正在处理…', '执行结束，等待回执', '正在恢复执行连接']);
        for (const msg of nextMsgs) {
          if (msg.turnStatus !== 'running') continue;
          const prevMeta = streamingDeltaSeqRef.current[msg.id];
          const localSeq = prevMeta?.seq ?? 0;
          const serverSeq = msg.liveDeltaSeq ?? 0;
          const hasServerLive = !placeholderBodies.has(msg.body);
          if (hasServerLive && (!prevMeta?.fromStart || serverSeq > localSeq || !prev[msg.id])) {
            next[msg.id] = msg.body;
            nextSeq[msg.id] = { seq: Math.max(serverSeq, localSeq), fromStart: true };
          } else if (prev[msg.id]) {
            next[msg.id] = prev[msg.id];
            nextSeq[msg.id] = prevMeta ?? { seq: Math.max(localSeq, serverSeq), fromStart: true };
          }
        }
        streamingDeltaSeqRef.current = nextSeq;
        return next;
      });
      const snapshots: Record<string, ToolTraceItem[]> = {};
      for (const msg of nextMsgs) {
        if (msg.turnStatus === 'running') {
          snapshots[msg.id] = (toolsAtRequest !== toolEventCount.current && toolSnapshots.current[msg.id]) || msg.toolTrace || [];
        }
      }
      toolSnapshots.current = snapshots;
      setStreamingTools(snapshots);
    },
    []
  );

  const visibleMessages = useMemo(
    () => {
      if (messagesThreadId !== activeThreadId) return [];
      const anchors = new Map<string, number>();
      const timeline: ThreadMessageRecord[] = [];
      const taskById = new Map(tasks.map(task => [task.id, task]));
      for (const message of messages) {
        if (message.authorKind==='task_receipt') continue;
        const card=message.taskCard;
        if (!card) { timeline.push(message); continue; }
        const task = taskById.get(card.taskId);
        const isDispatch = card.kind === 'handoff' || (task && task.executionThreadId !== activeThreadId);
        const key = isDispatch ? card.taskId + '/handoff'
          : task?.kind === 'scheduled' ? card.taskId + '/' + (card.runId ?? 'schedule') : card.taskId;
        const index=anchors.get(key);
        if (index===undefined) { anchors.set(key,timeline.length); timeline.push(message); }
        else {
          const anchor=timeline[index];
          timeline[index]={...anchor,taskCard:card,artifactRefs:message.artifactRefs,body:message.body};
        }
      }
      return timeline.sort((a, b) => (a.displayOrder ?? a.seq) - (b.displayOrder ?? b.seq));
    },
    [messagesThreadId, activeThreadId, messages, tasks]
  );

  const lastConversationTurn = visibleMessages.findLast(m => m.authorKind === 'user' || m.authorKind === 'agent');
  const waitingForTurn = visibleMessages.some(message => message.turnStatus === 'running');
  useEffect(() => {
    if (!streamDisconnected || !waitingForTurn || viewMode !== 'thread' || !activeThreadId) return;
    // A proxy can block SSE while ordinary HTTP is already available.
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending || !navigator.onLine || document.hidden) return;
      pending = true;
      try { await loadThread(activeThreadId); } finally { pending = false; }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [streamDisconnected, waitingForTurn, viewMode, activeThreadId, loadThread]);

  // Historical replies can contain internal sync diagnostics with a guessed sender.
  // Only attribute a supplemental delivery to the authors of replies actually included.
  const crossAgentLateReplies = useMemo(() => {
    const bySeq = new Map(visibleMessages.map((m) => [m.seq, m]));
    const deliveries = new Map<string, ThreadMessageRecord[]>();
    for (const reply of visibleMessages) {
      const meta = reply.handoffMeta;
      if (reply.authorKind !== 'agent' || reply.authorId !== meta?.toMemberId ||
          meta.status !== 'delivered' || meta.reason !== 'late_arrival') {
        continue;
      }
      const included: ThreadMessageRecord[] = [];
      for (const seq of meta.lateArrivalSeqs ?? []) {
        const source = bySeq.get(seq);
        if (seq >= (meta.includedFromSeq ?? Infinity) && seq <= (meta.includedToSeq ?? -Infinity) &&
            source?.authorKind === 'agent' && source.authorId !== reply.authorId) {
          included.push(source);
        }
      }
      if (included.length) deliveries.set(reply.id, included);
    }
    return deliveries;
  }, [visibleMessages]);

  const updateScrollToBottomState = useCallback(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    followConversationRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 120;
    setShowScrollToBottom(!followConversationRef.current);
  }, []);

  useLayoutEffect(() => {
    followConversationRef.current = true;
  }, [viewMode, activeThreadId]);

  useLayoutEffect(() => {
    if (viewMode !== 'thread' || !messagesScrollRef.current) return;
    const el = messagesScrollRef.current;
    if (followConversationRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    setShowScrollToBottom(!followConversationRef.current);
  }, [viewMode, streamingDeltas, visibleMessages]);

  useEffect(() => {
    if (viewMode !== 'thread') {
      setShowScrollToBottom(false);
      return;
    }
    const raf = requestAnimationFrame(() => updateScrollToBottomState());
    return () => cancelAnimationFrame(raf);
  }, [viewMode, activeThreadId, spaceOpen, commBodyWidth, updateScrollToBottomState]);

  const loadArtifactDetail = useCallback(async (artifactId: string, refresh = false) => {
    const selected = selectionRef.current;
    if (selected?.kind !== 'document' || selected.id !== artifactId) return;
    if (refresh && loadedDocument.current !== artifactId) return;
    const request = ++documentRequest.current;
    try {
      const key = '/api/v2/artifacts/'+encodeURIComponent(artifactId);
      if (refresh) views.invalidate(key);
      const data = await views.json<DocumentView>(key, 15000);
      if (request !== documentRequest.current || (documentEditingRef.current && loadedDocument.current === artifactId)) return;
      if (data.artifact?.id !== artifactId) throw new Error();
      loadedDocument.current = artifactId;
      setArtifact(data.artifact);
      setVersions(data.versions || []);
      setDocDraft(data.artifact.content);
      setDocNotice('');
    } catch {
      if (request === documentRequest.current) {
        if (!views.peek('/api/v2/artifacts/'+encodeURIComponent(artifactId))) {
          setArtifact(null);
          setVersions([]);
          loadedDocument.current = null;
        }
        setDocNotice(L('暂时无法读取文稿，请重试', 'Unable to load document right now. Please retry.'));
      }
    }
  }, []);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel('dw2-space-sync');
      ch.onmessage = (ev) => {
        const msg = ev.data;
        if (msg?.type === 'artifact_saved' && typeof msg.artifactId === 'string') {
          views.invalidate('/api/v2/artifacts/' + encodeURIComponent(msg.artifactId));
          if (selectionRef.current?.kind === 'document' && selectionRef.current.id === msg.artifactId) {
            void loadArtifactDetail(msg.artifactId, true);
          }
          const tid = msg.threadId || activeThreadIdRef.current;
          if (tid) void loadSpace(tid);
        }
      };
    } catch {
      // ignore unsupported BroadcastChannel
    }
    return () => {
      ch?.close();
    };
  }, [loadArtifactDetail, loadSpace, views]);

  const archiveRequest = useRef(0);
  const loadArchiveDetail = useCallback(async (channelId: string) => {
    if (!channelId) return;
    const request = ++archiveRequest.current;
    const key = '/api/v2/legacy-archives/'+encodeURIComponent(channelId);
    const cached = views.peek<NonNullable<typeof archiveDetail>>(key);
    setArchiveDetail(cached ?? null);
    setArchiveLoading(!cached);
    try {
      const data = await views.json<NonNullable<typeof archiveDetail>>(key, 60000);
      if (request === archiveRequest.current) setArchiveDetail(data);
    } catch { if (request === archiveRequest.current && !views.peek(key)) setArchiveDetail(null); }
    finally { if (request === archiveRequest.current) setArchiveLoading(false); }
  }, [views]);

  const loadTaskDetail = useCallback(async (taskId: string, runId?: string, navigation = false) => {
    if (!taskId) return;
    const request = ++taskRequest.current;
    const key = '/api/v2/tasks/'+encodeURIComponent(taskId)+(runId ? '?runId='+encodeURIComponent(runId) : '');
    setTaskReadFailed(false);
    if (navigation) setTaskDetail(views.peek<NonNullable<typeof taskDetail>>(key) ?? null);
    else views.invalidate(key);
    try {
      const data = await views.json<NonNullable<typeof taskDetail>>(key, 10000);
      if (request === taskRequest.current) setTaskDetail(data);
    } catch {
      if (request === taskRequest.current && !views.peek(key)) {setTaskDetail(null);setTaskReadFailed(true);}
    }
  }, [views]);

  const taskArtifactId = taskDetail?.activeRun?.finalArtifactId;
  useEffect(() => {
    if (viewMode !== 'task' || taskDetail?.task.id !== activeTaskId) return;
    setSpaceSelection(taskArtifactId ? { kind: 'document', id: taskArtifactId } : null);
    if (taskArtifactId && !isMobileViewport()) setSpaceOpen(true);
  }, [viewMode, activeTaskId, taskDetail?.task.id, taskArtifactId, setSpaceSelection]);

  useEffect(() => {
    let disposed = false;
    let retry: number;
    const initialize = async () => {
      try {
        const response = await fetch('/api/v2/auth/status');
        if (!response.ok) throw new Error();
        const status = await response.json();
        if (disposed) return;
        if (status.authRequired && !status.authenticated) {
          setAuthState({checked:true, authRequired:true, authenticated:false});
        } else await loadBootstrap(false);
      } catch {
        if (!disposed) retry = window.setTimeout(initialize, 2500);
      }
    };
    void initialize();
    return () => { disposed = true; window.clearTimeout(retry); };
  }, []);

  useLayoutEffect(() => {
    if (viewMode === 'thread' && activeThreadId) {
      if (isPendingThreadId(activeThreadId)) {
        setThreadLoadError('');
        setMessagesThreadId(activeThreadId);
        setMessages([]);
        return;
      }
      const cached = views.peek<ThreadView>(threadUrl(activeThreadId));
      if (cached) {setMessagesThreadId(activeThreadId);setMessages(cached.messages);}
      void loadThread(activeThreadId, true);
    }
  }, [viewMode, activeThreadId, loadThread]);

  useLayoutEffect(() => {
    if (viewMode === 'task' && activeTaskId) {
      void loadTaskDetail(activeTaskId, requestedRunRef.current, true);
      requestedRunRef.current = undefined;
    }
  }, [viewMode, activeTaskId, loadTaskDetail]);

  useLayoutEffect(() => {
    if (viewMode === 'archive' && activeArchiveId) {
      void loadArchiveDetail(activeArchiveId);
    }
  }, [viewMode, activeArchiveId, loadArchiveDetail]);

  useEffect(() => {
    if (spaceSelection?.kind === 'document' && spaceSelection.id) {
      void loadArtifactDetail(spaceSelection.id);
    }
  }, [spaceSelection, loadArtifactDetail]);

  const liveViewRef = useRef({
    viewMode,
    settingsTab,
    activeThreadId,
    spaceThreadId,
    activeTaskId,
    activeRunId: taskDetail?.activeRun?.id,
    spaceSelection,
    loadBootstrap,
    loadSpace,
    loadThread,
    loadTaskDetail,
    loadArtifactDetail
  });

  useEffect(() => {
    liveViewRef.current = {
      viewMode,
      settingsTab,
      activeThreadId,
      spaceThreadId,
      activeTaskId,
      activeRunId: taskDetail?.activeRun?.id,
      spaceSelection,
      loadBootstrap,
      loadSpace,
      loadThread,
      loadTaskDetail,
      loadArtifactDetail
    };
  }, [
    viewMode,
    settingsTab,
    activeThreadId,
    spaceThreadId,
    activeTaskId,
    taskDetail?.activeRun?.id,
    spaceSelection,
    loadBootstrap,
    loadSpace,
    loadThread,
    loadTaskDetail,
    loadArtifactDetail
  ]);

  useEffect(() => {
    if (!authState.checked || (authState.authRequired && !authState.authenticated)) return;

    const syncAllActiveViews = () => {
      views.expire('/api/v2/');
      window.dispatchEvent(new CustomEvent('dw-delegations-updated'));
      const cur = liveViewRef.current;
      void cur.loadBootstrap(true);
      if (cur.viewMode === 'thread' && cur.activeThreadId) {
        void cur.loadThread(cur.activeThreadId);
        void cur.loadSpace(cur.spaceThreadId);
        void views.json(threadUrl(cur.activeThreadId) + '/queue', 0).catch(() => {});
        void views.json(pendingApprovalsUrl(cur.activeThreadId), 0).catch(() => {});
      } else if (cur.viewMode === 'task' && cur.activeTaskId) {
        void cur.loadTaskDetail(cur.activeTaskId, cur.activeRunId);
      } else if (cur.viewMode === 'settings' && cur.settingsTab === 'connectors') {
        window.dispatchEvent(new Event('dw-connectors-refresh'));
      }
      if (!documentEditingRef.current && cur.spaceSelection?.kind === 'document' && cur.spaceSelection.id) {
        void cur.loadArtifactDetail(cur.spaceSelection.id, true);
      }
    };

    const sseUrl = lastSseEventIdRef.current
      ? `/api/v2/events?lastEventId=${encodeURIComponent(lastSseEventIdRef.current)}`
      : '/api/v2/events';
    const es = new EventSource(sseUrl);

    es.onmessage = (ev) => {
      if (ev.lastEventId) {
        lastSseEventIdRef.current = ev.lastEventId;
      }
      try {
        const parsed = JSON.parse(ev.data);
        const cur = liveViewRef.current;
        if(parsed.type==='thread.delegations_updated'){window.dispatchEvent(new CustomEvent('dw-delegations-updated',{detail:parsed}));return;}
        if (['terminal.updated','project.script_started','project.script_error'].includes(parsed.type)) {window.dispatchEvent(new CustomEvent('dw-terminal-state',{detail:parsed}));return;}
        if (['thread.pr_updated','thread.git_updated','thread.pr_error'].includes(parsed.type)) {
          window.dispatchEvent(new CustomEvent('dw-project-state',{detail:parsed}));
          return;
        }
        if (parsed.type === 'notification.created') {
          window.dispatchEvent(new CustomEvent('dw-notice', { detail: parsed.payload }));
          return;
        }
        if (parsed.type === 'device.alert') {
          window.dispatchEvent(new CustomEvent('dw-device-alert', { detail: parsed.payload }));
          return;
        }
        if (/^(approval\.|task\.run_|thread\.message(?:_updated)?$|connected$)/.test(parsed.type) &&
          matchMedia('(max-width: 768px)').matches) window.dispatchEvent(new Event('dw-mobile-status'));

        if (parsed.type === 'auth.revoked') {
          es.close();
          setAuthState({ checked: true, authRequired: true, authenticated: false });
          return;
        }
        if (parsed.type === 'connected') {
          setStreamDisconnected(false);
          const nextBootId = typeof parsed.bootId === 'string' ? parsed.bootId : null;
          const nextBuildId = typeof parsed.buildId === 'string' ? parsed.buildId : null;
          if (
            nextBuildId &&
            nextBuildId !== 'dev' &&
            sseBuildIdRef.current &&
            sseBuildIdRef.current !== nextBuildId
          ) {
            window.location.reload();
            return;
          }
          if (nextBuildId) {
            sseBuildIdRef.current = nextBuildId;
          }
          const bootChanged = Boolean(
            sseBootIdRef.current && nextBootId && sseBootIdRef.current !== nextBootId
          );
          if (bootChanged) setStreamingActivity({});
          if (bootChanged || sseHadDisconnectRef.current) {
            syncAllActiveViews();
          }
          if (nextBootId) {
            sseBootIdRef.current = nextBootId;
          }
          sseHadDisconnectRef.current = false;
          return;
        }
        if (parsed.type === 'sync.full_refresh') {
          syncAllActiveViews();
          return;
        }
        if (parsed.type === 'thread.todos_updated' && parsed.payload?.mainThreadId) {
          const mid = String(parsed.payload.mainThreadId);
          if (Array.isArray(parsed.payload.todos)) {
            setTodosByMainId((prev) => ({ ...prev, [mid]: parsed.payload.todos as ThreadTodoRecord[] }));
          }
          return;
        }
        if (parsed.type === 'thread.queue_updated' && parsed.threadId && parsed.payload) {
          views.put(threadUrl(parsed.threadId) + '/queue', parsed.payload);
          return;
        }
        if (parsed.type === 'thread.preview_updated' && parsed.threadId) {
          const endpoint = threadUrl(parsed.threadId) + '/preview';
          views.invalidate(endpoint);
          if (parsed.threadId === cur.activeThreadId || parsed.threadId === cur.spaceThreadId) {
            void views.json(endpoint, 0).catch(() => {});
          }
          return;
        }
        if (parsed.type?.startsWith('approval.') && parsed.threadId) {
          const approvalUrl = pendingApprovalsUrl(parsed.threadId);
          views.invalidate(approvalUrl);
          if (parsed.threadId === cur.activeThreadId) void views.json(approvalUrl, 0).catch(() => {});
          void cur.loadBootstrap(true);
          return;
        }
        if (parsed.type === 'preset.updated') {
          void cur.loadBootstrap(true);
          window.dispatchEvent(new Event('preset-mate-updated'));
          return;
        }
        if (parsed.type === 'workmate.list_updated' || parsed.type === 'workmate.updated') {
          void cur.loadBootstrap(true);
          if (!parsed.threadId || parsed.threadId === cur.spaceThreadId || parsed.threadId === cur.activeThreadId) {
            window.dispatchEvent(new Event('workmate-brief-changed'));
          }
        }
        if (parsed.type?.startsWith('workmate.') || parsed.type?.startsWith('thread.') || parsed.type?.startsWith('task.')) {
          window.dispatchEvent(new CustomEvent('duolawork:mate', { detail: { type: parsed.type, threadId: parsed.threadId } }));
          if (parsed.type === 'workmate.updated' && parsed.threadId === cur.spaceThreadId) void cur.loadSpace(cur.spaceThreadId);
        }
        if (parsed.type === 'nodes.updated' && Array.isArray(parsed.payload)) {
          setNodes(parsed.payload as ExecutionNodeRecord[]);
          views.expire('/api/v2/settings/companion-keepalive');
          return;
        }
        if (parsed.type === 'settings.companion_keepalive' && parsed.payload) {
          views.put('/api/v2/settings/companion-keepalive', parsed.payload);
          return;
        }
        if (parsed.type === 'thread.delta') {
          if (cur.viewMode === 'thread' && parsed.threadId === cur.activeThreadId && parsed.payload?.messageId) {
            const msgId = String(parsed.payload.messageId);
            const chunk = String(parsed.payload.text || '');
            const evSeq = Number(parsed.payload.seq);
            if (Number.isFinite(evSeq) && evSeq > 0) {
              const seen = streamingDeltaSeqRef.current[msgId];
              if (seen && evSeq <= seen.seq) return;
              streamingDeltaSeqRef.current[msgId] = {
                seq: evSeq,
                fromStart: Boolean(seen?.fromStart || evSeq === 1)
              };
            }
            if (chunk) {
              setStreamingDeltas((prev) => ({ ...prev, [msgId]: (prev[msgId] || '') + chunk }));
            }
          }
          return;
        }
        if (parsed.type === 'thread.activity') {
          const { messageId, activity } = parsed.payload ?? {};
          if (cur.viewMode === 'thread' && parsed.threadId === cur.activeThreadId && messageId && activity) {
            setStreamingActivity(prev => ({ ...prev, [messageId]: activity }));
          }
          return;
        }
        if (parsed.type === 'thread.tool') {
          if (cur.viewMode === 'thread' && parsed.threadId === cur.activeThreadId && parsed.payload?.messageId) {
            const msgId = String(parsed.payload.messageId);
            let trace: ToolTraceItem[];
            if (Array.isArray(parsed.payload.toolTrace)) {
              trace = parsed.payload.toolTrace;
            } else {
              const { index, item } = parsed.payload;
              const prior = toolSnapshots.current[msgId];
              if (!prior || !Number.isInteger(index) || index < 0 || index > prior.length || !item) {
                void cur.loadThread(cur.activeThreadId);
                return;
              }
              trace = prior.slice();
              trace[index] = item;
            }
            toolEventCount.current++;
            toolSnapshots.current = { ...toolSnapshots.current, [msgId]: trace };
            setStreamingTools(toolSnapshots.current);
          }
          return;
        }
        if (parsed.threadId && (parsed.type?.startsWith('thread.') || parsed.type?.startsWith('task.'))) {
          const key = threadUrl(parsed.threadId);
          if (parsed.type !== 'thread.space_updated') views.invalidate(key);
          if (parsed.type === 'thread.space_updated' || parsed.type.startsWith('task.')) views.expire(key + '/space');
        }
        if (parsed.taskId && parsed.type?.startsWith('task.')) views.expire('/api/v2/tasks/'+encodeURIComponent(parsed.taskId));
        if (parsed.type === 'thread.space_updated') {
          if (parsed.threadId === cur.spaceThreadId) {
            void cur.loadSpace(cur.spaceThreadId);
            if (cur.spaceSelection?.kind === 'document') void cur.loadArtifactDetail(cur.spaceSelection.id, true);
          }
          return;
        }
        if (parsed.type?.startsWith('thread.')) {
          if (parsed.type === 'thread.message_updated' && parsed.payload?.turnStatus === 'failed' &&
              parsed.threadId === cur.activeThreadId && cur.viewMode === 'thread') {
            showChatNotice(readableTurnFailure(parsed.payload.body || L('暂时未能收到回复', 'No reply received yet')));
          }
          void cur.loadBootstrap(true);
          if (cur.viewMode === 'thread' && parsed.threadId === cur.activeThreadId) {
            void cur.loadThread(cur.activeThreadId);
          }
        } else if (parsed.type === 'task.deleted') {
          void cur.loadBootstrap(true);
          if (parsed.taskId === cur.activeTaskId) {
            setTaskDetail(null);
            setActiveTaskId('');
            if (cur.viewMode === 'task') {
              setViewMode(parsed.threadId ? 'thread' : 'schedules');
            }
          }
          if (cur.viewMode === 'thread' && parsed.threadId === cur.activeThreadId) {
            void cur.loadThread(cur.activeThreadId);
          }
        } else if (parsed.type?.startsWith('task.')) {
          void cur.loadBootstrap(true);
          if (
            cur.viewMode === 'task' &&
            parsed.taskId === cur.activeTaskId &&
            deletingTaskIdRef.current !== parsed.taskId
          ) {
            void cur.loadTaskDetail(cur.activeTaskId, cur.activeRunId);
          }
          if (cur.viewMode === 'thread' && parsed.threadId === cur.activeThreadId) {
            void cur.loadThread(cur.activeThreadId);
          }
        }
      } catch {
        // ignore heartbeat
      }
    };

    es.onerror = () => {
      setStreamDisconnected(true);
      sseHadDisconnectRef.current = true;
      void fetch('/api/v2/auth/status')
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (st && st.authRequired && !st.authenticated) {
            es.close();
            setAuthState({ checked: true, authRequired: true, authenticated: false });
          }
        })
        .catch(() => {});
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncAllActiveViews();
      }
    };
    const handleOnline = () => {
      setStreamDisconnected(es.readyState !== EventSource.OPEN);
      syncAllActiveViews();
    };
    const handleOffline = () => setStreamDisconnected(true);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      es.close();
    };
  }, [authState.checked, authState.authRequired, authState.authenticated]);

  const handleCloudLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthSubmitting(true);
    try {
      const endpoint = authTab === 'password' ? '/api/v2/auth/login' : '/api/v2/auth/magic-login';
      const payload = authTab === 'password' ? { password: authPassword } : { code: authCode };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAuthError(data.message || L('登录失败，请检查输入', 'Sign in failed. Please check your credentials.'));
        return;
      }
      setAuthPassword('');
      setAuthCode('');
      setAuthState({ checked: true, authRequired: true, authenticated: true });
      await loadBootstrap(false);
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleCloudLogout = async () => {
    await fetch('/api/v2/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthState({ checked: true, authRequired: true, authenticated: false });
  };

  const isPendingCancelledOrReplaced = (tempId: string, signal: AbortSignal) => {
    const latest = pendingNewThreadRef.current;
    return signal.aborted || !latest || latest.tempId !== tempId || latest.status === 'canceled';
  };

  const executePendingThreadCreate = async (pending: PendingNewThread) => {
    const controller = new AbortController();
    pendingCreateAbortRef.current = controller;
    try {
      const res = await fetch('/api/v2/threads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          title: pending.title,
          activeOwnerMemberId: pending.activeOwnerMemberId,
          projectId: pending.projectId,
          workspaceStrategy: pending.workspaceStrategy
        })
      });
      if (isPendingCancelledOrReplaced(pending.tempId, controller.signal)) {
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const errMsg = err.message || L('新建对话失败，草稿已保留', 'Failed to create thread; draft preserved');
        delete pendingQueuedSendRef.current[pending.tempId];
        setQueuedPendingSendTempId((cur) => (cur === pending.tempId ? null : cur));
        const failedState: PendingNewThread = { ...pending, status: 'failed', errorMessage: errMsg };
        pendingNewThreadRef.current = failedState;
        setPendingNewThread(failedState);
        showChatNotice(errMsg);
        return;
      }

      const data = await res.json();
      const createdThread = data.thread as ThreadRecord;
      if (isPendingCancelledOrReplaced(pending.tempId, controller.signal)) {
        return;
      }

      const queued = pendingQueuedSendRef.current[pending.tempId];
      delete pendingQueuedSendRef.current[pending.tempId];
      setQueuedPendingSendTempId((cur) => (cur === pending.tempId ? null : cur));
      const stillViewingPending = activeThreadIdRef.current === pending.tempId;

      if (queued && stillViewingPending) {
        setInputDrafts((prev) => {
          if (!Object.hasOwn(prev, pending.tempId)) return prev;
          const next = { ...prev };
          delete next[pending.tempId];
          return next;
        });
        setDraftRefsByThread((prev) => {
          if (!Object.hasOwn(prev, pending.tempId)) return prev;
          const next = { ...prev };
          delete next[pending.tempId];
          return next;
        });
        setDraftImagesByThread((prev) => {
          if (!Object.hasOwn(prev, pending.tempId)) return prev;
          const next = { ...prev };
          delete next[pending.tempId];
          return next;
        });
      } else {
        setInputDrafts((prev) => {
          const carried = prev[pending.tempId];
          const next = { ...prev };
          delete next[pending.tempId];
          if (carried) next[createdThread.id] = carried;
          return next;
        });
        setDraftRefsByThread((prev) => {
          const carried = prev[pending.tempId];
          const next = { ...prev };
          delete next[pending.tempId];
          if (carried && carried.length > 0) next[createdThread.id] = carried;
          return next;
        });
        setDraftImagesByThread((prev) => {
          const carried = prev[pending.tempId];
          const next = { ...prev };
          delete next[pending.tempId];
          if (carried && carried.length > 0) next[createdThread.id] = carried;
          return next;
        });
      }

      pendingNewThreadRef.current = null;
      setPendingNewThread(null);
      setThreads((prev) => [createdThread, ...prev.filter((t) => t.id !== createdThread.id)]);

      if (stillViewingPending) {
        activeThreadIdRef.current = createdThread.id;
        setMessagesThreadId(createdThread.id);
        setMessages([]);
        setActiveThreadId(createdThread.id);
        setTimeout(() => inputRef.current?.focus(), 30);
      }

      void loadBootstrap(true);

      if (queued && stillViewingPending) {
        await submitMessageToThread(createdThread.id, queued.text, {
          messageReferences: queued.savedRefs.filter(ref => ref.kind === 'message').map(ref => ({ threadId: ref.sourceThreadId || createdThread.id, messageId: ref.id })),
          restoreOnFail: () => {
            setInputDrafts((prev) => ({
              ...prev,
              [createdThread.id]: prev[createdThread.id] ? prev[createdThread.id] : queued.rawDraftValue
            }));
            setDraftRefsByThread((prev) => ({
              ...prev,
              [createdThread.id]:
                prev[createdThread.id] && prev[createdThread.id].length > 0
                  ? prev[createdThread.id]
                  : queued.savedRefs
            }));
            setDraftImagesByThread((prev) => ({
              ...prev,
              [createdThread.id]:
                prev[createdThread.id] && prev[createdThread.id].length > 0
                  ? prev[createdThread.id]
                  : queued.savedImages
            }));
          }
        });
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || isPendingCancelledOrReplaced(pending.tempId, controller.signal)) {
        return;
      }
      delete pendingQueuedSendRef.current[pending.tempId];
      setQueuedPendingSendTempId((cur) => (cur === pending.tempId ? null : cur));
      const errMsg = L('网络异常，新建对话失败，草稿已保留', 'Network error creating thread; draft preserved');
      const failedState: PendingNewThread = { ...pending, status: 'failed', errorMessage: errMsg };
      pendingNewThreadRef.current = failedState;
      setPendingNewThread(failedState);
      showChatNotice(errMsg);
    } finally {
      if (pendingCreateAbortRef.current === controller) {
        pendingCreateAbortRef.current = null;
      }
    }
  };

  const handleCancelPendingThread = (tempId: string) => {
    pendingCreateAbortRef.current?.abort();
    pendingCreateAbortRef.current = null;
    delete pendingQueuedSendRef.current[tempId];
    setQueuedPendingSendTempId((cur) => (cur === tempId ? null : cur));
    const cur = pendingNewThreadRef.current;
    if (!cur || cur.tempId !== tempId) return;
    const canceled: PendingNewThread = {
      ...cur,
      status: 'canceled',
      errorMessage: L('已取消创建，当前输入草稿已保留', 'Creation canceled; draft preserved')
    };
    pendingNewThreadRef.current = canceled;
    setPendingNewThread(canceled);
    showChatNotice(L('已取消新建对话，输入草稿已保留', 'Canceled new thread; draft preserved'));
  };

  const handleRetryPendingThread = (tempId: string) => {
    const cur = pendingNewThreadRef.current;
    if (!cur || cur.tempId !== tempId) return;
    const retried: PendingNewThread = {
      ...cur,
      status: 'creating',
      errorMessage: undefined
    };
    pendingNewThreadRef.current = retried;
    setPendingNewThread(retried);
    void executePendingThreadCreate(retried);
  };

  const handleSelectExistingThread = (threadId: string, rootId?: string) => {
    taskNavigation.current += 1;
    const p = pendingNewThreadRef.current;
    if (p) {
      delete pendingQueuedSendRef.current[p.tempId];
      setQueuedPendingSendTempId((cur) => (cur === p.tempId ? null : cur));
      if (p.status !== 'creating' && !(inputDrafts[p.tempId] || '').trim()) {
        pendingNewThreadRef.current = null;
        setPendingNewThread(null);
      }
    }
    resetTransientMenus();
    setViewMode('thread');
    setHudPopoverOpen(false);
    setMobileHudOpen(false);
    setOpenChatTask(null);
    const nextGroup = rootId ?? sidebarMates.find(mate => mate.thread.id === threadId)?.mainThreadId ?? threadId;
    if (nextGroup !== spaceThreadId) setSpaceSelection(null);
    activeThreadIdRef.current = threadId;
    setActiveThreadId(threadId);
    setMobileSidebarOpen(false);
  };

  const openNoticeRef = useRef((threadId: string, cardId?: string) => {
    handleSelectExistingThread(threadId);
    setSpaceOpen(false);
    if (cardId) revealCard(cardId);
  });
  openNoticeRef.current = (threadId: string, cardId?: string) => {
    handleSelectExistingThread(threadId);
    setSpaceOpen(false);
    if (cardId) revealCard(cardId);
  };

  useEffect(() => {
    const activeId = viewMode === 'thread' && activeThreadId && !isPendingThreadId(activeThreadId) ? activeThreadId : '';
    document.documentElement.dataset.dwActiveThread = activeId;
    getDesktopBridge()?.setActiveThread?.(activeId);
  }, [viewMode, activeThreadId]);

  useEffect(() => {
    const offDesktop = getDesktopBridge()?.onOpenNotice?.((payload) => {
      if (payload?.threadId) openNoticeRef.current(payload.threadId, payload.cardId);
    });
    const onOpenThread = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId?: string; cardId?: string }>).detail;
      if (detail?.threadId) openNoticeRef.current(detail.threadId, detail.cardId);
    };
    window.addEventListener('dw-open-thread', onOpenThread);
    return () => {
      offDesktop?.();
      window.removeEventListener('dw-open-thread', onOpenThread);
    };
  }, []);

  useEffect(() => {
    if (!mobileRuntime()) return;
    const back = (event: Event) => {
      if (event.defaultPrevented || document.querySelector('.native-reader')) return;
      if (composerNativeBack.current) composerNativeBack.current();
      else if (__DW_NATIVE_SHELL__ && delegationMode) setDelegationMode(null);
      else if (__DW_NATIVE_SHELL__ && mobileHudOpen) setMobileHudOpen(false);
      else if (mobileSidebarOpen) {
        if (__DW_NATIVE_SHELL__ && sidebarOpenedByBack.current) return;
        setMobileSidebarOpen(false);
      } else if (__DW_NATIVE_SHELL__ && mobileToolsOpen) setMobileToolsOpen(false);
      else if (spaceOpen) setSpaceOpen(false);
      else if (__DW_NATIVE_SHELL__ && openChatTask) setOpenChatTask(null);
      else if (viewMode !== 'thread') setViewMode('thread');
      else if (__DW_NATIVE_SHELL__) {
        sidebarOpenedByBack.current = true;
        setMobileSidebarOpen(true);
      } else return;
      event.preventDefault();
    };
    window.addEventListener('dw-native-back', back);
    return () => window.removeEventListener('dw-native-back', back);
  }, [mobileSidebarOpen, spaceOpen, viewMode, __DW_NATIVE_SHELL__ ? mobileToolsOpen : null, __DW_NATIVE_SHELL__ ? openChatTask : null, delegationMode, mobileHudOpen]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault();
        setMainView(value => value === 'settings' ? 'thread' : 'settings');
        setMobileSidebarOpen(false);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  const handleCreateMate = async (rootId: string, input?: { title?: string; shortId?: string }) => {
    if (creatingMateFor) return;
    const navigation = taskNavigation.current;
    setCreatingMateFor(rootId);
    try {
      const mate = await workMateRequest<WorkMateRecord>(threadUrl(rootId) + '/workmates', 'POST', input ?? {});
      setSidebarMates(current => current.some(item => item.thread.id === mate.thread.id) ? current : [...current, mate]);
      if (navigation === taskNavigation.current) handleSelectExistingThread(mate.thread.id, rootId);
    } finally {
      setCreatingMateFor('');
    }
  };

  const handleUpdateMate = async (mateThreadId: string, patch: { title?: string; shortId?: string }) => {
    if (!patch.title && !patch.shortId) return;
    const res = await fetch(threadUrl(mateThreadId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || L('更新失败', 'Failed to update Mate'));
    }
    await loadBootstrap(true);
  };

  const openFullTask = (taskId: string, runId?: string) => {
    requestedRunRef.current = runId;
    setActiveTaskId(taskId);
    setViewMode('task');
  };

  const openTaskInConversation = async (taskId: string, runId?: string) => {
    const known = tasks.find(task => task.id === taskId);
    const request = ++taskNavigation.current;
    try {
      const task = known ?? (await workMateRequest<{ task: TaskWithLatestRun }>('/api/v2/tasks/' + encodeURIComponent(taskId))).task;
      if (request !== taskNavigation.current) return;
      const threadId = task.executionThreadId ?? task.sourceThreadId;
      if (threads.some(thread => thread.id === threadId) || sidebarMates.some(mate => mate.thread.id === threadId)) {
        if (viewMode !== 'thread' || activeThreadId !== threadId) handleSelectExistingThread(threadId);
        setOpenChatTask({ id: taskId, runId });
        return;
      }
      openFullTask(taskId, runId);
    } catch (error) {
      if (request === taskNavigation.current) showChatNotice((error as Error).message);
    }
  };

  useEffect(() => {
    if (!openChatTask || messagesThreadId !== activeThreadId) return;
    chatTaskDetailRef.current?.scrollIntoView({ block: 'nearest' });
  }, [openChatTask, messagesThreadId, activeThreadId]);

  useEffect(() => {
    if (!activeThreadId || isPendingThreadId(activeThreadId)) {
      setMateInbox(null);
      setFamilyWatches([]);
      return;
    }
    let active = true;
    const targetMainId = mainThreadId || activeThreadId;
    const refresh = (event?: Event) => {
      const source = (event as CustomEvent<{ threadId?: string; type: string }> | undefined)?.detail;
      if (source && source.threadId !== targetMainId && source.threadId !== activeThreadId && !source.type.startsWith('task.')) return;
      void workMateRequest<{ flows: WorkMateFlowRecord[] }>(threadUrl(activeThreadId) + '/workmates/flow')
        .then(result => { if (active) setMateInbox({ threadId: activeThreadId, flows: result.flows }); }).catch(() => {});
      void workMateRequest<{ watches?: WorkMateWatchRecord[] }>(threadUrl(targetMainId) + '/workmates')
        .then(result => { if (active && Array.isArray(result.watches)) setFamilyWatches(result.watches); }).catch(() => {});
    };
    refresh();
    window.addEventListener('duolawork:mate', refresh);
    const poll = setInterval(() => refresh(), 15_000);
    return () => {
      active = false;
      clearInterval(poll);
      window.removeEventListener('duolawork:mate', refresh);
    };
  }, [activeThreadId, mainThreadId]);

  const activeThreadWatches = useMemo(
    () => familyWatches.filter(w => w.observerThreadId === activeThreadId && (w.status === 'active' || w.autoRework)),
    [familyWatches, activeThreadId]
  );

  useEffect(() => {
    const targetMainId = mainThreadId || activeThreadId;
    if (!targetMainId || isPendingThreadId(targetMainId)) return;
    let active = true;
    void workMateRequest<{ mainThreadId?: string; todos?: ThreadTodoRecord[] }>(
      threadUrl(targetMainId) + '/todos'
    )
      .then((result) => {
        if (active && Array.isArray(result.todos)) {
          const mid = result.mainThreadId || targetMainId;
          setTodosByMainId((prev) => ({ ...prev, [mid]: result.todos! }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mainThreadId, activeThreadId]);

  useLayoutEffect(() => {
    const el = commBodyRef.current;
    if (!el) return;
    setCommBodyWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setCommBodyWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewMode, activeThreadId]);

  const activeFamilyTodos = useMemo(
    () => (mainThreadId && !isPendingThreadId(mainThreadId) ? todosByMainId[mainThreadId] ?? [] : []),
    [todosByMainId, mainThreadId]
  );

  const flashMessageHighlight = useCallback((messageId: string) => {
    const el = document.getElementById(messageId);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMsgId(messageId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedMsgId((cur) => (cur === messageId ? null : cur));
    }, 2200);
  }, []);

  useEffect(() => {
    const pending = pendingScrollMsgRef.current;
    if (!pending || pending.threadId !== activeThreadId || messagesThreadId !== activeThreadId) return;
    const found = messages.some((m) => m.id === pending.messageId);
    if (!found) return;
    pendingScrollMsgRef.current = null;
    requestAnimationFrame(() => flashMessageHighlight(pending.messageId));
  }, [activeThreadId, messagesThreadId, messages, flashMessageHighlight]);

  const handleCreateTodo = useCallback(
    async (
      title: string,
      source?: { sourceThreadId?: string | null; sourceMessageId?: string | null }
    ) => {
      const targetMainId = mainThreadId || activeThreadId;
      if (!targetMainId || isPendingThreadId(targetMainId)) return;
      const res = await workMateRequest<{ todo: ThreadTodoRecord; todos: ThreadTodoRecord[] }>(
        threadUrl(targetMainId) + '/todos',
        'POST',
        {
          title,
          sourceThreadId: source?.sourceThreadId ?? activeThreadId,
          sourceMessageId: source?.sourceMessageId ?? undefined
        }
      );
      if (Array.isArray(res.todos)) {
        setTodosByMainId((prev) => ({ ...prev, [targetMainId]: res.todos }));
      }
    },
    [mainThreadId, activeThreadId]
  );

  const handleCreateTodoFromMessage = useCallback(
    async (msg: ThreadMessageRecord) => {
      const stripped = msg.body
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/^[#>*\-\d.)\s`]+/gm, '')
        .replace(/[`*_~]/g, '')
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      const title = (stripped || L('来自对话的待办', 'Conversation todo')).slice(0, 80);
      await handleCreateTodo(title, {
        sourceThreadId: activeThreadId,
        sourceMessageId: msg.id
      });
      if (!__DW_NATIVE_SHELL__) {
        setHudCollapsed(false);
        setHudFocusToken((v) => v + 1);
      }
    },
    [handleCreateTodo, activeThreadId, L]
  );

  const handleToggleTodo = useCallback(
    async (todo: ThreadTodoRecord) => {
      const targetMainId = todo.mainThreadId || mainThreadId || activeThreadId;
      if (!targetMainId) return;
      const nextStatus = todo.status === 'open' ? 'done' : 'open';
      const res = await workMateRequest<{ todos: ThreadTodoRecord[] }>(
        threadUrl(targetMainId) + '/todos/' + encodeURIComponent(todo.id),
        'PATCH',
        { status: nextStatus }
      );
      if (Array.isArray(res.todos)) {
        setTodosByMainId((prev) => ({ ...prev, [targetMainId]: res.todos }));
      }
    },
    [mainThreadId, activeThreadId]
  );

  const handleDeleteTodo = useCallback(
    async (todoId: string) => {
      const targetMainId = mainThreadId || activeThreadId;
      if (!targetMainId) return;
      const res = await workMateRequest<{ todos: ThreadTodoRecord[] }>(
        threadUrl(targetMainId) + '/todos/' + encodeURIComponent(todoId),
        'DELETE'
      );
      if (Array.isArray(res.todos)) {
        setTodosByMainId((prev) => ({ ...prev, [targetMainId]: res.todos }));
      }
    },
    [mainThreadId, activeThreadId]
  );

  const handleQuoteTodo = useCallback(
    (todo: ThreadTodoRecord) => {
      const targetId = activeThreadId;
      if (!targetId) return;
      if (isMobileViewport()) setMobileHudOpen(false);
      setDraftRefsByThread((prev) => {
        const existing = prev[targetId] || [];
        if (existing.some((x) => x.kind === 'todo' && x.id === todo.id)) return prev;
        return {
          ...prev,
          [targetId]: [
            ...existing,
            {
              kind: 'todo',
              id: todo.id,
              title: todo.title,
              snippet: `[引用待办: ${todo.title} (${todo.id})]`
            }
          ]
        };
      });
      setTimeout(() => inputRef.current?.focus(), 40);
    },
    [activeThreadId]
  );

  const handleJumpTodoSource = useCallback(
    (todo: ThreadTodoRecord) => {
      const targetMsgId = todo.sourceMessageId;
      if (!targetMsgId) return;
      if (isMobileViewport()) setMobileHudOpen(false);
      const targetThreadId = todo.sourceThreadId || mainThreadId || activeThreadId;
      if (targetThreadId && targetThreadId !== activeThreadId) {
        pendingScrollMsgRef.current = { threadId: targetThreadId, messageId: targetMsgId };
        handleSelectExistingThread(targetThreadId, mainThreadId);
        return;
      }
      flashMessageHighlight(targetMsgId);
    },
    [activeThreadId, mainThreadId, flashMessageHighlight]
  );

  const handleCreateThread = async (preferredMemberId?: string, projectId?: string, workspaceStrategy?: 'root' | 'worktree') => {
    const curPending = pendingNewThreadRef.current;
    const defaultOwner =
      preferredMemberId ||
      (activeThread && !isPendingThreadId(activeThread.id) ? activeThread.activeOwnerMemberId : undefined) ||
      curPending?.activeOwnerMemberId ||
      members[0]?.id ||
      '';
    const ownerName = memberById.get(defaultOwner)?.name;
    const title =
      preferredMemberId && ownerName
        ? L(`与 ${ownerName} 对话`, `Chat with ${ownerName}`)
        : L(`新对话 ${threads.length + 1}`, `New Thread ${threads.length + 1}`);
    const prevThreadId =
      activeThreadId && !isPendingThreadId(activeThreadId)
        ? activeThreadId
        : curPending?.preferredMemberId || threads[0]?.id || '';

    pendingCreateAbortRef.current?.abort();
    pendingCreateAbortRef.current = null;
    if (curPending) {
      delete pendingQueuedSendRef.current[curPending.tempId];
    }

    const tempId = `__pending_new_${++pendingThreadSeqRef.current}`;
    const pending: PendingNewThread = {
      tempId,
      title,
      projectId,
      workspaceStrategy,
      activeOwnerMemberId: defaultOwner,
      status: 'creating',
      preferredMemberId: prevThreadId || undefined
    };

    pendingNewThreadRef.current = pending;
    setPendingNewThread(pending);
    setQueuedPendingSendTempId(null);
    resetTransientMenus();
    setViewMode('thread');
    setSpaceSelection(null);
    setSpaceTab('documents');
    setThreadLoadError('');
    setMessagesThreadId(tempId);
    setMessages([]);
    activeThreadIdRef.current = tempId;
    setActiveThreadId(tempId);
    setTimeout(() => inputRef.current?.focus(), 20);

    await executePendingThreadCreate(pending);
  };

  const handleTogglePinThread = async (thread: ThreadRecord, e: React.MouseEvent) => {
    e.stopPropagation();
    const res = await fetch(`/api/v2/threads/${encodeURIComponent(thread.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: !thread.pinnedAt })
    });
    if (res.ok) {
      await loadBootstrap(true);
    }
  };

  const handleArchiveThread = async (thread: ThreadRecord, e: React.MouseEvent) => {
    e.stopPropagation();
    const res = await fetch(`/api/v2/threads/${encodeURIComponent(thread.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'archived' })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showChatNotice(err.message || L('归档对话失败', 'Failed to archive thread'));
      return;
    }
    if (mainThreadId === thread.id) {
      const remaining = threads.find(item => item.id !== thread.id);
      handleSelectExistingThread(remaining?.id || '');
    }
    await loadBootstrap(true);
    showChatNotice(L(`已归档对话「${thread.title}」`, `Archived thread "${thread.title}"`), { id: thread.id, title: thread.title });
  };

  const handleRestoreArchivedThread = async (threadId: string) => {
    const res = await fetch(`/api/v2/threads/${encodeURIComponent(threadId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' })
    });
    if (!res.ok) {
      showChatNotice(L('恢复对话失败', 'Failed to restore thread'));
      return;
    }
    await loadBootstrap(true);
    setActiveThreadId(threadId);
    setViewMode('thread');
    showChatNotice(L('已恢复对话', 'Thread restored'));
  };

  const handleSwitchOwner = async (memberId: string) => {
    if (!activeThreadId || switchingThreads.has(activeThreadId) || activeThread?.activeOwnerMemberId === memberId) return;
    if (isPendingThreadId(activeThreadId)) {
      const cur = pendingNewThreadRef.current;
      if (cur && cur.tempId === activeThreadId) {
        const nextPending = { ...cur, activeOwnerMemberId: memberId };
        pendingNewThreadRef.current = nextPending;
        setPendingNewThread(nextPending);
      }
      return;
    }
    const targetThreadId = activeThreadId;
    setSwitchingThreads(prev => new Set(prev).add(targetThreadId));
    try {
      const res = await fetch(`/api/v2/threads/${encodeURIComponent(targetThreadId)}/owner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId })
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      updateDevelopmentThread(data.thread);
      if (activeThreadIdRef.current === targetThreadId) {
        setPendingHandoffPreviews({});
        setMessagesThreadId(targetThreadId);
        views.put(threadUrl(targetThreadId),{messages:data.messages || []});
        setMessages(data.messages || []);
      }
      await loadBootstrap(true);
    } finally {
      setSwitchingThreads(prev => {
        const next = new Set(prev);
        next.delete(targetThreadId);
        return next;
      });
    }
  };

  const submitMessageToThread = async (
    targetThreadId: string,
    text: string,
    opts?: {
      clarifyReply?: { messageId: string; summary: string };
      restoreOnFail?: () => void;
      messageReferences?: Array<{ threadId: string; messageId: string }>;
    }
  ) => {
    if (!targetThreadId || !text.trim() || sendingByThread[targetThreadId]) return;
    const prevPending = pendingClientReqByThreadRef.current[targetThreadId];
    const idempotencyKey =
      prevPending && prevPending.text === text
        ? prevPending.key
        : makeClientRequestId(targetThreadId);
    pendingClientReqByThreadRef.current[targetThreadId] = { key: idempotencyKey, text };

    setSendingByThread((prev) => ({ ...prev, [targetThreadId]: true }));
    try {
      const res = await fetch(`/api/v2/threads/${encodeURIComponent(targetThreadId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' },
        body: JSON.stringify({
          body: text,
          idempotencyKey,
          ...(opts?.clarifyReply ? { clarifyReply: opts.clarifyReply } : {}),
          ...(opts?.messageReferences?.length ? { messageReferences: opts.messageReferences } : {})
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.persistedUserMessageId) {
          delete pendingClientReqByThreadRef.current[targetThreadId];
          showChatNotice(readableTurnFailure(data.message || data.error || L('发送失败，请检查成员状态后重试', 'Failed to send. Check member status and retry.')));
          if (activeThreadIdRef.current === targetThreadId) {
            await loadThread(targetThreadId);
          }
        } else {
          opts?.restoreOnFail?.();
          showChatNotice(data.message || data.error || L('消息未能送达服务端，草稿已保留，可直接重试', 'Message did not reach the server. Your draft was preserved.'));
        }
        return;
      }
      delete pendingClientReqByThreadRef.current[targetThreadId];
      if (activeThreadIdRef.current === targetThreadId) {
        if (res.status === 202) await loadThread(targetThreadId);
        if (data.messages) {
          setMessagesThreadId(targetThreadId);
          views.put(threadUrl(targetThreadId),{messages:data.messages});
        setMessages(data.messages);
          streamingDeltaSeqRef.current = {};
      setStreamingDeltas({});
        }
        if (data.artifact && selectionRef.current?.id === data.artifact.id && !documentEditingRef.current) {
          void loadArtifactDetail(data.artifact.id, true);
        }
      }
      await loadBootstrap(true);
    } catch {
      opts?.restoreOnFail?.();
      showChatNotice(L('网络异常，草稿与资料引用已保留，恢复网络后可直接重试', 'Network error. Your draft and references are preserved to retry.'));
    } finally {
      setSendingByThread((prev) => ({ ...prev, [targetThreadId]: false }));
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const targetThreadId = activeThreadId;
    if (!targetThreadId || switchingThreads.has(targetThreadId) || sendingByThread[targetThreadId]) return;
    const rawDraftValue = inputDrafts[targetThreadId] || '';
    const rawText = rawDraftValue.trim();
    const savedRefs = draftRefsByThread[targetThreadId] || [];
    const savedImages = draftImagesByThread[targetThreadId] || [];
    if (!rawText && savedRefs.length === 0 && savedImages.length === 0) return;

    const isFileRef = (r: SpaceReferenceChip) => r.kind === 'file' && r.url?.startsWith('/api/v2/space/files/');
    const todoRefs = savedRefs.filter((r) => r.kind === 'todo');
    const messageRefs = savedRefs.filter((r) => r.kind === 'message');
    const messageReferences = messageRefs.map(ref => ({ threadId: ref.sourceThreadId || targetThreadId, messageId: ref.id }));
    const attachedFileRefs = savedRefs.filter(isFileRef);
    const materialRefs = savedRefs.filter((r) => r.kind !== 'todo' && r.kind !== 'message' && !isFileRef(r));
    const todoPrefix = todoRefs.length > 0 ? todoRefs.map((r) => r.snippet).join('\n') : '';
    const refPrefix =
      materialRefs.length > 0
        ? `${L('[引用资料]', '[Referenced Materials]')} ${materialRefs.map((r) => r.snippet).join(locale === 'en' ? '; ' : '；')}`
        : '';
    const messageQuoteBlock =
      messageRefs.length > 0
        ? messageRefs.map((r) => r.snippet.split('\n').map((line) => `> ${line}`).join('\n')).join('\n\n')
        : '';
    const attachedFileBlock = attachedFileRefs.map((r) => r.snippet).join('\n');
    const imageBlock =
      savedImages.length > 0
        ? savedImages.map((img) => `![${img.name}](${img.url})`).join('\n')
        : '';
    const text = [
      todoPrefix,
      refPrefix,
      messageQuoteBlock,
      rawText,
      attachedFileBlock,
      imageBlock
    ]
      .filter(Boolean)
      .join('\n\n');

    if (isPendingThreadId(targetThreadId)) {
      const pending = pendingNewThreadRef.current;
      if (!pending || pending.tempId !== targetThreadId) return;
      pendingQueuedSendRef.current[targetThreadId] = {
        rawDraftValue,
        savedRefs,
        savedImages,
        text
      };
      setQueuedPendingSendTempId(targetThreadId);
      if (pending.status !== 'creating') {
        handleRetryPendingThread(targetThreadId);
      }
      return;
    }
    const restoreUnconfirmedDraft = () => {
      setInputDrafts((prev) => ({
        ...prev,
        [targetThreadId]: prev[targetThreadId] ? prev[targetThreadId] : rawDraftValue
      }));
      setDraftRefsByThread((prev) => ({
        ...prev,
        [targetThreadId]:
          prev[targetThreadId] && prev[targetThreadId].length > 0 ? prev[targetThreadId] : savedRefs
      }));
      setDraftImagesByThread((prev) => ({
        ...prev,
        [targetThreadId]:
          prev[targetThreadId] && prev[targetThreadId].length > 0 ? prev[targetThreadId] : savedImages
      }));
    };

    followConversationRef.current = true;
    setInputDrafts((prev) => ({ ...prev, [targetThreadId]: '' }));
    setDraftRefsByThread((prev) => ({ ...prev, [targetThreadId]: [] }));
    setDraftImagesByThread((prev) => ({ ...prev, [targetThreadId]: [] }));
    const prior = pendingClientReqByThreadRef.current[targetThreadId];
    const retry = prior?.text === text ? prior : undefined;
    if (waitingForTurn || activeQueue?.items.some(item => item.status !== 'uncertain')) {
      const key = retry?.key ?? makeClientRequestId(targetThreadId);
      pendingClientReqByThreadRef.current[targetThreadId] = { key, text };
      setSendingByThread(previous => ({ ...previous, [targetThreadId]: true }));
      try {
        await workMateRequest(threadUrl(targetThreadId) + '/queue', 'POST', {
          body: text, messageReferences, clientRequestId: key, receiptMemberId: activeThread?.activeOwnerMemberId, autoDeliver: true
        });
        delete pendingClientReqByThreadRef.current[targetThreadId];
        refreshConversationControls();
      } catch (error) {
        restoreUnconfirmedDraft();
        showChatNotice((error as Error).message);
      } finally {
        setSendingByThread(previous => ({ ...previous, [targetThreadId]: false }));
      }
      return;
    }
    await submitMessageToThread(targetThreadId, text, {
      restoreOnFail: restoreUnconfirmedDraft, messageReferences
    });
  };

  const updateDevelopmentThread = (thread: ThreadRecord) => {
    setThreads(current => current.map(item => item.id === thread.id ? thread : item));
    setSidebarMates(current => current.map(item => item.thread.id === thread.id ? {...item,thread} : item));
  };
  const setComposerMode = async (threadId: string, mode: ComposerMode) => {
    const patch = mode === 'plan' ? { interactionMode: 'plan' } : { interactionMode: 'default', permissionMode: mode };
    const { thread } = await workMateRequest<{ thread: ThreadRecord }>(threadUrl(threadId), 'PATCH', patch);
    updateDevelopmentThread(thread);
  };

  const forkAtMessage = async (message: ThreadMessageRecord) => {
    try {
      const { thread, messages } = await workMateRequest<{ thread: ThreadRecord; messages: ThreadMessageRecord[] }>(
        threadUrl(message.threadId) + '/fork', 'POST', { upToMessageId: message.id }
      );
      setThreads(current => [thread, ...current.filter(item => item.id !== thread.id)]);
      views.put(threadUrl(thread.id), { thread, messages });
      if (activeThreadIdRef.current === message.threadId) handleSelectExistingThread(thread.id);
    } catch (error) { showChatNotice((error as Error).message); }
  };

  const getSelectedOptionsForClarifyQuestion = (
    messageId: string,
    q: ClarificationCardData['questions'][number]
  ): string[] => {
    const chosen = clarifySelections[messageId]?.[q.id];
    if (chosen && chosen.length > 0) return chosen;
    return q.options.length > 0 ? [q.options[0]] : [];
  };

  const handleToggleClarifyOption = (
    messageId: string,
    q: ClarificationCardData['questions'][number],
    option: string
  ) => {
    setClarifySelections((prev) => {
      const msgMap = prev[messageId] || {};
      const current = msgMap[q.id] ?? (q.options.length > 0 ? [q.options[0]] : []);
      let next: string[];
      if (q.multiSelect) {
        next = current.includes(option)
          ? current.filter((o) => o !== option)
          : [...current, option];
        if (next.length === 0) next = [option];
      } else {
        next = [option];
      }
      return {
        ...prev,
        [messageId]: {
          ...msgMap,
          [q.id]: next
        }
      };
    });
  };

  const handleConfirmClarificationCard = async (
    msg: ThreadMessageRecord,
    useDefaults: boolean
  ) => {
    if (!msg.clarificationCard || sendingByThread[msg.threadId]) return;
    const card = msg.clarificationCard;
    const note = (clarifyNotes[msg.id] || '').trim();
    const answerLines: string[] = [];
    const summaryParts: string[] = [];

    card.questions.forEach((q, idx) => {
      const picked = useDefaults
        ? q.options.length > 0
          ? [q.options[0]]
          : []
        : getSelectedOptionsForClarifyQuestion(msg.id, q);
      const valText = picked.length > 0 ? picked.join(locale === 'en' ? ', ' : '、') : L('按合理默认处理', 'Use recommended default');
      answerLines.push(`${idx + 1}. ${q.question}${locale === 'en' ? ': ' : '：'}${valText}`);
      summaryParts.push(valText);
    });

    if (note) {
      answerLines.push(`${L('补充说明：', 'Additional notes: ')}${note}`);
      summaryParts.push(note);
    }

    const header = useDefaults
      ? L('【已确认需求：按默认推荐方案立即立项派发任务】', '[Confirmed: Dispatch task immediately with recommended defaults]')
      : L('【已确认需求：请按以下确认项立即立项派发任务】', '[Confirmed: Dispatch task immediately with these selections]');
    const fullText = `${header}\n${answerLines.join('\n')}`;
    const shortSummary = summaryParts.join(' · ').slice(0, 140);

    await submitMessageToThread(msg.threadId, fullText, {
      clarifyReply: {
        messageId: msg.id,
        summary: shortSummary
      }
    });
  };

  const continueTurn = async (message: ThreadMessageRecord) => {
    if (resumingMessage) return;
    setResumingMessage(message.id);
    try {
      const res = await fetch(`/api/v2/threads/${encodeURIComponent(message.threadId)}/messages/${encodeURIComponent(message.id)}/continue`, { method: 'POST', signal: AbortSignal.timeout(30_000) });
      const result = await res.json().catch(() => ({}));
      if (activeThreadIdRef.current !== message.threadId) return;
      if (!res.ok) {
        showChatNotice(result.message || result.error || L('暂时无法继续处理，请重试。', 'Could not resume. Try again.'));
        return;
      }
      await loadThread(message.threadId);
      const notices: Record<string, string> = {
        completed: L('已找回原回复', 'Recovered original reply'),
        waiting: L('原任务仍在执行，收到回复后会自动显示', 'Task still running; reply will appear automatically'),
        stopping: L('执行节点正在停止原任务，结束后可以继续', 'Node is stopping previous run; continue once stopped'),
        unreachable: L('暂时连不上原执行节点。可以等待重连，也可以切换在线成员后继续', 'Node unreachable. Wait for reconnect or switch to an online member.'),
        unavailable: L('当前成员离线，恢复后可继续，也可以切换成员', 'Member offline. Resume when back online or switch member.'),
        superseded: L('这段对话已经有了新的处理记录', 'A newer turn already exists in this thread'),
        busy: L('这段对话还有任务正在执行', 'Another run is active in this thread')
      };
      if (notices[result.status]) showChatNotice(notices[result.status]);
    } catch {
      showChatNotice(L('暂时连不上工作台。恢复连接后可以再次点继续。', 'Workbench temporarily unreachable. Try resuming again once reconnected.'));
    } finally { setResumingMessage(null); }
  };

  const handleAbortTurn = async () => {
    const targetThreadId = activeThreadId;
    if (!targetThreadId) return;
    const res = await fetch(`/api/v2/threads/${encodeURIComponent(targetThreadId)}/abort`, {
      method: 'POST'
    });
    if (res.ok) {
      const data = await res.json();
      if (data.nativeStopped === false) {
        showChatNotice(L('停止请求已发送，执行端尚未确认。', 'Stop requested. The executor has not confirmed yet.'));
      }
      if (activeThreadIdRef.current === targetThreadId && data.messages) {
        setMessagesThreadId(targetThreadId);
        views.put(threadUrl(targetThreadId),{messages:data.messages});
        setMessages(data.messages);
      }
      streamingDeltaSeqRef.current = {};
      setStreamingDeltas({});
    }
    setSendingByThread((prev) => ({ ...prev, [targetThreadId]: false }));
  };

  const handleSaveThreadTitle = async () => {
    if (!activeThread || isPendingThreadId(activeThread.id)) {
      setEditingThreadTitle(false);
      return;
    }
    const trimmed = threadTitleDraft.trim();
    setEditingThreadTitle(false);
    if (!trimmed || trimmed === activeThread.title) return;
    const res = await fetch(`/api/v2/threads/${encodeURIComponent(activeThread.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: trimmed })
    });
    if (res.ok) {
      await loadBootstrap(true);
    }
  };

  const handleChooseThreadWorkspace = async () => {
    if (!activeThread || isPendingThreadId(activeThread.id)) return;
    window.dispatchEvent(new CustomEvent('duolawork:choose-workspace',{detail:{threadId:activeThread.id}}));
  };

  const handleRefreshMembers = async () => {
    setRefreshingMembers(true);
    try {
      const res = await fetch('/api/v2/members/refresh-health', { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.members)) setMembers(data.members);
      }
    } finally {
      setRefreshingMembers(false);
    }
  };

  const handleCopyArtifact = async () => {
    if (!docDraft) return;
    try {
      await navigator.clipboard.writeText(docDraft);
      setDocNotice(L('已复制到剪贴板', 'Copied to clipboard'));
    } catch {
      const ta = document.createElement('textarea');
      ta.value = docDraft;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setDocNotice(L('已复制文本', 'Copied text'));
    }
    setTimeout(() => setDocNotice(''), 2500);
  };

  const handleExportArtifact = () => {
    const filename = artifact?.title || 'duolawork-artifact.md';
    const blob = new Blob([docDraft], { type: 'text/markdown;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = filename.endsWith('.md') ? filename : `${filename}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(href);
    setDocNotice(L(`已导出 ${a.download}`, `Exported ${a.download}`));
    setTimeout(() => setDocNotice(''), 2500);
  };

  const handleSaveArtifact = async () => {
    const selected = selectionRef.current;
    if (!artifact || selected?.kind !== 'document' || selected.id !== artifact.id) return;
    const res = await fetch(`/api/v2/artifacts/${encodeURIComponent(artifact.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedBaseVersion: artifact.headVersion,
        content: docDraft
      })
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!isSameSpaceSelection(selectionRef.current, selected)) return;
    documentRequest.current++;
    views.put('/api/v2/artifacts/'+encodeURIComponent(data.artifact.id),{artifact:data.artifact, versions:data.versions || []});
    setArtifact(data.artifact);
    setVersions(data.versions || []);
    setDocDraft(data.artifact.content);
    setDocEditing(false);
    if (activeThreadId) {
      void loadSpace(spaceThreadId);
    }
    setDocNotice(
      data.conflict
        ? L('检测到版本冲突，已另存为冲突分支版本', 'Version conflict detected; saved as a conflict branch version')
        : L(`已保存为 v${data.artifact.headVersion}`, `Saved as v${data.artifact.headVersion}`)
    );
    setTimeout(() => setDocNotice(''), 3000);
  };

  const addDraftRefs = (targetId: string, refs: SpaceReferenceChip[]) => {
    setDraftRefsByThread((prev) => {
      const cur = prev[targetId] || [];
      const add = refs.filter((c) => !cur.some((x) => x.kind === c.kind && x.id === c.id));
      return add.length ? { ...prev, [targetId]: [...cur, ...add] } : prev;
    });
    setTimeout(() => inputRef.current?.focus(), 40);
  };

  const copyMessageBody = (id: string, text: string) => {
    copyText(text);
    setCopiedMsgId(id);
    setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 1500);
  };

  const quoteMessageToThread = (
    targetId: string,
    msg: { id: string; text: string; author: string; sourceThreadId: string; sourceTitle?: string },
    switchThread = false
  ) => {
    if (!targetId) return;
    const clean = msg.text.trim();
    const preview = clean.replace(/\s+/g, ' ').slice(0, 80);
    const cross = targetId !== msg.sourceThreadId;
    const srcLabel = msg.sourceTitle || L('原会话', 'Conversation');
    const title = cross
      ? (preview.slice(0, 42) || L('转发消息', 'Forwarded message'))
      : `${msg.author}: ${preview.slice(0, 38)}`;
    const subLabel = cross ? `${L('来自', 'From')} ${srcLabel}` : undefined;
    const snippet = cross
      ? `${L('转发自', 'Forwarded from')}「${srcLabel}」· ${msg.author}:\n${clean}`
      : `${msg.author}:\n${clean}`;
    addDraftRefs(targetId, [{
      kind: 'message',
      id: msg.id,
      title,
      subLabel,
      snippet,
      sourceThreadId: msg.sourceThreadId,
      sourceTitle: msg.sourceTitle
    }]);
    if (switchThread && targetId !== activeThreadIdRef.current) {
      handleSelectExistingThread(targetId);
      requestAnimationFrame(() => inputRef.current?.focus());
      setTimeout(() => inputRef.current?.focus(), 80);
    } else {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  const quoteMessageToComposer = (id: string, text: string, author: string) => {
    if (!activeThreadId) return;
    quoteMessageToThread(
      activeThreadId,
      { id, text, author, sourceThreadId: activeThreadId, sourceTitle: activeThread?.title },
      false
    );
  };

  const handleQuoteToChat = (ref: SpaceReferenceChip) => {
    const targetId = spaceChatThread?.id;
    if (!targetId) return;
    if (viewMode !== 'thread' || targetId !== activeThreadId) handleSelectExistingThread(targetId);
    if (isMobileViewport()) setSpaceOpen(false);
    addDraftRefs(targetId, [ref]);
  };

  const uploadChatImages = async (files: File[]) => {
    const targetThreadId = activeThreadId;
    if (!targetThreadId || files.length === 0) return;
    if (isPendingThreadId(targetThreadId)) {
      showChatNotice(L('新对话创建中，请稍候再添加图片', 'Thread is still creating; please wait a moment'));
      return;
    }
    const isImage = (f: File) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(f.name);
    const imageFiles = files.filter(isImage);
    const otherFiles = files.filter((f) => !isImage(f));
    if (otherFiles.length > 0) void uploadFilesToThreadSpace(targetThreadId, otherFiles);
    if (imageFiles.length === 0) return;
    setUploadingChatImages(true);
    const added: Array<{ id: string; name: string; url: string }> = [];
    const failedNames: string[] = [];
    try {
      for (const file of imageFiles) {
        if (file.size > 16 * 1024 * 1024) {
          failedNames.push(`${file.name}(${L('超16MiB', '>16MiB')})`);
          continue;
        }
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error(L('读取失败', 'Read failed')));
            reader.readAsDataURL(file);
          });
          const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
          const res = await fetch(`/api/v2/threads/${encodeURIComponent(targetThreadId)}/chat-images`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: file.name || `image-${Date.now()}.png`,
              mimeType: file.type || 'image/png',
              dataBase64: base64
            })
          });
          if (res.ok) {
            const data = await res.json();
            if (data.image?.id && data.image?.url) {
              added.push({ id: data.image.id, name: data.image.name, url: data.image.url });
            }
          } else {
            failedNames.push(file.name);
          }
        } catch {
          failedNames.push(file.name);
        }
      }
      if (added.length > 0) {
        setDraftImagesByThread((prev) => ({
          ...prev,
          [targetThreadId]: [...(prev[targetThreadId] || []), ...added]
        }));
        setTimeout(() => inputRef.current?.focus(), 40);
      }
      if (failedNames.length > 0) {
        showChatNotice(L(`部分图片添加失败：${failedNames.join('、')}`, `Some images failed: ${failedNames.join(', ')}`));
      }
    } finally {
      setUploadingChatImages(false);
    }
  };

  const chatImageActions = useMemo<MarkdownImageActions>(
    () => ({
      onSaveToSpace: async (src: string, alt: string) => {
        if (!activeThreadId) return 'error';
        try {
          const res = await fetch(
            `/api/v2/threads/${encodeURIComponent(activeThreadId)}/space/import-image`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ src, name: alt || undefined })
            }
          );
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showChatNotice(err.message || err.error || L('保存到资料区失败', 'Failed to save to Materials'));
            return 'error';
          }
          const data = await res.json();
          await loadSpace(spaceThreadId);
          setSpaceOpen(true);
          setSpaceTab('documents');
          showChatNotice(
            data.alreadyInSpace
              ? L('该图片已在右侧资料区中', 'Image already exists in Materials')
              : L(`已保存到资料区：${data.file?.name || alt || '图片'}`, `Saved to Materials: ${data.file?.name || alt || 'image'}`)
          );
          return data.alreadyInSpace ? 'already' : 'saved';
        } catch {
          showChatNotice(L('保存到资料区失败', 'Failed to save to Materials'));
          return 'error';
        }
      },
      onOpenInSpace: (fileId: string) => {
        setSpaceOpen(true);
        setSpaceTab('documents');
        setSpaceSelection({ kind: 'file', id: fileId });
      },
      onDownloadLocal: (src: string, alt: string) => {
        triggerMediaDownload(src, alt);
        showChatNotice(L('已开始下载到本地', 'Download started'));
      }
    }),
    [activeThreadId, L, loadSpace, setSpaceSelection, showChatNotice]
  );

  const chatSpaceResolver = useMemo<MarkdownSpaceResolver>(() => {
    const folderById = new Map(spaceFolders.map((f) => [f.id, f]));
    const folderPathById = new Map<string, string>();
    for (const f of spaceFolders) {
      const parts: string[] = [];
      const seen = new Set<string>();
      let cur: SpaceFolderRecord | undefined = f;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        parts.unshift(cur.title);
        cur = cur.parentFolderId ? folderById.get(cur.parentFolderId) : undefined;
      }
      folderPathById.set(f.id, parts.join('/'));
    }
    return {
      threadId: activeThreadId,
      hasWorkspace: Boolean(activeThread?.workspacePath),
      workspacePath: activeThread?.workspacePath ?? null,
      folders: spaceFolders.map((f) => ({
        id: f.id,
        title: f.title,
        path: folderPathById.get(f.id) || f.title
      })),
      items: spaceItems.map((it) => ({
        kind: it.kind,
        id: it.id,
        title: it.title,
        folderPath: it.folderId ? folderPathById.get(it.folderId) || '' : '',
        previewKind: it.previewKind,
        url: it.url
      })),
      onOpenItem: (it) => {
        setSpaceOpen(true);
        setSpaceTab('documents');
        setSpaceSelection({ kind: it.kind, id: it.id });
      },
      onOpenFolder: (folderId) => {
        setSpaceOpen(true);
        setSpaceTab('documents');
        setSpaceSelection(null);
        setSpaceFocusFolderReq({ threadId: activeThreadId, folderId, seq: Date.now() });
      },
      onOpenWorkspaceFile: (filePath, label, previewKind) => {
        void openMaterialPopout({ kind: 'workspace_file', id: filePath, threadId: activeThreadId, title: label || filePath.split('/').pop() || filePath, previewKind });
      },
      onQuoteLocalFile: ({ path: filePath, label, lineRange }) => {
        if (!activeThreadId) return;
        const fullRef = lineRange ? `${filePath}#${lineRange}` : filePath;
        addDraftRefs(activeThreadId, [{
          id: fullRef,
          kind: 'local_file',
          title: label || filePath.split(/[/\\]/).pop() || filePath,
          subLabel: lineRange || undefined,
          snippet: `[${label || filePath}](${fullRef})`
        }]);
      },
      ...(getDesktopBridge()?.revealInFolder ? {
        onRevealLocalFile: (filePath: string) => {
          void getDesktopBridge()!.revealInFolder!(filePath).then(r => {
            if (r && r.ok === false) showChatNotice(r.error || L('文件不存在', 'File not found'));
          });
        }
      } : {})
    };
  }, [activeThreadId, activeThread?.workspacePath, spaceFolders, spaceItems, setSpaceSelection]);

  const uploadFilesToThreadSpace = async (targetThreadId: string, files: File[]) => {
    let uploaded = 0;
    const attachedChips: SpaceReferenceChip[] = [];
    const failedNames: string[] = [];
    for (const file of files) {
      if (file.size > 100 * 1024 * 1024) {
        failedNames.push(`${file.name}(>100MiB)`);
        continue;
      }
      try {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch(`/api/v2/threads/${encodeURIComponent(targetThreadId)}/space/files/upload`, {
          method: 'POST',
          body: form
        });
        if (res.ok) {
          uploaded += 1;
          const f = (await res.json().catch(() => null))?.file;
          if (f?.id) {
            const url = `/api/v2/space/files/${encodeURIComponent(f.id)}`;
            attachedChips.push({ id: f.id, kind: 'file', title: f.name || file.name, url, snippet: `[${f.name || file.name}](${url})` });
          }
        } else {
          failedNames.push(file.name);
        }
      } catch {
        failedNames.push(file.name);
      }
    }
    if (attachedChips.length > 0) addDraftRefs(targetThreadId, attachedChips);
    if (uploaded > 0) await loadSpace(spaceThreadId);
    if (failedNames.length > 0) {
      showChatNotice(uploaded ? L(`已上传 ${uploaded} 份，失败：${failedNames.join('、')}`, `Uploaded ${uploaded}; failed: ${failedNames.join(', ')}`) : L(`上传失败：${failedNames.join('、')}`, `Upload failed: ${failedNames.join(', ')}`));
    } else if (uploaded > 0) {
      showChatNotice(L(`已添加 ${uploaded} 份文件，可直接发送`, `Attached ${uploaded} files`));
    }
  };

  const handleSendArtifactBackToOriginChat = async () => {
    const selected = selectionRef.current;
    if (!artifact || selected?.kind !== 'document' || selected.id !== artifact.id) return;
    let latestArt = artifact;
    if (docEditing && docDraft !== artifact.content) {
      const res = await fetch(`/api/v2/artifacts/${encodeURIComponent(artifact.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedBaseVersion: artifact.headVersion,
          content: docDraft
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (!isSameSpaceSelection(selectionRef.current, selected)) return;
        documentRequest.current++;
        latestArt = data.artifact;
        views.put('/api/v2/artifacts/'+encodeURIComponent(data.artifact.id),{artifact:data.artifact, versions:data.versions || []});
    setArtifact(data.artifact);
        setVersions(data.versions || []);
      }
    }
    const originThreadId = latestArt.sourceThreadId;
    setDocEditing(false);
    handleSelectExistingThread(originThreadId);
    setInputDrafts((prev) => ({
      ...prev,
      [originThreadId]: L(
        `请按《${latestArt.title}》(v${latestArt.headVersion}) 的最新修改继续调整`,
        `Continue revising "${latestArt.title}" (v${latestArt.headVersion}) based on the latest edits`
      )
    }));
    setTimeout(() => inputRef.current?.focus(), 60);
  };

  const handleSubmitNewTask = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const targetThreadId = newTaskThreadId || activeThreadId;
    const requirement = newTaskTitle.trim();
    if (!targetThreadId || !requirement) return;
    const leadId = newTaskLeadId || activeThread?.activeOwnerMemberId || members[0]?.id || '';
    const leadMember = memberById.get(leadId);
    const leadName = leadMember?.name || leadId;
    const kindPrefix =
      newTaskKind === 'scheduled'
        ? L(`【循环定时任务 · 交给 ${leadName}】`, `[Scheduled Task · Assigned to ${leadName}] `)
        : L(`【一次性任务 · 交给 ${leadName}】`, `[One-off Task · Assigned to ${leadName}] `);
    const messageBody = `${kindPrefix}${requirement}`;

    setTaskModalOpen(false);
    setLeadMenuOpen(false);
    setNewTaskTitle('');

    if (isPendingThreadId(targetThreadId)) {
      await submitMessageToThread(targetThreadId, messageBody, {
        restoreOnFail: () => { setNewTaskTitle(requirement); setTaskModalOpen(true); }
      });
      return;
    }
    const signature = JSON.stringify([activeThreadId, targetThreadId, messageBody, leadId]);
    if (taskDispatchRequest.current?.signature !== signature) {
      taskDispatchRequest.current = { signature, id: makeClientRequestId(activeThreadId) };
    }
    const dispatch = taskDispatchRequest.current;
    try {
      await workMateRequest(threadUrl(activeThreadId) + '/workmates/flow', 'POST', {
        targetThreadId, eventId: dispatch.id, body: messageBody, memberId: leadId, assignTask: true
      });
      if (taskDispatchRequest.current === dispatch) taskDispatchRequest.current = null;
      if (activeThreadIdRef.current === activeThreadId && targetThreadId !== activeThreadId) {
        handleSelectExistingThread(targetThreadId);
      }
    } catch (error) {
      setNewTaskTitle(requirement);
      setTaskModalOpen(true);
      showChatNotice((error as Error).message);
    }
  };

  const handlePauseTask = async (taskId: string, paused: boolean) => {
    try {
      const response = await fetch('/api/v2/tasks/' + encodeURIComponent(taskId) + '/pause', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused })
      });
      if (!response.ok) throw new Error();
      await loadBootstrap(true);
      if (viewMode === 'task') await loadTaskDetail(taskId);
    } catch {
      showChatNotice(L('未能更新任务状态，请稍后再试', 'Failed to update task status. Retry shortly.'));
    }
  };

  const handleToggleScheduleById = async (taskId: string, enabled: boolean) => {
    const res = await fetch(`/api/v2/tasks/${encodeURIComponent(taskId)}/schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    if (!res.ok) {
      showChatNotice(L('更新定时启停状态失败', 'Failed to update schedule toggle'));
      return;
    }
    if (viewMode === 'task' && activeTaskId === taskId) {
      await loadTaskDetail(taskId, taskDetail?.activeRun?.id);
    }
    await loadBootstrap(true);
  };

  const handleRunTaskNowById = async (taskId: string, retryFromRunId?: string) => {
    const res = await fetch(`/api/v2/tasks/${encodeURIComponent(taskId)}/run` + (retryFromRunId ? '?retryFromRunId=' + encodeURIComponent(retryFromRunId) : ''), {
      method: 'POST'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showChatNotice(data.message || data.error || L('触发任务失败', 'Failed to trigger task run'));
      return;
    }
    if (viewMode === 'task' && activeTaskId === taskId) {
      await loadTaskDetail(taskId, data.run?.id);
    }
    await loadBootstrap(true);
    showChatNotice(L('已触发新一轮任务执行', 'Triggered a new task run'));
  };

  const handleCancelRun = async (runId: string) => {
    const res = await fetch(`/api/v2/runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST'
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showChatNotice(err.message || L('停止任务失败', 'Failed to stop run'));
      return;
    }
    if (viewMode === 'task' && activeTaskId) {
      await loadTaskDetail(activeTaskId, runId);
    }
    await loadBootstrap(true);
    showChatNotice(L('已停止本轮执行', 'Stopped current run'));
  };

  const handleDeleteTask = async (taskId: string) => {
    deletingTaskIdRef.current = taskId;
    try {
      const res = await fetch(`/api/v2/tasks/${encodeURIComponent(taskId)}`, {
        method: 'DELETE'
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showChatNotice(err.message || L('删除任务失败', 'Failed to delete task'));
        return;
      }
      const data = await res.json().catch(() => ({}));
      setConfirmDeleteTaskId(null);
      if (viewMode === 'task' && activeTaskId === taskId) {
        setTaskDetail(null);
        setActiveTaskId('');
        if (data.sourceThreadId) {
          setActiveThreadId(data.sourceThreadId);
          setViewMode('thread');
        } else {
          setViewMode('schedules');
        }
      }
      await loadBootstrap(true);
      if (activeThreadId) {
        await loadSpace(spaceThreadId);
      }
      showChatNotice(L('已删除任务', 'Task deleted'));
    } finally {
      if (deletingTaskIdRef.current === taskId) {
        deletingTaskIdRef.current = null;
      }
    }
  };

  const handleSyncProtocolMemory = async (): Promise<{ version: string; memberCount: number } | null> => {
    const res = await fetch('/api/v2/members/sync-protocol-memory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'ui_manual_sync' })
    });
    if (!res.ok) {
      showChatNotice(L('触发全员协作记忆更新失败', 'Failed to sync collaboration protocol memory'));
      return null;
    }
    const data = await res.json();
    return { version: String(data.version || ''), memberCount: Number(data.memberCount || members.length) };
  };

  const renderOutcomeQuestion = (run: TaskRunRecord) => {
    const step=run.progress?.find(s=>s.confirmation==='manual');
    if (!step) return null;
    const verify=async(confirmedByUser:boolean) => {
      try {
        const res=await fetch('/api/v2/runs/'+encodeURIComponent(run.id)+'/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({stepId:step.stepId,confirmedByUser})});
        if (!res.ok) throw new Error();
        await loadBootstrap(true);
        if (viewMode==='task' && activeTaskId) await loadTaskDetail(activeTaskId,run.id);
      } catch { showChatNotice(L('核对状态暂未更新，请稍后再试', 'Verification status not updated yet. Retry shortly.')); }
    };
    return <div className="task-outcome-question">
      <span>{run.waitingQuestion}</span>
      {step.canReadBack && <button type="button" onClick={()=>void verify(false)}>{L('重新核对', 'Re-verify')}</button>}
      <button type="button" onClick={()=>void verify(true)}>{L('我已核实结果', 'Confirmed')}</button>
    </div>;
  };

  const handleReplyWaitingRun = async (runId: string) => {
    const waitingReplyText = waitingReplies[runId] ?? '';
    if (!waitingReplyText.trim()) return;
    const res = await fetch(`/api/v2/runs/${encodeURIComponent(runId)}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reply: waitingReplyText.trim() })
    });
    if (!res.ok) return;
    updateWaitingReply(runId, '');
    if (viewMode === 'task' && activeTaskId) {
      await loadTaskDetail(activeTaskId, runId);
    }
    if (activeThreadId) {
      await loadThread(activeThreadId);
    }
  };

  const handleToggleDuolabase = async () => {
    const res = await fetch('/api/v2/settings/duolabase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !duolabaseStatus.enabled })
    });
    if (!res.ok) return;
    const data = await res.json();
    views.expire('/api/v2/duolabase/', true);
    setDuolabaseStatus({ ...DEFAULT_DB_STATUS, ...data });
  };

  const sending = Boolean(activeThreadId && sendingByThread[activeThreadId]);
  const currentOwner = activeThread ? memberById.get(activeThread.activeOwnerMemberId) : null;
  const ownerDriver = currentOwner?.driverKind === 'remote-node' ? currentOwner.config.localDriverKind : currentOwner?.driverKind;
  const quotaRevision = messagesThreadId === activeThreadId
    ? messages.findLast(message => message.authorKind === 'agent' &&
      ['completed', 'failed', 'canceled'].includes(message.turnStatus))?.updatedAt
    : undefined;
  const canChooseWorkspace = canSelectWorkspaceDirectory(currentOwner);
  const showWorkspaceBinding = canChooseWorkspace || Boolean(activeThread?.workspacePath);
  const workspaceOnAnotherComputer = Boolean(activeThread?.workspace &&
    ['host_unconfigured','root_unavailable'].includes(activeThread.workspace.compatibility));
  const workspacePickerThread = activeThread;
  const hasRunningTurn = sending || waitingForTurn;
  const composerSettings = activeThread && (
    <ComposerSettings key={activeThread.id}
      thread={activeThread}
      members={members}
      ownerName={currentOwner?.name || activeThread.activeOwnerMemberId}
      ownerDriver={typeof ownerDriver === 'string' ? ownerDriver : undefined}
      switching={switchingThreads.has(activeThread.id)}
      controlsEnabled={controlsEnabled && !isPendingThreadId(activeThread.id)}
      inferenceSupported={!isPendingThreadId(activeThread.id) && Boolean(currentOwner) &&
        ['codex-app-server', 'acp-stdio', 'claude-cli'].includes(String(ownerDriver))}
      running={hasRunningTurn}
      native={__DW_NATIVE_SHELL__}
      nativeBack={composerNativeBack}
      onSwitch={handleSwitchOwner}
      onModeChange={mode => setComposerMode(activeThread.id, mode)}
    />
  );
  const spaceThread = threads.find((t) => t.id === spaceThreadId) ?? null;
  const taskThreadId = taskDetail?.task.executionThreadId ?? taskDetail?.task.sourceThreadId;
  const spaceChatThread = viewMode === 'thread' ? activeThread
    : threads.find(thread => thread.id === taskThreadId) ?? sidebarMates.find(mate => mate.thread.id === taskThreadId)?.thread ?? spaceThread;
  const showRightSpace = spaceOpen && (viewMode === 'thread' ? Boolean(activeThread) : viewMode === 'task' && Boolean(taskDetail));
  const isWideTwinLayout = !__DW_NATIVE_SHELL__ && !showRightSpace && commBodyWidth >= 1120;
  const wingDeliverables = useMemo<WingDeliverableItem[]>(
    () =>
      spaceItems
        .slice(0, 4)
        .map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title
        })),
    [spaceItems]
  );
  const activeRefs = activeThread ? draftRefsByThread[activeThread.id] || [] : [];
  const activeDraft = activeThread ? inputDrafts[activeThread.id] || '' : '';

  const renderChatTaskDetails = (task: TaskWithLatestRun, runId?: string) => {
    if (openChatTask?.id !== task.id ||
      ((openChatTask.runId || task.kind === 'scheduled') && openChatTask.runId !== runId)) return null;
    return <div ref={chatTaskDetailRef} className="chat-task-details">
      <WorkMateTaskCard key={task.id + ':' + (openChatTask.runId ?? '')} task={task} members={members}
        initialRunId={openChatTask.runId} refreshKey={task.latestRun?.updatedAt || task.updatedAt}
        close={() => setOpenChatTask(null)} openFull={openFullTask} />
    </div>;
  };

  const taskAnchors = new Set(visibleMessages.flatMap(message => message.taskCard && message.taskCard.kind !== 'handoff'
    ? [message.taskCard.taskId] : []));
  const detachedTasks = tasks.filter(task => task.executionThreadId === activeThreadId && !taskAnchors.has(task.id));

  const rightSpace = showRightSpace ? (
      <CollaborationSpacePanel
        thread={spaceThread}
        executionThread={spaceChatThread}
        pullRequestRequest={pullRequestRequest}
        previewThreadId={viewMode === 'thread' && !isPendingThreadId(activeThreadId) ? activeThreadId || undefined : undefined}
        workMateConflicts={hasLoadedSpace ? spaceData?.data.workMateConflicts : undefined}
        materialsState={materialsState}
        members={members}
        duolabaseStatus={duolabaseStatus}
        hasDesktopDialog={hasDesktopDialog}
        refreshingMembers={refreshingMembers}
        wideSpace={wideSpace}
        onToggleWide={() => setWideSpace((w) => !w)}
        onCloseSpace={() => setSpaceOpen(false)}
        tab={spaceTab}
        onTabChange={setSpaceTab}
        selection={spaceSelection}
        onSelectItem={setSpaceSelection}
        focusFolderRequest={spaceFocusFolderReq?.threadId === activeThreadId ? spaceFocusFolderReq : null}
        folders={spaceFolders}
        items={spaceItems}
        trash={spaceTrash}
        threadTasks={spaceTasks}
        artifact={artifact}
        versions={versions}
        docEditing={docEditing}
        setDocEditing={setDocEditing}
        docDraft={docDraft}
        setDocDraft={setDocDraft}
        docNotice={docNotice}
        onRetryDocument={() => {if (spaceSelection?.kind === 'document') void loadArtifactDetail(spaceSelection.id);}}
        onSaveArtifact={handleSaveArtifact}
        onCopyArtifact={handleCopyArtifact}
        onExportArtifact={handleExportArtifact}
        onSendArtifactBackToOriginChat={handleSendArtifactBackToOriginChat}
        onSelectVersion={(content) => setDocDraft(content)}
        onRefreshSpace={() => loadSpace(spaceThread?.id || activeThreadId)}
        onQuoteToChat={handleQuoteToChat}
        onOpenTask={(tid) => void openTaskInConversation(tid)}
        onOpenCreateTask={() => {
          if (!spaceChatThread) return;
          if (viewMode !== 'thread' || spaceChatThread.id !== activeThreadId) handleSelectExistingThread(spaceChatThread.id);
          setNewTaskThreadId('');
          setNewTaskLeadId(spaceChatThread.activeOwnerMemberId);
          setTaskModalOpen(true);
        }}
        onChooseWorkspace={handleChooseThreadWorkspace}
        onRefreshMembers={handleRefreshMembers}
        onToggleDuolabase={handleToggleDuolabase}
        onNavigatePage={(page) => setViewMode(page)}
        onFocusChat={() => {
          if (!spaceChatThread) return;
          if (viewMode !== 'thread' || spaceChatThread.id !== activeThreadId) handleSelectExistingThread(spaceChatThread.id);
          setTimeout(() => inputRef.current?.focus(), 40);
        }}
        onNotify={(msg) => {
          setDocNotice(msg);
          setTimeout(() => setDocNotice(''), 3000);
        }}
      />
    ) : null;

  const handleToggleHandoffInspector = useCallback(
    async (keyId: string, meta: HandoffNoticeMeta) => {
      const nextOpen = !expandedHandoffIds[keyId];
      setExpandedHandoffIds((prev) => ({ ...prev, [keyId]: nextOpen }));
      if (!nextOpen || meta.status !== 'pending' || !activeThreadId) return;
      const existing = pendingHandoffPreviews[keyId];
      if (existing && (existing.state === 'loading' || existing.state === 'ready')) return;

      setPendingHandoffPreviews((prev) => ({ ...prev, [keyId]: { state: 'loading' } }));
      try {
        const res = await fetch(
          `/api/v2/threads/${encodeURIComponent(activeThreadId)}/handoff-preview?memberId=${encodeURIComponent(meta.toMemberId)}`
        );
        if (!res.ok) throw new Error('preview failed');
        const data = (await res.json()) as { meta: HandoffNoticeMeta };
        setPendingHandoffPreviews((prev) => ({
          ...prev,
          [keyId]: { state: 'ready', meta: data.meta }
        }));
      } catch {
        setPendingHandoffPreviews((prev) => ({ ...prev, [keyId]: { state: 'error' } }));
      }
    },
    [expandedHandoffIds, activeThreadId, pendingHandoffPreviews]
  );

  const handleCopyHandoffPreview = useCallback(async (keyId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setCopiedHandoffId(keyId);
    setTimeout(() => setCopiedHandoffId((cur) => (cur === keyId ? null : cur)), 2000);
  }, []);

  const renderHandoffDivider = (keyId: string, meta: HandoffNoticeMeta, lateReplies?: ThreadMessageRecord[]) => {
    const isPending = meta.status === 'pending';
    const loadedPending = isPending ? pendingHandoffPreviews[keyId] : undefined;
    const detailMeta = loadedPending?.meta ?? meta;
    const sourceIds = lateReplies
      ? [...new Set(lateReplies.map((reply) => reply.authorId))]
      : meta.fromMemberId ? [meta.fromMemberId] : [];
    const lateSeqs = lateReplies?.map((reply) => reply.seq) ?? detailMeta.lateArrivalSeqs ?? [];
    const toMember = memberById.get(detailMeta.toMemberId);
    const expanded = Boolean(expandedHandoffIds[keyId]);

    const fmtSize = (bytes?: number) => {
      if (!bytes || bytes <= 0) return '0 B';
      if (bytes < 1024) return `${bytes} B`;
      return `${(bytes / 1024).toFixed(1)} KB`;
    };

    const statusLabel = isPending
      ? L('上下文交接待处理', 'Handoff pending')
      : lateReplies
        ? L('已补交跨成员回复', 'Late member replies synced')
        : L('上下文已交接', 'Context handed off');

    const statsSummary = lateReplies
      ? L(`· ${lateReplies.length} 条`, `· ${lateReplies.length}`)
      : detailMeta.handoffBytes !== undefined
        ? L(
            `· ${detailMeta.strategy === 'full_thread_summary' ? '完整' : '增量'} · ${detailMeta.includedCount ?? 0} 条 · ${fmtSize(detailMeta.handoffBytes)}`,
            `· ${detailMeta.strategy === 'full_thread_summary' ? 'Full' : 'Delta'} · ${detailMeta.includedCount ?? 0} msgs · ${fmtSize(detailMeta.handoffBytes)}`
          )
        : isPending
          ? L('· 点击预览', '· Click to preview')
          : '';

    const ratioPct =
      detailMeta.budgetBytes && detailMeta.budgetBytes > 0 && detailMeta.handoffBytes !== undefined
        ? Math.min(100, Math.round((detailMeta.handoffBytes / detailMeta.budgetBytes) * 100))
        : 0;

    return (
      <div key={keyId} className={`handoff-divider-wrap ${isPending ? 'is-pending' : 'is-delivered'}`}>
        <div className="handoff-divider-row">
          <button
            type="button"
            className="handoff-divider-pill"
            onClick={() => void handleToggleHandoffInspector(keyId, meta)}
            aria-expanded={expanded}
          >
            <ArrowLeftRight size={13} className="handoff-icon" />
            <span className="handoff-status-text">{statusLabel}</span>
            {sourceIds.map((id) => {
              const member = memberById.get(id);
              return (
                <span key={id} className="handoff-member-chip">
                  <AgentAvatar small id={id} name={member?.name ?? id} platformId={member?.platformId} />
                  <span>{member?.name ?? id}</span>
                </span>
              );
            })}
            {sourceIds.length > 0 && <span className="handoff-arrow" aria-hidden="true">→</span>}
            <span className="handoff-member-chip handoff-member-target">
              <AgentAvatar
                small
                id={toMember?.id || detailMeta.toMemberId}
                name={toMember?.name || detailMeta.toMemberId}
                platformId={toMember?.platformId}
              />
              <span>{toMember?.name || detailMeta.toMemberId}</span>
            </span>
            {statsSummary && <span className="handoff-meta-brief">{statsSummary}</span>}
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>

        {expanded && (
          <div className="handoff-inspector-card" role="region" aria-label={L('上下文交接详情', 'Context Handoff Details')}>
            {loadedPending?.state === 'loading' ? (
              <div className="handoff-inspector-loading">{L('正在计算即将交接的上下文范围…', 'Calculating context scope for handoff…')}</div>
            ) : loadedPending?.state === 'error' ? (
              <div className="handoff-inspector-loading">{L('暂无法加载上下文预览', 'Unable to load context preview')}</div>
            ) : (
              <>
                <div className="handoff-inspector-head">
                  <div className="handoff-inspector-badges">
                    <span className="handoff-badge">
                      {detailMeta.strategy === 'full_thread_summary'
                        ? L('完整上下文模式', 'Full context mode')
                        : L('增量同步模式', 'Incremental sync mode')}
                    </span>
                    <span className="handoff-badge is-subtle">
                      {lateReplies ? L('跨成员补交', 'Cross-member backfill') : L('成员切换交接', 'Owner handoff')}
                    </span>
                    {isPending && (
                      <span className="handoff-badge is-pending">
                        {L('待发送下条消息时触发', 'Applies on next message')}
                      </span>
                    )}
                  </div>
                  <div className="handoff-inspector-budget">
                    <span>
                      {L(
                        `已占 ${fmtSize(detailMeta.handoffBytes)} / 上限 ${fmtSize(detailMeta.budgetBytes)}`,
                        `Used ${fmtSize(detailMeta.handoffBytes)} / Limit ${fmtSize(detailMeta.budgetBytes)}`
                      )}
                    </span>
                  </div>
                </div>

                {detailMeta.budgetBytes ? (
                  <div className="handoff-budget-bar" aria-hidden="true">
                    <div
                      className={`handoff-budget-fill ${ratioPct >= 78 ? 'is-high' : ''}`}
                      style={{ width: `${ratioPct}%` }}
                    />
                  </div>
                ) : null}

                <div className="handoff-chip-list">
                  <span className="handoff-chip">
                    {(detailMeta.includedCount ?? 0) > 0
                      ? `${L(`已带入 ${detailMeta.includedCount} 条消息`, `Included ${detailMeta.includedCount} messages`)}${
                          detailMeta.includedFromSeq !== null && detailMeta.includedFromSeq !== undefined
                            ? ` (#${detailMeta.includedFromSeq}..#${detailMeta.includedToSeq})`
                            : ''
                        }`
                      : L('无新增历史消息', 'No new history messages')}
                  </span>
                  {detailMeta.hasAnchor && (
                    <span className="handoff-chip is-accent">{L('初始目标已锚定', 'Initial goal anchored')}</span>
                  )}
                  {detailMeta.hasArtifact && (
                    <span className="handoff-chip is-accent">
                      {L(
                        `关联文稿《${detailMeta.artifactTitle || '未命名'}》v${detailMeta.artifactVersion ?? 1}`,
                        `Linked doc "${detailMeta.artifactTitle || 'Untitled'}" v${detailMeta.artifactVersion ?? 1}`
                      )}
                    </span>
                  )}
                  {(detailMeta.taskCount ?? 0) > 0 && (
                    <span className="handoff-chip">
                      {L(`关联任务 ${detailMeta.taskCount} 项`, `${detailMeta.taskCount} linked tasks`)}
                    </span>
                  )}
                  {(detailMeta.omittedCount ?? 0) > 0 && (
                    <span className="handoff-chip is-warn">
                      {L(
                        `早期折叠 ${detailMeta.omittedCount} 条 (#${detailMeta.omittedFromSeq}..#${detailMeta.omittedToSeq})`,
                        `Collapsed ${detailMeta.omittedCount} earlier (#${detailMeta.omittedFromSeq}..#${detailMeta.omittedToSeq})`
                      )}
                    </span>
                  )}
                  {(detailMeta.truncatedSeqs?.length ?? 0) > 0 && (
                    <span className="handoff-chip is-warn">
                      {L(
                        `超长保留首尾 (#${detailMeta.truncatedSeqs!.join(', #')})`,
                        `Head/tail kept (#${detailMeta.truncatedSeqs!.join(', #')})`
                      )}
                    </span>
                  )}
                  {lateSeqs.length > 0 && (
                    <span className="handoff-chip is-accent">
                      {L(
                        `补交迟到回复 (#${lateSeqs.join(', #')})`,
                        `Late replies (#${lateSeqs.join(', #')})`
                      )}
                    </span>
                  )}
                </div>

                <div className="handoff-preview-box">
                  <div className="handoff-preview-bar">
                    <span>
                      {isPending
                        ? L('预计传递上下文内容（脱敏预览）', 'Planned handoff context (redacted preview)')
                        : L('本次实际传递上下文快照（已脱敏）', 'Delivered context snapshot (redacted)')}
                    </span>
                    {detailMeta.previewText && (
                      <button
                        type="button"
                        className="handoff-copy-btn"
                        onClick={() => void handleCopyHandoffPreview(keyId, detailMeta.previewText || '')}
                      >
                        {copiedHandoffId === keyId ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedHandoffId === keyId ? L('已复制', 'Copied') : L('复制内容', 'Copy')}</span>
                      </button>
                    )}
                  </div>
                  <pre className="handoff-preview-code">
                    {detailMeta.previewText
                      ? detailMeta.previewText
                      : L(
                          '（当前无新增上下文需要附加，直接承接原对话继续交流。）',
                          '(No additional context needed; continuing directly with current thread.)'
                        )}
                  </pre>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  if (authState.authRequired && !authState.authenticated) {
    return (
      <div data-build-id={buildId} className="cloud-auth-screen">
        <form className="cloud-auth-card" onSubmit={(e) => void handleCloudLogin(e)}>
          <div className="flex items-center gap-3">
            <BrandLogo size={38} />
            <div>
              <h1 className="text-base font-semibold m-0">{L('DuolaWork 云端工作台', 'DuolaWork Cloud Workbench')}</h1>
              <p className="text-xs m-0" style={{ color: '#6b7a90' }}>
                {L('请先验证身份，跨设备访问你的对话与定时任务', 'Verify your identity to access threads and schedules across devices')}
              </p>
            </div>
          </div>
          <div className="cloud-auth-tabs">
            <button
              type="button"
              className={authTab === 'password' ? 'active' : ''}
              onClick={() => {
                setAuthTab('password');
                setAuthError('');
              }}
            >
              {L('管理员密码', 'Admin Password')}
            </button>
            <button
              type="button"
              className={authTab === 'code' ? 'active' : ''}
              onClick={() => {
                setAuthTab('code');
                setAuthError('');
              }}
            >
              {L('一次性配对码', 'One-time Code')}
            </button>
          </div>
          {authTab === 'password' ? (
            <input
              type="password"
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
              placeholder={L('输入工作台管理员密码', 'Enter admin password')}
              autoFocus
              className="dw-input"
            />
          ) : (
            <input
              type="text"
              inputMode="numeric"
              value={authCode}
              onChange={(e) => setAuthCode(e.target.value)}
              placeholder={L('输入 6 位一次性登录码', 'Enter 6-digit pairing code')}
              autoFocus
              className="dw-input"
            />
          )}
          {authError && (
            <p className="text-xs m-0" style={{ color: '#be4343' }}>
              {authError}
            </p>
          )}
          <button
            type="submit"
            disabled={authSubmitting || (authTab === 'password' ? !authPassword.trim() : !authCode.trim())}
            className="dw-btn dw-btn-primary w-full justify-center"
          >
            {authSubmitting ? L('验证中…', 'Signing in…') : L('进入工作台', 'Open Workbench')}
          </button>
        </form>
      </div>
    );
  }

  const mobileNavigation = (
    <button
      type="button"
      onClick={() => {
        if (__DW_NATIVE_SHELL__) sidebarOpenedByBack.current = false;
        setMobileSidebarOpen(true);
      }}
      className="dw-btn dw-btn-ghost dw-btn-icon mobile-nav-trigger"
      aria-label={L('打开侧边导航', 'Open navigation sidebar')}
      aria-controls="workbench-sidebar"
      aria-expanded={mobileSidebarOpen}
    >
      {__DW_NATIVE_SHELL__ && viewMode === 'thread' ? <ArrowLeft size={20} /> : <Menu size={18} />}
    </button>
  );

  return (
    <WorkbenchColumns
      sidebarVisible={!sidebarCollapsed}
      spaceVisible={showRightSpace}
      wideSpace={wideSpace}
      leaveWideSpace={() => setWideSpace(false)}
      data-build-id={buildId}
      className={`communication${mobileSidebarOpen ? ' mobile-sidebar-open' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}
      onClick={() => setLeadMenuOpen(false)}
    >
      {/* Left Sidebar: Exact 1.9.6 DuolaWork Brand + Nav + Spacious Conversations */}
      <aside id="workbench-sidebar" className="comm-sidebar">
        <div className="comm-brand">
          <div className="comm-brand-id">
            <BrandLogo size={34} loop />
            <strong>DuolaWork</strong>
          </div>
        </div>

        <div className="sidebar-search-row">
          <div className="comm-search">
            <Search size={14} />
            <input
              type="text"
              value={threadSearch}
              onChange={(e) => setThreadSearch(e.target.value)}
              onKeyDown={event=>{if(event.key==='Escape')setThreadSearch('');if(event.key==='ArrowDown'){event.preventDefault();document.querySelector<HTMLButtonElement>('.thread-search-results button')?.focus();}}}
              placeholder={t('searchThreads')}
              aria-label={t('searchThreads')}
            />
            {threadSearch && (
              <button type="button" onClick={() => setThreadSearch('')} aria-label={L('清空搜索', 'Clear search')}>
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="sidebar-new-thread-btn"
            aria-label={t('newThreadAria')}
            title={t('newThreadTitle')}
            onClick={() => void handleCreateThread()}
          >
            <Plus size={16} />
          </button>
        </div>

        <div className="sidebar-status-filters" role="tablist" aria-label={L('会话状态筛选', 'Filter conversations by status')}>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarFilter === 'all'}
            className={`sidebar-filter-pill ${sidebarFilter === 'all' ? 'active' : ''}`}
            onClick={() => setSidebarFilter('all')}
          >
            <span>{L('全部', 'All')}</span>
            {visibleThreads.length > 0 && <span className="pill-num">{visibleThreads.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarFilter === 'running'}
            className={`sidebar-filter-pill ${sidebarFilter === 'running' ? 'active' : ''}`}
            onClick={() => setSidebarFilter('running')}
          >
            <span>{L('进行中', 'Active')}</span>
            {runningCount > 0 && <span className="pill-num is-run">{runningCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarFilter === 'waiting'}
            className={`sidebar-filter-pill ${sidebarFilter === 'waiting' ? 'active' : ''}`}
            onClick={() => setSidebarFilter('waiting')}
          >
            <span>{L('待确认', 'Approval')}</span>
            {waitingCount > 0 && <span className="pill-num is-wait">{waitingCount}</span>}
          </button>
        </div>

        <div className="channel-list coss-scroll" data-search-active={Boolean(threadSearch.trim())}>
          {threadSearch.trim()&&<React.Suspense fallback={null}><ThreadSearchResults query={threadSearch.trim()} onOpen={hit=>{
            setThreadSearch('');if(hit.kind==='archive'){setActiveArchiveId(hit.threadId);setViewMode('archive');setMobileSidebarOpen(false);}
            else {handleSelectExistingThread(hit.threadId);if(hit.messageId){const id=hit.messageId;const started=Date.now();const reveal=()=>{const node=document.getElementById(id);if(node){node.scrollIntoView({block:'center'});node.focus({preventScroll:true});}else if(Date.now()-started<5000)requestAnimationFrame(reveal);};requestAnimationFrame(reveal);}}
          }}/></React.Suspense>}
          {pendingNewThread && (() => {
            const pOwner = memberById.get(pendingNewThread.activeOwnerMemberId);
            const pOwnerName = pOwner?.name || pendingNewThread.activeOwnerMemberId;
            const pSelected = viewMode === 'thread' && activeThreadId === pendingNewThread.tempId;
            const pSubtitle =
              pendingNewThread.status === 'creating'
                ? L('正在创建…', 'Creating…')
                : pendingNewThread.status === 'canceled'
                  ? L('已取消', 'Canceled')
                  : L('创建失败', 'Failed');
            return (
              <div
                key={pendingNewThread.tempId}
                data-testid="pending-thread-sidebar-row"
                className={`channel-row ${pSelected ? 'selected' : ''}`}
              >
                <button
                  type="button"
                  onClick={() => {
                    resetTransientMenus();
                    setViewMode('thread');
                    setSpaceSelection(null);
                    activeThreadIdRef.current = pendingNewThread.tempId;
                    setActiveThreadId(pendingNewThread.tempId);
                    setMobileSidebarOpen(false);
                  }}
                  className="channel-open-btn"
                  aria-current={pSelected ? 'true' : undefined}
                  title={`${pOwnerName} · ${pSubtitle}`}
                >
                  <span className="thread-status-dot is-run" aria-hidden="true" />
                  <span className="channel-copy">{pendingNewThread.title}</span>
                  <span className="channel-trailing">
                    <span className="channel-time">{pSubtitle}</span>
                  </span>
                </button>
              </div>
            );
          })()}
          <div className="dw-pm-side" data-testid="preset-sidebar-group">
            <div className="dw-pm-side-hd">
              <span>{L('预设管家', 'Preset Mates')}</span>
              <button type="button" data-testid="preset-add-btn" onClick={() => setPresetMenuOpen(v => !v)}>+ {L('启用', 'Add')}</button>
            </div>
            {presetMenuOpen && (
              <div className="dw-pm-menu" data-testid="preset-catalog-menu">
                {presetCatalog.map(m => (
                  <button key={m.id} type="button" data-testid={`preset-enable-${m.id}`} onClick={() => {
                    setPresetMenuOpen(false);
                    const projectId = m.scope === 'project'
                      ? (activeThread?.projectId && activeThread.projectId !== '__personal_global__' ? activeThread.projectId : (projects[0]?.id || 'default'))
                      : null;
                    void fetch('/api/v2/presets', {
                      method: 'POST', headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ presetId: m.id, projectId })
                    }).then(r => r.json()).then(async d => {
                      await loadBootstrap(true);
                      if (d.instance?.threadId) handleSelectExistingThread(d.instance.threadId);
                    });
                  }}>{m.title} ({m.scope === 'project' ? L('当前项目', 'Project') : L('个人', 'Global')})</button>
                ))}
              </div>
            )}
            {presetInstances.filter(p => p.scope === 'personal_global' && p.threadId).map(p => (
              <div key={p.id} className={`channel-row ${viewMode === 'thread' && activeThreadId === p.threadId ? 'selected' : ''}`}>
                <button type="button" className="channel-open-btn" data-testid={`preset-nav-${p.presetId}`} onClick={() => handleSelectExistingThread(p.threadId!)}>
                  <span className={`thread-status-dot is-${p.status === 'auth_required' || p.status === 'degraded' ? 'wait' : 'idle'}`} aria-hidden="true" />
                  <span className="channel-copy">{p.title}</span>
                  {p.pendingCount > 0 && <span className="dw-pm-badge">{p.pendingCount}</span>}
                </button>
              </div>
            ))}
          </div>
          <ProjectThreads
            projects={projects}
            threads={sidebarThreads}
            filterActive={sidebarFilter !== 'all' || Boolean(threadSearch.trim())}
            urgentIds={urgentIds}
            activeMainId={mainThreadId}
            onCreate={(id, strategy) => void handleCreateThread(projects.find(project => project.id === id)?.defaultMemberId || undefined, id, strategy)}
            renderThread={(t) => {
              const owner = memberById.get(t.activeOwnerMemberId);
              const ownerName = owner?.name || t.activeOwnerMemberId;
              const selected = viewMode === 'thread' && mainThreadId === t.id;
              const summary = threadSummariesById.get(t.id);
              const mates = summary?.mates ?? [];
              const dotState = summary?.dotState ?? 'idle';
              const mainLive = summary?.mainLive ?? 'idle';
              const waitingMate = summary?.waitingMate;
              const runningMate = summary?.runningMate;
              const mateQueued = (runningMate?.activity ?? runningMate?.thread.liveStatus) === 'queued';
              const hasExtraMates = mates.length > 1 || mates.some(m => !m.isDefault);
              const metaTitle = [ownerName, t.shortId, t.branchName].filter(Boolean).join(' · ');
              return (
                <div key={t.id} className={`channel-row ${selected ? 'selected' : ''}`}>
                  <button
                    type="button"
                    onClick={() => handleSelectExistingThread(t.id)}
                    className="channel-open-btn"
                    aria-current={selected ? 'true' : undefined}
                    title={metaTitle}
                  >
                    <span className="channel-avatar-wrap" aria-hidden="true">
                      <AgentAvatar
                        small
                        name={ownerName}
                        platformId={owner?.platformId}
                        className="channel-agent-logo"
                      />
                      <span className={`thread-status-dot is-${dotState} is-corner`} />
                    </span>
                    <span className="channel-copy">{t.title}</span>
                  </button>
                  {mainLive === 'waiting_approval' ? (
                    <span className="channel-trailing">
                      <span className="sidebar-chip is-wait">{L('待确认', 'Approval')}</span>
                    </span>
                  ) : waitingMate ? (
                    <button
                      type="button"
                      className="channel-mate-jump sidebar-chip is-wait is-clickable"
                      title={L(`直达 ${waitingMate.thread.title}`, `Jump to ${waitingMate.thread.title}`)}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectExistingThread(waitingMate.thread.id, t.id);
                      }}
                    >
                      <i aria-hidden="true" />
                      <span>{L('Mate 待确认', 'Mate approval')}</span>
                    </button>
                  ) : runningMate ? (
                    <button
                      type="button"
                      className={`channel-mate-jump sidebar-chip ${mateQueued ? 'is-muted' : 'is-run'} is-clickable`}
                      title={L(`直达 ${runningMate.thread.title}`, `Jump to ${runningMate.thread.title}`)}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectExistingThread(runningMate.thread.id, t.id);
                      }}
                    >
                      <i aria-hidden="true" />
                      <span>{mateQueued ? L('Mate 排队', 'Mate queued') : L('Mate 运行', 'Mate running')}</span>
                    </button>
                  ) : hasExtraMates ? (
                    <span className="channel-trailing is-passive">
                      <span className="sidebar-chip is-muted">{mates.length} Mate</span>
                    </span>
                  ) : (
                    <span className="channel-trailing is-passive">
                      <span className="channel-time">{formatShortTime(t.updatedAt, locale)}</span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => void handleTogglePinThread(t, e)}
                    className={`channel-pin-btn ${t.pinnedAt ? 'is-pinned' : ''}`}
                    aria-label={t.pinnedAt ? L('取消置顶对话', 'Unpin thread') : L('置顶对话', 'Pin thread')}
                    title={t.pinnedAt ? L('取消置顶', 'Unpin') : L('置顶对话', 'Pin thread')}
                  >
                    {t.pinnedAt ? <PinOff size={12} /> : <Pin size={12} />}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => void handleArchiveThread(t, e)}
                    className="channel-archive-btn"
                    aria-label={L('归档对话', 'Archive thread')}
                    title={L('归档对话', 'Archive thread')}
                  >
                    <Archive size={12} />
                  </button>
                </div>
              );
            }}
          />
          {sidebarThreads.length === 0 && !pendingNewThread && (
            <p className="sidebar-empty">
              {sidebarFilter === 'running'
                ? L('暂无进行中的会话', 'No active conversations')
                : sidebarFilter === 'waiting'
                  ? L('暂无待确认的会话', 'No pending approvals')
                  : t('sidebarEmpty')}
            </p>
          )}
        </div>

        <div className="sidebar-footer settings-footer">
          <button type="button" data-testid="sidebar-settings-btn" className="sidebar-settings"
            onClick={() => { setViewMode('settings'); setMobileSidebarOpen(false); }}>
            <Settings size={17}/><span>{L('设置', 'Settings')}</span>
            {(updateAvailable || lowQuota || nodes.some(node => node.status === 'offline') || members.some(member => member.status === 'auth_required') || (duolabaseStatus.enabled && !duolabaseStatus.hasToken)) && <i className="settings-warning" aria-label={L('需要关注', 'Needs attention')}/>}
          </button>
          <button className="comm-theme-toggle" type="button" aria-label={t('toggleTheme')} onClick={() => setDark(value => !value)}>{dark ? <Sun size={15}/> : <Moon size={15}/>}</button>
          <small title={buildId}>v{buildVersion}</small>
        </div>
      </aside>
      <ColumnDivider side="sidebar" />
      <button type="button" className="sidebar-collapse-toggle dw-btn dw-btn-ghost dw-btn-icon"
        aria-label={sidebarCollapsed ? L('展开对话栏', 'Expand sidebar') : L('收起对话栏', 'Collapse sidebar')}
        aria-controls="workbench-sidebar" aria-expanded={!sidebarCollapsed}
        title={sidebarCollapsed ? L('展开对话栏', 'Expand sidebar') : L('收起对话栏', 'Collapse sidebar')}
        onClick={() => setSidebarCollapsed(value => !value)}>
        {sidebarCollapsed ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}
      </button>
      {mobileSidebarOpen && (
        <div
          className="mobile-sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}

      {/* Main Column */}
      <main
        className="comm-main"
        onDragOver={(e) => {
          if (viewMode === 'thread' && activeThreadId && e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
          }
        }}
        onDrop={(e) => {
          if (viewMode === 'thread' && activeThreadId && e.dataTransfer.files.length > 0) {
            e.preventDefault();
            void uploadChatImages(Array.from(e.dataTransfer.files));
          }
        }}
      >
        {<React.Suspense fallback={null}><MobileControl hidden={viewMode === 'settings'} open={({ threadId, cardId }: MobileTarget) => {
          handleSelectExistingThread(threadId);
          setSpaceOpen(false);
          if (cardId) revealCard(cardId);
        }} /></React.Suspense>}
        {viewMode !== 'settings' && (viewMode !== 'thread' || !activeThread) && (
          <div className="mobile-nav-bar">
            {mobileNavigation}
            {__DW_NATIVE_SHELL__ && (
              <h1 className="phone-page-title">
                {viewMode === 'members'
                  ? t('navMembers')
                  : viewMode === 'connectors'
                    ? t('navConnectors')
                    : viewMode === 'vault'
                      ? t('navVault')
                      : viewMode === 'archive'
                        ? archiveDetail?.archive.name || L('历史归档', 'Archive')
                        : t('sidebarThreads')}
              </h1>
            )}
          </div>
        )}
        {chatNotice && (
          <div className="comm-toast" role="status">
            <Check size={15} />
            <span>{chatNotice}</span>
            {undoArchiveThread && (
              <button
                type="button"
                onClick={() => {
                  const tid = undoArchiveThread.id;
                  setUndoArchiveThread(null);
                  setChatNotice('');
                  void handleRestoreArchivedThread(tid);
                }}
                className="font-semibold underline ml-1"
              >
                {L('撤销', 'Undo')}
              </button>
            )}
          </div>
        )}

        {viewMode === 'settings' ? (
          <React.Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                …
              </div>
            }
          >
            <SettingsPage tab={settingsTab} onTab={setSettingsTab} close={() => setViewMode('thread')}
              dark={dark} toggleTheme={() => setDark(value => !value)} buildId={buildId} archives={archives}
              mobileFooter={props.mobileSidebarFooter} onLogout={authState.authRequired ? handleCloudLogout : undefined}
              onArchive={id => { setActiveArchiveId(id); setViewMode('archive'); }}>
            {settingsTab === 'members' ? (
              <MembersUsagePage
                members={members}
                nodes={nodes}
                authRequired={authState.authRequired}
                onLogout={handleCloudLogout}
                refreshingMembers={refreshingMembers}
                onRefreshMembers={handleRefreshMembers}
                onReloadBootstrap={() => loadBootstrap(true)}
                onStartChatWithMember={(memberId) => handleCreateThread(memberId)}
                onSyncProtocolMemory={handleSyncProtocolMemory}
              />
            ) : settingsTab === 'connectors' ? (
              <ConnectorsPage
                key={serviceScope(duolabaseStatus)}
                duolabaseStatus={duolabaseStatus}
                onToggleDuolabase={handleToggleDuolabase}
                onReloadStatus={() => loadBootstrap(true)}
              />
            ) : settingsTab === 'vault' ? (
              <VaultPage key={serviceScope(duolabaseStatus)} duolabaseStatus={duolabaseStatus} />
            ) : (
              <SchedulesPage
                tasks={tasks}
                members={members}
                threads={[...threads, ...sidebarMates.map(mate => mate.thread)]}
                onOpenTask={(tid) => void openTaskInConversation(tid)}
                onOpenThread={(tid) => handleSelectExistingThread(tid)}
                onToggleSchedule={(tid, enabled) => handleToggleScheduleById(tid, enabled)}
                onRunTaskNow={handleRunTaskNowById}
                onCancelRun={(rid) => handleCancelRun(rid)}
                onDeleteTask={(tid) => handleDeleteTask(tid)}
                onRefresh={() => loadBootstrap(true)}
              />
            )}
            </SettingsPage>
          </React.Suspense>
        ) : viewMode === 'thread' && activeThread ? (
          <>
            <header className="comm-header">
              <div className={__DW_NATIVE_SHELL__ ? 'phone-conversation-header' : 'comm-header-main'}>
                {mobileNavigation}
                {!__DW_NATIVE_SHELL__ && (
                  <AgentAvatar
                    small
                    name={currentOwner?.name || activeThread.activeOwnerMemberId}
                    platformId={currentOwner?.platformId}
                    status={currentOwner?.status}
                  />
                )}
                {__DW_NATIVE_SHELL__ ? (
                  <div className="phone-conversation-identity">
                    {editingThreadTitle ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveThreadTitle();
                        }}
                      >
                        <input
                          type="text"
                          value={threadTitleDraft}
                          onChange={(e) => setThreadTitleDraft(e.target.value)}
                          onBlur={() => void handleSaveThreadTitle()}
                          autoFocus
                          className="dw-input"
                          style={{ height: 30, width: 220, fontSize: 15, fontWeight: 600 }}
                        />
                      </form>
                    ) : (
                      <h1
                        onClick={() => {
                          setThreadTitleDraft(activeThread.title);
                          setEditingThreadTitle(true);
                        }}
                      >
                        {activeThread.title}
                      </h1>
                    )}
                    <p className="phone-header-subtitle">
                      {[
                        activeThread.shortId || '',
                        activeThread.workspacePath ? activeThread.workspacePath.split(/[/\\]/).filter(Boolean).at(-1) : '',
                        props.mobileWorkbenchName || currentOwner?.name || ''
                      ].filter(Boolean).join(' · ')}
                    </p>
                    {workspacePickerThread?.workspacePath && !isPendingThreadId(activeThread.id) && (
                      <React.Suspense fallback={null}>
                        <ThreadProjectBar
                          key={activeThread.id + ':' + activeThread.workspacePath}
                          thread={activeThread}
                          project={projects.find((project) => project.id === activeThread.projectId)}
                          running={hasRunningTurn}
                          onThread={updateDevelopmentThread}
                          onPullRequest={(target) => {
                            setPullRequestRequest(target);
                            setSpaceTab('changes');
                            setSpaceOpen(true);
                          }}
                        />
                      </React.Suspense>
                    )}
                  </div>
                ) : (
                  <div className="comm-header-inline">
                    {editingThreadTitle ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveThreadTitle();
                        }}
                      >
                        <input
                          type="text"
                          value={threadTitleDraft}
                          onChange={(e) => setThreadTitleDraft(e.target.value)}
                          onBlur={() => void handleSaveThreadTitle()}
                          autoFocus
                          className="dw-input"
                          style={{ height: 28, width: 240, fontSize: 14, fontWeight: 600 }}
                        />
                      </form>
                    ) : (
                      <div className="comm-header-title-wrap">
                        <h1
                          title={L('点击重命名对话', 'Click to rename')}
                          onClick={() => {
                            setThreadTitleDraft(activeThread.title);
                            setEditingThreadTitle(true);
                          }}
                        >
                          {activeThread.title}
                        </h1>
                        {activeThread.shortId && (
                          <code
                            className="thread-id-pill"
                            title={L('唯一短 ID，可在任意对话中通过该 ID 直接引用或发消息', 'Unique short ID for cross-thread messaging')}
                          >
                            {activeThread.shortId}
                          </code>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setThreadTitleDraft(activeThread.title);
                            setEditingThreadTitle(true);
                          }}
                          className="comm-rename-btn"
                          aria-label={L('重命名对话', 'Rename thread')}
                        >
                          <Pencil size={12} />
                        </button>
                      </div>
                    )}
                    {showWorkspaceBinding && (
                      <>
                        <span className="comm-header-sep" aria-hidden="true">/</span>
                        {workspacePickerThread && <NativeWorkspaceAction thread={workspacePickerThread} desktop workspaceAvailable={!isPendingThreadId(activeThread.id)}
                          disabled={switchingThreads.has(activeThread.id)} onWorkspace={()=>{void loadBootstrap(true);}}/>}

                      </>
                    )}
                    {workspacePickerThread?.workspacePath && !isPendingThreadId(activeThread.id) && (
                      <React.Suspense fallback={null}>
                        <ThreadProjectBar
                          key={activeThread.id + ':' + activeThread.workspacePath}
                          thread={activeThread}
                          project={projects.find((project) => project.id === activeThread.projectId)}
                          running={hasRunningTurn}
                          onThread={updateDevelopmentThread}
                          onPullRequest={(target) => {
                            setPullRequestRequest(target);
                            setSpaceTab('changes');
                            setSpaceOpen(true);
                          }}
                        />
                      </React.Suspense>
                    )}
                  </div>
                )}
              </div>

              <div className="comm-thread-actions">
                {delegations?.parentThreadId && (
                  <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm delegation-trigger"
                    aria-label={L('返回主会话', 'Back to parent conversation')}
                    onClick={() => {
                      const parentId = delegations.parentThreadId!;
                      void loadBootstrap(true).then(() => handleSelectExistingThread(parentId));
                    }}>
                    <ArrowLeft size={15} aria-hidden="true" /> <span>{L('主会话', 'Parent')}</span>
                  </button>
                )}
                {__DW_NATIVE_SHELL__ && (
                  <NativeWorkspaceAction
                    thread={workspacePickerThread ?? activeThread}
                    workspaceAvailable={canChooseWorkspace && !isPendingThreadId(activeThread.id)}
                    disabled={switchingThreads.has(activeThread.id)}
                    onWorkspace={({ threadId, ...workspace }) => {
                      setThreads((previous) => previous.map((thread) => (thread.id === (threadId ?? mainThreadId) ? { ...thread, ...workspace } : thread)));
                      void loadBootstrap(true);
                    }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => setSpaceOpen((value) => !value)}
                  className="dw-btn dw-btn-ghost dw-btn-icon"
                  aria-label={showRightSpace ? t('hideSpace') : t('expandSpace')}
                  title={showRightSpace ? t('hideSpace') : t('expandSpace')}
                >
                  {showRightSpace ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
                </button>
                {__DW_NATIVE_SHELL__ && (
                  <button
                    type="button"
                    onClick={() => void handleCreateThread()}
                    className="dw-btn dw-btn-ghost dw-btn-icon"
                    aria-label={t('newThreadAria')}
                    title={t('newThreadTitle')}
                  >
                    <Plus size={19} />
                  </button>
                )}
              </div>
            </header>

            {mainThread && !isPendingThreadId(activeThread.id) && (__DW_NATIVE_SHELL__ || !isWideTwinLayout) && (
              <MateTabBar
                variant="compact"
                mainThread={mainThread}
                mates={familyMates}
                members={members}
                activeThreadId={activeThread.id}
                creatingMate={Boolean(creatingMateFor)}
                allExistingShortIds={allExistingShortIds}
                onSelect={(id) => handleSelectExistingThread(id, mainThread.id)}
                onCreateMate={(input) => handleCreateMate(mainThread.id, input)}
                onUpdateMate={handleUpdateMate}
              />
            )}

            {__DW_NATIVE_SHELL__ && !isPendingThreadId(activeThread.id) && (
              <MobileHudStrip
                watches={activeThreadWatches}
                tasks={spaceTasks}
                todos={activeFamilyTodos}
                activeDelegations={activeDelegations}
                onClick={() => setMobileHudOpen(true)}
              />
            )}

            <div ref={commBodyRef} className="comm-body">
              <div className={`comm-stage ${isWideTwinLayout ? 'has-twin-wings' : ''}`}>
                {isWideTwinLayout && mainThread && !isPendingThreadId(activeThread.id) && (
                  <aside className="comm-wing-left coss-scroll">
                    <MateTabBar
                      variant="wing"
                      mainThread={mainThread}
                      mates={familyMates}
                      members={members}
                      activeThreadId={activeThread.id}
                      creatingMate={Boolean(creatingMateFor)}
                      allExistingShortIds={allExistingShortIds}
                      deliverables={wingDeliverables}
                      deliverablesTotalCount={spaceItems.length}
                      onSelect={(id) => handleSelectExistingThread(id, mainThread.id)}
                      onCreateMate={(input) => handleCreateMate(mainThread.id, input)}
                      onUpdateMate={handleUpdateMate}
                      onOpenDeliverable={(item) => {
                        setSpaceTab(item.kind === 'document' ? 'documents' : 'resources');
                        setSpaceSelection({ kind: item.kind, id: item.id });
                        setSpaceOpen(true);
                      }}
                    />
                  </aside>
                )}

              <section className="conversation-column">
                {(() => {
                  const activePreset = !isPendingThreadId(activeThread.id) ? presetInstances.find(p => p.threadId === activeThread.id) : undefined;
                  if (activePreset) {
                    return (
                      <React.Suspense fallback={null}>
                        <PresetMateDashboard key={activePreset.id} instance={activePreset} hasDesktopDialog={hasDesktopDialog}
                          onQuote={(ref) => addDraftRefs(activeThread.id, [ref])} onRefresh={() => void loadBootstrap(true)} />
                      </React.Suspense>
                    );
                  }
                  return !isPendingThreadId(activeThread.id) && <WorkMateBriefBar key={activeThread.id} threadId={activeThread.id}
                    hasCollaboration={hasActiveCollaboration}
                    onEnabledChange={setBriefEnrichmentEnabled}
                    conversations={[{ id: mainThreadId, title: L('主会话', 'Main conversation') }, ...familyMates.map(item => ({ id: item.thread.id, title: item.thread.title }))]}
                    onSource={(id, messageId) => {
                      if (id !== activeThread.id) { pendingScrollMsgRef.current = { threadId: id, messageId }; handleSelectExistingThread(id, mainThreadId); }
                      else flashMessageHighlight(messageId);
                    }} />;
                })()}

                {!__DW_NATIVE_SHELL__ && !isWideTwinLayout && !isPendingThreadId(activeThread.id) && (
                  <div className="comm-hud-overlay">
                    <ThreadStatusHud
                      mode="capsule"
                      mainThreadId={mainThreadId || activeThread.id}
                      activeThreadId={activeThread.id}
                      members={members}
                      watches={familyWatches}
                      tasks={spaceTasks}
                      todos={activeFamilyTodos}
                      delegationStatus={delegationStatus}
                      collapsed={hudCollapsed}
                      onToggleCollapsed={setHudCollapsed}
                      popoverOpen={hudPopoverOpen}
                      onPopoverOpenChange={setHudPopoverOpen}
                      focusInputToken={hudFocusToken}
                      onWatchesChange={setFamilyWatches}
                      onCreateTodo={(title) => handleCreateTodo(title)}
                      onToggleTodo={handleToggleTodo}
                      onDeleteTodo={handleDeleteTodo}
                      onQuoteTodo={handleQuoteTodo}
                      onJumpTodoSource={handleJumpTodoSource}
                      onAssignTask={() => {
                        setNewTaskLeadId(activeThread.activeOwnerMemberId);
                        setNewTaskThreadId('');
                        setTaskModalOpen(true);
                      }}
                      onOpenTask={(task) => void openTaskInConversation(task.id, task.latestRun?.id)}
                      onSelectThread={(id) => handleSelectExistingThread(id, mainThreadId)}
                    />
                  </div>
                )}
                {taskModalOpen && (
                  <div className="mx-7 mt-3" onClick={(e) => e.stopPropagation()}>
                    <Frame className="dw-inline-panel rounded-xl">
                      <FramePanel className="rounded-lg p-3.5">
                        <form onSubmit={handleSubmitNewTask} className="flex flex-col gap-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[13px] font-semibold text-foreground">
                                {t('assignTask')}
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                {t('assignTaskHint')}
                              </span>
                            </div>

                            <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
                              {([
                                ['once', t('taskOnce')],
                                ['scheduled', t('taskScheduled')]
                              ] as const).map(([val, label]) => {
                                const active = newTaskKind === val;
                                return (
                                  <button
                                    key={val}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => setNewTaskKind(val)}
                                    className={
                                      active
                                        ? 'rounded-md bg-background px-2.5 py-1 text-[11.5px] font-medium text-foreground shadow-xs/5 ring-1 ring-border/70 transition-all'
                                        : 'rounded-md px-2.5 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-foreground'
                                    }
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {/* Solo-founder & product team preset templates */}
                          <div className="flex flex-wrap items-center gap-1.5" data-testid="task-preset-chips">
                            {([
                              ['presetTrackTitle', 'scheduled', 'presetTrackPrompt'],
                              ['presetRepoTitle', 'scheduled', 'presetRepoPrompt'],
                              ['presetReviewTitle', 'once', 'presetReviewPrompt']
                            ] as const).map(([titleKey, kindVal, promptKey]) => (
                              <button
                                key={titleKey}
                                type="button"
                                onClick={() => {
                                  setNewTaskKind(kindVal);
                                  setNewTaskTitle(t(promptKey));
                                }}
                                className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-ring/50 hover:bg-background hover:text-foreground"
                              >
                                <span>+ {t(titleKey)}</span>
                              </button>
                            ))}
                          </div>

                          <textarea
                            required
                            autoFocus
                            rows={2}
                            value={newTaskTitle}
                            onChange={(e) => setNewTaskTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                e.preventDefault();
                                void handleSubmitNewTask();
                              }
                            }}
                            placeholder={
                              newTaskKind === 'scheduled'
                                ? L(
                                    '一句话描述要定期做的事，可直接写上频率（如：每天早上 8 点抓取 Xhunter 热点并整理早报）；没写频率时 Agent 会先反问确认…',
                                    'Describe the recurring task and schedule (e.g., Every morning at 8 AM summarize trends); if omitted, Agent will clarify first…'
                                  )
                                : L(
                                    '一句话描述要完成的任务需求（例如：整理今天 AI 热点并输出分析简报存入资料区）…',
                                    'Describe the one-off task goal (e.g., Research today’s AI news and save a brief to Materials)…'
                                  )
                            }
                            className="w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/20"
                          />

                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <fieldset className="workmate-options"><legend>{L('执行会话', 'Conversation to run in')}</legend>
                              {(mainThread ? [mainThread, ...familyMates.map(mate => mate.thread)] : [activeThread]).map(thread =>
                                <label key={thread.id}><input type="radio" name="task-thread"
                                  checked={(newTaskThreadId || activeThreadId) === thread.id}
                                  onChange={() => { setNewTaskThreadId(thread.id); setNewTaskLeadId(thread.activeOwnerMemberId); }} />
                                  {thread.id === mainThreadId ? L('主会话', 'Main conversation') : thread.title}</label>)}
                            </fieldset>
                            <div className="relative flex items-center gap-2">
                              <span className="text-[11px] text-muted-foreground">{L('交给', 'Assign to')}</span>
                              <button
                                type="button"
                                onClick={() => setLeadMenuOpen((o) => !o)}
                                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-input bg-background px-2.5 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent"
                              >
                                {(() => {
                                  const selected = memberById.get(
                                    newTaskLeadId || activeThread.activeOwnerMemberId
                                  );
                                  return (
                                    <>
                                      {selected && (
                                        <AgentAvatar
                                          small
                                          name={selected.name}
                                          platformId={selected.platformId}
                                          status={selected.status}
                                        />
                                      )}
                                      <span>{selected?.name || L('选择成员', 'Select member')}</span>
                                    </>
                                  );
                                })()}
                                <ChevronDown size={12} className="text-muted-foreground" />
                              </button>
                              {leadMenuOpen && (
                                <div className="chat-context-menu absolute left-8 top-full z-30 mt-1 max-h-56 overflow-y-auto coss-scroll">
                                  {members.map((m) => {
                                    const activeId = newTaskLeadId || activeThread.activeOwnerMemberId;
                                    return (
                                      <button
                                        key={m.id}
                                        type="button"
                                        onClick={() => {
                                          setNewTaskLeadId(m.id);
                                          setLeadMenuOpen(false);
                                        }}
                                      >
                                        <AgentAvatar
                                          small
                                          name={m.name}
                                          platformId={m.platformId}
                                          status={m.status}
                                        />
                                        <span className="flex-1 text-left">{m.name}</span>
                                        {activeId === m.id && <Check size={12} />}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5">
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  setTaskModalOpen(false);
                                  setLeadMenuOpen(false);
                                }}
                              >
                                {L('取消', 'Cancel')}
                              </Button>
                              <Button type="submit" size="xs" disabled={!newTaskTitle.trim()}>
                                {L('交给 Agent 立项', 'Assign to Agent')}
                              </Button>
                            </div>
                          </div>
                        </form>
                      </FramePanel>
                    </Frame>
                  </div>
                )}

                <div ref={messagesScrollRef} className="messages-scroll" onScroll={updateScrollToBottomState}>
                  {mateInbox?.threadId === activeThread.id && mateInbox.flows.some(flow => ['queued', 'stopping', 'delivered', 'slot_queued'].includes(flow.status)) && (
                    <p className="workmate-inbox" role="status">{L('有协作消息正在排队或等待执行', 'A handoff is waiting to run')}</p>
                  )}
                  {messagesThreadId === activeThread.id && detachedTasks.map(task => (
                    <div key={task.id} className="chat-task-detached">
                      <button type="button" className="chat-task-title" onClick={() => void openTaskInConversation(task.id)}>{task.title}</button>
                      {renderChatTaskDetails(task)}
                    </div>
                  ))}
                  {messagesThreadId !== activeThread.id ? (
                    <div className="channel-intro" role="status">
                      {threadLoadError === activeThread.id ? (
                        <><p>{L('对话加载失败', 'Failed to load thread')}</p><button className="dw-btn" onClick={() => void loadThread(activeThread.id)}>{L('重新加载对话', 'Reload thread')}</button></>
                      ) : <p>{L('正在加载对话…', 'Loading thread…')}</p>}
                    </div>
                  ) : visibleMessages.length === 0 && detachedTasks.length === 0 ? (
                    <EmptyThreadWelcome
                      threadTitle={activeThread.title}
                      owner={currentOwner ?? null}
                      ownerName={currentOwner?.name || L('负责人', 'Lead')}
                      workspacePath={activeThread.workspacePath}
                      membersCount={members.length}
                      onBindFolder={() => void handleChooseThreadWorkspace()}
                      onOpenDiscovery={() => setViewMode('members')}
                      onPickSpecScenario={() => {
                        setInputDrafts((prev) => ({
                          ...prev,
                          [activeThread.id]: t('scenarioSpecPrompt')
                        }));
                        setSpaceOpen(true);
                        inputRef.current?.focus();
                      }}
                      onPickScheduleScenario={() => {
                        setNewTaskLeadId(activeThread.activeOwnerMemberId);
                        setNewTaskThreadId('');
                        setNewTaskKind('scheduled');
                        setNewTaskTitle(t('presetTrackPrompt'));
                        setTaskModalOpen(true);
                      }}
                      onPickFolderScenario={() => {
                        if (activeThread.workspacePath) {
                          setInputDrafts((prev) => ({
                            ...prev,
                            [activeThread.id]: t('scenarioFolderBoundPrompt')
                          }));
                          setSpaceOpen(true);
                          inputRef.current?.focus();
                        } else {
                          void handleChooseThreadWorkspace();
                        }
                      }}
                    />
                  ) : (() => {
                    const fwdTargets = [{ id: mainThreadId, title: L('主会话', 'Main conversation') }, ...familyMates.map(item => ({ id: item.thread.id, title: item.thread.title }))];
                    const fwdOthers = threads.filter(t => t.id !== mainThreadId && !familyMates.some(fm => fm.thread.id === t.id) && t.status === 'active').map(t => ({ id: t.id, title: t.title }));
                    const copyLbl = L('复制', 'Copy'), copiedLbl = L('已复制', 'Copied'), quoteLbl = L('引用', 'Quote');
                    return visibleMessages.map((m) => {
                      if (m.authorKind === 'switch_notice') {
                        if (m.handoffMeta) {
                          return m.handoffMeta.fromMemberId === m.handoffMeta.toMemberId
                            ? null : renderHandoffDivider(m.id, m.handoffMeta);
                        }
                        const legacyTargetName = m.body.replace(/^已切换至\s*/, '').trim();
                        const legacyMember = members.find((mem) => mem.name === legacyTargetName);
                        return (
                          <div key={m.id} className="handoff-divider-wrap is-delivered">
                            <div className="handoff-divider-row">
                              <span className="handoff-divider-pill is-static">
                                <ArrowLeftRight size={13} className="handoff-icon" />
                                <span>{/^已切换至\s*/.test(m.body) ? L(m.body, `Switched to ${legacyTargetName}`) : m.body}</span>
                                {legacyMember && (
                                  <span className="handoff-member-chip handoff-member-target">
                                    <AgentAvatar
                                      small
                                      id={legacyMember.id}
                                      name={legacyMember.name}
                                      platformId={legacyMember.platformId}
                                    />
                                  </span>
                                )}
                              </span>
                            </div>
                          </div>
                        );
                      }

                      if (m.authorKind === 'system_task_card' && m.taskCard) {
                        const task = tasks.find(task => task.id === m.taskCard!.taskId);
                        if (!task) return null;
                        if (m.taskCard.kind === 'handoff' || task.executionThreadId !== activeThread.id) {
                          return <div key={m.id} className="chat-task-detached">
                            <button type="button" className="chat-task-title" onClick={() => void openTaskInConversation(task.id)}>
                              {L('已派出任务', 'Task assigned')} · {task.title}
                            </button>
                          </div>;
                        }
                        const run = task.latestRun;
                        const paused = task.status === 'paused';
                        const canPause = task.kind === 'scheduled' || run?.status === 'running' || run?.status === 'paused';
                        const event=m.taskCard;
                        const scheduleEntry=task.kind==='scheduled' && !event.runId;
                        const pastRun=Boolean(event.runId && event.runId!==run?.id);
                        const current=!pastRun && !scheduleEntry ? run : null;
                        const requesterId=current?.returnMemberId ?? task.requesterMemberId;
                        const memberName=(id:string)=>memberById.get(id)?.name ?? L('执行成员', 'Assignee');
                        const active=current?.progress?.filter(s=>['running','submitted'].includes(s.status)) ?? [];
                        const workers=[...new Set((active.length?active.map(s=>s.memberId):current?.spec?.steps.map(s=>s.assigneeMemberId) ?? task.spec.steps.map(s=>s.assigneeMemberId)).map(memberName))].join(locale === 'en' ? ', ' : '、');
                        const delegated=requesterId && (current?.returnMemberId || task.spec.steps.some(s=>s.assigneeMemberId!==requesterId));
                        const routing=!pastRun && delegated ? memberName(requesterId) + L(' 委派给 ', ' delegated to ') + workers : '';
                        const phase=current?.returnTurnStatus;
                        const back=current?.returnMemberId && ['completed','failed','timed_out'].includes(current.status)
                          ? memberName(current.returnMemberId)+(phase==='completed'?L(' 已跟进', ' followed up'):phase==='failed'||phase==='canceled'?L(' 跟进中断', ' follow-up stopped'):phase==='running'?L(' 正在跟进', ' following up'):L(' 等待接手', ' awaiting handoff')) : '';
                        const status=pastRun ? localizeOutcomeLabel(event.outcomeLabel, locale) || (event.kind==='delivered'?L('本期已交付', 'Run delivered'):event.kind==='failed'?L('执行中断', 'Run interrupted'):L('查看本期记录', 'View run log'))
                          : paused && (!current || current.status!=='completed') ? (current?.status==='running'?L('当前步骤结束后暂停', 'Pausing after current step'):L('已暂停', 'Paused'))
                          : scheduleEntry ? L('按计划执行', 'Scheduled')
                          : task.slotQueued && current ? L('等待成员槽位', 'Waiting for an agent slot')
                          : outcomeStatus(current, locale) ?? (current?.status==='running' ? (active.length ? workers + L(' 正在执行', ' running'):L('执行中', 'Running'))
                          : current?.status==='waiting_user'?L('等你回复', 'Needs your reply'):current?.status==='waiting_node_online'?L('等待成员上线', 'Waiting for node'):current?.status==='failed'||current?.status==='timed_out'?L('执行中断', 'Interrupted'):current?.status==='canceled'?L('已停止', 'Stopped'):L('待启动', 'Pending'));
                        const selection=event.material || (m.artifactRefs[0] ? {kind:'document' as const,id:m.artifactRefs[0]} : null);
                        return (
                          <div key={m.id} className="chat-message chat-task-row">
                            <span aria-hidden="true" className="chat-face agent-avatar chat-card-spacer" />
                            <div className="message-content chat-task-status">
                              <button type="button" className="chat-task-title" onClick={() => void openTaskInConversation(task.id, event.runId)}>{event.runId && task.kind === 'scheduled' ? m.body : task.title}</button>
                              {canPause && !pastRun && (!event.runId || run?.status === 'running' || paused) && <button type="button" className="chat-task-control"
                                aria-label={paused ? L('继续任务', 'Resume task') : L('暂停任务', 'Pause task')} title={paused ? L('继续任务', 'Resume task') : L('暂停任务', 'Pause task')}
                                onClick={() => void handlePauseTask(task.id, !paused)}>
                                {paused ? <Play size={14} /> : <Pause size={14} />}
                              </button>}
                              <div className="chat-task-meta">
                              {routing && <span className="chat-task-route">{routing}</span>}
                              {current?.status==='waiting_user' && (renderOutcomeQuestion(current) || (
                                <form onSubmit={e => { e.preventDefault(); void handleReplyWaitingRun(current.id); }}>
                                  <label>{current.waitingQuestion}<input className="dw-input" value={waitingReplies[current.id] ?? ''} onChange={e=>updateWaitingReply(current.id,e.target.value)} placeholder={L('回复任务负责人', 'Reply to task lead')} /></label>
                                  <button type="submit" disabled={!waitingReplies[current.id]?.trim()}>{L('答复并继续', 'Reply & Continue')}</button>
                                </form>
                              ))}
                               {event.kind === 'delivered' && selection ? (
                                <button className="chat-task-delivery" type="button" title={L('打开本期交付文档', 'Open delivered document')} onClick={() => {
                                  setDocEditing(false);
                                  setSpaceTab('documents');
                                  setSpaceSelection({kind:selection.kind,id:selection.id});
                                  setSpaceOpen(true);
                                }}>{status}</button>
                              ) : <span className="chat-task-state" role="status">{status}</span>}
                              {back && <span className="chat-task-state" role="status">{back}</span>}
                              </div>
                              {renderChatTaskDetails(task, event.runId)}

                            </div>
                          </div>
                        );
                      }

                      const lateReplies = crossAgentLateReplies.get(m.id);
                      const isUser = m.authorKind === 'user';
                      const relayMeta = isUser ? m.relayMeta ?? null : null;
                      const isRelay = Boolean(relayMeta);
                      const relayMember = relayMeta?.sourceMemberId ? memberById.get(relayMeta.sourceMemberId) : undefined;
                      const authorMember = !isUser ? memberById.get(m.authorId) : undefined;
                      const senderName = isRelay
                        ? relayMeta!.sourceTitle
                        : isUser
                          ? L('你', 'You')
                          : authorMember?.name || m.authorId;
                      const relayBadgeMap: Record<MessageRelayMeta['kind'], { zh: string; en: string; cls: string }> = {
                        mate_report: { zh: 'Mate 汇报', en: 'Mate Report', cls: 'is-report' },
                        mate_handoff: { zh: '协作交接', en: 'Handoff', cls: 'is-handoff' },
                        mate_check: { zh: '定时检查', en: 'Scheduled Check', cls: 'is-check' },
                        mate_checkpoint: { zh: '节点复核', en: 'Checkpoint Review', cls: 'is-check' },
                        mate_review: { zh: '完工验收', en: 'Completion Review', cls: 'is-review' },
                        mate_rework: { zh: '返工要求', en: 'Rework', cls: 'is-rework' },
                        delegation_result: { zh: '子任务回报', en: 'Subtask Result', cls: 'is-reply' },
                        reply_back: { zh: '自动回传', en: 'Reply Back', cls: 'is-reply' },
                        thread_send: { zh: '跨会话消息', en: 'Cross-Thread', cls: 'is-report' }
                      };
                      const relayBadge = relayMeta ? relayBadgeMap[relayMeta.kind] : null;
                      const isSystemTrigger = isRelay && ['mate_check', 'mate_checkpoint', 'mate_review', 'mate_rework', 'delegation_result'].includes(relayMeta!.kind);
                      const running = !isUser && m.turnStatus === 'running';
                      const trace = (running && streamingTools[m.id]) || m.toolTrace || [];
                      const activeTool = trace.findLast(t => t.status === 'running');
                      const recent = streamingActivity[m.id];
                      const activity = recent && recent.revision > (m.activity?.revision ?? 0) ? recent : m.activity;
                      const phase = activity?.phase ?? (activeTool ? 'executing' : streamingDeltas[m.id] ? 'writing' : 'processing');
                      const waitingReceipt = running && m.body === '执行结束，等待回执';
                      const reconnecting = running && m.body === '正在恢复执行连接';
                      const statusText = streamDisconnected
                        ? L('正在重新连接', 'Reconnecting')
                        : reconnecting
                          ? L('正在找回执行进度', 'Recovering progress')
                          : waitingReceipt
                            ? L('执行结束，等待回执', 'Finishing up…')
                            : phase === 'executing'
                              ? executionLabel(activeTool, locale)
                              : (locale === 'en' ? phaseLabels[phase].en : phaseLabels[phase].zh);
                      const rawBody = running
                        ? streamingDeltas[m.id] || (waitingReceipt || reconnecting || m.body === '正在处理…' ? '' : m.body)
                        : m.turnStatus === 'failed' ? readableTurnFailure(m.body) : m.body;
                      const trimmedRelayBody = isRelay && (relayMeta!.kind === 'reply_back' || relayMeta!.kind === 'thread_send')
                        ? rawBody.replace(/^\[来自\s+[^\]]+\]\s*/, '')
                        : rawBody;
                      const displayBody = activeMate && !isUser
                        ? rawBody.replace(/<duolawork_verdict>[\s\S]*?(<\/duolawork_verdict>|$)/gi, '').trim()
                        : trimmedRelayBody;
                      const isLongRelay = isRelay && (displayBody.length > 360 || displayBody.split('\n').length > 6);
                      const relayExpanded = Boolean(expandedRelayIds[m.id]);

                      if (isSystemTrigger && relayMeta) {
                        const triggerLabelMap: Record<string, { zh: string; en: string }> = {
                          mate_check: { zh: '自动定时巡检', en: 'Scheduled check' },
                          mate_checkpoint: { zh: '自动节点复核', en: 'Checkpoint review' },
                          mate_review: { zh: '自动完工验收', en: 'Completion review' },
                          mate_rework: { zh: '自动触发返工', en: 'Auto rework trigger' },
                          delegation_result: { zh: '子任务已自动回报', en: 'Subtask reported' }
                        };
                        const triggerLabel = triggerLabelMap[relayMeta.kind] ?? { zh: '系统协作触发', en: 'System trigger' };
                        const shortTime = new Date(m.createdAt).toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', {
                          hour: '2-digit',
                          minute: '2-digit'
                        });
                        return (
                          <React.Fragment key={m.id}>
                            {lateReplies && m.handoffMeta && renderHandoffDivider(`${m.id}-handoff`, m.handoffMeta, lateReplies)}
                            <div id={m.id} className="system-trigger-divider" role="note">
                              <div className="system-trigger-row">
                                <div className="system-trigger-pill">
                                  <Clock size={12} className="system-trigger-icon" aria-hidden="true" />
                                  <span className="system-trigger-label">{L(triggerLabel.zh, triggerLabel.en)}</span>
                                  {relayMeta.sourceThreadId ? (
                                    <button
                                      type="button"
                                      className="system-trigger-source"
                                      onClick={() => handleSelectExistingThread(relayMeta.sourceThreadId!, mainThreadId)}
                                      title={L('点击切换到来源会话', 'Open source conversation')}
                                    >
                                      {relayMeta.sourceShortId ? `${relayMeta.sourceShortId} · ` : ''}{relayMeta.sourceTitle}
                                    </button>
                                  ) : (
                                    <span className="system-trigger-source is-static">{relayMeta.sourceTitle}</span>
                                  )}
                                  <time className="system-trigger-time">{shortTime}</time>
                                  {displayBody && (
                                    <button
                                      type="button"
                                      className="system-trigger-toggle"
                                      aria-expanded={relayExpanded}
                                      onClick={() => setExpandedRelayIds(prev => ({ ...prev, [m.id]: !relayExpanded }))}
                                    >
                                      {relayExpanded ? L('收起', 'Hide') : L('查看指令', 'Prompt')}
                                    </button>
                                  )}
                                </div>
                              </div>
                              {relayExpanded && displayBody && (
                                <div className="system-trigger-detail">
                                  <MarkdownView text={displayBody} imageActions={chatImageActions} spaceResolver={chatSpaceResolver} />
                                </div>
                              )}
                            </div>
                          </React.Fragment>
                        );
                      }

                      return (
                        <React.Fragment key={m.id}>
                          {lateReplies && m.handoffMeta && renderHandoffDivider(`${m.id}-handoff`, m.handoffMeta, lateReplies)}
                          <article
                            id={m.id} tabIndex={-1}
                            className={`chat-message ${isRelay ? 'relay-message' : isUser ? 'owner-message' : ''}${highlightedMsgId === m.id ? ' is-todo-source-highlight' : ''}`}
                          >
                          {!__DW_NATIVE_SHELL__ && <AgentAvatar
                            id={isRelay ? (relayMember?.id || relayMeta?.sourceMemberId || m.authorId) : isUser ? 'owner' : m.authorId}
                            name={senderName}
                            platformId={isRelay ? relayMember?.platformId : authorMember?.platformId}
                          />}
                          <div className="message-content">
                            {(!__DW_NATIVE_SHELL__ || !isUser || isRelay) && (
                              <header>
                                {__DW_NATIVE_SHELL__ && (!isUser || isRelay) && (
                                  <AgentAvatar
                                    small
                                    id={isRelay ? (relayMember?.id || relayMeta?.sourceMemberId || m.authorId) : m.authorId}
                                    name={senderName}
                                    platformId={isRelay ? relayMember?.platformId : authorMember?.platformId}
                                  />
                                )}
                                {isRelay && relayBadge ? (
                                  <div className="relay-header-row">
                                    <span className={`relay-kind-badge ${relayBadge.cls}`}>
                                      {L(relayBadge.zh, relayBadge.en)}
                                    </span>
                                    {relayMeta!.sourceThreadId ? (
                                      <button
                                        type="button"
                                        className="relay-source-btn"
                                        onClick={() => handleSelectExistingThread(relayMeta!.sourceThreadId!, mainThreadId)}
                                        title={L('点击切换到来源会话', 'Switch to source thread')}
                                      >
                                        <span>{relayMeta!.sourceShortId ? `${relayMeta!.sourceShortId} · ` : ''}{relayMeta!.sourceTitle}</span>
                                      </button>
                                    ) : (
                                      <strong className="relay-source-title">{relayMeta!.sourceTitle}</strong>
                                    )}
                                  </div>
                                ) : (
                                  <strong>{senderName}</strong>
                                )}
                                {running ? (
                                  <span className="turn-activity" role="status">
                                    <span className="turn-activity-indicator" aria-hidden="true">
                                      <React.Suspense fallback={null}>
                                        <TurnActivityOrb dark={dark} paused={streamDisconnected} />
                                      </React.Suspense>
                                    </span>
                                    <span className="turn-activity-label" title={statusText}>{statusText}</span>
                                  </span>
                                ) : (
                                  <time>{m.turnStatus === 'canceled' ? L('已停止', 'Stopped') : new Date(isUser ? m.createdAt : m.updatedAt).toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', {
                                    hour: '2-digit', minute: '2-digit'
                                  })}</time>
                                )}
                                {m.completionState && <span role="status" className="text-muted-foreground">{m.completionState === 'needs_user'
                                  ? L('等你处理', 'Needs your input') : L('尚未完成', 'Not finished')}</span>}
                                <div className="message-header-actions">
                                  {!isPendingThreadId(activeThread.id) && <WorkMateRemember message={m} enabled={briefEnrichmentEnabled} />}
                                  {!isPendingThreadId(activeThread.id) && m.body.trim() && (
                                    <button
                                      type="button"
                                      className="msg-todo-btn"
                                      aria-label={L('记为待办', 'Save to Todo')}
                                      title={L('将本条消息记为会话待办', 'Save message as thread todo')}
                                      onClick={() => void handleCreateTodoFromMessage(m)}
                                    >
                                      + {L('记为待办', 'Todo')}
                                    </button>
                                  )}
                                  {m.turnStatus === 'completed' && (!m.clarificationCard || m.clarificationCard.answeredAt) &&
                                    <button type="button" className="conversation-fork" title={L('从这里分叉', 'Fork from here')}
                                      aria-label={L('从这里分叉', 'Fork from here')} onClick={() => void forkAtMessage(m)}><GitFork size={13} /></button>}
                                </div>
                              </header>
                            )}
                            {!isUser &&
                              (() => {
                                const notes = !running && m.progressNotes?.length ? m.progressNotes : [];
                                if (trace.length === 0 && notes.length === 0) return null;
                                const expanded = expandedToolMsgIds[m.id] === true;
                                const activeItem = activeTool ?? trace[trace.length - 1];
                                const preview = running && !expanded && activeItem ? formatToolTraceRow(activeItem, locale) : null;
                                const doneCount = trace.filter((t) => t.status === 'done').length;
                                const rec = m.turnStatus === 'failed' || m.turnStatus === 'canceled';
                                const summaryTxt = running
                                  ? L('操作记录', 'Activity')
                                  : trace.length
                                    ? L(`${rec ? '已记录' : '已执行'} ${trace.length} 项操作`, `${rec ? 'Recorded' : 'Ran'} ${trace.length} actions`)
                                    : L(`已记录 ${notes.length} 条过程播报`, `${notes.length} progress updates`);
                                const notesAt = (afterIdx: number) => notes.map((n, ni) =>
                                  (afterIdx < 0 ? n.afterToolIndex <= 0 : afterIdx >= trace.length ? n.afterToolIndex > trace.length : n.afterToolIndex === afterIdx + 1)
                                    ? <div key={`pn-${ni}`} className="turn-progress-note">{n.text}</div> : null);
                                return (
                                  <div className={`turn-tool-trace ${running ? 'is-running' : ''}`}>
                                    <button
                                      type="button"
                                      className="turn-tool-summary"
                                      aria-expanded={expanded}
                                      title={preview?.raw}
                                      onClick={() =>
                                        setExpandedToolMsgIds((prev) => ({
                                          ...prev,
                                          [m.id]: !prev[m.id]
                                        }))
                                      }
                                    >
                                      <span className="turn-tool-chevron" aria-hidden="true">
                                        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                      </span>
                                      <span className="turn-tool-summary-text">{summaryTxt}</span>
                                      {!running && trace.length > 0 && notes.length > 0 && (
                                        <span className="turn-tool-counter">{L(`· ${notes.length} 条播报`, `· ${notes.length} updates`)}</span>
                                      )}
                                      {preview && (
                                        <span className="turn-tool-preview">
                                          <span className="turn-tool-preview-row" key={activeItem?.id || activeItem?.name}>
                                            <span className="turn-tool-label">{preview.label}</span>
                                            {preview.detail && <span className="turn-tool-detail">{preview.detail}</span>}
                                          </span>
                                        </span>
                                      )}
                                      {running && (
                                        <span className="turn-tool-counter">{doneCount}/{trace.length}</span>
                                      )}
                                    </button>
                                    {expanded && (
                                      <div className="turn-tool-list">
                                        {notesAt(-1)}
                                        {trace.map((item, idx) => (
                                          <React.Fragment key={item.id || `${item.name}-${idx}`}>
                                            <ToolTraceRow item={item} locale={locale} />
                                            {notesAt(idx)}
                                          </React.Fragment>
                                        ))}
                                        {notesAt(trace.length)}
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}
                            {m.htmlRenders?.map(render=><React.Suspense key={render.id} fallback={null}><HtmlRenderFrame render={render}/></React.Suspense>)}
                            {displayBody && (
                              <div className={isRelay ? `message-markdown relay-body-card${isLongRelay && !relayExpanded ? ' is-clamped' : ''}` : 'message-markdown'}>
                                {m.plan ? <React.Suspense fallback={null}><PlanCard key={m.id} message={m} thread={activeThread} running={hasRunningTurn} onApproved={()=>void loadThread(activeThread.id,true)}/></React.Suspense> : (
                                  <MarkdownView text={displayBody} className={isUser && !isRelay ? undefined : 'dw-chat-prose'}
                                    imageActions={chatImageActions} spaceResolver={chatSpaceResolver} />
                                )}
                                {isLongRelay && (
                                  <button
                                    type="button"
                                    className="relay-expand-btn"
                                    onClick={() => setExpandedRelayIds(prev => ({ ...prev, [m.id]: !relayExpanded }))}
                                  >
                                    {relayExpanded ? L('收起全文', 'Collapse') : L('展开完整内容', 'Show full message')}
                                  </button>
                                )}
                              </div>
                            )}
                            {__DW_NATIVE_SHELL__ && isUser && !isRelay && (
                              <div className="phone-user-meta">
                                <time>
                                  {new Date(m.createdAt).toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN', {
                                    hour: '2-digit',
                                    minute: '2-digit'
                                  })}
                                </time>
                              </div>
                            )}
                            {['failed', 'canceled'].includes(m.turnStatus) && m.id === lastConversationTurn?.id && !isUser && !m.continuedByMessageId && !hasRunningTurn && (
                              <button type="button" className="turn-materials-link turn-resume" disabled={Boolean(resumingMessage)}
                                onClick={() => void continueTurn(m)}>
                                <Play size={13} />{resumingMessage === m.id ? L('正在核对进度…', 'Checking progress…') : L('继续处理', 'Resume')}
                              </button>
                            )}
                            {m.turnStatus === 'failed' && spaceItems.length > 0 && (
                              <button type="button" className="turn-materials-link" onClick={() => {
                                setSpaceSelection(null);
                                setSpaceTab('documents');
                                setSpaceOpen(true);
                              }}>
                                <FolderOpen size={14} />{L('查看对话资料', 'View materials')}
                              </button>
                            )}
                            {!isUser && m.clarificationCard && (() => {
                              const card = m.clarificationCard;
                              const targetMem = card.targetMemberName
                                ? members.find(
                                    (mem) =>
                                      mem.name.toLowerCase() === card.targetMemberName!.toLowerCase() ||
                                      mem.id === card.targetMemberName
                                  )
                                : undefined;
                              return (
                                <div
                                  className={`clarify-card ${card.answered ? 'is-answered' : ''}`}
                                  data-testid="clarification-card"
                                >
                                  <div className="clarify-card-head">
                                    <div className="clarify-card-title">
                                      <ListTodo size={14} />
                                      <strong>{card.title || L('派单前需求确认', 'Task Confirmation')}</strong>
                                    </div>
                                    {card.targetMemberName && (
                                      <span
                                        className={`clarify-target-pill ${
                                          targetMem && targetMem.status !== 'ready' && targetMem.status !== 'busy'
                                            ? 'is-warn'
                                            : ''
                                        }`}
                                      >
                                        {L('拟指派：', 'Assignee: ')}{targetMem ? targetMem.name : card.targetMemberName}
                                        {targetMem && targetMem.status !== 'ready' && targetMem.status !== 'busy'
                                          ? L('（当前离线）', ' (Offline)')
                                          : ''}
                                      </span>
                                    )}
                                  </div>
                                  {card.summary && <p className="clarify-card-summary">{card.summary}</p>}
                                  {card.answered ? (
                                    <div className="clarify-answered-bar">
                                      <CheckCircle2 size={14} />
                                      <span>{L('已确认：', 'Confirmed: ')}{card.answeredSummary || L('已提交确认并派单', 'Confirmed and dispatched')}</span>
                                    </div>
                                  ) : (
                                    <>
                                      <div className="clarify-questions">
                                        {card.questions.map((q, qIdx) => {
                                          const selectedOpts = getSelectedOptionsForClarifyQuestion(m.id, q);
                                          return (
                                            <div key={q.id} className="clarify-question-block">
                                              <div className="clarify-question-label">
                                                <span>
                                                  {qIdx + 1}. {q.question}
                                                </span>
                                                {q.multiSelect && <small>{L('可多选', 'Multi-select')}</small>}
                                              </div>
                                              {q.options.length > 0 && (
                                                <div className="clarify-options">
                                                  {q.options.map((opt, optIdx) => {
                                                    const isSelected = selectedOpts.includes(opt);
                                                    return (
                                                      <button
                                                        key={`${q.id}-${optIdx}`}
                                                        type="button"
                                                        aria-pressed={isSelected}
                                                        onClick={() => handleToggleClarifyOption(m.id, q, opt)}
                                                        className={`clarify-option-btn ${isSelected ? 'is-selected' : ''}`}
                                                      >
                                                        {isSelected && <Check size={11} />}
                                                        <span>{opt}</span>
                                                      </button>
                                                    );
                                                  })}
                                                </div>
                                              )}
                                            </div>
                                          );
                                        })}
                                      </div>
                                      <input
                                        type="text"
                                        value={clarifyNotes[m.id] || ''}
                                        onChange={(e) =>
                                          setClarifyNotes((prev) => ({ ...prev, [m.id]: e.target.value }))
                                        }
                                        placeholder={L('补充说明、时间范围或更换执行人（选填）…', 'Optional notes, schedule, or alternate member…')}
                                        className="dw-input clarify-note-input"
                                      />
                                      <div className="clarify-actions">
                                        <button
                                          type="button"
                                          disabled={sending}
                                          onClick={() => void handleConfirmClarificationCard(m, false)}
                                          className="dw-btn dw-btn-primary dw-btn-sm"
                                        >
                                          <Check size={13} />
                                          <span>{L('确认并派发任务', 'Confirm & Dispatch')}</span>
                                        </button>
                                        <button
                                          type="button"
                                          disabled={sending}
                                          onClick={() => void handleConfirmClarificationCard(m, true)}
                                          className="dw-btn dw-btn-outline dw-btn-sm"
                                        >
                                          <Play size={12} />
                                          <span>{L('按默认推荐直接派发', 'Use Defaults & Dispatch')}</span>
                                        </button>
                                      </div>
                                    </>
                                  )}
                                </div>
                              );
                            })()}
                            {Boolean(displayBody.trim() && !running && m.turnStatus !== 'queued' && !isPendingThreadId(activeThread.id)) && (() => {
                              const cpL = copiedMsgId === m.id ? copiedLbl : copyLbl;
                              return (
                              <div className="message-footer-actions" data-testid="message-footer-actions">
                                <button type="button" data-testid="msg-copy-btn" className={`msg-footer-btn${copiedMsgId === m.id ? ' is-copied' : ''}`}
                                  aria-label={cpL} title={cpL} onClick={() => copyMessageBody(m.id, displayBody || m.body)}>
                                  {copiedMsgId === m.id ? <Check size={13} strokeWidth={2} /> : <Copy size={13} strokeWidth={1.75} />}
                                </button>
                                <button type="button" data-testid="msg-quote-btn" className="msg-footer-btn"
                                  aria-label={quoteLbl} title={quoteLbl} onClick={() => quoteMessageToComposer(m.id, displayBody || m.body, senderName)}>
                                  <ReplyIcon />
                                </button>
                                <WorkMateForward
                                  message={m}
                                  targets={fwdTargets}
                                  otherThreads={fwdOthers}
                                  onQuoteToThread={(targetId) =>
                                    quoteMessageToThread(
                                      targetId,
                                      { id: m.id, text: displayBody || m.body, author: senderName, sourceThreadId: activeThread.id, sourceTitle: activeThread.title },
                                      true
                                    )
                                  }
                                />
                              </div>
                              );
                            })()}
                          </div>
                        </article>
                        </React.Fragment>
                      );
                    });
                  })()}
                </div>

                {controlsEnabled && Boolean(waitingForTurn || activeQueue?.items.length || activeApprovals?.approvals.length) &&
                  <React.Suspense fallback={null}><ConversationControls key={activeThread.id} threadId={activeThread.id} queue={activeQueue}
                    approvals={activeApprovals?.approvals ?? []} onRefresh={refreshConversationControls} /></React.Suspense>}
                {showScrollToBottom && (
                  <div className="scroll-bottom-anchor">
                    <button
                      type="button"
                      className="scroll-bottom-btn"
                      aria-label={L('滚动到底部', 'Scroll to bottom')}
                      onClick={() => {
                        const el = messagesScrollRef.current;
                        if (!el) return;
                        followConversationRef.current = true;
                        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
                      }}
                    >
                      <ChevronDown size={14} aria-hidden="true" />
                      <span>{L('滚动到底部', 'Scroll to bottom')}</span>
                    </button>
                  </div>
                )}
                <form className={__DW_NATIVE_SHELL__ ? 'chat-composer' : 'chat-composer web-composer'} onSubmit={handleSendMessage}>
                  {workspaceOnAnotherComputer && <React.Suspense fallback={null}><WorkspaceHint thread={activeThread} onSaved={()=>void loadBootstrap(true)}/></React.Suspense>}
                  {pendingNewThread && activeThread.id === pendingNewThread.tempId && (
                    <div
                      data-testid="pending-thread-banner"
                      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/60 px-3 py-1.5 text-xs text-foreground"
                    >
                      <span className="truncate">
                        {pendingNewThread.status === 'creating'
                          ? queuedPendingSendTempId === pendingNewThread.tempId
                            ? L('正在创建新对话，创建成功后将自动发送到此对话…', 'Creating new thread; message will send automatically once created…')
                            : L('正在创建新对话，输入内容仅属于此新对话…', 'Creating new thread; drafts belong only to this thread…')
                          : pendingNewThread.errorMessage ||
                            L('未能创建新对话，当前草稿已保留，可直接重试或取消', 'Thread not created; draft preserved')}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {pendingNewThread.status === 'creating' ? (
                          <button
                            type="button"
                            data-testid="pending-thread-cancel"
                            onClick={() => handleCancelPendingThread(pendingNewThread.tempId)}
                            className="dw-btn dw-btn-outline dw-btn-sm"
                          >
                            {L('取消', 'Cancel')}
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              data-testid="pending-thread-retry"
                              onClick={() => handleRetryPendingThread(pendingNewThread.tempId)}
                              className="dw-btn dw-btn-primary dw-btn-sm"
                            >
                              {L('重试创建', 'Retry')}
                            </button>
                            <button
                              type="button"
                              data-testid="pending-thread-dismiss"
                              onClick={() => {
                                const fallbackId = pendingNewThread.preferredMemberId || threads[0]?.id || '';
                                delete pendingQueuedSendRef.current[pendingNewThread.tempId];
                                setQueuedPendingSendTempId(null);
                                pendingNewThreadRef.current = null;
                                setPendingNewThread(null);
                                if (fallbackId) {
                                  activeThreadIdRef.current = fallbackId;
                                  setActiveThreadId(fallbackId);
                                } else {
                                  activeThreadIdRef.current = '';
                                  setActiveThreadId('');
                                }
                              }}
                              className="dw-btn dw-btn-outline dw-btn-sm"
                            >
                              {L('放弃并返回', 'Discard')}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                  {activeRefs.length > 0 && (
                    <div className="composer-references">
                      {activeRefs.map((ref) => {
                        const RefIcon =
                          ref.kind === 'todo'
                            ? CheckCircle2
                            : ref.kind === 'link'
                              ? Link2
                              : ref.kind === 'document'
                                ? FileText
                                : FolderOpen;
                        return (
                          <span key={`${ref.kind}:${ref.id}`} className={`space-reference ${ref.kind === 'todo' ? 'is-todo-ref' : ref.kind === 'message' ? 'is-message-ref' : ''}`}>
                            <button
                              type="button"
                              title={ref.kind === 'message' ? ref.snippet.slice(0, 240) : undefined}
                              onClick={() => {
                                if (ref.kind === 'todo') {
                                  if (isWideTwinLayout) {
                                    setHudCollapsed(false);
                                    setHudFocusToken((v) => v + 1);
                                  } else {
                                    setHudPopoverOpen(true);
                                  }
                                } else if (ref.kind === 'message') {
                                  if (ref.sourceThreadId && ref.sourceThreadId !== activeThread.id) {
                                    pendingScrollMsgRef.current = { threadId: ref.sourceThreadId, messageId: ref.id };
                                    handleSelectExistingThread(ref.sourceThreadId);
                                  } else {
                                    flashMessageHighlight(ref.id);
                                  }
                                } else if (ref.kind === 'file') {
                                  void openMaterialPopout({ kind: 'file', id: ref.id, threadId: activeThread.id, title: ref.title });
                                } else {
                                  setSpaceOpen(true);
                                }
                              }}
                            >
                              {ref.kind === 'message' ? <ReplyIcon /> : <RefIcon size={11} />}
                              <span>{ref.title}</span>
                              {ref.subLabel && <small>{ref.subLabel}</small>}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setDraftRefsByThread((prev) => ({
                                  ...prev,
                                  [activeThread.id]: (prev[activeThread.id] || []).filter(
                                    (x) => !(x.kind === ref.kind && x.id === ref.id)
                                  )
                                }))
                              }
                              aria-label={L(`移除引用 ${ref.title}`, `Remove reference ${ref.title}`)}
                            >
                              <X size={11} />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {(draftImagesByThread[activeThread.id] || []).length > 0 && (
                    <div className="composer-image-strip" data-testid="composer-image-strip">
                      {(draftImagesByThread[activeThread.id] || []).map((img) => (
                        <div key={img.id} className="composer-image-thumb">
                          <ComposerImage source={img.url} name={img.name} />
                          <span title={img.name}>{img.name}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setDraftImagesByThread((prev) => ({
                                ...prev,
                                [activeThread.id]: (prev[activeThread.id] || []).filter((x) => x.id !== img.id)
                              }))
                            }
                            aria-label={L(`移除图片 ${img.name}`, `Remove image ${img.name}`)}
                          >
                            <X size={11} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <input
                    ref={composerImageRef}
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    onChange={(e) => {
                      const list = Array.from(e.target.files || []);
                      e.target.value = '';
                      void uploadChatImages(list);
                    }}
                  />
                  <input
                    ref={composerFileRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      const list = Array.from(e.target.files || []);
                      e.target.value = '';
                      void uploadChatImages(list);
                    }}
                  />
                  {__DW_NATIVE_SHELL__ && (
                    <input
                      ref={composerCameraRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      hidden
                      onChange={event => {
                        const files = Array.from(event.target.files || []);
                        event.target.value = '';
                        void uploadChatImages(files);
                      }}
                    />
                  )}

                  {__DW_NATIVE_SHELL__ && (
                    <button
                      type="button"
                      className="mobile-compose-more"
                      aria-label={L('对话工具', 'Conversation tools')}
                      onClick={() => setMobileToolsOpen(true)}
                    >
                      <Plus size={19} />
                    </button>
                  )}
                  <textarea
                    ref={inputRef}
                    {...(__DW_NATIVE_SHELL__ ? { rows: 1 } : {})}
                    value={activeDraft}
                    readOnly={queuedPendingSendTempId === activeThread.id}
                    onChange={(e) =>
                      setInputDrafts((prev) => ({ ...prev, [activeThread.id]: e.target.value }))
                    }
                    onPaste={(e) => {
                      const files = [...(e.clipboardData?.files || [])];
                      if (!files.length) return;
                      e.preventDefault();
                      void uploadChatImages(files);
                    }}
                    onKeyDown={(e) => {
                      if (!__DW_NATIVE_SHELL__ && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSendMessage();
                      }
                    }}
                    aria-label={t('sendPlaceholder', { name: currentOwner?.name || L('负责人', 'Lead') })}
                    placeholder={__DW_NATIVE_SHELL__ ? L('问点什么', 'Ask anything…') : L('发消息…', 'Send a message…')}
                  />

                  <div className="composer-toolbar">
                    {__DW_NATIVE_SHELL__ ? (
                      <MobileSheet
                        open={mobileToolsOpen}
                        onOpenChange={setMobileToolsOpen}
                        title={L('对话工具', 'Conversation tools')}
                        closeLabel={L('关闭对话工具', 'Close conversation tools')}
                      >
                        <div className="space-y-4">
                          <div className="grid grid-cols-3 gap-2.5">
                            <button
                              type="button"
                              disabled={uploadingChatImages}
                              onClick={() => {
                                setMobileToolsOpen(false);
                                composerCameraRef.current?.click();
                              }}
                              className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card px-2 py-3.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                            >
                              <span className="flex size-10 items-center justify-center rounded-xl bg-muted text-foreground">
                                <ImagePlus size={19} />
                              </span>
                              <span>{L('拍照', 'Camera')}</span>
                            </button>
                            <button
                              type="button"
                              disabled={uploadingChatImages}
                              onClick={() => {
                                setMobileToolsOpen(false);
                                composerImageRef.current?.click();
                              }}
                              aria-label={L('照片', 'Photos')}
                              className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card px-2 py-3.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                            >
                              <span className="flex size-10 items-center justify-center rounded-xl bg-muted text-foreground">
                                <ImagePlus size={19} />
                              </span>
                              <span>{L('照片', 'Photos')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setMobileToolsOpen(false);
                                composerFileRef.current?.click();
                              }}
                              aria-label={L('上传文件', 'Upload files')}
                              className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-card px-2 py-3.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent"
                            >
                              <span className="flex size-10 items-center justify-center rounded-xl bg-muted text-foreground">
                                <Paperclip size={19} />
                              </span>
                              <span>{L('上传文件', 'Files')}</span>
                            </button>
                          </div>

                          <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
                            <button
                              type="button"
                              onClick={() => {
                                setMobileToolsOpen(false);
                                setSpaceOpen(true);
                                setSpaceTab('documents');
                              }}
                              className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[14.5px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent"
                            >
                              <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                                <FileText size={16} />
                              </span>
                              <span className="min-w-0 flex-1">{L('协作资料', 'Materials')}</span>
                              <ChevronRight size={16} className="text-muted-foreground" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setMobileToolsOpen(false);
                                setNewTaskLeadId(activeThread.activeOwnerMemberId);
                                setNewTaskThreadId('');
                                setTaskModalOpen(true);
                              }}
                              className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[14.5px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent"
                            >
                              <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                                <ListTodo size={16} />
                              </span>
                              <span className="min-w-0 flex-1">{t('assignTask')}</span>
                              <ChevronRight size={16} className="text-muted-foreground" />
                            </button>
                            {canOpenDelegations && (
                              <button type="button" onClick={() => { setMobileToolsOpen(false); setDelegationMode('create'); }}
                                className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[14.5px] font-medium text-foreground hover:bg-accent active:bg-accent">
                                <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                                  <GitFork size={16} aria-hidden="true" />
                                </span>
                                <span className="min-w-0 flex-1">{L('委派给 Agent', 'Delegate to an agent')}</span>
                                <ChevronRight size={16} className="text-muted-foreground" aria-hidden="true" />
                              </button>
                            )}
                            {!isPendingThreadId(activeThreadId) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setMobileToolsOpen(false);
                                  setMobileHudOpen(true);
                                }}
                                className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[14.5px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent"
                              >
                                <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                                  <Clock size={16} />
                                </span>
                                <span className="min-w-0 flex-1">{L('会话状态与唤醒', 'Status & Wake-ups')}</span>
                                <ChevronRight size={16} className="text-muted-foreground" />
                              </button>
                            )}
                          </div>
                        </div>
                      </MobileSheet>
                    ) : (
                      <div className="composer-toolbar-left" onClick={(e) => e.stopPropagation()}>
                        <div className="composer-tools-menu">
                          <ToolbarMenu>
                            <MenuTrigger>
                              <Plus size={16} aria-hidden="true" />
                              <span className="sr-only">{L('对话工具', 'Conversation tools')}</span>
                            </MenuTrigger>
                            <MenuPopup align="start" className="bottom-full top-auto mb-2 mt-0 w-48">
                              <MenuItem disabled={uploadingChatImages} onClick={() => composerImageRef.current?.click()}>
                                <ImagePlus />{L('添加图片到对话', 'Attach image to thread')}
                              </MenuItem>
                              <MenuItem onClick={() => composerFileRef.current?.click()}>
                                <Paperclip />{L('上传文件到协作空间', 'Upload file to Collaboration Space')}
                              </MenuItem>
                              <MenuItem onClick={() => { setSpaceOpen(true); setSpaceTab('documents'); }}>
                                <FileText />{L('打开协作资料', 'Open Collaboration Materials')}
                              </MenuItem>
                              {canOpenDelegations && (
                                <MenuItem onClick={() => setDelegationMode('create')}>
                                  <GitFork />{L('委派给 Agent', 'Delegate to an agent')}
                                </MenuItem>
                              )}
                            </MenuPopup>
                          </ToolbarMenu>
                        </div>
                        {composerSettings}
                        <ComposerQuota key={currentOwner?.id} member={currentOwner} revision={quotaRevision} />
                      </div>
                    )}

                    <div className="composer-toolbar-right">
                      {__DW_NATIVE_SHELL__ && composerSettings}
                      {hasRunningTurn && __DW_NATIVE_SHELL__ ? (
                        <button
                          type="button"
                          onClick={() => void handleAbortTurn()}
                          aria-label={L('停止', 'Stop')}
                          className="phone-stop-btn"
                        >
                          <span aria-hidden="true" />
                        </button>
                      ) : (
                        <>
                          {hasRunningTurn && (
                            <button type="button" onClick={() => void handleAbortTurn()}
                              aria-label={L('停止', 'Stop')} title={L('停止', 'Stop')}
                              className="dw-btn dw-btn-outline dw-btn-sm composer-stop-btn">
                              <Square size={11} />
                              <span>{L('停止', 'Stop')}</span>
                            </button>
                          )}
                          <button
                            type="submit"
                            aria-label={L('发送消息', 'Send message')}
                            disabled={
                              switchingThreads.has(activeThread.id) ||
                              sending ||
                              queuedPendingSendTempId === activeThread.id ||
                              (!activeDraft.trim() &&
                                activeRefs.length === 0 &&
                                (draftImagesByThread[activeThread.id] || []).length === 0)
                            }
                            className="dw-send-btn"
                          >
                            <ArrowUp size={17} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </form>

                {!__DW_NATIVE_SHELL__ && streamDisconnected && (
                  <footer className="chat-bottom-note">
                    <span>{L('正在重新连接…', 'Reconnecting…')}</span>
                  </footer>
                )}
              </section>

                {isWideTwinLayout && !isPendingThreadId(activeThread.id) && (
                  <aside className="comm-wing-right coss-scroll">
                    <ThreadStatusHud
                      mode="wing"
                      mainThreadId={mainThreadId || activeThread.id}
                      activeThreadId={activeThread.id}
                      members={members}
                      watches={familyWatches}
                      tasks={spaceTasks}
                      todos={activeFamilyTodos}
                      delegationStatus={delegationStatus}
                      collapsed={hudCollapsed}
                      onToggleCollapsed={setHudCollapsed}
                      popoverOpen={hudPopoverOpen}
                      onPopoverOpenChange={setHudPopoverOpen}
                      focusInputToken={hudFocusToken}
                      onWatchesChange={setFamilyWatches}
                      onCreateTodo={(title) => handleCreateTodo(title)}
                      onToggleTodo={handleToggleTodo}
                      onDeleteTodo={handleDeleteTodo}
                      onQuoteTodo={handleQuoteTodo}
                      onJumpTodoSource={handleJumpTodoSource}
                      onAssignTask={() => {
                        setNewTaskLeadId(activeThread.activeOwnerMemberId);
                        setNewTaskThreadId('');
                        setTaskModalOpen(true);
                      }}
                      onOpenTask={(task) => void openTaskInConversation(task.id, task.latestRun?.id)}
                      onSelectThread={(id) => handleSelectExistingThread(id, mainThreadId)}
                    />
                  </aside>
                )}
              </div>

              {delegationMode && delegations && delegationThreadId && (
                <React.Suspense fallback={null}>
                  <DelegationPanel key={delegationThreadId} thread={activeThread} members={members}
                    view={delegations} initialCreate={delegationMode === 'create'}
                    refresh={() => readDelegations(true)}
                    onClose={() => setDelegationMode(null)}
                    onOpen={id => { void loadBootstrap(true).then(() => handleSelectExistingThread(id)); }} />
                </React.Suspense>
              )}

              {__DW_NATIVE_SHELL__ && !isPendingThreadId(activeThread.id) && (
                <MobileSheet
                  open={mobileHudOpen}
                  onOpenChange={setMobileHudOpen}
                  title={L('会话状态', 'Session Status')}
                  closeLabel={L('关闭会话状态', 'Close session status')}
                >
                  <ThreadStatusHud
                    mode="sheet"
                    mainThreadId={mainThreadId || activeThread.id}
                    activeThreadId={activeThread.id}
                    members={members}
                    watches={familyWatches}
                    tasks={spaceTasks}
                    todos={activeFamilyTodos}
                    delegationStatus={delegationStatus}
                    collapsed={false}
                    onToggleCollapsed={setHudCollapsed}
                    popoverOpen={false}
                    onPopoverOpenChange={setHudPopoverOpen}
                    focusInputToken={hudFocusToken}
                    onWatchesChange={setFamilyWatches}
                    onCreateTodo={(title) => handleCreateTodo(title)}
                    onToggleTodo={handleToggleTodo}
                    onDeleteTodo={handleDeleteTodo}
                    onQuoteTodo={handleQuoteTodo}
                    onJumpTodoSource={handleJumpTodoSource}
                    onAssignTask={() => {
                      setMobileHudOpen(false);
                      setNewTaskLeadId(activeThread.activeOwnerMemberId);
                      setNewTaskThreadId('');
                      setTaskModalOpen(true);
                    }}
                    onOpenTask={(task) => {
                      setMobileHudOpen(false);
                      void openTaskInConversation(task.id, task.latestRun?.id);
                    }}
                    onSelectThread={(id) => {
                      setMobileHudOpen(false);
                      handleSelectExistingThread(id, mainThreadId);
                    }}
                  />
                </MobileSheet>
              )}

            </div>
          </>
        ) : viewMode === 'archive' ? (
          <>
            <header className="comm-header">
              <div>
                <button
                  type="button"
                  onClick={() => setViewMode('thread')}
                  className="dw-btn dw-btn-outline dw-btn-sm"
                >
                  <ArrowLeft size={13} />
                  <span>{L('返回对话', 'Back to Threads')}</span>
                </button>
                <div>
                  <h1>{archiveDetail?.archive.name || L('历史归档（只读）', 'Archive (Read-only)')}</h1>
                  <p>
                    {L('只读历史归档 · 不触发模型执行', 'Read-only archive · Does not dispatch models')}
                    {archiveDetail?.note ? ` · ${archiveDetail.note}` : ''}
                  </p>
                </div>
              </div>
            </header>
            <div className="messages-scroll">
              {archiveLoading ? (
                <p className="space-muted text-center py-10">{L('正在加载只读历史记录…', 'Loading read-only archive…')}</p>
              ) : !archiveDetail || archiveDetail.messages.length === 0 ? (
                <p className="space-muted text-center py-10">{L('该历史归档暂无可展示消息', 'No messages in this archive')}</p>
              ) : (
                archiveDetail.messages.map((msg) => (
                  <article key={msg.id} className="chat-message">
                    <AgentAvatar name={msg.authorName} />
                    <div className="message-content">
                      <header>
                        <strong>{msg.authorName}</strong>
                        <time>
                          {msg.createdAt
                            ? new Date(msg.createdAt).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', {
                                month: '2-digit',
                                day: '2-digit',
                                hour: '2-digit',
                                minute: '2-digit'
                              })
                            : ''}
                        </time>
                      </header>
                      <div className="message-markdown">
                        <MarkdownView text={msg.body} />
                      </div>
                    </div>
                  </article>
                ))
              )}
            </div>
          </>
        ) : taskDetail ? (
          <>
            <header className="comm-header">
              <div>
                <button
                  type="button"
                  onClick={() => {
                    const id = taskDetail.task.executionThreadId ?? taskDetail.task.sourceThreadId;
                    handleSelectExistingThread(id);
                    setOpenChatTask({ id: taskDetail.task.id, runId: taskDetail.activeRun?.id });
                  }}
                  className="dw-btn dw-btn-outline dw-btn-sm"
                >
                  <ArrowLeft size={13} />
                  <span>{L('返回原对话', 'Back to Thread')}</span>
                </button>
                <div>
                  <h1>{taskDetail.task.title}</h1>
                  <p>
                    {L('负责人：', 'Lead: ')}
                    {(() => {
                      const effectiveLeadId =
                        taskDetail.activeRun?.leadMemberId || taskDetail.task.leadMemberId;
                      return memberById.get(effectiveLeadId)?.name || effectiveLeadId;
                    })()}
                    {taskDetail.task.kind === 'scheduled' && taskDetail.task.cronExpr
                      ? ` · ${L('定时规则：', 'Schedule: ')}${taskDetail.task.cronExpr} (${taskDetail.task.timezone})`
                      : L(' · 单次任务', ' · One-off task')}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {taskDetail.activeRun?.status === 'running' && (
                  <button
                    type="button"
                    onClick={() => void handleCancelRun(taskDetail.activeRun!.id)}
                    className="dw-btn dw-btn-outline dw-btn-sm"
                  >
                    <Square size={11} />
                    <span>{L('停止执行', 'Stop Run')}</span>
                  </button>
                )}
                {taskDetail.task.status === 'active' && (!taskDetail.runs.length || (taskDetail.task.kind === 'once' && ['failed','timed_out'].includes(taskDetail.runs[0].status)) || (taskDetail.task.kind === 'scheduled' && !taskDetail.runs.some(run => ['running','waiting_user','waiting_node_online','paused'].includes(run.status)))) && <button
                  type="button"
                  onClick={() => void handleRunTaskNowById(taskDetail.task.id, taskDetail.task.kind === 'once' ? taskDetail.runs[0]?.id : undefined)}
                  className="dw-btn dw-btn-outline dw-btn-sm"
                >
                  <Play size={12} />
                  <span>{taskDetail.task.kind === 'once' && taskDetail.runs.length ? L('重新运行整项任务', 'Re-run Task') : L('立即执行一次', 'Run Now')}</span>
                </button>}
                {(taskDetail.task.kind === 'scheduled' || taskDetail.activeRun?.status === 'running' || taskDetail.task.status === 'paused') && (
                  <button
                    type="button"
                    onClick={() => void handlePauseTask(taskDetail.task.id, taskDetail.task.status !== 'paused')}
                    className="dw-btn dw-btn-outline dw-btn-sm"
                  >
                    {taskDetail.task.scheduleEnabled ? <Pause size={12} /> : <Play size={12} />}
                    <span>{taskDetail.task.status === 'paused' ? L('继续任务', 'Resume') : L('暂停任务', 'Pause')}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (confirmDeleteTaskId === taskDetail.task.id) {
                      void handleDeleteTask(taskDetail.task.id);
                    } else {
                      setConfirmDeleteTaskId(taskDetail.task.id);
                    }
                  }}
                  className="dw-btn dw-btn-outline dw-btn-sm"
                  style={
                    confirmDeleteTaskId === taskDetail.task.id
                      ? { borderColor: '#be4343', color: '#be4343' }
                      : { color: '#9c524a' }
                  }
                >
                  <Trash2 size={12} />
                  <span>{confirmDeleteTaskId === taskDetail.task.id ? L('确认删除？', 'Confirm Delete?') : L('删除任务', 'Delete')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSpaceOpen((v) => !v)}
                  className="dw-btn dw-btn-ghost dw-btn-icon"
                  aria-label={spaceOpen ? L('隐藏协作空间', 'Hide Collaboration Space') : L('展开协作空间', 'Show Collaboration Space')}
                >
                  {spaceOpen ? <PanelRightClose size={19} /> : <PanelRightOpen size={19} />}
                </button>
              </div>
            </header>

            <div className="comm-body">
              <section className="conversation-column">
                {taskDetail.runs.length > 1 && (
                  <div className="connector-categories px-8 pt-4">
                    {taskDetail.runs.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        aria-pressed={taskDetail.activeRun?.id === r.id}
                        onClick={() => void loadTaskDetail(taskDetail.task.id, r.id)}
                      >
                        {L(`第 ${r.runNumber} 期 (`, `Run #${r.runNumber} (`)}
                        {r.status === 'completed'
                          ? outcomeStatus(r, locale)
                          : r.status === 'failed'
                            ? L('失败', 'Failed')
                            : r.status === 'timed_out'
                              ? L('超时', 'Timed out')
                              : r.status === 'canceled'
                                ? L('已取消', 'Canceled')
                                : r.status === 'paused' ? L('已暂停', 'Paused') : r.status === 'waiting_user'
                                  ? L('待确认', 'Needs reply')
                                  : L('进行中', 'Running')}
                        )
                      </button>
                    ))}
                  </div>
                )}

                {taskDetail.activeRun?.status === 'waiting_user' && (renderOutcomeQuestion(taskDetail.activeRun) || (
                  <form className="mx-7 mt-4" onSubmit={e => {
                    e.preventDefault();
                    void handleReplyWaitingRun(taskDetail.activeRun!.id);
                  }}>
                    <label>{taskDetail.activeRun.waitingQuestion}
                      <input className="dw-input" value={waitingReplies[taskDetail.activeRun.id] ?? ''} onChange={e => updateWaitingReply(taskDetail.activeRun!.id,e.target.value)} placeholder={L('回复任务负责人', 'Reply to task lead')} />
                    </label>
                    <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={!waitingReplies[taskDetail.activeRun.id]?.trim()}>{L('答复并继续', 'Reply & Continue')}</button>
                  </form>)
                )}
                {taskDetail.activeRun?.summary &&
                  (taskDetail.activeRun.status === 'failed' ||
                    taskDetail.activeRun.status === 'timed_out' ||
                    taskDetail.activeRun.status === 'canceled') && (
                    <div className="services-error mx-7 mt-4">
                      {taskDetail.activeRun.summary}
                    </div>
                  )}

                <div className="messages-scroll">
                  {taskDetail.steps.map((step) => {
                    const assignee = memberById.get(step.assigneeMemberId);
                    const assigneeName = assignee?.name || step.assigneeMemberId;
                    const latestSub = step.submissions[0];
                    const latestRev = step.reviews[0];
                    return (
                      <div key={step.id} className="task-panel">
                        <h3>
                          <span className="inline-flex items-center gap-2">
                            <AgentAvatar small name={assigneeName} platformId={assignee?.platformId} />
                            <span>{step.stepOrder}. {step.title}</span>
                          </span>
                          <span className={`delivery-badge ${step.status === 'accepted' ? 'accepted' : ''}`}>
                            {step.status === 'accepted'
                              ? L('已通过', 'Accepted')
                              : step.status === 'changes_requested'
                                ? L('修改中', 'Revising')
                                : step.status === 'failed'
                                  ? L('执行失败', 'Failed')
                                  : step.status === 'canceled'
                                    ? L('已取消', 'Canceled')
                                    : step.status === 'timed_out'
                                      ? L('执行超时', 'Timed out')
                                      : step.status === 'blocked'
                                        ? L('待确认', 'Blocked')
                                        : step.status === 'submitted'
                                          ? L('待核验', 'Submitted')
                                          : step.status === 'running'
                                            ? L('进行中', 'Running')
                                            : L('待开始', 'Pending')}
                          </span>
                        </h3>
                        <p className="mt-2" style={{ fontSize: 12, color: '#7d8ca3' }}>
                          {L('执行人：', 'Assignee: ')}{assigneeName}
                        </p>
                        {latestSub && (
                          <div className="mt-2 p-3 rounded-lg dw-inline-subtle">
                            <MarkdownView text={latestSub.summary} />
                          </div>
                        )}
                        {latestRev && (
                          <p className="mt-2" style={{ fontSize: 12, color: '#6b7e9a' }}>
                            {L('负责人意见：', 'Lead review: ')}{latestRev.comments}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>

            </div>
          </>
        ) : viewMode === 'task' && activeTaskId ? (
          <div className="channel-intro" role="status">
            {taskReadFailed ? <><p>{L('暂时无法读取任务', 'Unable to load task')}</p><button className="dw-btn" onClick={() => void loadTaskDetail(activeTaskId)}>{L('重试', 'Retry')}</button></> : <p>{L('正在读取任务…', 'Loading task…')}</p>}
          </div>
        ) : authState.checked && viewMode === 'thread' && !activeThread ? (
          <div
            data-testid="empty-workspace-welcome"
            className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          >
            <BrandLogo size={42} />
            <div className="max-w-[480px] space-y-1.5">
              <h2 className="m-0 text-lg font-semibold tracking-tight text-foreground">
                {L('欢迎使用 DuolaWork', 'Welcome to DuolaWork')}
              </h2>
              <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                {members.length ? L('新建对话即可开始协作。', 'Start a conversation to collaborate.')
                  : __DW_NATIVE_SHELL__ ? L('在电脑端接入成员后，就能在这里开始对话。', 'Connect an agent on your computer to start a conversation.')
                    : L('接入本机已有的 Agent 后即可开始协作。', 'Connect an agent on this computer to collaborate.')}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              {!__DW_NATIVE_SHELL__ && <Button
                size="sm"
                variant={members.length === 0 ? 'default' : 'outline'}
                onClick={() => setViewMode('members')}
                data-testid="empty-workspace-discover-btn"
              >
                <Sparkles size={14} />
                <span>{t('discoverShortcutBtn')}</span>
              </Button>}
              {members.length > 0 && (
                <Button
                  size="sm"
                  onClick={() => void handleCreateThread()}
                  data-testid="empty-workspace-new-thread-btn"
                >
                  <Plus size={14} />
                  <span>{t('newThreadTitle')}</span>
                </Button>
              )}
            </div>
          </div>
        ) : null}
      </main>
      {showRightSpace && <ColumnDivider side="space" />}
      {rightSpace}
      <Toaster position="bottom-right" theme={dark ? 'dark' : 'light'} />
    </WorkbenchColumns>
  );
}
