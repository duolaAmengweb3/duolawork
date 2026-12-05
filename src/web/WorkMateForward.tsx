import { useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { ThreadMessageRecord, WorkMateFlowMode } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';

declare const __DW_NATIVE_SHELL__: boolean;

export function WorkMateForward({ message, targets }: { message: ThreadMessageRecord; targets: Array<{ id: string; title: string }> }) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const available = targets.filter(item => item.id !== message.threadId);
  const targetId = available.some(item => item.id === target) ? target : available[0]?.id;
  if (!message.body.trim() || !available.length || message.turnStatus === 'running' || message.turnStatus === 'queued') return null;
  async function send(mode: WorkMateFlowMode) {
    if (busy) return;
    const key = JSON.stringify([targetId, mode, note]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    setBusy(true);
    try {
      const response = await fetch('/api/v2/threads/' + encodeURIComponent(message.threadId) + '/workmates/flow', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: message.id, eventId: request.current.id, targetThreadId: targetId, mode, body: note })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || L('转发失败', 'Forwarding failed'));
      request.current = null;
      setOpen(false);
      setStatus(L('已加入投递队列', 'Queued for delivery'));
    } catch (error) {
      setStatus((error as Error).message);
    } finally { setBusy(false); }
  }
  return <div className="workmate-forward">
    <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" aria-expanded={open}
      {...(__DW_NATIVE_SHELL__ ? { 'aria-label': L('转发', 'Forward') } : {})}
      onClick={() => { setOpen(value => !value); setStatus(''); }}>
      <ArrowUpRight size={13} />{!__DW_NATIVE_SHELL__ && L('转发', 'Forward')}
    </button>
    {open && <form className="workmate-form" onSubmit={event => { event.preventDefault(); void send('queue'); }}>
      <fieldset className="workmate-options"><legend>{L('转给', 'Send to')}</legend>
        {available.map(item => <label key={item.id}><input type="radio" name={'forward-' + message.id} checked={targetId === item.id}
          onChange={() => setTarget(item.id)} /> {item.title}</label>)}
      </fieldset>
      <textarea className="dw-input" rows={2} placeholder={L('补充要求（可选）', 'Additional instructions (optional)')}
        value={note} onChange={event => setNote(event.target.value)} />
      <div className="workmate-tabs">
        <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy}>{L('排队投递', 'Queue delivery')}</button>
        <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy}
          onClick={() => void send('interrupt_and_steer')}>{L('停止旧回合并转向', 'Stop previous turn and steer')}</button>
      </div>
    </form>}
    {status && <small role="status">{status}</small>}
  </div>;
}
