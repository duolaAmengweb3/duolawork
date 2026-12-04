import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { acceptsRemoteObserver, type RemoteObserverConfig } from '../shared/types.js';
import type { ArtifactRecord, MemberRecord, StepReviewRecord, StepSubmissionRecord, TaskRecord, TaskRunRecord, TaskStepRecord, ThreadMessageRecord, WorkMateFlowRecord, WorkMateWatchRecord } from '../shared/types.js';
import { MarkdownView } from './markdown.js';
import { useI18n } from './lib/i18n.js';

type WorkMateView = {
  conversations: Array<{ id: string; title: string; ownerId: string; canWatch: boolean; canRework: boolean;
    execution: Pick<ThreadMessageRecord, 'id' | 'turnStatus'> | null }>;
  flows: WorkMateFlowRecord[];
  watches: WorkMateWatchRecord[];
  tasks: Array<TaskRecord & { executionThreadId: string; latestRun: TaskRunRecord | null; canRework: boolean; slotQueued?: boolean }>;
};

const targetKey = (watch: WorkMateWatchRecord) => watch.targetRunId ? 'run:' + watch.targetRunId
  : watch.targetThreadId ? 'thread:' + watch.targetThreadId : 'message:' + watch.targetMessageId;

export async function workMateRequest<T>(url: string, method = 'GET', body?: unknown, respondAsync = false): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json', ...(respondAsync ? { Prefer: 'respond-async' } : {}) }, body: JSON.stringify(body) } : {})
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || result.error || 'WorkMate 请求失败');
  return result as T;
}

