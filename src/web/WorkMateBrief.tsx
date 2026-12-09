import { useCallback, useEffect, useRef, useState } from 'react';
import { BookmarkPlus, ChevronDown, ChevronRight, Plus, X } from 'lucide-react';
import type { ThreadMessageRecord, WorkMateBriefView, WorkMateFlowRecord } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';

const refreshEvent = 'workmate-brief-changed';
export function summarizeBriefText(text: string, max = 280) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}
async function request(threadId: string, patch?: object): Promise<WorkMateBriefView> {
  const response = await fetch('/api/v2/threads/' + encodeURIComponent(threadId) + '/workmates/brief', patch ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
  } : undefined);
  const result = await response.json();
  if (!response.ok || result.error) throw new Error(result.error || '暂未保存，请重试');
  if (patch && result.enabled === false && !('enabled' in patch)) throw new Error('协作卡已关闭');
  if (patch) window.dispatchEvent(new Event(refreshEvent));
  return result;
}
export function workMateFlowText(flow: WorkMateFlowRecord, L: (zh: string, en: string) => string) {
  const version = flow.briefVersion ? ` · v${flow.briefVersion}` : '';
  if (flow.deliveryUnconfirmed) return L('插话结果待确认，请查看对方回复', 'Steering unconfirmed; check the reply') + version;
  const old = flow.briefVersion && flow.currentBriefVersion && flow.briefVersion < flow.currentBriefVersion;
  if (flow.completed) return L('已完成', 'Completed') + version + (old ? L(`，当前 v${flow.currentBriefVersion}，建议核对`, `; now v${flow.currentBriefVersion}, check changes`) : '');
  if (flow.status === 'failed') return L('未完成', 'Unfinished') + version;
  if (flow.status === 'stopping') return L('等待旧回合退出', 'Waiting for previous turn');
  if (flow.status === 'queued' || flow.status === 'slot_queued') return L('已排队，待下轮带入', 'Queued for the next turn') + version;
  return L('已送达', 'Delivered') + version;
}

