import { useEffect, useRef, useState } from 'react';
import { CornerDownRight, MessageSquare, Search, SendHorizontal, Users } from 'lucide-react';
import type { ThreadMessageRecord } from '../shared/types.js';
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
  message, targets, otherThreads, onQuoteToThread
}: {
  message: ThreadMessageRecord;
  targets: Array<{ id: string; title: string }>;
  otherThreads?: Array<{ id: string; title: string }>;
  onQuoteToThread: (targetThreadId: string) => void;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [openDown, setOpenDown] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const reqRef = useRef<{ targetId: string; id: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const mateTargets = targets.filter(i => i.id !== message.threadId);
  const otherTargets = (otherThreads ?? []).filter(i => i.id !== message.threadId && !mateTargets.some(m => m.id === i.id));
  const totalCount = mateTargets.length + otherTargets.length;
  if (!message.body.trim() || !totalCount || message.turnStatus === 'running' || message.turnStatus === 'queued') return null;

  const needle = query.trim().toLowerCase();
  const shownMates = needle ? mateTargets.filter(i => i.title.toLowerCase().includes(needle)) : mateTargets;
  const shownOthers = needle ? otherTargets.filter(i => i.title.toLowerCase().includes(needle)) : otherTargets;

  function pickQuote(targetId: string) {
    setOpen(false);
    setQuery('');
    setStatus('');
    onQuoteToThread(targetId);
  }

  async function deliverToMate(targetId: string) {
    if (busy) return;
    if (reqRef.current?.targetId !== targetId) reqRef.current = { targetId, id: crypto.randomUUID() };
    setBusy(true);
    try {
      const r = await fetch(`/api/v2/threads/${encodeURIComponent(message.threadId)}/workmates/flow`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: message.id, eventId: reqRef.current.id, targetThreadId: targetId, mode: 'queue', body: '' })
      });
      const res = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(res.message || res.error || L('投递失败', 'Delivery failed'));
      reqRef.current = null;
      setOpen(false);
      setQuery('');
      setStatus(L('已加入投递队列', 'Queued for delivery'));
    } catch (e) { setStatus((e as Error).message); }
    finally { setBusy(false); }
  }

  const lbl = L('转发', 'Forward');
  return (
    <div ref={wrapRef} className="workmate-forward">
      <button type="button" className="msg-footer-btn" aria-expanded={open} aria-haspopup="menu" aria-label={lbl} title={L('转发到其他会话', 'Forward to conversation')}
        onClick={ev => {
          const el = ev.currentTarget as HTMLElement;
          const sc = el.closest('.messages-scroll')?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
          const r = el.getBoundingClientRect();
          setOpenDown(r.top - sc.top < 270 && sc.bottom - r.bottom >= r.top - sc.top);
          setOpen(v => !v);
          setQuery('');
          setStatus('');
        }}><ReplyIcon forward /></button>
      {open && (
        <div role="menu" data-preview-overlay data-testid="forward-menu" className={`fwd-menu${openDown ? ' is-down' : ''}`}>
          <div className="fwd-hd">
            <span>{L('转发为引用', 'Forward as quote')}</span>
            <small>{L('点击切到对方输入框', 'Stage in composer')}</small>
          </div>
          {totalCount > 6 && (
            <div className="fwd-search">
              <Search size={12} aria-hidden="true" />
              <input type="search" value={query} onChange={e => setQuery(e.target.value)}
                placeholder={L('搜索会话…', 'Search…')} aria-label={L('搜索会话', 'Search conversations')} autoFocus />
            </div>
          )}
          <div className="fwd-list coss-scroll">
            {shownMates.length > 0 && (
              <>
                <div className="fwd-group-lbl">{L('同组协作', 'Group Mates')}</div>
                {shownMates.map(i => (
                  <div key={i.id} className="fwd-row">
                    <button type="button" role="menuitem" className="fwd-item" onClick={() => pickQuote(i.id)}>
                      <Users size={13} aria-hidden="true" />
                      <span>{i.title}</span>
                      <CornerDownRight size={12} className="fwd-arrow" aria-hidden="true" />
                    </button>
                    <button type="button" className="fwd-direct" disabled={busy}
                      aria-label={L(`直接投递给 ${i.title}`, `Deliver directly to ${i.title}`)}
                      title={L('直接后台投递（不跳转）', 'Deliver directly in background')}
                      onClick={() => void deliverToMate(i.id)}>
                      <SendHorizontal size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </>
            )}
            {shownMates.length > 0 && shownOthers.length > 0 && <div className="fwd-sep" role="separator" />}
            {shownOthers.length > 0 && (
              <>
                <div className="fwd-group-lbl">{L('其他会话', 'Other Conversations')}</div>
                {shownOthers.map(i => (
                  <div key={i.id} className="fwd-row">
                    <button type="button" role="menuitem" className="fwd-item" onClick={() => pickQuote(i.id)}>
                      <MessageSquare size={13} aria-hidden="true" />
                      <span>{i.title}</span>
                      <CornerDownRight size={12} className="fwd-arrow" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </>
            )}
            {!shownMates.length && !shownOthers.length && (
              <div className="fwd-empty">{L('未找到匹配会话', 'No matching conversations')}</div>
            )}
          </div>
        </div>
      )}
      {status && <small role="status">{status}</small>}
    </div>
  );
}
