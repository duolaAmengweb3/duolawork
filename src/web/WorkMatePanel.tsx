import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock, Maximize2, Minimize2, Plus, X } from 'lucide-react';
import { acceptsRemoteObserver, type RemoteObserverConfig } from '../shared/types.js';
import type { ArtifactRecord, MemberRecord, StepReviewRecord, StepSubmissionRecord, TaskRecord, TaskRunRecord, TaskStepRecord, ThreadMessageRecord, WorkMateFlowMode, WorkMateFlowRecord, WorkMateRecord, WorkMateWatchRecord } from '../shared/types.js';
import { MarkdownView } from './markdown.js';
import { WorkMateForward } from './WorkMateForward.js';
import { WorkMateConflicts, type WorkMateConflict } from './WorkMateConflicts.js';
import { useI18n } from './lib/i18n.js';

type WorkMateView = {
  mates: WorkMateRecord[];
  flows: WorkMateFlowRecord[];
  watches: WorkMateWatchRecord[];
  conflicts?: WorkMateConflict[];
  execution: ThreadMessageRecord | null;
  canReworkMain: boolean;
  tasks: Array<TaskRecord & { mateThreadId: string | null; latestRun: TaskRunRecord | null; canRework: boolean; slotQueued?: boolean }>;
};

const targetKey = (watch: WorkMateWatchRecord) => watch.targetRunId ? 'run:' + watch.targetRunId : 'message:' + watch.targetMessageId;

export async function workMateRequest<T>(url: string, method = 'GET', body?: unknown, respondAsync = false): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json', ...(respondAsync ? { Prefer: 'respond-async' } : {}) }, body: JSON.stringify(body) } : {})
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || result.error || 'WorkMate 请求失败');
  return result as T;
}

type TaskSelection = { id: string; runId?: string };

