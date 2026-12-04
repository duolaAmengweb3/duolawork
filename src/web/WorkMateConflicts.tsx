import { useState } from 'react';
import { useI18n } from './lib/i18n.js';

export type WorkMateConflict = { path: string; originalPath: string };
type FileSnapshot = { path: string; content: string | null; baseSha256: string | null; editable?: boolean };
type Comparison = { current: FileSnapshot; proposed: FileSnapshot };

export function WorkMateConflicts({ threadId, conflicts }: { threadId: string; conflicts: WorkMateConflict[] }) {
  const { L } = useI18n();
  const [detail, setDetail] = useState<Comparison | null>(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const url = '/api/v2/threads/' + encodeURIComponent(threadId) + '/workmates/file';
  if (!conflicts.length) return status ? <p className="workmate-watch-status" role="status">{status}</p> : null;
  async function compare(conflict: WorkMateConflict) {
    setStatus('');
    setEditing(false);
    setBusy(true);
    try {
      const response = await fetch(url + '?conflict=' + encodeURIComponent(conflict.path));
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setDetail(data);
      setDraft(data.proposed.content ?? data.current.content ?? '');
    } catch (error) { setStatus((error as Error).message); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!detail || busy) return;
    setBusy(true);
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: detail.current.path, content: draft, baseSha256: detail.current.baseSha256,
          conflictPath: detail.proposed.path }) });
      const result = await response.json();
      if (!response.ok || result.conflict) throw new Error(result.error || L('原件又有变化，已保留合并草稿。请重新对比。', 'The original changed. Your draft was preserved. Compare again.'));
      setDetail(null);
      setEditing(false);
      setStatus(L('已保存合并结果', 'Merged version saved'));
    } catch (error) { setStatus((error as Error).message); }
    finally { setBusy(false); }
  }
  const editable = detail?.current.editable !== false && detail?.proposed.editable !== false;
  return <section className="workmate-conflicts" aria-label={L('共享文件冲突', 'Shared file conflicts')}>
    <strong>{L('共享文件冲突', 'Shared file conflicts')}</strong>
    {conflicts.map(conflict => <button key={conflict.path} type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy}
      onClick={() => void compare(conflict)}>{L('对比', 'Compare')} {conflict.originalPath}</button>)}
    {detail && <div className="workmate-compare">
      <div><small>{L('当前原件', 'Current original')}</small><pre>{detail.current.content ?? (detail.current.editable === false ? detail.current.path : L('文件不在原位置', 'File no longer at this path'))}</pre></div>
      <div><small>{L('冲突保留稿', 'Preserved draft')}</small><pre>{detail.proposed.content ?? (detail.proposed.editable === false ? detail.proposed.path : L('文件不在原位置', 'File no longer at this path'))}</pre></div>
      {!editable && <p>{L('两份文件都在共享目录中，请用对应应用打开。', 'Both versions are in the shared folder. Open them with the relevant application.')}</p>}
      {editable && (editing ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <textarea className="dw-input" rows={6} value={draft} onChange={event => setDraft(event.target.value)} aria-label={L('合并内容', 'Merged content')} />
        <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy}>{L('保存合并结果', 'Save merge')}</button>
      </form> : <button type="button" className="dw-btn dw-btn-sm" onClick={() => setEditing(true)}>{L('编辑并合并', 'Edit and merge')}</button>)}
      <button type="button" className="dw-btn dw-btn-sm" onClick={() => setDetail(null)}>{L('关闭对比', 'Close comparison')}</button>
    </div>}
    {status && <small role="status">{status}</small>}
  </section>;
}
