import { useState } from 'react';
import { ArrowUpRight, Clock, ListTodo, MoreHorizontal, Pause, Play, RefreshCw, Search, Square, Trash2, X } from 'lucide-react';
import { canRunTaskNow, outcomeStatus } from '../shared/task-progress.js';
import { formatCronHuman } from './lib/format.js';
import { useI18n, type Locale } from './lib/i18n.js';
import { MobileSheet } from './lib/mobile-sheet.js';
import type { SchedulesPageProps, TaskWithLatestRun } from './SchedulesPage.js';

type Filter = 'all' | 'scheduled' | 'once' | 'archive';
type Translate = ReturnType<typeof useI18n>['L'];

function scheduleTime(task: TaskWithLatestRun, locale: Locale, L: Translate): string {
  if (!task.cronExpr) {
    if (!task.intervalSeconds) return L('按计划执行', 'Scheduled');
    const minutes = task.intervalSeconds / 60;
    return Number.isInteger(minutes)
      ? L(`每 ${minutes} 分钟`, `Every ${minutes} min`)
      : L(`每 ${task.intervalSeconds} 秒`, `Every ${task.intervalSeconds} sec`);
  }
  const time = formatCronHuman(task.cronExpr, locale);
  if (time === task.cronExpr) return L('自定义时间', 'Custom schedule');
  if (!time.includes(':')) return time;
  const zone = task.timezone === 'Asia/Shanghai' ? L('北京时间', 'Beijing time') : task.timezone;
  return zone ? `${time} · ${zone}` : time;
}

function runStatus(task: TaskWithLatestRun, locale: Locale, L: Translate): { tone: string; text: string; date?: string } {
  const run = task.latestRun;
  if (!run) return {
    tone: 'neutral',
    text: task.kind === 'scheduled' ? L('尚未执行', 'No runs yet') : L('待启动', 'Pending')
  };
  if (task.slotQueued) return { tone: 'info', text: L('排队中', 'Queued') };
  switch (run.status) {
    case 'running':
      return { tone: 'info', text: outcomeStatus(run, locale) ?? L('正在执行', 'Running') };
    case 'waiting_user':
      return { tone: 'warning', text: outcomeStatus(run, locale) ?? L('等你确认', 'Needs your reply') };
    case 'waiting_node_online':
      return { tone: 'warning', text: L('等待执行设备上线', 'Waiting for device') };
    case 'paused':
      return { tone: 'neutral', text: L('本轮已暂停', 'Run paused') };
  }

  const scheduled = task.kind === 'scheduled';
  const slot = new Date(run.plannedSlotAt);
  const date = scheduled
    ? new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(Number.isNaN(slot.getTime()) ? new Date(run.createdAt) : slot)
    : undefined;
  const outcomes = {
    completed: { tone: 'success', text: scheduled ? L('上次已交付', 'Last run delivered') : L('已交付', 'Delivered') },
    failed: { tone: 'error', text: scheduled ? L('上次执行失败', 'Last run failed') : L('执行失败', 'Failed') },
    timed_out: { tone: 'error', text: scheduled ? L('上次执行超时', 'Last run timed out') : L('执行超时', 'Timed out') },
    canceled: { tone: 'neutral', text: scheduled ? L('上次已取消', 'Last run canceled') : L('已取消', 'Canceled') }
  };
  return { ...outcomes[run.status], date };
}

