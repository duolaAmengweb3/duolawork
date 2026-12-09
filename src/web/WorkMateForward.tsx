import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react-dom';
import { CornerDownRight, MessageSquare, Search, Users } from 'lucide-react';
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

export function WorkMateForward({ message, targets, otherThreads, onQuoteToThread }: {
  message: ThreadMessageRecord;
  targets: Array<{ id: string; title: string }>;
  otherThreads?: Array<{ id: string; title: string }>;
  onQuoteToThread: (targetThreadId: string) => void;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const { refs, floatingStyles, placement, isPositioned } = useFloating({
    open, strategy: 'fixed', placement: 'top-start', transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 }), size({ padding: 8,
      apply({ availableHeight, availableWidth, elements }) {
        Object.assign(elements.floating.style, { maxHeight: `${Math.max(0, availableHeight)}px`, maxWidth: `${Math.max(0, availableWidth)}px` });
      }
    })]
  });
  useEffect(() => {
    if (!open) return;
    const onDown = (ev: PointerEvent) => {
      if (!wrapRef.current?.contains(ev.target as Node) && !refs.floating.current?.contains(ev.target as Node)) setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { setOpen(false); (refs.reference.current as HTMLElement | null)?.focus(); }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, refs]);
  useEffect(() => {
    if (open && isPositioned) refs.floating.current?.querySelector<HTMLElement>('input, [role="menuitem"]')?.focus({ preventScroll: true });
  }, [open, isPositioned, refs]);

  const mateTargets = targets.filter(i => i.id !== message.threadId);
  const otherTargets = (otherThreads ?? []).filter(i => i.id !== message.threadId && !mateTargets.some(m => m.id === i.id));
  const totalCount = mateTargets.length + otherTargets.length;
  if (!message.body.trim() || !totalCount || message.turnStatus === 'running' || message.turnStatus === 'queued') return null;
  const needle = query.trim().toLowerCase();
  const shownMates = needle ? mateTargets.filter(i => i.title.toLowerCase().includes(needle)) : mateTargets;
  const shownOthers = needle ? otherTargets.filter(i => i.title.toLowerCase().includes(needle)) : otherTargets;
  const pick = (targetId: string) => { setOpen(false); setQuery(''); onQuoteToThread(targetId); };
  const lbl = L('转发', 'Forward');
  return <div ref={wrapRef} className="workmate-forward">
    <button ref={refs.setReference} type="button" className="msg-footer-btn" aria-expanded={open} aria-haspopup="menu"
      aria-label={lbl} title={L('转发到其他会话', 'Forward to conversation')} onClick={() => { setOpen(v => !v); setQuery(''); }}><ReplyIcon forward /></button>
    {open && createPortal(<div ref={refs.setFloating} role="menu" data-preview-overlay data-testid="forward-menu"
      aria-label={L('转发为引用', 'Forward as quote')} className={`fwd-menu${placement.startsWith('bottom') ? ' is-down' : ''}`}
      style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (event.target instanceof HTMLInputElement && ['Home', 'End'].includes(event.key))) return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }}>
      <div className="fwd-hd"><span>{L('转发为引用', 'Forward as quote')}</span><small>{L('补充需求后再发送', 'Add instructions, then send')}</small></div>
      {totalCount > 6 && <div className="fwd-search"><Search size={12} aria-hidden="true" />
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={L('搜索会话…', 'Search…')} aria-label={L('搜索会话', 'Search conversations')} />
      </div>}
      <div className="fwd-list coss-scroll">
        {shownMates.length > 0 && <><div className="fwd-group-lbl">{L('同组协作', 'Group Mates')}</div>
          {shownMates.map(i => <button key={i.id} type="button" role="menuitem" className="fwd-item" onClick={() => pick(i.id)}>
            <Users size={13} aria-hidden="true" /><span>{i.title}</span><CornerDownRight size={12} className="fwd-arrow" aria-hidden="true" />
          </button>)}
        </>}
        {!!shownMates.length && !!shownOthers.length && <div className="fwd-sep" role="separator" />}
        {shownOthers.length > 0 && <><div className="fwd-group-lbl">{L('其他会话', 'Other Conversations')}</div>
          {shownOthers.map(i => <button key={i.id} type="button" role="menuitem" className="fwd-item" onClick={() => pick(i.id)}>
            <MessageSquare size={13} aria-hidden="true" /><span>{i.title}</span><CornerDownRight size={12} className="fwd-arrow" aria-hidden="true" />
          </button>)}
        </>}
        {!shownMates.length && !shownOthers.length && <div className="fwd-empty">{L('未找到匹配会话', 'No matching conversations')}</div>}
      </div>
    </div>, document.body)}
  </div>;
}
