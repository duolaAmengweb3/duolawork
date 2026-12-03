import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock, Maximize2, Minimize2, Plus, X } from 'lucide-react';
import type { MemberRecord, TaskRecord, TaskRunRecord, ThreadMessageRecord, WorkMateFlowMode, WorkMateFlowRecord, WorkMateRecord, WorkMateWatchRecord } from '../shared/types.js';
import { MarkdownView } from './markdown.js';
import { useI18n } from './lib/i18n.js';

type WorkMateView = {
  mates: WorkMateRecord[];
  flows: WorkMateFlowRecord[];
  watches: WorkMateWatchRecord[];
  execution: ThreadMessageRecord | null;
  tasks: Array<TaskRecord & { latestRun: TaskRunRecord | null; slotQueued?: boolean }>;
};

export async function workMateRequest<T>(url: string, method = 'GET', body?: unknown, respondAsync = false): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json', ...(respondAsync ? { Prefer: 'respond-async' } : {}) }, body: JSON.stringify(body) } : {})
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || result.error || 'WorkMate 请求失败');
  return result as T;
}

export function WorkMatePanel({ mainThreadId, members, full, toggleFull, close, openTask }:
  { mainThreadId: string; members: MemberRecord[]; full: boolean; toggleFull: () => void; close: () => void;
    openTask: (taskId: string, runId?: string) => void }) {
  const { L } = useI18n();
  const path = '/api/v2/threads/';
  const base = path + encodeURIComponent(mainThreadId) + '/workmates';
  const [view, setView] = useState<WorkMateView | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [messages, setMessages] = useState<ThreadMessageRecord[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState<'new' | 'watch' | null>(null);
  const [title, setTitle] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [check, setCheck] = useState(false);
  const [review, setReview] = useState(true);
  const [minutes, setMinutes] = useState('10');
  const [instructions, setInstructions] = useState('');
  const [watchTarget, setWatchTarget] = useState('');
  const [clarifications, setClarifications] = useState<Record<string, string[]>>({});
  const mate = view?.mates.find(item => item.thread.id === selectedId) ?? view?.mates[0];
  const mateId = mate?.thread.id ?? '';
  const draft = drafts[mateId] || '';
  const watch = view?.watches.find(item => item.mateThreadId === mateId && item.status === 'active');
  const task = view?.execution;
  const targetChoices = [
    ...(task && ['running', 'queued', 'completed'].includes(task.turnStatus) ? [{ id: 'message:' + task.id,
      label: L('主会话当前回合', 'Main conversation turn'), completed: task.turnStatus === 'completed' }] : []),
    ...(view?.tasks ?? []).flatMap(item => item.sourceThreadId !== mateId && item.latestRun &&
      ['running', 'waiting_user', 'waiting_node_online', 'paused', 'completed'].includes(item.latestRun.status)
      ? [{ id: 'run:' + item.latestRun.id, label: item.title, completed: item.latestRun.status === 'completed' }] : [])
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
    if (!mateId || !draft.trim() || active) return;
    void act(async () => {
      await workMateRequest(path + encodeURIComponent(mateId) + '/messages', 'POST', {
        body: draft.trim(), idempotencyKey: crypto.randomUUID()
      }, true);
      setDraft('');
    });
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
        setSelectedId(created.thread.id);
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
        onClick={() => { setSelectedId(item.thread.id); setEditing(null); setError(''); }}>{item.isDefault ? L('主 Mate', 'Main Mate') : item.thread.title}</button>)}
    </nav>

    {mate && <div className="workmate-actions">
      <span>{members.find(member => member.id === mate.thread.activeOwnerMemberId)?.name}</span>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => {
        setCheck(Boolean(watch?.intervalSeconds)); setReview(watch?.review ?? true);
        setInstructions(watch?.instructions ?? ''); setMinutes(String((watch?.intervalSeconds ?? 600) / 60));
        setWatchTarget(watch?.targetRunId ? 'run:' + watch.targetRunId : watch?.targetMessageId ? 'message:' + watch.targetMessageId : targetChoices[0]?.id ?? '');
        setEditing(editing === 'watch' ? null : 'watch');
      }} disabled={!targetChoices.length && !watch}>
        <Clock size={14} />{watch ? L('管理唤醒', 'Manage wake-up') : L('安排唤醒', 'Schedule wake-up')}
      </button>
      {watch && <button className="dw-btn dw-btn-ghost dw-btn-sm" type="button" disabled={pending}
        onClick={() => void act(() => workMateRequest(base + '/watch', 'DELETE', { id: watch.id }))}>{L('取消唤醒', 'Cancel wake-up')}</button>}
    </div>}

    {editing === 'watch' && <form className="workmate-form" onSubmit={event => {
      event.preventDefault();
      if (!target) return;
      void act(async () => {
        await workMateRequest(base + '/watch', 'POST', {
          mateThreadId: mateId, targetMessageId: watchTarget.startsWith('message:') ? watchTarget.slice(8) : undefined,
          targetRunId: watchTarget.startsWith('run:') ? watchTarget.slice(4) : undefined,
          intervalSeconds: check && !target.completed ? Number(minutes) * 60 : null, review, instructions
        });
        setEditing(null);
      });
    }}>
      <fieldset className="workmate-options"><legend>{L('检查哪次执行', 'Execution to watch')}</legend>
        {targetChoices.map(choice => <label key={choice.id}><input type="radio" name="mate-watch-target" checked={choice.id === watchTarget}
          onChange={() => setWatchTarget(choice.id)} /> {choice.label}</label>)}
      </fieldset>
      <label><input type="checkbox" checked={check && !target?.completed} disabled={!target || target.completed} onChange={event => setCheck(event.target.checked)} /> {L('定时检查', 'Periodic check')}</label>
      {check && !target?.completed && <label>{L('间隔（分钟）', 'Interval in minutes')} <input className="dw-input" type="number" min="0.25" max="1440" step="0.25" value={minutes} onChange={event => setMinutes(event.target.value)} /></label>}
      <label><input type="checkbox" checked={review} onChange={event => setReview(event.target.checked)} /> {L('完工后自动验收', 'Review on completion')}</label>
      <textarea className="dw-input" value={instructions} onChange={event => setInstructions(event.target.value)} placeholder={L('检查或验收要求', 'Check or review criteria')} rows={2} />
      <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending || !target || (!review && (!check || target.completed))}>{L('保存本次唤醒', 'Save for this run')}</button>
    </form>}

    {error && <p className="workmate-error" role="alert">{error}</p>}
    {relevantFlows.length > 0 && <ul className="workmate-flows" aria-label={L('协作投递状态', 'Delivery status')}>
      {relevantFlows.map(flow => <li key={flow.id}>
        <span>{flow.kind === 'review' ? L('完工验收', 'Review') : flow.kind === 'check' ? L('定时检查', 'Check') : flow.sourceThreadId === mateId ? L('发回主会话', 'To main conversation') : L('发给 Mate', 'To Mate')}</span>
        <span title={flow.error ?? undefined}>{flowStatus[flow.status]}{flow.error ? ' · ' + flow.error : ''}</span>
      </li>)}
    </ul>}
    {view?.tasks.some(taskItem => taskItem.sourceThreadId === mateId) && <div className="workmate-tasks">
      {view.tasks.filter(item => item.sourceThreadId === mateId).slice(0, 8).map(item =>
        <button key={item.id} type="button" className="dw-btn dw-btn-outline dw-btn-sm" onClick={() => openTask(item.id, item.latestRun?.id)}>
          {item.title}<small>{item.slotQueued ? L('等待成员槽位', 'Waiting for an agent slot') : item.latestRun?.status ?? item.status}</small>
        </button>)}
    </div>}

    <div className="workmate-messages" ref={listRef} role="log" aria-live="polite">
      {messages.map(message => <article key={message.id} className={message.authorKind === 'user' ? 'workmate-user' : ''}>
        <small>{message.authorKind === 'user' ? L('你', 'You') : message.authorKind === 'task_receipt' ? L('任务交付', 'Task delivery') : members.find(member => member.id === message.authorId)?.name || 'Mate'}</small>
        {message.body && <MarkdownView text={message.body} />}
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
    </div>
    {mate && <form className="workmate-composer" onSubmit={chat}>
      <textarea className="dw-input" value={draft} onChange={event => setDraft(event.target.value)} placeholder={L('给这个 Mate 发消息…', 'Message this Mate…')} aria-label={L('Mate 消息', 'Message to Mate')} rows={2} />
      <div>
        <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending || Boolean(active) || !draft.trim()}>{L('发送', 'Send')}</button>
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