export function NativeSchedulesPage({
  tasks, members, threads, archived, mobileNavigation, onOpenTask, onOpenThread,
  onToggleSchedule, onRunTaskNow, onCancelRun, onDeleteTask, onRefresh
}: SchedulesPageProps & { archived: Set<string> }) {
  const { locale, L } = useI18n();
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState('');
  const tabLabels: Array<[Filter, string]> = [
    ['all', L('全部', 'All')],
    ['scheduled', L('定时', 'Scheduled')],
    ['once', L('单次', 'One-off')],
    ['archive', L('归档', 'Archived')]
  ];
  const search = query.trim().toLowerCase();
  const rows = tasks.filter(task => (
    (filter === 'archive' ? archived.has(task.id) : !archived.has(task.id) && (filter === 'all' || filter === task.kind)) &&
    (!search || task.title.toLowerCase().includes(search) ||
      members.some(member => member.id === task.leadMemberId && member.name.toLowerCase().includes(search)))
  ));
  const selected = tasks.find(task => task.id === selectedId);
  const latest = selected?.latestRun;
  const source = threads.find(thread => thread.id === (selected?.executionThreadId ?? selected?.sourceThreadId));

  const perform = async (action: () => Promise<void>) => {
    setUpdating(true);
    setActionError('');
    try {
      await action();
      setSelectedId(null);
      setConfirmDelete(false);
    } catch {
      setActionError(L('操作未完成，请重试。', 'Could not complete the action. Try again.'));
    } finally {
      setUpdating(false);
    }
  };

  return (
    <section className="phone-tasks" aria-labelledby="phone-tasks-title">
      <header className="phone-tasks-header">
        {mobileNavigation}
        <h1 id="phone-tasks-title">{L('任务', 'Tasks')}</h1>
        <button
          type="button"
          className="phone-task-icon"
          aria-label={L('刷新任务', 'Refresh tasks')}
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            try { await onRefresh(); } finally { setRefreshing(false); }
          }}
        >
          <RefreshCw size={17} className={refreshing ? 'animate-spin' : undefined} />
        </button>
      </header>

      <div className="phone-tasks-scroll">
        <div className="phone-tasks-body">
          <div className="phone-task-filters" role="group" aria-label={L('任务类型', 'Task type')}>
            {tabLabels.map(([value, name]) => (
              <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{name}</button>
            ))}
          </div>
          <label className="phone-task-search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={L('搜索任务或负责人', 'Search tasks or assignees')}
              aria-label={L('搜索任务或负责人', 'Search tasks or assignees')}
            />
            {query && (
              <button className="phone-task-icon" type="button" aria-label={L('清空搜索', 'Clear search')} onClick={() => setQuery('')}>
                <X size={15} />
              </button>
            )}
          </label>

          {rows.length ? (
            <ul className="phone-task-list">
              {rows.map(task => {
                const lead = members.find(member => member.id === task.leadMemberId);
                const status = runStatus(task, locale, L);
                return (
                  <li key={task.id} className="phone-task-row">
                    <button className="phone-task-summary" type="button" onClick={() => onOpenTask(task.id)}>
                      <strong>{task.title}</strong>
                      <span className="phone-task-meta">
                        {task.kind === 'scheduled'
                          ? <span><Clock size={12.5} aria-hidden="true" />{scheduleTime(task, locale, L)}</span>
                          : <span>{L('单次任务', 'One-off')}</span>}
                        {lead && <span>{lead.name}</span>}
                      </span>
                      <span className="phone-task-result">
                        <span className="phone-task-status" data-tone={status.tone}>{status.text}</span>
                        {status.date && <span>{status.date}</span>}
                        {task.kind === 'scheduled' && !task.scheduleEnabled && (
                          <span>{L('定时已暂停', 'Schedule paused')}</span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="phone-task-icon phone-task-more"
                      aria-haspopup="dialog"
                      aria-label={L(`${task.title}的更多操作`, `More actions for ${task.title}`)}
                      onClick={() => {
                        setSelectedId(task.id);
                        setConfirmDelete(false);
                        setActionError('');
                      }}
                    >
                      <MoreHorizontal size={20} />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="phone-task-empty" role="status">
              <ListTodo size={26} aria-hidden="true" />
              <strong>{search
                ? L('没找到匹配的任务', 'No matching tasks')
                : filter === 'archive' ? L('暂无归档任务', 'No archived tasks') : L('暂无任务', 'No tasks')}</strong>
            </div>
          )}
        </div>
      </div>

      <MobileSheet
        open={Boolean(selected)}
        onOpenChange={nextOpen => {
          if (!nextOpen && !updating) {
            setSelectedId(null);
            setConfirmDelete(false);
            setActionError('');
          }
        }}
        title={selected?.title || L('任务操作', 'Task actions')}
        closeLabel={L('关闭操作菜单', 'Close actions')}
        dismissible={!updating}
      >
        {selected && (
          <div className="space-y-2">
            {confirmDelete && onDeleteTask ? (
              <div className="space-y-3">
                <p className="m-0 px-1 text-[13.5px] leading-relaxed text-muted-foreground">
                  {L('删除后无法恢复。', 'This task cannot be restored after deletion.')}
                </p>
                <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => setConfirmDelete(false)}
                    className="flex min-h-12 w-full items-center justify-center px-4 text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                  >
                    {L('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => void perform(() => onDeleteTask(selected.id))}
                    className="flex min-h-12 w-full items-center justify-center gap-2 px-4 text-[15px] font-semibold text-destructive-foreground transition-colors hover:bg-destructive/8 active:bg-destructive/10 disabled:opacity-50"
                  >
                    <Trash2 size={17} />
                    <span>{L('确认删除任务', 'Delete task')}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
                {latest?.status === 'running' && onCancelRun && (
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => void perform(() => onCancelRun(latest.id))}
                    className="flex min-h-12 w-full items-center gap-3 px-4 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                  >
                    <Square size={17} className="text-muted-foreground" />
                    <span>{L('停止本轮执行', 'Stop this run')}</span>
                  </button>
                )}
                {canRunTaskNow(selected, latest ?? null) && (
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => void perform(() => onRunTaskNow(selected.id, selected.kind === 'once' ? latest?.id : undefined))}
                    className="flex min-h-12 w-full items-center gap-3 px-4 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                  >
                    <Play size={17} className="text-muted-foreground" />
                    <span>{selected.kind === 'once' && latest ? L('重新执行', 'Run again') : L('立即执行', 'Run now')}</span>
                  </button>
                )}
                {selected.kind === 'scheduled' && (
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => void perform(() => onToggleSchedule(selected.id, !selected.scheduleEnabled))}
                    className="flex min-h-12 w-full items-center gap-3 px-4 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                  >
                    {selected.scheduleEnabled
                      ? <Pause size={17} className="text-muted-foreground" />
                      : <Clock size={17} className="text-muted-foreground" />}
                    <span>{selected.scheduleEnabled ? L('暂停定时', 'Pause schedule') : L('恢复定时', 'Resume schedule')}</span>
                  </button>
                )}
                {source && (
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => {
                      setSelectedId(null);
                      onOpenThread(source.id);
                    }}
                    className="flex min-h-12 w-full items-center gap-3 px-4 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                  >
                    <ArrowUpRight size={17} className="text-muted-foreground" />
                    <span>{L('打开执行会话', 'Open conversation')}</span>
                  </button>
                )}
                {onDeleteTask && (
                  <button
                    type="button"
                    disabled={updating}
                    onClick={() => setConfirmDelete(true)}
                    className="flex min-h-12 w-full items-center gap-3 px-4 text-left text-[15px] font-medium text-destructive-foreground transition-colors hover:bg-destructive/8 active:bg-destructive/10 disabled:opacity-50"
                  >
                    <Trash2 size={17} />
                    <span>{L('删除任务', 'Delete task')}</span>
                  </button>
                )}
              </div>
            )}
            {actionError && <p className="m-0 px-1 text-[13px] text-destructive-foreground" role="alert">{actionError}</p>}
          </div>
        )}
      </MobileSheet>
    </section>
  );
}
