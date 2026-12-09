import { useRef, useState } from 'react';
import type { ThreadMessageRecord, WorkMateFlowMode } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';

export function ReplyIcon({ forward }: { forward?: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      style={forward ? { transform: 'scaleX(-1)' } : undefined}>
      <polyline points="9 17 4 12 9 7" /><path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </svg>
  );
}

export function WorkMateForward({
  message, targets, otherThreads, sourceTitle
}: {
  message: ThreadMessageRecord;
  targets: Array<{ id: string; title: string }>;
  otherThreads?: Array<{ id: string; title: string }>;
  sourceTitle?: string;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [openDown, setOpenDown] = useState(false);
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const reqRef = useRef<{ key: string; id: string } | null>(null);
  const available = targets.filter(i => i.id !== message.threadId);
  const options = [
    ...available.map(i => ({ id: i.id, title: i.title, cross: false })),
    ...(otherThreads ?? []).filter(i => i.id !== message.threadId && !available.some(a => a.id === i.id))
      .map(i => ({ id: i.id, title: `${i.title} (${L('跨会话', 'Other')})`, cross: true }))
  ];
  const sel = options.find(i => i.id === target) ?? options[0];
  if (!message.body.trim() || !options.length || message.turnStatus === 'running' || message.turnStatus === 'queued') return null;

  async function send(mode: WorkMateFlowMode) {
    if (busy || !sel) return;
    const key = JSON.stringify([sel.id, sel.cross, mode, note]);
    if (reqRef.current?.key !== key) reqRef.current = { key, id: crypto.randomUUID() };
    setBusy(true);
    try {
      const url = sel.cross
        ? `/api/v2/threads/${encodeURIComponent(sel.id)}/messages`
        : `/api/v2/threads/${encodeURIComponent(message.threadId)}/workmates/flow`;
      const payload = sel.cross
        ? { body: [note.trim(), `> ${L('转发自', 'Forwarded from')}「${sourceTitle || L('原对话', 'Conversation')}」：\n${message.body.slice(0, 52_000)}`].filter(Boolean).join('\n\n'), idempotencyKey: reqRef.current.id }
        : { messageId: message.id, eventId: reqRef.current.id, targetThreadId: sel.id, mode, body: note };
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(sel.cross ? { Prefer: 'respond-async' } : {}) },
        body: JSON.stringify(payload)
      });
      const res = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(res.message || res.error || L('转发失败', 'Forwarding failed'));
      reqRef.current = null;
      setOpen(false);
      setStatus(sel.cross ? L('已转发', 'Forwarded') : L('已加入投递队列', 'Queued for delivery'));
    } catch (e) { setStatus((e as Error).message); }
    finally { setBusy(false); }
  }

  const lbl = L('转发', 'Forward');
  return (
    <div className="workmate-forward">
      <button type="button" className="msg-footer-btn" aria-expanded={open} aria-label={lbl} title={lbl}
        onClick={ev => {
          const el = ev.currentTarget as HTMLElement;
          const sc = el.closest('.messages-scroll')?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
          const r = el.getBoundingClientRect();
          setOpenDown(r.top - sc.top < 250 && sc.bottom - r.bottom >= r.top - sc.top);
          setOpen(v => !v);
          setStatus('');
        }}><ReplyIcon forward /></button>
      {open && (
        <form className={`workmate-form${openDown ? ' is-down' : ''}`} onSubmit={ev => { ev.preventDefault(); void send('queue'); }}>
          <fieldset className="workmate-options"><legend>{L('转给', 'Send to')}</legend>
            {options.map(i => (
              <label key={i.id}><input type="radio" name={'forward-' + message.id} checked={sel?.id === i.id} onChange={() => setTarget(i.id)} /> {i.title}</label>
            ))}
          </fieldset>
          <textarea className="dw-input" rows={2} placeholder={L('补充要求（可选）', 'Additional instructions (optional)')} value={note} onChange={e => setNote(e.target.value)} />
          <div className="workmate-tabs">
            <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy}>{L('发送', 'Send')}</button>
            {!sel?.cross && <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={() => void send('interrupt_and_steer')}>{L('停止旧回合并转向', 'Stop previous turn and steer')}</button>}
          </div>
        </form>
      )}
      {status && <small role="status">{status}</small>}
    </div>
  );
}