export function WorkMatePanel({ mainThreadId, members, full, toggleFull, close, selectedId, onSelectMate, selection, onSelectTask, onOpenFullTask }:
  { mainThreadId: string; members: MemberRecord[]; full: boolean; toggleFull: () => void; close: () => void;
    selectedId: string; onSelectMate: (id: string) => void;
    selection: TaskSelection | null; onSelectTask: (task: TaskSelection | null) => void;
    onOpenFullTask: (taskId: string, runId?: string) => void }) {
  const { L } = useI18n();
  const path = '/api/v2/threads/';
  const base = path + encodeURIComponent(mainThreadId) + '/workmates';
  const [view, setView] = useState<WorkMateView | null>(null);
  const [messages, setMessages] = useState<ThreadMessageRecord[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState<'new' | 'watch' | 'remote' | null>(null);
  const [title, setTitle] = useState('');
  const [observer, setObserver] = useState<RemoteObserverConfig>({ sshHost: '', command: '/usr/local/bin/agy' });
  const [ownerId, setOwnerId] = useState('');
  const [check, setCheck] = useState(false);
  const [review, setReview] = useState(true);
  const [autoRework, setAutoRework] = useState(false);
  const [minutes, setMinutes] = useState('10');
  const [instructions, setInstructions] = useState('');
  const [watchTarget, setWatchTarget] = useState('');
  const [clarifications, setClarifications] = useState<Record<string, string[]>>({});
  const mate = view?.mates.find(item => item.thread.id === selectedId) ?? view?.mates[0];
  const mateId = mate?.thread.id ?? '';
  const owner = members.find(member => member.id === mate?.thread.activeOwnerMemberId);
  const remoteObserverUrl = owner ? '/api/v2/members/' + encodeURIComponent(owner.id) + '/remote-observer' : '';
  const mateTasks = view?.tasks.filter(item => item.mateThreadId === mateId) ?? [];
  const selectedTask = mateTasks.find(task => task.id === selection?.id);
  const draft = drafts[mateId] || '';
  const mateWatches = view?.watches.filter(item => item.mateThreadId === mateId) ?? [];
  const activeWatches = mateWatches.filter(item => item.status === 'active' || item.autoRework);
  const task = view?.execution;
  const currentTargets = [
    ...(task && ['running', 'queued', 'completed'].includes(task.turnStatus) ? [{ id: 'message:' + task.id,
      label: L('主会话当前回合', 'Main conversation turn'), completed: task.turnStatus === 'completed', canRework: Boolean(view?.canReworkMain) }] : []),
    ...(view?.tasks ?? []).flatMap(item => item.sourceThreadId !== mateId && item.latestRun &&
      ['running', 'waiting_user', 'waiting_node_online', 'paused', 'completed'].includes(item.latestRun.status)
      ? [{ id: 'run:' + item.latestRun.id, label: item.title, completed: item.latestRun.status === 'completed', canRework: item.canRework }] : [])
  ];
  const targetChoices = [
    ...currentTargets.filter(choice => !mateWatches.some(watch => targetKey(watch) === choice.id && watch.status === 'finished' && watch.review)),
    ...activeWatches.flatMap(watch => watch.status === 'active' && !currentTargets.some(choice => choice.id === targetKey(watch))
      ? [{ id: targetKey(watch), label: watch.targetLabel, completed: false, canRework: Boolean(view?.canReworkMain) }] : [])
  ];
  const target = targetChoices.find(choice => choice.id === watchTarget);
  const lastReply = messages.findLast(message => message.authorKind === 'agent' && message.turnStatus === 'completed');
  const active = messages.findLast(message => message.turnStatus === 'running' || message.turnStatus === 'queued');
  const listRef = useRef<HTMLDivElement>(null);
  const viewRequest = useRef(0);
  const messagesRequest = useRef(0);
  const flowRequest = useRef<{ key: string; id: string } | null>(null);

  const refreshView = useCallback(async () => {
    const requestId = ++viewRequest.current;
    try {
      const next = await workMateRequest<WorkMateView>(base);
      if (requestId === viewRequest.current) setView(next);
    } catch (reason) {
      if (requestId === viewRequest.current) setError((reason as Error).message);
    }
  }, [base]);

  const refreshMessages = useCallback(async () => {
    if (!mateId) return;
    const requestId = ++messagesRequest.current;
    try {
      const next = await workMateRequest<{ messages: ThreadMessageRecord[] }>(path + encodeURIComponent(mateId));
      if (requestId === messagesRequest.current) setMessages(next.messages);
    } catch (reason) {
      if (requestId === messagesRequest.current) setError((reason as Error).message);
    }
  }, [mateId]);

  useEffect(() => {
    void refreshView();
    return () => { viewRequest.current += 1; };
  }, [refreshView]);

  useEffect(() => {
    setMessages([]);
    setEditing(null);
    void refreshMessages();
    return () => { messagesRequest.current += 1; };
  }, [refreshMessages]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh(event: Event) {
      const data = (event as CustomEvent<{ threadId?: string; type: string }>).detail;
      if (data.threadId && data.threadId !== mainThreadId && data.threadId !== mateId && !data.type.startsWith('task.')) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshView();
        void refreshMessages();
      }, 170);
    }
    window.addEventListener('duolawork:mate', refresh);
    const reconcile = setInterval(() => { void refreshView(); void refreshMessages(); }, 9000);
    return () => {
      clearTimeout(timer);
      clearInterval(reconcile);
      window.removeEventListener('duolawork:mate', refresh);
    };
  }, [mainThreadId, mateId, refreshMessages, refreshView]);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [mateId, messages.length]);

  async function act(action: () => Promise<unknown>) {
    if (pending) return;
    setError('');
    setPending(true);
    try {
      await action();
      await refreshView();
      await refreshMessages();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setPending(false);
    }
  }

  function post(source: string, targetThreadId: string, body: string, mode: WorkMateFlowMode) {
    const key = JSON.stringify([source, targetThreadId, body, mode]);
    if (flowRequest.current?.key !== key) flowRequest.current = { key, id: crypto.randomUUID() };
    return workMateRequest(path + encodeURIComponent(source) + '/workmates/flow', 'POST', {
      targetThreadId, body, mode, eventId: flowRequest.current.id
    }).then(result => { flowRequest.current = null; return result; });
  }

  const setDraft = (value: string) => setDrafts(previous => ({ ...previous, [mateId]: value }));
  function chat(event: FormEvent) {
    event.preventDefault();
    if (!mateId || !draft.trim()) return;
    void act(async () => {
      await workMateRequest(path + encodeURIComponent(mateId) + '/workmates/flow', 'POST', {
        body: draft.trim(), eventId: crypto.randomUUID(), targetThreadId: mateId, mateInput: true
      });
      setDraft('');
    });
  }

  function chooseWatchTarget(id: string) {
    const saved = mateWatches.find(item => targetKey(item) === id && item.status === 'active');
    setWatchTarget(id);
    setCheck(Boolean(saved?.intervalSeconds));
    setReview(saved?.review ?? true);
    setAutoRework(saved?.autoRework ?? false);
    setInstructions(saved?.instructions ?? '');
    setMinutes(String((saved?.intervalSeconds ?? 600) / 60));
  }

  const flowStatus: Record<WorkMateFlowRecord['status'], string> = {
    queued: L('已排队', 'Queued'), stopping: L('等待旧回合退出', 'Waiting for previous turn'),
    delivered: L('已投递', 'Delivered'), slot_queued: L('等待成员槽位', 'Waiting for an agent slot'),
    applied: L('已开始执行', 'Started'), failed: L('未完成', 'Unfinished')
  };
  const relevantFlows = view?.flows.filter(flow => flow.targetThreadId === mateId || flow.sourceThreadId === mateId).slice(0, 5) ?? [];

  return <aside className="workmate-panel" aria-label="WorkMate">
    <div className="workmate-head">
      <strong>WorkMate</strong>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setEditing(editing === 'new' ? null : 'new')}>
        <Plus size={14} />{L('新建', 'New')}
      </button>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-icon" onClick={toggleFull} aria-label={full ? L('并排显示', 'Split view') : L('全宽显示', 'Full width')}>
        {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-icon" onClick={close} aria-label={L('关闭 WorkMate', 'Close WorkMate')}><X size={15} /></button>
    </div>

    {editing === 'new' && <form className="workmate-form" onSubmit={event => {
      event.preventDefault();
      void act(async () => {
        const created = await workMateRequest<WorkMateRecord>(base, 'POST', { title, memberId: ownerId || undefined });
        onSelectMate(created.thread.id);
        setTitle('');
        setEditing(null);
      });
    }}>
      <input className="dw-input" required maxLength={100} value={title} onChange={event => setTitle(event.target.value)} aria-label={L('Mate 名称', 'Mate name')} placeholder={L('Mate 名称', 'Mate name')} />
      <fieldset className="workmate-options"><legend>{L('承接成员', 'Agent')}</legend>
        {[{ id: '', name: L('使用主会话成员', 'Use the main agent') }, ...members].map(member =>
          <label key={member.id}><input type="radio" name="mate-agent" checked={ownerId === member.id} onChange={() => setOwnerId(member.id)} /> {member.name}</label>)}
      </fieldset>
      <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending}>{L('创建 Mate', 'Create Mate')}</button>
    </form>}

    <nav className="workmate-tabs" aria-label={L('切换 Mate', 'Choose Mate')}>
      {view?.mates.map(item => <button key={item.thread.id} type="button" className="dw-btn dw-btn-sm" aria-pressed={mateId === item.thread.id}
        onClick={() => { onSelectMate(item.thread.id); setEditing(null); setError(''); }}>{item.isDefault ? L('主 Mate', 'Main Mate') : item.thread.title}</button>)}
    </nav>

    {mate && <div className="workmate-actions">
      <span>{owner?.name}</span>
      {owner && acceptsRemoteObserver(owner) && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => {
        setObserver(owner.config.remoteObserver as RemoteObserverConfig ?? { sshHost: '', command: '/usr/local/bin/agy' });
        setEditing(editing === 'remote' ? null : 'remote');
      }}>{L('远端唤醒设置', 'Remote wake-up settings')}</button>}
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => {
        chooseWatchTarget(targetChoices.find(choice => !activeWatches.some(watch => targetKey(watch) === choice.id))?.id ?? targetChoices[0]?.id ?? '');
        setEditing(editing === 'watch' ? null : 'watch');
      }} disabled={!targetChoices.length || mate.canObserve === false}>
        <Clock size={14} />{L('安排唤醒', 'Schedule wake-up')}
      </button>
    </div>}
    {editing === 'remote' && <form className="workmate-form" onSubmit={event => {
      event.preventDefault();
      void act(async () => { await workMateRequest(remoteObserverUrl, 'PUT', observer); setEditing(null); });
    }}>
      <label>{L('SSH 主机别名', 'SSH host alias')}<input className="dw-input" required value={observer.sshHost}
        onChange={event => setObserver({ ...observer, sshHost: event.target.value })} /></label>
      <label>{L('远端运行端路径', 'Remote executable path')}<input className="dw-input" required value={observer.command}
        onChange={event => setObserver({ ...observer, command: event.target.value })} /></label>
      <div className="workmate-tabs">
        <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending}>{L('保存远端设置', 'Save remote settings')}</button>
        {mate?.canObserve && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={pending}
          onClick={() => void act(async () => { await workMateRequest(remoteObserverUrl, 'PUT', { enabled: false }); setEditing(null); })}>
          {L('移除远端设置', 'Remove remote settings')}</button>}
      </div>
    </form>}
    {mate?.canObserve === false && <p className="workmate-watch-status">{L('当前成员暂不支持只读唤醒。可新建 Mate 并选择支持的成员。', 'This agent cannot run read-only wake-ups. Choose a supported agent in a new Mate.')}</p>}
    {activeWatches.length > 0 && <ul className="workmate-flows workmate-watch-list" aria-label={L('已安排的唤醒', 'Scheduled wake-ups')}>
      {activeWatches.map(watch => <li key={watch.id}>
        <div>
          <strong>{watch.targetLabel || L('主会话回合', 'Main conversation turn')}</strong>
          <small>{[watch.nextCheckAt ? L('下次检查 ', 'Next check ') + new Date(watch.nextCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
            watch.review ? L('完工验收', 'Completion review') : '', watch.autoRework ? L('已授权返工', 'Revisions allowed') : ''].filter(Boolean).join(' · ')}</small>
        </div>
        {watch.status === 'active' && mate?.canObserve !== false && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={pending}
          onClick={() => { chooseWatchTarget(targetKey(watch)); setEditing('watch'); }}>{L('编辑', 'Edit')}</button>}
        <button className="dw-btn dw-btn-ghost dw-btn-sm" type="button" disabled={pending}
          onClick={() => void act(async () => {
            await workMateRequest(base + '/watch', 'DELETE', { id: watch.id });
            if (watchTarget === targetKey(watch)) setEditing(null);
          })}>{watch.status === 'active' ? L('取消唤醒', 'Cancel wake-up') : L('停止返工', 'Stop revisions')}</button>
      </li>)}
    </ul>}

    {editing === 'watch' && <form className="workmate-form" onSubmit={event => {
      event.preventDefault();
      if (!target) return;
      void act(async () => {
        await workMateRequest(base + '/watch', 'POST', {
          mateThreadId: mateId, targetMessageId: watchTarget.startsWith('message:') ? watchTarget.slice(8) : undefined,
          targetRunId: watchTarget.startsWith('run:') ? watchTarget.slice(4) : undefined,
          intervalSeconds: check && !target.completed ? Math.round(Number(minutes) * 60) : null, review,
          autoRework: review && target.canRework && autoRework, instructions
        });
        setEditing(null);
      });
    }}>
      <fieldset className="workmate-options"><legend>{L('检查哪次执行', 'Execution to watch')}</legend>
        {targetChoices.map(choice => <label key={choice.id}><input type="radio" name="mate-watch-target" checked={choice.id === watchTarget}
          onChange={() => chooseWatchTarget(choice.id)} /> {choice.label}</label>)}
      </fieldset>
      <label><input type="checkbox" checked={check && !target?.completed} disabled={!target || target.completed} onChange={event => setCheck(event.target.checked)} /> {L('定时检查', 'Periodic check')}</label>
      {check && !target?.completed && <label>{L('间隔（分钟）', 'Interval in minutes')} <input className="dw-input" type="number" min="0.25" max="1440" step="any" value={minutes} onChange={event => setMinutes(event.target.value)} /></label>}
      <label><input type="checkbox" checked={review} onChange={event => setReview(event.target.checked)} /> {L('完工后自动验收', 'Review on completion')}</label>
      {review && target?.canRework && <label><input type="checkbox" checked={autoRework} onChange={event => setAutoRework(event.target.checked)} />
        {L('允许自动返工（最多 3 轮）', 'Allow automatic revisions (up to 3 rounds)')}</label>}
      <textarea className="dw-input" value={instructions} onChange={event => setInstructions(event.target.value)} placeholder={L('检查或验收要求', 'Check or review criteria')} rows={2} />
      <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending || !target || (!review && (!check || target.completed))}>{L('保存本次唤醒', 'Save for this run')}</button>
    </form>}

    {error && <p className="workmate-error" role="alert">{error}</p>}
    <WorkMateConflicts key={mainThreadId} threadId={mainThreadId} conflicts={view?.conflicts ?? []} />
    {relevantFlows.length > 0 && <ul className="workmate-flows" aria-label={L('协作投递状态', 'Delivery status')}>
      {relevantFlows.map(flow => <li key={flow.id}>
        <span>{flow.kind === 'review' ? L('完工验收', 'Review') : flow.kind === 'check' ? L('定时检查', 'Check')
          : flow.kind === 'rework' ? L('返工', 'Revision') : L('协作转发', 'Handoff')}</span>
        <span title={flow.error ?? undefined}>{flow.completed ? L('已完成', 'Completed') : flowStatus[flow.status]}{flow.error ? ' · ' + flow.error : ''}</span>
      </li>)}
    </ul>}
    {mateTasks.length > 0 && <div className="workmate-tasks">
      {mateTasks.map(item =>
        <button key={item.id} type="button" className="dw-btn dw-btn-outline dw-btn-sm" aria-pressed={selectedTask?.id === item.id}
          onClick={() => onSelectTask(selectedTask?.id === item.id ? null : { id: item.id })}>
          {item.title}<small>{item.slotQueued ? L('等待成员槽位', 'Waiting for an agent slot') : item.latestRun?.status ?? item.status}</small>
        </button>)}
    </div>}

    {selectedTask ? <WorkMateTaskCard key={selectedTask.id + ':' + (selection?.runId ?? '')} task={selectedTask} members={members}
      initialRunId={selection?.runId} refreshKey={selectedTask.latestRun?.updatedAt || selectedTask.updatedAt}
      close={() => onSelectTask(null)} openFull={onOpenFullTask} /> : <div className="workmate-messages" ref={listRef} role="log" aria-live="polite">
      {messages.map(message => <article key={message.id} className={message.authorKind === 'user' ? 'workmate-user' : ''}>
        <small>{message.authorKind === 'user' ? L('你', 'You') : message.authorKind === 'task_receipt' ? L('任务交付', 'Task delivery') : members.find(member => member.id === message.authorId)?.name || 'Mate'}</small>
        {message.body && <MarkdownView text={message.body.replace(/<duolawork_verdict>[\s\S]*?<\/duolawork_verdict>/gi, '').trim()} />}
        <WorkMateForward message={message} targets={[
          { id: mainThreadId, title: L('主会话', 'Main conversation') },
          ...(view?.mates ?? []).map(item => ({ id: item.thread.id, title: item.isDefault ? L('主 Mate', 'Main Mate') : item.thread.title }))
        ]} />
        {message.turnStatus === 'running' && <small>{message.activity?.phase === 'queued' ? L('等待成员槽位', 'Waiting for an agent slot') : L('执行中…', 'Working…')}</small>}
        {message.clarificationCard && !message.clarificationCard.answered && <form className="workmate-form" onSubmit={event => {
          event.preventDefault();
          const questions = message.clarificationCard!.questions;
          const values = questions.map(question => (clarifications[message.id + question.id] ?? question.options.slice(0, 1)).join('、'));
          void act(() => workMateRequest(path + encodeURIComponent(mateId) + '/messages', 'POST', {
            idempotencyKey: 'mate-confirm:' + message.id,
            body: L('请按以下确认项立项。', 'Start the task with these confirmed selections.') + '\n' +
              questions.map((question, index) => question.question + ' ' + values[index]).join('\n'),
            clarifyReply: { messageId: message.id, summary: values.join(' · ').slice(0, 140) }
          }, true));
        }}>
          {message.clarificationCard.questions.map(question => <fieldset className="workmate-options" key={question.id}>
            <legend>{question.question}</legend>
            {question.options.map(option => {
              const key = message.id + question.id;
              const picked = clarifications[key] ?? question.options.slice(0, 1);
              return <label key={option}><input type={question.multiSelect ? 'checkbox' : 'radio'} name={key}
                checked={picked.includes(option)} onChange={() => {
                  const selected = question.multiSelect ? (picked.includes(option) ? picked.filter(value => value !== option) : [...picked, option]) : [option];
                  setClarifications(previous => ({ ...previous, [key]: selected.length ? selected : [option] }));
                }} /> {option}</label>;
            })}
          </fieldset>)}
          <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending || Boolean(active)}>{L('确认任务要求', 'Confirm task requirements')}</button>
        </form>}
      </article>)}
    </div>}
    {mate && !selectedTask && <form className="workmate-composer" onSubmit={chat}>
      <textarea className="dw-input" value={draft} onChange={event => setDraft(event.target.value)} placeholder={L('给这个 Mate 发消息…', 'Message this Mate…')} aria-label={L('Mate 消息', 'Message to Mate')} rows={2} />
      <div>
        <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending || !draft.trim()}>{active ? L('排队发送', 'Queue message') : L('发送', 'Send')}</button>
        <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={pending || (!draft.trim() && !task?.body)}
          onClick={() => void act(async () => { await post(mainThreadId, mateId, draft.trim() || task!.body, 'queue'); setDraft(''); })}>
          <ArrowDownLeft size={13} />{L('从主会话转给 Mate', 'Pass from main to Mate')}
        </button>
        <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={pending || (!draft.trim() && !lastReply?.body)}
          onClick={() => void act(async () => { await post(mateId, mainThreadId, draft.trim() || lastReply!.body, 'queue'); setDraft(''); })}>
          <ArrowUpRight size={13} />{L('发回主会话', 'Send to main')}
        </button>
        {task?.turnStatus === 'running' && draft.trim() && <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={pending}
          onClick={() => void act(async () => { await post(mateId, mainThreadId, draft.trim(), 'interrupt_and_steer'); setDraft(''); })}>
          {L('停止并转向', 'Stop and steer')}
        </button>}
      </div>
    </form>}
  </aside>;
}