export function WorkMateBriefBar({ threadId, conversations, hasCollaboration = false, onSource, onEnabledChange }: {
  threadId: string; conversations: Array<{ id: string; title: string }>;
  hasCollaboration?: boolean;
  onSource: (threadId: string, messageId: string) => void;
  onEnabledChange?: (enabled: boolean) => void;
}) {
  const { L } = useI18n();
  const [view, setView] = useState<WorkMateBriefView | null>(null);
  const [open, setOpen] = useState(false), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(''), [draft, setDraft] = useState(''), [role, setRole] = useState(''), [depends, setDepends] = useState<string[]>([]);
  const editVersion = useRef<number | undefined>(undefined);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const n = ++generation.current;
    try {
      const result = await request(threadId);
      if (generation.current === n) { setView(result); setError(''); onEnabledChange?.(result.enabled !== false); }
    } catch (e) { if (generation.current === n) setError((e as Error).message); }
  }, [threadId, onEnabledChange]);
  useEffect(() => { setView(null); setEditing(''); setError(''); void load(); return () => { generation.current++; }; }, [load]);
  useEffect(() => { const changed = () => { void load(); }; window.addEventListener(refreshEvent, changed);
    return () => window.removeEventListener(refreshEvent, changed); }, [load]);
  const brief = view?.briefs.find(item => item.id === view.selectedId);
  const resolved = new Set(view?.notes.flatMap(note => Array.isArray(note.details.resolves) ? note.details.resolves as string[] : []) ?? []);
  const warnings = view?.notes.filter(note => note.stale || note.kind === 'conflict' && !resolved.has(note.id)) ?? [];
  async function save(patch: object, closeEditor = false) {
    if (busy) return;
    setBusy(true); setError('');
    const n = ++generation.current;
    try { const result = await request(threadId, { briefId: brief?.id, ...patch });
      if (generation.current >= n) {
        setView(result); onEnabledChange?.(result.enabled !== false);
        if (closeEditor) { setEditing(''); setDraft(''); }
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  if (view?.enabled === false && !error) return null;
  if (!error && (!view || (!view.briefs.length && !hasCollaboration && !open && !editing))) return null;
  const labels = { constraints: L('约束', 'Constraints'), decisions: L('取舍', 'Decisions'), deliverables: L('产物', 'Deliverables'), finding: L('发现', 'Finding') };
  return <section className="workmate-brief" aria-label={L('共享协作卡', 'Shared brief')}>
    <button className="brief-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<span>{L('协作卡', 'Brief')}</span>
      {!view && !error ? <span className="brief-skeleton" aria-label={L('正在读取协作卡', 'Loading brief')} /> : <span className="brief-summary">{brief?.goal || L('记录目标与分工，随时可改', 'Goals and roles, editable anytime')}</span>}
      {brief && <small>v{brief.version} · {brief.constraints.length}{L(' 条约束', ' constraints')}</small>}
      {!!warnings.length && <span className="brief-warning">{L('有变化', 'Changes')}</span>}
    </button>
    {(open || error) && <div className="brief-body">
      {error && <div role="status" className="brief-warning">{L('协作卡暂不可用，仍可继续对话。', 'Brief unavailable; chat remains available.')} {error}
        <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => void load()}>{L('重试', 'Retry')}</button></div>}
      {view && <>
        <div className="brief-tabs">
          {view.briefs.map(item => <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" key={item.id} aria-pressed={item.id === brief?.id}
            onClick={() => { setEditing(''); void save({ select: true, briefId: item.id }); }}>{item.title}</button>)}
          <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => { setEditing('create'); setDraft(''); }}><Plus size={12} />{L('新协作卡', 'New brief')}</button>
        </div>
        {brief && <>
          <div className="brief-heading"><strong>{L('目标', 'Goal')}</strong><button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => { editVersion.current = brief.version; setEditing('goal'); setDraft(brief.goal); }}>{L('修改', 'Edit')}</button></div>
          <p>{brief.goal || L('尚未记录目标，可以正常开始协作。', 'No goal yet. You can start collaborating now.')}</p>
          {(Object.keys(labels).filter(key => key !== 'finding') as Array<'constraints' | 'decisions' | 'deliverables'>).map(field => <div key={field}>
            <div className="brief-heading"><strong>{labels[field]}</strong><button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => { setEditing(field); setDraft(''); }}>+ {L('添加', 'Add')}</button></div>
            {brief[field].map(item => <div className="brief-item" key={item.id}><span title={item.text}>{item.text}</span>
              {item.threadId && item.sourceMessageId && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => onSource(item.threadId!, item.sourceMessageId!)}>{L('原文', 'Source')}</button>}
              <button type="button" className="dw-btn dw-btn-ghost dw-btn-icon" aria-label={L('撤销这条记录', 'Remove item')} onClick={() => void save({ removeItem: { field, id: item.id } })}><X size={12} /></button></div>)}
          </div>)}
          <div className="brief-heading"><strong>{L('分工 · 可随时互换', 'Roles · freely interchangeable')}</strong></div>
          {conversations.map(thread => { const assignment = brief.assignments.find(item => item.threadId === thread.id); return <div key={thread.id} className="brief-item">
            <button type="button" className="brief-assignment" onClick={() => { setEditing('assignment:' + thread.id); setDraft(assignment?.focus ?? ''); setRole(assignment?.roleTag ?? ''); setDepends(assignment?.dependsOn ?? []); }}>
              <strong>{thread.title}</strong><span>{[assignment?.roleTag, assignment?.focus, assignment?.statusText].filter(Boolean).join(' · ') || L('添加负责范围', 'Add responsibility')}</span>
              {!!assignment?.dependsOn?.length && <small>{L('依赖：', 'Depends on: ')}{assignment.dependsOn.map(id => conversations.find(t => t.id === id)?.title || id).join('、')}</small>}
            </button></div>; })}
          {view.notes.filter(note => note.kind !== 'change' && !resolved.has(note.id)).slice(-8).reverse().map(note => <div key={note.id} className={'brief-note' + (note.stale || note.kind === 'conflict' ? ' brief-warning' : '')}>
            <div className="brief-heading"><strong>{note.kind === 'review' ? L(`验收 · v${note.briefVersion}`, `Review · v${note.briefVersion}`) : note.kind === 'conflict' ? L('存在不同看法', 'Different views') : L('新发现', 'Finding')}</strong>
              {note.sourceMessageId && <button className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => onSource(note.threadId, note.sourceMessageId!)}>{L('原文', 'Source')}</button>}</div>
            <p>{note.summary}</p>
            {note.kind === 'conflict' && note.details.current != null && <p>{L('现有：', 'Current: ')}{typeof note.details.current === 'string' ? note.details.current : JSON.stringify(note.details.current)}<br />{L('补充：', 'Incoming: ')}{typeof note.details.incoming === 'string' ? note.details.incoming : JSON.stringify(note.details.incoming)}</p>}
            {note.stale && <span>{L('已有新变更，可继续采用，也可复核。', 'Changes since review. You can still accept or review again.')}
              <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={async () => { try {
                const response = await fetch('/api/v2/threads/' + encodeURIComponent(threadId) + '/workmates/watch/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flowId: note.details.flowId }) });
                const result = await response.json(); if (!response.ok) throw new Error(result.error); void load();
              } catch (e) { setError((e as Error).message); } }}>{L('复核', 'Review again')}</button></span>}
            {note.kind === 'conflict' && <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => void save({ resolveNoteIds: [note.id] })}>{L('已核对', 'Reviewed')}</button>}
          </div>)}
        </>}
        {!brief && !editing && <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" onClick={() => { setEditing('create'); setDraft(''); }}>{L('记录协作目标', 'Add a goal')}</button>}
        {editing && <form className="brief-editor" onSubmit={event => { event.preventDefault(); const text = draft.trim(); if (!text && editing !== 'goal' && !editing.startsWith('assignment:')) return;
          const patch = editing === 'create' ? { create: true, title: text.slice(0, 40), goal: text } : editing === 'goal' ? { goal: text, baseVersion: editVersion.current }
            : editing.startsWith('assignment:') ? { assignments: [{ threadId: editing.slice(11), focus: text, roleTag: role, dependsOn: depends }] }
            : { [editing]: [text] }; void save(patch, true);
        }}>
          <label>{editing === 'create' || editing === 'goal' ? L('协作目标', 'Goal') : editing.startsWith('assignment:') ? L('负责范围', 'Responsibility') : labels[editing as keyof typeof labels]}
            <textarea autoFocus className="dw-input" rows={3} value={draft} onChange={event => setDraft(event.target.value)} /></label>
          {editing.startsWith('assignment:') && <><label>{L('职责（统筹、执行、复核等）', 'Role (coordinate, execute, review…)')}<input className="dw-input" value={role} onChange={e => setRole(e.target.value)} /></label>
            <fieldset><legend>{L('依赖谁的产出（可选）', 'Depends on (optional)')}</legend>{conversations.filter(t => t.id !== editing.slice(11)).map(t => <label key={t.id}><input type="checkbox" checked={depends.includes(t.id)} onChange={e => setDepends(e.target.checked ? [...depends, t.id] : depends.filter(id => id !== t.id))} /> {t.title}</label>)}</fieldset></>}
          <div className="brief-tabs"><button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy}>{L('保存', 'Save')}</button><button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setEditing('')}>{L('取消', 'Cancel')}</button></div>
        </form>}
      </>}
    </div>}
  </section>;
}

