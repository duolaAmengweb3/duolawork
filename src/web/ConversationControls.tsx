import { useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, Pencil, X } from 'lucide-react';
import type { ThreadQueueSnapshot, TurnApproval } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';

export default function ConversationControls({ queue, approvals, threadId, onRefresh }: {
  queue?: ThreadQueueSnapshot; approvals: TurnApproval[]; threadId: string; onRefresh: () => void;
}) {
  const { L } = useI18n();
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [stopNext, setStopNext] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const items = queue?.items ?? [];
  const base = `/api/v2/threads/${encodeURIComponent(threadId)}/queue`;
  const change = async (tail: string, method: 'POST' | 'PATCH' | 'DELETE', body?: object) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const { mode } = await workMateRequest<{ mode?: string }>(base + tail, method, body);
      setEditing(null);
      setStopNext(mode === 'stop_and_send' ? tail.split('/')[1] : null);
      if (mode === 'stop_unconfirmed') setError(L('旧回合退出尚未确认，请核对后重试', 'Exit could not be confirmed. Verify the turn before retrying.'));
      onRefresh();
    } catch (error) {
      setError((error as Error).message);
      onRefresh();
    } finally { setPending(false); }
  };
  return (
    <>
      {approvals.map(approval => <ApprovalCard key={approval.id} approval={approval} onRefresh={onRefresh} />)}
      {items.length > 0 && (
        <section className="conversation-controls" aria-label={L('待发消息', 'Queued messages')}>
          <div className="conversation-controls-heading">
            <strong>{L(`待发消息 · ${items.length}`, `Queued messages · ${items.length}`)}</strong>
            {queue?.pausedReason && <button className="dw-btn dw-btn-outline dw-btn-sm" type="button" disabled={pending}
              onClick={() => void change('/resume', 'POST', {})}>{L('继续发送', 'Resume queue')}</button>}
          </div>
          {queue?.pausedReason && <div role="status" className="text-muted-foreground">{queue.pausedReason === 'stop_unconfirmed'
            ? L('尚未确认原回合退出，队列已暂停', 'Previous turn exit unconfirmed. Queue paused.')
            : queue.pausedReason === 'restarted' ? L('服务已重启，等待确认后继续', 'Service restarted. Confirm to resume.')
              : L('上一轮未正常完成，队列已暂停', 'The previous turn did not complete. Queue paused.')}</div>}
          <ol className="max-h-44 overflow-y-auto coss-scroll">
            {items.map((item, index) => {
              const tail = '/' + encodeURIComponent(item.id);
              return <li key={item.id} className="conversation-queue-row">
                {editing?.id === item.id ? (
                  <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={event => {
                    event.preventDefault();
                    void change(tail, 'PATCH', { body: editing.body });
                  }}>
                    <textarea rows={2} className="dw-input min-w-0 flex-1" autoFocus aria-label={L('编辑待发消息', 'Edit queued message')}
                      value={editing.body} onChange={event => setEditing({ id: item.id, body: event.target.value })} />
                    <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={pending || !editing.body.trim()}>{L('保存', 'Save')}</button>
                    <button className="dw-btn dw-btn-ghost dw-btn-sm" type="button" onClick={() => setEditing(null)}>{L('取消', 'Cancel')}</button>
                  </form>
                ) : (
                  <>
                    <span className="min-w-0 grow truncate" title={item.body}>{item.body}</span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button type="button" disabled={pending || index === 0} title={L('上移', 'Move up')} aria-label={L('上移', 'Move up')}
                        onClick={() => void change(tail, 'PATCH', { beforeItemId: items[index - 1]?.id })}><ArrowUp size={13} /></button>
                      <button type="button" disabled={pending || index + 1 === items.length} title={L('下移', 'Move down')} aria-label={L('下移', 'Move down')}
                        onClick={() => void change(tail, 'PATCH', items[index + 2] ? { beforeItemId: items[index + 2].id } : { moveToEnd: true })}><ArrowDown size={13} /></button>
                      <button type="button" title={L('编辑', 'Edit')} aria-label={L('编辑', 'Edit')} disabled={pending}
                        onClick={() => setEditing(item)}><Pencil size={12} /></button>
                      <button type="button" title={L('移除', 'Remove')} aria-label={L('移除', 'Remove')} disabled={pending}
                        onClick={() => void change(tail, 'DELETE')}><X size={14} /></button>
                      <button type="button" disabled={pending || approvals.length > 0} className="conversation-steer"
                        onClick={() => void change(tail + '/steer', 'POST', {})}>{L('马上插话', 'Steer')}</button>
                    </div>
                  </>
                )}
                {stopNext === item.id && <div className="flex w-full flex-wrap justify-end gap-1">
                  <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={pending}
                    onClick={() => void change(tail + '/steer', 'POST', { stopAndSend: true })}>{L('停止当前回合并发送', 'Stop turn and send')}</button>
                  <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setStopNext(null)}>{L('保留在队列', 'Keep queued')}</button>
                </div>}
              </li>;
            })}
          </ol>
          {error && <span role="alert" className="text-destructive">{error}</span>}
        </section>
      )}
    </>
  );
}

