import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ArrowUpRight,
  Pencil,
  Plus,
  RefreshCw,
  X
} from 'lucide-react';
import {
  acceptsRemoteObserver,
  type MemberRecord,
  type RemoteObserverConfig,
  type ThreadMessageRecord,
  type ThreadTodoRecord,
  type WorkMateFlowRecord,
  type WorkMateWatchRecord
} from '../shared/types.js';
import type { SpaceTaskSummary } from './CollaborationSpacePanel.js';
import { formatWatchInterval, workMateRequest } from './WorkMatePanel.js';
import { useI18n } from './lib/i18n.js';

type WorkMateView = {
  conversations: Array<{
    id: string;
    title: string;
    ownerId: string;
    canWatch: boolean;
    canRework: boolean;
    execution: Pick<ThreadMessageRecord, 'id' | 'turnStatus'> | null;
  }>;
  flows: WorkMateFlowRecord[];
  watches: WorkMateWatchRecord[];
  tasks: Array<SpaceTaskSummary & { executionThreadId: string; canRework: boolean; slotQueued?: boolean }>;
};

const watchTargetKey = (watch: WorkMateWatchRecord) =>
  watch.targetRunId
    ? 'run:' + watch.targetRunId
    : watch.targetThreadId
      ? 'thread:' + watch.targetThreadId
      : 'message:' + watch.targetMessageId;

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatHudCountdown(
  nextCheckAt: number | null,
  nowMs: number,
  L: (zh: string, en: string) => string
): string {
  if (!nextCheckAt) return '';
  const diffMs = nextCheckAt - nowMs;
  if (diffMs <= 0) return '00:00';
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  return L(`${hours}h${String(mins).padStart(2, '0')}m`, `${hours}h${String(mins).padStart(2, '0')}m`);
}

function watchDisplayTitle(
  watch: WorkMateWatchRecord,
  L: (zh: string, en: string) => string
): string {
  if (watch.targetScope === 'task_run') {
    return watch.targetTitle || watch.targetLabel || L('后台任务', 'Background task');
  }
  const baseTitle = watch.targetTitle || watch.targetLabel || L('协作成员', 'Peer');
  if (watch.targetScope === 'next_turn') {
    return `${baseTitle} · ${L('下一轮', 'next turn')}`;
  }
  if (watch.targetTitle) {
    return `${baseTitle} · ${L('当前回合', 'current turn')}`;
  }
  return watch.targetLabel || L('主会话回合', 'Main conversation turn');
}

function taskStateLabel(status: string, L: (zh: string, en: string) => string): string {
  switch (status) {
    case 'running':
      return L('进行中', 'Running');
    case 'waiting_user':
      return L('待确认', 'Needs confirm');
    case 'waiting_node_online':
      return L('等节点', 'Waiting node');
    case 'paused':
      return L('已暂停', 'Paused');
    case 'completed':
      return L('已完成', 'Done');
    case 'failed':
      return L('失败', 'Failed');
    case 'canceled':
      return L('已取消', 'Canceled');
    default:
      return L('排队中', 'Queued');
  }
}

export function isActiveTask(task: SpaceTaskSummary): boolean {
  const status = task.latestRun?.status;
  if (!status) return task.status === 'active' && task.kind === 'once';
  return ['running', 'waiting_user', 'waiting_node_online', 'paused', 'queued', 'pending'].includes(status);
}

function TaskProgressRing({ progress }: { progress: number }): React.JSX.Element {
  const clamped = Math.max(0.06, Math.min(1, progress));
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <svg className="hud-task-ring" viewBox="0 0 18 18" width={18} height={18} aria-hidden="true">
      <circle className="hud-task-ring-track" cx="9" cy="9" r={r} fill="none" strokeWidth="2" />
      <circle
        className="hud-task-ring-fill"
        cx="9"
        cy="9"
        r={r}
        fill="none"
        strokeWidth="2"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - clamped)}
        transform="rotate(-90 9 9)"
      />
    </svg>
  );
}

