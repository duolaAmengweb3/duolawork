import { useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type { ThreadQueueSnapshot, TurnApproval } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';

export default function ConversationControls({ queue, approvals, threadId, onRefresh }: {
  queue?: ThreadQueueSnapshot; approvals: TurnApproval[]; threadId: string; onRefresh: () => void;
}) {
  const { L } = useI18n();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const items = queue?.items ?? [];
  const base = `/api/v2/threads/${encodeURIComponent(threadId)}/queue`;
  const change = async (tail: string, method: 'POST' | 'DELETE') => {
    if (pending) return;
    setPending(true);
    setError('');
    try { await workMateRequest(base + tail, method); }
    catch (error) { setError((error as Error).message); }
    finally { setPending(false); onRefresh(); }
  };
  return <>
    {approvals.map(approval => <ApprovalCard key={approval.id} approval={approval} onRefresh={onRefresh} />)}
    {items.length > 0 && <section className="conversation-controls" aria-label={L('待送达消息', 'Pending messages')}>
      <div className="conversation-controls-heading">
        <strong>{L('待送达', 'Pending delivery')}</strong>
        {queue?.pausedReason && items.some(item => item.status === 'queued') && <button
          className="dw-btn dw-btn-ghost dw-btn-sm" type="button" disabled={pending}
          onClick={() => void change('/resume', 'POST')}>{L('继续发送', 'Resume')}</button>}
      </div>
      <ol className="max-h-44 overflow-y-auto coss-scroll">
        {items.map(item => <li key={item.id} className="conversation-queue-row">
          <span className="min-w-0 grow truncate" title={item.body}>{item.body}</span>
          {item.status === 'dispatching' ? (
            <span role="status" className="shrink-0 text-muted-foreground">{L('正在送达', 'Sending')}</span>
          ) : item.status === 'uncertain' ? (
            <span className="flex shrink-0 items-center gap-2">
              <span role="status" className="text-muted-foreground">{L('送达未确认', 'Delivery unconfirmed')}</span>
              <button type="button" disabled={pending} className="text-info-foreground"
                onClick={() => void change('/' + encodeURIComponent(item.id) + '/retry', 'POST')}>{L('重发', 'Resend')}</button>
              <button type="button" disabled={pending}
                onClick={() => void change('/' + encodeURIComponent(item.id), 'DELETE')}>{L('清除', 'Dismiss')}</button>
            </span>
          ) : (
            <button type="button" disabled={pending} className="shrink-0"
              onClick={() => void change('/' + encodeURIComponent(item.id), 'DELETE')}>{L('撤回', 'Withdraw')}</button>
          )}
        </li>)}
      </ol>
      {error && <span role="alert" className="text-destructive">{error}</span>}
    </section>}
  </>;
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
