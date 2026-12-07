import { useState } from 'react';
import { CheckCircle2, GitFork, LoaderCircle, Plus, Square } from 'lucide-react';
import type { MemberRecord, ModelPreference, ThreadRecord } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';
import { MobileSheet } from './lib/mobile-sheet.js';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';
import { ModelPicker } from './ModelPicker.js';
import { workMateRequest } from './WorkMatePanel.js';

interface DelegatedTask {
  taskId: string;
  childThreadId: string;
  title: string;
  role: string;
  memberId: string;
  model: ModelPreference | null;
  worktreePath: string | null;
  branchName: string | null;
  status: string;
  stopPending: boolean;
  summary: string | null;
  createdAt: string;
}

export interface DelegationView {
  tasks: DelegatedTask[];
  maxConcurrent: number;
  canDelegate: boolean;
  parentThreadId: string | null;
  members: { id: string }[];
  active: number;
}

const isRunning = (task: DelegatedTask) => ['working', 'waiting_for_children'].includes(task.status);
const isActive = (task: DelegatedTask) => isRunning(task) || task.stopPending;

export default function DelegationPanel({
  thread, members, view, initialCreate, refresh, onClose, onOpen
}: {
  thread: ThreadRecord;
  members: MemberRecord[];
  view: DelegationView;
  initialCreate: boolean;
  refresh: () => Promise<unknown>;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const { L } = useI18n();
  const { tasks, maxConcurrent: limit, canDelegate: allowed, active } = view;
  const hasSlot = allowed && active < limit;
  const available = members.filter(member => view.members.some(candidate => candidate.id === member.id));
  const [creating, setCreating] = useState(initialCreate && hasSlot);
  const [body, setBody] = useState('');
  const [choice, setChoice] = useState<{ memberId: string; preference: ModelPreference | null }>();
  const [isolate, setIsolate] = useState(Boolean(thread.workspacePath && !thread.workspaceNodeId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = '/api/v2/threads/' + encodeURIComponent(thread.id) + '/delegations';
  const selected = available.find(member => member.id === choice?.memberId) ??
    available.find(member => member.id === thread.activeOwnerMemberId) ?? available[0];
  const preference = choice?.memberId === selected?.id ? choice?.preference : null;
  const ordered = [...tasks].sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || b.createdAt.localeCompare(a.createdAt));
  const roleNames: Record<string, string> = {
    implementation: L('开发', 'Implementation'),
    research: L('研究', 'Research'),
    review: L('审查', 'Review'),
    design: L('设计', 'Design'),
    test: L('测试', 'Test'),
    general: L('任务', 'Task')
  };
  const statusNames: Record<string, string> = {
    completed: L('已完成', 'Completed'),
    failed: L('未完成', 'Failed'),
    canceled: L('已停止', 'Stopped')
  };

  async function stop(taskId?: string) {
    setBusy(true);
    setError('');
    try {
      if (taskId) await workMateRequest(endpoint + '/' + encodeURIComponent(taskId), 'DELETE');
      else await workMateRequest(endpoint + '/cancel-all', 'POST');
      await refresh();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function launch() {
    if (!body.trim() || !selected || busy || !hasSlot) return;
    setBusy(true);
    setError('');
    try {
      const result = await workMateRequest<{ limited?: boolean; message?: string }>(endpoint, 'POST', {
        task: body.trim(),
        memberId: selected.id,
        isolation: isolate ? 'worktree' : 'shared',
        ...(preference ? { model: preference.model, effort: preference.effort } : {})
      });
      if (result.limited) throw new Error(result.message || L('子任务已达到并发上限', 'Subtask limit reached'));
      setCreating(false);
      setBody('');
      await refresh();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <MobileSheet open onOpenChange={next => { if (!next) onClose(); }}
      title={L('子任务', 'Subtasks')} closeLabel={L('关闭子任务面板', 'Close subtasks')} className="delegations-sheet">
      <div className="delegations-summary">
        <span>{L('进行中', 'Active')} <strong>{active} / {limit}</strong></span>
        {active > 0 && (
          <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={() => void stop()}>
            <Square size={12} />{L('全部停止', 'Stop all')}
          </button>
        )}
        {allowed && !creating && (
          <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy || !hasSlot}
            onClick={() => setCreating(true)}>
            <Plus size={13} />{L('新建子任务', 'New subtask')}
          </button>
        )}
      </div>
      {tasks.length > 0 && (
        <div className="delegations-progress" role="progressbar" aria-label={L('子任务进度', 'Subtask progress')}
          aria-valuemax={tasks.length} aria-valuenow={tasks.length - active}>
          <i style={{ width: ((tasks.length - active) / tasks.length * 100) + '%' }} />
        </div>
      )}
      {error && <p role="alert" className="workbench-tool-error">{error}</p>}
      {creating && (
        <form className="delegation-form" onSubmit={event => { event.preventDefault(); void launch(); }}>
          <label>
            {L('要完成什么', 'What should be done')}
            <textarea className="dw-textarea" autoFocus required maxLength={8000} value={body}
              onChange={event => setBody(event.target.value)}
              placeholder={L('例如：检查这次改动，指出需要修复的问题', 'For example: review the changes and list issues to fix')} />
          </label>
          <div className="delegation-form-controls">
            <Menu>
              <MenuTrigger render={<button type="button" className="dw-btn dw-btn-outline dw-btn-sm">
                {selected?.name ?? L('选择成员', 'Choose agent')}
              </button>} />
              <MenuPopup align="start">
                {available.map(member => (
                  <MenuItem key={member.id} onClick={() => setChoice({ memberId: member.id, preference: null })}>
                    {member.name}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
            {selected && ['codex-app-server', 'acp-stdio', 'claude-cli', 'remote-node'].includes(selected.driverKind) && (
              <ModelPicker key={selected.id} threadId={thread.id} memberId={selected.id} perModel
                onSelect={preference => setChoice({ memberId: selected.id, preference })} />
            )}
          </div>
          {thread.workspacePath && !thread.workspaceNodeId && (
            <label className="delegation-isolation">
              <input type="checkbox" checked={isolate} onChange={event => setIsolate(event.target.checked)} />
              {L('使用独立 Git 工作区，避免同时修改同一份文件', 'Use an isolated Git worktree to avoid concurrent file edits')}
            </label>
          )}
          <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy || !body.trim() || !selected || !hasSlot}>
            {busy ? L('正在启动…', 'Starting…') : L('开始执行', 'Start task')}
          </button>
        </form>
      )}
      {!tasks.length && !creating && (
        <div className="development-empty">
          <GitFork size={26} />
          <strong>{allowed ? L('把一部分工作交给 Agent', 'Hand part of the work to an agent')
            : L('此工作区暂无可用的子任务成员', 'No subtask agent is available for this workspace')}</strong>
          <p>{allowed ? L('结果会自动回到当前对话。你可以随时查看进度或停止。', 'Results return to this conversation. Check progress or stop tasks at any time.')
            : L('请在设置中连接工作区所在电脑上的成员。', 'Connect an agent on the computer that hosts this workspace in Settings.')}</p>
        </div>
      )}
      {tasks.length > 0 && (
        <ol className="delegation-list">
          {ordered.map(task => (
            <li key={task.taskId}>
              <div className="delegation-row-title">
                {isActive(task) ? <LoaderCircle size={15} className="delegation-spinner" /> : <CheckCircle2 size={15} />}
                <strong>{task.title}</strong>
                <small>{task.stopPending ? L('正在停止', 'Stopping') : statusNames[task.status] ?? L('进行中', 'Working')}</small>
              </div>
              <p>{members.find(member => member.id === task.memberId)?.name ?? task.memberId} · {roleNames[task.role] ?? task.role}
                {task.model && ' · ' + task.model.model}</p>
              {task.worktreePath && <p className="delegation-worktree" title={task.worktreePath}>{task.branchName} · {task.worktreePath}</p>}
              {task.summary && <p className="delegation-result">{task.summary.slice(0, 240)}</p>}
              <div className="delegation-row-actions">
                <button type="button" className="dw-btn dw-btn-outline dw-btn-sm"
                  onClick={() => { onClose(); onOpen(task.childThreadId); }}>{L('打开会话', 'Open conversation')}</button>
                {isRunning(task) && (
                  <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={busy || task.stopPending}
                    onClick={() => void stop(task.taskId)}>{L('停止', 'Stop')}</button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </MobileSheet>
  );
}