export function WorkMateControls({ mainThreadId, observerId, members }:
  { mainThreadId: string; observerId: string; members: MemberRecord[] }) {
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
  const conversation = view?.conversations.find(item => item.id === observerId);
  const owner = members.find(member => member.id === conversation?.ownerId);
  const remoteObserverUrl = owner ? '/api/v2/members/' + encodeURIComponent(owner.id) + '/remote-observer' : '';
  const watches = view?.watches.filter(item => item.observerThreadId === observerId) ?? [];
  const activeWatches = watches.filter(item => item.status === 'active' || item.autoRework);
  const currentTargets = [
    ...(view?.conversations ?? []).flatMap(peer => {
      if (peer.id === observerId) return [];
      const label = peer.id === mainThreadId ? L('主会话', 'Main conversation') : peer.title;
      const execution = peer.execution;
      return [
        ...(execution && ['running', 'queued', 'completed'].includes(execution.turnStatus) ? [{
          id: 'message:' + execution.id, label: label + L('当前回合', ' current turn'),
          completed: execution.turnStatus === 'completed', canRework: peer.canRework
        }] : []),
        { id: 'thread:' + peer.id, label: label + L('下一轮', ' next turn'), completed: false, canRework: peer.canRework }
      ];
    }),
    ...(view?.tasks ?? []).flatMap(item => item.sourceThreadId !== observerId && item.latestRun &&
      ['running', 'waiting_user', 'waiting_node_online', 'paused', 'completed'].includes(item.latestRun.status)
      ? [{ id: 'run:' + item.latestRun.id, label: item.title, completed: item.latestRun.status === 'completed', canRework: item.canRework }] : [])
  ];
  const targetChoices = [
    ...currentTargets.filter(choice => !watches.some(watch => targetKey(watch) === choice.id && watch.status === 'finished' && watch.review)),
    ...activeWatches.flatMap(watch => watch.status === 'active' && !currentTargets.some(choice => choice.id === targetKey(watch))
      ? [{ id: targetKey(watch), label: watch.targetLabel, completed: false, canRework: Boolean(watch.autoRework) }] : [])
  ];
  const target = targetChoices.find(choice => choice.id === watchTarget);
  const canCheckpoints = Boolean(target && !target.completed && !target.id.startsWith('run:'));
  const viewRequest = useRef(0);

  const refreshView = useCallback(async () => {
    const requestId = ++viewRequest.current;
    try {
      const next = await workMateRequest<WorkMateView>(base);
      if (requestId === viewRequest.current) setView(next);
    } catch (reason) {
      if (requestId === viewRequest.current) setError((reason as Error).message);
    }
  }, [base]);

  useEffect(() => {
    void refreshView();
    return () => { viewRequest.current += 1; };
  }, [refreshView]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh(event: Event) {
      const data = (event as CustomEvent<{ threadId?: string; type: string }>).detail;
      if (data.threadId && data.threadId !== mainThreadId && !view?.conversations.some(peer => peer.id === data.threadId) && !data.type.startsWith('task.')) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshView();
      }, 170);
    }
    window.addEventListener('duolawork:mate', refresh);
    const reconcile = setInterval(() => void refreshView(), 9000);
    return () => {
      clearTimeout(timer);
      clearInterval(reconcile);
      window.removeEventListener('duolawork:mate', refresh);
    };
  }, [mainThreadId, refreshView, view]);

  async function act(action: () => Promise<unknown>) {
    if (pending) return;
    setError('');
    setPending(true);
    try {
      await action();
      await refreshView();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setPending(false);
    }
  }

  function chooseWatchTarget(id: string) {
    const saved = watches.find(item => targetKey(item) === id && item.status === 'active');
    setWatchTarget(id);
    setCheck(Boolean(saved?.intervalSeconds));
    setReview(saved?.review ?? true);
    setCheckpoints(saved?.checkpoints ?? false);
    setAutoRework(saved?.autoRework ?? false);
    setInstructions(saved?.instructions ?? '');
    setMinutes(String((saved?.intervalSeconds ?? 600) / 60));
  }

  const flowStatus: Record<WorkMateFlowRecord['status'], string> = {
    queued: L('已排队', 'Queued'), stopping: L('等待旧回合退出', 'Waiting for previous turn'),
    delivered: L('已投递', 'Delivered'), slot_queued: L('等待成员槽位', 'Waiting for an agent slot'),
    applied: L('已开始执行', 'Started'), failed: L('未完成', 'Unfinished')
  };
  const relevantFlows = view?.flows.filter(flow => flow.targetThreadId === observerId || flow.sourceThreadId === observerId).slice(0, 5) ?? [];

  return <section className="workmate-controls dw-inline-panel" aria-label={L('唤醒与投递', 'Wake-ups and delivery')}>
    {conversation && <div className="workmate-actions">
      <span>{owner?.name}</span>
      {owner && acceptsRemoteObserver(owner) && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => {
        setObserver(owner.config.remoteObserver as RemoteObserverConfig ?? { sshHost: '', command: '/usr/local/bin/agy' });
        setEditing(editing === 'remote' ? null : 'remote');
      }}>{L('远端唤醒设置', 'Remote wake-up settings')}</button>}
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => {
        chooseWatchTarget(targetChoices.find(choice => !activeWatches.some(watch => targetKey(watch) === choice.id))?.id ?? targetChoices[0]?.id ?? '');
        setEditing(editing === 'watch' ? null : 'watch');
      }} disabled={!targetChoices.length || conversation.canWatch === false}>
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
        {conversation?.canWatch && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={pending}
          onClick={() => void act(async () => { await workMateRequest(remoteObserverUrl, 'PUT', { enabled: false }); setEditing(null); })}>
          {L('移除远端设置', 'Remove remote settings')}</button>}
      </div>
    </form>}
    {conversation?.canWatch === false && <p className="workmate-watch-status">{L('当前成员暂不支持只读唤醒。', 'This agent cannot run read-only wake-ups.')}</p>}
    {activeWatches.length > 0 && <ul className="workmate-flows workmate-watch-list" aria-label={L('已安排的唤醒', 'Scheduled wake-ups')}>
      {activeWatches.map(watch => <li key={watch.id}>
        <div>
          <strong>{watch.targetLabel || L('主会话回合', 'Main conversation turn')}</strong>
          <small>{[watch.nextCheckAt ? L('下次检查 ', 'Next check ') + new Date(watch.nextCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
            watch.checkpoints ? L('节点检查', 'Checkpoint checks') : '', watch.review ? L('完工验收', 'Completion review') : '', watch.autoRework ? L('已授权返工', 'Revisions allowed') : ''].filter(Boolean).join(' · ')}</small>
        </div>
        {watch.status === 'active' && conversation?.canWatch !== false && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={pending}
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
          observerThreadId: observerId, targetThreadId: watchTarget.startsWith('thread:') ? watchTarget.slice(7) : undefined,
          targetMessageId: watchTarget.startsWith('message:') ? watchTarget.slice(8) : undefined,
          targetRunId: watchTarget.startsWith('run:') ? watchTarget.slice(4) : undefined,
          intervalSeconds: check && !target.completed ? Math.round(Number(minutes) * 60) : null, review,
          checkpoints: canCheckpoints && checkpoints,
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
      {canCheckpoints && <label><input type="checkbox" checked={checkpoints} onChange={event => setCheckpoints(event.target.checked)} />
        {L('提交开发节点时检查', 'Check each reported checkpoint')}</label>}
      <label><input type="checkbox" checked={review} onChange={event => setReview(event.target.checked)} /> {L('完工后自动验收', 'Review on completion')}</label>
      {review && target?.canRework && <label><input type="checkbox" checked={autoRework} onChange={event => setAutoRework(event.target.checked)} />
        {L('允许自动返工（最多 3 轮）', 'Allow automatic revisions (up to 3 rounds)')}</label>}
      <textarea className="dw-input" value={instructions} onChange={event => setInstructions(event.target.value)} placeholder={L('检查或验收要求', 'Check or review criteria')} rows={2} />
      <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={pending || !target || (!review && !(canCheckpoints && checkpoints) && (!check || target.completed))}>{L('保存本次唤醒', 'Save for this run')}</button>
    </form>}

    {error && <p className="workmate-error" role="alert">{error}</p>}
    {relevantFlows.length > 0 && <ul className="workmate-flows" aria-label={L('协作投递状态', 'Delivery status')}>
      {relevantFlows.map(flow => <li key={flow.id}>
        <span>{flow.kind === 'review' ? L('完工验收', 'Review') : flow.kind === 'check' ? L('定时检查', 'Check')
          : flow.kind === 'checkpoint' ? L('节点检查', 'Checkpoint check')
          : flow.kind === 'rework' ? L('返工', 'Revision') : flow.kind === 'task' ? L('指派任务', 'Task assignment') : L('协作转发', 'Handoff')}</span>
        <span title={flow.error ?? undefined}>{flow.completed ? L('已完成', 'Completed') : flowStatus[flow.status]}{flow.error ? ' · ' + flow.error : ''}</span>
      </li>)}
    </ul>}
  </section>;
}

type MateTaskDetail = {
  runs: TaskRunRecord[];
  activeRun: TaskRunRecord | null;
  steps: Array<TaskStepRecord & { submissions: StepSubmissionRecord[]; reviews: StepReviewRecord[] }>;
  artifact: ArtifactRecord | null;
};

export function WorkMateTaskCard({ task, members, refreshKey, close, initialRunId, openFull }: {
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
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={close}>{L('收起任务详情', 'Collapse task details')}</button>
    </header>
    <div className="workmate-task-content">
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