function ApprovalCard({ approval, onRefresh }: { approval: TurnApproval; onRefresh: () => void }) {
  const { L } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const secret = approval.kind === 'secret';
  const respond = async (optionId?: string) => {
    if (pending || (!optionId && !input.current?.value)) return;
    const body = optionId ? { optionId } : { value: input.current!.value };
    if (input.current) input.current.value = '';
    setPending(true);
    try {
      await workMateRequest(`/api/v2/approvals/${encodeURIComponent(approval.id)}/${optionId ? 'respond' : 'secret'}`, 'POST', body);
      onRefresh();
    } catch (error) {
      setError((error as Error).message);
      onRefresh();
    } finally { setPending(false); }
  };
  return (
    <section className="conversation-controls" id={approval.id} tabIndex={-1} data-testid="turn-approval" aria-label={L('执行确认', 'Execution approval')}>
      <strong>{approval.title}</strong>
      {approval.summary && <p>{approval.summary}</p>}
      {approval.detail && <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-muted px-2 py-1">{approval.detail}</pre>}
      {secret ? <form onSubmit={event => { event.preventDefault(); void respond(); }}>
        <p>{L('仅供本轮临时使用，私密值不会写入对话或数据库。', 'Temporary input for this turn. It is not stored in the conversation or database.')}</p>
        <div className="flex items-center gap-1">
          <input ref={input} type={visible ? 'text' : 'password'} required maxLength={8192} autoComplete="off"
            className="dw-input min-w-0 flex-1" aria-label={approval.title} />
          <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" aria-label={L('切换显示私密值', 'Show or hide private value')}
            onClick={() => setVisible(value => !value)}>{visible ? <EyeOff size={14} /> : <Eye size={14} />}</button>
        </div>
        <div className="conversation-approval-actions">
          <button disabled={pending} className="dw-btn dw-btn-primary dw-btn-sm">{L('提交', 'Submit')}</button>
          <button disabled={pending} type="button" className="dw-btn dw-btn-outline dw-btn-sm"
            onClick={() => void respond('cancel')}>{L('取消', 'Cancel')}</button>
        </div>
      </form> : <div className="conversation-approval-actions">
        {approval.options.map(option => <button key={option.id} type="button" disabled={pending}
          className={`dw-btn dw-btn-sm ${option.allow ? 'dw-btn-primary' : 'dw-btn-outline'}`}
          onClick={() => void respond(option.id)}>{option.label}</button>)}
        <button type="button" disabled={pending} className="dw-btn dw-btn-outline dw-btn-sm"
          onClick={() => void respond('cancel')}>{L('取消请求', 'Cancel request')}</button>
      </div>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  );
}