type MateTaskDetail = {
  runs: TaskRunRecord[];
  activeRun: TaskRunRecord | null;
  steps: Array<TaskStepRecord & { submissions: StepSubmissionRecord[]; reviews: StepReviewRecord[] }>;
  artifact: ArtifactRecord | null;
};

function WorkMateTaskCard({ task, members, refreshKey, close, initialRunId, openFull }: {
  task: TaskRecord; members: MemberRecord[]; refreshKey: string; close: () => void;
  initialRunId?: string; openFull: (id: string, runId?: string) => void;
}) {
  const { L } = useI18n();
  const [detail, setDetail] = useState<MateTaskDetail | null>(null);
  const [runId, setRunId] = useState(initialRunId ?? '');
  const [stepId, setStepId] = useState('');
  const [note, setNote] = useState('');
  const [assignee, setAssignee] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const path = '/api/v2/tasks/' + encodeURIComponent(task.id);
  useEffect(() => {
    let current = true;
    void workMateRequest<MateTaskDetail>(path + (runId ? '?runId=' + encodeURIComponent(runId) : ''))
      .then(result => { if (current) setDetail(result); })
      .catch(error => { if (current) setStatus((error as Error).message); });
    return () => { current = false; };
  }, [path, runId, refreshKey, revision]);
  const run = detail?.activeRun;
  const actionable = detail?.steps.filter(step => ['pending', 'running', 'changes_requested', 'blocked'].includes(step.status)) ?? [];
  const step = actionable.find(item => item.id === stepId) ?? actionable[0];
  const manual = run?.progress?.find(item => item.confirmation === 'manual');
  const done = detail?.steps.filter(item => item.status === 'accepted').length ?? 0;
  const stateLabel = (state: string) => ({
    pending: L('待执行', 'Pending'), running: L('执行中', 'In progress'), blocked: L('待确认', 'Needs confirmation'),
    submitted: L('待复核', 'Submitted'), changes_requested: L('返工', 'Changes requested'), accepted: L('已验收', 'Accepted'),
    completed: L('已完成', 'Completed'), failed: L('失败', 'Failed'), canceled: L('已取消', 'Canceled')
  }[state] ?? state);
  const submit = async (url: string, values: unknown, success: string, method = 'POST') => {
    if (busy) return;
    setBusy(true);
    setStatus('');
    try {
      await workMateRequest(url, method, values);
      setStatus(success);
      setNote('');
      setAssignee('');
      setRevision(value => value + 1);
      if (method === 'DELETE') close();
    } catch (error) {
      setStatus((error as Error).message);
    } finally { setBusy(false); }
  };
  return <section className="workmate-task-detail" aria-label={task.title}>
    <header className="workmate-head"><strong>{task.title}</strong>
      {run && ['running', 'waiting_user', 'waiting_node_online', 'paused'].includes(run.status) &&
        <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy}
          onClick={() => void submit('/api/v2/runs/' + run.id + '/cancel', undefined, L('已取消', 'Canceled'))}>{L('停止执行', 'Stop run')}</button>}
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={busy} onClick={() => {
        if (confirmDelete) void submit(path, undefined, L('已删除任务', 'Task deleted'), 'DELETE');
        else setConfirmDelete(true);
      }}>{confirmDelete ? L('确认删除？', 'Confirm deletion?') : L('删除任务', 'Delete task')}</button>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => openFull(task.id, run?.id)}>{L('全屏查看任务', 'Open full task view')}</button>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={close}>{L('返回 Mate 对话', 'Back to Mate conversation')}</button>
    </header>
    <div className="workmate-messages">
      <p>{run?.spec?.goal ?? task.spec.goal}</p>
      {run && <p className="delivery-badge">{stateLabel(run.status)}</p>}
      {detail && detail.runs.length > 1 && <div className="workmate-tabs">
        {detail.runs.map(item => <button key={item.id} type="button" className="dw-btn dw-btn-sm" aria-pressed={run?.id === item.id}
          onClick={() => { setRunId(item.id); setStepId(''); setNote(''); setAssignee(''); }}>#{item.runNumber} {stateLabel(item.status)}</button>)}
      </div>}
      {detail?.steps.length ? <progress aria-label={L('任务完成进度', 'Task progress')} max={detail.steps.length} value={done} /> : null}
      {detail?.steps.length ? <ol className="workmate-steps">
        {detail.steps.map(item => <li key={item.id}>
          <strong>{item.title}</strong><small>{members.find(member => member.id === item.assigneeMemberId)?.name} · {stateLabel(item.status)}</small>
          {item.submissions.at(-1)?.summary && <p>{item.submissions.at(-1)?.summary}</p>}
          {item.reviews.at(-1)?.comments && <p>{item.reviews.at(-1)?.comments}</p>}
        </li>)}
      </ol> : null}
      {run?.waitingQuestion && <p>{run.waitingQuestion}</p>}
      {manual && run && <div className="workmate-tabs">
        {manual.canReadBack && <button type="button" className="dw-btn dw-btn-sm" disabled={busy}
          onClick={() => void submit('/api/v2/runs/' + run.id + '/verify', { stepId: manual.stepId, confirmedByUser: false }, L('已重新核对', 'Rechecked'))}>{L('重新核对', 'Recheck')}</button>}
        <button type="button" className="dw-btn dw-btn-sm" disabled={busy}
          onClick={() => void submit('/api/v2/runs/' + run.id + '/verify', { stepId: manual.stepId, confirmedByUser: true }, L('已确认', 'Confirmed'))}>{L('我已核实结果', 'Confirm result')}</button>
      </div>}
      {detail?.artifact?.content && <section><h3>{detail.artifact.title || L('交付产物', 'Deliverable')}</h3><MarkdownView text={detail.artifact.content} /></section>}
      {status && <p role="status">{status}</p>}
    </div>
    {!manual && run && step && ['running', 'paused', 'waiting_user', 'waiting_node_online'].includes(run.status) && <form className="workmate-form" onSubmit={event => {
      event.preventDefault();
      void submit('/api/v2/runs/' + encodeURIComponent(run.id) + '/mate-step', { stepId: step.id, note, memberId: assignee || undefined },
        step.status === 'running' ? L('已安排在当前步骤交付后接力', 'Handoff saved for after the active step finishes') : L('已更新本步骤', 'Step updated'));
    }}>
      {actionable.length > 1 && <fieldset className="workmate-options"><legend>{L('选择步骤', 'Choose step')}</legend>
        {actionable.map(item => <label key={item.id}><input type="radio" name="mate-task-step" checked={item.id === step.id}
          onChange={() => { setStepId(item.id); setAssignee(''); }} /> {item.title}</label>)}
      </fieldset>}
      <textarea className="dw-input" rows={2} placeholder={L('给当前任务步骤补充要求', 'Add instructions to this step')} value={note} onChange={event => setNote(event.target.value)} />
      <fieldset className="workmate-options"><legend>{L('接力成员', 'Handoff agent')}</legend>
        <label><input type="radio" name="mate-task-agent" checked={!assignee} onChange={() => setAssignee('')} /> {L('当前成员', 'Current agent')}</label>
        {members.filter(item => item.id !== step.assigneeMemberId && item.status === 'ready').map(item =>
          <label key={item.id}><input type="radio" name="mate-task-agent" checked={assignee === item.id} onChange={() => setAssignee(item.id)} /> {item.name}</label>)}
      </fieldset>
      <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy || (!note.trim() && !assignee)}>{L('更新此步骤', 'Update this step')}</button>
    </form>}
  </section>;
}