export function WorkMateRemember({ message, enabled = true }: { message: ThreadMessageRecord; enabled?: boolean }) {
  const { L } = useI18n(); const [open, setOpen] = useState(false), [status, setStatus] = useState('');
  const [draft, setDraft] = useState(''), [busy, setBusy] = useState(false);
  if (!enabled || !message.body.trim() || message.turnStatus === 'running' || message.turnStatus === 'queued') return null;
  return <div className="workmate-forward"><button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" aria-expanded={open} title={L('记入协作卡', 'Save to brief')} aria-label={L('记入协作卡', 'Save to brief')} onClick={() => { if (!open) setDraft(summarizeBriefText(message.body)); setOpen(!open); setStatus(''); }}><BookmarkPlus size={13} /></button>
    {open && <div className="workmate-form">
      <textarea className="dw-input" rows={2} aria-label={L('摘要内容', 'Summary')} value={draft} onChange={e => setDraft(e.target.value)} />
      <div className="brief-tabs">{[['constraints', L('约束', 'Constraint')], ['decisions', L('取舍', 'Decision')], ['deliverables', L('产物', 'Deliverable')], ['finding', L('发现', 'Finding')]].map(([key, label]) => <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" key={key} disabled={busy} onClick={async () => {
        const text = (draft.trim() || summarizeBriefText(message.body)).slice(0, 600);
        setBusy(true); try { await request(message.threadId, { sourceMessageId: message.id, ...(key === 'finding' ? { note: { summary: text } } : { [key]: [text] }) }); setStatus(L('已记入协作卡', 'Saved to brief')); setOpen(false); } catch (e) { setStatus((e as Error).message); } finally { setBusy(false); }
      }}>{label}</button>)}</div>
    </div>}{status && <small role="status">{status}</small>}
  </div>;
}