export interface ThreadStatusHudProps {
  mode: 'wing' | 'capsule' | 'sheet';
  mainThreadId: string;
  activeThreadId: string;
  members: MemberRecord[];
  watches: WorkMateWatchRecord[];
  tasks: SpaceTaskSummary[];
  todos: ThreadTodoRecord[];
  delegationStatus?: { active: number; total: number; onManage: () => void };
  collapsed: boolean;
  onToggleCollapsed: (next: boolean) => void;
  popoverOpen: boolean;
  onPopoverOpenChange: (next: boolean) => void;
  focusInputToken: number;
  onWatchesChange: (watches: WorkMateWatchRecord[]) => void;
  onCreateTodo: (title: string) => Promise<void>;
  onToggleTodo: (todo: ThreadTodoRecord) => Promise<void>;
  onDeleteTodo: (todoId: string) => Promise<void>;
  onQuoteTodo: (todo: ThreadTodoRecord) => void;
  onJumpTodoSource: (todo: ThreadTodoRecord) => void;
  onAssignTask: () => void;
  onOpenTask: (task: SpaceTaskSummary) => void;
  onSelectThread: (threadId: string) => void;
}

export function MobileHudStrip({
  watches,
  tasks,
  todos,
  activeDelegations = 0,
  onClick
}: {
  watches: WorkMateWatchRecord[];
  tasks: SpaceTaskSummary[];
  todos: ThreadTodoRecord[];
  activeDelegations?: number;
  onClick: () => void;
}): React.JSX.Element {
  const { L } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const timedWatch = watches.find(w => w.nextCheckAt);

  useEffect(() => {
    if (!timedWatch) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [timedWatch?.id, timedWatch?.nextCheckAt]);

  const activeTasks = tasks.filter(isActiveTask);
  const openTodos = todos.filter(t => t.status === 'open');
  const nextWatch = timedWatch ?? watches[0] ?? null;
  const countdown = nextWatch?.nextCheckAt ? formatHudCountdown(nextWatch.nextCheckAt, nowMs, L) : '';

  const parts: string[] = [];
  if (nextWatch) {
    parts.push(countdown || L('唤醒中', 'Watching'));
  }
  if (activeTasks.length > 0) {
    parts.push(L(`任务 ${activeTasks.length}`, `Tasks ${activeTasks.length}`));
  }
  if (activeDelegations > 0) {
    parts.push(L(`子任务 ${activeDelegations}`, `Subtasks ${activeDelegations}`));
  }
  if (openTodos.length > 0) {
    parts.push(L(`待办 ${openTodos.length}`, `Todos ${openTodos.length}`));
  }

  return (
    <div className="mobile-hud-strip-wrap">
      <button
        type="button"
        className={`mobile-hud-strip ${parts.length === 0 ? 'is-empty' : ''}`}
        onClick={onClick}
        aria-label={L('打开会话状态看板', 'Open session status')}
      >
        {parts.length > 0 ? (
          <>
            {nextWatch && <span className="hud-live-dot" aria-hidden="true" />}
            <span className="hud-capsule-text tabular-nums">{parts.join(' · ')}</span>
          </>
        ) : (
          <span className="hud-capsule-text">+ {L('待办', 'Todo')}</span>
        )}
      </button>
    </div>
  );
}

export function ThreadStatusHud({
  mode,
  mainThreadId,
  activeThreadId,
  members,
  watches: propWatches,
  tasks,
  todos,
  delegationStatus,
  collapsed,
  onToggleCollapsed,
  popoverOpen,
  onPopoverOpenChange,
  focusInputToken,
  onWatchesChange,
  onCreateTodo,
  onToggleTodo,
  onDeleteTodo,
  onQuoteTodo,
  onJumpTodoSource,
  onAssignTask,
  onOpenTask,
  onSelectThread
}: ThreadStatusHudProps): React.JSX.Element | null {
  const { L } = useI18n();
  const base = '/api/v2/threads/' + encodeURIComponent(mainThreadId) + '/workmates';
  const [view, setView] = useState<WorkMateView | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState<'watch' | 'remote' | null>(null);
  const [observer, setObserver] = useState<RemoteObserverConfig>({ sshHost: '', command: '/usr/local/bin/agy' });
  const [check, setCheck] = useState(false);
  const [review, setReview] = useState(true);
  const [checkpoints, setCheckpoints] = useState(false);
  const [autoRework, setAutoRework] = useState(false);
  const [minutes, setMinutes] = useState('10');
  const [instructions, setInstructions] = useState('');
  const [watchTarget, setWatchTarget] = useState('');
  const [flowsOpen, setFlowsOpen] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [todoDraft, setTodoDraft] = useState('');
  const [todoSubmitting, setTodoSubmitting] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const containerRef = useRef<HTMLDivElement>(null);
  const todoInputRef = useRef<HTMLInputElement>(null);
  const viewRequest = useRef(0);

  const refreshView = useCallback(async () => {
    const requestId = ++viewRequest.current;
    try {
      const next = await workMateRequest<WorkMateView>(base);
      if (requestId === viewRequest.current) {
        setView(next);
        onWatchesChange(next.watches);
      }
    } catch {
      // Non-blocking background sync for watch metadata
    }
  }, [base, onWatchesChange]);

  useEffect(() => {
    setEditing(null);
    setError('');
  }, [activeThreadId, mainThreadId]);

  useEffect(() => {
    void refreshView();
    return () => {
      viewRequest.current += 1;
    };
  }, [refreshView]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh(event: Event) {
      const data = (event as CustomEvent<{ threadId?: string; type: string }>).detail;
      if (
        data.threadId &&
        data.threadId !== mainThreadId &&
        !view?.conversations.some(peer => peer.id === data.threadId) &&
        !data.type.startsWith('task.')
      ) {
        return;
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshView();
      }, 170);
    }
    window.addEventListener('duolawork:mate', refresh);
    const reconcile = setInterval(() => void refreshView(), 10_000);
    return () => {
      clearTimeout(timer);
      clearInterval(reconcile);
      window.removeEventListener('duolawork:mate', refresh);
    };
  }, [mainThreadId, refreshView, view]);

  useEffect(() => {
    if (focusInputToken <= 0) return;
    if (mode === 'wing') onToggleCollapsed(false);
    setTimeout(() => todoInputRef.current?.focus(), 30);
  }, [focusInputToken, mode, onToggleCollapsed]);

  useEffect(() => {
    if (mode !== 'capsule' || !popoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onPopoverOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onPopoverOpenChange(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [mode, popoverOpen, onPopoverOpenChange]);

  const conversation = view?.conversations.find(item => item.id === activeThreadId);
  const owner = members.find(member => member.id === conversation?.ownerId);
  const remoteObserverUrl = owner ? '/api/v2/members/' + encodeURIComponent(owner.id) + '/remote-observer' : '';

  const allWatches = view?.watches ?? propWatches;
  const watchesForThread = allWatches.filter(item => item.observerThreadId === activeThreadId);
  const activeWatches = (watchesForThread.length > 0 ? watchesForThread : allWatches).filter(
    item => item.status === 'active' || item.autoRework
  );
  const hasTimedWatch = activeWatches.some(w => Boolean(w.nextCheckAt));

  useEffect(() => {
    if (!hasTimedWatch) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasTimedWatch]);

  const currentTargets = [
    ...(view?.conversations ?? []).flatMap(peer => {
      if (peer.id === activeThreadId) return [];
      const label = peer.id === mainThreadId ? L('主会话', 'Main conversation') : peer.title;
      const execution = peer.execution;
      return [
        ...(execution && ['running', 'queued', 'completed'].includes(execution.turnStatus)
          ? [
              {
                id: 'message:' + execution.id,
                label: label + L('当前回合', ' current turn'),
                completed: execution.turnStatus === 'completed',
                canRework: peer.canRework
              }
            ]
          : []),
        { id: 'thread:' + peer.id, label: label + L('下一轮', ' next turn'), completed: false, canRework: peer.canRework }
      ];
    }),
    ...(view?.tasks ?? []).flatMap(item =>
      item.sourceThreadId !== activeThreadId &&
      item.latestRun &&
      ['running', 'waiting_user', 'waiting_node_online', 'paused', 'completed'].includes(item.latestRun.status)
        ? [{ id: 'run:' + item.latestRun.id, label: item.title, completed: item.latestRun.status === 'completed', canRework: item.canRework }]
        : []
    )
  ];

  const targetChoices = [
    ...currentTargets.filter(choice => !watchesForThread.some(watch => watchTargetKey(watch) === choice.id && watch.status === 'finished' && watch.review)),
    ...activeWatches.flatMap(watch =>
      watch.observerThreadId === activeThreadId && watch.status === 'active' && !currentTargets.some(choice => choice.id === watchTargetKey(watch))
        ? [{ id: watchTargetKey(watch), label: watch.targetLabel, completed: false, canRework: Boolean(watch.autoRework) }]
        : []
    )
  ];

  const target = targetChoices.find(choice => choice.id === watchTarget);
  const canCheckpoints = Boolean(target && !target.completed && !target.id.startsWith('run:'));

  const chooseWatchTarget = (id: string) => {
    const saved = watchesForThread.find(item => watchTargetKey(item) === id && item.status === 'active');
    setWatchTarget(id);
    setCheck(Boolean(saved?.intervalSeconds));
    setReview(saved?.review ?? true);
    setCheckpoints(saved?.checkpoints ?? false);
    setAutoRework(saved?.autoRework ?? false);
    setInstructions(saved?.instructions ?? '');
    setMinutes(String((saved?.intervalSeconds ?? 600) / 60));
  };

  const act = async (fn: () => Promise<unknown>) => {
    if (pending) return;
    setError('');
    setPending(true);
    try {
      await fn();
      await refreshView();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setPending(false);
    }
  };

  const handleTodoSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = todoDraft.trim();
    if (!cleaned || todoSubmitting) return;
    setTodoSubmitting(true);
    setError('');
    try {
      await onCreateTodo(cleaned);
      setTodoDraft('');
      setTimeout(() => todoInputRef.current?.focus(), 0);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTodoSubmitting(false);
    }
  };

  const activeTasks = tasks.filter(isActiveTask);
  const openTodos = todos.filter(t => t.status === 'open');
  const doneTodos = todos.filter(t => t.status === 'done');

  const relevantFlows =
    view?.flows.filter(flow => flow.targetThreadId === activeThreadId || flow.sourceThreadId === activeThreadId).slice(0, 6) ?? [];

  const flowStatusText: Record<WorkMateFlowRecord['status'], string> = {
    queued: L('已排队', 'Queued'),
    stopping: L('等待旧回合退出', 'Waiting'),
    delivered: L('已投递', 'Delivered'),
    slot_queued: L('等待成员槽位', 'Slot queued'),
    applied: L('已开始', 'Started'),
    failed: L('未完成', 'Failed')
  };

  const primaryWatch = activeWatches.find(w => w.nextCheckAt) ?? activeWatches[0] ?? null;
  const capsuleCountdown = primaryWatch?.nextCheckAt ? formatHudCountdown(primaryWatch.nextCheckAt, nowMs, L) : '';

  const renderCapsuleTrigger = () => {
    const pills: string[] = [];
    if (primaryWatch) {
      pills.push(capsuleCountdown || L(`唤醒 ${activeWatches.length}`, `Watch ${activeWatches.length}`));
    }
    if (activeTasks.length > 0) {
      pills.push(L(`任务 ${activeTasks.length}`, `Tasks ${activeTasks.length}`));
    }
    if (delegationStatus) {
      pills.push(L(`子任务 ${delegationStatus.active}`, `Subtasks ${delegationStatus.active}`));
    }
    if (openTodos.length > 0) {
      pills.push(L(`待办 ${openTodos.length}`, `Todos ${openTodos.length}`));
    }

    if (pills.length === 0) {
      return (
        <button
          type="button"
          className="hud-empty-trigger"
          onClick={() => {
            if (mode === 'wing') {
              onToggleCollapsed(false);
              setTimeout(() => todoInputRef.current?.focus(), 30);
            } else {
              onPopoverOpenChange(!popoverOpen);
              setTimeout(() => todoInputRef.current?.focus(), 40);
            }
          }}
        >
          <Plus size={12} />
          <span>{L('待办 / 状态', 'Todo / Status')}</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        className={`hud-capsule ${primaryWatch ? 'has-watch' : ''}`}
        aria-expanded={mode === 'capsule' ? popoverOpen : false}
        aria-label={L('展开会话状态看板', 'Expand session status board')}
        onClick={() => {
          if (mode === 'wing') {
            onToggleCollapsed(false);
          } else {
            onPopoverOpenChange(!popoverOpen);
          }
        }}
      >
        {primaryWatch && <span className="hud-live-dot" aria-hidden="true" />}
        <span className="hud-capsule-text tabular-nums">{pills.join(' · ')}</span>
      </button>
    );
  };

  const renderBoardContent = (variantClass: string) => (
    <section
      className={`hud-board ${variantClass}`}
      role="region"
      aria-label={L('会话状态', 'Session Status')}
    >
      {mode !== 'sheet' && (
        <header className="hud-board-head">
          <div className="hud-board-title">
            {activeWatches.length > 0 && <span className="hud-live-dot" aria-hidden="true" />}
            <strong>{L('会话状态', 'Session Status')}</strong>
          </div>
          <div className="hud-board-head-actions">
            {mode === 'wing' ? (
              <button
                type="button"
                className="hud-icon-btn"
                aria-label={L('收起会话状态', 'Collapse session status')}
                title={L('收起成胶囊', 'Collapse to capsule')}
                onClick={() => onToggleCollapsed(true)}
              >
                <ChevronUp size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="hud-icon-btn"
                aria-label={L('关闭会话状态', 'Close session status')}
                onClick={() => onPopoverOpenChange(false)}
              >
                <X size={14} />
              </button>
            )}
          </div>
        </header>
      )}

      {delegationStatus && (
        <div className="hud-section">
          <div className="hud-sec-head">
            <span className="hud-sec-title">{L('子任务', 'Subtasks')}</span>
            <button type="button" className="hud-text-btn" onClick={delegationStatus.onManage}>
              {L('管理子任务', 'Manage subtasks')}
            </button>
          </div>
          <div className="px-1 text-[11px] text-muted-foreground">
            {L(
              `${delegationStatus.active} 项进行中 · ${delegationStatus.total - delegationStatus.active}/${delegationStatus.total} 项已结束`,
              `${delegationStatus.active} active · ${delegationStatus.total - delegationStatus.active}/${delegationStatus.total} ended`
            )}
          </div>
        </div>
      )}

      {/* Section 1: Wake-ups (唤醒) */}
      <div className="hud-section">
        <div className="hud-sec-head">
          <span className="hud-sec-title">
            {L('唤醒', 'Wake-ups')}
            {activeWatches.length > 0 && <span className="hud-sec-count tabular-nums">{activeWatches.length}</span>}
          </span>
          <div className="hud-sec-actions">
            {owner && acceptsRemoteObserver(owner) && (
              <button
                type="button"
                className="hud-text-btn"
                onClick={() => {
                  setObserver((owner.config.remoteObserver as RemoteObserverConfig) ?? { sshHost: '', command: '/usr/local/bin/agy' });
                  setEditing(editing === 'remote' ? null : 'remote');
                }}
              >
                {L('远端', 'Remote')}
              </button>
            )}
            <button
              type="button"
              className="hud-text-btn"
              aria-label={L('安排唤醒', 'Schedule wake-up')}
              disabled={!targetChoices.length || conversation?.canWatch === false}
              onClick={() => {
                chooseWatchTarget(
                  targetChoices.find(choice => !activeWatches.some(watch => watchTargetKey(watch) === choice.id))?.id ??
                    targetChoices[0]?.id ??
                    ''
                );
                setEditing(editing === 'watch' ? null : 'watch');
              }}
            >
              <Plus size={11} />
              <span>{L('安排', 'Schedule')}</span>
            </button>
          </div>
        </div>

        {activeWatches.length > 0 && (
          <ul className="hud-watch-list" aria-label={L('已安排的唤醒', 'Scheduled wake-ups')}>
            {activeWatches.map(watch => {
              const title = watchDisplayTitle(watch, L);
              const contextLine = watch.targetLabel && !title.includes(watch.targetLabel) ? watch.targetLabel : '';
              const cadence = formatWatchInterval(watch.intervalSeconds, L);
              const countdown = watch.nextCheckAt ? formatHudCountdown(watch.nextCheckAt, nowMs, L) : '';
              return (
                <li key={watch.id} className="hud-watch-item">
                  <div className="hud-watch-main">
                    <div className="hud-watch-top">
                      <span className="hud-live-dot" aria-hidden="true" />
                      {watch.targetShortId && <code className="hud-short-id">{watch.targetShortId}</code>}
                      <span className="hud-watch-title" title={title}>{title}</span>
                    </div>
                    {contextLine && (
                      <div className="hud-watch-sub" title={contextLine}>
                        {contextLine}
                      </div>
                    )}
                    <div className="hud-watch-meta tabular-nums">
                      {cadence || L('事件监听', 'Event watch')}
                      {watch.nextCheckAt
                        ? ` · ${L('剩', 'in')} ${countdown} (${formatClock(watch.nextCheckAt)})`
                        : watch.targetScope === 'next_turn'
                          ? ` · ${L('等待下一轮', 'Awaiting next turn')}`
                          : ''}
                    </div>
                  </div>
                  <div className="hud-watch-actions">
                    <button
                      type="button"
                      className="hud-chip-btn"
                      disabled={pending}
                      title={L('立即检查一次', 'Check now')}
                      onClick={() =>
                        void act(async () => {
                          await workMateRequest(base + '/watch/check', 'POST', { id: watch.id });
                        })
                      }
                    >
                      <RefreshCw size={10} />
                      <span>{L('查一次', 'Check')}</span>
                    </button>
                    {watch.status === 'active' && conversation?.canWatch !== false && (
                      <button
                        type="button"
                        className="hud-mini-icon"
                        disabled={pending}
                        aria-label={L(`编辑 ${title}`, `Edit ${title}`)}
                        onClick={() => {
                          chooseWatchTarget(watchTargetKey(watch));
                          setEditing('watch');
                        }}
                      >
                        <Pencil size={11} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="hud-mini-icon is-danger"
                      disabled={pending}
                      aria-label={L(`取消唤醒 ${title}`, `Cancel wake-up ${title}`)}
                      onClick={() =>
                        void act(async () => {
                          await workMateRequest(base + '/watch', 'DELETE', { id: watch.id });
                          if (watchTarget === watchTargetKey(watch)) setEditing(null);
                        })
                      }
                    >
                      <X size={12} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {editing === 'remote' && (
          <form
            className="hud-inline-form"
            onSubmit={event => {
              event.preventDefault();
              void act(async () => {
                await workMateRequest(remoteObserverUrl, 'PUT', observer);
                setEditing(null);
              });
            }}
          >
            <label>
              <span>{L('SSH 主机别名', 'SSH host alias')}</span>
              <input
                className="dw-input"
                required
                value={observer.sshHost}
                onChange={event => setObserver({ ...observer, sshHost: event.target.value })}
              />
            </label>
            <label>
              <span>{L('远端命令路径', 'Remote executable')}</span>
              <input
                className="dw-input"
                required
                value={observer.command}
                onChange={event => setObserver({ ...observer, command: event.target.value })}
              />
            </label>
            <div className="hud-form-actions">
              <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending}>
                {L('保存', 'Save')}
              </button>
              <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setEditing(null)}>
                {L('取消', 'Cancel')}
              </button>
            </div>
          </form>
        )}

        {editing === 'watch' && (
          <form
            className="hud-inline-form"
            onSubmit={event => {
              event.preventDefault();
              if (!target) return;
              void act(async () => {
                await workMateRequest(base + '/watch', 'POST', {
                  observerThreadId: activeThreadId,
                  targetThreadId: watchTarget.startsWith('thread:') ? watchTarget.slice(7) : undefined,
                  targetMessageId: watchTarget.startsWith('message:') ? watchTarget.slice(8) : undefined,
                  targetRunId: watchTarget.startsWith('run:') ? watchTarget.slice(4) : undefined,
                  intervalSeconds: check && !target.completed ? Math.round(Number(minutes) * 60) : null,
                  review,
                  checkpoints: canCheckpoints && checkpoints,
                  autoRework: review && target.canRework && autoRework,
                  instructions
                });
                setEditing(null);
              });
            }}
          >
            <fieldset className="hud-radio-group">
              <legend>{L('检查目标', 'Watch target')}</legend>
              {targetChoices.map(choice => (
                <label key={choice.id}>
                  <input
                    type="radio"
                    name="hud-watch-target"
                    checked={choice.id === watchTarget}
                    onChange={() => chooseWatchTarget(choice.id)}
                  />
                  <span>{choice.label}</span>
                </label>
              ))}
            </fieldset>
            <label className="hud-check-row">
              <input
                type="checkbox"
                checked={check && !target?.completed}
                disabled={!target || target.completed}
                onChange={event => setCheck(event.target.checked)}
              />
              <span>{L('定时检查', 'Periodic check')}</span>
            </label>
            {check && !target?.completed && (
              <label className="hud-interval-row">
                <span>{L('间隔（分钟）', 'Every (min)')}</span>
                <input
                  className="dw-input"
                  type="number"
                  min="0.25"
                  max="1440"
                  step="any"
                  value={minutes}
                  onChange={event => setMinutes(event.target.value)}
                />
              </label>
            )}
            {canCheckpoints && (
              <label className="hud-check-row">
                <input
                  type="checkbox"
                  checked={checkpoints}
                  onChange={event => setCheckpoints(event.target.checked)}
                />
                <span>{L('开发节点检查', 'Checkpoint checks')}</span>
              </label>
            )}
            <label className="hud-check-row">
              <input type="checkbox" checked={review} onChange={event => setReview(event.target.checked)} />
              <span>{L('完工后自动验收', 'Review on completion')}</span>
            </label>
            {review && target?.canRework && (
              <label className="hud-check-row">
                <input
                  type="checkbox"
                  checked={autoRework}
                  onChange={event => setAutoRework(event.target.checked)}
                />
                <span>{L('允许自动返工（≤3轮）', 'Auto revisions (max 3)')}</span>
              </label>
            )}
            <textarea
              className="dw-input"
              rows={2}
              value={instructions}
              onChange={event => setInstructions(event.target.value)}
              placeholder={L('检查或验收要求', 'Inspection criteria')}
            />
            <div className="hud-form-actions">
              <button
                type="submit"
                className="dw-btn dw-btn-primary dw-btn-sm"
                disabled={pending || !target || (!review && !(canCheckpoints && checkpoints) && (!check || target.completed))}
              >
                {L('保存本次唤醒', 'Save wake-up')}
              </button>
              <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setEditing(null)}>
                {L('收起', 'Cancel')}
              </button>
            </div>
          </form>
        )}

        {relevantFlows.length > 0 && (
          <div className="hud-flows-wrap">
            <button
              type="button"
              className="hud-done-toggle"
              onClick={() => setFlowsOpen(v => !v)}
            >
              {flowsOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <span>{L(`协作投递 ${relevantFlows.length}`, `Deliveries ${relevantFlows.length}`)}</span>
            </button>
            {flowsOpen && (
              <ul className="hud-flow-list" aria-label={L('协作投递状态', 'Delivery status')}>
                {relevantFlows.map(flow => {
                  const sourceTag = flow.sourceShortId || flow.sourceTitle || L('主对话', 'Main');
                  const targetTag = flow.targetShortId || flow.targetTitle || L('Mate', 'Mate');
                  const peerThreadId = flow.sourceThreadId === activeThreadId ? flow.targetThreadId : flow.sourceThreadId;
                  return (
                    <li key={flow.id} className="hud-flow-item">
                      <button
                        type="button"
                        className="hud-flow-link"
                        onClick={() => {
                          if (mode === 'capsule') onPopoverOpenChange(false);
                          onSelectThread(peerThreadId);
                        }}
                        title={flow.preview || `${sourceTag} → ${targetTag}`}
                      >
                        {sourceTag} → {targetTag}
                      </button>
                      <span className={`hud-flow-status ${flow.completed ? 'is-done' : flow.status === 'failed' ? 'is-fail' : ''}`}>
                        {flow.completed ? L('已完成', 'Done') : flowStatusText[flow.status]}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Section 2: Tasks (任务) */}
      <div className="hud-section">
        <div className="hud-sec-head">
          <span className="hud-sec-title">
            {L('任务', 'Tasks')}
            {activeTasks.length > 0 && <span className="hud-sec-count tabular-nums">{activeTasks.length}</span>}
          </span>
          <button
            type="button"
            className="hud-text-btn"
            aria-label={L('指派任务', 'Assign Task')}
            onClick={() => {
              if (mode === 'capsule') onPopoverOpenChange(false);
              onAssignTask();
            }}
          >
            <Plus size={11} />
            <span>{L('指派', 'Assign')}</span>
          </button>
        </div>
        {activeTasks.length > 0 && (
          <ul className="hud-task-list" aria-label={L('进行中的任务', 'Active tasks')}>
            {activeTasks.map(task => {
              const total = task.steps?.length ?? 0;
              const done = task.steps?.filter(s => s.status === 'accepted').length ?? 0;
              const progress = total > 0 ? done / total : task.latestRun?.status === 'completed' ? 1 : 0.2;
              const leadName = members.find(m => m.id === task.leadMemberId)?.name || task.executionTitle || L('负责人', 'Lead');
              const stateText = taskStateLabel(task.latestRun?.status ?? task.status, L);
              return (
                <li key={task.id}>
                  <button
                    type="button"
                    className="hud-task-row"
                    onClick={() => {
                      if (mode === 'capsule') onPopoverOpenChange(false);
                      onOpenTask(task);
                    }}
                  >
                    <TaskProgressRing progress={progress} />
                    <span className="hud-task-info">
                      <span className="hud-task-title">{task.title}</span>
                      <span className="hud-task-meta tabular-nums">
                        {leadName} · {stateText}
                        {total > 0 ? ` ${done}/${total}` : ''}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Section 3: Todos (待办) — Single-page, NO tabs, NO 转任务, neutral 引用 */}
      <div className="hud-section">
        <div className="hud-sec-head">
          <span className="hud-sec-title">
            {L('待办', 'Todos')}
            {openTodos.length > 0 && <span className="hud-sec-count tabular-nums">{openTodos.length}</span>}
          </span>
        </div>

        <form className="hud-todo-form" onSubmit={e => void handleTodoSubmit(e)}>
          <Plus size={12} className="hud-todo-input-icon" aria-hidden="true" />
          <input
            ref={todoInputRef}
            type="text"
            className="hud-todo-input"
            value={todoDraft}
            maxLength={500}
            disabled={todoSubmitting}
            onChange={e => setTodoDraft(e.target.value)}
            placeholder={L('记一条待办或想法…', 'Jot a todo or idea…')}
            aria-label={L('新建待办', 'New todo')}
          />
        </form>

        {openTodos.length > 0 && (
          <ul className="hud-todo-list" aria-label={L('未完成待办', 'Open todos')}>
            {openTodos.map(todo => (
              <li key={todo.id} className="hud-todo-row">
                <button
                  type="button"
                  className="hud-todo-check"
                  aria-label={L(`完成待办 ${todo.title}`, `Complete ${todo.title}`)}
                  onClick={() => void onToggleTodo(todo)}
                />
                  <div className="hud-todo-body">
                    <span className="hud-todo-text">{todo.title}</span>
                    {(todo.sourceLabel || todo.sourceMessageId) && (
                      <button
                        type="button"
                        className="hud-todo-source"
                        onClick={() => {
                          if (mode === 'capsule') onPopoverOpenChange(false);
                          onJumpTodoSource(todo);
                        }}
                      >
                        <span>{todo.sourceLabel ? L(`来自 ${todo.sourceLabel}`, `From ${todo.sourceLabel}`) : L('来自对话', 'From chat')}</span>
                        <ArrowUpRight size={10} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <div className="hud-todo-actions">
                    <button
                      type="button"
                      className="hud-todo-quote"
                      onClick={() => {
                        if (mode === 'capsule') onPopoverOpenChange(false);
                        onQuoteTodo(todo);
                      }}
                    >
                      {L('引用', 'Quote')}
                    </button>
                  <button
                    type="button"
                    className="hud-todo-del"
                    aria-label={L(`删除待办 ${todo.title}`, `Delete ${todo.title}`)}
                    onClick={() => void onDeleteTodo(todo.id)}
                  >
                    <X size={12} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {doneTodos.length > 0 && (
          <div className="hud-done-wrap">
            <button
              type="button"
              className="hud-done-toggle"
              aria-expanded={doneExpanded}
              onClick={() => setDoneExpanded(v => !v)}
            >
              {doneExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <span className="tabular-nums">{L(`已完成 ${doneTodos.length}`, `Done ${doneTodos.length}`)}</span>
            </button>
            {doneExpanded && (
              <ul className="hud-todo-list is-done-list" aria-label={L('已完成待办', 'Completed todos')}>
                {doneTodos.map(todo => (
                  <li key={todo.id} className="hud-todo-row is-done">
                    <button
                      type="button"
                      className="hud-todo-check is-checked"
                      aria-label={L(`恢复待办 ${todo.title}`, `Reopen ${todo.title}`)}
                      onClick={() => void onToggleTodo(todo)}
                    >
                      <Check size={10} />
                    </button>
                    <div className="hud-todo-body">
                      <span className="hud-todo-text">{todo.title}</span>
                    </div>
                    <div className="hud-todo-actions">
                      <button
                        type="button"
                        className="hud-todo-del"
                        aria-label={L(`删除待办 ${todo.title}`, `Delete ${todo.title}`)}
                        onClick={() => void onDeleteTodo(todo.id)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {error && <p className="hud-error" role="alert">{error}</p>}
    </section>
  );

  if (mode === 'sheet') {
    return renderBoardContent('is-sheet');
  }

  if (mode === 'wing') {
    if (collapsed) {
      return <div className="hud-wing-wrap">{renderCapsuleTrigger()}</div>;
    }
    return <div className="hud-wing-wrap">{renderBoardContent('is-wing')}</div>;
  }

  return (
    <div ref={containerRef} className="hud-overlay-anchor">
      {renderCapsuleTrigger()}
      {popoverOpen && renderBoardContent('is-popover')}
    </div>
  );
}
