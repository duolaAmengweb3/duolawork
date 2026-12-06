import React, { useEffect, useState } from 'react';
import { ChevronDown, GitBranch, RotateCw, Undo2 } from 'lucide-react';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';
import { useI18n } from './lib/i18n.js';
import { useViewData } from './view-cache.js';
import { workMateRequest } from './WorkMatePanel.js';

import type {PullRequestTarget} from './ThreadProjectBar.js';
const PullRequestPane=React.lazy(()=>import('./PullRequestPane.js'));

type Change = { path: string; status: string; additions: number; deletions: number; staged: boolean; unstaged: boolean };
export type GitWorkspaceView = { isRepo: boolean; reason?: string; branch: string; branches: string[]; ahead: number; behind: number;
  stagedCount: number; unstagedCount: number; count: number; truncated: boolean; files: Change[] };
type Diff = { diff: string; isBinary: boolean; truncated: boolean; untracked: boolean };

export default function ChangesPane({ threadId, status, refresh, pullRequestRequest }: {
  threadId: string; status: GitWorkspaceView; pullRequestRequest?:PullRequestTarget|null; refresh: (force?: boolean) => Promise<unknown>;
}) {
  const { L } = useI18n();
  const base = '/api/v2/threads/' + encodeURIComponent(threadId) + '/git/';
  const [pulls,setPulls]=useState(false);
  const [message,setMessage]=useState('');
  const [history,setHistory]=useState<any[]|null>(null);
  useEffect(()=>{if(pullRequestRequest?.threadId===threadId)setPulls(true);},[pullRequestRequest?.nonce,threadId]);
  const [selected, setSelected] = useState<Change | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [creating, setCreating] = useState(false);
  const [branchName, setBranchName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { data: diff, read } = useViewData<Diff>(base + 'diff?path=' + encodeURIComponent(selected?.path ?? ''), 0, Boolean(selected));

  useEffect(() => { void read().catch(err => setError(err.message)); }, [read]);
  useEffect(() => { const timer = setInterval(() => { void refresh(true).catch(() => {}); }, 12_000); return () => clearInterval(timer); }, [refresh]);

  const mutate = async (target: string, body: object) => {
    setError('');
    setBusy(true);
    try {
      await workMateRequest(base + target, 'POST', body);
      setSelected(null);
      setConfirm(false);
      setCreating(false);
      await refresh(true);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const open = (file: Change | null) => { setSelected(file); setConfirm(false); setError(''); };
  const untracked = selected?.status === 'U';
  if(pulls)return <React.Suspense fallback={null}><PullRequestPane threadId={threadId} target={pullRequestRequest?.threadId===threadId?pullRequestRequest:null} onBack={()=>setPulls(false)}/></React.Suspense>;


  return <section className="workbench-tool" aria-label={L('工作区改动','Workspace changes')}>
    <div className="workbench-tool-line flex-wrap">
      <Menu>
        <MenuTrigger render={<button className="preview-icon min-w-0" type="button" aria-label={L('Git 分支','Git branches')}><GitBranch size={13} />
          <span className="truncate" title={status.branch}>{status.branch || 'HEAD'}</span><ChevronDown size={11} /></button>} />
        <MenuPopup align="start" className="max-h-64 max-w-60 overflow-auto">
          <MenuItem onClick={() => { setBranchName(''); setCreating(true); }}>{L('新建分支','New branch')}</MenuItem>
          {status.branches?.map(name => <MenuItem key={name} disabled={busy || name === status.branch}
            onClick={() => void mutate('branch', { name })}><span className="truncate" title={name}>{name}</span></MenuItem>)}
        </MenuPopup>
      </Menu>
      {(status.ahead > 0 || status.behind > 0) && <span title={L('领先 / 落后','Ahead / behind')}>↑{status.ahead} ↓{status.behind}</span>}
      <span className="ml-auto">{L(`${status.count} 个改动`, `${status.count} changes`)}</span>
      <button type="button" className="preview-icon" aria-label={L('刷新改动','Refresh changes')}
        onClick={() => { void refresh(true).catch(err => setError(err.message)); if (selected) void read(true).catch(err => setError(err.message)); }}><RotateCw size={13} /></button>
    </div>
    <div className="workbench-tool-line flex-wrap git-actions">
      <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||!status.unstagedCount} onClick={()=>void mutate('stage',{all:true})}>{L('全部暂存','Stage all')}</button>
      <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||!status.stagedCount} onClick={()=>void mutate('unstage',{all:true})}>{L('取消全部暂存','Unstage all')}</button>
      <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void mutate('pull',{})}>{L('拉取','Pull')}</button>
      <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void mutate('push',{})}>{L('推送','Push')}</button>
      <button className="dw-btn dw-btn-outline dw-btn-sm" onClick={()=>setPulls(true)}>PR / Issues</button>
      <button className="dw-btn dw-btn-ghost dw-btn-sm" onClick={()=>{if(history)setHistory(null);else void workMateRequest<any>(base+'log','GET').then(result=>setHistory(result.commits??result)).catch(error=>setError(error.message));}}>{L('历史','History')}</button>
    </div>
    <form className="workbench-tool-line git-commit" onSubmit={event=>{event.preventDefault();void mutate('commit',{message}).then(()=>setMessage(''));}}>
      <input className="dw-input min-w-0 flex-1" value={message} onChange={event=>setMessage(event.target.value)} aria-label={L('提交说明','Commit message')} placeholder={L('提交说明','Commit message')}/>
      <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy||!status.stagedCount||!message.trim()}>{L('提交','Commit')}</button>
    </form>
    {history&&<ol className="git-history">{history.map(commit=><li key={commit.sha??commit.hash}><code>{(commit.sha??commit.hash??'').slice(0,7)}</code> {commit.subject??commit.message}<small>{commit.author} · {commit.createdAt}</small></li>)}</ol>}
    {creating && <form className="workbench-tool-line" onSubmit={event => { event.preventDefault(); void mutate('branch', { name: branchName, create: true }); }}>
      <input className="dw-input min-w-0 flex-1" aria-label={L('分支名称','Branch name')} value={branchName} autoFocus onChange={event => setBranchName(event.target.value)} />
      <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy || !branchName.trim()}>{L('创建','Create')}</button>
      <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setCreating(false)}>{L('取消','Cancel')}</button>
    </form>}
    {error && <p role="alert" className="workbench-tool-error">{error}</p>}
    {selected ? <>
      <div className="workbench-tool-line">
        <button type="button" className="preview-icon" onClick={() => open(null)}>‹ {L('改动','Changes')}</button>
        <strong className="flex-1 truncate" title={selected.path}>{selected.path}</strong>
        <button type="button" className="preview-icon" aria-label={L('撤销此文件','Discard this file')} onClick={() => setConfirm(true)}><Undo2 size={14}/></button>
      </div>
      {confirm && <div className="workbench-confirm" role="alertdialog" aria-label={L('确认撤销单文件','Confirm single-file discard')}>
        <strong>{untracked ? L('永久删除未跟踪文件？','Permanently delete the untracked file?')
          : L('将文件恢复到最近一次提交？','Restore the file to the last commit?')}</strong>
        <p className="break-all">{selected.path}</p>
        <div className="workbench-tool-line flex-wrap">
          <button type="button" className="dw-btn dw-btn-danger dw-btn-sm" disabled={busy}
            onClick={() => void mutate('discard', { path: selected.path, expected: untracked ? 'untracked' : 'tracked' })}>
            {untracked ? L('永久删除','Delete permanently') : L('确认恢复','Restore file')}</button>
          <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" onClick={() => setConfirm(false)}>{L('取消','Cancel')}</button>
        </div>
      </div>}
      {diff?.truncated && <p role="status">{L('预览仅显示前 200 KiB','Preview is limited to 200 KiB')}</p>}
      {diff?.isBinary ? <p>{L('二进制文件无文本差异','Binary file has no text diff')}</p> : diff?.diff ?
        <pre className="workbench-diff">{diff.diff.split('\n').map((line, index) =>
          <span key={index} data-change={line.startsWith('+++') || line.startsWith('---') ? '' : line[0] === '+' ? 'add' : line[0] === '-' ? 'remove' : ''}>{line}{'\n'}</span>)}</pre> :
        <p>{diff ? L('没有文本改动','No text changes') : L('正在加载差异…','Loading diff…')}</p>}
    </> : <>
      {!status.files.length && <p className="text-muted-foreground">{L('工作区没有待处理的改动','No workspace changes')}</p>}
      <div className="workbench-change-list">{status.files.map(file => <div key={file.path + ':' + file.status} className="workbench-change-row">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={() => open(file)}>
          <span data-file-status={file.status}>{file.status}</span><span className="truncate" title={file.path}>{file.path}</span>
        </button>
        <button type="button" className="preview-icon" disabled={busy} aria-label={file.staged?L(`取消暂存 ${file.path}`,`Unstage ${file.path}`):L(`暂存 ${file.path}`,`Stage ${file.path}`)}
          onClick={()=>void mutate(file.staged?'unstage':'stage',{paths:[file.path]})}>{file.staged?'✓':'+'}</button>
        {!!file.additions && <span className="text-success-foreground">+{file.additions}</span>}
        {!!file.deletions && <span className="text-destructive-foreground">−{file.deletions}</span>}
        <button type="button" className="preview-icon" aria-label={L(`撤销 ${file.path}`, `Discard ${file.path}`)}
          onClick={() => { open(file); setConfirm(true); }}><Undo2 size={12} /></button>
      </div>)}</div>
      {status.truncated && <p role="status">{L('仅显示前 500 个文件','Showing the first 500 files')}</p>}
    </>}
  </section>;
}
